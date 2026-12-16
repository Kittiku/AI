import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverDir = new URL('../server/', import.meta.url);
const indexUrl = new URL('index.js', serverDir).href;
const checksUrl = new URL('checks.js', serverDir).href;
const pipelineUrl = new URL('pipeline.js', serverDir).href;
const reviewUrl = new URL('review.js', serverDir).href;
const callsUrl = new URL('calls.js', serverDir).href;
const mergeUrl = new URL('merge.js', serverDir).href;
const runtimeUrl = new URL('runtime.js', serverDir).href;
const storeUrl = new URL('store.js', serverDir).href;
const gitUrl = new URL('git.js', serverDir).href;
const repo = fileURLToPath(new URL('fixture-job-detail', import.meta.url));
const inline = source => 'data:text/javascript,' + encodeURIComponent(source);
const providersUrl = inline(String.raw`
export const names = { claudecode: 'Claude Code', codex: 'Codex', gemini: 'Gemini' };
export const USAGE = Symbol('usage');
export const editSchema = 'edit', planSchema = 'plan', reviewSchema = 'review', subtaskCheckSchema = 'check';
export const pacificDay = () => 'test-day';
export const refreshClaudeCode = async () => {}, refreshCodex = async () => {};
export const listModels = () => { throw Error('Unexpected model listing'); };
export const quota = () => Object.fromEntries(Object.keys(names).map(id => [id, { ready: true, windows: [] }]));
export const mock = {};
export async function generate(provider, _cwd, prompt, kind, signal, onUsage, { context }) {
  const result = await mock.respond({ provider, prompt, kind, signal, context: JSON.parse(context) });
  onUsage();
  const response = structuredClone(result);
  if (result[USAGE]) response[USAGE] = structuredClone(result[USAGE]);
  return response;
}
`);
const expressUrl = inline(String.raw`
const noop = () => {};
export const routes = new Map();
const register = method => (path, handler) => routes.set(method + ' ' + path, handler);
export default Object.assign(() => ({ disable: noop, use: noop, get: register('GET'), post: register('POST'),
  put: register('PUT'), patch: register('PATCH'), delete: register('DELETE'), listen(port, _host, callback) {
    queueMicrotask(callback);
    return { address: () => ({ port }) };
  }
}), { json: noop, static: noop });
`);
const gitMockUrl = inline(String.raw`
export * from ${JSON.stringify(gitUrl)};
export const fixture = {};
export const repository = async cwd => ({ root: cwd, base: 'base' });
export const snapshot = async () => '{"trackedPaths":[]}';
export const worktreePaths = async () => [];
export const removeWorktreeFolder = async () => {};
export const editContexts = async (_cwd, fields) => ({ context: JSON.stringify(fields) });
export const applyFiles = async () => {}, applyEdits = async () => {};
export const checkpoint = async (_cwd, _message, paths) => paths.length ? 'tip' : null;
export const previewMerge = (...args) => fixture.previewMerge(...args);
export const rebaseForMerge = (...args) => fixture.rebaseForMerge(...args);
export async function git(_cwd, cmd, ...args) {
  if (fixture.mergeGit) return fixture.mergeGit(cmd, ...args);
  if (cmd === 'diff') {
    if (args.includes('--numstat')) return fixture.numstat;
    if (args.includes('--name-only')) return 'current.txt\0icon.bin\0';
    if (args.includes('--stat')) return '2 files changed';
    return 'the patch';
  }
  if (cmd === 'rev-parse') return args.includes('--abbrev-ref') ? 'main' : 'tip';
  if (cmd === 'check-ignore' || cmd === 'worktree' || cmd === '-c' || cmd === 'reset') return '';
  throw Error('Unexpected git command: ' + cmd);
}
`);
const childProcessUrl = inline(`
export * from 'node:child_process';
import { fixture } from ${JSON.stringify(gitMockUrl)};
export function execFile(_file, args, _options, callback) {
  Promise.resolve().then(() => fixture.userGit(args)).then(stdout => callback(null, { stdout }), callback);
}
`);
const fsUrl = inline("export * from 'node:fs'; export const mkdirSync = () => {}, existsSync = () => false, readdirSync = () => [];");
const sqliteUrl = inline(`
import { DatabaseSync as SQLite } from 'node:sqlite';
let db;
export function DatabaseSync() {
  if (db) return db;
  db = new SQLite(':memory:');
  db.exec(\`
    CREATE TABLE steps (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, role TEXT NOT NULL,
      provider TEXT NOT NULL, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, billing TEXT, error TEXT, model TEXT, action TEXT);
    INSERT INTO steps (job_id, role, provider, status, started_at, ended_at, model)
      VALUES ('legacy-timeline', 'backend', 'codex', 'done', 1, 2, 'legacy-model');
  \`);
  return db;
}
`);

let server;
let routes;
let mock;
let fixture;
let USAGE;

before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (specifier === './providers.js' && parent?.startsWith(serverDir.href)) return nextResolve(providersUrl, context);
      if ([indexUrl, callsUrl, runtimeUrl, mergeUrl, checksUrl, pipelineUrl, reviewUrl].includes(parent)) {
        const mocks = { express: expressUrl, 'cross-spawn': inline('export default () => {};'), './git.js': gitMockUrl, 'node:fs': fsUrl, 'node:child_process': childProcessUrl };
        if (Object.hasOwn(mocks, specifier)) return nextResolve(mocks[specifier], context);
      }
      if (parent === storeUrl && specifier === 'node:sqlite') return nextResolve(sqliteUrl, context);
      if (parent === storeUrl && specifier === 'node:fs') return nextResolve(fsUrl, context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== indexUrl) return loaded;
      return { ...loaded, source: loaded.source.toString() + '\nexport { defaults, drain, initializeState, save, state, store, serverReady };' };
    }
  });
  try {
    server = await import(indexUrl);
    await server.serverReady;
    ({ routes } = await import(expressUrl));
    ({ mock, USAGE } = await import(providersUrl));
    ({ fixture } = await import(gitMockUrl));
    const settings = structuredClone(server.defaults);
    Object.assign(settings, { agentEdits: false, maxRounds: 2, routing: { ...settings.routing, mode: 'fixed' } });
    Object.assign(settings.auto, { allProviders: false, waitMinutes: 0, retries: 0 });
    server.state.settings = settings;
  } finally {
    hooks.deregister();
  }
});

after(() => server?.store?.close());

async function request(method, route, body, id) {
  const res = {
    statusCode: 200,
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = JSON.parse(JSON.stringify(payload)); return this; }
  };
  const handler = routes.get(method + ' ' + route);
  assert.equal(typeof handler, 'function', method + ' ' + route);
  await handler({ body, params: { id }, query: {} }, res);
  return res;
}

export { fixture, mock, repo, request, server, USAGE };
