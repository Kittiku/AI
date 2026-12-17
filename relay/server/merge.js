import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { git, previewMerge, rebaseForMerge, removeWorktreeFolder, worktreePaths } from './git.js';
import { shouldAutoRestart } from './restart.js';
import {
  addEvent, dataDir, findJob, finishMergeApproval, isRestarting, jobWrites, monitor, rememberJob,
  requiresMergeApproval, restartController, root, sameFolder, save, state, store,
  waitForMergeApproval, waitingForMergeApproval, workers
} from './runtime.js';
import { jobWait } from './calls.js';

// Helpers that live in the pipeline layer (checks and diff listing) are handed in to keep imports one-directional.
let npm;
let changedFileNames;
function configureMerge(dependencies) {
  ({ npm, changedFileNames } = dependencies);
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

// Remove the links (never their targets) before a worktree folder is deleted.
function unlinkDependencies(cwd) {
  for (const relative of dependencyDirs(cwd)) {
    const target = path.join(cwd, ...relative.split('/'));
    if (isLink(target)) { try { rmSync(target, { force: true }); } catch {} }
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

const busy = job => jobWrites.has(job.id) || workers.has(job.id) || ['queued', 'running', 'stopping', 'waiting_approval'].includes(job.status);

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
  store.persist(state, { jobIds: [job.id] });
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
  save(undefined, { jobIds: [job.id] });
}

// Jobs whose worktree/branch are safe to clean automatically: already merged, failed, or cancelled.
// Unmerged complete / needs_review jobs are never touched automatically.
function isStaleWorktreeJob(job, { olderThanDays = 0, now = Date.now() } = {}) {
  if (!job || busy(job)) return false;
  if (!job.worktree && !job.branchKept) return false;
  if (!job.merged && !['failed', 'cancelled'].includes(job.status)) return false;
  if (olderThanDays > 0) {
    const settledAt = job.merged?.at ?? job.finishedAt ?? job.createdAt ?? 0;
    if (now - settledAt < olderThanDays * 86_400_000) return false;
  }
  return true;
}

function staleWorktreeJobs(options) {
  return (state?.jobs || []).filter(job => isStaleWorktreeJob(job, options));
}

let pruningStale = false;
async function cleanupStaleWorktrees({ olderThanDays = 0, now = Date.now() } = {}) {
  if (pruningStale || !store || isRestarting()) return { cleaned: 0, failed: [], remaining: staleWorktreeJobs().length };
  pruningStale = true;
  let cleaned = 0;
  const failed = [];
  try {
    const targets = staleWorktreeJobs({ olderThanDays, now });
    for (const job of targets) {
      if (isRestarting() || !isStaleWorktreeJob(job, { olderThanDays, now })) continue;
      jobWrites.set(job.id, 'cleanup');
      try {
        await cleanup(job, !job.merged?.rebasedTip);
        cleaned++;
      } catch (error) {
        failed.push({ id: job.id, title: job.title, error: String(error?.message || error).slice(0, 300) });
      } finally {
        jobWrites.delete(job.id);
      }
    }
    return { cleaned, failed, remaining: staleWorktreeJobs().length };
  } finally {
    pruningStale = false;
  }
}

async function pruneStaleWorktrees() {
  const days = state?.settings?.cleanup?.autoPruneDays ?? 0;
  if (!(days > 0)) return { cleaned: 0, failed: [], remaining: staleWorktreeJobs().length };
  return cleanupStaleWorktrees({ olderThanDays: days });
}

export {
  busy, checkExternalMerge, cleanup, cleanupMerged, cleanupStaleWorktrees, clearSubtaskWorktrees, configureMerge,
  dependencyDirs, externalMergeQueue, isLink, isStaleWorktreeJob, mergeCheck, mergeJob, pruneStaleWorktrees,
  publicJob, queueMerge, removeWorktree, resultRef, reviewDetails, scanExternalMerges, staleWorktreeJobs,
  unlinkDependencies
};
