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

test('returns all fields without changing the job', async () => {
  const job = fullJob();
  const before = structuredClone(job);
  const detail = await jobDetailTool([job], job.id);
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

test('truncates fields and keeps the total within 6000 characters', async () => {
  const job = fullJob();
  const detail = await jobDetailTool([job], job.id);
  assert.equal(detail.error.length, 600);
  assert.equal(detail.failedSubtasks.length, 10);
  assert.ok(detail.failedSubtasks.every(item => item.check.length <= 300));
  assert.ok(detail.review.findings.length <= 10);
  assert.ok(detail.review.findings.every(item => item.length <= 400));
  assert.ok(detail.changedFiles.length <= 30);
  assert.ok(JSON.stringify(detail).length <= 6000);
});

test('reads file paths from saved diff stats when changedFiles is empty', async () => {
  const job = { id: '12345678-full', changedFiles: [], diffStat: {
    files: ['relay/server/chatJobDetail.js', { path: 'relay/test/chat-job-detail.test.js' }, null]
  } };
  const detail = await jobDetailTool([job], job.id);
  assert.deepEqual(detail.changedFiles, ['relay/server/chatJobDetail.js', 'relay/test/chat-job-detail.test.js']);
});

test('looks up files for count-only diff stats without changing the job', async () => {
  const job = { id: '12345678-full', diffStat: { files: 35, additions: 2, deletions: 1 } };
  const original = structuredClone(job);
  const files = Array.from({ length: 35 }, (_, index) => 'file-' + index);
  const detail = await jobDetailTool([job], job.id, async savedJob => {
    assert.equal(savedJob, job);
    return files;
  });
  assert.deepEqual(detail.changedFiles, files.slice(0, 30));
  assert.deepEqual(job, original);
  assert.deepEqual((await jobDetailTool([job], job.id, async () => null)).changedFiles, []);
});

test('falls back to empty changedFiles when reading files rejects', async () => {
  const job = { id: '12345678-full', title: 'T', diffStat: { files: 3 } };
  const detail = await jobDetailTool([job], job.id, async () => { throw new Error('repo missing'); });
  assert.equal(detail.id, job.id);
  assert.deepEqual(detail.changedFiles, []);
});

test('handles malformed previous attempt arrays and projects only bounded subtask fields', async () => {
  const job = { id: '12345678-full', previousAttempt: {
    jobId: 'previous-job-id', status: 'failed', error: 'previous error',
    failedSubtasks: { invalid: true }, findings: 'not an array'
  } };
  const empty = await jobDetailTool([job], job.id);
  assert.deepEqual(empty.previousAttempt.failedSubtasks, []);
  assert.deepEqual(empty.previousAttempt.findings, []);

  const long = 'x'.repeat(1000);
  job.previousAttempt.failedSubtasks = [null, 'bad item', [], sub(1, 'failed', {
    role: 'backend', title: long, privateData: long
  })];
  job.previousAttempt.findings = [null, { detail: long }, 'previous finding'];
  const detail = await jobDetailTool([job], job.id);
  assert.deepEqual(detail.previousAttempt.failedSubtasks, [
    { role: 'backend', id: 1, title: long.slice(0, 200), check: long.slice(0, 300), status: 'failed' }
  ]);
  assert.deepEqual(detail.previousAttempt.findings, [long.slice(0, 400), 'previous finding']);
});

test('fits the serialized budget even with escaped text and oversized identifiers', async () => {
  const escaped = '"\n\u0000'.repeat(500);
  const job = {
    ...fullJob(), title: escaped, error: escaped, merged: { commit: escaped },
    team: { backend: Array.from({ length: 10 }, () => sub(escaped, 'failed', { title: escaped, check: escaped })) },
    checks: Array.from({ length: 10 }, () => ({ label: escaped, code: 1 })),
    review: { summary: escaped, findings: Array(10).fill(escaped) },
    previousAttempt: { jobId: escaped, status: 'failed', error: escaped }
  };
  const detail = await jobDetailTool([job], job.id);
  assert.equal(detail.id, job.id);
  assert.ok(detail.error.length > 0 && detail.error.length <= 600);
  assert.ok(detail.failedChecks.length > 0);
  assert.ok(detail.failedSubtasks.length > 0);
  assert.ok(JSON.stringify(detail).length <= 6000);

  const oversizedId = '12345678' + escaped.repeat(8);
  const oversized = await jobDetailTool([{ ...job, id: oversizedId }], '12345678');
  assert.ok(oversized.id.startsWith('12345678'));
  assert.ok(JSON.stringify(oversized).length <= 6000);
});

test('accepts a unique prefix of at least 8 characters', async () => {
  const jobs = [fullJob('abcdef12-0000'), fullJob('99999999-0000')];
  assert.equal((await jobDetailTool(jobs, 'abcdef12')).id, 'abcdef12-0000');
});

test('returns reasoned errors for short, missing, ambiguous and empty ids', async () => {
  const jobs = [fullJob('abcdef12-0001'), fullJob('abcdef12-0002')];
  assert.match((await jobDetailTool(jobs, 'abcdef1')).error, /สั้นเกินไป/);
  assert.match((await jobDetailTool(jobs, 'zzzzzzzz')).error, /ไม่พบ/);
  assert.match((await jobDetailTool(jobs, 'abcdef12')).error, /หลายงาน/);
  assert.match((await jobDetailTool(jobs, '')).error, /ต้องระบุ/);
  assert.equal((await jobDetailTool(jobs, 'abcdef12-0001')).id, 'abcdef12-0001');
});

test('chatPrompt describes relay_job_detail', () => {
  assert.match(chatPrompt, /relay_job_detail/);
});
