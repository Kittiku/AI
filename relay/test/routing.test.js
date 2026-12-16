import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { rank, screenContext, SMALL_DIFF_BYTES } from '../server/router.js';

const readyQuotas = { claudecode: { windows: [{ remaining: 80 }] }, codex: { windows: [{ remaining: 80 }] }, gemini: { windows: [{ remaining: 80 }] } };
const routerSettings = { routing: { profile: 'balanced', minSamples: 5 }, reserve: { claudecode: 10, gemini: 10, codex: 20 } };
const everyone = ['claudecode', 'codex', 'gemini'];
const pick = (role, extra = {}) => rank({ role, candidates: everyone, quotas: readyQuotas, settings: routerSettings, ...extra });

test('router skips a provider whose context is over its limit before ranking, with a reason', () => {
  const rows = pick('backend', { contextBytes: { gemini: 90_000, claudecode: 90_000, codex: 90_000 }, contextLimits: { gemini: 88_000 } });
  assert.deepEqual(rows.map(row => row.provider).sort(), ['claudecode', 'codex']);
  assert.equal(rows.skipped.length, 1);
  assert.equal(rows.skipped[0].provider, 'gemini');
  assert.equal(rows.skipped[0].code, 'RELAY_CONTEXT_TOO_LARGE');
  assert.equal(rows.skipped[0].bytes, 90_000);
  assert.equal(rows.skipped[0].limit, 88_000);
  assert.ok(rows.skipped[0].reason.length > 0);
});

test('router keeps a provider at the limit and ignores sizes it does not know', () => {
  assert.deepEqual(screenContext(everyone, { contextBytes: 88_000, contextLimits: { gemini: 88_000 } }).skipped, []);
  assert.deepEqual(screenContext(everyone, {}).eligible, everyone);
  const byFunction = screenContext(everyone, { contextBytes: p => p === 'gemini' ? 100_000 : 10, contextLimits: { gemini: 88_000 } });
  assert.deepEqual(byFunction.skipped.map(item => item.provider), ['gemini']);
});

test('a pinned provider that cannot take the context is skipped, otherwise pinned stays first', () => {
  const pinned = pick('backend', { context: { pinned: 'gemini' } });
  assert.equal(pinned[0].provider, 'gemini');
  assert.equal(pinned[0].reason, 'ตามที่ Task Card กำหนด');
  const tooBig = pick('backend', { context: { pinned: 'gemini' }, contextBytes: 100_000, contextLimits: { gemini: 88_000 } });
  assert.ok(!tooBig.some(row => row.provider === 'gemini'));
});

test('auto routing sends a small plan to Gemini when it has quota', () => {
  assert.equal(pick('plan')[0].provider, 'gemini');
  const noQuota = rank({ role: 'plan', candidates: everyone, settings: routerSettings,
    quotas: { ...readyQuotas, gemini: { windows: [{ remaining: 5 }] } } });
  assert.notEqual(noQuota[0].provider, 'gemini');
});

test('Gemini fit rises for check_subtask and for reviews of a small diff only', () => {
  const fit = (rows, provider) => rows.find(row => row.provider === provider).parts.fit;
  assert.equal(fit(pick('review', { action: 'check_subtask' }), 'gemini'), 1);
  const small = pick('review', { diffBytes: SMALL_DIFF_BYTES });
  const large = pick('review', { diffBytes: SMALL_DIFF_BYTES + 1 });
  assert.ok(fit(small, 'gemini') > fit(large, 'gemini'));
  assert.equal(fit(large, 'gemini'), fit(pick('review'), 'gemini'));
  assert.notEqual(large[0].provider, 'gemini');
  assert.ok(fit(pick('backend'), 'gemini') < fit(pick('backend'), 'claudecode'));
});

const serverUrl = new URL('../server/', import.meta.url);
const indexUrl = new URL('index.js', serverUrl).href;
const checksUrl = new URL('checks.js', serverUrl).href;
const pipelineUrl = new URL('pipeline.js', serverUrl).href;
const reviewUrl = new URL('review.js', serverUrl).href;
const callsUrl = new URL('calls.js', serverUrl).href;
const runtimeUrl = new URL('runtime.js', serverUrl).href;
const mergeUrl = new URL('merge.js', serverUrl).href;
const storeUrl = new URL('store.js', serverUrl).href;
const moduleUrl = source => 'data:text/javascript,' + encodeURIComponent(source);
const realProvidersUrl = new URL('providers.js?routing-test', serverUrl).href;
const gitUrl = new URL('git.js', serverUrl).href;
const providersUrl = moduleUrl(`
  export { contextBytesFor, contextSizeError } from ${JSON.stringify(realProvidersUrl)};
  export const names = { claudecode: 'Claude Code', gemini: 'Gemini', codex: 'Codex' };
  export const USAGE = Symbol('usage');
  export const editSchema = {}, planSchema = {}, reviewSchema = {}, subtaskCheckSchema = {};
  export const refreshClaudeCode = async () => {}, refreshCodex = async () => {};
  export const listModels = () => { throw Error('Unexpected model listing'); };
  export const pacificDay = () => 'test-day';
  export const fake = {};
  export const contextLimit = provider => fake.contextLimits[provider] ?? Infinity;
  export const generate = (...args) => fake.generate(...args);
  export const quota = (settings, usage) => ({
    claudecode: { ready: fake.claudeReady, windows: [] },
    gemini: { ready: true, windows: [{ remaining: 100 * (1 - (usage[pacificDay()] || 0) / settings.geminiDailyLimit) }] },
    codex: { ready: false, windows: [] }
  });
`);
const expressUrl = moduleUrl(`
  const noop = () => {};
  export default Object.assign(() => ({
    disable: noop, use: noop, get: noop, post: noop, put: noop, patch: noop, delete: noop, listen: (port, _host, callback) => {
      queueMicrotask(callback);
      return { address: () => ({ port }) };
    }
  }), { json: noop, static: noop });
`);
const gitMockUrl = moduleUrl(`
  export * from ${JSON.stringify(gitUrl)};
  import { fake } from ${JSON.stringify(providersUrl)};
  export const attemptState = async () => ({ head: 'base', files: new Map() });
  export const editContexts = (...args) => fake.editContexts(...args);
  export const agentEditContext = async (_cwd, fields, requiredFiles = []) =>
    JSON.stringify({ ...fields, requiredFiles, repo: { trackedPaths: ['a.js'] } });
  export const applyFiles = async () => {}, applyEdits = async () => {};
  export const checkpoint = async () => fake.tip;
  export const git = async (_cwd, command, ...args) => {
    if (command === 'rev-parse') return fake.tip ?? 'base';
    if (command === 'diff') return args.includes('--name-only') ? 'a.js' : fake.diff;
    throw Error('Unexpected git command: ' + command);
  };
`);
const fsUrl = moduleUrl("export * from 'node:fs'; export const mkdirSync = () => {}; export const existsSync = () => false;");
const sqliteUrl = moduleUrl(`
  import { DatabaseSync as SQLite } from 'node:sqlite';
  let db;
  export class DatabaseSync extends SQLite {
    constructor() {
      super(':memory:');
      db = this;
    }
  }
  export function resetDatabase() {
    db.exec('DELETE FROM steps; DELETE FROM jobs;');
  }
`);

// Load the real routing, store and monitor together without launching a server, provider processes or creating files.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './providers.js' && context.parentURL?.startsWith(serverUrl.href)) {
      return nextResolve(providersUrl, context);
    }
    if (context.parentURL === realProvidersUrl && specifier === 'cross-spawn') {
      return nextResolve(moduleUrl('export default () => { throw Error("Unexpected provider process"); };'), context);
    }
    if ([indexUrl, callsUrl, runtimeUrl, mergeUrl, checksUrl, pipelineUrl, reviewUrl].includes(context.parentURL)) {
      if (specifier === './git.js') return nextResolve(gitMockUrl, context);
      if (specifier === 'express') return nextResolve(expressUrl, context);
      if (specifier === 'cross-spawn') return nextResolve(moduleUrl('export default () => {};'), context);
      if (specifier === 'node:fs') return nextResolve(fsUrl, context);
    }
    if (context.parentURL === storeUrl) {
      if (specifier === 'node:sqlite') return nextResolve(sqliteUrl, context);
      if (specifier === 'node:fs') return nextResolve(fsUrl, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (url === realProvidersUrl) {
      return { ...loaded, source: loaded.source.toString().replace('void refreshGemini();', '') };
    }
    if (url !== indexUrl) return loaded;
    return { ...loaded, source: loaded.source.toString() +
      '\nexport { call } from "./calls.js";\nexport { editOn, reviewIntegrated, runTeam } from "./pipeline.js";\nexport { defaults, state, store, publicQuotas, serverReady, workers };' };
  }
});
const priorDelay = process.env.RELAY_RETRY_DELAY_MS;
const priorMode = process.env.RELAY_GEMINI_MODE;
process.env.RELAY_RETRY_DELAY_MS = '1';
process.env.RELAY_GEMINI_MODE = 'agy';
const { call, defaults, editOn, reviewIntegrated, runTeam, state, store, publicQuotas, serverReady, workers } = await import(indexUrl).finally(() => {
  hooks.deregister();
  if (priorMode === undefined) delete process.env.RELAY_GEMINI_MODE;
  else process.env.RELAY_GEMINI_MODE = priorMode;
  if (priorDelay === undefined) delete process.env.RELAY_RETRY_DELAY_MS;
  else process.env.RELAY_RETRY_DELAY_MS = priorDelay;
});
await serverReady;
const { fake, pacificDay, USAGE, editSchema } = await import(providersUrl);
const { GEMINI_CLI_CONTEXT_LIMIT, geminiCliEncoder } = await import(realProvidersUrl);
const { resetDatabase } = await import(sqliteUrl);

const role = 'backend';
const contextError = Object.assign(Error('บริบทเกินขนาดที่ส่งให้ Gemini CLI ได้'), { code: 'RELAY_CONTEXT_TOO_LARGE' });
const success = { summary: 'สำรองทำงานสำเร็จ' };
const skip = { provider: 'gemini', reason: contextError.message };
const activities = job => job.monitor.activities.map(activity => activity.code);
let nextJobId = 0;

function prepare({ mode = 'auto', retries = 2, claudeReady = true, fallback = () => ({ ...success }) } = {}) {
  resetDatabase();
  const settings = structuredClone(defaults);
  settings.routes[role] = ['gemini', 'claudecode'];
  settings.routing.mode = mode;
  settings.auto = { ...settings.auto, retries, waitMinutes: 0, allProviders: false };
  settings.geminiDailyLimit = 20;
  const job = { id: String(++nextJobId), repo: '.', status: 'running', settings, pinned: { [role]: 'gemini' }, events: [], prompt: 'ทดสอบ' };
  const controller = new AbortController();
  const calls = [];
  Object.assign(fake, { claudeReady, contextLimits: {}, diff: '', tip: null,
    editContexts: async (_cwd, fields) => ({ context: JSON.stringify(fields) }) });
  fake.generate = async provider => {
    calls.push(provider);
    if (provider === 'gemini') throw contextError;
    assert.equal(provider, 'claudecode');
    // The monitor and quota should already be correct while the fallback is running.
    assert.equal(job.monitor.stages[role].status, 'running');
    assert.equal(state.usage[pacificDay()], 4);
    return fallback();
  };
  state.jobs = [job];
  state.settings = settings;
  state.usage = { [pacificDay()]: 4 };
  return { job, controller, calls, run: () => call(job, role, '.', 'ทำงาน', '{}', {}, controller.signal) };
}

for (const mode of ['auto', 'fixed']) {
  test(mode + ': a runtime context error counts as a failed step and falls back', async () => {
    const { job, calls, run } = prepare({ mode });
    const quotaBefore = publicQuotas().gemini.windows[0].remaining;
    const result = await run();
    assert.equal(result.summary, success.summary);
    assert.deepEqual(calls, ['gemini', 'claudecode']);

    const saved = store.load().jobs.find(item => item.id === job.id);
    assert.deepEqual(saved.routing, job.routing);
    const [routing] = saved.routing;
    assert.equal(routing.mode, mode);
    assert.deepEqual(routing.attempts, ['claudecode']);
    assert.equal(routing.chosen, 'claudecode');
    assert.deepEqual(routing.skipped.filter(item => item.provider === 'gemini'), [skip]);
    assert.ok(job.events.some(event => event.provider === 'gemini' && event.detail.includes(contextError.message)));

    const steps = store.steps(job.id);
    assert.deepEqual(Array.from(steps, step => [step.provider, step.status, step.error]),
      [['gemini', 'failed', contextError.message], ['claudecode', 'done', null]]);
    const stats = store.providerStats(0);
    assert.deepEqual(stats.get('gemini:' + role), { n: 1, done: 0, avgMs: null });
    const statsSettings = { ...job.settings, routing: { ...job.settings.routing, minSamples: 1 } };
    const rows = pick(role, { stats, settings: statsSettings });
    assert.equal(rows.find(row => row.provider === 'gemini').parts.success, 0.33);
    assert.equal(stats.get('claudecode:' + role).n, 1);
    assert.equal(stats.get('claudecode:' + role).done, 1);
    assert.equal(publicQuotas().gemini.windows[0].remaining, quotaBefore);
    assert.ok(!activities(job).includes('failed'));
    assert.ok(!activities(job).includes('retry_scheduled'));
  });
}

test('exhausting the eligible providers returns the context error without retrying the skip', async () => {
  const { job, calls, run } = prepare({ claudeReady: false });
  await assert.rejects(run(), { code: contextError.code, message: contextError.message });
  assert.deepEqual(calls, ['gemini']);
  assert.equal(job.routing.length, 1);
  assert.deepEqual(job.routing[0].attempts, []);
  assert.equal(job.routing[0].chosen, undefined);
  assert.ok(job.routing[0].skipped.some(item => item.provider === skip.provider && item.reason === skip.reason));
  assert.deepEqual(Array.from(store.steps(job.id), step => step.status), ['failed']);
  assert.deepEqual(store.providerStats(0).get('gemini:' + role), { n: 1, done: 0, avgMs: null });
  assert.equal(state.usage[pacificDay()], 4);
  assert.equal(job.monitor.stages[role].status, 'failed');
  assert.equal(activities(job).filter(code => code === 'failed').length, 1);
  assert.ok(!activities(job).includes('retry_scheduled'));
});

test('a genuine fallback failure counts and is retried without reattempting Gemini', async () => {
  const failure = Error('provider สำรองล้มเหลว');
  const { job, calls, run } = prepare({ retries: 1, fallback: () => { throw failure; } });
  await assert.rejects(run(), { message: failure.message });
  assert.deepEqual(calls, ['gemini', 'claudecode', 'claudecode']);
  assert.deepEqual(job.routing.map(entry => entry.attempts), [['claudecode'], ['claudecode']]);
  for (const entry of job.routing) {
    assert.deepEqual(entry.skipped.filter(item => item.provider === 'gemini'), [skip]);
  }
  assert.deepEqual(Array.from(store.steps(job.id), step => [step.status, step.error]),
    [['failed', contextError.message], ['failed', failure.message], ['failed', failure.message]]);
  const stats = store.providerStats(0);
  assert.deepEqual(stats.get('claudecode:' + role), { n: 2, done: 0, avgMs: null });
  assert.deepEqual(stats.get('gemini:' + role), { n: 1, done: 0, avgMs: null });
  assert.equal(state.usage[pacificDay()], 4);
  assert.equal(activities(job).filter(code => code === 'failed').length, 2);
  assert.equal(activities(job).filter(code => code === 'retry_scheduled').length, 1);
});

test('cancellation takes precedence over a context error', async () => {
  const { job, controller, run } = prepare();
  const cancelled = Error('ผู้ใช้หยุดงาน');
  const calls = [];
  fake.generate = async provider => {
    calls.push(provider);
    controller.abort(cancelled);
    throw contextError;
  };
  await assert.rejects(run(), { message: cancelled.message });
  assert.deepEqual(calls, ['gemini']);
  assert.deepEqual(job.routing[0].attempts, ['gemini']);
  assert.ok(!job.routing[0].skipped.some(item => item.provider === 'gemini'));
  assert.deepEqual(Array.from(store.steps(job.id), step => step.status), ['cancelled']);
  assert.equal(state.usage[pacificDay()], 4);
  assert.ok(!activities(job).includes('failed'));
});

const editResult = () => ({ ...success, status: 'no_work', files: [], edits: [] });
const geminiFit = entry => entry.ranking.find(row => row.provider === 'gemini').parts.fit;

for (const editRole of ['backend', 'frontend']) {
  test('auto screens the encoded Gemini CLI context before ' + editRole + ' implementation', async () => {
    const { job, controller, calls } = prepare();
    job.pinned = { [editRole]: 'gemini' };
    job.plan = { [editRole + 'Files']: ['a.js'] };
    fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT, claudecode: 5_000 };
    const normalContext = JSON.stringify({ repo: { files: [{ path: 'normal.js', content: 'x'.repeat(20_000) }] } });
    // The plain CLI context fits alone. Encoding its required file with the prompt exceeds the limit.
    const geminiCliContext = JSON.stringify({ repo: {
      files: [{ path: 'a.js', content: 'ก'.repeat(29_200) }], requiredPaths: ['a.js'], omitted: 0, omittedPaths: []
    } });
    assert.ok(Buffer.byteLength(geminiCliContext) < GEMINI_CLI_CONTEXT_LIMIT);
    let snapshots = 0;
    fake.editContexts = async () => {
      snapshots++;
      return { context: normalContext, geminiCliContext };
    };
    fake.generate = async (provider, _cwd, prompt, _schema, _signal, _onUsage, input) => {
      calls.push(provider);
      assert.equal(input.write, true);
      assert.match(prompt, /Start by reading the existing files listed in requiredFiles/);
      assert.deepEqual(JSON.parse(input.context), { plan: job.plan, project: null, requiredFiles: ['a.js'],
        repo: { trackedPaths: ['a.js'] } });
      return editResult();
    };
    await editOn(job, editRole, '.', ['a.js'], controller.signal, { branch: 'work', message: 'test edit' });
    assert.equal(snapshots, 1);
    assert.deepEqual(calls, ['claudecode']);
    const [decision] = store.load().jobs.find(item => item.id === job.id).routing;
    assert.deepEqual(decision.attempts, ['claudecode']);
    assert.deepEqual(decision.ranking.map(row => row.provider), ['claudecode']);
    const skipped = decision.skipped.find(item => item.provider === 'gemini');
    assert.equal(skipped.code, 'RELAY_CONTEXT_TOO_LARGE');
    assert.equal(skipped.limit, GEMINI_CLI_CONTEXT_LIMIT);
    assert.ok(skipped.bytes > skipped.limit);
    assert.match(skipped.reason, /บริบทเกินขนาด/);
    assert.deepEqual(store.providerStats(0).get('gemini:' + editRole), { n: 1, done: 0, avgMs: null });
    assert.equal(state.usage[pacificDay()], 4);
  });
}

test('a trimmable Gemini CLI snapshot stays eligible and a fitting card pin is honored', async () => {
  const { job, controller, calls } = prepare();
  job.plan = { backendFiles: ['a.js'] };
  job.settings.agentEdits = false;
  fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT };
  const context = JSON.stringify({ repo: { files: [{ path: 'normal.js', content: 'x'.repeat(95_000) }] } });
  const geminiCliContext = JSON.stringify({ repo: {
    requiredPaths: ['a.js'], files: [{ path: 'a.js', content: 'keep' },
      { path: 'optional.js', content: 'x'.repeat(95_000) }]
  } });
  fake.editContexts = async () => ({ context, geminiCliContext });
  fake.generate = async (provider, _cwd, prompt, schema, _signal, onUsage, input) => {
    calls.push(provider);
    assert.equal(input.write, false);
    assert.equal(input.context, context);
    assert.equal(input.geminiCliContext, geminiCliContext);
    assert.ok(Buffer.byteLength(geminiCliEncoder(prompt, schema, true)(geminiCliContext)) > GEMINI_CLI_CONTEXT_LIMIT);
    onUsage();
    return editResult();
  };
  await editOn(job, role, '.', ['a.js'], controller.signal, { branch: 'work', message: 'test edit' });
  assert.deepEqual(calls, ['gemini']);
  assert.equal(job.routing[0].pinned, 'gemini');
  assert.equal(job.routing[0].ranking[0].reason, 'ตามที่ Task Card กำหนด');
  assert.ok(!job.routing[0].skipped.some(item => item.provider === 'gemini'));
});

test('write-only routing leaves the repository snapshot unread', async () => {
  const { job, controller, calls } = prepare({ mode: 'fixed' });
  job.settings.routes.backend = ['claudecode', 'gemini'];
  delete job.pinned;
  fake.contextLimits = { claudecode: 1, gemini: 1 };
  fake.editContexts = async () => assert.fail('A write agent can open its required files');
  fake.generate = async (provider, _cwd, _prompt, _schema, _signal, _onUsage, input) => {
    calls.push(provider);
    assert.equal(input.write, true);
    return editResult();
  };
  await editOn(job, role, '.', ['a.js'], controller.signal, { branch: 'work', message: 'test edit' });
  assert.deepEqual(calls, ['claudecode']);
  assert.equal(job.routing, undefined);
});

test('when every ready provider is screened out, call returns the original context error', async () => {
  const { job, controller, calls } = prepare();
  fake.contextLimits = { claudecode: 80_000, gemini: GEMINI_CLI_CONTEXT_LIMIT };
  await assert.rejects(call(job, role, '.', 'แก้โค้ด', 'ก'.repeat(30_000), editSchema, controller.signal), {
    code: 'RELAY_CONTEXT_TOO_LARGE',
    message: 'บริบทเกินขนาดที่ส่งให้ Gemini CLI ได้ (88000 ไบต์) ระบบจะลอง AI ตัวถัดไปที่พร้อมใช้'
  });
  assert.deepEqual(calls, []);
  assert.equal(job.routing.length, 1);
  assert.deepEqual(job.routing[0].ranking, []);
  assert.deepEqual(job.routing[0].attempts, []);
  const oversized = job.routing[0].skipped.filter(item => item.code === 'RELAY_CONTEXT_TOO_LARGE');
  assert.deepEqual(oversized.map(item => item.provider).sort(), ['claudecode', 'gemini']);
  assert.equal(job.monitor.stages[role].status, 'failed');
  assert.ok(!activities(job).includes('retry_scheduled'));
});

test('early context failures are recorded once even when another provider retries', async () => {
  const failure = Error('provider สำรองล้มเหลว');
  const { job, controller, calls } = prepare({ retries: 1, fallback: () => { throw failure; } });
  fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT };
  await assert.rejects(call(job, role, '.', 'แก้โค้ด', 'ก'.repeat(30_000), editSchema, controller.signal), failure);
  assert.deepEqual(calls, ['claudecode', 'claudecode']);
  assert.equal(job.routing.length, 2);
  assert.ok(job.routing.every(decision => decision.skipped.some(item => item.provider === 'gemini')));
  assert.deepEqual(store.providerStats(0).get('gemini:' + role), { n: 1, done: 0, avgMs: null });
});

test('auto selects Gemini for a small plan with quota', async () => {
  const { job, controller, calls } = prepare();
  delete job.pinned;
  fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT };
  fake.generate = async (provider, _cwd, _prompt, _schema, _signal, onUsage) => {
    calls.push(provider);
    onUsage();
    return { ...success };
  };
  await call(job, 'plan', '.', 'วางแผน', '{}', {}, controller.signal);
  assert.deepEqual(calls, ['gemini']);
  assert.equal(job.routing[0].chosen, 'gemini');
  assert.ok(job.routing[0].ranking[0].facts.remaining > job.settings.reserve.gemini);
});

test('review routes by diff bytes and preserves the CLI path that can trim a large diff', async t => {
  const { job, controller, calls } = prepare();
  workers.set(job.id, { job });
  t.after(() => workers.delete(job.id));
  fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT };
  fake.generate = async (provider, _cwd, _prompt, _schema, _signal, onUsage, input) => {
    calls.push(provider);
    assert.equal(JSON.parse(input.context).diff, fake.diff);
    onUsage();
    return { ...success, findings: [] };
  };
  fake.diff = 'ก'.repeat(100);
  await reviewIntegrated(job, '.', controller.signal);
  fake.diff = 'ก'.repeat(30_000);
  await reviewIntegrated(job, '.', controller.signal);
  const [small, large] = job.routing;
  assert.equal(small.diffBytes, 300);
  assert.equal(large.diffBytes, 90_000);
  assert.equal(geminiFit(small), 0.95);
  assert.equal(geminiFit(large), 0.65);
  assert.deepEqual(calls, ['gemini', 'claudecode']);
});

test('the subtask checker passes action and diff bytes to auto routing after a preferred edit', async () => {
  const { job, controller, calls } = prepare();
  job.plan = { complexity: 'medium' };
  job.settings.team.parallel = 1;
  job.settings.agentEdits = false;
  fake.contextLimits = { gemini: GEMINI_CLI_CONTEXT_LIMIT };
  fake.tip = 'tip';
  fake.diff = 'ก'.repeat(100);
  fake.generate = async (provider, _cwd, _prompt, schema, _signal, onUsage, input) => {
    calls.push(provider);
    onUsage();
    if (schema === editSchema) return { ...editResult(), status: 'done' };
    assert.equal(JSON.parse(input.context).diff, fake.diff);
    return { ...success, verdict: 'pass', problems: [] };
  };
  await runTeam(job, role, '.', 'work', ['a.js'], controller.signal,
    [{ title: 'Subtask', goal: 'Change a.js', files: ['a.js'], acceptance: 'Change applied', prefer: 'claudecode', dependsOn: [] }]);
  const [edit, check] = job.routing;
  assert.deepEqual(calls, ['claudecode', 'gemini']);
  assert.equal(edit.pinned, 'claudecode');
  assert.equal(check.action, 'check_subtask');
  assert.equal(check.diffBytes, 300);
  assert.equal(geminiFit(check), 1);
});

test('execution passes the model for each role and logs rejected models before saving the actual model', async () => {
  const { job, controller } = prepare({ mode: 'fixed', retries: 0 });
  for (const key of ['plan', 'backend', 'frontend', 'review']) job.settings.routes[key] = ['claudecode', ''];
  delete job.pinned;
  job.settings.agentEdits = false;
  job.settings.models = { claudecode: { default: 'ai-default', plan: 'planner-model', implement: 'implementer-model', check: 'checker-model' } };

  const calls = [];
  fake.generate = async (provider, _cwd, _prompt, _schema, _signal, _onUsage, options) => {
    assert.equal(provider, 'claudecode');
    calls.push(options.model);
    if (options.model === 'checker-model') await options.beforeModelRetry(options.model, true);
    return { summary: 'finished', [USAGE]: { model: options.model === 'checker-model' ? 'actual-fallback' : options.model } };
  };
  for (const [role, options] of [
    ['plan', {}],
    ['backend', { edit: true, action: 'subtask' }],
    ['frontend', { edit: true, action: 'fix_review' }],
    ['review', { quiet: true, action: 'check_subtask' }],
    ['review', {}]
  ]) {
    await call(job, role, '.', 'ทำงาน', '{}', {}, controller.signal, null, options);
  }

  assert.deepEqual(calls, ['planner-model', 'implementer-model', 'implementer-model', 'checker-model', 'ai-default']);
  const warnings = store.load().jobs.find(item => item.id === job.id).events.filter(event => event.title === 'เตือนเรื่องโมเดล');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].provider, 'claudecode');
  assert.match(warnings[0].detail, /Claude Code.*check.*checker-model.*อัตโนมัติ/);
  assert.deepEqual(Array.from(store.steps(job.id), ({ role, action, model, status }) => [role, action, model, status]), [
    ['plan', 'plan', 'planner-model', 'done'],
    ['backend', 'subtask', 'implementer-model', 'done'],
    ['frontend', 'fix_review', 'implementer-model', 'done'],
    ['review', 'check_subtask', 'actual-fallback', 'done'],
    ['review', 'review', 'ai-default', 'done']
  ]);
});
