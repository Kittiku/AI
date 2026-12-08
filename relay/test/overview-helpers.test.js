import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  bestProvider, countFinishedThisWeek, filterJobs, groupHistoryByDay, jobProjectNames, overviewHistory, selectDecisionJobs
} from '../src/overviewHelpers.js';
import { shouldFocusDraft } from '../src/chatHelpers.js';
import { getJobStatusBadge } from '../src/jobBadge.js';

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

test('groupHistoryByDay uses dates in Bangkok at the midnight boundary', () => {
  const entries = [
    { id: 'morning', createdAt: Date.parse('2026-12-08T00:00:00Z') },
    { id: 'midnight', createdAt: Date.parse('2026-12-07T17:00:00Z') },
    { id: 'previous-day', createdAt: Date.parse('2026-12-07T16:59:59.999Z') },
    { id: 'unknown' }
  ];
  assert.deepEqual(groupHistoryByDay(entries), [
    { day: '2026-12-08', jobs: entries.slice(0, 2) },
    { day: '2026-12-07', jobs: [entries[2]] },
    { day: '', jobs: [entries[3]] }
  ]);
});

test('overviewHistory pages only history and keeps active jobs before all queued jobs', () => {
  const finished = Array.from({ length: 12 }, (_, index) => ({
    id: 'done-' + index, status: 'complete', createdAt: 1_000 + index
  }));
  const queued = Array.from({ length: 11 }, (_, index) => ({
    id: 'queued-' + index, status: 'queued', createdAt: 100 + index
  }));
  const active = { id: 'active', status: 'running', createdAt: 1 };
  const wait = { id: 'provider', status: 'running', waitReason: 'provider_limit', createdAt: 200 };
  const merge = { id: 'merge', status: 'complete', waitReason: { code: 'merge_lock' }, createdAt: 300 };
  const entries = [...finished, active, wait, merge, ...queued];
  const first = overviewHistory(entries);
  assert.deepEqual(first.current, [active, merge, wait, ...queued.toReversed()]);
  assert.deepEqual(first.days.flatMap(day => day.jobs), finished.toReversed().slice(0, 10));
  assert.equal(first.hasMore, true);
  const next = overviewHistory(entries, 20);
  assert.deepEqual(next.current, first.current);
  assert.deepEqual(next.days.flatMap(day => day.jobs), finished.toReversed());
  assert.equal(next.hasMore, false);
});

test('selectDecisionJobs includes approval, pending merge and unresolved review with destinations', () => {
  const approval = { id: 'approve', status: 'waiting_approval', approval: { kind: 'plan', requestedAt: 90, message: 'ตรวจแผนก่อนลงมือ' } };
  const mergeApproval = { id: 'approve-merge', status: 'waiting_approval', approval: { kind: 'before_merge', requestedAt: 70 } };
  const ready = { id: 'ready', status: 'complete', finishedAt: 60 };
  const review = { id: 'review', status: 'needs_review', finishedAt: 50, merged: {},
    review: { findings: ['ติดขัด'] }, checks: [{ code: 1 }, { code: 0 }, { code: null }] };
  const conflict = { id: 'conflict', status: 'needs_review', finishedAt: 40, mergeConflict: { error: 'ไฟล์ชนกัน' } };
  const entries = [ready, approval, conflict, review, mergeApproval,
    { status: 'complete', merged: {} }, { status: 'complete', waitReason: 'merge_lock' },
    { status: 'queued' }, { status: 'running' }, { status: 'failed' }];
  assert.deepEqual(selectDecisionJobs(entries), [
    { job: approval, destination: 'approval', reason: 'ตรวจแผนก่อนลงมือ' },
    { job: mergeApproval, destination: 'approval', reason: 'รออนุมัติ merge' },
    { job: ready, destination: 'details', reason: 'งานเสร็จแล้ว รอตรวจผลและ merge' },
    { job: review, destination: 'review', reason: 'ปัญหาจากรีวิว 1 ข้อ · ทดสอบไม่ผ่าน 1 คำสั่ง' },
    { job: conflict, destination: 'details', reason: 'ไฟล์ชนกัน' }
  ]);
  assert.deepEqual(selectDecisionJobs([]), []);
});

test('selectDecisionJobs hides acknowledged jobs and shows them again when acknowledgement is cleared', () => {
  const review = { id: 'review', status: 'needs_review', merged: { into: 'main' }, finishedAt: 50 };
  const acknowledged = { ...review, acknowledgedAt: 100 };
  const unmerged = { id: 'unmerged', status: 'needs_review', finishedAt: 40 };
  assert.deepEqual(selectDecisionJobs([acknowledged, unmerged]).map(({ job }) => job.id), ['unmerged']);
  assert.deepEqual(selectDecisionJobs([acknowledged]), []);
  assert.deepEqual(selectDecisionJobs([review, unmerged]).map(({ job }) => job.id), ['review', 'unmerged']);
});

test('getJobStatusBadge shows acknowledgement only for merged jobs that need review', () => {
  const review = { status: 'needs_review', merged: { into: 'main' } };
  assert.deepEqual(getJobStatusBadge({ ...review, acknowledgedAt: 100 }),
    { status: 'needs_review', label: 'merge แล้ว · รับทราบแล้ว' });
  assert.equal(getJobStatusBadge(review).label, 'merge แล้ว · ยังมีปัญหาค้าง');
  assert.equal(getJobStatusBadge({ status: 'needs_review', acknowledgedAt: 100 }).label, 'ต้องตรวจเพิ่ม');
  assert.equal(getJobStatusBadge({ ...review, status: 'complete', acknowledgedAt: 100 }).label, 'merge แล้ว');
});

test('countFinishedThisWeek uses the Bangkok Monday boundary and job finish times', () => {
  const monday = Date.parse('2026-12-06T17:00:00Z');
  const now = monday + 60_000;
  const entries = [
    { status: 'complete', finishedAt: monday - 1, merged: { at: now } },
    { status: 'complete', createdAt: monday - 86_400_000, finishedAt: monday },
    { status: 'needs_review', finishedAt: now },
    { status: 'failed', finishedAt: monday },
    { status: 'waiting_approval', finishedAt: monday },
    { status: 'complete', createdAt: monday },
    { status: 'complete', finishedAt: now + 1 }
  ];
  assert.equal(countFinishedThisWeek(entries, now), 2);
  assert.equal(countFinishedThisWeek(entries, monday - 1), 1);
  assert.equal(countFinishedThisWeek([], now), 0);
});

test('a chat draft takes focus only on devices with a fine pointer', () => {
  const pointer = fine => query => ({ matches: query === '(pointer: fine)' && fine });
  assert.equal(shouldFocusDraft('งาน', pointer(true)), true);
  assert.equal(shouldFocusDraft('งาน', pointer(false)), false);
  assert.equal(shouldFocusDraft(null, pointer(true)), false);
  assert.equal(shouldFocusDraft('งาน', undefined), false);
});
