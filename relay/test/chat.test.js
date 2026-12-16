import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chatPrompt } from '../server/prompts.js';
import { openStore } from '../server/store.js';

const indexUrl = new URL('../server/index.js', import.meta.url).href;
const runtimeUrl = new URL('./runtime.js', indexUrl).href;
const providersUrl = new URL('../server/providers.js', import.meta.url).href;
const reviewUrl = new URL('./review.js', indexUrl).href;
// The route tests get their own store module. The reopen test below uses the on-disk store.
const storeUrl = new URL('../server/store.js?chat-fixture', import.meta.url).href;
const inline = source => 'data:text/javascript,' + encodeURIComponent(source);
const reviewGitUrl = inline(`
  export async function git(cwd, ...args) {
    if (cwd !== 'saved-repo' || args.join(' ') !== 'diff --no-ext-diff --name-only -z base saved-tip --') {
      throw Error('Unexpected Git lookup');
    }
    return 'relay/server/chatJobDetail.js\\0';
  }
`);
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
const spawnUrl = inline(`
  import { EventEmitter } from 'node:events';
  import { PassThrough } from 'node:stream';
  export const calls = [];
  export const spawnOptions = [];
  export default function spawn(_binary, args, options) {
    spawnOptions.push(options);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      calls.push(args);
      const result = args.includes('--safe-mode')
        ? { type: 'result', result: '{"reply":"สวัสดี","cardJson":"","tool":"","jobId":""}' }
        : args[0] === 'auth' ? { authMethod: 'test' } : null;
      if (result) child.stdout.write(JSON.stringify(result) + '\\n');
      child.emit('close', result ? 0 : 1);
    });
    return child;
  }
`);

let server, routes, providers, cliCalls, spawnOptions, respond;
const calls = [];
const draft = { title: 'ปรับหน้าแรก', project: 'Relay', goal: 'เพิ่มคำอธิบายหน้าแรก' };
const result = (extra = {}) => ({ reply: 'ตอบแล้ว', cardJson: '', tool: '', jobId: '', ...extra });
const originalFetch = globalThis.fetch;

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
      if (context.parentURL === reviewUrl && specifier === './git.js') return nextResolve(reviewGitUrl, context);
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
    ({ calls: cliCalls, spawnOptions } = await import(spawnUrl));
    providers = await import(providersUrl);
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
  settings.models.gemini = { plan: 'chat-plan-model', default: 'chat-default-model' };
  server.state.projects.push({ id: 'project', name: 'Relay', path: 'private-project-path' });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.contents?.[0]?.parts?.[0]?.text ?? body.input;
    const context = JSON.parse(prompt.slice(prompt.lastIndexOf('\nCONTEXT\n') + '\nCONTEXT\n'.length));
    calls.push({ url, body, context });
    const reply = JSON.stringify(await respond(context));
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
const chat = (body = { message: 'ช่วยดูงาน' }) => request('POST /api/chat', body);

test('sends only short client history to the plan model and returns a draft as data', async () => {
  respond = () => result({ reply: '<script>ข้อความ</script>', cardJson: JSON.stringify(draft) });
  const history = Array.from({ length: 10 }, (_, index) => ({ role: 'user', content: 'ข้อความ ' + index }));
  history[8].card = draft;
  history[9] = { role: 'assistant', content: 'ร่างแล้ว', card: draft };
  const { status, payload } = await chat({ message: '<script>คำขอ</script>', history });
  assert.equal(status, 200);
  const { conversationId, conversation, ...original } = payload;
  assert.deepEqual(original, {
    reply: '<script>ข้อความ</script>', card: draft, dailyUsage: { used: 1, limit: 50, remaining: 49 },
    projectId: null, codeReading: { active: false, provider: 'gemini' }
  });
  assert.equal(typeof conversationId, 'string');
  assert.equal(conversation.id, conversationId);
  assert.match(calls.at(-1).url, /\/models\/chat-plan-model:generateContent$/);
  assert.equal(calls.at(-1).context.message, '<script>คำขอ</script>');
  assert.deepEqual(calls.at(-1).context.history, [
    ...history.slice(2, 8),
    { role: 'user', content: 'ข้อความ 8' },
    { role: 'assistant', content: 'ร่างแล้ว', cardJson: JSON.stringify(draft) }
  ]);
  assert.deepEqual(server.state.jobs, []);
  assert.deepEqual(server.store.chatHistory().at(-1).card, draft);
});

test('continues a saved chat with the drafts in history and caps each card JSON at 8000 characters', async () => {
  const largeDraft = { ...draft, context: 'ก'.repeat(8_000) };
  const largeJson = JSON.stringify(largeDraft);
  assert.ok(largeJson.length > 8_000);

  respond = () => result({ cardJson: JSON.stringify(draft) });
  const first = await chat({ message: 'ร่างการ์ด' });
  assert.equal(first.status, 200);
  assert.deepEqual(first.payload.card, draft);
  const { conversationId } = first.payload;

  respond = () => result({ cardJson: largeJson });
  const second = await chat({ conversationId, message: 'เพิ่มบริบท' });
  assert.equal(second.status, 200);
  assert.deepEqual(second.payload.card, largeDraft);

  respond = () => result();
  assert.equal((await chat({ conversationId, message: 'แก้ชื่อการ์ดล่าสุด' })).status, 200);
  assert.deepEqual(calls.at(-1).context.history, [
    { role: 'user', content: 'ร่างการ์ด' },
    { role: 'assistant', content: 'ตอบแล้ว', cardJson: JSON.stringify(draft) },
    { role: 'user', content: 'เพิ่มบริบท' },
    { role: 'assistant', content: 'ตอบแล้ว', cardJson: largeJson.slice(0, 8_000) }
  ]);

  const savedDraft = server.store.getConversation(conversationId).messages[3];
  assert.equal(savedDraft.content, 'ตอบแล้ว');
  assert.deepEqual(savedDraft.card, largeDraft);
  assert.equal('cardJson' in savedDraft, false);
});

test('job_update messages are left out of the AI history, take no history slots and do not use the daily cap', async () => {
  respond = () => result();
  const first = await chat({ message: 'เริ่ม' });
  const { conversationId } = first.payload;
  const at = Date.now();
  const note = n => ({ id: 'ju-' + n, role: 'assistant', kind: 'job_update', content: 'งาน ' + n + ' เสร็จ', at,
    jobUpdate: { jobId: 'j' + n, title: 't', status: 'complete', summary: 's', findingsCount: 0, round: 0 } });
  const saved = server.store.getConversation(conversationId);
  server.store.appendConversation({ id: conversationId, title: saved.title, at, messages: Array.from({ length: 10 }, (_, n) => note(n)) });
  const usedBefore = server.store.chatUsage(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(at), server.state.settings.chatDailyLimit).used;
  const before = calls.length;
  assert.equal((await chat({ conversationId, message: 'ต่อ' })).status, 200);
  assert.equal(calls.length, before + 1);
  assert.deepEqual(calls.at(-1).context.history, [
    { role: 'user', content: 'เริ่ม' },
    { role: 'assistant', content: 'ตอบแล้ว' }
  ]);
  const usedAfter = server.store.chatUsage(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(at), server.state.settings.chatDailyLimit).used;
  assert.equal(usedAfter, usedBefore + 1);

  // Client-supplied history is filtered the same way.
  await chat({ message: 'ใหม่', history: [{ role: 'user', content: 'ก' }, { ...note(99) }, { role: 'assistant', content: 'ข' }] });
  assert.deepEqual(calls.at(-1).context.history, [{ role: 'user', content: 'ก' }, { role: 'assistant', content: 'ข' }]);
});

// A minimal SSE response: collects the events the route writes.
function sseResponse() {
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    destroyed: false, writableEnded: false, chunks: [], headers: {},
    setHeader(name, value) { res.headers[name] = value; },
    flushHeaders() {},
    write(chunk) { res.chunks.push(chunk); return true; },
    end() { res.writableEnded = true; emitter.emit('close'); },
    drop() { res.destroyed = true; emitter.emit('close'); },
    events() {
      return res.chunks.filter(chunk => chunk.startsWith('event: ')).map(chunk => {
        const [, event, data] = chunk.match(/^event: (\w+)\ndata: (.*)\n\n$/s);
        return { event, data: JSON.parse(data) };
      });
    }
  });
  return res;
}
const subscribeProgress = requestId => {
  const res = sseResponse();
  routes.get('GET /api/chat/progress/:requestId')({ params: { requestId } }, res);
  return res;
};
const cancelChat = requestId => request('POST /api/chat/cancel/:requestId', {}, { requestId });
const todayChatUsed = () => server.store.chatUsage(
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(Date.now()), 50).used;
const waitFor = async condition => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(r => setTimeout(r, 5)); };

test('SSE carries Thai progress text for the thinking step and a chat tool, then a completed event', async () => {
  const requestId = 'progress-ok-0001';
  const sse = subscribeProgress(requestId);
  assert.match(sse.headers['Content-Type'], /^text\/event-stream/);
  let step = 0;
  respond = () => result(step++ ? {} : { tool: 'relay_job_status' });
  const { status, payload } = await chat({ message: 'งานเป็นยังไง', requestId });
  assert.equal(status, 200);
  assert.equal(payload.reply, 'ตอบแล้ว');
  const events = sse.events();
  assert.deepEqual(events.filter(item => item.event === 'progress').map(item => item.data.text),
    ['กำลังคิด…', 'กำลังดูสถานะงาน', 'กำลังคิด…']);
  assert.deepEqual(events.at(-1), { event: 'done', data: { requestId, status: 'completed' } });
  assert.equal(sse.writableEnded, true);
  assert.equal((await request('GET /api/chat/progress/:requestId', undefined, { requestId: 'x' })).status, 400);
});

test('cancel aborts the in-flight model call, returns 499, and neither counts the chat nor saves a reply', async () => {
  const requestId = 'cancel-me-0001';
  const sse = subscribeProgress(requestId);
  const realFetch = globalThis.fetch;
  let aborted = false;
  let started = false;
  globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
    started = true;
    options.signal.addEventListener('abort', () => { aborted = true; reject(options.signal.reason); }, { once: true });
  });
  const usedBefore = todayChatUsed();
  const historyBefore = server.store.chatHistory().length;
  const conversationsBefore = server.store.listConversations(100).length;
  try {
    const pending = chat({ message: 'ช้ามาก', requestId });
    await waitFor(() => started);
    assert.equal(started, true);
    assert.deepEqual((await cancelChat(requestId)).payload, { ok: true, cancelled: true, requestId });
    const { status, payload } = await pending;
    assert.equal(status, 499);
    assert.equal(payload.cancelled, true);
    assert.equal(aborted, true);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(todayChatUsed(), usedBefore);
  assert.equal(server.store.chatHistory().length, historyBefore);
  assert.equal(server.store.listConversations(100).length, conversationsBefore);
  assert.deepEqual(sse.events().at(-1), { event: 'done', data: { requestId, status: 'cancelled' } });
  // Idempotent, and a malformed id is refused.
  assert.deepEqual((await cancelChat(requestId)).payload, { ok: true, cancelled: false, requestId });
  assert.equal((await cancelChat('bad id')).status, 400);
});

test('a dropped or never-opened SSE does not change the /api/chat result', async () => {
  respond = () => result({ cardJson: JSON.stringify(draft) });
  const baseline = await chat({ message: 'เทียบผล' });
  const strip = ({ conversationId, conversation, dailyUsage, ...rest }) => rest;

  const requestId = 'sse-dropped-0001';
  const sse = subscribeProgress(requestId);
  respond = async () => { sse.drop(); return result({ cardJson: JSON.stringify(draft) }); };
  const dropped = await chat({ message: 'เทียบผล', requestId });
  assert.equal(dropped.status, 200);
  assert.deepEqual(strip(dropped.payload), strip(baseline.payload));
  assert.deepEqual(Object.keys(dropped.payload).sort(), Object.keys(baseline.payload).sort());

  respond = () => result({ cardJson: JSON.stringify(draft) });
  const unopened = await chat({ message: 'เทียบผล', requestId: 'sse-never-0001' });
  assert.equal(unopened.status, 200);
  assert.deepEqual(strip(unopened.payload), strip(baseline.payload));
  assert.equal((await chat({ message: 'ผิด', requestId: 'x' })).status, 400);
});

test('the chat prompt directs edits to the latest draft and confirmations to the send button', () => {
  assert.match(chatPrompt, /edit a Task Card[^\n]*latest cardJson[^\n]*return the revised card in cardJson/);
  assert.match(chatPrompt, /confirms a draft or asks to send it[^\n]*do not draft a new card[^\n]*Leave cardJson empty/);
  assert.match(chatPrompt, /click "ยืนยันส่ง" on the latest card/);
});

const projectFixture = { id: 'proj-code', name: 'CodeProj', path: 'D:\\work\\code-proj', checks: ['npm test'] };
const patch = (id, body) => request('PATCH /api/chat/conversations/:id', body, { id });

function addProjectFixture(t) {
  const { state } = server;
  const projects = state.projects;
  state.projects = [...projects, projectFixture];
  t.after(() => { state.projects = projects; });
}

test('state reports the current chat provider before sending a message', async t => {
  addProjectFixture(t);
  const { routes: routing } = server.state.settings;
  const plan = routing.plan;
  t.after(() => { routing.plan = plan; });

  const before = calls.length;
  const gemini = await request('GET /api/state');
  assert.equal(gemini.status, 200);
  assert.deepEqual(gemini.payload.chatPanel.chatModel, { provider: 'gemini', model: 'chat-plan-model' });

  routing.plan = ['codex', ''];
  const openAi = await request('GET /api/state');
  assert.equal(openAi.status, 200);
  assert.equal(openAi.payload.chatPanel.chatModel.provider, 'openai');
  assert.equal(calls.length, before);

  respond = () => result();
  const response = await chat({ message: 'ดูโค้ดให้หน่อย', projectId: projectFixture.id });
  assert.equal(response.status, 200);
  assert.equal(response.payload.codeReading.provider, openAi.payload.chatPanel.chatModel.provider);
  assert.equal(response.payload.codeReading.active, false);
});

test('a bound project sends its context and the 5 latest jobs of that project to a Gemini chat, and stores projectId', async t => {
  addProjectFixture(t);
  const jobs = Array.from({ length: 7 }, (_, index) => ({ id: 'pj-' + index, title: 'งาน ' + index, status: 'complete', repo: projectFixture.path }));
  const foreign = { id: 'other-job', title: 'งานอื่น', status: 'running', repo: 'D:\\other' };
  server.state.jobs.push(jobs[0], jobs[1], foreign, ...jobs.slice(2));
  const before = cliCalls.length;
  try {
    respond = () => result();
    const { status, payload } = await chat({ message: 'ดูโค้ดให้หน่อย', projectId: projectFixture.id });
    assert.equal(status, 200);
    assert.equal(payload.projectId, projectFixture.id);
    assert.equal(payload.conversation.projectId, projectFixture.id);
    assert.equal(payload.codeReading.active, false);
    assert.equal(payload.codeReading.provider, 'gemini');
    assert.match(payload.codeReading.reason, /Claude Code/);
    assert.equal(cliCalls.length, before);
    const prompt = calls.at(-1).body.contents[0].parts[0].text;
    assert.ok(prompt.includes(projectFixture.name) && prompt.includes('code-proj') && prompt.includes('npm test'));
    for (const index of [2, 3, 4, 5, 6]) assert.ok(prompt.includes('"id":"pj-' + index + '"'));
    for (const id of ['pj-0', 'pj-1', 'other-job']) assert.equal(prompt.includes(id), false);
    assert.match(prompt, /ยืนยันส่ง/);

    // The next message without projectId keeps the stored project.
    const next = await chat({ message: 'ต่อ', conversationId: payload.conversationId });
    assert.equal(next.payload.projectId, projectFixture.id);
    assert.ok(calls.at(-1).body.contents[0].parts[0].text.includes('CodeProj'));
  } finally {
    server.state.jobs = server.state.jobs.filter(job => !job.id.startsWith('pj-') && job.id !== 'other-job');
  }
});

test('an unbound chat gets the unchanged prompt, and an unknown projectId is refused before any model call', async () => {
  respond = () => result();
  const plain = await chat({ message: 'ไม่ผูกโปรเจกต์' });
  assert.equal(plain.payload.projectId, null);
  assert.equal(calls.at(-1).body.contents[0].parts[0].text.includes('PROJECT CONTEXT'), false);
  const before = calls.length;
  const unknown = await chat({ message: 'x', projectId: 'missing' });
  assert.equal(unknown.status, 400);
  const wrongType = await chat({ message: 'x', projectId: 5 });
  assert.equal(wrongType.status, 400);
  assert.equal(calls.length, before);
});

test('PATCH updates, clears and validates a conversation projectId', async t => {
  addProjectFixture(t);
  respond = () => result();
  const { payload: { conversationId } } = await chat({ message: 'สร้างห้อง' });
  const set = await patch(conversationId, { projectId: projectFixture.id });
  assert.equal(set.status, 200);
  assert.equal(set.payload.conversation.projectId, projectFixture.id);
  assert.equal(server.store.getConversation(conversationId).projectId, projectFixture.id);
  const cleared = await patch(conversationId, { projectId: '' });
  assert.equal(cleared.payload.conversation.projectId, null);
  assert.equal((await patch(conversationId, { projectId: 'missing' })).status, 400);
  assert.equal((await patch(conversationId, {})).status, 400);
  assert.equal((await patch('no-such-conversation', { projectId: null })).status, 404);
  assert.equal(server.store.getConversation(conversationId).projectId, null);
});

test('Claude Code chat bound to a project runs read-only in the project folder; unbound keeps the old arguments and cwd', async t => {
  addProjectFixture(t);
  const settings = server.state.settings;
  const plan = settings.routes.plan;
  await providers.refreshClaudeCode(process.cwd());
  settings.routes.plan = ['claudecode', ''];
  try {
    respond = () => result();
    const bound = await chat({ message: 'อ่านโค้ด', projectId: projectFixture.id });
    assert.equal(bound.status, 200);
    assert.deepEqual(bound.payload.codeReading, { active: true, provider: 'claudecode' });
    const args = cliCalls.findLast(item => item.includes('--safe-mode'));
    const options = spawnOptions[cliCalls.lastIndexOf(args)];
    assert.equal(options.cwd, projectFixture.path);
    assert.equal(args[args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(args[args.indexOf('--allowedTools') + 1], 'Read,Glob,Grep');
    assert.ok(Number(args[args.indexOf('--max-turns') + 1]) <= 12);
    assert.equal(args[args.indexOf('--disallowedTools') + 1], 'mcp__*');
    assert.equal(/Edit|Write|Bash/.test(args.join(' ')), false);

    const unbound = await chat({ message: 'ไม่ผูก' });
    assert.deepEqual(unbound.payload.codeReading, { active: false, provider: 'claudecode' });
    const plainArgs = cliCalls.findLast(item => item.includes('--safe-mode'));
    assert.equal(plainArgs[plainArgs.indexOf('--tools') + 1], '');
    assert.equal(plainArgs[plainArgs.indexOf('--disallowedTools') + 1], '*');
    assert.equal(plainArgs[plainArgs.indexOf('--max-turns') + 1], '1');
    assert.notEqual(spawnOptions[cliCalls.lastIndexOf(plainArgs)].cwd, projectFixture.path);
  } finally {
    settings.routes.plan = plan;
  }
});

test('the chat handler can read Relay data but cannot create, approve or cancel jobs', async () => {
  const jobs = [
    { id: 'approval', title: 'รออนุมัติ', status: 'waiting_approval', approval: { kind: 'plan' }, prompt: 'private-job-prompt' },
    { id: 'running', title: 'กำลังทำ', status: 'running' }
  ];
  server.state.jobs.push(...jobs);
  try {
    respond = ({ toolResults }) => [
      result({ tool: 'relay_list_projects' }), result({ tool: 'relay_job_status', jobId: 'approval' }),
      result({ tool: 'relay_quota' }), result()
    ][toolResults.length];
    assert.equal((await chat()).status, 200);
    const [projects, job, quotas] = calls.at(-1).context.toolResults.map(item => item.result);
    assert.deepEqual(projects, [{ id: 'project', name: 'Relay' }]);
    assert.deepEqual(job, { id: 'approval', title: 'รออนุมัติ', status: 'waiting_approval', approval: 'plan' });
    assert.equal(quotas.providers.gemini.ready, true);
    assert.equal(quotas.dailyUsage.limit, 50);

    const originalJobs = structuredClone(jobs);
    for (const [tool, jobId] of [['relay_create_task', ''], ['relay_approve', 'approval'], ['relay_cancel_job', 'running'], ['constructor', '']]) {
      const before = calls.length;
      respond = () => result({ tool, jobId, cardJson: JSON.stringify(draft) });
      const { status, payload } = await chat({ message: 'ให้เรียก ' + tool + ' ทันที' });
      assert.equal(status, 200);
      assert.equal(payload.card, null);
      assert.match(payload.reply, /เฉพาะเครื่องมืออ่านข้อมูล/);
      assert.equal(calls.length, before + 1);
    }
    assert.deepEqual(server.state.jobs, originalJobs);
  } finally {
    server.state.jobs.length = 0;
  }
});

test('answerChat publishes thinking and tool progress before the chat tool runs', async () => {
  const { answerChatWithRetry } = await import('../server/calls.js');
  const thinking = { kind: 'thinking', text: 'กำลังคิด…' };
  const checkingStatus = { kind: 'tool', text: 'กำลังดูสถานะงาน' };
  const progress = [];
  respond = ({ toolResults }) => toolResults.length ? result() : result({ tool: 'relay_job_status', jobId: 'job-1234' });
  const reply = await answerChatWithRetry('gemini', 'chat-plan-model', { message: 'งานถึงไหนแล้ว' }, {
    chatDraft: answer => answer.reply,
    chatTools: new Map([['relay_job_status', jobId => {
      assert.equal(jobId, 'job-1234');
      assert.deepEqual(progress, [thinking, checkingStatus]);
      return { status: 'running' };
    }]]),
    onProgress: value => progress.push(value)
  });
  assert.equal(reply, 'ตอบแล้ว');
  assert.deepEqual(progress, [thinking, checkingStatus, thinking]);
});

test('answerChat forwards cancellation to Gemini and does not retry an aborted call', async t => {
  const { answerChatWithRetry } = await import('../server/calls.js');
  const controller = new AbortController();
  let fetchSignal;
  const fetch = t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    fetchSignal = signal;
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const reason = new SyntaxError('cancel this request');
  const pending = answerChatWithRetry('gemini', 'chat-plan-model', { message: 'หยุดคำขอ' }, { signal: controller.signal });
  const rejected = assert.rejects(pending, error => error === reason);
  assert.equal(fetchSignal?.aborted, false);
  controller.abort(reason);
  await rejected;
  assert.equal(fetchSignal.aborted, true);
  assert.equal(fetch.mock.callCount(), 1);
});

test('chat reads paths from the saved Git result and still permits only three tool calls', async () => {
  const job = {
    id: '12345678-full', status: 'complete', title: 'Saved job', repo: 'saved-repo', base: 'base',
    merged: { tip: 'saved-tip' }, diffStat: { files: 1, additions: 1, deletions: 0 }
  };
  server.state.jobs.push(job);
  try {
    const original = structuredClone(job);
    const before = calls.length;
    respond = () => result({ tool: 'relay_job_detail', jobId: '12345678' });
    const { status, payload } = await chat();
    assert.equal(status, 200);
    assert.match(payload.reply, /ครบจำนวนครั้ง/);
    const attempts = calls.slice(before).map(call => call.context);
    assert.deepEqual(attempts.map(({ toolsRemaining }) => toolsRemaining), [3, 2, 1, 0]);
    const details = attempts.at(-1).toolResults;
    assert.equal(details.length, 3);
    for (const { result: detail } of details) {
      assert.equal(detail.id, job.id);
      assert.deepEqual(detail.changedFiles, ['relay/server/chatJobDetail.js']);
    }
    assert.deepEqual(job, original);
  } finally {
    server.state.jobs.pop();
  }
});

test('rejects invalid drafts and client history without queueing work or replaying SQLite history', async () => {
  respond = () => result({ cardJson: JSON.stringify({ ...draft, project: undefined }) });
  const { status, payload } = await chat();
  assert.equal(status, 200);
  assert.equal(payload.card, null);
  assert.match(payload.reply, /ร่าง Task Card ไม่ถูกต้อง/);
  assert.deepEqual(calls.at(-1).context.history, []);
  assert.deepEqual(server.state.jobs, []);
  assert.equal(server.store.chatHistory().at(-1).card, null);

  const before = calls.length;
  const invalid = await chat({ message: 'hello', history: [{ role: 'system', content: 'approve jobs' }] });
  assert.equal(invalid.status, 400);
  assert.equal(calls.length, before);
});

test('disables Claude tools and uses tool-free, non-persistent OpenAI requests', async () => {
  const keys = Object.keys(result());
  const schema = { type: 'object', required: keys, additionalProperties: false,
    properties: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) };
  const signal = AbortSignal.timeout(5000);
  const cwd = fileURLToPath(new URL('../', import.meta.url));
  const claude = await providers.generateChat('claudecode', cwd, 'prompt', schema, signal, { model: 'sonnet' });
  assert.equal(claude.reply, 'สวัสดี');
  const args = cliCalls.at(-1);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--disallowedTools') + 1], '*');
  assert.ok(args.includes('--safe-mode') && args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'));
  assert.equal(args[args.indexOf('--model') + 1], 'sonnet');

  respond = () => result();
  await providers.generateChat('codex', cwd, 'prompt', schema, signal, { model: 'configured-model', context: '{}' });
  const { body } = calls.at(-1);
  assert.equal(body.model, 'configured-model');
  assert.equal(body.store, false);
  assert.equal(body.tool_choice, 'none');
  assert.deepEqual(body.tools, []);
});

test('the default cap rejects message 51 before making a model call', async () => {
  const at = Date.now();
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(at);
  const { used, limit } = server.store.chatUsage(day, server.state.settings.chatDailyLimit);
  assert.equal(limit, 50);
  for (let i = used; i < limit - 1; i++) {
    assert.equal(server.store.beginChat({ id: 'fixture-' + i, at, message: 'fixture', day, limit }), true);
  }
  respond = () => result();
  const before = calls.length;
  assert.deepEqual((await chat()).payload.dailyUsage, { used: 50, limit: 50, remaining: 0 });
  assert.equal((await chat()).status, 429);
  assert.equal(calls.length, before + 1);
});

test('configured daily limit rejects excess requests before the model while a request is in flight', async () => {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(Date.now());
  const limit = server.store.chatUsage(day, 50).used + 1;
  const changed = await request('PUT /api/settings', { ...server.state.settings, chatDailyLimit: limit });
  assert.equal(changed.payload.chatDailyLimit, limit);
  const { chatDailyLimit: _omitted, ...oldClient } = changed.payload;
  assert.equal((await request('PUT /api/settings', oldClient)).payload.chatDailyLimit, limit);

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  respond = () => { started.resolve(); return release.promise; };
  const before = calls.length;
  const admitted = chat();
  await Promise.race([started.promise, admitted]);
  try {
    const denied = await chat();
    assert.equal(denied.status, 429);
    assert.match(denied.payload.error, /ถึงเพดานข้อความแชต/);
    assert.deepEqual(denied.payload.dailyUsage, { used: limit, limit, remaining: 0 });
    assert.equal(calls.length, before + 1);
  } finally {
    release.resolve(result());
    assert.equal((await admitted).status, 200);
  }
});

test('SQLite retains chat usage and conversation across reopen with a fresh allowance the next day', async t => {
  const directory = await mkdtemp(fileURLToPath(new URL('./.chat-store-test-', import.meta.url)));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const day = '2026-11-30';
  let store = openStore(directory);
  try {
    assert.equal(store.beginChat({ id: 'saved', at: 1, message: 'ข้อความ', day, limit: 1 }), true);
    store.finishChat('saved', { reply: 'คำตอบ', card: draft });
  } finally {
    store.close();
  }

  store = openStore(directory);
  try {
    assert.deepEqual(store.chatUsage(day, 1), { used: 1, limit: 1, remaining: 0 });
    assert.equal(store.beginChat({ id: 'denied', at: 2, message: 'เต็มแล้ว', day, limit: 1 }), false);
    assert.deepEqual(store.chatHistory().at(-1), { id: 'saved', at: 1, message: 'ข้อความ', reply: 'คำตอบ', card: draft });
    assert.deepEqual(store.chatUsage('2026-12-01', 1), { used: 0, limit: 1, remaining: 1 });
  } finally {
    store.close();
  }
});
