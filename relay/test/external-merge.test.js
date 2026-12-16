import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { before, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const serverDir = new URL('../server/', import.meta.url);
const indexUrl = new URL('index.js', serverDir).href;
const checksUrl = new URL('checks.js', serverDir).href;
const pipelineUrl = new URL('pipeline.js', serverDir).href;
const reviewUrl = new URL('review.js', serverDir).href;
const callsUrl = new URL('calls.js', serverDir).href;
const mergeUrl = new URL('merge.js', serverDir).href;
const runtimeUrl =new URL('runtime.js', serverDir).href;
const gitUrl = new URL('git.js', serverDir).href;
const storeUrl = new URL('store.js', serverDir).href;
const repo = fileURLToPath(new URL('fixture-external-merge', import.meta.url));
const otherRepo = repo + '-other';
const summaryPath = '/api/jobs/:id/summary';
const monitorPath = '/api/jobs/:id/monitor';
const inline = source => 'data:text/javascript,' + encodeURIComponent(source);
const fixtureUrl = inline('export const fixture = {};');
const { fixture } = await import(fixtureUrl);

const expressUrl = inline(`
const noop = () => {};
const register = (method) => (path, handler) => routes.set(method + ' ' + path, handler);
export const routes = new Map();
export default Object.assign(() => ({ disable: noop, use: noop, get: register('GET'),
  post: noop, put: noop, patch: noop, delete: noop, listen(port, _host, ready) {
    queueMicrotask(ready);
    return { address: () => ({ port }) };
  }
}), { json: noop, static: noop });
`);
const providersUrl = inline(`
export const names = { claudecode: 'Claude Code', codex: 'Codex', gemini: 'Gemini' };
export const editSchema = {}, planSchema = {}, reviewSchema = {}, subtaskCheckSchema = {};
export const USAGE = Symbol('usage');
export const generate = () => { throw Error('Unexpected provider call'); };
export const listModels = () => [], quota = () => ({}), pacificDay = () => 'test-day';
export const refreshCodex = async () => {}, refreshClaudeCode = async () => {};
`);
const gitMockUrl = inline(`
export * from ${JSON.stringify(gitUrl)};
import { fixture } from ${JSON.stringify(fixtureUrl)};
export const git = (...args) => fixture.git(...args);
`);
const storeMockUrl = inline(`
export * from ${JSON.stringify(storeUrl)};
import { fixture } from ${JSON.stringify(fixtureUrl)};
export const openStore = () => ({
  load: fallback => ({ ...fallback, jobs: structuredClone(fixture.bootJobs) }),
  persist: state => { fixture.saved = structuredClone(state.jobs); },
  closeOpenSteps() {}, monitorSteps: () => []
});
`);

const makeJob = (id, props) => ({
  id, title: id, repo, base: 'base', baseBranch: 'main', branch: 'relay/' + id,
  status: 'needs_review', events: [], finishedAt: 1, ...props
});
const startupJob = makeJob('startup', { worktree: repo + '/job' });
const branchRef = job => 'refs/heads/' + job.branch;
const headRef = job => 'refs/heads/' + job.baseBranch;
const refs = new Map([
  [repo, new Map([[branchRef(startupJob), 'tip'], [headRef(startupJob), 'merge-commit']])],
  [otherRepo, new Map([['refs/heads/main', 'merge-commit']])]
]);
const calls = [];
const timers = new Map();
let concurrentGit = 0;
let peakConcurrency = 0;
fixture.bootJobs = [startupJob];
fixture.git = async (cwd, command, ...args) => {
  if (command === 'diff') return '';
  calls.push([cwd, command, ...args]);
  peakConcurrency = Math.max(peakConcurrency, ++concurrentGit);
  try {
    await fixture.beforeGit?.(cwd, command, args);
    const project = refs.get(cwd);
    if (!project) throw Error('Repository is unavailable');
    if (command === 'rev-parse' && args[0] === '--show-prefix') return '';
    if (command === 'rev-parse' && args[0] === '--verify' && args[1] === '--end-of-options') {
      const commit = project.get(args[2].replace(/\^\{commit\}$/, ''));
      if (commit) return commit;
      throw Error('Commit is unavailable');
    }
    if (command === 'merge-base' && args[0] === '--is-ancestor') {
      if (args[1] === 'base' || args[1] === args[2] || (args[1] === 'tip' && args[2] === 'merge-commit')) return '';
      throw Object.assign(Error('Not an ancestor'), { code: 1 });
    }
    throw Error('Unexpected git command: ' + command);
  } finally {
    concurrentGit--;
  }
};

let server;
let routes;
before(async () => {
  const timer = mock.method(globalThis, 'setInterval', (callback, ms) => {
    const record = { callback, unref: false };
    timers.set(ms, record);
    return { unref() { record.unref = true; return this; } };
  });
  const modules = {
    express: expressUrl, 'cross-spawn': inline('export default () => { throw Error("Unexpected process"); };'),
    './git.js': gitMockUrl, './store.js': storeMockUrl,
    'node:fs': inline("export * from 'node:fs'; export const mkdirSync = () => {};")
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './providers.js' && context.parentURL?.startsWith(serverDir.href)) return nextResolve(providersUrl, context);
      if ([indexUrl, callsUrl, runtimeUrl, mergeUrl, checksUrl, pipelineUrl, reviewUrl].includes(context.parentURL) && Object.hasOwn(modules, specifier)) return nextResolve(modules[specifier], context);
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (url !== indexUrl) return loaded;
      return { ...loaded, source: loaded.source.toString() + '\nexport { state, serverReady, jobWrites };' };
    }
  });
  try {
    server = await import(indexUrl);
    const merge = await import(mergeUrl);
    await server.serverReady;
    await merge.externalMergeQueue;
    ({ routes } = await import(expressUrl));
  } finally {
    hooks.deregister();
    timer.mock.restore();
  }
});

async function get(route, id) {
  const res = { set() { return this; }, json(payload) { this.body = structuredClone(payload); return this; } };
  await routes.get('GET ' + route)({ params: { id }, query: {} }, res);
  return res.body;
}

function assertDetected(job, { into = 'main', tip = 'tip', commit = 'merge-commit' } = {}) {
  assert.equal(job.status, 'complete');
  const { at, ...merged } = job.merged;
  assert.ok(Number.isFinite(at) && at > 0);
  assert.deepEqual(merged, { into, commit, tip, detected: true });
  assert.deepEqual(job.events, [{ title: 'Merge', detail: 'ตรวจพบว่า branch นี้อยู่ใน ' + into + ' แล้ว (merge นอก Relay)', at }]);
}

test('startup detects an external merge for a legacy job and persists and publishes the result', async () => {
  const saved = fixture.saved.find(job => job.id === startupJob.id);
  assertDetected(saved);
  assert.equal(saved.worktree, startupJob.worktree);
  assert.equal(saved.selfUpdate, undefined);
  assert.equal(refs.get(repo).get(branchRef(startupJob)), 'tip');
  assert.deepEqual(calls.map(([, command]) => command), ['rev-parse', 'rev-parse', 'rev-parse', 'merge-base']);
  assert.equal((await get('/api/monitor')).lastFinishedJob.status, 'complete');
  assert.equal((await get(monitorPath, startupJob.id)).status, 'complete');
  assertDetected(await get(summaryPath, startupJob.id));
});

test('job details use the saved delivered tip and the recorded destination branch', async () => {
  const job = makeJob('saved-tip', { baseBranch: 'release', deliveredTip: 'tip', reviewedTip: 'older-tip' });
  const project = refs.get(repo);
  project.set(branchRef(job), 'new-branch-tip');
  project.set('tip', 'tip');
  project.set(headRef(job), 'merge-commit');
  server.state.jobs.push(job);

  assertDetected(await get(summaryPath, job.id), { into: 'release' });
  assert.equal(project.get(branchRef(job)), 'new-branch-tip');
});

for (const [id, options, branchTip, probes] of [
  ['unmerged', {}, 'unmerged-tip', 4],
  ['same-as-base', {}, 'base', 2],
  ['missing-branch', { deliveredTip: 'tip' }, null, 2],
  ['missing-saved-tip', { deliveredTip: 'missing-tip' }, 'tip', 3],
  ['missing-base-branch', { baseBranch: 'deleted' }, 'tip', 3],
  ['unavailable-repo', { repo: repo + '-missing' }, null, 1],
  ['already-merged', { status: 'complete', merged: { at: 1, into: 'main', commit: 'tip', tip: 'tip', fastForward: true, before: 'base' } }, 'tip', 0],
  ['conflict', { mergeConflict: { error: 'Merge conflict' } }, 'tip', 0],
  ['running', { status: 'running' }, 'tip', 0],
  ['merge-approval', { status: 'waiting_approval', approval: { kind: 'before_merge' } }, 'tip', 0],
  ['merge-lock', {}, 'tip', 0]
]) {
  test('leaves a job unchanged when it is ' + id, async t => {
    const job = makeJob(id, options);
    if (branchTip) refs.get(repo).set(branchRef(job), branchTip);
    if (id === 'merge-lock') {
      server.jobWrites.set(job.id, 'merge_lock');
      t.after(() => server.jobWrites.delete(job.id));
    }
    server.state.jobs.push(job);
    const original = structuredClone(job);
    const before = calls.length;
    const summary = await get(summaryPath, job.id);
    assert.equal(calls.length - before, probes);
    assert.deepEqual(summary.merged, original.merged ?? null);
    assert.deepEqual(job, original);
  });
}

test('leaves a job alone if Relay starts merging it during an ancestry check', async t => {
  const job = makeJob('concurrent-merge');
  refs.get(repo).set(branchRef(job), 'tip');
  server.state.jobs.push(job);
  fixture.beforeGit = (_cwd, command) => {
    if (command === 'merge-base') server.jobWrites.set(job.id, 'merge');
  };
  t.after(() => {
    delete fixture.beforeGit;
    server.jobWrites.delete(job.id);
    server.state.jobs = server.state.jobs.filter(item => item !== job);
  });
  const original = structuredClone(job);
  assert.equal((await get(summaryPath, job.id)).merged, null);
  assert.deepEqual(job, original);
});

test('the five-minute scan is unrefed and shares serial Git checks with job details', async t => {
  const timer = timers.get(300_000);
  assert.equal(timer?.unref, true);
  const first = makeJob('periodic', { status: 'complete' });
  const second = makeJob('on-demand', { repo: otherRepo });
  for (const job of [first, second]) {
    refs.get(job.repo).set(branchRef(job), 'tip');
    server.state.jobs.push(job);
  }
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const offset = calls.length;
  fixture.beforeGit = async (cwd, command, args) => {
    if (cwd === repo && command === 'rev-parse' && args[2] === branchRef(first) + '^{commit}') {
      entered.resolve();
      await release.promise;
    }
  };
  t.after(() => { release.resolve(); delete fixture.beforeGit; });
  const scan = timer.callback();
  await Promise.race([entered.promise, scan.then(() => assert.fail('Periodic scan skipped the job'))]);
  const firstDetail = get(summaryPath, first.id);
  const secondDetail = get(monitorPath, second.id);
  release.resolve();
  await scan;
  assertDetected(await firstDetail);
  assert.equal((await secondDetail).status, 'complete');
  assertDetected(second);
  assert.equal(peakConcurrency, 1);
  for (const job of [first, second]) {
    assert.equal(calls.slice(offset).filter(call => call.at(-1) === branchRef(job) + '^{commit}').length, 1);
  }
});
