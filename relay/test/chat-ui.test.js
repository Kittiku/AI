import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildHistory, canSend, cardRequestBody, cardSummaryRows, isLimitReached, normalizeUsage, parseCardText, usageText
} from '../src/chatHelpers.js';

test('buildHistory keeps only the last valid messages', () => {
  const messages = Array.from({ length: 15 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'm' + i, card: { x: 1 } }));
  messages.push({ role: 'system', content: 'no' }, { role: 'user', content: '  ' });
  const history = buildHistory(messages);
  assert.equal(history.length, 10);
  assert.equal(history.at(-1).content, 'm14');
  assert.deepEqual(Object.keys(history[0]), ['role', 'content']);
});

test('usage helpers detect the daily limit', () => {
  assert.equal(normalizeUsage(null), null);
  const usage = normalizeUsage({ used: 50, limit: 50, remaining: 0 });
  assert.equal(isLimitReached(usage), true);
  assert.match(usageText(usage), /ถึงเพดาน/);
  assert.match(usageText({ used: 3, limit: 50, remaining: 47 }), /เหลือ 47/);
  assert.equal(canSend('hi', { usage }), false);
  assert.equal(canSend('hi', { usage: { used: 1, limit: 50, remaining: 49 } }), true);
  assert.equal(canSend('  ', {}), false);
  assert.equal(canSend('hi', { pending: true }), false);
});

test('parseCardText rejects invalid JSON and non-objects', () => {
  assert.ok(parseCardText('{bad').error);
  assert.ok(parseCardText('[1]').error);
  assert.deepEqual(parseCardText('{"title":"a"}').card, { title: 'a' });
});

test('cardRequestBody wraps the card for the existing create endpoint and defaults source to chat', () => {
  assert.deepEqual(cardRequestBody({ title: 't' }), { card: { title: 't', source: { kind: 'chat' } } });
  assert.deepEqual(cardRequestBody({ title: 't', source: { kind: 'paste' } }).card.source, { kind: 'paste' });
});

test('cardSummaryRows skips empty fields and keeps raw text unmodified', () => {
  const rows = cardSummaryRows({ title: '<script>x</script>', project: 'p', goal: 'g', acceptance: [{ text: 'a', check: 'command', command: 'npm test' }], constraints: [] });
  assert.deepEqual(rows.map(row => row.label), ['ชื่องาน', 'โปรเจกต์', 'เป้าหมาย', 'เกณฑ์รับงาน']);
  assert.equal(rows[0].value, '<script>x</script>');
  assert.match(rows[3].value, /npm test/);
  assert.deepEqual(cardSummaryRows(null), []);
});
