import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPipeline } from '../src/pipelineHelpers.js';

const keys = ['prepare', 'plan', 'backend', 'frontend', 'integrate', 'checks', 'review', 'delivery'];

function monitor(statuses = {}, extra = {}) {
  const single = Boolean(extra.single);
  return {
    id: 'j', status: 'running', single, approval: null, activities: [],
    stages: keys.filter(key => !(single && key === 'frontend')).map(key => ({
      key, status: statuses[key] || 'pending', provider: statuses[key] ? 'codex' : null, round: 0, action: null
    })),
    ...extra
  };
}
const done = { prepare: 'done', plan: 'done', backend: 'done', frontend: 'done', integrate: 'done', checks: 'done' };
const backendFinding = { owner: 'backend', detail: 'a' };
const frontendFinding = { owner: 'frontend', detail: 'b' };
const rejectedReview = findings => ({ ok: false, summary: 's', findings });
const byKey = (pipeline, key) => pipeline.nodes.find(node => node.key === key);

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
    { lane: 'backend', side: 'above', count: 1, dimmed: false }
  ]);
  assert.match(pipeline.summary.text, /Backend/);
});

test('sending both sides back creates an arc above and below, repeat counts accumulate and old arcs dim', () => {
  const both = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }),
    job: { status: 'running', reviewHistory: [rejectedReview([backendFinding]), rejectedReview([backendFinding, frontendFinding])], settings: { maxRounds: 5 } }
  });
  assert.deepEqual(both.backEdges, [
    { lane: 'backend', side: 'above', count: 2, dimmed: false },
    { lane: 'frontend', side: 'below', count: 1, dimmed: false }
  ]);
  assert.equal(byKey(both, 'backend').status, 'redo');
  assert.equal(byKey(both, 'frontend').status, 'redo');

  const passed = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done', delivery: 'done' }),
    job: { status: 'running', reviewHistory: [rejectedReview([frontendFinding]), { ok: true, findings: [] }], settings: { maxRounds: 5 } }
  });
  assert.deepEqual(passed.backEdges, [{ lane: 'frontend', side: 'below', count: 1, dimmed: true }]);
  assert.equal(byKey(passed, 'delivery').status, 'done');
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

test('fix rounds used up freezes the pipeline and waits for the user', () => {
  const job = {
    status: 'waiting_approval', settings: { maxRounds: 2 },
    reviewHistory: [rejectedReview([backendFinding]), rejectedReview([backendFinding]), rejectedReview([backendFinding])]
  };
  const pipeline = buildPipeline({
    monitorJob: monitor({ ...done, review: 'done' }, { status: 'waiting_approval' }), job
  });
  assert.equal(pipeline.frozen, true);
  assert.equal(pipeline.edges.some(edge => edge.flowing), false);
  assert.equal(byKey(pipeline, 'review').status, 'review_needed');
  assert.ok(pipeline.nodes.every(node => node.status !== 'redo' && node.status !== 'running'));
  assert.deepEqual(pipeline.backEdges, [{ lane: 'backend', side: 'above', count: 3, dimmed: true }]);
  assert.equal(pipeline.summary.tone, 'warn');
  assert.ok(pipeline.summary.action);
  assert.match(pipeline.summary.text, /2 รอบ/);

  const notYet = buildPipeline({ monitorJob: monitor({ ...done }), job: { ...job, reviewHistory: job.reviewHistory.slice(0, 2), status: 'running' } });
  assert.equal(notYet.frozen, false);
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
  assert.deepEqual(pipeline.backEdges, [{ lane: 'backend', side: 'above', count: 1, dimmed: false }]);
});
