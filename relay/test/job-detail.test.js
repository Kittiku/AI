import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { evaluateAcceptance } from '../server/cards.js';
import { PreviousAttemptMeta, PreviousAttemptNotice } from '../src/JobPreviousAttempt.js';
import { fixture, mock, repo, request, server, USAGE } from './job-detail-fixture.js';

const plan = { backend: 'Update the text', frontend: 'none', backendFiles: ['current.txt'], frontendFiles: [],
  contract: '', acceptance: 'Updated text', complexity: 'simple' };
const change = { status: 'done', summary: 'Updated text', files: [{ path: 'current.txt', content: 'new\n' }], edits: [] };
const pass = { summary: 'Passed', findings: [] };
const backendFinding = { owner: 'backend', detail: 'Update current.txt' };
const frontendFinding = { owner: 'frontend', detail: 'Update copy in the interface' };
const monitorPath = '/api/jobs/:id/monitor';
const withoutTime = history => history.map(({ at, ...round }) => {
  assert.ok(Number.isInteger(at) && at > 0);
  return round;
});

async function startJob(type = 'feature') {
  const { statusCode, body } = await request('POST', '/api/jobs', { title: 'Job detail', prompt: 'Update text', repo, type });
  assert.equal(statusCode, 201, body.error);
  assert.deepEqual(body.reviewHistory, []);
  assert.deepEqual(body.manualChecks, {});
  assert.equal(body.diffStat, null);
  await server.drain();
  return body.id;
}

async function assertSavedDetails(id) {
  const { body: state } = await request('GET', '/api/state');
  const { body: summary, statusCode } = await request('GET', '/api/jobs/:id/summary', undefined, id);
  assert.equal(statusCode, 200);
  const publicJob = state.jobs.find(job => job.id === id);
  const saved = server.store.load().jobs.find(job => job.id === id);
  for (const key of ['reviewHistory', 'diffStat', 'review']) {
    assert.deepEqual(summary[key], publicJob[key], key + ' matches /api/state');
    assert.deepEqual(summary[key], saved[key], key + ' is saved in SQLite');
  }
  return summary;
}

test('records all integrated reviews and attributes automated fixes to the rounds with findings', async () => {
  const newFinding = { owner: 'backend', detail: 'Preserve the trailing newline in current.txt' };
  const reviews = [
    { summary: 'Two issues', findings: [backendFinding, frontendFinding] },
    { summary: 'One new issue', findings: [newFinding] },
    pass
  ];
  fixture.numstat = ['3\t1\t', 'old.txt', 'current.txt', '-\t-\ticon.bin', ''].join('\0');
  mock.respond = ({ kind }) => kind === 'plan' ? plan : kind === 'review' ? reviews.shift() : change;

  const id = await startJob();
  const summary = await assertSavedDetails(id);
  assert.equal(summary.status, 'complete', summary.error);
  assert.deepEqual(reviews, []);
  assert.deepEqual(withoutTime(summary.reviewHistory), [
    { round: 1, trigger: 'initial', provider: 'codex', ok: false, userNote: null, summary: 'Two issues',
      findings: [backendFinding, frontendFinding], fixedBy: [
        { role: 'backend', provider: 'claudecode' }, { role: 'frontend', provider: 'gemini' }
      ] },
    { round: 2, trigger: 'auto_fix', provider: 'codex', ok: false, userNote: null, summary: 'One new issue',
      findings: [newFinding], fixedBy: [{ role: 'backend', provider: 'claudecode' }] },
    { round: 3, trigger: 'auto_fix', provider: 'codex', ok: true, userNote: null, summary: 'Passed', findings: [], fixedBy: [] }
  ]);
  assert.deepEqual(summary.review, { ...pass, ok: true });
  assert.deepEqual(summary.diffStat, { files: 2, additions: 3, deletions: 1 });
  assert.equal(summary.diff, 'the patch');
  const { body: monitor } = await request('GET', monitorPath, undefined, id);
  assert.deepEqual(monitor.roundHistory.map(({ round, status, reason, findings }) => [round, status, reason, findings]), [
    [1, 'needs_review', null, [backendFinding, frontendFinding]],
    [2, 'needs_review', 'Two issues', [newFinding]],
    [3, 'complete', 'One new issue', []]
  ]);
});

test('the monitor retains previous rounds and more than 20 activities when a fix repeats stages', async () => {
  fixture.numstat = '';
  mock.respond = ({ kind }) => kind === 'plan' ? plan : kind === 'review' ? pass : {
    ...change, [USAGE]: { model: 'initial-model' }
  };
  const id = await startJob('bugfix');
  const { body: initial } = await request('GET', monitorPath, undefined, id);
  assert.ok(initial.activities.length > 0);
  assert.ok(initial.activities.every(activity => activity.round === 1));
  const backend = initial.roundHistory[0].steps.find(step => step.key === 'backend');
  assert.deepEqual(backend, {
    key: 'backend', role: 'backend', provider: 'claudecode', model: 'initial-model',
    status: 'done', startedAt: backend.startedAt, endedAt: backend.endedAt
  });
  assert.ok(backend.endedAt >= backend.startedAt);
  assert.ok(initial.activities.some(activity => activity.stageKey === 'backend' && activity.model === 'initial-model'));

  const editing = Promise.withResolvers();
  const release = Promise.withResolvers();
  const note = 'แก้ข้อความอธิบาย';
  mock.respond = async ({ kind }) => {
    if (kind === 'review') return pass;
    editing.resolve();
    await release.promise;
    return { ...change, [USAGE]: { model: 'fix-model' } };
  };
  assert.equal((await request('POST', '/api/jobs/:id/fix', { note }, id)).statusCode, 200);
  const running = server.drain();
  try {
    await Promise.race([editing.promise, running.then(() => assert.fail('Fix did not reach implementation'))]);
    const { body: snapshot } = await request('GET', '/api/monitor');
    const live = snapshot.activeJobs.find(job => job.id === id);
    assert.deepEqual(live.roundHistory[0], initial.roundHistory[0]);
    assert.equal(live.roundHistory[1].reason, note);
    assert.equal(live.roundHistory[1].endedAt, null);
    assert.equal(live.roundHistory[1].steps.find(step => step.key === 'backend').status, 'running');
  } finally {
    release.resolve();
    await running;
  }

  const { body: saved } = await request('GET', monitorPath, undefined, id);
  const { body: alias } = await request('GET', '/api/monitor/jobs/:id', undefined, id);
  assert.deepEqual(alias, saved);
  assert.ok(saved.activities.length > 20);
  assert.deepEqual(saved.activities.filter(activity => activity.round === 1), initial.activities);
  assert.ok(saved.activities.some(activity => activity.round === 2 && activity.stageKey === 'prepare'));
  assert.ok(saved.activities.every(activity => activity.round === 1 || activity.round === 2));
  assert.deepEqual(saved.roundHistory[0], initial.roundHistory[0]);
  assert.equal(saved.roundHistory[1].reason, note);
  assert.equal(saved.roundHistory[1].steps.find(step => step.key === 'backend').model, 'fix-model');
  const persisted = server.store.load().jobs.find(job => job.id === id);
  assert.deepEqual(persisted.monitor.activities, saved.activities);
});

test('legacy monitor activities and SQLite steps without a round belong to round one', async () => {
  const id = 'legacy-timeline';
  const startedAt = 1;
  const activity = { id: 'old-activity', at: startedAt, stageKey: 'backend', code: 'started', provider: 'codex' };
  const job = { id, repo, title: id, status: 'complete', createdAt: startedAt, events: [],
    monitor: { stages: {}, activities: [activity] } };
  server.state.jobs.push(job);
  server.save();

  const { body: monitor } = await request('GET', monitorPath, undefined, id);
  assert.deepEqual(monitor.activities, [{ ...activity, round: 1 }]);
  assert.deepEqual(monitor.roundHistory.map(({ round }) => round), [1]);
  const [backend] = monitor.roundHistory[0].steps;
  assert.equal(backend.startedAt, startedAt);
  assert.equal(backend.endedAt, 2);
  assert.equal(backend.model, 'legacy-model');
  assert.equal(backend.status, 'done');
  assert.equal(Object.hasOwn(activity, 'round'), false);
});

test('a manual fix keeps the note and successful fallback provider and reviews exactly once', async () => {
  fixture.numstat = '';
  mock.respond = ({ kind }) => kind === 'plan' ? plan : kind === 'review' ? pass : change;
  const id = await startJob('bugfix');
  assert.deepEqual((await assertSavedDetails(id)).diffStat, { files: 0, additions: 0, deletions: 0 });

  const note = 'เพิ่มข้อความอธิบาย';
  const actions = [];
  mock.respond = ({ kind, provider, context }) => {
    actions.push([kind, provider]);
    if (kind === 'review') return { summary: 'Still needs review', findings: [backendFinding] };
    assert.equal(kind, 'edit');
    assert.equal(context.userNote, note);
    if (provider === 'gemini') throw Error('Provider unavailable');
    return change;
  };
  fixture.numstat = '5\t2\tcurrent.txt\0';
  const { statusCode, body } = await request('POST', '/api/jobs/:id/fix', { note: '  ' + note + '  ', provider: 'gemini' }, id);
  assert.equal(statusCode, 200, body.error);
  await server.drain();

  const summary = await assertSavedDetails(id);
  assert.equal(summary.status, 'needs_review', summary.error);
  assert.deepEqual(actions, [['edit', 'gemini'], ['edit', 'claudecode'], ['review', 'codex']]);
  assert.equal(summary.reviewHistory.length, 2);
  assert.deepEqual(withoutTime(summary.reviewHistory).at(-1), {
    round: 2, trigger: 'manual_fix', provider: 'codex', ok: false, userNote: note,
    summary: 'Still needs review', findings: [backendFinding], fixedBy: [{ role: 'single', provider: 'claudecode' }]
  });
  assert.deepEqual(summary.diffStat, { files: 1, additions: 5, deletions: 2 });
  const { body: monitor } = await request('GET', monitorPath, undefined, id);
  assert.deepEqual(monitor.roundHistory[1].steps.filter(step => step.key === 'backend').map(step => [step.provider, step.status]),
    [['gemini', 'failed'], ['claudecode', 'done']]);
});

test('a legacy job exposes its existing review and can record a new manual review', async () => {
  const legacyReview = { summary: 'Legacy review', findings: ['Update current.txt'] };
  const legacy = {
    id: 'legacy-detail', repo, base: 'base', branch: 'relay/legacy-detail', title: 'Legacy job',
    prompt: 'Update text', plan, settings: structuredClone(server.state.settings), single: true,
    status: 'needs_review', branchKept: true, round: 0, review: legacyReview, events: [],
    stages: { backend: { status: 'done' } }, createdAt: 1, finishedAt: 2
  };
  server.state.jobs.push(legacy);
  server.save();
  const { body: state } = await request('GET', '/api/state');
  const { body: summary, statusCode } = await request('GET', '/api/jobs/:id/summary', undefined, legacy.id);
  assert.equal(statusCode, 200);
  for (const result of [state.jobs.find(job => job.id === legacy.id), summary]) {
    assert.deepEqual(result.review, legacyReview);
    assert.deepEqual(result.reviewHistory, []);
    assert.deepEqual(result.manualChecks, {});
    assert.equal(result.diffStat, null);
  }
  assert.deepEqual(summary.acceptance, []);
  assert.equal(summary.plan.acceptance, plan.acceptance);
  assert.equal(summary.diff, 'the patch');
  assert.equal(Object.hasOwn(server.store.load().jobs.find(job => job.id === legacy.id), 'reviewHistory'), false);

  mock.respond = ({ kind, context }) => {
    if (kind === 'review') return pass;
    assert.deepEqual(context.findings, [backendFinding]);
    return change;
  };
  assert.equal((await request('POST', '/api/jobs/:id/fix', {}, legacy.id)).statusCode, 200);
  await server.drain();
  const updated = await assertSavedDetails(legacy.id);
  assert.equal(updated.status, 'complete', updated.error);
  assert.deepEqual(withoutTime(updated.reviewHistory), [
    { round: 1, trigger: 'manual_fix', userNote: null, provider: 'codex', ok: true,
      summary: 'Passed', findings: [], fixedBy: [{ role: 'single', provider: 'claudecode' }] }
  ]);
  const { body: monitor } = await request('GET', monitorPath, undefined, legacy.id);
  assert.deepEqual(monitor.roundHistory.map(({ round, status, reason, findings }) => [round, status, reason, findings]), [
    [1, 'needs_review', null, legacyReview.findings],
    [2, 'complete', 'Legacy review', []]
  ]);
});

test('resuming a manual round keeps its attribution and skips fixes that already finished', async () => {
  fixture.numstat = '1\t0\tcurrent.txt\0';
  mock.respond = ({ kind }) => kind === 'plan' ? plan : kind === 'review' ? pass : change;
  const id = await startJob('bugfix');
  const note = 'เก็บหมายเหตุเมื่อเริ่มใหม่';
  let checkpoint;
  mock.respond = ({ kind }) => {
    if (kind === 'edit') return change;
    checkpoint ??= server.store.load().jobs.find(job => job.id === id);
    throw Error('Review was interrupted');
  };
  assert.equal((await request('POST', '/api/jobs/:id/fix', { note }, id)).statusCode, 200);
  await server.drain();
  assert.equal(checkpoint.status, 'running');
  assert.equal(checkpoint.reviewHistory.length, 1);
  assert.equal(checkpoint.fixRequest.note, note);
  assert.deepEqual(checkpoint.fixRequest.fixedBy, [{ role: 'single', provider: 'claudecode' }]);

  // Restore the persisted job as a queued resume, as boot recovery does for a running job.
  const index = server.state.jobs.findIndex(job => job.id === id);
  server.state.jobs[index] = { ...checkpoint, status: 'queued', resuming: true };
  server.store.closeOpenSteps();
  server.save();
  mock.respond = ({ kind }) => {
    assert.equal(kind, 'review');
    return pass;
  };
  await server.drain();

  const summary = await assertSavedDetails(id);
  assert.equal(summary.status, 'complete', summary.error);
  assert.deepEqual(withoutTime(summary.reviewHistory).map(({ round, trigger }) => [round, trigger]), [
    [1, 'initial'], [2, 'manual_fix']
  ]);
  assert.equal(summary.reviewHistory[1].userNote, note);
  assert.deepEqual(summary.reviewHistory[1].fixedBy, [{ role: 'single', provider: 'claudecode' }]);
});

test('command acceptance uses the last matching result after normalizing whitespace', () => {
  const commands = [' npm  test ', 'npm run  build', 'npm run lint', 'npm run format'];
  const job = {
    card: { acceptance: commands.map(command => ({ text: command.trim(), check: 'command', command })) },
    checks: [
      { label: 'npm test', code: 1 },
      { label: 'npm run build', code: 0 },
      { label: '  npm\ttest\n', code: 0 },
      { label: 'npm   run build', code: 2 },
      { label: 'npm run lint:all', code: 0 },
      { label: 'npm run format', code: null }
    ]
  };
  const results = evaluateAcceptance(job);
  assert.deepEqual(results[0], {
    index: 0, text: 'npm  test', check: 'command', command: ' npm  test ', status: 'passed', checked: false,
    matchedCheck: { command: '  npm\ttest\n', ok: true, exitCode: 0 }
  });
  assert.deepEqual(results.map(({ status, matchedCheck }) => [status, matchedCheck]), [
    ['passed', { command: '  npm\ttest\n', ok: true, exitCode: 0 }],
    ['failed', { command: 'npm   run build', ok: false, exitCode: 2 }],
    ['pending', null],
    ['skipped', { command: 'npm run format', ok: false, exitCode: null }]
  ]);
  assert.ok(evaluateAcceptance({ card: job.card }).every(item => item.status === 'pending'));
});

test('review acceptance uses the last review and manual acceptance uses the saved index', () => {
  const card = { acceptance: [
    { text: 'Check the result', check: 'review' },
    { text: 'Open the job', check: 'manual' },
    { text: 'Check the layout', check: 'manual' },
    { text: 'Review is the default' }
  ] };
  const statuses = job => evaluateAcceptance({ card, ...job }).map(({ status }) => status);
  assert.deepEqual(statuses({}), ['pending', 'pending', 'pending', 'pending']);
  assert.deepEqual(statuses({ review: { ok: true }, reviewHistory: [] }), ['passed', 'pending', 'pending', 'passed']);
  assert.deepEqual(statuses({ review: { ok: false } }), ['failed', 'pending', 'pending', 'failed']);
  assert.deepEqual(statuses({ review: { ok: true }, reviewHistory: [{ ok: false }, { ok: null }] }),
    ['pending', 'pending', 'pending', 'pending']);

  const [review, manual, unchecked, defaultReview] = evaluateAcceptance({
    card, review: { ok: true }, reviewHistory: [{ ok: true }, { ok: false }], manualChecks: { 1: true, 2: false }
  });
  assert.deepEqual(review, {
    index: 0, text: 'Check the result', check: 'review', command: null, status: 'failed', checked: false, matchedCheck: null
  });
  assert.deepEqual(manual, {
    index: 1, text: 'Open the job', check: 'manual', command: null, status: 'passed', checked: true, matchedCheck: null
  });
  assert.equal(unchecked.checked, false);
  assert.equal(unchecked.status, 'pending');
  assert.equal(defaultReview.check, 'review');
  assert.equal(defaultReview.status, 'failed');
});

const acceptancePath = '/api/jobs/:id/acceptance';
function seedAcceptanceJob(id, card) {
  server.state.jobs.push({
    id, repo, title: 'Acceptance fixture', status: 'complete', createdAt: Date.now(), events: [], card,
    plan, review: { ...pass, ok: true }, checks: [{ label: 'npm test', code: 0 }]
  });
  server.save();
}

test('PATCH acceptance saves checked and unchecked values to SQLite and returns the evaluated criteria', async () => {
  const id = 'acceptance-detail';
  seedAcceptanceJob(id, { acceptance: [
    { text: 'Run the tests', check: 'command', command: 'npm  test' },
    { text: 'Review the result', check: 'review' },
    { text: 'Open the job', check: 'manual' },
    { text: 'Check the layout', check: 'manual' }
  ] });

  for (const { index, checked, manualChecks } of [
    { index: 2, checked: true, manualChecks: { 2: true } },
    { index: 3, checked: true, manualChecks: { 2: true, 3: true } },
    { index: 2, checked: false, manualChecks: { 2: false, 3: true } }
  ]) {
    const { statusCode, body } = await request('PATCH', acceptancePath, { index, checked }, id);
    assert.equal(statusCode, 200, body.error);
    assert.equal(body.ok, true);
    assert.equal(body.id, id);
    assert.deepEqual(body.manualChecks, manualChecks);
    assert.equal(body.acceptance[index].checked, checked);
    assert.equal(body.acceptance[index].status, checked ? 'passed' : 'pending');

    const saved = server.store.load().jobs.find(job => job.id === id);
    assert.deepEqual(saved.manualChecks, manualChecks);
    const { body: state } = await request('GET', '/api/state');
    assert.deepEqual(state.jobs.find(job => job.id === id).manualChecks, manualChecks);
    const { body: summary, statusCode: summaryStatus } = await request('GET', '/api/jobs/:id/summary', undefined, id);
    assert.equal(summaryStatus, 200);
    assert.deepEqual(summary.manualChecks, manualChecks);
    assert.deepEqual(summary.acceptance, body.acceptance);
    assert.deepEqual(summary.acceptance.slice(0, 2).map(item => item.status), ['passed', 'passed']);
  }
});

test('PATCH acceptance rejects unknown jobs, invalid indices, non-manual criteria and non-boolean values', async () => {
  const id = 'acceptance-validation';
  seedAcceptanceJob(id, { acceptance: [
    { text: 'Open the job', check: 'manual' },
    { text: 'Review the result', check: 'review' },
    { text: 'Run the tests', check: 'command', command: 'npm test' }
  ] });
  seedAcceptanceJob('acceptance-no-card');

  for (const [jobId, body, status, error] of [
    ['missing-job', { index: 0, checked: true }, 404, /ไม่พบงาน/],
    [id, { index: 1, checked: true }, 400, /manual/],
    [id, { index: 2, checked: true }, 400, /manual/],
    ...[-1, 3, 0.5, '0', undefined].map(index => [id, { index, checked: true }, 400, /index/]),
    ...['true', 1, null, undefined].map(checked => [id, { index: 0, checked }, 400, /checked/]),
    ['acceptance-no-card', { index: 0, checked: true }, 400, /index/]
  ]) {
    const response = await request('PATCH', acceptancePath, body, jobId);
    assert.equal(response.statusCode, status);
    assert.match(response.body.error, error);
  }
  assert.deepEqual((await request('GET', '/api/jobs/:id/summary', undefined, id)).body.manualChecks, {});
  assert.equal(server.store.load().jobs.find(job => job.id === id).manualChecks, undefined);
});

async function queueJob(title) {
  const response = await request('POST', '/api/jobs', { title, prompt: title, repo, type: 'bugfix' });
  assert.equal(response.statusCode, 201, response.body.error);
  return response.body.id;
}

const jobsPath = '/api/jobs/:id/cancel';
const currentJob = id => server.state.jobs.find(job => job.id === id);
const distinctPlan = file => ({ ...plan, backendFiles: [file] });
const noChange = { status: 'no_work', summary: 'No edits needed', files: [], edits: [] };
const jobName = prompt => prompt.split('\nUSER TASK\n').at(-1);

function hold() {
  const { promise, resolve } = Promise.withResolvers();
  return {
    release: resolve,
    async wait(signal) {
      signal.throwIfAborted();
      const stopped = Promise.withResolvers();
      const abort = () => stopped.reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      try { await Promise.race([promise, stopped.promise]); }
      finally { signal.removeEventListener('abort', abort); }
    }
  };
}

async function until(check, message) {
  const deadline = Date.now() + 2500;
  do {
    const value = await check();
    if (value) return value;
    await delay(5);
  } while (Date.now() < deadline);
  assert.fail(message);
}

async function waitForJob(id, status) {
  return until(() => {
    const job = currentJob(id);
    if (job.status === status) return job;
    assert.ok(!job.finishedAt, job.id + ' finished with ' + job.status + ': ' + (job.error ?? ''));
    return false;
  }, id + ' did not reach ' + status);
}

test('plans during review, lets disjoint jobs overlap, and waits on overlapping files until the owner stops', async t => {
  const previous = server.state.settings.concurrency;
  server.state.settings.concurrency = { ...previous, maxJobs: 2 };
  const review = hold();
  const edit = hold();
  const entered = new Map();
  t.after(() => {
    review.release();
    edit.release();
    server.state.settings.concurrency = previous;
  });
  mock.respond = async ({ kind, prompt, signal }) => {
    const name = jobName(prompt);
    entered.set(name + '/' + kind, signal);
    if (kind === 'plan') {
      return distinctPlan({ owner: 'src/shared.txt', overlap: './SRC\\shared.txt', disjoint: 'src/other.txt' }[name]);
    }
    if (kind === 'review' && name === 'owner') await review.wait(signal);
    if (kind === 'edit' && name === 'disjoint') await edit.wait(signal);
    return kind === 'review' ? pass : noChange;
  };

  const owner = await queueJob('owner');
  await until(() => entered.has('owner/review'), 'owner did not reach review');
  const overlap = await queueJob('overlap');
  const disjoint = await queueJob('disjoint');
  await until(() => entered.has('disjoint/edit'), 'disjoint job did not reach implementation while owner was reviewing');
  const { body: state } = await request('GET', '/api/state');
  const { body: monitor } = await request('GET', '/api/monitor');
  for (const activeJobs of [state.activeJobs, monitor.activeJobs]) {
    assert.deepEqual(activeJobs.map(job => job.id), [owner, disjoint]);
  }
  for (const jobs of [state.jobs, monitor.queuedJobs]) {
    const parked = jobs.find(job => job.id === overlap);
    assert.equal(parked.status, 'queued');
    assert.equal(parked.waitReason, 'file_conflict');
    assert.equal(parked.conflictingJobId, owner);
    assert.deepEqual(parked.conflictingFiles, ['src/shared.txt']);
  }
  assert.ok(entered.has('overlap/plan'));
  assert.equal(entered.has('overlap/edit'), false);
  assert.equal((await request('POST', jobsPath, {}, owner)).body.status, 'stopping');
  await waitForJob(owner, 'cancelled');
  await waitForJob(overlap, 'complete');
  assert.equal(entered.get('disjoint/edit').aborted, false);
  assert.equal(currentJob(disjoint).status, 'running');
  edit.release();
  await waitForJob(disjoint, 'complete');
});

test('two jobs with disjoint approved plans can both implement up to maxJobs', async t => {
  const previous = server.state.settings.concurrency;
  server.state.settings.concurrency = { ...previous, maxJobs: 2, planAhead: false };
  const edit = hold();
  t.after(() => {
    edit.release();
    server.state.settings.concurrency = previous;
  });
  const editing = new Set();
  mock.respond = async ({ kind, prompt, signal }) => {
    if (kind === 'review') return pass;
    assert.equal(kind, 'edit');
    const name = jobName(prompt);
    editing.add(name);
    await edit.wait(signal);
    return { ...change, files: [{ path: name + '.txt', content: name }] };
  };
  const a = await queueJob('writer-a');
  currentJob(a).plan = distinctPlan('writer-a.txt');
  currentJob(a).settings.models = { claudecode: { implement: 'model-a' } };
  const b = await queueJob('writer-b');
  currentJob(b).plan = distinctPlan('writer-b.txt');
  currentJob(b).settings.models = { claudecode: { implement: 'model-b' } };
  await until(() => editing.size === 2, 'both jobs did not reach implementation');
  assert.equal(currentJob(a).stages.backend.status, 'running');
  assert.equal(currentJob(b).stages.backend.status, 'running');
  const { body: snapshot } = await request('GET', '/api/monitor');
  for (const [id, model] of [[a, 'model-a'], [b, 'model-b']]) {
    const job = snapshot.activeJobs.find(job => job.id === id);
    const steps = job.roundHistory[0].steps.filter(step => step.key === 'backend');
    assert.deepEqual(steps.map(step => [step.status, step.model]), [['running', model]]);
    assert.ok(job.activities.every(activity => activity.round === 1));
  }
  edit.release();
  await Promise.all([waitForJob(a, 'complete'), waitForJob(b, 'complete')]);
});

test('default concurrency keeps the next job from even planning until the running job finishes', async t => {
  assert.equal(server.state.settings.concurrency.maxJobs, 1);
  const review = hold();
  t.after(review.release);
  const phases = [];
  mock.respond = async ({ kind, prompt, signal }) => {
    const name = jobName(prompt);
    phases.push(name + '/' + kind);
    if (kind === 'review' && name === 'serial-first') await review.wait(signal);
    return kind === 'plan' ? distinctPlan(name + '.txt') : kind === 'review' ? pass : noChange;
  };
  const first = await queueJob('serial-first');
  await until(() => phases.includes('serial-first/review'), 'first job did not reach review');
  const next = await queueJob('serial-next');
  await until(async () => (await request('GET', '/api/state')).body.jobs
    .some(job => job.id === next && job.waitReason === 'max_concurrency'), 'next job did not report the cap');
  assert.equal(phases.includes('serial-next/plan'), false);
  assert.equal(currentJob(first).status, 'running');
  review.release();
  await waitForJob(next, 'complete');
  assert.equal(currentJob(first).status, 'complete');
});

test('a provider cap queues the chosen AI and cancelling its waiter does not stop the running call', async t => {
  const previous = server.state.settings;
  const updated = structuredClone(previous);
  updated.concurrency = { ...updated.concurrency, maxJobs: 2, perProvider: { claudecode: 1 } };
  updated.routes.review = ['claudecode', 'codex'];
  assert.deepEqual((await request('PUT', '/api/settings', updated)).body.concurrency, updated.concurrency);
  const review = hold();
  const reviewStarted = Promise.withResolvers();
  let ownerRun;
  t.after(async () => {
    review.release();
    try { await ownerRun; }
    finally { server.state.settings = previous; }
  });
  const calls = [];
  mock.respond = async ({ kind, prompt, provider, signal }) => {
    const name = jobName(prompt);
    calls.push([name, kind, provider]);
    if (name === 'provider-owner' && kind === 'review') {
      reviewStarted.resolve({ provider, signal });
      await review.wait(signal);
    }
    return kind === 'plan' ? distinctPlan(name + '.txt') : kind === 'review' ? pass : noChange;
  };
  const first = await queueJob('provider-owner');
  ownerRun = server.drain();
  const { provider: ownerProvider, signal: ownerSignal } = await Promise.race([
    reviewStarted.promise,
    ownerRun.then(() => {
      const { status, error } = currentJob(first);
      assert.fail('provider owner did not reach review (status: ' + status + (error ? ', error: ' + error : '') + ')');
    })
  ]);
  assert.equal(ownerProvider, 'claudecode');
  const second = await queueJob('provider-waiter');
  await until(async () => (await request('GET', '/api/state')).body.activeJobs
    .some(job => job.id === second && job.waitReason === 'provider_limit' && job.waitingProvider === 'claudecode'),
  'provider wait reason did not appear');
  assert.equal(calls.some(([name]) => name === 'provider-waiter'), false);
  assert.equal((await request('POST', jobsPath, {}, second)).body.status, 'stopping');
  await waitForJob(second, 'cancelled');
  assert.equal(ownerSignal.aborted, false);

  const third = await queueJob('provider-next');
  await until(async () => (await request('GET', '/api/monitor')).body.activeJobs
    .some(job => job.id === third && job.waitReason === 'provider_limit'), 'next call did not wait for the same AI');
  review.release();
  await waitForJob(first, 'complete');
  await waitForJob(third, 'complete');
  assert.deepEqual(calls.find(([name]) => name === 'provider-next'), ['provider-next', 'plan', 'claudecode']);
});

test('settings validate concurrency and preserve it for clients that omit the field', async t => {
  const previous = server.state.settings;
  t.after(() => { server.state.settings = previous; });
  const settings = structuredClone(previous);
  settings.concurrency = { maxJobs: 4, planAhead: false, perProvider: { codex: 2 } };
  assert.deepEqual((await request('PUT', '/api/settings', settings)).body.concurrency, settings.concurrency);
  assert.deepEqual(server.store.load().settings.concurrency, settings.concurrency);
  const { concurrency, ...legacy } = settings;
  assert.deepEqual((await request('PUT', '/api/settings', legacy)).body.concurrency, concurrency);
  for (const invalid of [null, { maxJobs: 0 }, { maxJobs: 5 }, { maxJobs: 1.5 }, { planAhead: 'true' },
    { perProvider: null }, { perProvider: { codex: 0 } }, { perProvider: { unknown: 1 } }]) {
    await assert.rejects(request('PUT', '/api/settings', { ...legacy, concurrency: invalid }));
  }
  assert.deepEqual(server.store.load().settings.concurrency, concurrency);
});

test('startup recovers each persisted running or parked job and keeps an interrupted stop cancelled', async () => {
  const previous = structuredClone(server.state.settings);
  const savedJobs = [
    ['recovery-running', 'running'],
    ['recovery-approval', 'waiting_approval'],
    ['recovery-parked', 'queued'],
    ['recovery-stopping', 'stopping']
  ].map(([id, status]) => ({
    id, status, repo, base: 'base', branch: 'relay/' + id, title: id, prompt: id,
    plan: distinctPlan(id + '.txt'), events: [], settings: structuredClone(previous), single: true,
    resuming: status === 'queued',
    ...(status === 'waiting_approval' ? { approvalGates: ['after_plan'], approval: { kind: 'plan', requestedAt: 1 } } : {}),
    createdAt: Date.now()
  }));
  delete server.state.settings.concurrency;
  for (const job of savedJobs) delete job.settings.concurrency;
  server.state.jobs.push(...savedJobs);
  server.save();
  for (const job of savedJobs.slice(0, 2)) {
    server.store.startStep({ jobId: job.id, role: 'plan', provider: 'claudecode' });
  }

  server.initializeState();
  assert.deepEqual(server.state.settings.concurrency, { maxJobs: 1, planAhead: true, perProvider: {} });
  assert.deepEqual(server.store.load().settings.concurrency, server.state.settings.concurrency);
  for (const { id } of savedJobs.slice(0, 2)) {
    const job = currentJob(id);
    assert.equal(job.status, 'queued');
    assert.equal(job.resuming, true);
    assert.equal(job.restarts, 1);
    assert.ok(!job.approval);
    assert.equal(server.store.steps(id).at(-1).status, 'interrupted');
  }
  assert.equal(currentJob('recovery-parked').restarts, undefined);
  assert.equal(currentJob('recovery-stopping').status, 'cancelled');
  mock.respond = ({ kind }) => {
    assert.notEqual(kind, 'plan', 'recovered jobs must reuse existing plans');
    return kind === 'review' ? pass : noChange;
  };
  await server.drain();
  const pending = await waitForJob('recovery-approval', 'waiting_approval');
  assert.notEqual(pending.approval.requestedAt, 1);
  const approved = await request('POST', '/api/jobs/:id/approve', { decision: 'approve' }, pending.id);
  assert.deepEqual(approved.body, { ok: true, id: pending.id, status: 'running' });
  for (const { id } of savedJobs.slice(0, 3)) await waitForJob(id, 'complete');
});

test('shows a shortened error only when continuing a stopped job', () => {
  const notice = fromJob => renderToStaticMarkup(createElement(PreviousAttemptNotice, { fromJob }));
  for (const status of ['failed', 'cancelled', 'interrupted']) {
    assert.match(notice({ id: 'old', status, error: '  Tests failed\n on retry  ' }), /ส่งสาเหตุจากงานเดิม.*Tests failed on retry/);
  }
  for (const status of ['complete', 'needs_review', 'running']) {
    assert.equal(notice({ id: 'old', status, error: 'Ignored' }), '');
  }
  assert.equal(notice({ status: 'failed', error: 'Rerun without a source ID' }), '');
  assert.equal(notice(undefined), '');
  assert.match(notice({ id: 'old', status: 'cancelled' }), /ส่งสาเหตุจากงานเดิม/);
  assert.match(notice({ id: 'old', status: 'failed', error: 'x'.repeat(158) + '🚫ABC' }), /x{158}🚫…<\/p>/);
});

test('shows a collapsed disclosure with the previous status, error, subtasks and findings', () => {
  const detail = job => renderToStaticMarkup(createElement(PreviousAttemptMeta, { job }));
  assert.equal(detail({}), '');
  assert.equal(detail({ resumedFrom: 'old' }), '<span>ทำต่อจากงานเดิม</span>');

  const previousAttempt = {
    jobId: 'old', status: 'failed', error: 'Failed after one retry',
    failedSubtasks: [
      { role: 'backend', id: 2, title: 'Validate changes', status: 'warning', check: 'Check the exit code' },
      { role: 'frontend', id: 'ui', title: 'Verify the button', status: 'failed', check: 'Missing label' }
    ],
    findings: ['Preserve the existing <button> behavior']
  };
  const html = detail({ previousAttempt });
  assert.match(html, /<span>ทำต่อจากงานเดิม<\/span><details class="previous-attempt"><summary>ข้อมูลจากรอบก่อน<\/summary>/);
  assert.match(html, /สถานะงานเดิม · งานติดขัด/);
  assert.match(html, /Failed after one retry/);
  assert.match(html, /งานย่อยที่ไม่ผ่าน/);
  assert.match(html, /Backend #2 · Validate changes<\/strong> · ตรวจเพิ่ม/);
  assert.match(html, /Check the exit code/);
  assert.match(html, /Frontend #ui · Verify the button<\/strong> · ล้มเหลว/);
  assert.match(html, /Missing label/);
  assert.match(html, /ข้อสังเกตจากรีวิว/);
  assert.match(html, /Preserve the existing &lt;button&gt; behavior/);
  assert.doesNotMatch(detail({ previousAttempt: { status: 'interrupted' } }), /งานย่อยที่ไม่ผ่าน|ข้อสังเกตจากรีวิว/);
});
