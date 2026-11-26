import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestProvider, filterJobs, jobProjectNames } from '../src/overviewHelpers.js';

const jobs = [
  { id: '1', title: 'Add Login', repo: 'a', branch: 'relay/x1' },
  { id: '2', title: 'Fix chart', repo: 'b', branch: 'relay/y2' },
  { id: '3', title: 'ปรับหน้าตั้งค่า', repo: 'a' }
];
const projectOf = job => ({ a: 'Alpha', b: 'Beta' })[job.repo];

test('filterJobs searches title, project and branch case-insensitively', () => {
  assert.deepEqual(filterJobs(jobs, { query: 'LOGIN', projectOf }).map(j => j.id), ['1']);
  assert.deepEqual(filterJobs(jobs, { query: 'beta', projectOf }).map(j => j.id), ['2']);
  assert.deepEqual(filterJobs(jobs, { query: 'y2', projectOf }).map(j => j.id), ['2']);
  assert.deepEqual(filterJobs(jobs, { query: 'ตั้งค่า', projectOf }).map(j => j.id), ['3']);
  assert.equal(filterJobs(jobs, { query: 'zzz', projectOf }).length, 0);
});

test('filterJobs filters by project and combines with the query', () => {
  assert.deepEqual(filterJobs(jobs, { project: 'Alpha', projectOf }).map(j => j.id), ['1', '3']);
  assert.deepEqual(filterJobs(jobs, { project: 'Alpha', query: 'login', projectOf }).map(j => j.id), ['1']);
  assert.equal(filterJobs(jobs, { projectOf }).length, 3);
  assert.deepEqual(jobProjectNames(jobs, projectOf), ['Alpha', 'Beta']);
});

test('bestProvider picks the AI with the most remaining quota', () => {
  const now = 1000;
  const quotas = {
    claudecode: { ready: true, windows: [{ remaining: 80 }, { remaining: 30 }] },
    codex: { ready: true, windows: [{ remaining: 60 }] },
    gemini: { ready: true, windows: [{ remaining: 95, resetAt: 500 }] }
  };
  assert.deepEqual(bestProvider(quotas, ['claudecode', 'codex', 'gemini'], now), { id: 'codex', remaining: 60 });
});

test('bestProvider skips AIs that are not ready, cooling down or have no data', () => {
  const now = 1000;
  const quotas = {
    claudecode: { ready: false, windows: [{ remaining: 90 }] },
    codex: { ready: true, cooldownUntil: 2000, windows: [{ remaining: 90 }] },
    gemini: { ready: true, windows: [] }
  };
  assert.equal(bestProvider(quotas, ['claudecode', 'codex', 'gemini'], now), null);
  assert.equal(bestProvider(undefined, ['codex'], now), null);
});
