import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { tmpdir } from 'node:os';
import { normalizeCleanupSettings, openStore, readCleanupSettings } from '../server/store.js';
import { isStaleWorktreeJob } from '../server/merge.js';

function makeTempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-store-opt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('openStore migrates legacy kv[chat.conversations] JSON blob into indexed SQLite tables once', t => {
  const dir = makeTempDir(t);
  const raw = new DatabaseSync(path.join(dir, 'relay.db'));
  raw.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const legacyConversations = [
    {
      id: 'conv-old-no-project',
      title: 'ห้องเดิมไม่มีโปรเจกต์',
      updatedAt: 100,
      messages: [
        { id: 'm1', role: 'user', content: 'สวัสดี', at: 90 },
        { id: 'm2', role: 'assistant', content: 'ครับ', at: 100 }
      ]
    },
    {
      id: 'conv-bound',
      title: 'ห้องผูกโปรเจกต์',
      updatedAt: 200,
      projectId: 'proj-1',
      messages: [{ id: 'm3', role: 'user', content: 'เช็กโค้ด', at: 200 }]
    },
    {
      id: 'conv-explicit-null',
      title: 'ห้องไม่ระบุโปรเจกต์',
      updatedAt: 150,
      projectId: null,
      messages: [{ id: 'm4', role: 'user', content: 'ถามทั่วไป', at: 150 }]
    }
  ];
  raw.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('chat.conversations', JSON.stringify(legacyConversations));
  raw.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run('chat.conversations.migrated', 'true');
  raw.close();

  const store = openStore(dir);
  try {
    const list = store.listConversations();
    assert.deepEqual(list.map(item => item.id), ['conv-bound', 'conv-explicit-null', 'conv-old-no-project']);
    assert.equal(list[0].projectId, 'proj-1');
    assert.equal(list[0].messageCount, 1);
    assert.equal(list[1].projectId, null);
    assert.equal(Object.hasOwn(list[2], 'projectId'), false);
    assert.equal(list[2].messageCount, 2);

    const detail = store.getConversation('conv-old-no-project');
    assert.equal(detail.messages.length, 2);
    assert.equal(Object.hasOwn(detail, 'projectId'), false);
  } finally {
    store.close();
  }

  const check = new DatabaseSync(path.join(dir, 'relay.db'), { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT value FROM kv WHERE key = 'chat.conversations'").get(), undefined);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM chat_conversations').get().n, 3);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM chat_messages').get().n, 4);
  } finally {
    check.close();
  }
});

test('scoped dirty-write persist only serializes targeted entities and never scans untouched jobs', t => {
  const dir = makeTempDir(t);
  const store = openStore(dir);
  try {
    const job1 = { id: 'j1', title: 'Job 1', status: 'queued', createdAt: 1 };
    const job2 = { id: 'j2', title: 'Job 2', status: 'complete', createdAt: 2 };
    const project1 = { id: 'p1', name: 'Relay', path: 'D:/AI' };
    const state = { settings: { maxRounds: 2 }, usage: {}, projects: [project1], jobs: [job1, job2] };
    store.persist(state);

    // Replace untouched job2 with a proxy that throws if JSON.stringify reads it.
    let touchedUntouchedJob = false;
    const trappedJob2 = {
      id: 'j2',
      get title() { touchedUntouchedJob = true; throw Error('Untouched job should not be serialized!'); }
    };
    let touchedUntouchedProject = false;
    const trappedProject1 = {
      id: 'p1',
      get name() { touchedUntouchedProject = true; throw Error('Untouched project should not be serialized!'); }
    };

    job1.status = 'running';
    const scopedState = { ...state, projects: [trappedProject1], jobs: [job1, trappedJob2] };
    store.persist(scopedState, { jobIds: ['j1'] });

    assert.equal(touchedUntouchedJob, false);
    assert.equal(touchedUntouchedProject, false);

    const reloaded = store.load({ settings: {}, jobs: [], usage: {}, projects: [] });
    assert.equal(reloaded.jobs.find(j => j.id === 'j1').status, 'running');
    assert.equal(reloaded.jobs.find(j => j.id === 'j2').title, 'Job 2');

    // Scoped delete removes the deleted job and its steps without touching others.
    const stepId = store.startStep({ jobId: 'j1', role: 'plan', provider: 'antigravity', round: 0 });
    store.finishStep(stepId, { status: 'done' });
    assert.equal(store.steps('j1').length, 1);
    store.persist({ ...state, jobs: [trappedJob2] }, { deletedJobIds: ['j1'] });
    assert.equal(store.steps('j1').length, 0);
    assert.deepEqual(store.load({ settings: {}, jobs: [], usage: {}, projects: [] }).jobs.map(j => j.id), ['j2']);
  } finally {
    store.close();
  }
});

test('isStaleWorktreeJob and cleanup settings protect unmerged work while matching stale finished jobs', () => {
  const now = 10 * 86_400_000;
  const day = 86_400_000;
  assert.deepEqual(normalizeCleanupSettings(undefined), { autoPruneDays: 7 });
  assert.deepEqual(readCleanupSettings({ autoPruneDays: 0 }, { autoPruneDays: 7 }), { autoPruneDays: 0 });
  assert.throws(() => readCleanupSettings({ autoPruneDays: 400 }, { autoPruneDays: 7 }));

  // Merged job older than 7 days -> stale.
  assert.equal(isStaleWorktreeJob(
    { id: 'm1', status: 'complete', worktree: 'w', merged: { at: now - 8 * day } },
    { olderThanDays: 7, now }
  ), true);

  // Merged job only 2 days old -> not stale for 7-day auto-prune, but stale for manual cleanup (0 days).
  assert.equal(isStaleWorktreeJob(
    { id: 'm2', status: 'complete', worktree: 'w', merged: { at: now - 2 * day } },
    { olderThanDays: 7, now }
  ), false);
  assert.equal(isStaleWorktreeJob(
    { id: 'm2', status: 'complete', worktree: 'w', merged: { at: now - 2 * day } },
    { olderThanDays: 0, now }
  ), true);

  // Failed / cancelled jobs with kept branch -> stale.
  assert.equal(isStaleWorktreeJob(
    { id: 'f1', status: 'failed', branchKept: true, finishedAt: now - 9 * day },
    { olderThanDays: 7, now }
  ), true);
  assert.equal(isStaleWorktreeJob(
    { id: 'c1', status: 'cancelled', worktree: 'w', finishedAt: now - 9 * day },
    { olderThanDays: 7, now }
  ), true);

  // Unmerged complete or needs_review jobs -> NEVER stale.
  assert.equal(isStaleWorktreeJob(
    { id: 'u1', status: 'complete', worktree: 'w', finishedAt: now - 30 * day },
    { olderThanDays: 0, now }
  ), false);
  assert.equal(isStaleWorktreeJob(
    { id: 'u2', status: 'needs_review', worktree: 'w', finishedAt: now - 30 * day },
    { olderThanDays: 0, now }
  ), false);

  // Active jobs -> NEVER stale.
  assert.equal(isStaleWorktreeJob(
    { id: 'r1', status: 'running', worktree: 'w', createdAt: now - 30 * day },
    { olderThanDays: 0, now }
  ), false);
});
