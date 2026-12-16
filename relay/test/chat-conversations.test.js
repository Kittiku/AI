import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { conversationTitle, openStore } from '../server/store.js';

const indexUrl = new URL('../server/index.js', import.meta.url).href;
const runtimeUrl = new URL('./runtime.js', indexUrl).href;
const providersUrl = new URL('../server/providers.js', import.meta.url).href;
const storeUrl = new URL('../server/store.js?chat-conversations-fixture', import.meta.url).href;
const inline = source => 'data:text/javascript,' + encodeURIComponent(source);
const fsUrl = inline("export * from 'node:fs'; export const mkdirSync = () => {}, existsSync = () => false;");
const sqliteUrl = inline(`
  import { DatabaseSync as SQLite } from 'node:sqlite';
  export class DatabaseSync extends SQLite { constructor() { super(':memory:'); } }
`);
const expressUrl = inline(`
  const noop = () => {};
  export const routes = new Map();
  const register = method => (path, handler) => routes.set(method + ' ' + path, handler);
  export default Object.assign(() => ({
    disable: noop, use: noop, get: register('GET'), post: register('POST'), put: register('PUT'),
    patch: register('PATCH'), delete: noop, listen: (port, _host, callback) => {
      queueMicrotask(callback);
      return { address: () => ({ port }) };
    }
  }), { json: noop, static: noop });
`);
// Every spawned CLI fails, so only the API providers (Gemini and ChatGPT) are ready.
const spawnUrl = inline(`
  import { EventEmitter } from 'node:events';
  import { PassThrough } from 'node:stream';
  export default function spawn() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => child.emit('close', 1));
    return child;
  }
`);

let server, routes;
const calls = [];
const originalFetch = globalThis.fetch;

function respond(context) {
  if (context.critiques) return { agreed: 'ตรงกัน', differing: 'ต่างกัน', recommendation: 'แนะนำ' };
  if (context.otherAnswers) return { agreements: ['เห็นด้วย'], objections: ['โต้แย้ง'] };
  if (context.question !== undefined) return { text: 'คำตอบ ' + context.question };
  return { reply: 'ตอบ: ' + context.message, cardJson: '', tool: '', jobId: '' };
}

before(async () => {
  const env = { RELAY_GEMINI_MODE: 'api', RELAY_GEMINI_DAILY_LIMIT: '1500', GEMINI_API_KEY: 'test-gemini', OPENAI_API_KEY: 'test-openai', RELAY_OPENAI_CHAT_MODE: 'api' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if ([indexUrl, providersUrl].includes(context.parentURL)) {
        if (specifier === 'express') return nextResolve(expressUrl, context);
        if (specifier === 'cross-spawn') return nextResolve(spawnUrl, context);
      }
      if (context.parentURL === runtimeUrl && specifier === './store.js') return nextResolve(storeUrl, context);
      if ([indexUrl, runtimeUrl, storeUrl].includes(context.parentURL) && specifier === 'node:fs') return nextResolve(fsUrl, context);
      if (context.parentURL === storeUrl && specifier === 'node:sqlite') return nextResolve(sqliteUrl, context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== indexUrl) return loaded;
      return { ...loaded, source: loaded.source.toString() + '\nexport { state, store, serverReady };' };
    }
  });
  try {
    server = await import(indexUrl);
    await server.serverReady;
    ({ routes } = await import(expressUrl));
  } finally {
    hooks.deregister();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  const settings = server.state.settings;
  settings.routing.mode = 'fixed';
  settings.routes.plan = ['gemini', ''];
  settings.auto.allProviders = false;
  settings.models.gemini = { plan: 'chat-plan-model' };
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.contents?.[0]?.parts?.[0]?.text ?? body.input;
    const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\nCONTEXT\n') + '\nCONTEXT\n'.length));
    calls.push({ url, body, context, provider: body.contents ? 'gemini' : 'codex' });
    const reply = JSON.stringify(respond(context));
    return new Response(JSON.stringify(body.contents
      ? { candidates: [{ content: { parts: [{ text: reply }] } }] }
      : { output: [{ type: 'message', content: [{ type: 'output_text', text: reply }] }] }));
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  server?.store?.close();
});

async function request(route, body, params) {
  let status = 200;
  let payload;
  const res = {
    set() { return this; },
    status(code) { status = code; return this; },
    json(value) { payload = value; return this; }
  };
  await routes.get(route)({ body, params }, res);
  return { status, payload };
}
const chat = body => request('POST /api/chat', body);
const detail = id => request('GET /api/chat/conversations/:id', undefined, { id });

test('titles come from the first message, collapsed and capped, with a fallback', () => {
  assert.equal(conversationTitle('  สวัสดี\n  ครับ  '), 'สวัสดี ครับ');
  assert.equal(conversationTitle('   '), 'แชตใหม่');
  const long = conversationTitle('ก'.repeat(200));
  assert.equal(long.length, 60);
  assert.ok(long.endsWith('…'));
});

test('a message without conversationId creates a conversation titled from it, and it can be read back', async () => {
  const { status, payload } = await chat({ message: 'ช่วยวางแผนหน้าแรก' });
  assert.equal(status, 200);
  assert.equal(payload.reply, 'ตอบ: ช่วยวางแผนหน้าแรก');
  assert.equal(typeof payload.conversationId, 'string');
  assert.equal(payload.conversation.id, payload.conversationId);
  assert.equal(payload.conversation.title, 'ช่วยวางแผนหน้าแรก');
  assert.equal(payload.conversation.messageCount, 2);

  const list = await request('GET /api/chat/conversations');
  assert.equal(list.status, 200);
  const summary = list.payload.conversations.find(item => item.id === payload.conversationId);
  assert.deepEqual(Object.keys(summary).sort(), ['id', 'messageCount', 'projectId', 'title', 'updatedAt']);
  assert.equal(summary.projectId, null);
  assert.equal(summary.messageCount, 2);

  const read = await detail(payload.conversationId);
  assert.equal(read.status, 200);
  assert.deepEqual(read.payload.conversation.messages.map(item => [item.role, item.content]),
    [['user', 'ช่วยวางแผนหน้าแรก'], ['assistant', 'ตอบ: ช่วยวางแผนหน้าแรก']]);
});

test('continuing a conversation sends only that conversation as history, never other rooms or client history', async () => {
  const first = (await chat({ message: 'ห้อง A ข้อความ 1' })).payload;
  const other = (await chat({ message: 'ห้อง B ข้อความ 1' })).payload;
  assert.notEqual(first.conversationId, other.conversationId);

  const next = await chat({ message: 'ห้อง A ข้อความ 2', conversationId: first.conversationId,
    history: [{ role: 'user', content: 'ข้อความปลอมจากไคลเอนต์' }] });
  assert.equal(next.status, 200);
  assert.equal(next.payload.conversationId, first.conversationId);
  assert.equal(next.payload.conversation.messageCount, 4);
  assert.deepEqual(calls.at(-1).context.history, [
    { role: 'user', content: 'ห้อง A ข้อความ 1' }, { role: 'assistant', content: 'ตอบ: ห้อง A ข้อความ 1' }
  ]);
  assert.equal((await detail(other.conversationId)).payload.conversation.messages.length, 2);
});

test('panel mode continues a conversation with its history and returns conversationId', async () => {
  const room = (await chat({ message: 'ห้องพาเนล' })).payload;
  const at = Date.now();
  server.store.appendConversation({ id: room.conversationId, at, messages: [
    { id: 'panel-draft', role: 'assistant', content: 'ร่างการ์ดแล้ว', at, mode: 'chat',
      card: { title: 'ร่างก่อนเข้าโหมดถามหลาย AI', project: 'Relay', goal: 'ทดสอบประวัติ' } }
  ] });
  const { status, payload } = await chat({ message: 'ควรทำไหม', mode: 'panel', conversationId: room.conversationId });
  assert.equal(status, 200);
  assert.equal(payload.mode, 'panel');
  assert.equal(payload.conversationId, room.conversationId);
  const answers = calls.filter(call => call.context.question === 'ควรทำไหม');
  assert.ok(answers.length >= 2);
  for (const call of answers) {
    assert.deepEqual(call.context.history, [
      { role: 'user', content: 'ห้องพาเนล' },
      { role: 'assistant', content: 'ตอบ: ห้องพาเนล' },
      { role: 'assistant', content: 'ร่างการ์ดแล้ว' }
    ]);
  }
  const messages = (await detail(room.conversationId)).payload.conversation.messages;
  assert.equal(messages.length, 5);
  const assistant = messages.at(-1);
  assert.equal(assistant.mode, 'panel');
  assert.equal(assistant.content, payload.reply);
  assert.ok(assistant.panel.summary);

  const fresh = await chat({ message: 'พาเนลห้องใหม่', mode: 'panel' });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.payload.conversationId, room.conversationId);
  assert.equal(fresh.payload.conversation.title, 'พาเนลห้องใหม่');
});

test('unknown conversations return 404 before any model call or quota use', async () => {
  const before = calls.length;
  const used = server.store.chatUsage(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(Date.now()), 50).used;
  for (const mode of [undefined, 'panel']) {
    const { status, payload } = await chat({ message: 'สวัสดี', conversationId: 'missing', mode });
    assert.equal(status, 404);
    assert.match(payload.error, /ไม่พบบทสนทนา/);
  }
  assert.equal(calls.length, before);
  assert.equal(server.store.chatUsage(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(Date.now()), 50).used, used);
  assert.equal((await detail('missing')).status, 404);
  assert.equal((await chat({ message: 'x', conversationId: 5 })).status, 400);
});

test('conversations without projectId (older rows) open and continue, and projectId is saved, kept and changed', async () => {
  const at = Date.now();
  // appendConversation without projectId writes no field, like a row saved before this feature.
  server.store.appendConversation({ id: 'old-room', title: 'ห้องเก่า', at, messages: [
    { id: 'o1', role: 'user', content: 'คำถามเก่า', at }, { id: 'o2', role: 'assistant', content: 'คำตอบเก่า', at }] });
  const stored = server.store.getConversation('old-room');
  assert.equal('projectId' in stored, false);
  assert.equal((await detail('old-room')).payload.conversation.projectId, null);
  assert.equal((await request('GET /api/chat/conversations')).payload.conversations.find(item => item.id === 'old-room').projectId, null);

  const resumed = await chat({ message: 'คุยต่อ', conversationId: 'old-room' });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.payload.projectId, null);
  assert.equal(resumed.payload.conversation.messageCount, 4);
  assert.equal(server.store.getConversation('old-room').projectId, undefined);

  server.state.projects.push({ id: 'p1', name: 'P1', path: 'p1-path', checks: [] });
  const bound = await chat({ message: 'ผูกโปรเจกต์', conversationId: 'old-room', projectId: 'p1' });
  assert.equal(bound.payload.projectId, 'p1');
  assert.equal(server.store.getConversation('old-room').projectId, 'p1');
  const kept = await chat({ message: 'ไม่ส่ง projectId', conversationId: 'old-room' });
  assert.equal(kept.payload.projectId, 'p1');
  const unbound = await chat({ message: 'ปลด', conversationId: 'old-room', projectId: null });
  assert.equal(unbound.payload.projectId, null);
  assert.equal((await detail('old-room')).payload.conversation.projectId, null);
});

test('PATCH /api/chat/conversations/:id validates projectId and the conversation', async () => {
  const patch = (id, body) => request('PATCH /api/chat/conversations/:id', body, { id });
  const room = (await chat({ message: 'ห้องสำหรับ patch' })).payload.conversationId;
  const ok = await patch(room, { projectId: 'p1' });
  assert.equal(ok.status, 200);
  assert.equal(ok.payload.conversation.projectId, 'p1');
  assert.equal((await detail(room)).payload.conversation.projectId, 'p1');
  assert.equal((await patch(room, { projectId: 'nope' })).status, 400);
  assert.equal((await patch(room, { projectId: 7 })).status, 400);
  assert.equal((await patch('missing', { projectId: 'p1' })).status, 404);
  assert.equal((await patch(room, { projectId: '' })).payload.conversation.projectId, null);
});

test('panel mode ignores project reading: same response shape and no code-reading context', async () => {
  const before = calls.length;
  const { status, payload } = await chat({ message: 'ถามหลาย AI', mode: 'panel', projectId: 'p1' });
  assert.equal(status, 200);
  assert.equal(payload.mode, 'panel');
  assert.equal('codeReading' in payload, false);
  assert.ok(calls.length > before);
  assert.ok(calls.slice(before).every(call => !JSON.stringify(call.body).includes('PROJECT CONTEXT')));
});

test('the list returns the 20 most recently updated conversations without messages', async () => {
  const base = Date.now() + 1_000_000;
  for (let i = 0; i < 25; i++) {
    server.store.appendConversation({ id: 'limit-' + i, title: 'ห้อง ' + i, at: base + i,
      messages: [{ id: 'm' + i, role: 'user', content: 'x', at: base + i }] });
  }
  const { conversations } = (await request('GET /api/chat/conversations')).payload;
  assert.equal(conversations.length, 20);
  assert.deepEqual(conversations.map(item => item.id), Array.from({ length: 20 }, (_, i) => 'limit-' + (24 - i)));
  assert.ok(conversations.every(item => !('messages' in item) && item.messageCount === 1));
});

test('legacy chat.history becomes one "แชตเดิม" conversation exactly once, without losing the history', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-conversations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const legacy = [
    { id: 'a', at: 10, message: 'คำถามเก่า', reply: 'คำตอบเก่า', card: { title: 't' } },
    { id: 'b', at: 20, message: 'ยังไม่ได้ตอบ' }
  ];
  const raw = new DatabaseSync(path.join(directory, 'relay.db'));
  raw.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  raw.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('chat.history', JSON.stringify(legacy));
  raw.close();

  let store = openStore(directory);
  try {
    const list = store.listConversations();
    assert.equal(list.length, 1);
    assert.equal(list[0].title, 'แชตเดิม');
    assert.equal(list[0].messageCount, 3);
    const conversation = store.getConversation(list[0].id);
    assert.deepEqual(conversation.messages.map(item => [item.role, item.content]),
      [['user', 'คำถามเก่า'], ['assistant', 'คำตอบเก่า'], ['user', 'ยังไม่ได้ตอบ']]);
    assert.deepEqual(conversation.messages[1].card, { title: 't' });
    assert.equal(store.chatHistory().length, 2);
    assert.equal(store.beginChat({ id: 'c', at: 30, message: 'ใหม่', day: '2026-12-04', limit: 5 }), true);
  } finally { store.close(); }

  store = openStore(directory);
  try {
    assert.equal(store.listConversations().length, 1);
    assert.equal(store.chatHistory().length, 3);
  } finally { store.close(); }
});

test('an empty legacy history creates no placeholder conversation', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'relay-conversations-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = openStore(directory);
  try { assert.deepEqual(store.listConversations(), []); } finally { store.close(); }
});
