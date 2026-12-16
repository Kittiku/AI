// Pure helpers for the chat page (display and request shaping only).

export const historyLimit = 10;
export const messageLimit = 4000;

export function selectPendingTaskCards(jobs, limit = 3) {
  const lastActivity = job => job.updatedAt ?? job.approval?.requestedAt ?? job.finishedAt ?? job.createdAt ?? 0;
  return (Array.isArray(jobs) ? jobs : [])
    .filter(job => job?.status === 'needs_review' || job?.status === 'waiting_approval')
    .sort((a, b) => lastActivity(b) - lastActivity(a))
    .slice(0, Math.max(0, limit));
}

// Focus a prefilled chat box only with a mouse or trackpad: on touch screens it would pop up the keyboard.
export function shouldFocusDraft(draft, matchMedia) {
  return Boolean(draft) && Boolean(matchMedia?.('(pointer: fine)').matches);
}

export function shouldSendOnEnter(event) {
  const native = event?.nativeEvent;
  return event?.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey &&
    !event.isComposing && !native?.isComposing && event.keyCode !== 229 && event.which !== 229 &&
    native?.keyCode !== 229 && native?.which !== 229;
}

// ---- Multi-AI panel mode ----
export const providerMeta = {
  claudecode: { name: 'Claude Code', color: '#eb6834' },
  gemini: { name: 'Gemini', color: '#2a78d6' },
  codex: { name: 'ChatGPT', color: '#1baf7a' },
  antigravity: { name: 'Antigravity', color: '#8b5cf6' }
};
export const providerName = (id, name) => (typeof name === 'string' && name) || providerMeta[id]?.name || String(id ?? '');
export const providerColor = id => providerMeta[id]?.color || '#5a6376';

// Calls a panel needs for n ready AIs: n answers + n critiques + 1 summary. Fewer than 2 AIs cannot form a panel.
export const panelCallCount = n => Number.isInteger(n) && n >= 2 ? n * 2 + 1 : 0;

export function normalizePanelInfo(info) {
  const available = (Array.isArray(info?.available) ? info.available : [])
    .map(item => typeof item === 'string' ? { provider: item } : item)
    .filter(item => item && typeof item.provider === 'string')
    .map(item => ({ provider: item.provider, name: providerName(item.provider, item.name) }));
  const limit = Number.isFinite(info?.limit) ? info.limit : null;
  const used = Number.isFinite(info?.used) ? info.used : 0;
  const remaining = limit == null ? null : Math.max(0, Number.isFinite(info?.remaining) ? info.remaining : limit - used);
  return { available, limit, used, remaining };
}

// What the switch shows before sending: how many calls, and why it is disabled if it is.
export function panelPlan(info) {
  const value = normalizePanelInfo(info);
  const n = value.available.length;
  const calls = panelCallCount(n);
  let reason = '';
  if (n < 2) reason = 'ต้องมี AI พร้อมใช้อย่างน้อย 2 ตัว (ตอนนี้ ' + n + ' ตัว)';
  else if (value.remaining != null && calls > value.remaining) reason = 'เพดานการเรียกวันนี้เหลือ ' + value.remaining + ' ไม่พอสำหรับ ' + calls + ' การเรียก';
  return { enabled: !reason, calls, count: n, reason, names: value.available.map(item => item.name), remaining: value.remaining, limit: value.limit, used: value.used };
}

export function panelCallsText(plan) {
  if (plan.reason) return plan.reason;
  const base = 'จะใช้ ' + plan.calls + ' การเรียก (' + plan.count + ' ตอบ + ' + plan.count + ' ตรวจ + 1 สรุป) · ' + plan.names.join(', ');
  return plan.remaining != null ? base + ' · เหลือวันนี้ ' + plan.remaining : base;
}

export const skipStageLabels = { answer: 'ขั้นตอบ', critique: 'ขั้นตรวจ', summary: 'ขั้นสรุป' };

// Server panel result -> display sections: summary on top, then one entry per AI, then skipped AIs.
export function panelSections(panel) {
  const list = value => Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
  const answers = list(panel?.answers), critiques = list(panel?.critiques);
  const order = [];
  for (const item of [...list(panel?.participants), ...answers, ...critiques]) if (!order.includes(item.provider)) order.push(item.provider);
  const members = order.map(provider => {
    const answer = answers.find(item => item.provider === provider), critique = critiques.find(item => item.provider === provider);
    const name = providerName(provider, answer?.name || critique?.name || list(panel?.participants).find(item => item.provider === provider)?.name);
    return { provider, name, color: providerColor(provider), answer: String(answer?.text ?? ''), critique: String(critique?.text ?? '') };
  });
  const skipped = list(panel?.skipped).map(item => ({
    provider: item.provider, name: providerName(item.provider, item.name),
    stage: skipStageLabels[item.stage] || String(item.stage ?? ''), reason: String(item.reason ?? '')
  }));
  const summary = panel?.summary && typeof panel.summary.text === 'string' ? { text: panel.summary.text, provider: panel.summary.provider, name: providerName(panel.summary.provider) } : null;
  const calls = panel?.calls && Number.isFinite(panel.calls.used) ? panel.calls : null;
  return { summary, members, skipped, calls };
}

// ---- Conversation project binding ----
export const noProjectLabel = 'ไม่ระบุ';

// Old conversations have no projectId: empty, null, undefined and "ไม่ระบุ" all mean "no project" ('').
export function normalizeProjectId(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  return !text || text === noProjectLabel ? '' : text;
}

export const conversationProjectId = conversation => normalizeProjectId(conversation?.projectId);

// Body value for PATCH/POST: null clears the binding.
export const projectIdForRequest = value => normalizeProjectId(value) || null;

export function findBoundProject(projects, projectId) {
  const id = normalizeProjectId(projectId);
  if (!id) return null;
  return (Array.isArray(projects) ? projects : []).find(item => item && (item.id === id || item.name === id)) || null;
}

// <select> options: "ไม่ระบุ" first, then projects. A bound project that no longer exists stays visible.
export function projectOptions(projects, projectId) {
  const list = (Array.isArray(projects) ? projects : []).filter(item => item && typeof item.name === 'string')
    .map(item => ({ value: item.id ?? item.name, label: item.name }));
  const id = normalizeProjectId(projectId);
  if (id && !list.some(item => item.value === id)) list.push({ value: id, label: id + ' (ไม่พบโปรเจกต์)' });
  return [{ value: '', label: noProjectLabel }, ...list];
}

// Claude Code and Antigravity can read project files; Gemini API / OpenAI answer without file access.
export function chatModelProvider(model) {
  const id = typeof model === 'string' ? model : model?.provider;
  return typeof id === 'string' ? id.trim().toLowerCase() : '';
}
export const canReadCode = model => ['claudecode', 'antigravity'].includes(chatModelProvider(model));
export const isNoFileModel = model => {
  const provider = chatModelProvider(model);
  return provider !== '' && !['claudecode', 'antigravity'].includes(provider);
};

export const codeReadingWarning = 'การอ่านโค้ดต้องใช้ Claude Code หรือ Antigravity — โมเดลแชตที่ใช้อยู่ (Gemini API/OpenAI) อ่านไฟล์โปรเจกต์ไม่ได้ แต่ยังตอบแชตได้ตามปกติ';

// Warning shown when a project is selected but the chat model cannot read code; '' otherwise.
export function codeReadingNotice({ projectId, model, panel = false } = {}) {
  if (panel || !normalizeProjectId(projectId)) return '';
  return isNoFileModel(model) ? codeReadingWarning : '';
}

// Build a short history from user and assistant text, using the newest `limit` entries.
export function buildHistory(messages, limit = historyLimit) {
  return (Array.isArray(messages) ? messages : [])
    .filter(item => (item?.role === 'user' || item?.role === 'assistant') && typeof item.content === 'string' && item.content.trim())
    .slice(-limit)
    .map(({ role, content }) => ({ role, content }));
}

export function normalizeUsage(usage) {
  const limit = Number.isFinite(usage?.limit) ? usage.limit : null;
  const used = Number.isFinite(usage?.used) ? usage.used : 0;
  if (limit == null) return null;
  const remaining = Number.isFinite(usage?.remaining) ? usage.remaining : Math.max(0, limit - used);
  return { used, limit, remaining: Math.max(0, remaining) };
}

export const isLimitReached = usage => Boolean(usage) && usage.remaining <= 0;

export function usageText(usage) {
  const value = normalizeUsage(usage);
  if (!value) return '';
  if (value.remaining <= 0) return 'ถึงเพดานข้อความวันนี้แล้ว (' + value.used + '/' + value.limit + ') ลองใหม่ได้พรุ่งนี้';
  return 'วันนี้ใช้ไป ' + value.used + '/' + value.limit + ' ข้อความ เหลือ ' + value.remaining;
}

export function canSend(text, { pending = false, usage = null } = {}) {
  const value = String(text ?? '').trim();
  return Boolean(value) && value.length <= messageLimit && !pending && !isLimitReached(normalizeUsage(usage));
}

// Edited card text -> card object, or an error message.
export function parseCardText(text) {
  let card;
  try { card = JSON.parse(text); } catch (error) { return { error: 'JSON ไม่ถูกต้อง: ' + error.message }; }
  if (!card || typeof card !== 'object' || Array.isArray(card)) return { error: 'Task Card ต้องเป็น object' };
  return { card };
}

// The body sent to the existing create endpoint (POST /api/cards). The server validates it again.
// chatConversationId is an optional top-level field (never part of card.source).
export function cardRequestBody(card, chatConversationId) {
  const body = { card: { ...card, source: card.source || { kind: 'chat' } } };
  if (typeof chatConversationId === 'string' && chatConversationId) body.chatConversationId = chatConversationId;
  return body;
}

// ---- job_update messages ----
export const jobUpdateStatusLabels = { complete: 'เสร็จแล้ว', needs_review: 'ต้องตรวจ', failed: 'ล้มเหลว', cancelled: 'ยกเลิก' };

// Buttons for a job_update message, from the CURRENT job state (not the state when the message was written).
export function jobUpdateActions(update, liveJob) {
  const jobId = typeof update?.jobId === 'string' ? update.jobId : '';
  const status = liveJob?.status;
  return {
    open: Boolean(jobId),
    merge: Boolean(jobId) && status === 'complete' && !liveJob.merged,
    fix: Boolean(jobId) && status === 'needs_review',
    resume: Boolean(jobId) && Boolean(liveJob) && (status === 'failed' || status === 'cancelled')
  };
}

// Normalised view of message.jobUpdate for display; null when the message is not a job update.
export function jobUpdateView(message) {
  if (message?.kind !== 'job_update' || !message.jobUpdate || typeof message.jobUpdate !== 'object') return null;
  const update = message.jobUpdate;
  const count = Number.isFinite(update.findingsCount) ? update.findingsCount : 0;
  return {
    jobId: String(update.jobId ?? ''), title: String(update.title ?? ''), status: String(update.status ?? ''),
    statusLabel: jobUpdateStatusLabels[update.status] ?? String(update.status ?? ''),
    summary: String(update.summary ?? ''), findingsCount: count
  };
}

// Changes when a job linked to this conversation reaches a finished state, so the thread can be reloaded.
export function chatJobsSignature(jobs, conversationId) {
  if (!conversationId || !Array.isArray(jobs)) return '';
  return jobs.filter(job => job?.chatConversationId === conversationId &&
    ['complete', 'needs_review', 'failed', 'cancelled'].includes(job.status))
    .map(job => [job.id, job.status, job.round ?? 0, job.finishedAt ?? job.updatedAt ?? ''].join(':')).sort().join('|');
}

// ---- Chat progress (SSE) and cancel ----
export const thinkingText = 'กำลังคิด…';
export const stoppingText = 'กำลังหยุด…';
const requestIdPattern = /^[a-zA-Z0-9_-]{8,128}$/;
export const isValidRequestId = value => typeof value === 'string' && requestIdPattern.test(value);

// URL-safe id (letters, digits, "-" and "_"; 8-128 chars). Uses crypto when available.
export function createRequestId(cryptoImpl = globalThis.crypto) {
  let id = '';
  try {
    if (typeof cryptoImpl?.randomUUID === 'function') id = cryptoImpl.randomUUID().replace(/[^a-zA-Z0-9]/g, '');
    else if (typeof cryptoImpl?.getRandomValues === 'function') {
      id = Array.from(cryptoImpl.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    }
  } catch { id = ''; }
  if (id.length < 16) id = Date.now().toString(36) + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
  return 'c' + id.slice(0, 40);
}

export const progressUrl = requestId => '/api/chat/progress/' + encodeURIComponent(requestId);
export const cancelUrl = requestId => '/api/chat/cancel/' + encodeURIComponent(requestId);

export const initialProgress = () => ({ text: thinkingText, kind: 'thinking', status: 'running', stopping: false });

// Apply one SSE event to the progress state; always returns a new, valid state.
export function applyProgressEvent(state, eventName, data) {
  const current = state && typeof state === 'object' ? state : initialProgress();
  let payload = data;
  if (typeof data === 'string') { try { payload = JSON.parse(data); } catch { return current; } }
  if (!payload || typeof payload !== 'object') return current;
  if (eventName === 'progress') {
    const text = typeof payload.text === 'string' ? payload.text.trim().slice(0, 300) : '';
    if (!text || current.status !== 'running') return current;
    return { ...current, text, kind: typeof payload.kind === 'string' ? payload.kind : 'tool' };
  }
  if (eventName === 'done') {
    const status = ['completed', 'cancelled', 'error'].includes(payload.status) ? payload.status : 'completed';
    return { ...current, status, stopping: false };
  }
  return current;
}

export function progressLabel(state) {
  if (!state) return thinkingText;
  if (state.stopping || state.status === 'cancelled') return stoppingText;
  return state.text || thinkingText;
}

// Opens the progress stream. Never throws: with no EventSource or on any error it returns a no-op handle,
// so the POST /api/chat request is never affected. onUpdate(event, data) gets raw events; close() is idempotent.
export function openProgressStream(requestId, { onProgress, onDone, EventSourceImpl = globalThis.EventSource } = {}) {
  const noop = { close() {}, active: false };
  if (!isValidRequestId(requestId) || typeof EventSourceImpl !== 'function') return noop;
  let source;
  try { source = new EventSourceImpl(progressUrl(requestId)); } catch { return noop; }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { source.close(); } catch { /* ignore */ }
  };
  const listen = (name, handler) => {
    try {
      source.addEventListener(name, event => {
        if (closed) return;
        let data = null;
        try { data = JSON.parse(event?.data); } catch { return; }
        try { handler?.(data); } catch { /* UI callback errors must not break the stream */ }
        if (name === 'done') close();
      });
    } catch { /* ignore */ }
  };
  listen('progress', onProgress);
  listen('done', onDone);
  // On error the browser retries on its own; we only stop when it gave up (CLOSED).
  try { source.onerror = () => { if (source.readyState === 2) close(); }; } catch { /* ignore */ }
  return { close, get active() { return !closed; } };
}

// Asks the server to cancel. Resolves to { ok, cancelled }; never rejects.
export async function cancelChatRequest(requestId, fetchImpl = globalThis.fetch) {
  if (!isValidRequestId(requestId) || typeof fetchImpl !== 'function') return { ok: false, cancelled: false };
  try {
    // Relay answers 403 to a non-GET request that is not JSON.
    const response = await fetchImpl(cancelUrl(requestId), {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    const body = await response.json().catch(() => ({}));
    return { ok: Boolean(response.ok), cancelled: Boolean(body?.cancelled) };
  } catch { return { ok: false, cancelled: false }; }
}

// POST /api/chat answered with a cancellation (HTTP 499 or cancelled: true).
export const isCancelledResponse = (status, body) => status === 499 || body?.cancelled === true;

// Readable rows for a draft card; empty fields are left out.
export function cardSummaryRows(card) {
  if (!card || typeof card !== 'object') return [];
  const list = value => Array.isArray(value) && value.length ? value : null;
  const rows = [
    ['ชื่องาน', card.title], ['โปรเจกต์', card.project], ['ประเภท', card.type], ['เป้าหมาย', card.goal], ['บริบท', card.context],
    ['ไฟล์ที่แก้ได้', list(card.scope?.include)?.join(', ')], ['ห้ามแก้', list(card.scope?.exclude)?.join(', ')],
    ['ข้อจำกัด', list(card.constraints)?.map(item => '- ' + item).join('\n')],
    ['เกณฑ์รับงาน', list(card.acceptance)?.map(item => '- [' + (item.check || 'review') + '] ' + item.text +
      (item.check === 'command' && item.command ? ' (`' + item.command + '`)' : '')).join('\n')],
    ['งานย่อย', list(card.subtasks)?.map((item, index) => (index + 1) + '. [' + item.role + '] ' + item.title).join('\n')],
    ['อนุมัติ', list(card.approvals)?.map(item => item === 'before_merge' ? 'ก่อน merge' : item === 'after_plan' ? 'หลังวางแผน' : item).join(', ')],
    ['งบ (USD)', card.routing?.budget_usd]
  ];
  return rows.filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(([label, value]) => ({ label, value: String(value) }));
}
