import { randomUUID } from 'node:crypto';
import { defaultChatPanelDailyLimit, conversationTitle } from '../store.js';
import { validateCard } from '../cards.js';
import { jobDetailTool } from '../chatJobDetail.js';
import { resultRef } from '../merge.js';
import { changedFileNames } from '../review.js';
import { finishBeforeRestart, findJob, state, store } from '../runtime.js';
import {
  answerChatWithRetry, chatModelFor, cooldowns, panelAvailability, panelCall, publicQuotas, selectChatModel, todayKey
} from '../calls.js';
import { panelAnswerPrompt, panelAnswerSchema, panelCritiquePrompt, panelCritiqueSchema, panelSummaryPrompt, panelSummarySchema } from '../prompts.js';

import { createChatProgressRegistry, isChatRequestId } from '../chatProgress.js';

const requestIdError = 'requestId ต้องเป็น a-z A-Z 0-9 _ - ยาว 8–128 ตัวอักษร';
const chatTextLimit = 4_000;
const chatCardJsonLimit = 8_000;
const chatHistoryLength = 8;
const conversationNotFound = 'ไม่พบบทสนทนา';
// Panel mode: every ready AI answers, each critiques the others once, one AI summarizes.
// At most N×2+1 calls, no second round, and every call goes through generateChat (native tools off).
// Other AIs' answers are passed only as JSON data under otherAnswers/answers, never as instructions.
const panelTimeoutMs = 150_000;
const panelText = value => {
  const text = String(value ?? '');
  return (text.includes('\n') ? text : text.replaceAll(String.raw`\n`, '\n')).trim().slice(0, chatTextLimit);
};
const panelList = value => (Array.isArray(value) ? value : []).map(panelText).filter(Boolean).slice(0, 10);

function formatChatHistory(history, mode) {
  // job_update messages are Relay status notes, not something the AI said: keep them out of the AI history
  // before the window is cut so they neither mislead the AI nor use up history slots.
  return history.filter(item => item?.kind !== 'job_update').slice(-chatHistoryLength).map(({ role, content, card }) => {
    const entry = { role, content: content.slice(0, chatTextLimit) };
    if (mode === 'chat' && role === 'assistant' && card && typeof card === 'object' && !Array.isArray(card)) {
      entry.cardJson = JSON.stringify(card).slice(0, chatCardJsonLimit);
    }
    return entry;
  });
}

// Registers the chat routes and returns chatPanelState, which /api/state also reports.
export function registerChatRoutes(app, { chatProviders, intake }) {
  const { findCardProject, checkCardScope } = intake;
  const progressRegistry = createChatProgressRegistry();

  function readChatInput(body) {
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > chatTextLimit) return { error: 'ข้อความต้องมีความยาว 1–4000 ตัวอักษร' };
    const history = body.history === undefined ? [] : body.history;
    if (!Array.isArray(history) || history.some(item => !['user', 'assistant'].includes(item?.role) || typeof item.content !== 'string')) {
      return { error: 'ประวัติแชตต้องเป็นรายการข้อความของ user หรือ assistant' };
    }
    return { message, history };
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
    ['relay_job_detail', jobId => jobDetailTool(state.jobs, jobId, job => {
      const ref = resultRef(job);
      return ref && job.repo && job.base ? changedFileNames(job.repo, job.base, ref) : [];
    })],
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

  function publicChatProvider(provider) {
    return provider === 'codex' && chatProviders.openAiChatMode === 'api' ? 'openai' : provider;
  }

  function chatPanelState() {
    const limit = state.settings.chatPanelDailyLimit ?? defaultChatPanelDailyLimit;
    const { available, missing } = panelAvailability(state.settings);
    const selected = selectChatModel(state.settings);
    return {
      chatModel: selected ? { ...selected, provider: publicChatProvider(selected.provider) } : null,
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

  // undefined = not given; null/"" = no project; a string must match a known project.
  function readProjectId(value) {
    if (value === undefined) return { value };
    if (value === null || value === '') return { value: null };
    if (typeof value !== 'string') return { error: 'projectId ต้องเป็นข้อความหรือ null' };
    if (!state.projects.some(item => item.id === value)) return { error: 'ไม่พบโปรเจกต์นี้' };
    return { value };
  }

  const sameRepo = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
  function projectContext(project) {
    const recentJobs = state.jobs.filter(job => sameRepo(job.repo, project.path)).slice(-5).reverse()
      .map(({ id, title, status }) => ({ id, title, status }));
    return { name: project.name, path: project.path, checks: project.checks ?? [], recentJobs };
  }

  app.patch('/api/chat/conversations/:id', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!store.getConversation(req.params.id)) return res.status(404).json({ error: conversationNotFound });
    const parsed = readProjectId(req.body?.projectId);
    if (parsed.error || parsed.value === undefined) return res.status(400).json({ error: parsed.error ?? 'ต้องระบุ projectId' });
    const conversation = store.updateConversationProject(req.params.id, parsed.value);
    if (!conversation) return res.status(404).json({ error: conversationNotFound });
    res.json({ conversation: { ...conversation, projectId: conversation.projectId ?? null } });
  });
  app.get('/api/chat/conversations', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ conversations: store.listConversations(20).map(item => ({ ...item, projectId: item.projectId ?? null })) });
  });
  app.get('/api/chat/conversations/:id', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const conversation = store.getConversation(req.params.id);
    if (!conversation) return res.status(404).json({ error: conversationNotFound });
    res.json({ conversation: { ...conversation, projectId: conversation.projectId ?? null } });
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
      .filter(item => item?.kind !== 'job_update' && ['user', 'assistant'].includes(item?.role) && typeof item.content === 'string' && item.content.trim());
    return { id: existing.id, title: existing.title, storedProjectId: existing.projectId ?? null };
  }

  function saveConversation(conversation, input, mode, result) {
    const at = Date.now();
    return store.appendConversation({ id: conversation.id, title: conversation.title, at, projectId: conversation.projectId, messages: [
      { id: randomUUID(), role: 'user', content: input.message, at, mode },
      { id: randomUUID(), role: 'assistant', content: String(result.reply ?? ''), at, mode, card: result.card ?? null, panel: result.panel ?? null }
    ] });
  }

  // Cancelled before an answer: the chat is not counted and no reply is saved.
  function cancelledChat(id, day, res) {
    store.cancelChat(id, day);
    return res.status(499).json({ cancelled: true, error: 'ยกเลิกคำขอแล้ว' });
  }

  app.get('/api/chat/progress/:requestId', (req, res) => {
    if (!isChatRequestId(req.params.requestId)) return res.status(400).json({ error: requestIdError });
    progressRegistry.subscribe(req.params.requestId, res);
  });
  app.post('/api/chat/cancel/:requestId', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { requestId } = req.params;
    if (!isChatRequestId(requestId)) return res.status(400).json({ error: requestIdError });
    res.json({ ok: true, cancelled: progressRegistry.cancel(requestId), requestId });
  });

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
    // Optional; only the normal chat mode uses it (panel ignores it).
    const rawRequestId = mode === 'chat' ? req.body.requestId : undefined;
    if (rawRequestId !== undefined && !isChatRequestId(rawRequestId)) return res.status(400).json({ error: requestIdError });
    const requestId = rawRequestId;
    const conversation = resolveConversation(req.body, input);
    if (conversation.error) return res.status(conversation.status).json({ error: conversation.error });
    const requestedProject = readProjectId(req.body.projectId);
    if (requestedProject.error) return res.status(400).json({ error: requestedProject.error });
    // Only an explicit selection is written; otherwise the stored project (if any) stays.
    conversation.projectId = requestedProject.value;
    const activeProjectId = requestedProject.value === undefined ? conversation.storedProjectId ?? null : requestedProject.value;
    input.history = formatChatHistory(input.history, mode);
    if (mode === 'panel') return answerPanel(input, res, conversation);

    const limited = () => res.status(429).json({
      error: 'ถึงเพดานข้อความแชตของวันนี้แล้ว กรุณาลองใหม่วันถัดไปตามเวลาไทย',
      dailyUsage: currentChatUsage()
    });
    if (!currentChatUsage().remaining) return limited();
    const selected = selectChatModel(state.settings);
    if (!selected) {
      return res.status(503).json({ error: 'ยังไม่มีโมเดลที่พร้อมใช้สำหรับแชต ตรวจการเชื่อมต่อ Claude Code, Antigravity หรือการตั้งค่า Gemini API / OpenAI API' });
    }

    const id = randomUUID();
    const day = todayKey();
    const tracked = requestId ? progressRegistry.start(requestId) : null;
    if (requestId && !tracked) return res.status(409).json({ error: 'requestId นี้ถูกใช้แล้ว' });
    if (!store.beginChat({ id, at: Date.now(), message: input.message, day, limit: state.settings.chatDailyLimit })) {
      tracked?.finish('error');
      return limited();
    }

    const project = activeProjectId ? state.projects.find(item => item.id === activeProjectId) : null;
    const reading = ['claudecode', 'antigravity'].includes(selected.provider) && Boolean(project?.path);
    const codeReading = { active: reading, provider: publicChatProvider(selected.provider) };
    if (activeProjectId && !reading) {
      codeReading.reason = !project ? 'ไม่พบโปรเจกต์ที่ผูกไว้กับบทสนทนานี้' : 'การอ่านโค้ดต้องใช้ Claude Code หรือ Antigravity';
    }
    let result;
    try {
      result = await answerChatWithRetry(selected.provider, selected.model, input, {
        chatDraft, chatTools,
        ...(tracked ? { signal: tracked.signal, onProgress: tracked.publish } : {}),
        ...(project ? { project: projectContext(project) } : {}),
        ...(reading ? { projectCwd: project.path } : {})
      });
    } catch (error) {
      if (tracked?.signal.aborted) return cancelledChat(id, day, res);
      console.error('[Relay] chat failed:', selected.provider, String(error?.message ?? error).slice(0, 500));
      if (error.cooldown) cooldowns[selected.provider] = Date.now() + error.cooldown;
      const reply = 'โมเดลตอบแชตไม่สำเร็จ กรุณาตรวจการตั้งค่าหรือโควตาแล้วลองอีกครั้ง';
      store.finishChat(id, { reply, card: null });
      tracked?.finish('error');
      return res.status(502).json({ error: reply, dailyUsage: currentChatUsage() });
    }
    if (tracked?.signal.aborted) return cancelledChat(id, day, res);
    store.finishChat(id, result);
    const saved = saveConversation(conversation, input, 'chat', result);
    tracked?.finish('completed');
    res.json({
      ...result, conversationId: saved.id, conversation: { ...saved, projectId: saved.projectId ?? null },
      projectId: saved.projectId ?? null, codeReading, dailyUsage: currentChatUsage()
    });
  }));

  return { chatPanelState };
}
