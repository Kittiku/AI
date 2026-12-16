import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPipeline } from '../src/pipelineHelpers.js';
import { buildPreviousAttempt, formatPreviousAttempt } from '../server/previousAttempt.js';

const failedJob = (extra = {}) => ({
  id: 'old', status: 'failed', error: 'e'.repeat(900),
  team: { backend: Array.from({ length: 14 }, (_, i) => ({ id: i + 1, title: 't' + i, status: i % 2 ? 'warning' : 'failed', check: 'c'.repeat(50) })).concat([{ id: 99, title: 'ok', status: 'done', check: '' }]), frontend: [] },
  review: { findings: Array.from({ length: 14 }, (_, i) => 'finding ' + i) },
  previousAttempt: { jobId: 'older', status: 'failed', error: 'x', failedSubtasks: [], findings: [] },
  ...extra
});

test('previousAttempt is built for failed, cancelled and interrupted jobs only', () => {
  for (const status of ['failed', 'cancelled', 'interrupted']) {
    const attempt = buildPreviousAttempt(failedJob({ status }));
    assert.equal(attempt.jobId, 'old');
    assert.equal(attempt.status, status);
    assert.ok(attempt.error.length && attempt.failedSubtasks.length && attempt.findings.length);
    assert.deepEqual(Object.keys(attempt.failedSubtasks[0]).sort(), ['check', 'id', 'role', 'status', 'title']);
  }
  for (const status of ['complete', 'needs_review', 'running']) assert.equal(buildPreviousAttempt(failedJob({ status })), undefined);
  assert.equal(buildPreviousAttempt(undefined), undefined);
  assert.equal(buildPreviousAttempt(null), undefined);
});

test('previousAttempt is truncated and not chained', () => {
  const attempt = buildPreviousAttempt(failedJob());
  assert.ok(attempt.error.length <= 600);
  assert.equal(attempt.failedSubtasks.length, 10);
  assert.ok(attempt.failedSubtasks.every(item => ['warning', 'failed'].includes(item.status)));
  assert.equal(attempt.findings.length, 10);
  assert.equal(attempt.jobId, 'old');
  assert.equal('previousAttempt' in attempt, false);
  assert.ok(!JSON.stringify(attempt).includes('older'));
});

test('formatPreviousAttempt returns a capped PREVIOUS ATTEMPT heading', () => {
  assert.equal(formatPreviousAttempt(undefined), '');
  const text = formatPreviousAttempt(buildPreviousAttempt(failedJob()));
  assert.ok(text.startsWith('PREVIOUS ATTEMPT'));
  assert.match(text, /Avoid repeating/);
  assert.ok(text.length <= 3000);
  const huge = formatPreviousAttempt({ jobId: 'x', status: 'failed', error: 'e'.repeat(5000), failedSubtasks: [], findings: Array(10).fill('f'.repeat(1000)) });
  assert.ok(huge.length <= 3000);
});

const keys = ['prepare', 'plan', 'backend', 'frontend', 'integrate', 'checks', 'review', 'delivery'];

function monitor(statuses = {}, extra = {}, rounds = {}) {
  const single = Boolean(extra.single);
  return {
    id: 'j', status: 'running', single, approval: null, activities: [],
    stages: keys.filter(key => !(single && key === 'frontend')).map(key => ({
      key, status: statuses[key] || 'pending', provider: statuses[key] ? 'codex' : null, round: rounds[key] ?? 0, action: null
    })),
    ...extra
  };
}
const done = { prepare: 'done', plan: 'done', backend: 'done', frontend: 'done', integrate: 'done', checks: 'done' };
const backendFinding = { owner: 'backend', detail: 'a' };
const frontendFinding = { owner: 'frontend', detail: 'b' };
const rejectedReview = findings => ({ ok: false, summary: 's', findings });
const byKey = (pipeline, key) => pipeline.nodes.find(node => node.key === key);
const backEdge = (lane, count, dimmed, findingCount, reviewRound) => ({
  lane, side: lane === 'backend' ? 'above' : 'below', count, dimmed, findingCount, reviewRound
});

test('parallel work shows both lanes running with flowing edges and one summary sentence', () => {
  const pipeline = buildPipeline({ monitorJob: monitor({ prepare: 'done', plan: 'done', backend: 'running', frontend: 'running' }), job: {} });
  assert.equal(byKey(pipeline, 'backend').status, 'running');
  assert.equal(byKey(pipeline, 'frontend').status, 'running');
  assert.equal(byKey(pipeline, 'integrate').status, 'pending');
  assert.deepEqual(pipeline.edges.filter(edge => edge.flowing).map(edge => edge.to).sort(), ['backend', 'frontend']);
  assert.ok(pipeline.edges.some(edge => edge.from === 'frontend' && edge.to === 'integrate'));
  assert.match(pipeline.summary.text, /พร้อมกัน/);
  assert.equal(pipeline.summary.action, null);
  assert.deepEqual(pipeline.backEdges, []);
  assert.equal(pipeline.frozen, false);
  assert.ok(pipeline.nodes.every(node => node.statusText));
});

test('a review that sends back only backend marks later steps redo and keeps frontend done', () => {
  const job = { status: 'running', reviewHistory: [rejectedReview([backendFinding])], settings: { maxRounds: 3 } };
  const pipeline = buildPipeline({ monitorJob: monitor({ ...done, review: 'done', delivery: 'pending' }), job });
  assert.equal(byKey(pipeline, 'backend').status, 'redo');
  assert.equal(byKey(pipeline, 'frontend').status, 'done');
  for (const key of ['integrate', 'checks', 'review', 'delivery']) assert.equal(byKey(pipeline, key).status, 'redo');
  assert.equal(byKey(pipeline, 'review').statusText, 'รอทำซ้ำ');
  assert.deepEqual(pipeline.backEdges, [
    backEdge('backend', 1, false, 1, 1)
  ]);
  assert.match(pipeline.summary.text, /Backend/);
});

test('sending both sides back creates an arc above and below, repeat counts accumulate and old arcs dim', () => {
  const both = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }),
    job: { status: 'running', reviewHistory: [rejectedReview([backendFinding]), rejectedReview([backendFinding, frontendFinding])], settings: { maxRounds: 5 } }
  });
  assert.deepEqual(both.backEdges, [
    backEdge('backend', 2, false, 1, 2),
    backEdge('frontend', 1, false, 1, 2)
  ]);
  assert.equal(byKey(both, 'backend').status, 'redo');
  assert.equal(byKey(both, 'frontend').status, 'redo');

  const passed = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done', delivery: 'done' }),
    job: { status: 'running', reviewHistory: [rejectedReview([frontendFinding]), { ok: true, findings: [] }], settings: { maxRounds: 5 } }
  });
  assert.deepEqual(passed.backEdges, [backEdge('frontend', 1, true, 1, 1)]);
  assert.equal(byKey(passed, 'delivery').status, 'done');
});

test('the monitor supplies new review findings before state catches up, then dims each completed lane', () => {
  const findings = [backendFinding, { owner: 'backend', detail: 'another issue' }, frontendFinding];
  const roundHistory = [
    { round: 1, status: 'needs_review', findings },
    { round: 2, status: 'running', findings: [] }
  ];
  const extra = { roundHistory };
  const job = { status: 'running', settings: { maxRounds: 2 }, reviewHistory: [] };
  const sentBack = buildPipeline({ monitorJob: monitor({ ...done, review: 'done' }, extra), job });
  assert.deepEqual(sentBack.backEdges, [backEdge('backend', 1, false, 2, 1), backEdge('frontend', 1, false, 1, 1)]);
  assert.equal(sentBack.reviewedRound, 1);
  assert.equal(byKey(sentBack, 'backend').status, 'redo');

  const fixingFrontend = monitor({ ...done, frontend: 'running', review: 'done' }, extra, { backend: 1, frontend: 1 });
  const stateCaughtUp = { ...job, reviewHistory: [{ ...rejectedReview(findings), round: 1 }] };
  for (const state of [job, stateCaughtUp]) {
    const pipeline = buildPipeline({ monitorJob: fixingFrontend, job: state });
    assert.equal(byKey(pipeline, 'backend').status, 'done');
    assert.equal(byKey(pipeline, 'frontend').status, 'running');
    assert.equal(byKey(pipeline, 'checks').status, 'redo');
    assert.deepEqual(pipeline.backEdges, [backEdge('backend', 1, true, 2, 1), backEdge('frontend', 1, false, 1, 1)]);
  }

  const checking = buildPipeline({
    monitorJob: monitor({ ...done, checks: 'running', review: 'done' }, extra, { backend: 1, frontend: 1, checks: 1 }), job
  });
  assert.ok(checking.backEdges.every(edge => edge.dimmed));
  assert.equal(byKey(checking, 'integrate').status, 'done');
  assert.equal(byKey(checking, 'review').status, 'redo');

  const reviewing = buildPipeline({
    monitorJob: monitor({ ...done, review: 'running' }, extra, { backend: 1, frontend: 1, checks: 1, review: 1 }), job
  });
  assert.equal(byKey(reviewing, 'checks').status, 'done');
  assert.equal(byKey(reviewing, 'review').status, 'running');

  const passed = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done', delivery: 'running' }, extra,
      { backend: 1, frontend: 1, checks: 1, review: 1, delivery: 1 }), job: stateCaughtUp
  });
  assert.equal(byKey(passed, 'review').status, 'done');
  assert.equal(byKey(passed, 'delivery').status, 'running');
  assert.ok(passed.backEdges.every(edge => edge.dimmed));
  assert.equal(passed.reviewedRound, 2);
});

test('a partial review is shown as waiting for the user, not as failed', () => {
  const pipeline = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }, { status: 'waiting_approval', approval: { kind: 'before_merge', requestedAt: 1 } }),
    job: { status: 'waiting_approval', review: { ok: false, partial: true, findings: [] } }
  });
  const review = byKey(pipeline, 'review');
  assert.equal(review.status, 'review_needed');
  assert.equal(review.statusText, 'รอคุณตรวจ');
  assert.ok(pipeline.nodes.every(node => node.status !== 'failed'));
  assert.deepEqual(pipeline.backEdges, []);
  assert.equal(pipeline.summary.action.kind, 'approval');
  assert.match(pipeline.summary.text, /รีวิวบางส่วน/);
});

test('a failed stage is failed and the summary says where', () => {
  const pipeline = buildPipeline({
    monitorJob: monitor({ prepare: 'done', plan: 'done', backend: 'failed', frontend: 'done' }, { status: 'failed' }),
    job: { error: 'พัง' }
  });
  assert.equal(byKey(pipeline, 'backend').status, 'failed');
  assert.equal(byKey(pipeline, 'backend').statusText, 'ล้มเหลว');
  assert.equal(pipeline.summary.tone, 'bad');
  assert.match(pipeline.summary.text, /Backend/);
  assert.equal(pipeline.edges.some(edge => edge.flowing), false);
});

test('a context-limited review with a failed review stage waits for the user on needs_review', () => {
  const partial = { ok: false, partial: true, findings: [] };
  const pipeline = buildPipeline({
    monitorJob: monitor({ ...done, review: 'failed', delivery: 'warning' }, { status: 'needs_review' }),
    job: { status: 'needs_review', round: 0, settings: { maxRounds: 0 }, review: partial, reviewHistory: [{ ...partial, round: 1 }] }
  });
  assert.equal(byKey(pipeline, 'review').status, 'review_needed');
  assert.equal(byKey(pipeline, 'review').statusText, 'รอคุณตรวจ');
  assert.match(pipeline.summary.text, /รอคุณตรวจ/);
  assert.equal(pipeline.summary.action.kind, 'details');
  assert.equal(pipeline.frozen, false);
  assert.deepEqual(pipeline.backEdges, []);
});

test('fix rounds used up freezes the pipeline and waits for the user', () => {
  const job = {
    status: 'needs_review', round: 2, settings: { maxRounds: 6 }, roundLimit: 2,
    reviewHistory: [{ ...rejectedReview([backendFinding]), round: 1 }]
  };
  const pipeline = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }, { status: 'needs_review' }, { review: 2 }), job, roundLimit: 5
  });
  assert.equal(pipeline.frozen, true);
  assert.equal(pipeline.edges.some(edge => edge.flowing), false);
  assert.equal(byKey(pipeline, 'review').status, 'review_needed');
  assert.ok(pipeline.nodes.every(node => node.status !== 'redo' && node.status !== 'running'));
  assert.deepEqual(pipeline.backEdges, [backEdge('backend', 1, true, 1, 3)]);
  assert.equal(pipeline.summary.tone, 'warn');
  assert.ok(pipeline.summary.action);
  assert.match(pipeline.summary.text, /2 รอบ/);

  const waitingForBudget = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }, { status: 'waiting_approval', approval: { kind: 'budget' },
      roundHistory: [{ round: 3, status: 'waiting_approval', findings: [backendFinding] }] }, { review: 2 }), job
  });
  assert.equal(waitingForBudget.frozen, false);
  assert.equal(waitingForBudget.summary.action.kind, 'approval');
});

test('a zero-round limit freezes at the initial review while a higher job limit takes precedence', () => {
  const result = rejectedReview([backendFinding]);
  const monitorJob = monitor({ ...done, review: 'done' }, { status: 'needs_review',
    roundHistory: [{ round: 1, status: 'needs_review', findings: result.findings }] });
  const job = { status: 'needs_review', round: 0, review: result, settings: { maxRounds: 0 } };
  const pipeline = buildPipeline({ monitorJob, job, roundLimit: 5 });
  assert.equal(pipeline.frozen, true);
  assert.match(pipeline.summary.text, /0 รอบ/);
  assert.equal(pipeline.summary.action.kind, 'details');
  assert.equal(buildPipeline({ monitorJob, job: { ...job, roundLimit: 1 } }).frozen, false);
});

test('a single-lane job has one work line, a back edge above, and no frontend node', () => {
  const pipeline = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }, { single: true }),
    job: { single: true, status: 'running', reviewHistory: [rejectedReview([{ owner: 'single', detail: 'x' }])], settings: { maxRounds: 3 } }
  });
  assert.equal(pipeline.single, true);
  assert.equal(pipeline.nodes.some(node => node.key === 'frontend'), false);
  assert.equal(byKey(pipeline, 'backend').label, 'ลงมือทำ');
  assert.equal(pipeline.edges.some(edge => edge.from === 'frontend' || edge.to === 'frontend'), false);
  assert.deepEqual(pipeline.backEdges, [backEdge('backend', 1, false, 1, 1)]);
});
