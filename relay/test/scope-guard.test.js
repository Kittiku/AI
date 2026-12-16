import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { outOfScope, validateScope } from '../server/cards.js';
import { checkpoint, git } from '../server/git.js';

const indexUrl = new URL('../server/index.js', import.meta.url).href;
const pipelineUrl = new URL('./pipeline.js', indexUrl).href;
const reviewUrl = new URL('./review.js', indexUrl).href;
const callsUrl = new URL('./calls.js', indexUrl).href;
const mergeUrl = new URL('./merge.js', indexUrl).href;
const gitUrl = new URL('../server/git.js', import.meta.url).href;
const providersUrl = 'data:text/javascript,' + encodeURIComponent(`
  export const names = { claudecode: 'Claude Code', codex: 'Codex', gemini: 'Gemini' };
  export const planSchema = 'plan', editSchema = 'edit', reviewSchema = 'review', subtaskCheckSchema = 'check';
  export const USAGE = Symbol('usage');
  export const pacificDay = () => 'test-day';
  export const refreshCodex = async () => {}, refreshClaudeCode = async () => {}, listModels = async () => [];
  export const quota = () => Object.fromEntries(Object.keys(names).map(id => [id, { ready: true, windows: [] }]));
  export const canGenerateChat = () => true;
  export const fake = {};
  export const generateChat = async () => fake.chat;
  export const generate = (provider, cwd, _prompt, kind, signal) => fake.generate({ provider, cwd, kind, signal });
`);
const { fake } = await import(providersUrl);
const gitFixtureUrl = 'data:text/javascript,' + encodeURIComponent(
  "export * from " + JSON.stringify(gitUrl) + ";\n" +
  "import { git as realGit } from " + JSON.stringify(gitUrl) + ";\n" +
  "import { fake } from " + JSON.stringify(providersUrl) + ";\n" +
  "export async function git(cwd, ...args) {\n" +
  "  if (fake.failLsFiles && args[0] === 'ls-files' && args[1] === '-z') throw Error('Git index unavailable');\n" +
  "  return realGit(cwd, ...args);\n" +
  "}"
);

const noWorkPlan = { backend: 'none', frontend: 'none', backendFiles: [], frontendFiles: [], complexity: 'simple' };
const buildPlan = { ...noWorkPlan, backend: 'Update source', backendFiles: ['relay/src/base.js'] };
const noWork = { status: 'no_work', summary: 'ไม่มีไฟล์ต้องแก้', files: [], edits: [] };
const review = { summary: 'ผ่าน', findings: [] };
const badScope = { include: ['src/**'] };
const goodScope = { include: ['relay/src/**'] };
let root, repo, base, server, url;

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-scope-')));
  repo = path.join(root, 'project');
  await mkdir(path.join(repo, 'relay', 'src'), { recursive: true });
  await mkdir(path.join(repo, 'relay', 'empty'));
  await writeFile(path.join(repo, 'relay', 'src', 'base.js'), 'export const base = true;\n');
  await writeFile(path.join(repo, 'README.md'), 'Project README\n');
  await git(repo, 'init', '--quiet', '--initial-branch=main');
  await git(repo, 'config', 'core.autocrlf', 'false');
  await git(repo, 'add', '--', 'relay/src/base.js', 'README.md');
  base = await checkpoint(repo, 'Initial project files');

  const env = { RELAY_DATA_DIR: path.join(root, 'data'), RELAY_PORT: '0', RELAY_RETRY_DELAY_MS: '60' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './providers.js') return nextResolve(providersUrl, context);
      if ([indexUrl, callsUrl, mergeUrl, pipelineUrl, reviewUrl].includes(context.parentURL) && specifier === './git.js') return nextResolve(gitFixtureUrl, context);
      return nextResolve(specifier, context);
    },
    load(moduleUrl, context, nextLoad) {
      const loaded = nextLoad(moduleUrl, context);
      if (moduleUrl !== indexUrl) return loaded;
      return { ...loaded, source: loaded.source.toString() + '\nexport { closeServer, createJob, port, serverReady, state, store };' };
    }
  });
  try {
    server = await import(indexUrl);
    await server.serverReady;
  } finally {
    hooks.deregister();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  url = 'http://127.0.0.1:' + server.port;
  server.state.projects.push({ id: 'fixture-project', name: 'Scope fixture', path: repo, checks: [] });
  const settings = server.state.settings;
  settings.routing.mode = 'fixed';
  Object.assign(settings.auto, { allProviders: false, retries: 1, waitMinutes: 0 });
  settings.routes.backend = ['claudecode', 'codex'];
  fake.generate = ({ kind }) => {
    assert.ok(['plan', 'review'].includes(kind));
    return kind === 'plan' ? noWorkPlan : review;
  };
});

after(async () => {
  await server?.closeServer();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const card = (fields = {}) => ({ title: 'Scope fixture', project: 'Scope fixture', goal: 'Update the project', type: 'bugfix', ...fields });

async function post(route, body) {
  const response = await fetch(url + '/api/' + route, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
  });
  return { status: response.status, body: await response.json() };
}

async function finish(id) {
  const signal = AbortSignal.timeout(15_000);
  const job = server.state.jobs.find(item => item.id === id);
  assert.ok(job);
  while (!job.finishedAt) await delay(15, undefined, { signal });
  return job;
}

async function createMcpTask(taskCard) {
  const filename = fileURLToPath(new URL('../mcp/server.js', import.meta.url));
  const child = spawn(process.execPath, [filename], { env: { ...process.env, RELAY_URL: url }, windowsHide: true, signal: AbortSignal.timeout(10_000) });
  let output = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'relay_create_task', arguments: { card: taskCard } } }) + '\n');
  const [code] = await closed;
  assert.equal(code, 0, stderr);
  return JSON.parse(output).result;
}

test('POST /api/cards saves a conversation id on the job separately from the card', async () => {
  const id = 'card-intake-conversation';
  server.store.appendConversation({ id, at: Date.now(), messages: [] });
  const source = { kind: 'chat' };
  const { status, body } = await post('cards', { card: card({ source }), chatConversationId: id });

  assert.equal(status, 201, body.error);
  assert.equal(body.chatConversationId, id);
  assert.deepEqual(body.card.source, source);
  assert.equal(Object.hasOwn(body.card, 'chatConversationId'), false);
  await finish(body.id);
  const saved = server.store.load().jobs.find(job => job.id === body.id);
  assert.equal(saved?.chatConversationId, id);
});

test('POST /api/cards rejects unknown and invalid conversation ids without creating a job', async () => {
  const count = server.state.jobs.length;
  for (const chatConversationId of ['missing-conversation', ' ', 0, false, [], {}]) {
    const { status, body } = await post('cards', { card: card(), chatConversationId });
    assert.equal(status, 400);
    assert.match(body.error, /chatConversationId/);
    assert.equal(server.state.jobs.length, count);
    assert.equal(server.store.load().jobs.length, count);
  }
});

test('POST /api/cards queues jobs without a conversation for omitted or empty ids', async () => {
  for (const chatConversationId of [undefined, null, '']) {
    const { status, body } = await post('cards', { card: card(), chatConversationId });
    assert.equal(status, 201, body.error);
    assert.equal(Object.hasOwn(body, 'chatConversationId'), false);
    const job = await finish(body.id);
    assert.equal(Object.hasOwn(job, 'chatConversationId'), false);
  }
});

test('scope validation uses the same glob and path normalization as edit checks', async () => {
  const files = ['relay/src/base.js', 'relay/src/sub/other.js'];
  for (const pattern of ['./RELAY\\src\\b?se.js', 'relay/src/**/*.js', 'relay/src/']) {
    const scope = { include: [pattern] };
    assert.equal(outOfScope(scope, [files[0]]).length, 0);
    assert.equal(await validateScope(scope, files, async () => false), '');
  }
  assert.match(await validateScope({ include: ['relay/src/**', 'relay/missing/**'] }, files, async () => false),
    /scope\.include "relay\/missing\/\*\*"/);
});

test('POST /api/cards rejects a root-relative scope typo with a path suggestion shared by chat and MCP', async () => {
  const taskCard = card({ scope: badScope });
  const jobsBefore = server.state.jobs.length;
  const response = await post('cards', { card: taskCard });
  assert.equal(response.status, 400);
  assert.match(response.body.error, /scope\.include "src\/\*\*" ไม่ตรงกับไฟล์/);
  assert.match(response.body.error, /ลองใช้ "relay\/src\/\*\*"/);

  fake.chat = { reply: 'ร่างเสร็จแล้ว', cardJson: JSON.stringify(taskCard), tool: '', jobId: '' };
  const chat = await post('chat', { message: 'ช่วยร่างการ์ด' });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.card, null);
  assert.equal(chat.body.reply, response.body.error);
  assert.deepEqual(await createMcpTask(taskCard), { isError: true, content: [{ type: 'text', text: response.body.error }] });
  assert.equal(server.state.jobs.length, jobsBefore);

  const nestedPath = await post('cards', card({ project: path.join(repo, 'relay'), scope: badScope }));
  assert.deepEqual(nestedPath, response);
});

test('existing parent directories, empty include and absent scope allow a card to run', async () => {
  const scopes = [
    { include: ['relay/src/new.js', 'relay/empty/*.test.js', 'relay/empt?/new.js', 'relay/empty/**'], exclude: ['absent/**'] },
    { include: [], exclude: ['absent/**'] },
    undefined
  ];
  for (const scope of scopes) {
    const result = await post('cards', card(scope ? { scope } : {}));
    assert.equal(result.status, 201, result.body.error);
    const job = await finish(result.body.id);
    assert.equal(job.status, 'complete', job.error);
    assert.deepEqual(job.scope, scope ?? null);
  }
});

test('an unavailable Git repository keeps the existing intake error and chat draft behavior', async () => {
  const project = path.join(root, 'outside-git');
  await mkdir(project);
  const original = await post('cards', card({ project }));
  assert.equal(original.status, 400);
  assert.ok(original.body.error);
  const taskCard = card({ project, scope: badScope });
  assert.deepEqual(await post('cards', taskCard), original);

  fake.chat = { reply: 'ร่างเสร็จแล้ว', cardJson: JSON.stringify(taskCard), tool: '', jobId: '' };
  const chat = await post('chat', { message: 'ช่วยร่างการ์ด' });
  assert.equal(chat.status, 200);
  assert.deepEqual(chat.body.card, taskCard);
});

test('failure to read tracked files does not add a scope rejection', async () => {
  fake.failLsFiles = true;
  try {
    const { status, body } = await post('cards', card({ scope: badScope }));
    assert.equal(status, 201, body.error);
    assert.equal((await finish(body.id)).status, 'complete');
  } finally {
    fake.failLsFiles = false;
  }
});

test('POST /api/cards and MCP return size warnings for large cross-side scopes without rejecting', async () => {
  const big = 'x'.repeat(101 * 1024);
  await mkdir(path.join(repo, 'big', 'server'), { recursive: true });
  await mkdir(path.join(repo, 'big', 'src'), { recursive: true });
  await writeFile(path.join(repo, 'big', 'server', 'huge.js'), big);
  await writeFile(path.join(repo, 'big', 'src', 'huge.jsx'), big);
  await git(repo, 'add', '--', 'big/server/huge.js', 'big/src/huge.jsx');
  try {
    const scope = { include: ['big/server/**', 'big/src/**'] };
    const large = await post('cards', card({ scope }));
    assert.equal(large.status, 201, large.body.error);
    assert.ok(large.body.warnings.length >= 2);
    assert.ok(large.body.warnings.some(text => text.includes('huge.js')));
    assert.deepEqual(server.state.jobs.find(item => item.id === large.body.id).warnings, large.body.warnings);
    await finish(large.body.id);

    const mcp = await createMcpTask(card({ scope }));
    assert.ok(!mcp.isError, JSON.stringify(mcp));
    const queued = JSON.parse(mcp.content[0].text);
    assert.equal(queued.queued, true);
    assert.ok(queued.warnings.length >= 2);
    assert.equal(Object.hasOwn(await finish(queued.job_id), 'chatConversationId'), false);

    const small = await post('cards', card({ scope: goodScope }));
    assert.equal(small.status, 201, small.body.error);
    assert.deepEqual(small.body.warnings, []);
    assert.equal(server.state.jobs.find(item => item.id === small.body.id).warnings, undefined);
    await finish(small.body.id);
    const smallMcp = JSON.parse((await createMcpTask(card({ scope: goodScope }))).content[0].text);
    assert.equal(Object.hasOwn(smallMcp, 'warnings'), false);
    await finish(smallMcp.job_id);

    const none = await post('cards', card());
    assert.equal(none.status, 201, none.body.error);
    assert.deepEqual(none.body.warnings, []);
    await finish(none.body.id);
  } finally {
    await git(repo, 'rm', '--cached', '--quiet', '--', 'big/server/huge.js', 'big/src/huge.jsx').catch(() => {});
  }
});

async function runEdit(scope, generate, plan = buildPlan) {
  fake.generate = generate;
  const type = plan.frontendFiles.length ? 'feature' : 'bugfix';
  const job = await server.createJob({ title: 'Scope guard', prompt: 'Update source', repo, type, scope });
  job.plan = structuredClone(plan);
  return finish(job.id);
}

test('a direct out-of-scope edit fails immediately, rolls back, and names the file and current scope', async () => {
  const calls = [];
  const scope = { ...goodScope, exclude: ['relay/src/private/**'] };
  const job = await runEdit(scope, async ({ provider, cwd, kind }) => {
    calls.push([provider, kind]);
    await writeFile(path.join(cwd, 'README.md'), 'Out-of-scope edit\n');
    return { ...noWork, status: 'done' };
  });
  assert.equal(job.status, 'failed');
  assert.deepEqual(calls, [['claudecode', 'edit']]);
  assert.match(job.error, /แก้ไฟล์นอก scope ที่กำหนด: README\.md/);
  assert.ok(job.error.includes(scope.include[0]));
  assert.ok(job.error.includes(scope.exclude[0]));
  assert.match(job.error, /กรุณาแก้ scope ใน Task Card.+ส่งการ์ดใหม่/);
  assert.deepEqual(server.store.steps(job.id).map(step => [step.provider, step.round, step.status]), [['claudecode', 0, 'rejected']]);
  assert.ok(job.events.every(event => !/ลองใหม่|ตัวก่อนหน้าทำไม่สำเร็จ|ลองใช้/.test(event.detail)));
  assert.ok(job.monitor.activities.every(activity => !['retry_scheduled', 'provider_fallback'].includes(activity.code)));
  assert.equal(await git(repo, 'rev-parse', 'refs/heads/' + job.branch + '-backend'), base);
  assert.equal(await git(job.worktree, 'status', '--porcelain'), '');
});

test('a proposed edit matching scope.exclude is also terminal', async () => {
  const calls = [];
  const job = await runEdit({ include: ['relay/src/**'], exclude: ['relay/src/base.js'] }, ({ provider, kind }) => {
    calls.push([provider, kind]);
    return { ...noWork, status: 'done', edits: [{ path: 'relay/src/base.js', find: 'true', replace: 'false' }] };
  });
  assert.equal(job.status, 'failed');
  assert.deepEqual(calls, [['claudecode', 'edit']]);
  assert.match(job.error, /แก้ไฟล์นอก scope ที่กำหนด: relay\/src\/base\.js/);
});

test('a parallel scope violation stops the sibling and skips integration', async () => {
  const plan = { ...buildPlan, frontend: 'Update the UI', frontendFiles: ['relay/src/ui.js'] };
  const frontendStarted = Promise.withResolvers();
  const calls = [];
  const job = await runEdit(goodScope, async ({ cwd, kind, signal }) => {
    assert.equal(kind, 'edit');
    const role = path.basename(cwd);
    calls.push(role);
    if (role === 'frontend') {
      frontendStarted.resolve();
      await delay(10_000, undefined, { signal });
      return noWork;
    }
    await Promise.race([
      frontendStarted.promise,
      delay(5000, undefined, { signal, ref: false }).then(() => { throw Error('Frontend did not start'); })
    ]);
    return { ...noWork, status: 'done', files: [{ path: 'README.md', content: 'Out-of-scope edit' }] };
  }, plan);
  assert.equal(job.status, 'failed', job.error);
  assert.match(job.error, /แก้ไฟล์นอก scope ที่กำหนด: README\.md/);
  assert.deepEqual(calls.sort(), ['backend', 'frontend']);
  assert.equal(job.monitor.stages.integrate, undefined);
  assert.deepEqual(server.store.steps(job.id).map(step => [step.role, step.status]).sort(),
    [['backend', 'rejected'], ['frontend', 'cancelled']]);
});

test('provider failures, rate limits, blocked replies and unsafe files still fall back and retry', async t => {
  const unsafeError = /แตะไฟล์ที่ไม่อนุญาต.*output\.lock/;
  const failures = [
    ['provider failure', /AI crashed/, () => { throw Error('AI crashed'); }],
    ['rate limit', /rate limit/, () => { throw Object.assign(Error('rate limit'), { cooldown: 25 }); }],
    ['blocked reply', /AI แจ้งว่าทำไม่ได้/, () => ({ ...noWork, status: 'blocked' })],
    ['unsafe direct change', unsafeError, async cwd => {
      await writeFile(path.join(cwd, 'output.lock'), 'fixture');
      return { ...noWork, status: 'done' };
    }],
    ['unsafe proposed file', unsafeError, () => ({
      ...noWork, status: 'done', files: [{ path: 'output.lock', content: 'fixture' }]
    })],
    ['unsafe proposed edit', unsafeError, () => ({
      ...noWork, status: 'done', edits: [{ path: 'output.lock', find: 'old', replace: 'new' }]
    })]
  ];
  for (const [label, expectedError, fail] of failures) {
    await t.test(label, async () => {
      const edits = [];
      const job = await runEdit(goodScope, ({ provider, cwd, kind }) => {
        if (kind === 'review') return review;
        assert.equal(kind, 'edit');
        edits.push(provider);
        if (edits.length === 1) return fail(cwd);
        if (edits.length === 2) throw Error('fallback failed');
        return noWork;
      });
      assert.equal(job.status, 'complete', job.error);
      assert.deepEqual(edits, ['claudecode', 'codex', 'claudecode']);
      assert.match(server.store.steps(job.id)[0].error, expectedError);
      assert.equal(job.events.filter(event => event.detail.includes('ทุก AI ทำไม่สำเร็จ ลองใหม่')).length, 1);
      assert.equal(job.monitor.activities.filter(activity => activity.code === 'retry_scheduled').length, 1);
    });
  }
});
