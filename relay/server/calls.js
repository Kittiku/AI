import { attemptChanges, attemptState, git, restoreAttempt } from './git.js';
import { monitorFiles, updateLiveProgress } from './monitor.js';
import * as chatProviders from './providers.js';
import { generate, names, pacificDay, quota, refreshClaudeCode, refreshCodex, USAGE } from './providers.js';
import { rank, screenContext } from './router.js';
import { preferredSubtaskProvider } from './team.js';
import { formatPreviousAttempt } from './previousAttempt.js';
import {
  addEvent, approvals, beginStage, checkDeadline, deadlineOf, failStage, jobWrites, monitor, queueWaits, rejected,
  requestApproval, roles, root, save, setStage, sleep, state, stopJob, store, track, workers
} from './runtime.js';
import { chatPromptFor, chatSchema, toolInstructions } from './prompts.js';
import { chatToolProgress } from './chatProgress.js';

const cooldowns = {};

function publicQuotas() {
  const values = quota(state.settings, state.usage);
  for (const [provider, info] of Object.entries(values)) info.cooldownUntil = cooldowns[provider] || null;
  return values;
}

// Configured primary and fallback first; in autonomous mode every other AI follows.
// `waitUntil` marks an AI that is only short of quota, so the job can wait for it.
function providerStatus(provider, role, settings, values, now) {
  const info = values[provider];
  if (!info) return { blocked: 'ยังไม่เชื่อมต่อ' };
  const validWindows = info.windows.filter(window => (!window.resetAt || window.resetAt > now) &&
    (provider === 'gemini' || now - info.updatedAt < 5 * 60_000));
  const reserve = role === 'review' ? 0 : settings.reserve?.[provider] ?? 10;
  const low = validWindows.filter(window => window.remaining <= reserve);
  if (!info.ready) return { blocked: info.note || 'ยังไม่เชื่อมต่อ' };
  if (info.cooldownUntil > now) return { blocked: 'ติด rate limit ชั่วคราว', waitUntil: info.cooldownUntil };
  if (low.length) return { blocked: 'โควตาถึงระดับที่กันไว้', waitUntil: Math.max(...low.map(window => window.resetAt || now + 30 * 60_000)) };
  return { blocked: '' };
}

const routingStats = () => store.providerStats(Date.now() - 60 * 86_400_000);
const providerSlots = Object.fromEntries(Object.keys(names).map(id => [id, { running: 0, waiting: new Set() }]));

function jobWait(job) {
  if (jobWrites.get(job.id) === 'merge_lock') return { waitReason: 'merge_lock' };
  if (job.status === 'queued') return queueWaits.get(job.id) ?? {};
  if (job.status !== 'running') return {};
  for (const [provider, slot] of Object.entries(providerSlots)) {
    if ([...slot.waiting].some(waiter => waiter.job.id === job.id)) return { waitReason: 'provider_limit', waitingProvider: provider };
  }
  return {};
}

const providerLimit = provider => state.settings.concurrency.perProvider[provider] ?? Infinity;

function takeProvider(provider) {
  providerSlots[provider].running++;
  return () => {
    providerSlots[provider].running--;
    dispatchProvider(provider);
  };
}

function dispatchProvider(provider) {
  const slot = providerSlots[provider];
  for (const waiter of slot.waiting) {
    if (slot.running >= providerLimit(provider)) break;
    slot.waiting.delete(waiter);
    waiter.start(takeProvider(provider));
  }
}

function acquireProvider(job, provider, signal) {
  signal.throwIfAborted();
  const slot = providerSlots[provider];
  if (!slot.waiting.size && slot.running < providerLimit(provider)) return takeProvider(provider);
  let waiter;
  const stop = () => {
    slot.waiting.delete(waiter);
    waiter.reject(signal.reason);
  };
  return new Promise((start, reject) => {
    waiter = { job, start, reject };
    slot.waiting.add(waiter);
    signal.addEventListener('abort', stop, { once: true });
    monitor.publish();
  }).finally(() => {
    signal.removeEventListener('abort', stop);
    monitor.publish();
  });
}
// Providers already assigned within this job. Parallel subtask calls have individual keys.
const inflight = new Map();

// Automatic mode: every AI that is ready is scored; the ones that are not ready follow, so waiting for quota still works.
function autoCandidates(role, settings, job, values, now, options = {}, stats = routingStats()) {
  const all = Object.keys(names).map(provider => ({ provider, extra: false, ...providerStatus(provider, role, settings, values, now) }));
  const ready = all.filter(item => !item.blocked).map(item => item.provider);
  const siblingRole = role === 'backend' ? 'frontend' : role === 'frontend' ? 'backend' : null;
  const siblings = new Set();
  for (const [key, provider] of inflight.get(job?.id) ?? []) {
    if (key !== options.routeKey && (options.routeKey || key === siblingRole || (siblingRole && typeof key === 'symbol'))) {
      siblings.add(provider);
    }
  }
  const implementers = new Set(job ? ['backend', 'frontend'].map(key => job.stages?.[key]?.provider).filter(provider => Object.hasOwn(names, provider)) : []);
  if (options.implementer) implementers.add(options.implementer);
  const wanted = wantedProvider(job, role, options.subtask);
  const pinned = wanted && ready.includes(wanted) ? wanted : null;
  const { action, diffBytes, contextBytes, contextLimits } = options;
  const size = { contextBytes, contextLimits };
  const ranking = rank({ role, candidates: ready, quotas: values, settings, stats,
    context: { implementers, siblings, pinned }, now, action, diffBytes, ...size });
  // A provider that's over its context limit cannot help when its quota resets.
  const waiting = all.filter(item => item.waitUntil).map(item => item.provider);
  const oversized = [...ranking.skipped, ...screenContext(waiting, size).skipped];
  const blocked = all.filter(item => item.blocked && !oversized.some(skip => skip.provider === item.provider))
    .map(item => ({ ...item, extra: !item.waitUntil }));
  const list = [...ranking.map(row => ({ provider: row.provider, extra: false, blocked: '', row })), ...blocked];
  list.decision = { mode: 'auto', profile: settings.routing.profile, pinned, ranking,
    skipped: [...oversized, ...blocked.map(item => ({ provider: item.provider, reason: item.blocked }))] };
  return list;
}

// An extra fix round has its own provider choice. Subtask edits can override their role's Task Card pin.
function wantedProvider(job, role, subtask) {
  const fix = job?.fixRequest?.provider;
  if (fix && ['backend', 'frontend'].includes(role)) return fix;
  return preferredSubtaskProvider(subtask, job?.pinned?.[role]);
}

function routeCandidates(role, settings, job, options = {}) {
  const now = Date.now();
  const values = publicQuotas();
  if (settings.routing?.mode === 'auto') return autoCandidates(role, settings, job, values, now, options);
  const preferred = wantedProvider(job, role, options.subtask);
  const configured = [...new Set([...(preferred ? [preferred] : []), ...settings.routes[role]])].filter(provider => Object.hasOwn(names, provider));
  const order = [...new Set([...configured, ...(settings.auto?.allProviders ? Object.keys(names) : [])])];
  return order.map(provider => ({ provider, extra: !configured.includes(provider), ...providerStatus(provider, role, settings, values, now) }));
}

function recordRouting(job, entry) {
  job.routing = [...(job.routing || []), entry].slice(-60);
  save(undefined, { jobIds: [job.id] });
}

class ScopeViolation extends Error {
  constructor(cwd, message) {
    super(message);
    this.cwd = cwd;
  }
}

// `accept` can reject a well-formed answer (for example "blocked" or edits that do not apply);
// a rejected answer counts as that AI failing, so the fallback AI gets the task.
// options.edit: this call changes code. Claude Code and Codex then edit the worktree directly (when agentEdits is on);
// Relay records what changed so a rejected answer can be undone before the next AI tries.
// Edit calls can supply a context factory that runs after the provider and write mode are known.
async function call(job, role, cwd, task, context, schema, signal, accept, options = {}) {
  try { return await callCore(job, role, cwd, task, context, schema, signal, accept, options); }
  finally {
    const assigned = inflight.get(job.id);
    assigned?.delete(options.routeKey ?? role);
    if (assigned?.size === 0) inflight.delete(job.id);
  }
}

async function callCore(job, role, cwd, task, context, schema, signal, accept, options = {}) {
  const routeKey = options.routeKey ?? role;
  const action = options.action ?? role;
  const modelRole = action === 'check_subtask' ? 'check' : options.edit ? 'implement' : role;
  const round = job.round || 0;
  // options.quiet: a side call (a lead's check) that must not change the role's stage or provider in the monitor.
  const quiet = Boolean(options.quiet);
  const label = options.label ?? roles[role];
  const stageSet = patch => { if (!quiet) setStage(job, role, patch); };
  const stageTrack = (patch, code) => { if (!quiet) track(job, role, patch, code); };
  const stageFail = () => { if (!quiet) failStage(job, role); };
  if (!options.edit && !quiet) beginStage(job, role, action, job.branch, round);
  if (role === 'review' || !publicQuotas().codex.ready) await refreshCodex(root);
  const wanted = wantedProvider(job, role, options.subtask);
  if ((wanted === 'claudecode' || job.settings.routing?.mode === 'auto' || job.settings.auto?.allProviders ||
    job.settings.routes[role].includes('claudecode')) && !publicQuotas().claudecode?.ready) await refreshClaudeCode(root);
  if ((wanted === 'antigravity' || job.settings.routing?.mode === 'auto' || job.settings.auto?.allProviders ||
    job.settings.routes[role].includes('antigravity')) && publicQuotas().antigravity && !publicQuotas().antigravity.ready) {
    await chatProviders.refreshAntigravity?.(root);
  }
  let lastError;
  let contextError;
  const contextSkips = new Map();
  const recordedSizeFailures = new Set();
  const payloads = new Map();
  let retriesLeft = job.settings.auto?.retries ?? 0;
  for (;;) {
    checkDeadline(job);
    signal.throwIfAborted();
    let waitUntil = null;
    let failed = false;
    let candidates;
    if (job.settings.routing?.mode === 'auto') {
      const values = publicQuotas();
      const now = Date.now();
      const contextLimits = {};
      for (const provider of Object.keys(names)) {
        if (!values[provider].ready || contextSkips.has(provider)) continue;
        const limit = chatProviders.contextLimit?.(provider);
        if (Number.isFinite(limit)) contextLimits[provider] = limit;
      }
      const contextBytes = {};
      // Only providers with a finite limit need a payload before ranking.
      for (const [provider, limit] of Object.entries(contextLimits)) {
        const { prompt, ...input } = await payloadFor(provider, writesFiles(provider));
        try {
          contextBytes[provider] = chatProviders.contextBytesFor(provider, prompt, schema, {
            ...input, limit, trimReviewDiff: Boolean(options.onReviewDiffTruncated)
          });
        } catch (error) {
          if (error.code !== 'RELAY_CONTEXT_TOO_LARGE') throw error;
          contextBytes[provider] = error.bytes;
        }
      }
      signal.throwIfAborted();
      candidates = autoCandidates(role, job.settings, job, values, now, { ...options, action, contextBytes, contextLimits });
    } else candidates = routeCandidates(role, job.settings, job, options);
    const remaining = candidates.filter(item => !contextSkips.has(item.provider));
    const decision = candidates.decision ?? { mode: 'fixed', ranking: [], skipped: [] };
    const entry = { at: Date.now(), role, action, round, ...decision, attempts: [],
      ...(options.diffBytes !== undefined && { diffBytes: options.diffBytes }),
      skipped: [...decision.skipped.filter(item => !contextSkips.has(item.provider)), ...contextSkips.values()] };
    if (candidates.decision) {
      const first = remaining.find(item => !item.blocked);
      if (first) {
        if (!inflight.has(job.id)) inflight.set(job.id, new Map());
        inflight.get(job.id).set(routeKey, first.provider);
      }
    }
    if (candidates.decision || contextSkips.size) recordRouting(job, entry);
    for (const skip of decision.skipped) {
      if (skip.code !== 'RELAY_CONTEXT_TOO_LARGE' || recordedSizeFailures.has(skip.provider)) continue;
      recordedSizeFailures.add(skip.provider);
      contextError = chatProviders.contextSizeError(skip.provider, skip.limit);
      const step = store.startStep({ jobId: job.id, role, provider: skip.provider, round, action });
      store.finishStep(step, { status: 'failed', error: contextError.message });
      addEvent(job, label, 'ข้าม ' + names[skip.provider] + ' · ' + skip.reason, skip.provider);
    }
    signal.throwIfAborted();
    for (const candidate of remaining) {
      const { provider, blocked, extra, waitUntil: until } = candidate;
      signal.throwIfAborted();
      await budgetGate(job, role, signal);
      if (blocked) {
        if (until) waitUntil = Math.min(waitUntil ?? until, until);
        if (!extra || until) addEvent(job, label, 'ข้าม ' + names[provider] + ' · ' + blocked, provider);
        continue;
      }
      const slot = acquireProvider(job, provider, signal);
      const release = typeof slot === 'function' ? slot : await slot;
      let response;
      try {
        signal.throwIfAborted();
        checkDeadline(job);
        response = await attempt(provider, extra, candidate, entry);
      } finally {
        release();
      }
      if (response) return response;
      if (options.routeKey) inflight.get(job.id)?.delete(routeKey);
      if (!contextSkips.has(provider)) failed = true;
    }
    const auto = job.settings.auto || {};
    const now = Date.now();
    if (failed && retriesLeft > 0) {
      retriesLeft--;
      addEvent(job, label, `ทุก AI ทำไม่สำเร็จ ลองใหม่ใน ${Math.round(retryDelay / 1000)} วินาที (ลองได้อีก ${retriesLeft} ครั้ง)`);
      stageSet({ status: 'retrying', endedAt: null });
      stageTrack({ status: 'retrying', action: 'retry', provider: null, waitUntil: now + retryDelay, endedAt: null }, 'retry_scheduled');
      await sleep(retryDelay, signal);
      stageTrack({ status: 'running', action, waitUntil: null });
      continue;
    }
    if (waitUntil && auto.waitMinutes > 0 && waitUntil - now <= auto.waitMinutes * 60_000 && waitUntil < deadlineOf(job)) {
      addEvent(job, label, 'AI ที่ใช้ได้ติดโควตาทั้งหมด รอถึง ' + clockText(waitUntil) + ' แล้วทำต่อเอง');
      stageSet({ status: 'waiting', waitUntil, endedAt: null });
      stageTrack({ status: 'waiting', action: 'wait_quota', provider: null, waitUntil, endedAt: null }, 'quota_wait');
      await sleep(waitUntil - now + 5_000, signal);
      stageTrack({ status: 'running', action, waitUntil: null });
      await Promise.all([refreshCodex(root), refreshClaudeCode(root), chatProviders.refreshAntigravity?.(root)]).catch(() => {});
      continue;
    }
    break;
  }
  stageSet({ status: 'failed', endedAt: Date.now(), waitUntil: null });
  stageFail();
  throw lastError || contextError || Error('ไม่มี AI ที่พร้อมสำหรับงาน ' + label + ' ตรวจหน้าตั้งค่าหรือโควตาแล้วลองอีกครั้ง');

  function writesFiles(provider) {
    return Boolean(options.edit && job.settings.agentEdits !== false &&
      (provider === 'claudecode' || provider === 'codex' || provider === 'antigravity'));
  }

  // Payloads are cached per shape: agent writers get a file list, Gemini also gets its CLI-sized snapshot.
  function payloadFor(provider, write) {
    const key = write ? 'write' : provider === 'gemini' ? 'gemini' : 'read';
    if (!payloads.has(key)) payloads.set(key, buildPayload(provider, write));
    return payloads.get(key);
  }

  async function buildPayload(provider, write) {
    const text = typeof task === 'function' ? task({ write }) : task;
    const input = typeof context === 'function' ? await context({ provider, write }) : { context, geminiCliContext: options.geminiCliContext };
    return { ...input, prompt: toolInstructions + '\n' + text + '\nUSER TASK\n' + job.prompt + previousAttemptText() };
  }

  // Plan, code-edit and subtask calls learn why the earlier attempt failed. Reviews, checks and /fix rounds are unchanged.
  function previousAttemptText() {
    if (!job.previousAttempt || job.fixRequest) return '';
    if (!(role === 'plan' || role === 'backend' || role === 'frontend') || action === 'fix_subtask') return '';
    const section = formatPreviousAttempt(job.previousAttempt);
    return section ? '\n' + section : '';
  }

  async function attempt(provider, extra, candidate, entry) {
    if (options.routeKey && candidate.row) inflight.get(job.id)?.set(routeKey, provider);
    const write = writesFiles(provider);
    const before = write ? await attemptState(cwd) : null;
    const models = job.settings.models?.[provider];
    const model = models?.[modelRole] || models?.default;
    signal.throwIfAborted();
    entry.attempts.push(provider);
    entry.chosen = provider;
    options.onProvider?.(provider);
    if (candidate.row) {
      if (contextSkips.size) inflight.get(job.id)?.set(routeKey, provider);
      const fallback = 'ลองใช้ ' + names[provider] + ' ต่อ (อันดับ ' + candidate.row.rank + ')';
      if (entry.attempts.length > 1) addEvent(job, label, 'ตัวก่อนหน้าทำไม่สำเร็จ ' + fallback, provider);
      else if (contextSkips.size) addEvent(job, label, fallback, provider);
      else addEvent(job, label, 'มอบหมายให้ ' + names[provider] + ' · เลือกอัตโนมัติ: ' + (candidate.row.reason || 'คะแนนรวมสูงสุด'), provider);
    } else addEvent(job, label, (extra ? 'ตัวที่กำหนดไว้ใช้ไม่ได้ ลองใช้ ' : 'มอบหมายให้ ') + names[provider], provider);
    const startedAt = Date.now();
    stageSet({ status: 'running', provider, startedAt, endedAt: null, waitUntil: null, round });
    const step = store.startStep({ jobId: job.id, role, provider, round, action, startedAt });
    stageTrack({ status: 'running', action, provider, model: model || null, startedAt, endedAt: null, waitUntil: null, changedFiles: null, round },
      (candidate.row ? candidate.row.rank === 1 : provider === (options.subtask?.prefer ?? job.settings.routes[role][0])) ? 'started' : 'provider_fallback');
    if (quiet) monitor.publish();
    let day;
    let response;
    try {
      if (provider === 'gemini') {
        day = pacificDay(Date.now());
        state.usage[day] = (state.usage[day] || 0) + 1;
        save(undefined, { usage: true });
      }
      const { prompt, ...input } = await payloadFor(provider, write);
      signal.throwIfAborted();
      let lastLiveAt = 0;
      const onProgress = quiet ? undefined : progress => {
        const text = typeof progress === 'string' ? progress : progress?.text;
        if (!text) return;
        const now = Date.now();
        if (now - lastLiveAt < 1200) return;
        lastLiveAt = now;
        if (updateLiveProgress(job, role, { liveDetail: String(text).slice(0, 160), liveAt: now })) monitor.publish();
      };
      let livePoll = null;
      if (write && !quiet) {
        let polling = false;
        let knownCount = 0;
        livePoll = setInterval(async () => {
          if (polling || signal.aborted) return;
          polling = true;
          try {
            const raw = await git(cwd, 'status', '--porcelain=v1', '-uall').catch(() => '');
            if (signal.aborted || !raw) return;
            const files = raw.split(/\r?\n/).filter(Boolean).map(line => {
              const body = line.slice(3).trim();
              const arrow = body.lastIndexOf(' -> ');
              return (arrow >= 0 ? body.slice(arrow + 4) : body).replace(/^"(.*)"$/, '$1');
            }).filter(Boolean);
            const safe = monitorFiles(files);
            if (!safe?.length) return;
            const patch = { changedFiles: safe };
            if (safe.length > knownCount) {
              knownCount = safe.length;
              patch.liveDetail = 'ตรวจพบการแก้ไฟล์ ' + safe.at(-1) + (safe.length > 1 ? ' (รวม ' + safe.length + ' ไฟล์)' : '');
              patch.liveAt = Date.now();
            }
            if (updateLiveProgress(job, role, patch)) monitor.publish();
          } finally {
            polling = false;
          }
        }, 5_000);
        livePoll.unref?.();
      }
      try {
        response = await generate(provider, cwd, prompt, schema, signal, () => { day = null; }, {
          ...input, write, model, onProgress,
          onReviewDiffTruncated: options.onReviewDiffTruncated,
          async beforeModelRetry(rejectedModel, canRetry = true) {
            signal.throwIfAborted();
            if (canRetry) stageTrack({ model: null });
            if (rejectedModel) {
              const detail = names[provider] + ' · ' + modelRole + ' · โมเดล ' + rejectedModel + ' ใช้ไม่ได้';
              addEvent(job, 'เตือนเรื่องโมเดล', detail + (canRetry ? ' กลับไปเลือกโมเดลอัตโนมัติ' : ''), provider);
            }
            if (write && canRetry) await restoreWorktree();
          }
        });
      } finally {
        if (livePoll) clearInterval(livePoll);
      }
      addUsage(job, response[USAGE]);
      signal.throwIfAborted();
      const after = write ? await attemptState(cwd, before) : null;
      const changed = write ? attemptChanges(before, after) : [];
      const problem = accept ? await accept(response, { write, changed }) : '';
      if (problem) { store.finishStep(step, { status: 'rejected', usage: response[USAGE], error: problem }); throw Object.assign(Error(problem), { recorded: true }); }
      response[CHANGED] = changed.filter(name => after.files.has(name));
      response[PROVIDER] = provider;
      store.finishStep(step, { status: 'done', usage: response[USAGE] });
      stageTrack({ model: response[USAGE]?.model ?? null, ...(options.edit && { action: 'apply_result' }) });
      addEvent(job, label, response.summary || 'สร้างแผนและ API contract แล้ว', provider);
      return response;
    } catch (error) {
      if (day) { state.usage[day]--; save(undefined, { usage: true }); }
      if (error instanceof ScopeViolation && error.cwd === cwd) {
        store.finishStep(step, { status: 'rejected', usage: response?.[USAGE], error: error.message });
        // Stop sibling roles and subtasks before cleaning up this attempt.
        workers.get(job.id)?.controller.abort(error);
        if (write) {
          await restoreAttempt(cwd, before).catch(rollbackError => {
            error.message += ' · ย้อนการแก้ไฟล์ไม่สำเร็จ ' + rollbackError.message;
          });
        }
        addEvent(job, label, error.message.slice(0, 800), provider);
        throw error;
      }
      const contextLimited = error.code === 'RELAY_CONTEXT_TOO_LARGE';
      if (!error.recorded) store.finishStep(step, {
        status: signal.aborted ? 'cancelled' : 'failed', usage: response?.[USAGE] ?? error[USAGE], error: error.message
      });
      // Verify the rollback before the next attempt can use this worktree.
      if (write) await restoreWorktree();
      signal.throwIfAborted();
      if (contextLimited) {
        contextError = error;
        const skip = { provider, reason: error.message };
        entry.attempts.pop();
        entry.chosen = entry.attempts.at(-1);
        entry.skipped.push(skip);
        // Fixed routing normally has no decision history. Record it when a context skip needs explaining.
        if (entry.mode === 'fixed' && !contextSkips.size) recordRouting(job, entry);
        contextSkips.set(provider, skip);
        const assigned = inflight.get(job.id);
        if (assigned?.get(routeKey) === provider) assigned.delete(routeKey);
        addEvent(job, label, 'ข้าม ' + names[provider] + ' · ' + error.message.slice(0, 800), provider);
        return null;
      }
      lastError = error;
      if (error.cooldown) cooldowns[provider] = Date.now() + error.cooldown;
      addEvent(job, label, error.message.slice(0, 800), provider);
      stageFail();
      return null;
    }

    async function restoreWorktree() {
      try {
        await restoreAttempt(cwd, before);
      } catch (error) {
        signal.throwIfAborted();
        throw Error('ย้อนการแก้ไฟล์ของ ' + names[provider] + ' ไม่สำเร็จ: ' + error.message);
      }
    }
  }
}
// Running totals per job. Subscription runs report a notional cost, so it is kept apart from real API spend.
function addUsage(job, usage) {
  if (!usage) return;
  const total = job.usage ??= { calls: 0, inputTokens: 0, outputTokens: 0, apiCostUsd: 0, subscriptionCostUsd: 0 };
  total.calls++;
  total.inputTokens += usage.inputTokens || 0;
  total.outputTokens += usage.outputTokens || 0;
  if (usage.costUsd) total[usage.billing === 'api' ? 'apiCostUsd' : 'subscriptionCostUsd'] += usage.costUsd;
}
const retryDelay = Number(process.env.RELAY_RETRY_DELAY_MS) || 30_000;
const clockText = time => new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' }).format(time);

const CHANGED = Symbol('changed');
const PROVIDER = Symbol('provider');

const budgetGates = new Map();

const usdText = value => '$' + (value || 0).toFixed(2);
function jobSpend(job) {
  const usage = job.usage || {};
  return (usage.apiCostUsd || 0) + (job.settings.budget?.countSubscription ? usage.subscriptionCostUsd || 0 : 0);
}
const todayKey = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(Date.now());
function startOfToday() {
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  return Date.now() - ((now.getHours() * 60 + now.getMinutes()) * 60 + now.getSeconds()) * 1000;
}
// Stops before an AI call when the job or today's spending reached its budget, until the user approves more.
async function budgetGate(job, role, signal) {
  signal.throwIfAborted();
  let gate = budgetGates.get(job.id);
  if (!gate) {
    gate = { stages: new Set([role]) };
    budgetGates.set(job.id, gate);
    gate.promise = checkBudget(job, signal, gate.stages).catch(error => {
      if (error.userRejected && !signal.aborted) stopJob(job, error);
      throw error;
    }).finally(() => budgetGates.delete(job.id));
  } else if (!gate.stages.has(role)) {
    gate.stages.add(role);
    const approval = approvals.get(job.id);
    if (approval) {
      approval.addStage(role);
      save();
    }
  }
  await gate.promise;
}

async function checkBudget(job, signal, stages) {
  const budget = job.settings.budget || {};
  if (job.budgetUsd > 0) {
    const spent = jobSpend(job);
    if (spent >= job.budgetUsd) {
      const more = job.budgetStepUsd || job.budgetUsd;
      const decision = await requestApproval(job, 'budget', `งานนี้ใช้ไป ${usdText(spent)} ถึงงบ ${usdText(job.budgetUsd)} แล้ว อนุมัติเพื่อเพิ่มงบอีก ${usdText(more)} หรือหยุดงาน`, signal, stages);
      if (decision.decision !== 'approve') throw rejected('หยุดงานเพราะถึงงบที่ตั้งไว้');
      job.budgetStepUsd = more;
      job.budgetUsd = spent + more;
      addEvent(job, 'งบ', 'อนุมัติเพิ่มงบเป็น ' + usdText(job.budgetUsd));
    }
  }
  if (budget.dailyUsd > 0 && job.dailyApproved !== todayKey()) {
    const spent = store.spendSince(startOfToday(), budget.countSubscription);
    if (spent >= budget.dailyUsd) {
      const decision = await requestApproval(job, 'daily_budget', `วันนี้ใช้ไป ${usdText(spent)} ถึงงบต่อวัน ${usdText(budget.dailyUsd)} แล้ว อนุมัติให้งานนี้ทำต่อวันนี้ หรือหยุดงาน`, signal, stages);
      if (decision.decision !== 'approve') throw rejected('หยุดงานเพราะถึงงบต่อวัน');
      job.dailyApproved = todayKey();
    }
  }
}

function chatModelFor(provider, settings) {
  const models = settings.models?.[provider];
  if (provider === 'codex') return chatProviders.defaultChatModel?.(provider);
  return chatProviders.defaultChatModel?.(provider) || models?.plan || models?.default;
}

function selectChatModel(settings) {
  if (typeof chatProviders.canGenerateChat !== 'function') return null;
  const providers = [...settings.routes.plan];
  if (settings.routing.mode === 'auto' || settings.auto.allProviders) providers.push(...Object.keys(names));
  const now = Date.now();
  for (const provider of new Set(providers.filter(Boolean))) {
    const model = chatModelFor(provider, settings);
    if (!(cooldowns[provider] > now) && chatProviders.canGenerateChat(provider, model, settings, state.usage, now)) {
      return { provider, model };
    }
  }
}

const chatToolLimit = 3;

async function answerChat(provider, model, input, signal, { chatDraft, chatTools, projectCwd, project, onProgress }) {
  const codeReading = (provider === 'claudecode' || provider === 'antigravity') && projectCwd ? { projectCwd } : {};
  const prompt = chatPromptFor(project);
  const toolResults = [];
  for (let toolsRemaining = chatToolLimit; toolsRemaining >= 0; toolsRemaining--) {
    const context = JSON.stringify({ ...input, toolResults, toolsRemaining });
    let day;
    try {
      signal.throwIfAborted();
      onProgress?.({ kind: 'thinking', text: 'กำลังคิด…' });
      signal.throwIfAborted();
      if (provider === 'gemini') {
        const now = Date.now();
        if (!chatProviders.canGenerateChat(provider, model, state.settings, state.usage, now)) throw Error('Gemini quota exhausted');
        day = pacificDay(now);
        state.usage[day] = (state.usage[day] || 0) + 1;
        store.persist(state, { usage: true });
      }
      const answer = await chatProviders.generateChat(provider, root, prompt, chatSchema, signal,
        { model, context, ...codeReading, onProgress, onUsage: () => { day = undefined; } });
      signal.throwIfAborted();
      if (!answer.tool) return chatDraft(answer);
      const readTool = chatTools.get(answer.tool);
      if (!readTool) {
        return { reply: 'แชตเรียกได้เฉพาะเครื่องมืออ่านข้อมูล กรุณายืนยันการสร้าง อนุมัติ หรือยกเลิกงานจากปุ่มใน Relay', card: null };
      }
      if (!toolsRemaining) break;
      const progress = onProgress && chatToolProgress(answer.tool);
      if (progress) onProgress(progress);
      signal.throwIfAborted();
      toolResults.push({ tool: answer.tool, result: await readTool(answer.jobId) });
    } catch (error) {
      if (day) {
        state.usage[day]--;
        store.persist(state, { usage: true });
      }
      throw error;
    }
  }
  return { reply: 'แชตอ่านข้อมูลครบจำนวนครั้งต่อข้อความแล้ว กรุณาถามให้เจาะจงขึ้น', card: null };
}

// A model sometimes returns malformed JSON once; one retry is cheaper than failing the whole message.
const chatFormatError = error => error instanceof SyntaxError ||
  /ไม่มีข้อมูลตอบกลับ|ไม่ตรงกับรูปแบบ|ไม่ได้ส่งผล JSON/.test(String(error?.message));
async function answerChatWithRetry(provider, model, input, callbacks) {
  const attempt = () => {
    const timeout = AbortSignal.timeout(120_000);
    const signal = callbacks.signal ? AbortSignal.any([callbacks.signal, timeout]) : timeout;
    return answerChat(provider, model, input, signal, callbacks);
  };
  try { return await attempt(); } catch (error) {
    callbacks.signal?.throwIfAborted();
    if (!chatFormatError(error)) throw error;
    console.error('[Relay] chat reply format error, retrying once:', String(error.message).slice(0, 200));
    return attempt();
  }
}

function panelAvailability(settings) {
  const now = Date.now();
  const available = [];
  const missing = [];
  for (const provider of Object.keys(names)) {
    const model = chatModelFor(provider, settings);
    const name = provider === 'codex'
      ? chatProviders.openAiChatMode === 'subscription' ? 'ChatGPT ผ่าน Codex' : 'ChatGPT'
      : names[provider];
    if (cooldowns[provider] > now) missing.push({ provider, name, reason: 'ติด rate limit ชั่วคราว' });
    else if (typeof chatProviders.canGenerateChat === 'function' && chatProviders.canGenerateChat(provider, model, settings, state.usage, now)) available.push({ provider, name, model });
    else missing.push({ provider, name, reason: provider === 'codex'
      ? chatProviders.openAiChatMode === 'subscription'
        ? 'ตรวจการลงชื่อเข้าใช้ Codex ด้วย ChatGPT และโควตาของแพ็กเกจ'
        : 'ยังไม่ได้ตั้ง OPENAI_API_KEY บนเครื่องที่รัน Relay'
      : 'ยังไม่พร้อมใช้ในแชต (ตรวจการเชื่อมต่อ คีย์ API โมเดลที่ตั้งไว้ หรือเพดานรายวัน)' });
  }
  return { available, missing };
}

async function panelCall(provider, model, prompt, schema, context, signal, onStart) {
  let day;
  try {
    signal.throwIfAborted();
    if (provider === 'gemini') {
      const now = Date.now();
      if (!chatProviders.canGenerateChat(provider, model, state.settings, state.usage, now)) throw Error('Gemini quota exhausted');
      day = pacificDay(now);
      state.usage[day] = (state.usage[day] || 0) + 1;
      store.persist(state);
    }
    // Counted only now: the checks above passed and the request is really being sent.
    onStart?.();
    return await chatProviders.generateChat(provider, root, prompt, schema, signal,
      { model, context: JSON.stringify(context), panel: true, onUsage: () => { day = undefined; } });
  } catch (error) {
    if (day) {
      state.usage[day]--;
      store.persist(state);
    }
    if (error.cooldown) cooldowns[provider] = Date.now() + error.cooldown;
    throw error;
  }
}

export {
  call, CHANGED, PROVIDER, ScopeViolation, routingStats, autoCandidates, routeCandidates, dispatchProvider, jobWait, publicQuotas,
  todayKey, cooldowns, chatModelFor, selectChatModel, answerChatWithRetry, panelAvailability, panelCall
};
