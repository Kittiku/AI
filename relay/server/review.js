import { git } from './git.js';
import { reviewSchema } from './providers.js';
import { call, PROVIDER } from './calls.js';
import { failedChecks, verify } from './checks.js';
import { batchedReviewPrompt, fixReviewPrompt, integratedReviewPrompt } from './prompts.js';
import { addEvent, checkDeadline, failStage, finishRole, requiresMergeApproval, roles, setStage, workers } from './runtime.js';

function guessOwner(job, text) {
  const lower = text.toLowerCase();
  const mentions = role => (job.plan?.[role + 'Files'] || []).some(name => lower.includes(String(name).toLowerCase()));
  return mentions('frontend') && !mentions('backend') ? 'frontend' : 'backend';
}

export function findingKey(item) {
  const text = value => String(value ?? '').replace(/\s+/g, ' ').trim();
  if (typeof item === 'string') return { file: '', detail: text(item) };
  const file = item?.file ?? item?.path ?? (Array.isArray(item?.files) ? item.files.join(',') : '');
  return { file: text(file), detail: text(item?.detail ?? item?.message) };
}

// True when the latest review shows the fix loop is not making progress.
export function reviewStalled(previous, current) {
  if (!Array.isArray(previous) || !Array.isArray(current) || !previous.length || !current.length) return false;
  const seen = new Set(previous.map(item => { const key = findingKey(item); return key.file + '\n' + key.detail; }));
  const repeated = current.filter(item => { const key = findingKey(item); return seen.has(key.file + '\n' + key.detail); }).length;
  return repeated > current.length / 2 || current.length >= previous.length;
}

export async function changedFileNames(cwd, from, to, { includeRenameSources = false } = {}) {
  const renameOptions = includeRenameSources ? ['--no-renames'] : [];
  const output = await git(cwd, 'diff', '--no-ext-diff', '--name-only', ...renameOptions, '-z', from, to, '--').catch(() => null);
  return output === null ? null : output.split('\0').filter(Boolean);
}

const reviewDiffLimit = 105_000;

export function splitReviewDiff(diff, changedFiles, limit = reviewDiffLimit) {
  const sections = diff.split(/(?<=\n)(?=diff --git )/);
  const batches = [];
  const unreviewedFiles = new Set();
  // Name-only output preserves Git's file order and NUL delimiters preserve quoted paths.
  // If the outputs disagree, keep all candidate paths when a section cannot be reviewed.
  const aligned = sections.length === changedFiles.length;
  const allFiles = changedFiles.length ? changedFiles : ['ไม่ทราบชื่อไฟล์'];

  function markUnreviewed(files) {
    for (const file of files) unreviewedFiles.add(file);
  }

  function addPart(part, files) {
    let batch = batches.at(-1);
    if (!batch || batch.diff.length + part.length > limit) {
      batch = { diff: '', files: new Set() };
      batches.push(batch);
    }
    batch.diff += part;
    for (const file of files) batch.files.add(file);
  }

  for (const [index, section] of sections.entries()) {
    const files = aligned ? [changedFiles[index]] : allFiles;
    if (!section.startsWith('diff --git ')) {
      markUnreviewed(allFiles);
      continue;
    }
    if (section.length <= limit) {
      addPart(section, files);
      continue;
    }

    const [header, ...hunks] = section.split(/(?<=\n)(?=@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)/);
    if (!hunks.length) markUnreviewed(files);
    let part = header;
    for (const hunk of hunks) {
      if (header.length + hunk.length > limit) {
        markUnreviewed(files);
        continue;
      }
      if (part.length + hunk.length > limit) {
        addPart(part, files);
        part = header;
      }
      part += hunk;
    }
    if (part !== header) addPart(part, files);
  }

  return { batches: batches.map(({ diff, files }) => ({ diff, files: [...files] })), unreviewedFiles };
}

async function reviewBatchedDiff(job, cwd, diff, changedFiles, signal) {
  const { batches, unreviewedFiles } = splitReviewDiff(diff, changedFiles);
  const review = { summary: '', findings: [] };
  const summaries = [];
  const prompt = batchedReviewPrompt;

  for (const [index, batch] of batches.entries()) {
    const number = index + 1;
    const context = JSON.stringify({
      plan: job.plan, checks: job.checks, changedFiles, diff: batch.diff, truncated: false,
      batch: { number, of: batches.length, files: batch.files }
    });
    let result;
    try {
      checkDeadline(job);
      // An oversized provider request can fall back to another provider with the same full batch.
      result = await call(job, 'review', cwd, prompt, context, reviewSchema, signal, null,
        { label: roles.review + ' ' + number + '/' + batches.length, diffBytes: Buffer.byteLength(batch.diff, 'utf8') });
    } catch (error) {
      signal.throwIfAborted();
      if (error.userRejected) throw error;
      for (const file of batch.files) unreviewedFiles.add(file);
      continue;
    }
    signal.throwIfAborted();
    review[PROVIDER] = result[PROVIDER];
    summaries.push('ชุด ' + number + '/' + batches.length + ' · ' + result.summary);
    for (const finding of result.findings) review.findings.push(finding);
  }

  review.summary = summaries.join('\n\n');
  return { review, unreviewedFiles };
}

// The pipeline supplies its scheduler and editor so review never imports it.
export function createReview({ drain, editOn }) {
  async function runReviewRounds(job, cwd, tracked, signal, resuming) {
    const fixRequest = job.fixRequest;
    const firstRound = fixRequest
      ? (fixRequest.round ??= (job.round || 0) + 1)
      : (resuming ? job.round || 0 : 0);
    // A manual request gets one review, including when the worker restarts before delivery.
    if (fixRequest) job.roundLimit = firstRound;
    const lastRound = Math.max(firstRound, job.roundLimit ?? job.settings.maxRounds);

    for (let round = firstRound; round <= lastRound; round++) {
      signal.throwIfAborted();
      checkDeadline(job);
      job.round = round;
      if (job.lastReviewedRound !== round) {
        if (fixRequest || job.lastReviewedRound === round - 1) {
          await fixReviewFindings(job, cwd, tracked, signal, fixRequest);
        }
        await reviewIntegrated(job, cwd, signal, fixRequest, { canAutoFix: !fixRequest && round < lastRound });
      }
      if (!job.review.findings.length) break;
      if (!fixRequest && round < lastRound) {
        const history = job.reviewHistory ?? [];
        const last = history.at(-1);
        if (last?.trigger === 'auto_fix' && reviewStalled(history.at(-2)?.findings, job.review.findings)) {
          addEvent(job, 'หยุดแก้ เพราะรีวิวเจอปัญหาเดิมซ้ำ',
            'ยังค้าง ' + job.review.findings.length + ' ข้อ:\n' + job.review.findings.map(findingKey).map(key => '- ' + key.detail + (key.file ? ' (' + key.file + ')' : '')).join('\n'));
          break;
        }
      }
    }
  }

  async function fixReviewFindings(job, cwd, tracked, signal, request) {
    workers.get(job.id).checking = false;
    const open = request ? request.findings : job.review.findings;
    const note = request?.note || '';
    const findings = open.length ? open.map(item => typeof item === 'string'
      ? { owner: guessOwner(job, item), detail: item } : item) : [{ owner: 'backend', detail: note }];
    const prompt = fixReviewPrompt(note);
    const result = request ?? job.reviewHistory.at(-1);

    const changedFiles = await changedFileNames(cwd, job.base, 'HEAD').catch(() => null);
    for (const role of job.single ? ['backend'] : ['backend', 'frontend']) {
      const mine = findings.filter(item => job.single || item.owner === role);
      if (!mine.length) continue;
      const stage = job.stages?.[role];
      // Stage completion and fixer attribution are saved together by editOn.
      if (stage?.status === 'done' && stage.round === job.round) continue;
      addEvent(job, request ? 'แก้ต่อ' : 'แก้ตามรีวิว', 'รอบ ' + job.round + ' · ' + roles[role] +
        (request ? ' · ' + mine.length + ' ข้อ' : ''));
      await editOn(job, role, cwd, tracked, signal, {
        branch: job.branch, action: 'fix_review', prompt,
        context: { findings: mine, ...(changedFiles?.length ? { changedFiles: changedFiles.slice(0, 60) } : {}), ...(note ? { userNote: note } : {}) },
        findingsText: mine.map(item => item.detail).join('\n') + '\n' + note,
        message: 'Relay: ' + (request ? 'extra ' : '') + 'review fixes for ' + role,
        onApplied(provider) {
          (result.fixedBy ??= []).push({ role: job.single ? 'single' : role, provider });
        }
      });
    }
  }

  function findingsFromFailedChecks(job, broken) {
    return broken.map(result => {
      const failures = result.failedTests?.map(({ name, error }) => error ? name + '\n' + error : name).join('\n\n');
      const detail = failures ? failures.slice(0, 2500) : result.output.slice(-2500);
      return {
        owner: guessOwner(job, detail + '\n' + result.output),
        detail: 'คำสั่ง ' + result.label + ' ไม่ผ่าน (exit ' + result.code + '):\n' + detail
      };
    });
  }

  async function reviewIntegrated(job, cwd, signal, request, { canAutoFix = false } = {}) {
    workers.get(job.id).checking = true;
    setImmediate(drain);
    job.checks = await verify(job, cwd, signal);
    const broken = failedChecks(job.checks);
    // When automated fix rounds remain and checks already failed, fix the failing checks first
    // before spending a full AI review call on broken code.
    if (canAutoFix && broken.length) {
      const review = {
        ok: false,
        summary: 'ข้ามการรีวิวด้วย AI ในรอบนี้เพราะคำสั่งทดสอบไม่ผ่าน ' + broken.length + ' คำสั่ง ส่งให้ AI แก้ก่อนรีวิว',
        findings: findingsFromFailedChecks(job, broken)
      };
      const history = job.reviewHistory ??= [];
      history.push({
        round: history.length + 1,
        at: Date.now(),
        trigger: job.round > 0 ? 'auto_fix' : 'initial',
        userNote: null,
        provider: null,
        ok: false,
        skippedForFailedChecks: true,
        summary: review.summary,
        findings: structuredClone(review.findings),
        fixedBy: []
      });
      job.review = review;
      job.lastReviewedRound = job.round;
      addEvent(job, 'ทดสอบ', 'ทดสอบไม่ผ่าน ' + broken.length + ' คำสั่ง — ข้ามรีวิวด้วย AI รอบนี้แล้วส่งให้แก้ก่อน');
      return;
    }
    const reviewedTip = requiresMergeApproval(job) ? await git(cwd, 'rev-parse', 'HEAD') : null;
    const tip = reviewedTip ?? 'HEAD';
    const diff = await git(cwd, 'diff', '--no-ext-diff', '--no-color', '--submodule=short', job.base, tip, '--');
    const batched = diff.length > reviewDiffLimit;
    let partial = false;
    let unreviewedFiles;
    let review;
    if (batched) {
      const changedFiles = await changedFileNames(cwd, job.base, tip) ?? [];
      signal.throwIfAborted();
      ({ review, unreviewedFiles } = await reviewBatchedDiff(job, cwd, diff, changedFiles, signal));
      partial = unreviewedFiles.size > 0;
    } else {
      try {
        review = await call(job, 'review', cwd, integratedReviewPrompt,
          JSON.stringify({ plan: job.plan, diff, truncated: false, checks: job.checks }), reviewSchema, signal, null,
          { diffBytes: Buffer.byteLength(diff, 'utf8'), onReviewDiffTruncated: () => { partial = true; } });
      } catch (error) {
        signal.throwIfAborted();
        if (error.code !== 'RELAY_CONTEXT_TOO_LARGE') throw error;
        partial = true;
        review = { summary: 'บริบทรีวิวเกินขนาดที่ AI รับได้ ต้องตรวจผลด้วยตนเอง', findings: [] };
      }
    }
    signal.throwIfAborted();
    const omittedFailures = review[PROVIDER] && !review.findings.length && broken.length;
    if (omittedFailures) {
      // Failing tests are a defect even when the reviewer did not call them out.
      review.findings = findingsFromFailedChecks(job, broken);
    }
    review.ok = !partial && !review.findings.length && !broken.length;
    if (partial) {
      review.partial = true;
      const files = unreviewedFiles ?? await changedFileNames(cwd, job.base, tip) ?? [];
      signal.throwIfAborted();
      const names = [...files];
      const detail = names.length ? 'ไฟล์ที่ยังตรวจไม่ครบ: ' + names.join(', ') : 'ต้องตรวจ diff ด้วยตนเอง';
      review.summary = [review.summary, detail].filter(Boolean).join('\n\n');
      job.events.push({ title: 'รีวิวบางส่วน', detail, at: Date.now() });
    }
    const history = job.reviewHistory ??= [];
    history.push({
      round: history.length + 1,
      at: Date.now(),
      trigger: request ? 'manual_fix' : job.round > 0 ? 'auto_fix' : 'initial',
      userNote: request?.note || null,
      provider: review[PROVIDER] ?? null,
      ok: review.ok,
      ...(partial && { partial: true }),
      summary: review.summary,
      findings: structuredClone(review.findings),
      fixedBy: request?.fixedBy ?? []
    });
    job.review = review;
    if (reviewedTip) job.reviewedTip = reviewedTip;
    job.lastReviewedRound = job.round;
    if (request) job.fixRequest = null;
    if (batched && !review[PROVIDER]) {
      setStage(job, 'review', { status: 'failed', endedAt: Date.now(), waitUntil: null });
      failStage(job, 'review');
    } else if (review[PROVIDER]) {
      finishRole(job, 'review', { provider: review[PROVIDER] }, { provider: review[PROVIDER] });
    }
    if (omittedFailures) addEvent(job, 'ทดสอบ', 'ทดสอบไม่ผ่าน ' + broken.length + ' คำสั่ง ส่ง error ให้ AI แก้');
  }

  return { runReviewRounds, reviewIntegrated };
}
