import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { notifyJobUpdate } from './jobUpdates.js';
import { closeMonitorStages, createMonitor, liveStage, recordMonitor } from './monitor.js';
import { createRestartController, defaultSelfUpdateSettings, normalizeSelfUpdateSettings } from './restart.js';
import {
  defaultChatDailyLimit, defaultChatPanelDailyLimit, defaultCleanupSettings, defaultConcurrencySettings,
  normalizeCleanupSettings, normalizeConcurrencySettings, openStore, validChatDailyLimit
} from './store.js';
import { normalizeTeamSettings } from './team.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const dataDir = path.resolve(process.env.RELAY_DATA_DIR || path.join(root, '.relay'));
const serverBoot = { bootId: randomUUID(), startedAt: Date.now(), supervised: process.env.RELAY_SUPERVISED === '1' };

const roles = { plan: 'วางแผน', backend: 'Backend', frontend: 'Frontend', review: 'รีวิว' };

const defaults = {
  models: {}, chatDailyLimit: defaultChatDailyLimit, chatPanelDailyLimit: defaultChatPanelDailyLimit,
  routes: { plan: ['claudecode', 'gemini'], backend: ['claudecode', 'codex'], frontend: ['gemini', 'claudecode'], review: ['codex', 'gemini'] },
  reserve: { claudecode: 10, gemini: 10, codex: 20, antigravity: 10 }, geminiDailyLimit: 0, maxRounds: 2,
  // Autonomous mode: try every connected AI, wait for quota instead of failing, retry failed steps, cap the total time.
  auto: { allProviders: true, waitMinutes: 60, retries: 2, maxJobMinutes: 180 },
  // Claude Code and Codex edit files directly in the job's worktree instead of returning JSON.
  agentEdits: true,
  // Routing: "auto" lets Relay score the AIs for every step; "fixed" uses the primary/fallback table above.
  routing: { mode: 'auto', profile: 'balanced', minSamples: 5 },
  approvals: { afterPlan: false },
  selfUpdate: defaultSelfUpdateSettings,
  cleanup: defaultCleanupSettings,
  concurrency: defaultConcurrencySettings,
  // Team mode: split medium and hard tasks and schedule ready pieces within each role.
  team: normalizeTeamSettings({ mode: 'auto', maxSubtasks: 4 }),
  // Budgets in USD; 0 = no limit. countSubscription also counts the API-equivalent value of subscription runs.
  budget: { perJobUsd: 0, dailyUsd: 0, countSubscription: true }
};
let store;
let state;
// Claude API was removed; saved routes that named it move to Claude Code.
function migrateSettings(settings) {
  for (const [role, route] of Object.entries(settings.routes)) {
    const next = route.map(provider => provider === 'claude' ? 'claudecode' : provider);
    if (next[1] === next[0]) next[1] = '';
    settings.routes[role] = next;
  }
  const { claude: _removed, ...reserve } = settings.reserve;
  settings.reserve = { ...defaults.reserve, ...reserve };
  settings.auto = { ...defaults.auto, ...settings.auto };
  settings.agentEdits ??= defaults.agentEdits;
  settings.routing = { ...defaults.routing, ...settings.routing };
  settings.approvals = { ...defaults.approvals, ...settings.approvals };
  settings.selfUpdate = normalizeSelfUpdateSettings(settings.selfUpdate);
  settings.cleanup = normalizeCleanupSettings(settings.cleanup);
  settings.concurrency = normalizeConcurrencySettings(settings.concurrency);
  settings.budget = { ...defaults.budget, ...settings.budget };
  settings.team = normalizeTeamSettings({ ...defaults.team, ...settings.team });
}
function initializeState() {
  mkdirSync(dataDir, { recursive: true });
  store = openStore(dataDir);
  state = store.load({ settings: structuredClone(defaults), jobs: [], usage: {}, projects: [] });
  migrateSettings(state.settings);
  state.settings.models ??= {};
  if (!validChatDailyLimit(state.settings.chatDailyLimit)) state.settings.chatDailyLimit = defaultChatDailyLimit;
  if (!validChatDailyLimit(state.settings.chatPanelDailyLimit)) state.settings.chatPanelDailyLimit = defaultChatPanelDailyLimit;
  state.projects ??= [];
  for (const job of state.jobs) {
    if (job.settings) job.settings.models ??= {};
    const update = job.selfUpdate;
    if (update?.restart && !update.restarted && Number.isFinite(update.at) && update.at < serverBoot.startedAt) {
      update.restarted = true;
      update.restartedAt = serverBoot.startedAt;
    }
    if (['queued', 'running', 'waiting_approval'].includes(job.status)) {
      job.settings ??= structuredClone(state.settings);
      migrateSettings(job.settings);
    } else if (job.settings) {
      job.settings.team = normalizeTeamSettings({ ...defaults.team, ...job.settings.team });
      job.settings.concurrency = normalizeConcurrencySettings(job.settings.concurrency);
    }
  }
  for (const project of state.projects) project.checks ??= [];
  // A job that was running when the app closed goes back to the queue and continues from its last finished step.
  // After three restarts in a row it stops, so a job that crashes the app cannot loop forever.
  store.closeOpenSteps();
  recoverJobs(state.jobs);
  monitor = createMonitor(state, activeJobIds, restartController.getState, jobWait, id => store.monitorSteps(id));
  save();
}

function recoverJobs(jobs) {
  for (const job of jobs) {
    const wasStopping = job.status === 'stopping';
    if (wasStopping) {
      job.status = 'cancelled';
      job.finishedAt ??= Date.now();
    }
    if (waitingForMergeApproval(job)) {
      lastApprovalRequestedAt = Math.max(lastApprovalRequestedAt, job.approval.requestedAt);
      continue;
    }
    if (job.status === 'waiting_approval') { job.status = 'running'; job.approval = null; }
    if (job.status !== 'running') {
      closeJobStages(job, job.status === 'queued' ? 'pending' : job.status === 'cancelled' ? 'cancelled' : 'failed');
      if (wasStopping) notifyJobUpdate(store, job);
      continue;
    }
    job.restarts = (job.restarts || 0) + 1;
    if (job.restarts > 3) {
      job.status = 'interrupted';
      job.finishedAt = Date.now();
      closeJobStages(job, 'failed');
      job.error = 'แอปปิดระหว่างงานนี้เกิน 3 ครั้ง จึงหยุดไว้ กด "ทำต่อจากจุดที่ค้าง" เพื่อเริ่มอีกครั้ง';
      continue;
    }
    job.status = 'queued';
    job.resuming = true;
    closeJobStages(job, 'pending');
    job.events.push({ title: 'ทำต่อ', detail: 'แอปปิดระหว่างทำงาน เมื่อเปิดใหม่จะทำต่อจากขั้นที่ค้าง', at: Date.now() });
  }
}

const workers = new Map();
const queueWaits = new Map();
const jobWrites = new Map();
const activeJobs = () => [
  ...[...workers.values()].filter(worker => !worker.resume).map(worker => worker.job),
  ...state.jobs.filter(job => !workers.has(job.id) && waitingForMergeApproval(job))
];
const activeJobIds = () => activeJobs().map(job => job.id);
const slotsUsed = () => [...workers.values()].filter(worker => !worker.resume && !worker.planningAhead).length;
let monitor;
let restartController;
let jobWait;

function configureRuntime({ closeServer, reopenServer, jobWait: readJobWait }) {
  jobWait = readJobWait;
  restartController = createRestartController({
    getJobs: () => state.jobs,
    getWorkers: () => workers,
    closeServer,
    reopenServer,
    supervised: serverBoot.supervised,
    onStateChange: () => monitor.publish()
  });
}

const isRestarting = () => restartController.getState().status === 'restarting';
const shutdownError = 'Relay กำลังรีสตาร์ท กรุณาลองอีกครั้งหลังเชื่อมต่อใหม่';
function requireJobIntake() {
  if (isRestarting()) throw Object.assign(Error(shutdownError), { status: 503 });
}

function save(finishedJob, scope) {
  if (finishedJob) notifyJobUpdate(store, finishedJob);
  store.persist(state, scope);
  void restartController.onJobsChanged();
  monitor.publish();
}

function closeJobStages(job, status) {
  const now = Date.now();
  closeMonitorStages(job, status, now);
  for (const stage of Object.values(job.stages || {})) {
    if (liveStage(stage.status)) Object.assign(stage, { status, waitUntil: null, endedAt: status === 'pending' ? null : now });
  }
  if (job.approval) job.approval = null;
}

function track(job, key, patch, code) {
  if (job.status === 'stopping') return;
  recordMonitor(job, key, patch, code);
  save(undefined, { jobIds: [job.id] });
}

function beginStage(job, key, action, branch, round) {
  track(job, key, {
    status: 'running', action, branch, round, provider: null, model: null,
    startedAt: Date.now(), endedAt: null, waitUntil: null, changedFiles: null, note: null
  }, 'started');
}

function finishStage(job, key, status, patch) {
  track(job, key, { status, endedAt: Date.now(), waitUntil: null, ...patch }, 'completed');
}

function setStage(job, key, patch) {
  job.stages ??= {};
  job.stages[key] = { ...job.stages[key], ...patch };
  save(undefined, { jobIds: [job.id] });
}
function addEvent(job, title, detail, provider) {
  job.events.push({ title, detail, provider, at: Date.now() });
  save(undefined, { jobIds: [job.id] });
}
function failStage(job, key) {
  if (job.monitor?.stages[key]?.status === 'failed') return;
  track(job, key, { status: 'failed', action: null, endedAt: Date.now(), waitUntil: null }, 'failed');
}

function finishRole(job, role, patch, monitorPatch) {
  const completed = { status: 'done', endedAt: Date.now(), waitUntil: null };
  recordMonitor(job, role, { ...completed, ...monitorPatch }, 'completed');
  setStage(job, role, { ...completed, ...patch });
}

function skipRole(job, role, note) {
  const skipped = { status: 'skipped', note, provider: null, startedAt: null, endedAt: Date.now(), waitUntil: null };
  recordMonitor(job, role, { ...skipped, action: null, branch: null, round: job.round || 0, changedFiles: null, model: null }, 'completed');
  setStage(job, role, skipped);
}

function sleep(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', stop, { once: true });
  });
}
const deadlineOf = job => (job.startedAt || Date.now()) + (job.waitedMs || 0) + (job.settings.auto?.maxJobMinutes || 180) * 60_000;
function checkDeadline(job) {
  if (Date.now() > deadlineOf(job)) throw Error('งานใช้เวลาเกิน ' + job.settings.auto.maxJobMinutes + ' นาทีที่ตั้งไว้ จึงหยุด');
}

// Project memory the AIs see on every step: the user's notes and a summary of recent jobs.
function projectMemory(job) {
  const project = state.projects.find(item => sameFolder(item.path, job.repo));
  if (!project) return null;
  return { notes: project.notes || '', recentWork: (project.memory || []).slice(0, 5) };
}
function rememberJob(job) {
  const project = state.projects.find(item => sameFolder(item.path, job.repo));
  if (!project || !['complete', 'needs_review'].includes(job.status)) return;
  const entry = { jobId: job.id, title: job.title, type: job.type || 'feature', status: job.status, at: Date.now(),
    summary: (job.review?.summary || '').slice(0, 600), files: (job.changedFiles || []).slice(0, 20) };
  project.memory = [entry, ...(project.memory || []).filter(item => item.jobId !== job.id)].slice(0, 10);
}

// Approval gates pause the worker until the user decides in the app or through MCP.
const approvals = new Map();

let lastApprovalRequestedAt = 0;

function createApproval(kind, message, started = Date.now()) {
  lastApprovalRequestedAt = Math.max(started, lastApprovalRequestedAt + 1);
  return { kind, message, requestedAt: lastApprovalRequestedAt };
}

const requiresMergeApproval = job => job.approvalGates?.includes('before_merge');
const waitingForMergeApproval = job => job.status === 'waiting_approval' && job.approval?.kind === 'before_merge';

// Keep the request in the job document so waiting for a merge decision needs no worker.
function waitForMergeApproval(job, { target, tip, cleanup = false }) {
  const message = 'ตรวจผลลัพธ์ก่อนอนุมัติ merge' + (target ? ' เข้า ' + target : '') + (tip ? ' (' + tip.slice(0, 7) + ')' : '');
  const previousStatus = job.approval?.previousStatus ?? job.status;
  job.approval = { ...createApproval('before_merge', message), target, tip, cleanup, previousStatus };
  job.status = 'waiting_approval';
  job.finishedAt = null;
  recordMonitor(job, 'delivery', { status: 'waiting', action: 'wait_approval', endedAt: null }, 'approval_requested');
  addEvent(job, 'รออนุมัติ', message);
}

async function requestApproval(job, kind, message, signal, stages) {
  signal.throwIfAborted();
  const started = Date.now();
  job.approval = createApproval(kind, message, started);
  job.status = 'waiting_approval';
  const previousStages = new Map();
  function addStage(key) {
    if (previousStages.has(key)) return;
    previousStages.set(key, job.monitor.stages[key] ?? {});
    recordMonitor(job, key, {
      status: 'waiting', action: 'wait_approval', waitUntil: null, endedAt: null,
      round: job.fixRequest?.round ?? job.round ?? 0,
      ...(kind === 'plan' ? {} : { provider: null, model: null })
    }, 'approval_requested');
  }
  let abort;
  let decision;
  try {
    decision = await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      approvals.set(job.id, { resolve, addStage });
      signal.addEventListener('abort', abort, { once: true });
      for (const key of stages) addStage(key);
      addEvent(job, 'รออนุมัติ', message);
    });
    return decision;
  } finally {
    if (!signal.aborted && decision?.decision !== 'reject') {
      for (const [key, previous] of previousStages) job.monitor.stages[key] = previous;
    }
    if (abort) signal.removeEventListener('abort', abort);
    approvals.delete(job.id);
    job.waitedMs = (job.waitedMs || 0) + Date.now() - started;
    job.approval = null;
    if (job.status === 'waiting_approval') job.status = 'running';
    save(undefined, { jobIds: [job.id] });
  }
}
const rejected = message => Object.assign(Error(message), { userRejected: true });

function stopJob(job, reason) {
  job.status = 'stopping';
  queueWaits.delete(job.id);
  closeJobStages(job, 'cancelled');
  workers.get(job.id).controller.abort(reason);
  save(undefined, { jobIds: [job.id] });
}

function finishMergeApproval(job, status) {
  job.approval = null;
  job.finishedAt = Date.now();
  job.status = status;
  recordMonitor(job, 'delivery', {
    status: status === 'needs_review' ? 'warning' : status === 'cancelled' ? 'cancelled' : 'done',
    action: 'finish', endedAt: job.finishedAt, waitUntil: null
  }, 'completed');
  notifyJobUpdate(store, job);
}

const sameFolder = (a, b) => a.toLowerCase() === b.toLowerCase();

const findJob = id => state.jobs.find(item => item.id === id);

function finishBeforeRestart(handler) {
  return (req, res) => restartController.runWrite(() => handler(req, res));
}

function closeStore() {
  store.close();
  store = null;
}

function reopenStore() {
  if (!store) {
    store = openStore(dataDir);
    store.load(state); // Restore the store's cache of persisted rows for subsequent updates and deletions.
    store.persist(state); // Undo boot bookkeeping a replacement may have saved before failing to start.
  }
}

export {
  root, dataDir, serverBoot, roles, defaults, state, store, monitor, configureRuntime, initializeState,
  recoverJobs, closeStore, reopenStore, workers, queueWaits, jobWrites, activeJobs, slotsUsed, restartController,
  isRestarting, shutdownError, requireJobIntake, finishBeforeRestart, save, closeJobStages, track, beginStage,
  finishStage, setStage, addEvent, failStage, finishRole, skipRole, sleep, deadlineOf, checkDeadline, sameFolder,
  projectMemory, rememberJob, approvals, requiresMergeApproval, waitingForMergeApproval, waitForMergeApproval,
  requestApproval, rejected, finishMergeApproval, stopJob, findJob
};
