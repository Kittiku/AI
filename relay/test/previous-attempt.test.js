import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { checkpoint, git } from '../server/git.js';
import { formatPreviousAttempt } from '../server/previousAttempt.js';

const serverUrl = new URL('../server/', import.meta.url);
const indexUrl = new URL('index.js', serverUrl).href;
const storeUrl = new URL('store.js', serverUrl).href;
const inlineModule = source => 'data:text/javascript,' + encodeURIComponent(source);
const providersUrl = inlineModule(`
  export const names = { claudecode: 'Claude Code', gemini: 'Gemini', codex: 'Codex' };
  export const USAGE = Symbol('usage');
  export const planSchema = 'plan', editSchema = 'edit', reviewSchema = 'review', subtaskCheckSchema = 'check';
  export const refreshClaudeCode = async () => {}, refreshCodex = async () => {};
  export const listModels = () => { throw Error('Unexpected model listing'); };
  export const pacificDay = () => 'test-day';
  export const fake = {};
  export const quota = () => Object.fromEntries(Object.keys(names).map(provider =>
    [provider, { ready: true, windows: [] }]));
  export async function generate(provider, cwd, prompt, schema, signal, onUsage, { write, context }) {
    const answer = await fake.respond({ provider, cwd, prompt, kind: schema, write, context: JSON.parse(context) });
    onUsage();
    return { ...answer, [USAGE]: { inputTokens: 1, outputTokens: 1, billing: 'subscription' } };
  }
`);
const expressUrl = inlineModule(`
  const noop = () => {};
  export const routes = new Map();
  const register = method => (path, handler) => routes.set(method + ' ' + path, handler);
  export default Object.assign(() => ({
    disable: noop, use: noop, get: register('GET'), post: register('POST'), put: noop, patch: noop, delete: noop, listen: (port, _host, callback) => {
      queueMicrotask(callback);
      return { address: () => ({ port }) };
    }
  }), { json: noop, static: noop });
`);
const sqliteUrl = inlineModule(`
  import { DatabaseSync as SQLite } from 'node:sqlite';
  export class DatabaseSync extends SQLite {
    constructor() { super(':memory:'); }
  }
`);

let root;
let server;
let fake;

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'relay-prev-')));
  const priorDataDir = process.env.RELAY_DATA_DIR;
  process.env.RELAY_DATA_DIR = path.join(root, 'data');
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './providers.js' && context.parentURL?.startsWith(serverUrl.href)) return nextResolve(providersUrl, context);
      if (context.parentURL === indexUrl) {
        if (specifier === 'express') return nextResolve(expressUrl, context);
        if (specifier === 'cross-spawn') return nextResolve(inlineModule('export default () => {};'), context);
      }
      if (context.parentURL === storeUrl && specifier === 'node:sqlite') return nextResolve(sqliteUrl, context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== indexUrl) return loaded;
      return { ...loaded, source: loaded.source.toString() + '\nexport { createJob, drain, defaults, state, store, serverReady };' };
    }
  });
  try {
    server = await import(indexUrl);
    await server.serverReady;
    ({ fake } = await import(providersUrl));
  } finally {
    hooks.deregister();
    if (priorDataDir === undefined) delete process.env.RELAY_DATA_DIR;
    else process.env.RELAY_DATA_DIR = priorDataDir;
  }
});

after(async () => {
  server?.store?.close();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const plan = {
  backend: 'Update the backend files', frontend: 'ไม่มี', contract: 'Use plain text', acceptance: 'Files contain the updates',
  backendFiles: ['a.txt'], frontendFiles: [], complexity: 'medium',
  backendTasks: [
    { title: 'Edit a', goal: 'Edit a.txt', files: ['a.txt'], acceptance: 'Updated', dependsOn: [] },
    { title: 'Edit b', goal: 'Edit b.txt', files: ['b.txt'], acceptance: 'Updated', dependsOn: [1] }
  ],
  frontendTasks: []
};

async function runWith(fromStatus) {
  const repo = await mkdtemp(path.join(root, 'repo-'));
  await git(repo, 'init', '--quiet', '--initial-branch=main');
  await git(repo, 'config', 'core.autocrlf', 'false');
  for (const name of ['a.txt', 'b.txt']) await writeFile(path.join(repo, name), 'start\n');
  await git(repo, 'add', '--force', '--', 'a.txt', 'b.txt');
  await checkpoint(repo, 'Initial files');
  const settings = structuredClone(server.defaults);
  Object.assign(settings, { agentEdits: false, maxRounds: 1 });
  Object.assign(settings.auto, { allProviders: false, retries: 0, waitMinutes: 0 });
  Object.assign(settings.team, { parallel: 1, check: 'off', mode: 'auto' });
  settings.routing.mode = 'fixed';
  server.state.settings = settings;
  const sourceId = 'source-' + (fromStatus || 'none');
  if (fromStatus) {
    server.state.jobs.push({ id: sourceId, status: fromStatus, error: 'Backend subtask #2 did not pass', repo, prompt: 'other',
      team: { backend: [{ id: 2, title: 'Edit b', status: 'warning', check: 'Missing b.txt change' }] },
      review: { findings: [{ owner: 'backend', detail: 'b.txt was never updated' }] } });
  }
  const calls = [];
  fake.respond = request => {
    calls.push(request);
    if (request.kind === 'plan') return plan;
    if (request.kind === 'review') return { summary: 'ok', findings: [] };
    if (request.kind === 'check') return { verdict: 'pass', summary: 'ok', problems: [] };
    const file = request.context.subtask?.files?.[0] ?? 'a.txt';
    return { status: 'done', summary: 'Updated ' + file, files: [{ path: file, content: 'Updated\n' }], edits: [] };
  };
  const job = await server.createJob({ title: 'Prev', prompt: 'Update the project', repo, type: 'feature', fromJob: fromStatus ? sourceId : undefined });
  await server.drain();
  return { job, calls };
}

test('plan, edit and subtask prompts carry PREVIOUS ATTEMPT when the job has one', async () => {
  const { job, calls } = await runWith('failed');
  assert.ok(job.previousAttempt);
  const section = formatPreviousAttempt(job.previousAttempt);
  assert.ok(section.length <= 3000);
  assert.match(section, /^PREVIOUS ATTEMPT/);
  assert.match(section, /Avoid repeating the same mistakes/);
  const planned = calls.filter(call => call.kind === 'plan');
  const edits = calls.filter(call => call.kind === 'edit');
  assert.ok(planned.length >= 1);
  assert.ok(edits.length >= 2, 'one edit call per subtask');
  for (const call of [...planned, ...edits]) {
    assert.ok(call.prompt.includes(section), call.kind + ' prompt includes the section');
    assert.ok(call.prompt.indexOf('PREVIOUS ATTEMPT') > call.prompt.indexOf('USER TASK'));
  }
  for (const call of calls.filter(item => item.kind === 'review' || item.kind === 'check')) {
    assert.doesNotMatch(call.prompt, /PREVIOUS ATTEMPT/);
  }
});

test('prompts have no PREVIOUS ATTEMPT section without job.previousAttempt', async () => {
  const { job, calls } = await runWith(null);
  assert.equal(job.previousAttempt, undefined);
  assert.ok(calls.length > 0);
  for (const call of calls) assert.doesNotMatch(call.prompt, /PREVIOUS ATTEMPT/);
});

test('formatPreviousAttempt stays within 3000 characters and is empty without data', () => {
  assert.equal(formatPreviousAttempt(undefined), '');
  const big = {
    jobId: 'x', status: 'failed', error: 'e'.repeat(600),
    failedSubtasks: Array.from({ length: 10 }, (_, i) => ({ role: 'backend', id: i, title: 't'.repeat(200), status: 'failed', check: 'c'.repeat(300) })),
    findings: Array.from({ length: 10 }, () => 'f'.repeat(400))
  };
  const out = formatPreviousAttempt(big);
  assert.ok(out.length <= 3000);
  assert.match(out, /^PREVIOUS ATTEMPT/);
});
