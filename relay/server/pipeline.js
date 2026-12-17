import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { agentEditContext, applyEdits, applyFiles, checkpoint, editContexts, git, isSafePath, mergeWorktree, repository, snapshot } from './git.js';
import { matchScopePaths, outOfScope, taskCardSchema } from './cards.js';
import { call, CHANGED, PROVIDER, routeCandidates, ScopeViolation } from './calls.js';
import { failedChecks } from './checks.js';
import { clearSubtaskWorktrees, dependencyDirs, isLink, removeWorktree, unlinkDependencies } from './merge.js';
import { monitorFiles } from './monitor.js';
import { buildPreviousAttempt } from './previousAttempt.js';
import {
  agentEditPrompt, editPrompt, fixSubtaskPrompt, jobTypes, revisedPlanPrompt, scopeText, sharedFilesPrompt,
  subtaskCheckPrompt, subtaskInstructions, teamPlanText, typeOf
} from './prompts.js';
import { editSchema, names, planSchema, subtaskCheckSchema } from './providers.js';
import { changedFileNames, createReview } from './review.js';
import { PROFILES } from './router.js';
import {
  addEvent, beginStage, closeJobStages, dataDir, defaults, failStage, finishRole, finishStage, isRestarting,
  monitor, projectMemory, queueWaits, rejected, rememberJob, requestApproval, requireJobIntake, requiresMergeApproval,
  roles, sameFolder, save, setStage, skipRole, slotsUsed, state, store, waitForMergeApproval, waitingForMergeApproval, workers,
  checkDeadline
} from './runtime.js';
import {
  NO_WORK_NOTE, isNoWorkRole, mergeCardSubtasks, normalizeSubtasks, runSubtaskScheduler, shouldCheckSubtask, shouldRunSubtasks
} from './team.js';

const { runReviewRounds, reviewIntegrated } = createReview({ drain, editOn });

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
  let scopeInclude = [];
  if (job.scope?.include?.length) {
    const trackedList = (await git(integrated, 'ls-files', '-z').catch(() => '')).split('\0').filter(Boolean);
    scopeInclude = matchScopePaths(job.scope, trackedList).slice(0, 40);
  }
  const original = await snapshot(integrated, scopeInclude);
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

  await runReviewRounds(job, integrated, tracked, signal, resuming);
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

export function sanitizePlanScope(plan, scope) {
  if (!plan || !scope) return { plan, removed: [] };
  const removed = new Set();
  const keep = list => {
    if (!Array.isArray(list)) return list;
    const bad = new Set(outOfScope(scope, list));
    for (const item of bad) removed.add(item);
    return bad.size ? list.filter(item => !bad.has(item)) : list;
  };
  const next = {
    ...plan,
    backendFiles: keep(plan.backendFiles),
    frontendFiles: keep(plan.frontendFiles)
  };
  for (const key of ['backendTasks', 'frontendTasks']) {
    if (Array.isArray(plan[key])) {
      next[key] = plan[key].map(task => task && Array.isArray(task.files) ? { ...task, files: keep(task.files) } : task);
    }
  }
  return { plan: next, removed: [...removed] };
}

export function compactPlanForEdit(plan, role, action) {
  if (!plan || typeof plan !== 'object') return plan;
  const filesKey = role + 'Files';
  if (action === 'subtask' || action === 'fix_review') {
    return {
      contract: plan.contract,
      acceptance: plan.acceptance,
      ...(Array.isArray(plan[filesKey]) ? { [filesKey]: plan[filesKey] } : {})
    };
  }
  return {
    ...(plan[role] !== undefined ? { [role]: plan[role] } : {}),
    contract: plan.contract,
    acceptance: plan.acceptance,
    ...(Array.isArray(plan[filesKey]) ? { [filesKey]: plan[filesKey] } : {})
  };
}

async function makePlan(job, cwd, original, signal, prompt) {
  const plan = await call(job, 'plan', cwd, prompt + teamPlanText(job, defaults.team), planContext(job, original), planSchema, signal);
  signal.throwIfAborted();
  const merged = mergeCardSubtasks(plan, job.cardSubtasks, job.settings.team?.maxSubtasks);
  const { plan: scoped, removed } = sanitizePlanScope(merged, job.scope);
  job.plan = scoped;
  if (removed.length) {
    addEvent(job, 'ขอบเขตงาน', 'ตัดไฟล์นอก scope ออกจากแผน ' + removed.length + ' ไฟล์: ' + removed.slice(0, 8).join(', '));
  }
  finishRole(job, 'plan');
}

function planContext(job, original) {
  return JSON.stringify({ project: projectMemory(job), repo: JSON.parse(original) });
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
  const fields = { plan: compactPlanForEdit(job.plan, role, action), project: projectMemory(job), ...context };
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
    save(job);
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

function unsafeRoot(folder) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return sameFolder(path.parse(folder).root.replace(/[\\/]+$/, ''), folder.replace(/[\\/]+$/, '')) || Boolean(home && sameFolder(folder, home));
}

async function createJob({ title, prompt, repo, runChecks, routes, fromJob, extraChecks = [], maxPrompt = 8000,
  card, cardSubtasks, chatConversationId, budgetUsd, type, scope, approvals, pinned, profile, warnings }) {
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
  const previousAttempt = buildPreviousAttempt(source || null);
  if (previousAttempt) job.previousAttempt = previousAttempt;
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
  if (chatConversationId !== undefined && chatConversationId !== null && chatConversationId !== '') {
    if (typeof chatConversationId !== 'string') throw Error('chatConversationId ต้องเป็นข้อความ');
    if (!store.getConversation(chatConversationId)) throw Error('ไม่พบบทสนทนาสำหรับ chatConversationId');
    job.chatConversationId = chatConversationId;
  }
  state.jobs.push(job);
  save();
  setImmediate(drain);
  return job;
}

export { createJob, drain, editOn, hasIntegratedBuild, readRoutes, reviewIntegrated, runTeam, unsafeRoot };
