// Pure helpers for the chat page (display and request shaping only).

export const historyLimit = 10;
export const messageLimit = 4000;

// Short history sent with each message: only user/assistant text, newest `limit` entries.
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
export function cardRequestBody(card) {
  return { card: { ...card, source: card.source || { kind: 'chat' } } };
}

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
