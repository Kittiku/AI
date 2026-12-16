import express from 'express';
import spawn from 'cross-spawn';
import path from 'node:path';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { git, repository } from './git.js';
import {
  busy, checkExternalMerge, cleanup, configureMerge, mergeCheck, mergeJob, publicJob, queueMerge, resultRef,
  reviewDetails, scanExternalMerges
} from './merge.js';
import { createJob, drain, hasIntegratedBuild, readRoutes, unsafeRoot } from './pipeline.js';
import { npm } from './checks.js';
import { changedFileNames } from './review.js';
import * as chatProviders from './providers.js';
import { listModels, names, refreshClaudeCode, refreshCodex } from './providers.js';
import { defaultChatPanelDailyLimit, readConcurrencySettings, validChatDailyLimit, conversationTitle } from './store.js';
import { buildStats } from './stats.js';
import { normalizeSelfUpdateSettings, restartMessages } from './restart.js';
import { PROFILES } from './router.js';
import { assessCardSize, cardToJob, evaluateAcceptance, matchScopePaths, taskCardSchema, validateCard, validateScope } from './cards.js';
import { normalizeTeamSettings } from './team.js';
import {
  activeJobs, addEvent, approvals, closeJobStages, closeStore, configureRuntime, defaults, findJob, finishBeforeRestart,
  finishMergeApproval, initializeState, isRestarting, jobWrites, monitor, queueWaits, reopenStore, requireJobIntake,
  requiresMergeApproval, restartController, roles, root, sameFolder, save, serverBoot, shutdownError, state, stopJob, store,
  waitingForMergeApproval, workers
} from './runtime.js';
import {
  answerChatWithRetry, autoCandidates, chatModelFor, cooldowns, dispatchProvider, jobWait,
  panelAvailability, panelCall, publicQuotas, routingStats, selectChatModel, todayKey
} from './calls.js';
import { panelAnswerPrompt, panelAnswerSchema, panelCritiquePrompt, panelCritiqueSchema, panelSummaryPrompt, panelSummarySchema } from './prompts.js';

export { findingKey, reviewStalled, splitReviewDiff } from './review.js';

const restartHandoff = process.env.RELAY_RESTART_HANDOFF === '1' && typeof process.send === 'function';
if (restartHandoff) delete process.env.RELAY_RESTART_HANDOFF;
const modelRoles = ['default', 'plan', 'implement', 'review', 'check'];
let httpServer;
let acceptingRequests = false;
configureRuntime({ closeServer, reopenServer, jobWait });
configureMerge({ npm, changedFileNames });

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
