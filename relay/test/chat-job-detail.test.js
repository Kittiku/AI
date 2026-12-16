import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jobDetailTool } from '../server/chatJobDetail.js';
import { chatPrompt } from '../server/prompts.js';

const sub = (id, status, extra = {}) => ({ id, title: 'งานย่อย ' + id, status, check: 'x'.repeat(500), ...extra });
const fullJob = (id = 'aaaaaaaa-0000-4000-8000-000000000001') => ({
  id, title: 'งานทดสอบ', status: 'needs_review', error: 'e'.repeat(900),
  team: { backend: Array.from({ length: 14 }, (_, i) => sub(i + 1, i % 2 ? 'warning' : 'failed')).concat(sub(99, 'done')), frontend: [sub(1, 'failed')] },
  review: { summary: 'สรุป', findings: Array.from({ length: 15 }, (_, i) => 'f' + i + 'y'.repeat(600)) },
  changedFiles: Array.from({ length: 40 }, (_, i) => 'src/file' + i + '.js'),
  checks: [{ label: 'npm test', code: 1, output: 'secret-output' }, { label: 'build', code: 0 }, { label: 'skip', code: null }],
  previousAttempt: { jobId: 'prev', status: 'failed', error: 'p', failedSubtasks: [], findings: ['z'] },
  merged: null
});

test('returns all fields without changing the job', () => {
  const job = fullJob();
  const before = structuredClone(job);
  const detail = jobDetailTool([job], job.id);
  assert.deepEqual(job, before);
  assert.equal(detail.id, job.id);
  assert.equal(detail.title, 'งานทดสอบ');
  assert.equal(detail.status, 'needs_review');
  assert.equal(detail.review.summary, 'สรุป');
  assert.deepEqual(detail.failedChecks, [{ label: 'npm test', code: 1 }]);
  assert.equal(detail.previousAttempt.jobId, 'prev');
  assert.deepEqual(detail.merge, { merged: false });
  assert.ok(!detail.failedSubtasks.some(item => item.id === 99));
  assert.ok(!JSON.stringify(detail).includes('secret-output'));
});

test('truncates fields and keeps the total within 6000 characters', () => {
  const detail = jobDetailTool([fullJob()], 'aaaaaaaa-0000-4000-8000-000000000001');
  assert.equal(detail.error.length, 600);
  assert.equal(detail.failedSubtasks.length, 10);
  assert.ok(detail.failedSubtasks.every(item => item.check.length <= 300));
  assert.ok(detail.review.findings.length <= 10);
  assert.ok(detail.review.findings.every(item => item.length <= 400));
  assert.ok(detail.changedFiles.length <= 30);
  assert.ok(JSON.stringify(detail).length <= 6000);
});

test('accepts a unique prefix of at least 8 characters', () => {
  const jobs = [fullJob('abcdef12-0000'), fullJob('99999999-0000')];
  assert.equal(jobDetailTool(jobs, 'abcdef12').id, 'abcdef12-0000');
});

test('returns reasoned errors for short, missing, ambiguous and empty ids', () => {
  const jobs = [fullJob('abcdef12-0001'), fullJob('abcdef12-0002')];
  assert.match(jobDetailTool(jobs, 'abcdef1').error, /สั้นเกินไป/);
  assert.match(jobDetailTool(jobs, 'zzzzzzzz').error, /ไม่พบ/);
  assert.match(jobDetailTool(jobs, 'abcdef12').error, /หลายงาน/);
  assert.match(jobDetailTool(jobs, '').error, /ต้องระบุ/);
  assert.equal(jobDetailTool(jobs, 'abcdef12-0001').id, 'abcdef12-0001');
});

test('chatPrompt describes relay_job_detail', () => {
  assert.match(chatPrompt, /relay_job_detail/);
});
