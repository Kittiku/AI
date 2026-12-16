import express from 'express';
import spawn from 'cross-spawn';
import { execFile, spawn as spawnShell } from 'node:child_process';
import { promisify, stripVTControlCharacters } from 'node:util';
import path from 'node:path';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { agentEditContext, applyEdits, applyFiles, checkpoint, editContexts, git, isSafePath, mergeWorktree, previewMerge, rebaseForMerge, removeWorktreeFolder, repository, snapshot, worktreePaths } from './git.js';
import * as chatProviders from './providers.js';
import { editSchema, listModels, names, planSchema, refreshClaudeCode, refreshCodex, reviewSchema, subtaskCheckSchema } from './providers.js';
import {
  defaultChatPanelDailyLimit, readConcurrencySettings, validChatDailyLimit, conversationTitle
} from './store.js';
import { buildStats } from './stats.js';
import { normalizeSelfUpdateSettings, restartMessages, shouldAutoRestart } from './restart.js';
import { PROFILES } from './router.js';
import { monitorFiles, recordMonitor } from './monitor.js';
import { assessCardSize, cardToJob, evaluateAcceptance, matchScopePaths, outOfScope, taskCardSchema, validateCard, validateScope } from './cards.js';
import {
  NO_WORK_NOTE, isNoWorkRole, mergeCardSubtasks, normalizeSubtasks, normalizeTeamSettings,
  runSubtaskScheduler, shouldCheckSubtask, shouldRunSubtasks
} from './team.js';
import {
  activeJobs, addEvent, approvals, beginStage, checkDeadline, closeJobStages, closeStore, configureRuntime,
  dataDir, defaults, failStage, findJob, finishBeforeRestart, finishMergeApproval, finishRole, finishStage,
  initializeState, isRestarting, jobWrites, monitor, projectMemory, queueWaits, rejected,
  rememberJob, reopenStore, requestApproval, requireJobIntake, requiresMergeApproval, restartController, roles, root,
  sameFolder, save, serverBoot, setStage, shutdownError, skipRole, slotsUsed, state, stopJob, store, track,
  waitForMergeApproval, waitingForMergeApproval, workers
} from './runtime.js';
import {
  answerChatWithRetry, autoCandidates, call, chatModelFor, CHANGED, cooldowns, dispatchProvider, jobWait,
  panelAvailability, panelCall, PROVIDER, publicQuotas, routeCandidates, routingStats, ScopeViolation, selectChatModel, todayKey
} from './calls.js';
import {
  agentEditPrompt, batchedReviewPrompt, editPrompt, fixReviewPrompt, fixSubtaskPrompt,
  integratedReviewPrompt, jobTypes, panelAnswerPrompt, panelAnswerSchema, panelCritiquePrompt, panelCritiqueSchema,
  panelSummaryPrompt, panelSummarySchema, revisedPlanPrompt, scopeText, sharedFilesPrompt, subtaskCheckPrompt,
  subtaskInstructions, teamPlanText, typeOf
} from './prompts.js';

const restartHandoff = process.env.RELAY_RESTART_HANDOFF === '1' && typeof process.send === 'function';
if (restartHandoff) delete process.env.RELAY_RESTART_HANDOFF;
const modelRoles = ['default', 'plan', 'implement', 'review', 'check'];
let httpServer;
let acceptingRequests = false;
configureRuntime({ closeServer, reopenServer, jobWait });

function hasIntegratedBuild(job) {
  const finished = stage => ['done', 'skipped'].includes(stage?.status);
  if (job.monitor) return finished(job.monitor.stages.integrate);
  return finished(job.stages?.backend) && (job.single || finished(job.stages?.frontend));
}

// Files a role needs to read: the plan's list plus any tracked path the plan or findings mention.
function filesFor(job, role, tracked, extraText = '') {
  const listed = Array.isArray(job.plan?.[role + 'Files']) ? job.plan[role + 'Files'] : [];
  const text = [job.plan?.[role], job.plan?.contract, extraText].join('\n').toLowerCase();
  return [...new Set([...listed, ...tracked.filter(name => text.includes(name.toLowerCase()))])];
}

async function checkEdits(job, cwd, response, { write, changed } = {}) {
  const blocked = response.status === 'blocked';
  const touched = blocked ? changed || [] :
    [...new Set([...(changed || []), ...response.files.map(item => item.path), ...response.edits.map(item => item.path)])];
  const unsafe = touched.filter(name => !isSafePath(name));
  if (unsafe.length) return 'แตะไฟล์ที่ไม่อนุญาต (เช่นไฟล์ลับหรือ .git): ' + unsafe.slice(0, 8).join(', ');
  const outside = outOfScope(job.scope, touched);
  if (outside.length) {
    const pathsText = (paths, empty) => {
      const text = paths?.join(', ') || empty;
      return text.length > 420 ? text.slice(0, 420) + '…' : text;
    };
    throw new ScopeViolation(cwd, 'แก้ไฟล์นอก scope ที่กำหนด: ' + pathsText(outside) +
      ' · scope ปัจจุบันกำหนดไฟล์ที่แก้ได้ (include) ' + pathsText(job.scope.include, 'ทุกไฟล์') +
      ' และไฟล์ที่ห้ามแก้ (exclude) ' + pathsText(job.scope.exclude, 'ไม่มี') +
      ' · กรุณาแก้ scope ใน Task Card ให้ตรงกับงานแล้วส่งการ์ดใหม่');
  }
  if (blocked) return 'AI แจ้งว่าทำไม่ได้: ' + response.summary;
  if (write) {
    if ((changed || []).length > 80) return 'แก้ไฟล์มากเกินไป (' + changed.length + ' ไฟล์)';
  }
  if (response.files.some(file => Buffer.byteLength(file.content) > 100_000)) return 'AI ส่งไฟล์ทั้งไฟล์ที่ใหญ่เกิน 100 KB ต้องใช้ edits แทน';
  try { await applyEdits(cwd, response.edits, { dryRun: true }); } catch (error) { return 'ผลการแก้ใช้ไม่ได้: ' + error.message; }
  const worker = workers.get(job.id);
  if (worker?.reserved && touched.length) {
    const files = touched.map(fileKey);
    const conflict = fileConflict(job, new Set(files), false);
    if (conflict) return 'ผลการแก้ใช้ไฟล์ซ้อนกับงานที่กำลังทำ: ' +
      (conflict.conflictingFiles.length ? conflict.conflictingFiles.join(', ') : conflict.conflictingJobId);
    for (const file of files) worker.files.add(file);
  }
  return '';
}

async function applyOutput(cwd, output) {
  await applyFiles(cwd, output.files);
  await applyEdits(cwd, output.edits);
}

const checkOutputLimit = 6_000;
const failureDetailsLimit = 4_000;
const failureNameLimit = 300;
const failureErrorLimit = 1_200;

function collectCheckOutput(child, label) {
  let output = '';
  const failedTests = [];
  let detailsLength = 2; // The brackets in the serialized failedTests array.

  // Track lines per stream so a partial stderr line cannot split a TAP record on stdout.
  const flush = [child.stdout, child.stderr].map(stream => {
    let pending = '';
    let failure;
    let diagnostic = false;
    let blockIndent = null;

    function recordFailure() {
      if (failure) {
        const length = JSON.stringify(failure).length + Number(failedTests.length > 0);
        if (detailsLength + length <= failureDetailsLimit) {
          failedTests.push(failure);
          detailsLength += length;
        }
      }
      failure = null;
      diagnostic = false;
      blockIndent = null;
    }

    function readLine(rawLine) {
      const plain = stripVTControlCharacters(rawLine);
      const line = plain.trim();
      const indent = plain.length - plain.trimStart().length;
      if (blockIndent !== null) {
        if (!line || indent > blockIndent) {
          const separator = failure.error ? '\n' : '';
          failure.error = (failure.error + separator + line).slice(0, failureErrorLimit);
          return;
        }
        blockIndent = null;
      }
      if (/^(?:not )?ok(?:\s|$)|^1\.\.\d+\b/.test(line)) {
        recordFailure();
        if (!/^not ok(?:\s|$)/.test(line) || /\s+#\s*(?:TODO|SKIP)\b/i.test(line)) return;
        const name = line.replace(/^not ok(?:\s+\d+(?=\s|$))?(?:\s+-(?=\s|$))?\s*/, '') || line;
        failure = { name: name.slice(0, failureNameLimit), error: '' };
        return;
      }
      if (!failure) return;
      if (line === '---') { diagnostic = true; return; }
      if (line === '...') { recordFailure(); return; }
      if (!diagnostic) return;

      const message = /^(?:error|message):\s*(.*)$/.exec(line);
      if (!message || failure.error) return;
      const value = message[1];
      if (/^[|>][+-]?$/.test(value)) blockIndent = indent;
      else if (value.startsWith("'") && value.endsWith("'")) {
        failure.error = value.slice(1, -1).replaceAll("''", "'").slice(0, failureErrorLimit);
      } else {
        let error = value;
        if (value.startsWith('"') && value.endsWith('"')) {
          try { error = JSON.parse(value); } catch {}
        }
        failure.error = error.slice(0, failureErrorLimit);
      }
    }

    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      output = (output + chunk).slice(-checkOutputLimit);
      let start = 0;
      for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
        // A check can print arbitrarily long lines. Retain just enough to read the TAP fields.
        pending += chunk.slice(start, Math.min(end, start + checkOutputLimit - pending.length));
        readLine(pending);
        pending = '';
        start = end + 1;
      }
      pending += chunk.slice(start, start + checkOutputLimit - pending.length);
    });

    return () => {
      if (pending) readLine(pending);
      pending = '';
      recordFailure();
    };
  });

  return (code, error) => {
    flush.forEach(finish => finish());
    return { label, code: code ?? -1,
      output: error ? (output + '\n' + error.message).slice(-checkOutputLimit) : output,
      ...(failedTests.length && { failedTests: failedTests.slice() }) };
  };
}

async function npm(cwd, args, signal) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|ANTHROPIC_API_KEY|CODEX_THREAD_ID)$/i.test(key)));
    const child = spawn('npm', args, { cwd, env, signal: AbortSignal.any([signal, AbortSignal.timeout(240_000)]), windowsHide: true });
    const result = collectCheckOutput(child, 'npm ' + args.join(' '));
    child.on('error', reject);
    child.on('close', code => resolve(result(code)));
  });
}

async function verify(job, cwd, signal) {
  if (!job.runChecks) {
    finishStage(job, 'checks', 'skipped', { round: job.round || 0, startedAt: null });
    return [];
  }
  beginStage(job, 'checks', 'run_check', job.branch, job.round || 0);
  setStage(job, 'checks', { status: 'running', startedAt: Date.now(), endedAt: null, round: job.round || 0 });
  const results = await runChecks(job, cwd, signal);
  signal.throwIfAborted();
  // A null code means no check was available to run.
  const nothingRan = results.every(result => result.code === null);
  const status = nothingRan ? 'skipped' : failedChecks(results).length ? 'warning' : 'done';
  setStage(job, 'checks', { status, note: nothingRan ? 'ไม่มีคำสั่งทดสอบ ตั้งได้ในหน้าโปรเจกต์' : '', endedAt: Date.now() });
  finishStage(job, 'checks', status);
  return results;
}

const isLink = name => { try { return lstatSync(name).isSymbolicLink(); } catch { return false; } };

// node_modules folders of the user's checkout: at the root and one level down (a package in a subfolder, like relay/).
function dependencyDirs(repo) {
  const found = ['node_modules'];
  let entries = [];
  try { entries = readdirSync(repo, { withFileTypes: true }); } catch {}
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' &&
      existsSync(path.join(repo, entry.name, 'package.json'))) found.push(entry.name + '/node_modules');
  }
  return found;
}

// Link the checkout's installed dependencies into a job worktree so checks and agents can use them without reinstalling.
// Only folders git ignores are linked, so they never count as changes. Links are junctions on Windows.
async function linkDependencies(job, cwd) {
  const linked = [];
  for (const relative of dependencyDirs(job.repo)) {
    const source = path.join(job.repo, ...relative.split('/'));
    const target = path.join(cwd, ...relative.split('/'));
    if (!existsSync(source) || isLink(source) || existsSync(target) || isLink(target) || !existsSync(path.dirname(target))) continue;
    // The trailing slash makes git treat the (not yet linked) path as a folder, so 'node_modules/' patterns match.
    const ignored = await git(cwd, 'check-ignore', '-q', '--', relative + '/').then(() => true, () => false);
    if (!ignored) continue;
    try { symlinkSync(source, target, 'junction'); linked.push(relative); } catch {}
  }
  return linked;
}

// Remove the links (never their targets) before a worktree folder is deleted.
function unlinkDependencies(cwd) {
  for (const relative of dependencyDirs(cwd)) {
    const target = path.join(cwd, ...relative.split('/'));
    if (isLink(target)) { try { rmSync(target, { force: true }); } catch {} }
  }
}

async function runChecks(job, cwd, signal) {
  if (job.checkCommands?.length) return runCommands(job, cwd, signal);
  let manifest = readCheckManifest(cwd);
  let steps = ['test', 'build'].filter(name => manifest?.scripts?.[name]);
  let prefix = [];
  if (!steps.length) {
    // Relay's package lives under relay/ in a checkout of this repository.
    const nested = readCheckManifest(path.join(cwd, 'relay'));
    if (nested?.scripts?.build) {
      manifest = nested;
      steps = ['build'];
      prefix = ['--prefix', 'relay'];
    }
  }
  if (!manifest) return [{ label: 'package.json', code: null, output: 'ไม่พบ package.json สำหรับทดสอบ และโปรเจกต์นี้ยังไม่ได้ตั้งคำสั่งทดสอบ' }];
  if (!steps.length) return [{ label: 'npm', code: null, output: 'ไม่พบสคริปต์ test หรือ build' }];
  const results = [];
  const linkedModules = isLink(path.join(cwd, ...(prefix.length ? [prefix[1]] : []), 'node_modules'));
  // A linked node_modules is the user's own folder: never reinstall into it (npm ci would empty it).
  if (linkedModules) addEvent(job, 'ทดสอบ', 'ใช้ node_modules จากโปรเจกต์ ไม่ต้องติดตั้งใหม่');
  else if (Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).length) {
    addEvent(job, 'ทดสอบ', 'เตรียม dependencies จาก lockfile');
    const install = await npm(cwd, [...prefix, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], signal);
    if (install.code !== 0) return [install];
  }
  for (const step of steps) {
    signal.throwIfAborted();
    const args = [...prefix, 'run', step];
    addEvent(job, 'ทดสอบ', 'npm ' + args.join(' '));
    results.push(await npm(cwd, args, signal));
  }
  return results;
}

function readCheckManifest(cwd) {
  try { return JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')); }
  catch { return null; }
}

// Test commands the user set on the project, run through the system shell in the job's worktree.
async function runCommands(job, cwd, signal) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|ANTHROPIC_API_KEY|CODEX_THREAD_ID)$/i.test(key)));
  const results = [];
  for (const command of job.checkCommands) {
    signal.throwIfAborted();
    addEvent(job, 'ทดสอบ', command);
    results.push(await new Promise(resolve => {
      const child = spawnShell(command, { cwd, env, shell: true, windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]) });
      const result = collectCheckOutput(child, command);
      child.on('error', error => resolve(result(-1, error)));
      child.on('close', code => resolve(result(code)));
    }));
  }
  return results;
}

const failedChecks = checks => (checks || []).filter(result => result.code !== 0 && result.code !== null);
function guessOwner(job, text) {
  const lower = text.toLowerCase();
  const mentions = role => (job.plan?.[role + 'Files'] || []).some(name => lower.includes(String(name).toLowerCase()));
  return mentions('frontend') && !mentions('backend') ? 'frontend' : 'backend';
}

async function work(job, signal) {
  const built = hasIntegratedBuild(job);
  beginStage(job, 'prepare', 'prepare_worktree', job.branch, job.fixRequest?.round ?? job.round ?? 0);
  const workRoot = path.join(dataDir, 'worktrees', job.id);
  mkdirSync(workRoot, { recursive: true });
  const integrated = path.join(workRoot, 'combined');
  // Resuming starts from the earlier job's branch so finished Backend and Frontend work is kept.
  const resumeTip = job.resumeBranch ? await git(job.repo, 'rev-parse', '--verify', job.resumeBranch).catch(() => null) : null;
  const startPoint = resumeTip || job.base;
  // `resuming`: the app restarted while this job ran. Reuse its worktree and skip steps that already finished.
  const resuming = Boolean(job.resuming);
  if (resuming) await clearSubtaskWorktrees(job.repo, workRoot);
  if (resuming && existsSync(integrated)) {
    await git(integrated, 'reset', '--hard').catch(() => {});
  } else {
    await git(job.repo, 'worktree', 'prune').catch(() => {});
    const branchExists = await git(job.repo, 'rev-parse', '--verify', 'refs/heads/' + job.branch).then(() => true, () => false);
    await git(job.repo, 'worktree', 'add', ...(branchExists ? [integrated, job.branch] : ['-b', job.branch, integrated, startPoint]));
  }
  job.worktree = integrated;
  addEvent(job, 'Git worktree', integrated);
  const linked = await linkDependencies(job, integrated);
  if (linked.length) addEvent(job, 'Git worktree', 'ลิงก์ dependencies จากโปรเจกต์ (ไม่ติดตั้งใหม่): ' + linked.join(', '));
  const original = await snapshot(integrated);
  signal.throwIfAborted();
  finishStage(job, 'prepare', 'done');
  if (job.plan) {
    if (job.cardSubtasks && !job.plan.subtasksFromCard) {
      job.plan = mergeCardSubtasks(job.plan, job.cardSubtasks, job.settings.team?.maxSubtasks);
    }
    addEvent(job, roles.plan, resuming ? 'ใช้แผนที่ทำไว้แล้ว' : 'ใช้แผนจากงานเดิม ไม่เรียก AI ซ้ำ');
    if (job.stages?.plan?.status !== 'done') setStage(job, 'plan', { status: 'done', provider: 'reused', startedAt: Date.now(), endedAt: Date.now() });
    if (job.monitor?.stages.plan?.status !== 'done') {
      const { provider, round, startedAt, endedAt } = job.stages.plan;
      finishStage(job, 'plan', 'done', { branch: job.branch, provider, round: round ?? 0, startedAt, endedAt });
    }
  } else await makePlan(job, integrated, original, signal, typeOf(job).plan);
  const tracked = JSON.parse(original).trackedPaths;

  // Approval gate after planning: approve, ask for a revised plan with a note, or stop.
  if (job.approvalGates?.includes('after_plan') && !job.planApproved) {
    for (;;) {
      const decision = await requestApproval(job, 'plan', 'ตรวจแผนก่อนให้ AI ลงมือแก้โค้ด', signal, ['plan']);
      if (decision.decision === 'approve') {
        job.planApproved = true;
        addEvent(job, 'อนุมัติ', 'อนุมัติแผนแล้ว' + (decision.note ? ': ' + decision.note : ''));
        break;
      }
      if (decision.decision === 'reject') throw rejected('ผู้ใช้ไม่อนุมัติแผน' + (decision.note ? ': ' + decision.note : ''));
      addEvent(job, roles.plan, 'ผู้ใช้ขอแก้แผน: ' + decision.note);
      await makePlan(job, integrated, original, signal, revisedPlanPrompt(job, decision.note));
    }
  }

  const priorFiles = (resumeTip || (resuming && built))
    ? await changedFileNames(integrated, job.base, 'HEAD', { includeRenameSources: true }) : null;
  await reserveFiles(job, signal, priorFiles ?? []);

  if (resumeTip && !built) {
    addEvent(job, 'ทำต่อ', 'ใช้ผล Backend และ Frontend จาก branch ' + job.resumeBranch + ' แล้วไปขั้นทดสอบและรีวิวต่อ');
    for (const role of job.single ? ['backend'] : ['backend', 'frontend']) {
      if (isNoWorkRole(job.plan, role)) skipRole(job, role, NO_WORK_NOTE);
      else finishRole(job, role, { provider: 'reused', startedAt: Date.now() });
    }
    finishStage(job, 'integrate', 'skipped', { branch: job.branch });
  } else if (resuming && built) {
    if (!job.fixRequest) addEvent(job, 'ทำต่อ', 'Backend และ Frontend เสร็จไว้แล้ว ไปขั้นทดสอบและรีวิวต่อ');
    if (!job.monitor.stages.integrate) finishStage(job, 'integrate', 'skipped', { branch: job.branch });
  } else {
    if (resuming) {
      // A half-finished build is redone from the start: drop leftover role worktrees, branches and commits.
      for (const key of ['backend', 'frontend', 'integrate', 'checks', 'review', 'delivery']) {
        delete job.monitor.stages[key];
        if (job.stages) delete job.stages[key];
      }
      save();
      for (const role of ['backend', 'frontend']) {
        unlinkDependencies(path.join(workRoot, role));
        await git(job.repo, 'worktree', 'remove', '--force', path.join(workRoot, role)).catch(() => {});
        await git(job.repo, 'worktree', 'prune').catch(() => {});
        await git(job.repo, 'branch', '-D', job.branch + '-' + role).catch(() => {});
      }
      await git(integrated, 'reset', '--hard', startPoint);
    }
    job.round = 0;
    await build(job, signal, workRoot, integrated, tracked);
  }
  job.resuming = false;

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
        await fixReviewFindings(job, integrated, tracked, signal, fixRequest);
      }
      await reviewIntegrated(job, integrated, signal, fixRequest);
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
  beginStage(job, 'delivery', 'finish', job.branch, job.round || 0);
  const deliveredTip = await git(integrated, 'rev-parse', 'HEAD').catch(() => null);
  const [changed, diffStat] = await Promise.all([
    changedFileNames(integrated, job.base, deliveredTip ?? 'HEAD'),
    readDiffStat(integrated, job.base, deliveredTip ?? 'HEAD')
  ]);
  signal.throwIfAborted();
  job.deliveredTip = deliveredTip;
  job.diffStat = diffStat;
  const needsReview = Boolean(job.review.partial || job.review.findings.length || failedChecks(job.checks).length);
  job.changedFiles = (changed ?? []).slice(0, 50);
  finishStage(job, 'delivery', needsReview ? 'warning' : 'done', { changedFiles: monitorFiles(changed) });
  job.status = needsReview ? 'needs_review' : 'complete';
  job.events.push({ title: 'ส่งมอบ', detail: 'ผลลัพธ์อยู่บน branch ' + job.branch, at: Date.now() });
  if (!needsReview && requiresMergeApproval(job)) {
    waitForMergeApproval(job, { target: job.baseBranch, tip: job.reviewedTip });
  } else rememberJob(job);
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

async function fixReviewFindings(job, cwd, tracked, signal, request) {
  workers.get(job.id).checking = false;
  const open = request ? request.findings : job.review.findings;
  const note = request?.note || '';
  const findings = open.length ? open.map(item => typeof item === 'string'
    ? { owner: guessOwner(job, item), detail: item } : item) : [{ owner: 'backend', detail: note }];
  const prompt = fixReviewPrompt(note);
  const result = request ?? job.reviewHistory.at(-1);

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
      context: { findings: mine, ...(note ? { userNote: note } : {}) },
      findingsText: mine.map(item => item.detail).join('\n') + '\n' + note,
      message: 'Relay: ' + (request ? 'extra ' : '') + 'review fixes for ' + role,
      onApplied(provider) {
        (result.fixedBy ??= []).push({ role: job.single ? 'single' : role, provider });
      }
    });
  }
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

async function reviewIntegrated(job, cwd, signal, request) {
  workers.get(job.id).checking = true;
  setImmediate(drain);
  job.checks = await verify(job, cwd, signal);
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
  const broken = failedChecks(job.checks);
  const omittedFailures = review[PROVIDER] && !review.findings.length && broken.length;
  if (omittedFailures) {
    // Failing tests are a defect even when the reviewer did not call them out.
    review.findings = broken.map(result => {
      const failures = result.failedTests?.map(({ name, error }) => error ? name + '\n' + error : name).join('\n\n');
      const detail = failures ? failures.slice(0, 2500) : result.output.slice(-2500);
      return { owner: guessOwner(job, detail + '\n' + result.output),
        detail: 'คำสั่ง ' + result.label + ' ไม่ผ่าน (exit ' + result.code + '):\n' + detail };
    });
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

async function makePlan(job, cwd, original, signal, prompt) {
  const plan = await call(job, 'plan', cwd, prompt + teamPlanText(job, defaults.team), planContext(job, original), planSchema, signal);
  signal.throwIfAborted();
  job.plan = mergeCardSubtasks(plan, job.cardSubtasks, job.settings.team?.maxSubtasks);
  finishRole(job, 'plan');
}

function planContext(job, original) {
  return JSON.stringify({ project: projectMemory(job), repo: JSON.parse(original) });
}

async function changedFileNames(cwd, from, to, { includeRenameSources = false } = {}) {
  const renameOptions = includeRenameSources ? ['--no-renames'] : [];
  const output = await git(cwd, 'diff', '--no-ext-diff', '--name-only', ...renameOptions, '-z', from, to, '--').catch(() => null);
  return output === null ? null : output.split('\0').filter(Boolean);
}

async function readDiffStat(cwd, from, to) {
  const output = await git(cwd, 'diff', '--no-ext-diff', '--numstat', '-z', from, to, '--').catch(() => null);
  if (output === null) return null;
  const stat = { files: 0, additions: 0, deletions: 0 };
  const entries = output.split('\0');
  for (let index = 0; index < entries.length - 1; index++) {
    const record = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(entries[index]);
    if (!record) return null;
    const [, additions, deletions, name] = record;
    stat.files++;
    stat.additions += additions === '-' ? 0 : Number(additions);
    stat.deletions += deletions === '-' ? 0 : Number(deletions);
    // Renames and copies have an empty path followed by two NUL-delimited paths.
    if (!name) index += 2;
  }
  return stat;
}

async function editOn(job, role, cwd, tracked, signal, {
  branch, message, action = 'implement', prompt = '', context = {}, findingsText = '', onOutput, onProvider, onApplied, routeKey
}) {
  const quiet = Boolean(routeKey);
  if (!quiet) {
    if (job.stages?.[role]?.status === 'skipped') {
      // Review fixes use the combined worktree, including roles that had no work during the build.
      setStage(job, role, { status: 'running', provider: null, startedAt: Date.now(), endedAt: null, note: null });
    }
    beginStage(job, role, action, branch, job.round || 0);
  }
  const requiredFiles = [...new Set([...(context.subtask?.files || []), ...filesFor(job, role, tracked, findingsText)])];
  const fields = { plan: job.plan, project: projectMemory(job), ...context };
  const contextForAttempt = async ({ provider, write }) => {
    if (write) return { context: await agentEditContext(cwd, fields, requiredFiles) };
    const priorChanges = context.subtask ? await changedFileNames(cwd, job.base, 'HEAD') : null;
    return editContexts(cwd, fields, requiredFiles, priorChanges ?? [], { includeGeminiCliContext: provider === 'gemini' });
  };
  const output = await call(job, role, cwd, ({ write }) => (write ? agentEditPrompt(job, role) : editPrompt(role) + scopeText(job)) + prompt,
    contextForAttempt, editSchema, signal,
    (response, attempt) => checkEdits(job, cwd, response, attempt),
    { edit: true, action, quiet, routeKey, subtask: context.subtask, onProvider });
  signal.throwIfAborted();
  onOutput?.(output);
  await applyOutput(cwd, output);
  // Stage exactly what the agent changed, including new files.
  if (output[CHANGED]?.length) await git(cwd, '--literal-pathspecs', 'add', '-A', '--', ...output[CHANGED]);
  signal.throwIfAborted();
  // Commit only what this attempt produced (the agent's changed files and the JSON files/edits), not other staged files.
  const accepted = [...new Set([...(output[CHANGED] || []), ...(output.files || []).map(item => item.path), ...(output.edits || []).map(item => item.path)])];
  const tip = await checkpoint(cwd, message, accepted);
  if (!quiet) {
    const changedFiles = monitorFiles(tip ? await changedFileNames(cwd, tip + '^', tip) : []);
    signal.throwIfAborted();
    if (tip) onApplied?.(output[PROVIDER] ?? null);
    finishRole(job, role, { note: output.status === 'no_work' ? 'ไม่มีงานส่วนนี้' : '' }, { changedFiles });
  }
  return tip;
}

// Return the role's runnable subtasks, or null for a whole-role edit.
function subtasksFor(job, role) {
  const settings = job.settings.team || defaults.team;
  const planned = job.plan?.[role + 'Tasks'];
  if (!Array.isArray(planned) || !shouldRunSubtasks(job.plan, settings, planned.length)) return null;
  const selected = planned.map((task, index) => ({ task, number: index + 1 }))
    .filter(({ task }) => task?.title && task?.goal).slice(0, settings.maxSubtasks);
  const numbers = new Map(selected.map(({ number }, index) => [number, index + 1]));
  const tasks = selected.map(({ task, number }) => {
    const dependencies = Array.isArray(task.dependsOn) ? task.dependsOn : [];
    const missing = dependencies.find(dependency => Number.isInteger(dependency) &&
      dependency >= 1 && dependency <= planned.length && !numbers.has(dependency));
    if (missing !== undefined) {
      const removed = planned[missing - 1];
      const reason = removed?.title && removed?.goal
        ? 'เกินเพดานงานย่อย ' + settings.maxSubtasks + ' ชิ้น'
        : 'ขาดชื่อหรือเป้าหมาย';
      throw Error(roles[role] + ' งานย่อย #' + number + ' ต้องรอ #' + missing + ' แต่ชิ้นที่รอ' + reason + ' กรุณาแก้แผนก่อนเริ่มงาน');
    }
    return { ...task, dependsOn: dependencies.map(dependency => numbers.get(dependency)) };
  });
  return shouldRunSubtasks(job.plan, settings, tasks.length) ? normalizeSubtasks(tasks) : null;
}

async function runTeam(job, role, cwd, branch, tracked, signal, tasks) {
  const settings = job.settings.team || defaults.team;
  const parallel = settings.parallel > 1;
  const checking = shouldCheckSubtask(settings.check, job.plan?.complexity);
  const prerequisites = new Set(tasks.flatMap(task => task.dependsOn));
  const preferences = [...new Set(tasks.map(task => task.prefer))];
  const done = [];
  let lastProvider = null;
  const temporary = new Map();
  job.team ??= {};
  const items = job.team[role] = tasks.map((task, index) => ({
    id: index + 1, title: String(task.title).slice(0, 160), goal: String(task.goal).slice(0, 2000),
    files: (task.files || []).slice(0, job.plan.subtasksFromCard ? 50 : 30), acceptance: String(task.acceptance).slice(0, 1000),
    dependsOn: task.dependsOn, prefer: task.prefer ?? null, waitingOn: [], status: 'pending',
    provider: null, checker: null, summary: '', check: '', fixes: 0
  }));
  const source = job.plan.subtasksFromCard ? 'ใช้รายการจาก Task Card จำนวน ' : 'หัวหน้าแบ่งงานเป็น ';
  addEvent(job, roles[role], source + items.length + ' งานย่อย: ' + items.map(item => item.id + '. ' + item.title).join(' · '));

  try {
    if (parallel) {
      beginStage(job, role, 'subtask', branch, job.round || 0);
      setStage(job, role, { status: 'running', provider: null, startedAt: Date.now(), endedAt: null, waitUntil: null });
    }
    await runSubtaskScheduler({
      tasks, teamParallel: settings.parallel,
      availableProviders: () => {
        if (job.settings.routing?.mode === 'auto') {
          return routeCandidates(role, job.settings, job).filter(item => !item.blocked).length;
        }
        const available = new Set();
        for (const prefer of preferences) {
          for (const candidate of routeCandidates(role, job.settings, job, { subtask: { prefer } })) {
            if (!candidate.blocked) available.add(candidate.provider);
          }
        }
        return available.size;
      },
      signal,
      onWaiting(_task, waitingOn, number) {
        Object.assign(items[number - 1], { status: waitingOn.length ? 'waiting' : 'pending', waitingOn });
        save();
      },
      async runSubtask(_task, number) {
        if (!parallel) return executeOnRoleBranch(number);
        const item = items[number - 1];
        const subtaskCwd = path.join(path.dirname(cwd), role + '-subtask-' + number);
        try {
          const start = await git(cwd, 'rev-parse', 'HEAD');
          signal.throwIfAborted();
          // A detached HEAD holds the subtask's commits until merge and leaves no temporary branch ref.
          await git(job.repo, 'worktree', 'add', '--detach', subtaskCwd, start);
          temporary.set(number, subtaskCwd);
          await linkDependencies(job, subtaskCwd);
        } catch (error) {
          item.status = signal.aborted ? 'cancelled' : 'failed';
          save();
          throw error;
        }
        return execute(item, subtaskCwd);
      },
      async mergeSubtask(_task, tip, number) {
        const outcome = tip ? await mergeWorktree(cwd, tip) : { conflict: false };
        // The subtask's work is already merged into the role branch here; a folder that will not go away is a
        // leftover to report, not a reason to fail the role.
        await removeWorktree(job.repo, temporary.get(number))
          .catch(error => addEvent(job, 'Git worktree', 'ลบ worktree ของงานย่อย #' + number + ' ไม่สำเร็จ (งานรวมแล้ว ไม่กระทบผล): ' + error.message.slice(0, 300)));
        temporary.delete(number);
        if (!outcome.conflict) remember(items[number - 1]);
        return outcome;
      },
      rerunSequential(_task, number) {
        addEvent(job, 'รวมงาน', roles[role] + ' งานย่อย #' + number + ' แก้ไฟล์ชนกัน ให้ทำใหม่บนโค้ดที่รวมแล้ว');
        return executeOnRoleBranch(number);
      }
    });
    const head = await git(cwd, 'rev-parse', 'HEAD');
    if (parallel) {
      const changedFiles = monitorFiles(await changedFileNames(cwd, job.base, head));
      signal.throwIfAborted();
      finishRole(job, role, { provider: lastProvider, note: '' }, { provider: lastProvider, changedFiles });
    }
    return head === job.base ? null : head;
  } catch (error) {
    for (const item of items) {
      if (item.status === 'waiting' || (signal.aborted && item.status === 'pending')) {
        item.status = signal.aborted ? 'cancelled' : 'pending';
      }
      item.waitingOn = [];
    }
    save();
    throw error;
  } finally {
    const removals = await Promise.allSettled([...temporary.values()].map(worktree => removeWorktree(job.repo, worktree)));
    for (const result of removals) {
      if (result.status === 'rejected') addEvent(job, 'Git worktree', result.reason.message.slice(0, 500));
    }
  }

  function remember(item) {
    done.push({ number: item.id, title: item.title, summary: item.summary });
    lastProvider = item.provider ?? lastProvider;
  }

  async function executeOnRoleBranch(number) {
    const item = items[number - 1];
    const result = await execute(item, cwd);
    remember(item);
    return result;
  }

  async function execute(item, worktree) {
    const label = item.id + '/' + items.length;
    const brief = {
      subtask: { number: item.id, of: items.length, title: item.title, goal: item.goal, files: item.files, acceptance: item.acceptance,
        ...(parallel || item.dependsOn.length ? { dependsOn: item.dependsOn } : {}), ...(item.prefer ? { prefer: item.prefer } : {}) },
      finishedSubtasks: done.slice()
    };
    const subtaskPrompt = subtaskInstructions(item, label, worktree !== cwd, branch === job.branch);
    const routeKey = parallel ? Symbol('subtask ' + role + ' ' + item.id) : undefined;
    const onProvider = provider => {
      if (item.provider === provider) return;
      item.provider = provider;
      save();
    };
    try {
      signal.throwIfAborted();
      checkDeadline(job);
      const startCommit = await git(worktree, 'rev-parse', 'HEAD');
      Object.assign(item, { status: 'running', waitingOn: [], provider: null, checker: null, summary: '', check: '', fixes: 0 });
      save();
      let output;
      let tip = await editOn(job, role, worktree, tracked, signal, {
        branch, action: 'subtask', prompt: subtaskPrompt, context: brief, findingsText: [item.goal, ...item.files].join('\n'),
        message: ('Relay: ' + role + ' ' + label + ' ' + item.title).slice(0, 200),
        onOutput: value => { output = value; }, onProvider, routeKey
      });
      item.summary = String(output.summary || '').slice(0, 600);
      let diff = await git(worktree, 'diff', '--no-ext-diff', startCommit, 'HEAD', '--');
      if (!diff.trim()) {
        item.status = output.status === 'no_work' ? 'skipped' : 'passed';
        item.check = output.status === 'no_work' ? 'ไม่มีงานในส่วนนี้' : 'ไม่มีการแก้ไฟล์';
      } else if (!checking) {
        item.status = 'passed';
      } else {
        const checkLabel = 'ตรวจงานย่อย ' + roles[role] + ' ' + label;
        for (;;) {
          item.status = 'checking';
          save();
          const verdict = await call(job, 'review', worktree, subtaskCheckPrompt(parallel),
            JSON.stringify({ ...brief, contract: job.plan?.contract, diff: diff.slice(0, 60_000) }),
            subtaskCheckSchema, signal, null,
            { quiet: true, label: checkLabel, action: 'check_subtask', diffBytes: Buffer.byteLength(diff, 'utf8'),
              routeKey, implementer: parallel ? item.provider : null });
          signal.throwIfAborted();
          item.checker = verdict[PROVIDER];
          item.check = String(verdict.summary || '').slice(0, 600);
          if (verdict.verdict === 'pass' || !verdict.problems.length) { item.status = 'passed'; break; }
          if (item.fixes >= 1) {
            item.status = 'warning';
            item.check += (item.check ? ' · ' : '') + 'ยังเหลือ: ' + verdict.problems.slice(0, 5).join(' / ');
            if (prerequisites.has(item.id)) {
              throw Error(roles[role] + ' งานย่อย #' + item.id + ' ยังไม่ผ่านการตรวจหลังแก้ 1 รอบ จึงเริ่มงานที่รอชิ้นนี้ไม่ได้');
            }
            addEvent(job, roles[role], 'งานย่อย ' + label + ' ยังไม่ผ่านหลังแก้ 1 รอบ ส่งต่อให้รีวิวรวมตัดสิน');
            break;
          }
          item.fixes++;
          item.status = 'fixing';
          save();
          addEvent(job, roles[role], 'หัวหน้าส่งงานย่อย ' + label + ' กลับไปแก้: ' + verdict.problems.slice(0, 3).join(' / ').slice(0, 400));
          const fixTip = await editOn(job, role, worktree, tracked, signal, {
            branch, action: 'fix_subtask', prompt: subtaskPrompt + fixSubtaskPrompt(verdict.problems),
            context: { ...brief, problems: verdict.problems }, findingsText: verdict.problems.join('\n'), routeKey,
            message: ('Relay: ' + role + ' ' + label + ' fixes').slice(0, 200), onProvider
          });
          tip = fixTip || tip;
          diff = await git(worktree, 'diff', '--no-ext-diff', startCommit, 'HEAD', '--');
        }
      }
      save();
      return tip;
    } catch (error) {
      const ownScopeViolation = error instanceof ScopeViolation && error.cwd === worktree;
      if (item.status !== 'warning') item.status = signal.aborted && !ownScopeViolation ? 'cancelled' : 'failed';
      save();
      throw error;
    }
  }
}

async function removeWorktree(repo, cwd) {
  // Windows can keep the folder locked briefly after the AI process exits; removeWorktreeFolder retries and
  // cleans up a folder git has already forgotten.
  unlinkDependencies(cwd);
  await removeWorktreeFolder(repo, cwd);
}

async function clearSubtaskWorktrees(repo, workRoot) {
  for (const entry of await worktreePaths(repo)) {
    const cwd = path.resolve(entry);
    if (sameFolder(path.dirname(cwd), workRoot) && /^(backend|frontend)-subtask-[1-9]\d*$/.test(path.basename(cwd))) {
      await removeWorktree(repo, cwd);
    }
  }
}

// Backend and Frontend work in parallel worktrees, then their commits are combined.
// When the two changed the same lines, the second role redoes its part on top of the combined code.
async function build(job, signal, workRoot, integrated, tracked) {
  const order = job.single ? ['backend'] : ['backend', 'frontend'];
  // Validate both role plans before either role starts implementation.
  const roleTasks = order.map(role => subtasksFor(job, role));
  const hadSubtasks = job.team?.backend?.length || job.team?.frontend?.length;
  job.team = {};
  if (hadSubtasks) save();
  if (job.single) skipRole(job, 'frontend', isNoWorkRole(job.plan, 'frontend') ? NO_WORK_NOTE : 'งานประเภทนี้ใช้ AI ลงมือทำตัวเดียว');
  const results = await Promise.allSettled(order.map(async (role, index) => {
    signal.throwIfAborted();
    if (isNoWorkRole(job.plan, role)) {
      skipRole(job, role, NO_WORK_NOTE);
      return null;
    }
    const cwd = path.join(workRoot, role);
    const branch = job.branch + '-' + role;
    beginStage(job, role, 'prepare_worktree', null, job.round || 0);
    let created = false;
    try {
      await git(job.repo, 'worktree', 'add', '-b', branch, cwd, job.base);
      created = true;
      await linkDependencies(job, cwd);
      signal.throwIfAborted();
      const tasks = roleTasks[index];
      const merge = Boolean(tasks && job.settings.team.parallel > 1);
      const tip = tasks
        ? await runTeam(job, role, cwd, branch, tracked, signal, tasks)
        : await editOn(job, role, cwd, tracked, signal, { branch, message: 'Relay: ' + role });
      return { tip, merge };
    } catch (error) {
      if (!signal.aborted) {
        setStage(job, role, { status: 'failed', endedAt: Date.now(), waitUntil: null });
        failStage(job, role);
      }
      throw error;
    } finally {
      if (created) {
        await removeWorktree(job.repo, cwd).catch(error => addEvent(job, 'Git worktree', error.message.slice(0, 500)));
      }
    }
  }));
  signal.throwIfAborted();
  beginStage(job, 'integrate', 'integrate', job.branch, job.round || 0);
  const before = await git(integrated, 'rev-parse', 'HEAD').catch(() => null);
  for (const [index, role] of order.entries()) {
    signal.throwIfAborted();
    const result = results[index];
    if (result.status === 'rejected' || !result.value?.tip) continue;
    const { tip, merge } = result.value;
    let conflict = false;
    if (merge) {
      // Parallel subtasks can produce merge commits on the role branch.
      ({ conflict } = await mergeWorktree(integrated, tip));
    } else {
      try {
        await git(integrated, '-c', 'user.name=Relay', '-c', 'user.email=relay@localhost', 'cherry-pick', job.base + '..' + tip);
      } catch {
        await git(integrated, 'cherry-pick', '--abort').catch(() => {});
        conflict = true;
      }
    }
    if (conflict) {
      addEvent(job, 'รวมงาน', roles[role] + ' แก้ไฟล์ชนกับอีกส่วน ให้ AI ทำส่วนนี้ใหม่บนโค้ดที่รวมแล้ว');
      if (job.plan?.subtasksFromCard && roleTasks[index]) {
        await runTeam(job, role, integrated, job.branch, tracked, signal, roleTasks[index]);
      } else {
        await editOn(job, role, integrated, tracked, signal, {
          branch: job.branch, prompt: sharedFilesPrompt,
          message: 'Relay: ' + role + ' (re-applied after conflict)'
        });
      }
    }
  }
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const changedFiles = monitorFiles(before ? await changedFileNames(integrated, before, 'HEAD') : null);
  signal.throwIfAborted();
  finishStage(job, 'integrate', 'done', { changedFiles });
}

const fileKey = name => name.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '').toLowerCase();
const pathsOverlap = (a, b) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');

function plannedFiles(job) {
  const files = new Set();
  for (const role of ['backend', 'frontend']) {
    const listed = job.plan?.[role + 'Files'];
    const subtasks = job.plan?.[role + 'Tasks'];
    const names = [
      ...(Array.isArray(listed) ? listed : []),
      ...(Array.isArray(subtasks) ? subtasks.flatMap(task => Array.isArray(task?.files) ? task.files : []) : [])
    ];
    for (const file of names) {
      if (typeof file !== 'string') continue;
      const key = fileKey(file);
      if (isSafePath(key)) files.add(key);
    }
  }
  for (const file of job.changedFiles ?? []) files.add(fileKey(file));
  return files;
}

function fileConflict(job, files, unknown = files.size === 0) {
  for (const other of workers.values()) {
    if (other.job === job || !other.reserved || !sameFolder(other.job.repo, job.repo)) continue;
    const reserved = [...other.files];
    const overlapping = [...files].filter(file => reserved.some(name => pathsOverlap(file, name)));
    if (unknown || other.unknownFiles || overlapping.length) {
      return { waitReason: 'file_conflict', conflictingJobId: other.job.id, conflictingFiles: overlapping };
    }
  }
  return null;
}

async function reserveFiles(job, signal, priorFiles) {
  signal.throwIfAborted();
  const worker = workers.get(job.id);
  worker.files = plannedFiles(job);
  // Without any planned names, the job needs exclusive access until delivery.
  worker.unknownFiles = worker.files.size === 0;
  for (const file of priorFiles) worker.files.add(fileKey(file));
  const conflict = fileConflict(job, worker.files, worker.unknownFiles);
  const atCapacity = worker.planningAhead && slotsUsed() >= state.settings.concurrency.maxJobs;
  if (!conflict && !atCapacity) {
    worker.planningAhead = false;
    worker.reserved = true;
    return;
  }

  // Keep the prepared worktree and approved plan until the files and an execution slot are available.
  const since = Date.now();
  await new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    worker.resume = () => {
      signal.removeEventListener('abort', abort);
      job.waitedMs = (job.waitedMs || 0) + Date.now() - since;
      resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
    job.resuming = true;
    job.status = 'queued';
    queueWaits.set(job.id, conflict ?? { waitReason: 'max_concurrency' });
    save();
    setImmediate(drain);
  });
  signal.throwIfAborted();
}

async function runJob(job, planningAhead) {
  const worker = { job, planningAhead, controller: new AbortController() };
  workers.set(job.id, worker);
  job.status = 'running';
  job.startedAt = Date.now();
  save();
  const { signal } = worker.controller;
  try { await work(job, signal); }
  catch (error) {
    if (job.worktree) job.diffStat = await readDiffStat(job.worktree, job.base, 'HEAD');
    const scopeError = signal.reason instanceof ScopeViolation ? signal.reason : null;
    job.status = !scopeError && (signal.aborted || error.userRejected) ? 'cancelled' : 'failed';
    job.error = (scopeError ?? error).message.slice(0, 1800);
    closeJobStages(job, job.status);
  } finally {
    if (!waitingForMergeApproval(job)) job.finishedAt = Date.now();
    workers.delete(job.id);
    queueWaits.delete(job.id);
    save();
    setImmediate(drain);
  }
}

async function drain() {
  if (isRestarting()) return;
  const { maxJobs, planAhead } = state.settings.concurrency;
  let running = slotsUsed();
  const started = [];
  for (const job of state.jobs) {
    if (job.status !== 'queued') continue;
    const worker = workers.get(job.id);
    const files = worker?.files ?? (job.plan && plannedFiles(job));
    const conflict = files && fileConflict(job, files, worker?.unknownFiles);
    if (conflict) {
      queueWaits.set(job.id, conflict);
      continue;
    }
    // In parallel mode one extra job can plan during checks or review while all execution slots are occupied.
    let planningAhead = false;
    if (running >= maxJobs) {
      const currentWorkers = [...workers.values()];
      planningAhead = running === maxJobs && maxJobs > 1 && planAhead && !worker && !job.plan &&
        !currentWorkers.some(worker => worker.planningAhead) &&
        currentWorkers.some(worker => worker.checking && worker.job.status !== 'stopping');
      if (!planningAhead) {
        queueWaits.set(job.id, { waitReason: 'max_concurrency' });
        continue;
      }
    }
    queueWaits.delete(job.id);
    if (!planningAhead) running++;
    if (worker) {
      const resume = worker.resume;
      worker.resume = null;
      worker.planningAhead = false;
      worker.reserved = true;
      job.status = 'running';
      resume();
      save();
    } else started.push(runJob(job, planningAhead));
  }
  monitor.publish();
  await Promise.all(started);
}

function readRoutes(routes) {
  for (const role of Object.keys(roles)) {
    const route = routes?.[role];
    if (!Array.isArray(route) || route.length !== 2 || !Object.hasOwn(names, route[0]) ||
      (route[1] && !Object.hasOwn(names, route[1]))) throw Error('เลือก AI ให้ครบทุกบทบาท');
    if (route[0] === route[1]) throw Error('ตัวหลักและตัวสำรองของ ' + roles[role] + ' ต้องไม่ซ้ำกัน');
  }
  return Object.fromEntries(Object.keys(roles).map(role => [role, [routes[role][0], routes[role][1] || '']]));
}

function readModels(models) {
  const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
  if (!isObject(models)) throw Error('settings.models ต้องเป็นออบเจ็กต์');
  const result = {};
  for (const [provider, roles] of Object.entries(models)) {
    const field = 'settings.models.' + provider;
    if (!Object.hasOwn(names, provider)) throw Error('ไม่รู้จัก AI ใน ' + field);
    if (!isObject(roles)) throw Error(field + ' ต้องเป็นออบเจ็กต์');
    const selected = result[provider] = {};
    for (const [role, model] of Object.entries(roles)) {
      const slot = field + '.' + role;
      if (!modelRoles.includes(role)) throw Error('ไม่รู้จักบทบาทใน ' + slot);
      if (typeof model !== 'string' || model.trim().length > 120) {
        throw Error(slot + ' ต้องเป็นข้อความที่ยาวไม่เกิน 120 ตัวอักษร');
      }
      selected[role] = model.trim();
    }
  }
  return result;
}

function readSettings(input) {
  const limit = Number(input.geminiDailyLimit);
  const rounds = Number(input.maxRounds);
  if (!Number.isInteger(limit) || limit < 0 || limit > 1_000_000 || !Number.isInteger(rounds) || rounds < 0 || rounds > 6) throw Error('จำนวนรอบแก้หรือเพดาน Gemini อยู่นอกช่วงที่กำหนด');
  const chatDailyLimit = Object.hasOwn(input, 'chatDailyLimit') ? input.chatDailyLimit : state.settings.chatDailyLimit;
  if (!validChatDailyLimit(chatDailyLimit)) throw Error('เพดานข้อความแชตต่อวันต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 1000000');
  const chatPanelDailyLimit = Object.hasOwn(input, 'chatPanelDailyLimit') ? input.chatPanelDailyLimit : state.settings.chatPanelDailyLimit;
  if (!validChatDailyLimit(chatPanelDailyLimit)) throw Error('เพดานการเรียกของโหมดถามหลาย AI ต่อวันต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 1000000');
  const routes = readRoutes(input.routes);
  for (const provider of Object.keys(names)) {
    const reserve = input.reserve?.[provider];
    if (!Number.isInteger(reserve) || reserve < 0 || reserve > 99) throw Error('เปอร์เซ็นต์ที่กันไว้ต้องอยู่ระหว่าง 0 ถึง 99');
  }
  const auto = { ...defaults.auto, ...input.auto };
  const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (typeof auto.allProviders !== 'boolean' || !whole(auto.waitMinutes, 0, 600) || !whole(auto.retries, 0, 5) || !whole(auto.maxJobMinutes, 10, 1440)) {
    throw Error('ค่าโหมดอัตโนมัติอยู่นอกช่วง: รอโควตา 0–600 นาที ลองใหม่ 0–5 ครั้ง เวลาสูงสุด 10–1440 นาที');
  }
  const budget = { ...defaults.budget, ...input.budget };
  const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000;
  if (!money(budget.perJobUsd) || !money(budget.dailyUsd) || typeof budget.countSubscription !== 'boolean') throw Error('งบต้องเป็นตัวเลข 0–10000 ดอลลาร์');
  const routing = { ...defaults.routing, ...input.routing };
  if (!['auto', 'fixed'].includes(routing.mode) || !Object.hasOwn(PROFILES, routing.profile) || !whole(routing.minSamples, 1, 50)) {
    throw Error('ค่าการจ่ายงานไม่ถูกต้อง: โหมด auto หรือ fixed โปรไฟล์ balanced/fast/cheap และจำนวนข้อมูลขั้นต่ำ 1–50');
  }
  const approvals = { ...defaults.approvals, ...input.approvals };
  if (typeof approvals.afterPlan !== 'boolean' || typeof (input.agentEdits ?? true) !== 'boolean') throw Error('ค่าการอนุมัติไม่ถูกต้อง');
  const team = normalizeTeamSettings({ ...defaults.team, ...state.settings.team, ...input.team });
  if (!['auto', 'off'].includes(team.mode) || !whole(team.maxSubtasks, 2, 6)) throw Error('ค่าการแบ่งงานย่อยไม่ถูกต้อง: โหมด auto หรือ off และจำนวนงานย่อย 2–6');
  return { routes, reserve: Object.fromEntries(Object.keys(names).map(provider => [provider, input.reserve[provider]])), geminiDailyLimit: limit, maxRounds: rounds,
    auto: { allProviders: auto.allProviders, waitMinutes: auto.waitMinutes, retries: auto.retries, maxJobMinutes: auto.maxJobMinutes },
    agentEdits: input.agentEdits ?? true, approvals: { afterPlan: approvals.afterPlan },
    routing: { mode: routing.mode, profile: routing.profile, minSamples: routing.minSamples },
    team, selfUpdate: normalizeSelfUpdateSettings(input.selfUpdate ?? state.settings.selfUpdate),
    concurrency: readConcurrencySettings(input.concurrency, state.settings.concurrency),
    models: Object.hasOwn(input, 'models') ? readModels(input.models) : state.settings.models,
    chatDailyLimit, chatPanelDailyLimit,
    budget: { perJobUsd: budget.perJobUsd, dailyUsd: budget.dailyUsd, countSubscription: budget.countSubscription } };
}

const app = express();
let port = Number(process.env.RELAY_PORT || 4782);
const host = '127.0.0.1';
app.disable('x-powered-by');
const restartPath = '/api/system/restart';
const restartActions = new Set([restartPath, restartPath + '/cancel']);
app.use((req, res, next) => {
  if (![host + ':' + port, 'localhost:' + port].includes(req.get('host'))) return res.sendStatus(403);
  if (!acceptingRequests) return res.status(503).json({ error: 'Relay กำลังเริ่มทำงาน' });
  if (req.method !== 'GET') {
    const restartAction = req.method === 'POST' && restartActions.has(req.path);
    const origin = req.get('origin');
    const emptyBody = !req.get('transfer-encoding') && Number(req.get('content-length') || 0) === 0;
    if ((origin && origin !== 'http://' + req.get('host')) ||
        (!req.is('application/json') && !(restartAction && emptyBody))) return res.sendStatus(403);
  }
  next();
});
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  if (isRestarting() && req.method !== 'GET' &&
      !(req.method === 'POST' && restartActions.has(req.path))) return res.status(503).json({ error: shutdownError });
  next();
});
app.get('/api/monitor', (req, res) => monitor.json(req, res));
app.get('/api/monitor/events', (req, res) => monitor.events(req, res));
async function jobMonitor(req, res) {
  const job = findJob(req.params.id);
  if (job) await checkExternalMerge(job);
  return monitor.jobJson(req, res);
}
app.get('/api/monitor/jobs/:id', jobMonitor);
app.get('/api/jobs/:id/monitor', jobMonitor);

function restartPayload(restart = restartController.getState()) {
  return { server: serverBoot, restart };
}
app.get('/api/health', (_req, res) => res.set('Cache-Control', 'no-store').json({
  ok: true, ...serverBoot, restart: restartController.getState()
}));
app.get(restartPath, (_req, res) => res.set('Cache-Control', 'no-store').json(restartPayload()));
app.post(restartPath, async (req, res) => {
  const { jobId, reason } = req.body || {};
  const job = typeof jobId === 'string' ? findJob(jobId) : null;
  const message = (typeof reason === 'string' && reason.trim().slice(0, 400)) || job?.title || null;
  const restart = await restartController.requestRestart({ source: 'manual', reason: message });
  if (restart.status === 'failed') {
    return res.status(500).json({ ok: false, error: restart.error, ...restartPayload(restart) });
  }
  res.status(202).json({ ok: true, ...restartPayload(restart) });
});
app.post(restartPath + '/cancel', (_req, res) => {
  const restart = restartController.cancelRestart();
  if (restart.status === 'restarting') {
    return res.status(409).json({ ok: false, error: 'Relay กำลังรีสตาร์ทอยู่ ไม่สามารถยกเลิกได้', ...restartPayload(restart) });
  }
  res.json({ ok: true, ...restartPayload(restart) });
});
app.get('/api/state', (_req, res) => res.json({
  ...state, jobs: state.jobs.map(publicJob), activeJobs: activeJobs().map(publicJob),
  usage: undefined, quotas: publicQuotas(), chatPanel: chatPanelState(), ...restartPayload()
}));
app.get('/api/models', async (_req, res) => res.set('Cache-Control', 'no-store').json(await listModels(root)));
app.post('/api/quota/refresh', async (_req, res) => { await Promise.all([refreshCodex(root), refreshClaudeCode(root)]); res.json(publicQuotas()); });
app.put('/api/settings', (req, res) => {
  state.settings = readSettings(req.body);
  for (const provider of Object.keys(names)) dispatchProvider(provider);
  save();
  setImmediate(drain);
  res.json(state.settings);
});
const chatTextLimit = 4_000;
const chatHistoryLength = 8;
function readChatInput(body) {
  const message = typeof body?.message === 'string' ? body.message.trim() : '';
  if (!message || message.length > chatTextLimit) return { error: 'ข้อความต้องมีความยาว 1–4000 ตัวอักษร' };
  const history = body.history === undefined ? [] : body.history;
  if (!Array.isArray(history) || history.some(item => !['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string')) {
    return { error: 'ประวัติแชตต้องเป็นรายการข้อความของ user หรือ assistant' };
  }
  return { message, history: history.slice(-chatHistoryLength).map(({ role, content }) => ({ role, content: content.slice(0, chatTextLimit) })) };
}

const currentChatUsage = () => store.chatUsage(todayKey(), state.settings.chatDailyLimit);
const chatJob = ({ id, title, status, approval }) => ({ id, title, status, approval: approval?.kind ?? null });
const chatTools = new Map([
  ['relay_list_projects', () => state.projects.map(({ id, name }) => ({ id, name }))],
  ['relay_job_status', jobId => {
    if (!jobId) return state.jobs.slice(-10).reverse().map(chatJob);
    const job = findJob(jobId);
    return job ? chatJob(job) : { error: 'ไม่พบงานนี้' };
  }],
  ['relay_quota', () => ({
    providers: Object.fromEntries(Object.entries(publicQuotas()).map(([provider, { ready, windows, cooldownUntil }]) =>
      [provider, { ready, windows, cooldownUntil }])),
    dailyUsage: currentChatUsage()
  })]
]);

async function chatDraft({ reply, cardJson }) {
  // Some models double-escape line breaks, which would show a literal backslash-n in the chat.
  reply = (reply.includes('\n') ? reply : reply.replaceAll(String.raw`\n`, '\n')).trim().slice(0, chatTextLimit);
  if (!cardJson.trim()) return { reply: reply || 'AI ไม่ได้ส่งคำตอบกลับมา', card: null };
  let card;
  try { card = JSON.parse(cardJson); } catch {
    return { reply: 'ร่าง Task Card ไม่ถูกต้อง เพราะอ่าน JSON ไม่ได้ กรุณาขอให้ร่างใหม่', card: null };
  }
  const problem = validateCard(card, { maxSubtasks: state.settings.team?.maxSubtasks });
  if (problem) return { reply: 'ร่าง Task Card ไม่ถูกต้อง\n' + problem.slice(0, 500), card: null };
  const project = findCardProject(card.project);
  const scopeProblem = await checkCardScope(card.scope, project?.path ?? card.project.trim());
  if (scopeProblem) return { reply: scopeProblem, card: null };
  return { reply: reply || 'ตรวจร่าง Task Card แล้วกดยืนยันส่งเมื่อต้องการเข้าคิว', card };
}

// Panel mode: every ready AI answers, each critiques the others once, one AI summarizes.
// At most N×2+1 calls, no second round, and every call goes through generateChat (native tools off).
// Other AIs' answers are passed only as JSON data under otherAnswers/answers, never as instructions.
const panelTimeoutMs = 150_000;
const panelText = value => {
  const text = String(value ?? '');
  return (text.includes('\n') ? text : text.replaceAll(String.raw`\n`, '\n')).trim().slice(0, chatTextLimit);
};
const panelList = value => (Array.isArray(value) ? value : []).map(panelText).filter(Boolean).slice(0, 10);

function chatPanelState() {
  const limit = state.settings.chatPanelDailyLimit ?? defaultChatPanelDailyLimit;
  const { available, missing } = panelAvailability(state.settings);
  return {
    available: available.map(({ provider, name }) => ({ provider, name })),
    openAi: {
      mode: chatProviders.openAiChatMode,
      model: chatModelFor('codex', state.settings),
      reason: missing.find(item => item.provider === 'codex')?.reason || ''
    },
    ...store.panelUsage(todayKey(), limit)
  };
}

async function runPanel(input, participants, counter) {
  const signal = AbortSignal.timeout(panelTimeoutMs);
  const skipped = [];
  const reasonOf = error => signal.aborted ? 'หมดเวลารวม ' + panelTimeoutMs / 1000 + ' วินาที' : String(error?.message ?? error).slice(0, 200);
  const skip = (participant, stage, error) => skipped.push({ provider: participant.provider, name: participant.name, stage, reason: reasonOf(error) });
  // A call is counted when it starts, whether it later succeeds or fails.
  const call = (participant, prompt, schema, context) => {
    signal.throwIfAborted();
    return panelCall(participant.provider, participant.model, prompt, schema, context, signal, () => {
      counter.used++;
      store.recordPanelCall({ day: counter.day });
    });
  };
  const base = { question: input.message, history: input.history };

  const answered = (await Promise.all(participants.map(async participant => {
    try {
      const text = panelText((await call(participant, panelAnswerPrompt, panelAnswerSchema, base)).text);
      if (!text) throw Error('AI ตอบว่างเปล่า');
      return { provider: participant.provider, name: participant.name, model: participant.model, text };
    } catch (error) { skip(participant, 'answer', error); return null; }
  }))).filter(Boolean);

  // A critique needs at least one other answer.
  const critiques = answered.length < 2 ? [] : (await Promise.all(answered.map(async member => {
    const otherAnswers = answered.filter(other => other !== member).map(({ name, text }) => ({ author: name, text }));
    try {
      const result = await call(member, panelCritiquePrompt, panelCritiqueSchema, { ...base, otherAnswers });
      const agreements = panelList(result.agreements);
      const objections = panelList(result.objections);
      if (!agreements.length || !objections.length) throw Error('ข้อวิจารณ์ไม่ครบ ต้องมีทั้งจุดที่เห็นด้วยและข้อโต้แย้งอย่างน้อย 1 ข้อ');
      const text = '**เห็นด้วย**\n' + agreements.map(item => '- ' + item).join('\n') + '\n\n**ข้อโต้แย้ง**\n' + objections.map(item => '- ' + item).join('\n');
      return { provider: member.provider, name: member.name, text, agreements, objections };
    } catch (error) { skip(member, 'critique', error); return null; }
  }))).filter(Boolean);

  if (!answered.length) return { answers: [], critiques, summary: null, skipped };

  const summarizer = answered.find(member => critiques.some(item => item.provider === member.provider)) ?? answered[0];
  let summary = null;
  try {
    const result = await call(summarizer, panelSummaryPrompt, panelSummarySchema, {
      ...base,
      answers: answered.map(({ name, text }) => ({ author: name, text })),
      critiques: critiques.map(({ name, agreements, objections }) => ({ author: name, agreements, objections })),
      skipped: skipped.map(({ name, stage }) => ({ name, stage }))
    });
    summary = { provider: summarizer.provider, text: '**ตรงกัน**\n' + panelText(result.agreed) + '\n\n**ต่างกัน**\n' + panelText(result.differing) +
      '\n\n**ข้อแนะนำ**\n' + panelText(result.recommendation) };
  } catch (error) {
    skip(summarizer, 'summary', error);
    // No extra call: the summary slot keeps its contract shape and points to the individual results.
    summary = { provider: summarizer.provider, failed: true,
      text: '**ตรงกัน**\n(ไม่มีสรุป เพราะ AI ที่สรุปทำไม่สำเร็จ)\n\n**ต่างกัน**\n(ดูคำตอบและข้อวิจารณ์รายตัวด้านล่าง)\n\n**ข้อแนะนำ**\n(ลองถามใหม่ หรืออ่านข้อวิจารณ์รายตัวเพื่อตัดสินเอง)' };
  }
  return { answers: answered.map(({ provider, name, text }) => ({ provider, name, text })), critiques, summary, skipped };
}

async function answerPanel(input, res, conversation) {
  const { available, missing } = panelAvailability(state.settings);
  const day = todayKey();
  const limit = state.settings.chatPanelDailyLimit ?? defaultChatPanelDailyLimit;
  const publicAvailable = available.map(({ provider }) => provider);
  if (available.length < 2) {
    return res.status(409).json({
      error: 'โหมดถามหลาย AI ต้องมี AI ที่พร้อมใช้ในแชตอย่างน้อย 2 ตัว ตอนนี้พร้อม ' + available.length + ' ตัว ขาด: ' +
        missing.map(item => item.name + ' (' + item.reason + ')').join(', '),
      panelUsage: store.panelUsage(day, limit), available: publicAvailable, missing
    });
  }
  const planned = available.length * 2 + 1;
  if (!store.reservePanel({ day, limit, count: planned })) {
    const panelUsage = store.panelUsage(day, limit);
    return res.status(429).json({
      error: 'เพดานการเรียกของโหมดถามหลาย AI วันนี้เหลือ ' + panelUsage.remaining + ' ครั้ง แต่ต้องใช้ ' + planned + ' ครั้ง กรุณาลองใหม่วันถัดไปตามเวลาไทย',
      panelUsage, planned, available: publicAvailable, missing
    });
  }
  const counter = { used: 0, day };
  let outcome;
  try { outcome = await runPanel(input, available, counter); }
  finally { store.releasePanel({ day, count: planned - counter.used }); }
  const panelUsage = store.panelUsage(day, limit);
  if (!outcome.answers.length) {
    console.error('[Relay] panel failed: no AI answered');
    return res.status(502).json({ error: 'ไม่มี AI ตัวใดตอบได้ กรุณาตรวจการตั้งค่าหรือโควตาแล้วลองอีกครั้ง', skipped: outcome.skipped, panelUsage });
  }
  const reply = outcome.summary?.text ?? 'สรุปความเห็นไม่สำเร็จ ดูคำตอบและข้อวิจารณ์รายตัวด้านล่าง';
  const savedPanel = saveConversation(conversation, input, 'panel', { reply, panel: {
    participants: available.map(({ provider, name }) => ({ provider, name })),
    ...outcome, calls: { planned, used: counter.used }
  } });
  res.json({
    mode: 'panel',
    panel: {
      participants: available.map(({ provider, name }) => ({ provider, name })),
      ...outcome, calls: { planned, used: counter.used }
    },
    reply, panelUsage, conversationId: savedPanel.id, conversation: savedPanel
  });
}

const conversationNotFound = 'ไม่พบบทสนทนา';
app.get('/api/chat/conversations', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ conversations: store.listConversations(20) });
});
app.get('/api/chat/conversations/:id', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const conversation = store.getConversation(req.params.id);
  if (!conversation) return res.status(404).json({ error: conversationNotFound });
  res.json({ conversation });
});

// No conversationId starts a new conversation (client history, if any, is used as given).
// An existing one supplies the only history the AI sees; an unknown id is refused before any model call or quota use.
function resolveConversation(body, input) {
  const requested = body?.conversationId;
  if (requested === undefined || requested === null || requested === '') {
    return { id: randomUUID(), title: conversationTitle(input.message) };
  }
  if (typeof requested !== 'string') return { status: 400, error: 'conversationId ต้องเป็นข้อความ' };
  const existing = store.getConversation(requested);
  if (!existing) return { status: 404, error: conversationNotFound };
  input.history = existing.messages
    .filter(item => ['user', 'assistant'].includes(item?.role) && typeof item.content === 'string' && item.content.trim())
    .slice(-chatHistoryLength).map(({ role, content }) => ({ role, content: content.slice(0, chatTextLimit) }));
  return { id: existing.id, title: existing.title };
}

function saveConversation(conversation, input, mode, result) {
  const at = Date.now();
  return store.appendConversation({ id: conversation.id, title: conversation.title, at, messages: [
    { id: randomUUID(), role: 'user', content: input.message, at, mode },
    { id: randomUUID(), role: 'assistant', content: String(result.reply ?? ''), at, mode, card: result.card ?? null, panel: result.panel ?? null }
  ] });
}

app.post('/api/chat', finishBeforeRestart(async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  const input = readChatInput(req.body);
  if (input.error) {
    if (req.body?.mode !== 'panel') return res.status(400).json({ error: input.error });
    const { available, missing } = panelAvailability(state.settings);
    return res.status(400).json({ error: input.error, available: available.map(({ provider }) => provider), missing,
      panelUsage: store.panelUsage(todayKey(), state.settings.chatPanelDailyLimit ?? defaultChatPanelDailyLimit) });
  }
  const mode = req.body.mode ?? 'chat';
  if (!['chat', 'panel'].includes(mode)) return res.status(400).json({ error: 'mode ต้องเป็น chat หรือ panel' });
  const conversation = resolveConversation(req.body, input);
  if (conversation.error) return res.status(conversation.status).json({ error: conversation.error });
  if (mode === 'panel') return answerPanel(input, res, conversation);

  const limited = () => res.status(429).json({
    error: 'ถึงเพดานข้อความแชตของวันนี้แล้ว กรุณาลองใหม่วันถัดไปตามเวลาไทย',
    dailyUsage: currentChatUsage()
  });
  if (!currentChatUsage().remaining) return limited();
  const selected = selectChatModel(state.settings);
  if (!selected) {
    return res.status(503).json({ error: 'ยังไม่มีโมเดลที่พร้อมใช้สำหรับแชต ตรวจการเชื่อมต่อ Claude Code หรือการตั้งค่า Gemini API / OpenAI API' });
  }

  const id = randomUUID();
  if (!store.beginChat({ id, at: Date.now(), message: input.message, day: todayKey(), limit: state.settings.chatDailyLimit })) {
    return limited();
  }

  let result;
  try {
    result = await answerChatWithRetry(selected.provider, selected.model, input, { chatDraft, chatTools });
  } catch (error) {
    console.error('[Relay] chat failed:', selected.provider, String(error?.message ?? error).slice(0, 500));
    if (error.cooldown) cooldowns[selected.provider] = Date.now() + error.cooldown;
    const reply = 'โมเดลตอบแชตไม่สำเร็จ กรุณาตรวจการตั้งค่าหรือโควตาแล้วลองอีกครั้ง';
    store.finishChat(id, { reply, card: null });
    return res.status(502).json({ error: reply, dailyUsage: currentChatUsage() });
  }
  store.finishChat(id, result);
  const saved = saveConversation(conversation, input, 'chat', result);
  res.json({ ...result, conversationId: saved.id, conversation: saved, dailyUsage: currentChatUsage() });
}));

app.post('/api/jobs', async (req, res) => {
  const { title, prompt, repo, runChecks, routes, fromJob, type, approvals, cardFrom } = req.body || {};
  // Re-running or resuming a Task Card job keeps what the card asked for: file scope, command checks, AI preferences,
  // budget and its own subtasks. They are rebuilt from the stored card the same way /api/cards builds them.
  // Title, prompt, type, plan approval and the AI table still come from the dialog, where the user can change them.
  const origin = typeof cardFrom === 'string' ? findJob(cardFrom) : null;
  const spec = origin?.card ? cardToJob(origin.card, state.settings) : null;
  const job = await createJob({ title, prompt, repo, routes, fromJob, type, approvals,
    runChecks: runChecks === true || Boolean(spec?.commands.length),
    ...(spec ? {
      card: origin.card, scope: spec.scope, extraChecks: spec.commands, pinned: spec.pinned, profile: spec.profile,
      cardSubtasks: spec.cardSubtasks, budgetUsd: spec.budgetUsd, maxPrompt: Math.max(20_000, origin.prompt.length)
    } : {}) });
  res.status(201).json(publicJob(job));
});

function findCardProject(project) {
  const trimmed = project.trim();
  const name = trimmed.toLowerCase();
  return state.projects.find(item => item.name.toLowerCase() === name || sameFolder(item.path, trimmed));
}

async function checkCardScope(scope, repo) {
  if (!scope?.include?.length || !path.isAbsolute(repo)) return '';
  let repoRoot, entries;
  try {
    ({ root: repoRoot } = await repository(repo));
    if (unsafeRoot(repoRoot)) return '';
    entries = await git(repoRoot, 'ls-files', '-z');
  } catch {
    return '';
  }
  return validateScope(scope, entries.split('\0').filter(Boolean), directoryExists, findDirectory);

  async function directoryExists(directory) {
    const target = await realpath(path.join(repoRoot, directory)).catch(() => null);
    if (!target) return false;
    const relative = path.relative(repoRoot, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return false;
    return (await stat(target).catch(() => null))?.isDirectory() ?? false;
  }

  // Git has no entries for empty directories. Probe the filesystem for globbed parents
  // only after tracked paths and their parent directories have been ruled out.
  async function findDirectory(pattern, matches) {
    const parts = pattern.split('/');
    const firstWildcard = parts.findIndex(part => /[*?]/.test(part));
    const prefix = parts.slice(0, firstWildcard).join('/');
    if (prefix && !await directoryExists(prefix)) return false;
    const depthLimit = pattern.includes('**') ? Infinity : parts.length - firstWildcard;
    const pending = [{ directory: prefix, depth: 0 }];
    const skipped = new Set(['.git', 'node_modules', '.relay']);
    let visited = 0;
    while (pending.length) {
      const { directory, depth } = pending.pop();
      if (matches(directory)) return true;
      if (depth >= depthLimit || ++visited > 2000) continue;
      const children = await readdir(path.join(repoRoot, directory), { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (child.isDirectory() && !skipped.has(child.name.toLowerCase())) {
          pending.push({ directory: directory ? directory + '/' + child.name : child.name, depth: depth + 1 });
        }
      }
    }
    return false;
  }
}

// Task Card intake: validate, resolve the project by saved name or path, then queue a job.
app.post('/api/cards', async (req, res) => {
  const card = req.body?.card ?? req.body;
  const problem = validateCard(card, { maxSubtasks: state.settings.team?.maxSubtasks });
  if (problem) return res.status(400).json({ error: 'Task Card ไม่ถูกต้อง: ' + problem });
  const project = findCardProject(card.project);
  if (!project && !path.isAbsolute(card.project.trim())) {
    return res.status(400).json({ error: 'ไม่พบโปรเจกต์ "' + card.project + '" ใน Relay ใช้ชื่อโปรเจกต์ที่บันทึกไว้หรือพาธเต็มของ repo', projects: state.projects.map(item => item.name) });
  }
  const repo = project?.path ?? card.project.trim();
  const scopeProblem = await checkCardScope(card.scope, repo);
  if (scopeProblem) return res.status(400).json({ error: scopeProblem });
  const spec = cardToJob(card, state.settings);
  // Size warnings never reject the card; any failure while measuring just means no warnings.
  // They are computed before the job exists so the job is saved with them from the start.
  const warnings = await cardSizeWarnings(card, repo).catch(() => []);
  const job = await createJob({ title: spec.title, prompt: spec.prompt, repo, warnings, routes: state.settings.routing?.mode === 'fixed' ? spec.routes : undefined,
    runChecks: Boolean(spec.commands.length || project?.checks?.length), extraChecks: spec.commands,
    maxPrompt: spec.cardSubtasks ? spec.prompt.length : 20_000,
    pinned: spec.pinned, profile: spec.profile, cardSubtasks: spec.cardSubtasks,
    card: { ...card, receivedAt: Date.now() }, budgetUsd: spec.budgetUsd, type: spec.type, scope: spec.scope, approvals: spec.approvals });
  res.status(201).json({ ...publicJob(job), warnings });
});

async function cardSizeWarnings(card, repo) {
  if (!card.scope?.include?.length || !path.isAbsolute(repo)) return [];
  const { root: repoRoot } = await repository(repo);
  if (unsafeRoot(repoRoot)) return [];
  const tracked = (await git(repoRoot, 'ls-files', '-z')).split('\0').filter(Boolean);
  const files = [];
  for (const name of matchScopePaths(card.scope, tracked)) {
    const info = await stat(path.join(repoRoot, name)).catch(() => null);
    if (info?.isFile()) files.push({ path: name, size: info.size });
  }
  return assessCardSize(card, files).warnings;
}

// A compact result for clients like the MCP server: status, stages, review, checks, usage and the diff.
app.get('/api/jobs/:id/summary', async (req, res) => {
  const job = state.jobs.find(item => item.id === req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  await checkExternalMerge(job);
  if (findJob(req.params.id) !== job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  const ref = resultRef(job);
  const [diffStatText, diff] = ref ? await Promise.all([
    git(job.repo, 'diff', '--stat', job.base, ref, '--').catch(() => ''),
    git(job.repo, 'diff', '--no-ext-diff', job.base, ref, '--').catch(() => '')
  ]) : ['', ''];
  const limit = Math.min(Number(req.query.diffChars) || 20_000, 200_000);
  res.json({ id: job.id, title: job.title, status: job.status, error: job.mergeConflict?.error || job.error || null, repo: job.repo, branch: job.worktree || job.branchKept ? job.branch : null, merged: job.merged || null,
    mergeCommand: (job.worktree || job.branchKept) && !job.merged && !requiresMergeApproval(job) ? `git -C "${job.repo}" merge ${job.branch}` : null,
    type: job.type || 'feature', approval: job.approval || null, plan: job.plan || null, scope: job.scope || null, budgetUsd: job.budgetUsd ?? null,
    ...jobWait(job),
    stages: job.stages || {}, card: job.card ?? null, review: job.review || null,
    ...reviewDetails(job), manualChecks: job.manualChecks ?? {}, acceptance: evaluateAcceptance(job),
    checks: (job.checks || []).map(({ label, code, output, failedTests }) => ({ label, code,
      output: String(output ?? '').slice(-1500), ...(failedTests?.length && { failedTests }) })),
    usage: job.usage || null, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null,
    events: job.events.slice(-15), diffStatText, diff: diff.slice(0, limit), diffTruncated: diff.length > limit });
});
app.patch('/api/jobs/:id/acceptance', finishBeforeRestart((req, res) => {
  const job = findJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  const { index, checked } = req.body || {};
  const criteria = job.card?.acceptance;
  if (!Number.isInteger(index) || index < 0 || !Array.isArray(criteria) || index >= criteria.length) {
    return res.status(400).json({ error: 'index ต้องเป็นจำนวนเต็มในช่วงเกณฑ์รับงานของ Task Card' });
  }
  if (criteria[index]?.check !== 'manual') {
    return res.status(400).json({ error: 'ติ๊กได้เฉพาะเกณฑ์รับงานแบบ manual' });
  }
  if (typeof checked !== 'boolean') return res.status(400).json({ error: 'checked ต้องเป็น true หรือ false' });

  job.manualChecks = { ...job.manualChecks, [String(index)]: checked };
  save();
  res.json({ ok: true, id: job.id, manualChecks: job.manualChecks, acceptance: evaluateAcceptance(job) });
}));
app.post('/api/jobs/:id/approve', async (req, res) => {
  const job = state.jobs.find(item => item.id === req.params.id);
  const approval = job?.approval;
  const resolve = job && approvals.get(job.id)?.resolve;
  if (job?.status !== 'waiting_approval' || !approval || (!resolve && !waitingForMergeApproval(job))) {
    return res.status(409).json({ error: 'งานนี้ไม่ได้รออนุมัติ' });
  }
  const { decision, note, kind, requestedAt } = req.body || {};
  // MCP clients can still answer without an identifier. If supplied, both fields must match.
  if ((kind !== undefined || requestedAt !== undefined) &&
      (kind !== approval.kind || requestedAt !== approval.requestedAt)) {
    return res.status(409).json({ error: 'คำขออนุมัติเปลี่ยนแล้ว กรุณาตรวจคำขอล่าสุด' });
  }
  if (!['approve', 'revise', 'reject'].includes(decision)) throw Error('decision ต้องเป็น approve, revise หรือ reject');
  if (decision === 'revise' && approval.kind !== 'plan') throw Error('ขอแก้ได้เฉพาะตอนตรวจแผน');
  const text = typeof note === 'string' ? note.trim().slice(0, 4000) : '';
  if (decision === 'revise' && !text) throw Error('บอกด้วยว่าต้องการให้แก้แผนตรงไหน');
  if (waitingForMergeApproval(job)) {
    if (jobWrites.has(job.id)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
    return restartController.runWrite(() => decideMergeApproval(job, approval, decision, text, res));
  }
  approvals.delete(job.id);
  resolve({ decision, note: text });
  // Let the approval gate publish the job's current state before replying.
  await Promise.resolve();
  res.json({ ok: true, id: job.id, status: job.status });
});
function decideMergeApproval(job, approval, decision, note, res) {
  if (decision === 'approve') {
    return queueMerge(job, () => mergeJob(job, approval, res, { approved: true, note }));
  }
  finishMergeApproval(job, 'cancelled');
  addEvent(job, 'ปฏิเสธ merge', 'เก็บ branch ' + job.branch + ' ไว้' + (note ? ' · ' + note : ''));
  return res.json({ ok: true, id: job.id, status: job.status });
}

// One more fix round on a finished job's own branch: the open review findings plus the user's note, then test and review again.
app.post('/api/jobs/:id/fix', async (req, res) => {
  requireJobIntake();
  const job = findJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (!['complete', 'needs_review'].includes(job.status)) return res.status(409).json({ error: 'แก้ต่อได้เฉพาะงานที่ทำเสร็จแล้ว' });
  if (job.merged) return res.status(409).json({ error: 'งานนี้ merge แล้ว สั่งงานใหม่แทน' });
  if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
  if (!hasIntegratedBuild(job)) return res.status(409).json({ error: 'งานนี้ยังไม่มีผล Backend และ Frontend ให้แก้ต่อ' });
  const branchExists = await git(job.repo, 'rev-parse', '--verify', 'refs/heads/' + job.branch).then(() => true, () => false);
  if (!branchExists) return res.status(409).json({ error: 'ไม่พบ branch ' + job.branch + ' แล้ว (อาจถูกลบไป) สั่งงานใหม่แทน' });
  const { note, provider } = req.body || {};
  const text = typeof note === 'string' ? note.trim().slice(0, 4000) : '';
  if (provider && !Object.hasOwn(names, provider)) throw Error('AI ที่เลือกไม่ถูกต้อง');
  const findings = (job.review?.findings || []).slice(0, 30);
  if (!findings.length && !text) throw Error('งานนี้ไม่มีปัญหาค้าง บอกด้วยว่าต้องการให้แก้อะไร');
  requireJobIntake();
  if (findJob(job.id) !== job || !['complete', 'needs_review'].includes(job.status) || job.merged || busy(job)) {
    return res.status(409).json({ error: 'สถานะงานเปลี่ยนไป กรุณาตรวจงานล่าสุดก่อนสั่งแก้ต่อ' });
  }
  delete job.mergeConflict;
  delete job.acknowledgedAt;
  if (!job.reviewHistory?.length && job.review) {
    job.monitorLegacyReview ??= { ...job.review, round: (job.round || 0) + 1, startedAt: job.startedAt, at: job.finishedAt };
  }
  job.fixRequest = { note: text, provider: provider || null, findings, at: Date.now(), round: (job.round || 0) + 1 };
  job.diffStat = null;
  job.status = 'queued';
  job.resuming = true;
  job.error = null;
  job.finishedAt = null;
  addEvent(job, 'แก้ต่อ', 'ผู้ใช้สั่งแก้ต่ออีกรอบ' + (findings.length ? ' · ปัญหาค้าง ' + findings.length + ' ข้อ' : '') +
    (provider ? ' · ให้ ' + names[provider] + ' แก้' : '') + (text ? ' · ' + text : ''));
  save();
  setImmediate(drain);
  res.json(publicJob(job));
});
// The user saw a merged job that still had open review items and accepts it. Only records the time;
// status, review and acceptance results stay as they were.
app.post('/api/jobs/:id/acknowledge', finishBeforeRestart((req, res) => {
  const job = findJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (job.status !== 'needs_review' || !job.merged) {
    return res.status(400).json({ error: 'รับทราบได้เฉพาะงานที่ merge แล้วและยังมีสถานะต้องตรวจเพิ่มเท่านั้น' });
  }
  job.acknowledgedAt ??= Date.now();
  save();
  res.json(publicJob(job));
}));
app.get('/api/jobs/:id/steps', (req, res) => res.json(store.steps(req.params.id)));
// AI usage statistics for the stats page: which AI and model did what kind of work, how often, how fast and at what cost.
app.get('/api/stats', (req, res) => {
  const days = Math.min(365, Math.max(1, Math.round(Number(req.query.days) || 30)));
  const now = Date.now();
  const jobs = new Map(state.jobs.map(job => [job.id, job.title]));
  const jobStatuses = new Map(state.jobs.map(job => [job.id, job.status]));
  res.json(buildStats(store.stepsSince(now - days * 86_400_000, now + 1), { jobs, jobStatuses, now, days, providers: Object.keys(names) }));
});
// What automatic routing would pick right now for each role, with the scores and the data behind them.
app.get('/api/routing/preview', (_req, res) => {
  const values = publicQuotas();
  const now = Date.now();
  const stats = routingStats();
  const rolesView = {};
  for (const role of Object.keys(roles)) {
    const list = autoCandidates(role, state.settings, null, values, now, {}, stats);
    rolesView[role] = { ranking: list.decision.ranking, skipped: list.decision.skipped };
  }
  res.json({ mode: state.settings.routing.mode, profile: state.settings.routing.profile, minSamples: state.settings.routing.minSamples,
    roles: rolesView, stats: [...stats].map(([key, value]) => ({ key, ...value })) });
});
app.get('/api/cards/schema', (_req, res) => res.json(taskCardSchema));

async function createJob({ title, prompt, repo, runChecks, routes, fromJob, extraChecks = [], maxPrompt = 8000, card, cardSubtasks, budgetUsd, type, scope, approvals, pinned, profile, warnings }) {
  requireJobIntake();
  if (type !== undefined && !Object.hasOwn(jobTypes, type)) throw Error('ประเภทงานไม่ถูกต้อง');
  if (approvals !== undefined && (!Array.isArray(approvals) || approvals.some(item => !taskCardSchema.properties.approvals.items.enum.includes(item)))) throw Error('จุดอนุมัติไม่ถูกต้อง');
  if (![title, prompt, repo].every(value => typeof value === 'string' && value.trim()) ||
    title.length > 100 || prompt.length > maxPrompt || repo.length > 500) throw Error('กรอกชื่องาน โจทย์ และพาธ Git repo ให้ครบ');
  const settings = structuredClone(state.settings);
  const { root: repoRoot, base } = await repository(repo.trim());
  const startBranch = await git(repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD').catch(() => 'HEAD');
  if (unsafeRoot(repoRoot)) throw Error('Git repo นี้อยู่ที่ ' + repoRoot + ' ซึ่งเป็นโฟลเดอร์ผู้ใช้หรือ root ของไดรฟ์ เพิ่มโฟลเดอร์งานในหน้าโปรเจกต์เพื่อสร้าง repo แยก');
  const id = randomUUID();
  // An explicit AI table for one job (from the new-job dialog) turns automatic routing off for that job.
  if (routes) { settings.routes = readRoutes(routes); settings.routing = { ...settings.routing, mode: 'fixed' }; }
  if (profile !== undefined && profile !== null) {
    if (!Object.hasOwn(PROFILES, profile)) throw Error('โปรไฟล์การจ่ายงานไม่ถูกต้อง');
    settings.routing = { ...settings.routing, profile };
  }
  const job = { id, repo: repoRoot, base, baseBranch: startBranch === 'HEAD' ? null : startBranch, branch: 'relay/' + id.slice(0, 12), title: title.trim(),
    prompt: prompt.trim(), runChecks: runChecks === true, settings, status: 'queued', events: [], reviewHistory: [], manualChecks: {}, createdAt: Date.now(),
    type: type || 'feature', single: jobTypes[type || 'feature'].single, scope: scope || null,
    approvalGates: [...new Set([
      ...(approvals || []),
      ...(settings.approvals?.afterPlan ? ['after_plan'] : []),
      ...(card?.approvals?.includes('before_merge') ? ['before_merge'] : [])
    ])] };
  // Resuming reuses the earlier plan when the task, repo and HEAD are unchanged, so the plan step costs no quota.
  const source = typeof fromJob === 'string' && state.jobs.find(item => item.id === fromJob);
  if (source?.plan && source.repo === repoRoot && source.base === base && source.prompt === job.prompt) {
    job.plan = structuredClone(source.plan);
    cardSubtasks ??= source.cardSubtasks && structuredClone(source.cardSubtasks);
    job.resumedFrom = source.id;
    // Backend and Frontend already finished on the old branch: continue from there instead of redoing them.
    if (hasIntegratedBuild(source) && (source.worktree || source.branchKept)) {
      job.type = source.type || job.type;
      job.single = Boolean(source.single);
      job.planApproved = true;
      job.resumeBranch = source.branch;
    }
  }
  const project = state.projects.find(item => sameFolder(item.path, repoRoot));
  const commands = [...new Set([...(project?.checks || []), ...extraChecks])];
  if (commands.length) job.checkCommands = commands;
  if (Array.isArray(warnings) && warnings.length) job.warnings = [...warnings];
  if (card) { job.card = card; job.source = card.source?.kind || 'card'; }
  if (cardSubtasks) {
    job.cardSubtasks = cardSubtasks;
    if (cardSubtasks.frontend?.length) job.single = false;
  }
  if (pinned && Object.keys(pinned).length) job.pinned = Object.fromEntries(Object.entries(pinned).filter(([role, provider]) => Object.hasOwn(roles, role) && Object.hasOwn(names, provider)));
  if (budgetUsd !== null && budgetUsd !== undefined) job.budgetUsd = budgetUsd;
  else if (settings.budget?.perJobUsd > 0) job.budgetUsd = settings.budget.perJobUsd;
  requireJobIntake();
  state.jobs.push(job);
  save();
  setImmediate(drain);
  return job;
}
app.get('/api/jobs/:id/diff', async (req, res) => {
  const job = state.jobs.find(item => item.id === req.params.id);
  if (!job || !resultRef(job)) return res.status(404).json({ error: 'ยังไม่มีผลลัพธ์ของงานนี้' });
  const diff = await git(job.repo, 'diff', '--no-ext-diff', job.base, resultRef(job), '--');
  res.json({ diff: diff.slice(0, 300_000), truncated: diff.length > 300_000 });
});
app.post('/api/repo/check', async (req, res) => {
  const repo = typeof req.body?.repo === 'string' ? req.body.repo.trim() : '';
  if (!repo || repo.length > 500) throw Error('ระบุพาธ Git repo');
  const { root: repoRoot, base } = await repository(repo);
  const [branch, subject, changes] = await Promise.all([
    git(repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD'),
    git(repoRoot, 'log', '-1', '--format=%s'),
    git(repoRoot, 'status', '--porcelain')
  ]);
  res.json({ root: repoRoot, base: base.slice(0, 10), branch, subject, uncommitted: changes ? changes.split('\n').length : 0 });
});
// Projects: saved folders the user picks jobs from.
const defaultGitignore = ['node_modules/', 'dist/', 'build/', '.next/', 'coverage/', '.env', '.env.*', '!.env.example',
  '*.key', '*.pem', '*.p12', '*.pfx', '.DS_Store', 'Thumbs.db', ''].join('\n');
async function folderOf(input) {
  const folder = typeof input === 'string' ? input.trim().replace(/^"(.*)"$/, '$1') : '';
  if (!folder || folder.length > 500 || !path.isAbsolute(folder) || folder.startsWith('\\\\')) throw Error('ระบุพาธเต็มของโฟลเดอร์บนเครื่อง');
  const resolved = await realpath(folder).catch(() => { throw Error('ไม่พบโฟลเดอร์นี้'); });
  if (!statSync(resolved).isDirectory()) throw Error('พาธนี้ไม่ใช่โฟลเดอร์');
  return resolved;
}
async function gitState(folder) {
  const top = await git(folder, 'rev-parse', '--show-toplevel').catch(() => null);
  if (!top) return { kind: 'none' };
  const head = await git(folder, 'rev-parse', '--verify', 'HEAD').catch(() => null);
  return { kind: head ? 'ready' : 'empty', root: await realpath(top) };
}
function unsafeRoot(folder) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return sameFolder(path.parse(folder).root.replace(/[\\/]+$/, ''), folder.replace(/[\\/]+$/, '')) || Boolean(home && sameFolder(folder, home));
}
function saveProject(root, name) {
  const existing = state.projects.find(item => sameFolder(item.path, root));
  if (existing) return existing;
  const project = { id: randomUUID(), name: (typeof name === 'string' && name.trim().slice(0, 80)) || path.basename(root), path: root, addedAt: Date.now(), checks: [] };
  state.projects.push(project);
  save();
  return project;
}
app.post('/api/projects', finishBeforeRestart(async (req, res) => {
  const folder = await folderOf(req.body?.path);
  if (unsafeRoot(folder)) throw Error('เลือกโฟลเดอร์ของโปรเจกต์ ไม่ใช่ root ของไดรฟ์หรือโฟลเดอร์ผู้ใช้');
  const repo = await gitState(folder);
  const own = repo.root && sameFolder(repo.root, folder);
  if (repo.kind === 'ready' && (own || (req.body?.useParent === true && !unsafeRoot(repo.root)))) {
    return res.status(201).json(saveProject(repo.root, req.body?.name));
  }
  const kind = repo.kind === 'none' ? 'none' : own ? 'empty' : 'parent';
  res.status(409).json({ needsInit: true, kind, folder, parentRoot: kind === 'parent' ? repo.root : null,
    parentUsable: kind === 'parent' && repo.kind === 'ready' && !unsafeRoot(repo.root),
    hasGitignore: existsSync(path.join(folder, '.gitignore')), entries: readdirSync(folder).filter(name => name !== '.git').length,
    error: kind === 'none' ? 'โฟลเดอร์นี้ยังไม่เป็น Git repo' : kind === 'empty' ? 'Git repo นี้ยังไม่มี commit' :
      'โฟลเดอร์นี้อยู่ใน Git repo ที่ใหญ่กว่า: ' + repo.root });
}));
app.post('/api/projects/init', finishBeforeRestart(async (req, res) => {
  const folder = await folderOf(req.body?.path);
  if (unsafeRoot(folder)) throw Error('ไม่สร้าง Git repo ที่ root ของไดรฟ์หรือโฟลเดอร์ผู้ใช้ เลือกโฟลเดอร์ของโปรเจกต์แทน');
  let repo = await gitState(folder);
  const own = repo.root && sameFolder(repo.root, folder);
  if (repo.kind === 'ready' && own) return res.status(201).json(saveProject(repo.root, req.body?.name));
  // No repo here, or only a parent repo: give this folder its own repo.
  if (!own) { await git(folder, 'init'); repo = await gitState(folder); }
  const ignore = path.join(repo.root, '.gitignore');
  const createdIgnore = !existsSync(ignore);
  if (createdIgnore) writeFileSync(ignore, defaultGitignore);
  await git(repo.root, 'add', '-A');
  const staged = (await git(repo.root, 'diff', '--cached', '--name-only')).split('\n').filter(Boolean);
  if (!staged.length) throw Error('โฟลเดอร์นี้ไม่มีไฟล์ให้ commit เพิ่มไฟล์อย่างน้อย 1 ไฟล์ก่อน');
  const identity = await git(repo.root, 'config', 'user.name').catch(() => '') ? [] : ['-c', 'user.name=Relay', '-c', 'user.email=relay@localhost'];
  await git(repo.root, ...identity, 'commit', '-m', 'Initial commit (Relay)');
  res.status(201).json({ ...saveProject(repo.root, req.body?.name), committed: staged.length, createdIgnore });
}));
app.post('/api/projects/pick', async (_req, res) => {
  if (process.platform !== 'win32') return res.status(501).json({ error: 'เลือกโฟลเดอร์ได้บน Windows เท่านั้น พิมพ์พาธแทน' });
  // A native folder dialog; the encoded command keeps Thai text intact.
  const script = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'เลือกโฟลเดอร์โปรเจกต์สำหรับ Relay'
$dialog.ShowNewFolderButton = $false
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
if ($dialog.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($dialog.SelectedPath) }`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const chosen = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(output.trim()));
  });
  res.json({ path: chosen || null });
});
app.post('/api/projects/:id/open', (req, res) => {
  const project = state.projects.find(item => item.id === req.params.id);
  if (!project || !existsSync(project.path)) return res.status(404).json({ error: 'ไม่พบโฟลเดอร์ของโปรเจกต์นี้' });
  spawn(process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [project.path], { detached: true, stdio: 'ignore' }).unref();
  res.json({ ok: true });
});
app.put('/api/projects/:id', (req, res) => {
  const project = state.projects.find(item => item.id === req.params.id);
  if (!project) return res.status(404).json({ error: 'ไม่พบโปรเจกต์นี้' });
  const { name, checks, notes } = req.body || {};
  if (notes !== undefined) {
    if (typeof notes !== 'string' || notes.length > 4000) throw Error('บันทึกของโปรเจกต์ยาวได้ไม่เกิน 4000 ตัวอักษร');
    project.notes = notes.trim();
  }
  if (checks !== undefined) {
    if (!Array.isArray(checks) || checks.length > 10 || checks.some(command => typeof command !== 'string' || command.length > 300)) throw Error('คำสั่งทดสอบต้องมีไม่เกิน 10 บรรทัด บรรทัดละไม่เกิน 300 ตัวอักษร');
    project.checks = checks.map(command => command.trim()).filter(Boolean);
  }
  if (typeof name === 'string' && name.trim()) project.name = name.trim().slice(0, 80);
  save();
  res.json(project);
});
app.delete('/api/projects/:id', (req, res) => {
  state.projects = state.projects.filter(item => item.id !== req.params.id);
  save();
  res.json({ ok: true });
});

function reviewDetails(job) {
  return { reviewHistory: job.reviewHistory ?? [], diffStat: job.diffStat ?? null };
}

function publicJob({ monitor: _monitor, monitorLegacyReview: _legacyReview, lastReviewedRound: _lastReviewedRound,
  reviewedTip: _reviewedTip, deliveredTip: _deliveredTip, ...job }) {
  return { ...job, ...(job.mergeConflict && { error: job.mergeConflict.error }), ...reviewDetails(job), ...jobWait(job), manualChecks: job.manualChecks ?? {} };
}

// The result lives on the job branch; after a merge deleted it, the recorded tip commit still shows the diff.
const resultRef = job => job.worktree || job.branchKept ? job.branch : job.merged?.tip || null;

// Merging writes to the user's own checkout, so it runs plain git: the user's hooks and identity apply.
const runGit = promisify(execFile);
const userGit = async (cwd, ...args) => (await runGit('git', args, { cwd, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true })).stdout.trim();
const isAncestor = (cwd, a, b) => git(cwd, 'merge-base', '--is-ancestor', a, b).then(() => true, error => {
  if (error.code === 1) return false;
  throw error;
});

const canDetectExternalMerge = job => store && ['complete', 'needs_review'].includes(job.status) &&
  !job.merged && !job.mergeConflict && !busy(job) && job.repo && job.base && job.baseBranch && job.branch && job.branch !== job.baseBranch;
const savedJobTip = job => job.deliveredTip ?? job.reviewedTip;

async function detectExternalMerge(job) {
  if (!canDetectExternalMerge(job)) return;
  const { repo, base, baseBranch: into, branch } = job;
  const savedTip = savedJobTip(job);
  const resolveCommit = ref => git(repo, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}');
  let tip;
  let commit;
  try {
    // A removed repository path can still be inside a different checkout.
    if (await git(repo, 'rev-parse', '--show-prefix')) return;
    const branchTip = await resolveCommit('refs/heads/' + branch);
    // Older jobs without a recorded commit still have their result on the job branch.
    tip = savedTip && savedTip !== branchTip ? await resolveCommit(savedTip) : branchTip;
    if (!tip || tip === base) return;
    commit = await resolveCommit('refs/heads/' + into);
    if (!commit || !await isAncestor(repo, tip, commit)) return;
  } catch {
    return;
  }
  // A fix, merge or cleanup can start while Git is reading the refs.
  if (!canDetectExternalMerge(job) || findJob(job.id) !== job || savedJobTip(job) !== savedTip || isRestarting()) return;
  const at = Date.now();
  job.merged = { at, into, commit, tip, detected: true };
  if (job.status === 'needs_review') job.status = 'complete';
  (job.events ??= []).push({ title: 'Merge', detail: 'ตรวจพบว่า branch นี้อยู่ใน ' + into + ' แล้ว (merge นอก Relay)', at });
  store.persist(state);
  monitor.publish();
}

let externalMergeQueue = Promise.resolve();
const externalMergeChecks = new Map();
function checkExternalMerge(job) {
  if (!canDetectExternalMerge(job)) return;
  const pending = externalMergeChecks.get(job);
  if (pending) return pending;
  const check = externalMergeQueue.then(() => detectExternalMerge(job))
    .catch(error => console.error('[Relay] external merge check:', error.message))
    .finally(() => externalMergeChecks.delete(job));
  externalMergeChecks.set(job, check);
  externalMergeQueue = check;
  return check;
}

let scanningExternalMerges = false;
async function scanExternalMerges() {
  if (scanningExternalMerges || !store || isRestarting()) return;
  scanningExternalMerges = true;
  try {
    const projects = new Map();
    for (const job of state.jobs) {
      if (!canDetectExternalMerge(job)) continue;
      if (!projects.has(job.repo)) projects.set(job.repo, []);
      projects.get(job.repo).push(job);
    }
    for (const jobs of projects.values()) {
      for (const job of jobs) await checkExternalMerge(job);
    }
  } finally {
    scanningExternalMerges = false;
  }
}

const conflictMessage = files => files.length
  ? 'merge แล้วจะชนกันใน ' + files.length + ' ไฟล์ ต้องแก้เองใน Git'
  : 'merge ชนกัน ต้องแก้เองใน Git';

async function mergeCheck(job) {
  if (!job.worktree && !job.branchKept) throw Error('งานนี้ไม่มี branch ผลลัพธ์ให้ merge');
  const target = await git(job.repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const [head, tip, status] = await Promise.all([
    git(job.repo, 'rev-parse', 'HEAD'),
    git(job.repo, 'rev-parse', job.branch),
    git(job.repo, 'status', '--porcelain', '--no-renames', '--untracked-files=no', '-z')
  ]);
  // With --no-renames a move is reported as a deletion and addition. NUL delimiters preserve filenames as-is.
  const entries = status.split('\0').filter(Boolean);
  const dirty = entries.map(line => line.slice(3));
  const staged = entries.filter(line => line[0] !== ' ').map(line => line.slice(3));
  const rebased = job.merged?.into === target && job.merged.tip === tip && job.merged.rebasedTip;
  const recordedRebase = Boolean(rebased && await isAncestor(job.repo, rebased, head));
  const alreadyMerged = recordedRebase || await isAncestor(job.repo, tip, head);
  const fastForward = !alreadyMerged && await isAncestor(job.repo, head, tip);
  const { tree, conflicts } = alreadyMerged || fastForward ? { tree: tip, conflicts: null } : await previewMerge(job.repo, head, tip);
  const pathKey = name => process.platform === 'win32' ? name.toLowerCase() : name;
  const incoming = new Set((alreadyMerged ? [] :
    (await git(job.repo, 'diff', '--name-only', '--no-renames', '-z', ...(tree ? [head, tree] : [head + '...' + tip]), '--'))
      .split('\0').filter(Boolean)).map(pathKey));
  const overlaps = name => incoming.has(pathKey(name));
  const overlap = dirty.filter(overlaps);
  const stat = await git(job.repo, 'diff', '--shortstat', (recordedRebase ? job.merged.before : head) + '...' + tip, '--').catch(() => '');
  const blockers = [];
  if (target === 'HEAD') blockers.push('repo ไม่ได้อยู่บน branch ใด (detached HEAD) สลับไปที่ branch ที่จะรับงานก่อน');
  if (overlap.length) blockers.push('ไฟล์ที่งานนี้จะ merge ' + overlap.length + ' ไฟล์ถูกแก้ค้างไว้ใน repo และยังไม่ commit ให้ commit หรือ stash ไฟล์เหล่านั้นก่อน');
  if (staged.length && !alreadyMerged) blockers.push('repo มีไฟล์ที่ stage ไว้แล้วยังไม่ commit ' + staged.length + ' ไฟล์ ให้ commit หรือเอาออกจาก stage ก่อน');
  if (conflicts) blockers.push(conflictMessage(conflicts));
  const check = { target, expected: job.baseBranch || null, otherBranch: Boolean(job.baseBranch && job.baseBranch !== target), dirty: dirty.slice(0, 20),
    overlap: overlap.slice(0, 20), staged: staged.slice(0, 20), untouched: dirty.filter(name => !overlaps(name) && !staged.includes(name)).length,
    alreadyMerged, fastForward, conflicts: conflicts?.slice(0, 20) ?? [], stat, blockers };
  return { check, head, tip, tree, conflicts, recordedRebase };
}

function rejectMergeConflict(job, res, check, files, error = conflictMessage(files)) {
  job.mergeConflict = { target: check.target, files: files.slice(0, 20), error,
    previousStatus: job.mergeConflict?.previousStatus ?? job.approval?.previousStatus ?? job.status };
  if (!waitingForMergeApproval(job)) job.status = 'needs_review';
  addEvent(job, 'Merge', error + (files.length ? ' · ' + files.slice(0, 8).join(', ') : ''));
  check.conflicts = job.mergeConflict.files;
  if (!check.blockers.includes(error)) check.blockers.push(error);
  return res.status(409).json({ error: check.blockers.join(' · '), check });
}

let mergeQueue;
function queueMerge(job, run) {
  jobWrites.set(job.id, mergeQueue ? 'merge_lock' : 'merge');
  const result = (mergeQueue ?? Promise.resolve()).then(async () => {
    jobWrites.set(job.id, 'merge');
    monitor.publish();
    return run();
  }).finally(() => {
    jobWrites.delete(job.id);
    if (mergeQueue === tail) mergeQueue = undefined;
    monitor.publish();
  });
  const tail = mergeQueue = result.catch(() => {});
  monitor.publish();
  return result;
}

app.get('/api/jobs/:id/merge-check', async (req, res) => {
  const job = findJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
  res.json((await mergeCheck(job)).check);
});

app.post('/api/jobs/:id/merge', finishBeforeRestart((req, res) => {
  const job = findJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
  if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
  return queueMerge(job, () => mergeJob(job, req.body, res));
}));

async function mergeJob(job, input, res, { approved = false, note = '' } = {}) {
  const respond = () => res.json(approved ? { ok: true, id: job.id, status: job.status } : publicJob(job));
  const { check, head, tip, tree, conflicts, recordedRebase } = await mergeCheck(job);
  const gated = requiresMergeApproval(job);
  const alreadyRecorded = check.alreadyMerged && job.merged?.into === check.target && job.merged.tip === tip;
  const needsApproval = gated && !approved && !alreadyRecorded;
  const blocked = error => {
    if (approved) addEvent(job, 'Merge', error);
    return res.status(409).json({ error, check });
  };
  // Compare the queued decision with the current destination and source commit.
  if (approved && check.target !== 'HEAD' && (input.target !== check.target || input.tip !== tip)) {
    waitForMergeApproval(job, { target: check.target, tip, cleanup: input.cleanup });
    return blocked('branch ปลายทางหรือ commit ของงานเปลี่ยน กรุณาตรวจคำขออนุมัติใหม่');
  }
  if (approved && check.target === 'HEAD') return blocked(check.blockers.join(' · '));
  if (input?.target !== check.target) return blocked('branch ของ repo เปลี่ยนไปเป็น ' + check.target + ' ตรวจอีกครั้งก่อน merge');
  if (needsApproval && !['complete', 'needs_review'].includes(job.status)) {
    return blocked('งานนี้ยังไม่ได้รับอนุมัติให้ merge');
  }
  if (conflicts) return rejectMergeConflict(job, res, check, conflicts);
  if (check.blockers.length) return blocked(check.blockers.join(' · '));
  if (needsApproval) {
    waitForMergeApproval(job, { target: check.target, tip, cleanup: input.cleanup === true });
    return res.json(publicJob(job));
  }
  if (recordedRebase || (gated && alreadyRecorded)) {
    if (approved) recordApprovedMerge();
    if (input.cleanup) await cleanupMerged(job);
    return respond();
  }

  let mergeTip = tip;
  if (!check.alreadyMerged) {
    if (head !== job.base && !check.fastForward) {
      const prepared = await rebaseForMerge(job.repo, path.join(dataDir, 'worktrees', job.id), head, tip, tree);
      if (prepared.conflicts) return rejectMergeConflict(job, res, check, prepared.conflicts);
      mergeTip = prepared.tip;
    }

    const identity = await git(job.repo, 'config', 'user.name').catch(() => '') ? [] : ['-c', 'user.name=Relay', '-c', 'user.email=relay@localhost'];
    if (await pendingMerge(job.repo)) return blocked('repo มี merge ที่ค้างอยู่ ให้จัดการใน Git ก่อน');
    const current = await git(job.repo, 'rev-parse', '--abbrev-ref', 'HEAD');
    if (current !== check.target || await git(job.repo, 'rev-parse', 'HEAD') !== head) {
      return blocked('HEAD ของ repo เปลี่ยนระหว่างเตรียม merge กรุณาตรวจอีกครั้ง');
    }
    try {
      await userGit(job.repo, ...identity, 'merge', '--no-autostash', '--no-overwrite-ignore',
        ...(mergeTip !== tip ? ['--ff-only'] : []), '--no-edit', '-m', 'Merge ' + job.branch + ': ' + job.title, mergeTip);
    } catch (error) {
      const merging = await pendingMerge(job.repo);
      const files = merging === mergeTip
        ? (await git(job.repo, 'diff', '--name-only', '--diff-filter=U', '-z')).split('\0').filter(Boolean) : [];
      if (merging === mergeTip) {
        const aborted = await userGit(job.repo, 'merge', '--abort').then(() => true, () => false);
        if (!aborted) {
          return rejectMergeConflict(job, res, check, files, 'ยกเลิก merge ไม่สำเร็จ ต้องตรวจสถานะ repo ใน Git');
        }
      }
      if (files.length) return rejectMergeConflict(job, res, check, files);
      addEvent(job, 'Merge', 'merge ไม่สำเร็จ · ' + (error.stderr || error.message).toString().slice(0, 300));
      return res.status(409).json({ error: 'merge ไม่สำเร็จ ตรวจสถานะ repo ใน Git แล้วลองอีกครั้ง', check });
    }
  }
  const commit = check.alreadyMerged ? head : await git(job.repo, 'rev-parse', 'HEAD');
  const rebased = mergeTip !== tip;
  const fastForward = rebased || check.fastForward;
  if (job.mergeConflict) {
    if (job.status === 'needs_review') job.status = job.mergeConflict.previousStatus;
    delete job.mergeConflict;
  }
  job.merged = { at: Date.now(), into: check.target, commit, tip, fastForward, before: check.alreadyMerged ? null : head,
    ...(rebased && { rebasedTip: mergeTip }) };
  if (approved) recordApprovedMerge();
  addEvent(job, 'Merge', (check.alreadyMerged ? 'branch นี้อยู่ใน ' : 'merge เข้า ') + check.target + ' แล้ว (' +
    commit.slice(0, 7) + (rebased ? ', rebase และ fast-forward' : fastForward ? ', fast-forward' : '') + ')');
  job.selfUpdate = check.alreadyMerged
    ? await rebuildSelf(job, job.base, tip)
    : await rebuildSelf(job, head, commit);
  save();
  if (shouldAutoRestart(job.selfUpdate, state.settings)) {
    void restartController.requestRestart({ source: 'auto', reason: job.title });
  }
  if (input.cleanup) await cleanupMerged(job);
  return respond();

  function recordApprovedMerge() {
    delete job.mergeConflict;
    finishMergeApproval(job, input.previousStatus);
    rememberJob(job);
    addEvent(job, 'อนุมัติ merge', 'อนุมัติให้ merge ผลลัพธ์' + (note ? ' · ' + note : ''));
  }
}

const pendingMerge = cwd => git(cwd, 'rev-parse', '--verify', '-q', 'MERGE_HEAD').catch(error => {
  if (error.code === 1) return null;
  throw error;
});

async function cleanupMerged(job) {
  await cleanup(job, false);
  // Keep the original commits (and job diff) reachable after rebasing an isolated copy of the branch.
  if (!job.merged.rebasedTip) await git(job.repo, 'branch', '-d', job.branch)
    .then(() => { job.branchKept = false; }).catch(() => {});
  addEvent(job, 'Merge', 'ล้าง worktree แล้ว' + (job.branchKept ? ' เก็บ branch ' : ' และลบ branch ') + job.branch);
}
// A job that changed Relay itself: after its merge, rebuild the web page Relay serves (dist) when the UI changed,
// and say when the server or MCP code changed, since those need a restart.
async function rebuildSelf(job, from, to) {
  const relative = path.relative(path.resolve(job.repo), path.resolve(root));
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const prefix = relative ? relative.split(path.sep).join('/') + '/' : '';
  // List moves as a deletion and an addition so moving a file out of Relay still counts.
  const changed = (await changedFileNames(job.repo, from, to, { includeRenameSources: true }) ?? [])
    .filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
  const ui = changed.some(name => /^(src\/|public\/|index\.html$|vite\.config\.)/.test(name));
  const restart = changed.some(name => /^(server\/|mcp\/)/.test(name));
  const dependencies = changed.includes('package.json') || changed.includes('package-lock.json');
  if (!ui && !restart && !dependencies) return null;
  const result = { ui, restart, dependencies, built: null, error: '' };
  if (ui) {
    addEvent(job, 'อัปเดต Relay', 'งานนี้แก้หน้าเว็บของ Relay กำลัง build หน้าเว็บใหม่');
    const build = await npm(root, ['run', 'build'], AbortSignal.timeout(180_000)).catch(error => ({ code: -1, output: error.message }));
    result.built = build.code === 0;
    if (!result.built) result.error = String(build.output || '').slice(-1500);
    addEvent(job, 'อัปเดต Relay', result.built ? 'build หน้าเว็บใหม่แล้ว รีเฟรชหน้าเพื่อใช้เวอร์ชันใหม่' : 'build หน้าเว็บไม่สำเร็จ: ' + result.error.slice(-400));
  }
  if (restart) addEvent(job, 'อัปเดต Relay', 'งานนี้แก้โค้ด server หรือ MCP ของ Relay ต้องรีสตาร์ท Relay ถึงจะมีผล');
  if (dependencies) addEvent(job, 'อัปเดต Relay', 'งานนี้แก้ package.json ต้องรัน npm install ใน ' + root + ' ก่อน build หรือรีสตาร์ท');
  return { ...result, at: Date.now() };
}
const busy = job => jobWrites.has(job.id) || workers.has(job.id) || ['queued', 'running', 'stopping', 'waiting_approval'].includes(job.status);
async function cleanup(job, deleteBranch) {
  // Remove every folder for this job (including role worktrees left by a failed removal), then let git forget them.
  const jobRoot = path.join(dataDir, 'worktrees', job.id);
  await clearSubtaskWorktrees(job.repo, jobRoot).catch(error => addEvent(job, 'Git worktree', error.message.slice(0, 500)));
  if (existsSync(jobRoot)) for (const entry of readdirSync(jobRoot)) unlinkDependencies(path.join(jobRoot, entry));
  rmSync(jobRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
  await git(job.repo, 'worktree', 'prune').catch(() => {});
  for (const role of ['backend', 'frontend']) await git(job.repo, 'branch', '-D', job.branch + '-' + role).catch(() => {});
  const hadBranch = Boolean(job.worktree || job.branchKept);
  if (deleteBranch) await git(job.repo, 'branch', '-D', job.branch).catch(() => {});
  job.worktree = null;
  job.branchKept = hadBranch && !deleteBranch;
  job.cleanedAt = Date.now();
  save();
}
app.post('/api/jobs/:id/open', (req, res) => {
  const job = findJob(req.params.id);
  if (!job?.worktree || !existsSync(job.worktree)) return res.status(404).json({ error: 'ไม่มีโฟลเดอร์ worktree ของงานนี้' });
  spawn(process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [job.worktree], { detached: true, stdio: 'ignore' }).unref();
  res.json({ ok: true });
});
async function cleanupJob(req, res, remove) {
  const job = findJob(req.params.id);
  if (!job || busy(job)) return res.status(409).json({ error: (remove ? 'ลบ' : 'ล้าง') + 'งานที่ยังทำงานอยู่ไม่ได้' });
  jobWrites.set(job.id, 'cleanup');
  try {
    await cleanup(job, req.body?.deleteBranch === true);
    if (!remove) return res.json(publicJob(job));
    state.jobs = state.jobs.filter(item => item !== job);
    save();
    res.json({ ok: true });
  } finally {
    jobWrites.delete(job.id);
  }
}
app.post('/api/jobs/:id/cleanup', finishBeforeRestart((req, res) => cleanupJob(req, res, false)));
app.delete('/api/jobs/:id', finishBeforeRestart((req, res) => cleanupJob(req, res, true)));
app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = state.jobs.find(item => item.id === req.params.id);
  if (!job || !['queued', 'running', 'waiting_approval'].includes(job.status)) return res.status(409).json({ error: 'งานนี้หยุดไม่ได้แล้ว' });
  if (jobWrites.has(job.id)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
  if (workers.has(job.id)) stopJob(job, Error('ผู้ใช้หยุดงาน'));
  else {
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    queueWaits.delete(job.id);
    closeJobStages(job, 'cancelled');
    save();
    setImmediate(drain);
  }
  res.json(publicJob(job));
});
app.use(express.static(path.join(root, 'dist')));
app.use((error, _req, res, _next) => res.status(error.status === 503 ? 503 : 400).json({ error: error.message.slice(0, 1800) }));

async function closeServer() {
  monitor.close();
  if (httpServer?.listening) {
    await new Promise((resolve, reject) => {
      httpServer.close(error => error ? reject(error) : resolve());
      httpServer.closeAllConnections();
    });
  }
  closeStore();
}

async function listen() {
  // On Windows a recently closed listener can briefly leave the port unavailable.
  for (let attempt = 0; ; attempt++) {
    try {
      httpServer = await new Promise((resolve, reject) => {
        const server = app.listen(port, host, error => error ? reject(error) : resolve(server));
      });
      port = httpServer.address().port;
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= 8) throw error;
      await delay(125);
    }
  }
}

async function reopenServer() {
  acceptingRequests = false;
  // Reclaim the port before touching SQLite. If another Relay took the port, listen fails here and this
  // process leaves that Relay's database alone.
  if (!httpServer?.listening) await listen();
  reopenStore();
  // Serve requests only once the state is restored.
  acceptingRequests = true;
}

async function startServer() {
  await listen();
  // A process waiting for the port must leave the live server's database alone.
  initializeState();
  if (restartHandoff) {
    if (!process.connected) throw Error('ขาดการเชื่อมต่อกับ Relay ตัวเดิมก่อนส่งสัญญาณพร้อม');
    // Stay closed to requests until the parent accepts readiness and releases the IPC channel.
    await new Promise((resolve, reject) => {
      process.once('disconnect', resolve);
      process.send({ type: restartMessages.ready }, error => { if (error) reject(error); });
    });
  }
  acceptingRequests = true;
  console.log('Relay · http://' + host + ':' + port);
  const refreshProviders = () => { void refreshCodex(root); void refreshClaudeCode(root); };
  refreshProviders();
  setInterval(refreshProviders, 180_000).unref();
  void scanExternalMerges();
  setInterval(scanExternalMerges, 5 * 60_000).unref();
  void drain();
}

const serverReady = startServer();
void serverReady.catch(error => {
  console.error('เปิด Relay ไม่สำเร็จ · ' + error.message);
  if (restartHandoff && process.connected) {
    process.send({ type: restartMessages.failed, error: error.message }, () => process.exit(1));
    return;
  }
  process.exit(1);
});
