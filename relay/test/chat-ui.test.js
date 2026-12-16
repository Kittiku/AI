import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  jobUpdateActions, jobUpdateView, chatJobsSignature, buildHistory, canSend, cardRequestBody, cardSummaryRows, isLimitReached, normalizeUsage, parseCardText, usageText,
  panelCallCount, panelPlan, panelCallsText, panelSections, providerColor, selectPendingTaskCards, shouldSendOnEnter,
  normalizeProjectId, conversationProjectId, projectIdForRequest, findBoundProject, projectOptions, canReadCode,
  codeReadingNotice, noProjectLabel
} from '../src/chatHelpers.js';

test('project id defaults to "ไม่ระบุ" and old conversations without projectId still work', () => {
  assert.equal(noProjectLabel, 'ไม่ระบุ');
  for (const value of [undefined, null, '', '  ', 'ไม่ระบุ', 5]) assert.equal(normalizeProjectId(value), '');
  assert.equal(conversationProjectId({ id: 'old', messages: [] }), '');
  assert.equal(conversationProjectId(null), '');
  assert.equal(conversationProjectId({ projectId: 'p1' }), 'p1');
  assert.equal(projectIdForRequest(''), null);
  assert.equal(projectIdForRequest('p1'), 'p1');
});

test('switching project finds the bound project and builds options with "ไม่ระบุ" first', () => {
  const projects = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  assert.equal(findBoundProject(projects, 'b').name, 'B');
  assert.equal(findBoundProject(projects, ''), null);
  assert.equal(findBoundProject(projects, 'zzz'), null);
  assert.equal(findBoundProject(null, 'a'), null);
  assert.deepEqual(projectOptions(projects, '').map(o => o.label), ['ไม่ระบุ', 'A', 'B']);
  assert.equal(projectOptions(projects, '')[0].value, '');
  const missing = projectOptions(projects, 'gone');
  assert.equal(missing.at(-1).value, 'gone');
  assert.equal(projectOptions(null, null).length, 1);
});

test('code reading warning appears only for a bound project with Gemini API/OpenAI', () => {
  assert.equal(canReadCode('claudecode'), true);
  assert.equal(canReadCode({ provider: 'claudecode' }), true);
  assert.equal(canReadCode('gemini'), false);
  assert.equal(codeReadingNotice({ projectId: 'a', model: 'claudecode' }), '');
  assert.match(codeReadingNotice({ projectId: 'a', model: 'gemini' }), /Claude Code/);
  assert.match(codeReadingNotice({ projectId: 'a', model: { provider: 'openai' } }), /Claude Code/);
  assert.equal(codeReadingNotice({ projectId: '', model: 'gemini' }), '');
  assert.equal(codeReadingNotice({ projectId: 'ไม่ระบุ', model: 'openai' }), '');
  assert.equal(codeReadingNotice({ projectId: 'a', model: 'gemini', panel: true }), '');
  assert.equal(codeReadingNotice(), '');
});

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

test('cardRequestBody attaches chatConversationId at top level only when given', () => {
  const body = cardRequestBody({ title: 't' }, 'conv-1');
  assert.equal(body.chatConversationId, 'conv-1');
  assert.deepEqual(body.card, { title: 't', source: { kind: 'chat' } });
  for (const empty of [undefined, null, '']) {
    assert.deepEqual(cardRequestBody({ title: 't' }, empty), { card: { title: 't', source: { kind: 'chat' } } });
  }
});

test('ChatPage confirm passes the current conversation id to cardRequestBody', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/ChatPage.jsx', import.meta.url), 'utf8');
  assert.match(source, /cardRequestBody\(card, conversationId\)/);
});

test('jobUpdateView shows title, status, summary, findings and jobId; ignores other messages', () => {
  const view = jobUpdateView({ role: 'assistant', kind: 'job_update', text: 'x',
    jobUpdate: { jobId: 'j1', title: 'งาน A', status: 'needs_review', summary: 'ควรแก้', findingsCount: 3, round: 1 } });
  assert.deepEqual(view, { jobId: 'j1', title: 'งาน A', status: 'needs_review', statusLabel: 'ต้องตรวจ', summary: 'ควรแก้', findingsCount: 3 });
  assert.equal(jobUpdateView({ role: 'assistant', text: 'hi' }), null);
  assert.equal(jobUpdateView({ kind: 'job_update' }), null);
});

test('jobUpdateActions follow the current job status', () => {
  const update = { jobId: 'j1' };
  const keys = a => Object.keys(a).filter(key => a[key]).sort();
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'complete' })), ['merge', 'open']);
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'complete', merged: { into: 'main' } })), ['open']);
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'needs_review' })), ['fix', 'open']);
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'failed' })), ['open', 'resume']);
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'cancelled' })), ['open', 'resume']);
  assert.deepEqual(keys(jobUpdateActions(update, { status: 'running' })), ['open']);
  assert.deepEqual(keys(jobUpdateActions(update, undefined)), ['open']);
  assert.deepEqual(keys(jobUpdateActions({}, { status: 'complete' })), []);
});

test('chatJobsSignature changes when a linked job finishes a round', () => {
  const jobs = [{ id: 'a', status: 'running', chatConversationId: 'c1' }, { id: 'b', status: 'complete', chatConversationId: 'c2' }];
  assert.equal(chatJobsSignature(jobs, 'c1'), '');
  const done = [{ ...jobs[0], status: 'complete' }, jobs[1]];
  assert.notEqual(chatJobsSignature(done, 'c1'), '');
  assert.equal(chatJobsSignature(done, 'c1').includes('b'), false);
  assert.equal(chatJobsSignature(null, 'c1'), '');
});

test('JobUpdateMessage confirms before calling the existing merge endpoint', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/JobUpdateMessage.jsx', import.meta.url), 'utf8');
  const check = source.indexOf("'/merge-check'"), merge = source.indexOf("'/merge', 'POST'");
  assert.ok(check > 0 && merge > check);
  assert.match(source, /onClick=\{prepareMerge\}/);
  assert.match(source, /onClick=\{confirmMerge\}/);
  assert.doesNotMatch(source, /onClick=\{confirmMerge\}[\s\S]*onClick=\{prepareMerge\}[\s\S]*prepareMerge\(\)\s*;?\s*confirmMerge/);
  const page = await readFile(new URL('../src/ChatPage.jsx', import.meta.url), 'utf8');
  assert.match(page, /kind === 'job_update'/);
});

test('cardSummaryRows skips empty fields and keeps raw text unmodified', () => {
  const rows = cardSummaryRows({ title: '<script>x</script>', project: 'p', goal: 'g', acceptance: [{ text: 'a', check: 'command', command: 'npm test' }], constraints: [] });
  assert.deepEqual(rows.map(row => row.label), ['ชื่องาน', 'โปรเจกต์', 'เป้าหมาย', 'เกณฑ์รับงาน']);
  assert.equal(rows[0].value, '<script>x</script>');
  assert.match(rows[3].value, /npm test/);
  assert.deepEqual(cardSummaryRows(null), []);
});

test('panelCallCount is N*2+1 and zero below two AIs', () => {
  assert.equal(panelCallCount(2), 5);
  assert.equal(panelCallCount(3), 7);
  assert.equal(panelCallCount(1), 0);
  assert.equal(panelCallCount(0), 0);
});

test('panelPlan disables the switch with a reason when fewer than 2 AIs or the limit is too low', () => {
  const two = [{ provider: 'claudecode', name: 'Claude Code' }, { provider: 'gemini', name: 'Gemini' }];
  const ok = panelPlan({ available: two, limit: 100, used: 10, remaining: 90 });
  assert.equal(ok.enabled, true);
  assert.equal(ok.calls, 5);
  assert.match(panelCallsText(ok), /5 การเรียก/);
  const one = panelPlan({ available: [two[0]], limit: 100, remaining: 100 });
  assert.equal(one.enabled, false);
  assert.match(one.reason, /อย่างน้อย 2/);
  assert.equal(panelPlan(null).enabled, false);
  const low = panelPlan({ available: two, limit: 100, used: 97, remaining: 3 });
  assert.equal(low.enabled, false);
  assert.match(low.reason, /ไม่พอ/);
});

test('panelSections puts summary first, pairs answers with critiques, keeps colours and skipped list', () => {
  const sections = panelSections({
    participants: [{ provider: 'claudecode' }, { provider: 'gemini' }],
    answers: [{ provider: 'claudecode', name: 'Claude Code', text: 'a1' }, { provider: 'gemini', name: 'Gemini', text: 'a2' }],
    critiques: [{ provider: 'gemini', name: 'Gemini', text: 'c2' }],
    summary: { text: '<b>s</b>', provider: 'claudecode' },
    skipped: [{ provider: 'codex', stage: 'answer', reason: 'ล้ม' }],
    calls: { planned: 7, used: 4 }
  });
  assert.equal(sections.summary.text, '<b>s</b>');
  assert.deepEqual(sections.members.map(item => item.answer), ['a1', 'a2']);
  assert.deepEqual(sections.members.map(item => item.critique), ['', 'c2']);
  assert.equal(sections.members[0].color, '#eb6834');
  assert.equal(providerColor('gemini'), '#2a78d6');
  assert.equal(providerColor('codex'), '#1baf7a');
  assert.equal(sections.skipped[0].stage, 'ขั้นตอบ');
  assert.equal(sections.skipped[0].name, 'ChatGPT');
  assert.equal(panelSections(null).members.length, 0);
});

test('selectPendingTaskCards shows the three latest jobs that need review or approval', () => {
  const jobs = [
    { id: 'older', status: 'needs_review', createdAt: 10 },
    { id: 'finished', status: 'needs_review', createdAt: 1, finishedAt: 30 },
    { id: 'complete', status: 'complete', createdAt: 90 },
    { id: 'approval', status: 'waiting_approval', createdAt: 2, approval: { requestedAt: 40 } },
    { id: 'recent', status: 'needs_review', updatedAt: 50 },
    { id: 'queued', status: 'queued', createdAt: 100 }
  ];
  assert.deepEqual(selectPendingTaskCards(jobs).map(job => job.id), ['recent', 'approval', 'finished']);
  assert.deepEqual(selectPendingTaskCards(jobs, 1), [jobs[4]]);
  assert.deepEqual(selectPendingTaskCards(jobs, 0), []);
  assert.deepEqual(selectPendingTaskCards(null), []);
  assert.equal(jobs[0].id, 'older');
});

test('shouldSendOnEnter allows only unmodified Enter outside IME composition', () => {
  const enter = { key: 'Enter' };
  assert.equal(shouldSendOnEnter(enter), true);
  assert.equal(shouldSendOnEnter({ ...enter, nativeEvent: { isComposing: false, keyCode: 13 } }), true);
  for (const modifier of ['shiftKey', 'ctrlKey', 'altKey', 'metaKey']) {
    assert.equal(shouldSendOnEnter({ ...enter, [modifier]: true }), false, modifier);
  }
  const composing = [
    { isComposing: true }, { keyCode: 229 }, { which: 229 },
    { nativeEvent: { isComposing: true } }, { nativeEvent: { keyCode: 229 } }, { nativeEvent: { which: 229 } }
  ];
  for (const state of composing) assert.equal(shouldSendOnEnter({ ...enter, ...state }), false, JSON.stringify(state));
  assert.equal(shouldSendOnEnter({ key: 'a' }), false);
});
