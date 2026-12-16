import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, before, test } from 'node:test';

const serverDirectory = new URL('../server/', import.meta.url);
const indexUrl = new URL('index.js', serverDirectory).href;
const checksUrl = new URL('checks.js', serverDirectory).href;
const pipelineUrl = new URL('pipeline.js', serverDirectory).href;
const reviewUrl = new URL('review.js', serverDirectory).href;
const callsUrl = new URL('calls.js', serverDirectory).href;
const runtimeUrl = new URL('runtime.js', serverDirectory).href;
const mergeUrl = new URL('merge.js', serverDirectory).href;
const storeUrl = new URL('store.js', serverDirectory).href;
const gitUrl = new URL('git.js', serverDirectory).href;
const inline = source => 'data:text/javascript,' + encodeURIComponent(source);
const providersUrl = inline(`
  export const names = { claudecode: 'Claude Code', gemini: 'Gemini', codex: 'Codex' };
  export const USAGE = Symbol('usage');
  export const editSchema = 'edit', planSchema = 'plan', reviewSchema = 'review', subtaskCheckSchema = 'check';
  export const refreshClaudeCode = async () => {}, refreshCodex = async () => {};
  export const listModels = () => [], pacificDay = () => 'test-day';
  export const quota = () => ({});
  export const generate = () => { throw Error('Unexpected provider call'); };
`);
const gitMockUrl = inline(`
  export * from ${JSON.stringify(gitUrl)};
  export const git = async () => '';
`);
const expressUrl = inline(`
  const noop = () => {};
  export const routes = new Map();
  const register = method => (path, handler) => routes.set(method + ' ' + path, handler);
  export default Object.assign(() => ({
    disable: noop, use: noop, get: register('GET'), post: register('POST'), put: noop, patch: noop, delete: noop,
    listen(port, _host, callback) {
      queueMicrotask(callback);
      return { address: () => ({ port }) };
    }
  }), { json: noop, static: noop });
`);
const fsUrl = inline("export * from 'node:fs'; export const mkdirSync = () => {}, existsSync = () => false, readdirSync = () => [], rmSync = () => {};");
const crossSpawnUrl = inline('export default () => { throw Error("Unexpected process"); };');
const sqliteUrl = inline(`
  import { DatabaseSync as SQLite } from 'node:sqlite';
  export class DatabaseSync extends SQLite { constructor() { super(':memory:'); } }
`);

let server;
let routes;

before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './providers.js' && context.parentURL?.startsWith(serverDirectory.href)) {
        return nextResolve(providersUrl, context);
      }
      if ([indexUrl, callsUrl, runtimeUrl, mergeUrl, checksUrl, pipelineUrl, reviewUrl].includes(context.parentURL)) {
        const mocks = { express: expressUrl, 'cross-spawn': crossSpawnUrl, './git.js': gitMockUrl, 'node:fs': fsUrl };
        if (Object.hasOwn(mocks, specifier)) return nextResolve(mocks[specifier], context);
      }
      if (context.parentURL === storeUrl && specifier === 'node:sqlite') return nextResolve(sqliteUrl, context);
      if (context.parentURL === storeUrl && specifier === 'node:fs') return nextResolve(fsUrl, context);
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
    // Keep queued jobs from starting a worker during the tests.
    server.state.settings.concurrency.maxJobs = 0;
  } finally {
    hooks.deregister();
  }
});

after(() => server?.store?.close());

async function post(route, id, body = {}) {
  const response = { statusCode: 200, body: null };
  const res = {
    status(code) { response.statusCode = code; return this; },
    json(value) { response.body = JSON.parse(JSON.stringify(value)); return this; }
  };
  await routes.get('POST ' + route)({ params: { id }, query: {}, body }, res);
  return response;
}

let counter = 0;
function addJob(props = {}) {
  const id = 'ack-' + ++counter;
  const job = {
    id, title: id, repo: '/fixture', base: 'base', baseBranch: 'main', branch: 'relay/' + id,
    status: 'needs_review', events: [], reviewHistory: [], manualChecks: {}, single: true, worktree: '/fixture/wt',
    stages: { backend: { status: 'done' } },
    review: { ok: false, summary: 'Open items', findings: [{ owner: 'backend', detail: 'Leftover' }] },
    checks: [{ label: 'npm test', code: 0, output: '' }],
    merged: { at: 1, into: 'main', commit: 'c', tip: 't' }, createdAt: Date.now(), ...props
  };
  server.state.jobs.push(job);
  return job;
}

const route = '/api/jobs/:id/acknowledge';

test('acknowledging a merged needs_review job records the time and changes nothing else', async () => {
  const job = addJob();
  const before = structuredClone(job);
  const { statusCode, body } = await post(route, job.id);
  assert.equal(statusCode, 200);
  assert.equal(body.id, job.id);
  assert.ok(Number.isFinite(body.acknowledgedAt) && body.acknowledgedAt > 0);
  assert.equal(body.status, 'needs_review');
  assert.deepEqual(body.review, before.review);
  assert.deepEqual(body.checks, before.checks);
  assert.deepEqual(body.merged, before.merged);

  const first = job.acknowledgedAt;
  assert.equal((await post(route, job.id)).body.acknowledgedAt, first);
});

test('rejects jobs that are not merged or not needs_review with a message', async () => {
  const unmerged = addJob({ merged: undefined });
  const complete = addJob({ status: 'complete' });
  for (const job of [unmerged, complete]) {
    const { statusCode, body } = await post(route, job.id);
    assert.equal(statusCode, 400);
    assert.match(body.error, /merge/);
    assert.equal(job.acknowledgedAt, undefined);
  }
});

test('returns 404 for an unknown job', async () => {
  const { statusCode, body } = await post(route, 'missing');
  assert.equal(statusCode, 404);
  assert.equal(body.error, 'ไม่พบงานนี้');
});

test('the acknowledgement survives a reload from storage', async () => {
  const job = addJob();
  const { body } = await post(route, job.id);
  const saved = server.store.load().jobs.find(item => item.id === job.id);
  assert.equal(saved.acknowledgedAt, body.acknowledgedAt);
  assert.equal(saved.status, 'needs_review');
});

test('asking for a fix clears the acknowledgement', async () => {
  // A merged job cannot be fixed, so use a job whose acknowledgement outlived its merge record.
  const job = addJob({ merged: undefined, acknowledgedAt: 123 });
  const { statusCode, body } = await post('/api/jobs/:id/fix', job.id, { note: 'Fix the leftover' });
  assert.equal(statusCode, 200, JSON.stringify(body));
  assert.equal(body.acknowledgedAt, undefined);
  assert.equal(job.acknowledgedAt, undefined);
  assert.equal(job.status, 'queued');
  assert.equal(server.store.load().jobs.find(item => item.id === job.id).acknowledgedAt, undefined);
});
