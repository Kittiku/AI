import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { notifyJobUpdate } from '../server/jobUpdates.js';
import { openStore } from '../server/store.js';

function setup(t) {
  const directory = mkdtempSync(fileURLToPath(new URL('./.job-updates-', import.meta.url)));
  let store = openStore(directory);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const job = { id: 'job', title: 'งานจากแชต', status: 'needs_review', chatConversationId: 'chat' };
  store.persist({ settings: {}, jobs: [job] });
  store.appendConversation({ id: 'chat', at: 1, messages: [{ role: 'user', content: 'ช่วยแก้ปัญหา', at: 1 }] });
  return {
    job, directory,
    get store() { return store; },
    reopen() {
      store.close();
      store = openStore(directory);
      return store.load().jobs[0];
    },
    messages: () => store.getConversation('chat').messages.filter(message => message.kind === 'job_update')
  };
}

test('job updates survive reopening SQLite and allow one notification in the next round', t => {
  const fixture = setup(t);
  const { job, messages } = fixture;
  const day = '2026-12-17';
  assert.equal(fixture.store.beginChat({ id: 'chat-call', at: 1, message: 'ช่วยแก้ปัญหา', day, limit: 1 }), true);
  job.review = { summary: 'R'.repeat(450), findings: [{ detail: 'ต้องแก้เพิ่ม' }] };
  notifyJobUpdate(fixture.store, job);
  notifyJobUpdate(fixture.store, job);
  assert.equal(messages().length, 1);
  const [first] = messages();
  assert.equal(first.role, 'assistant');
  assert.match(first.text, /งานจากแชต/);
  assert.ok(Number.isFinite(first.at));
  assert.deepEqual(first.jobUpdate, {
    jobId: 'job', title: job.title, status: 'needs_review', summary: 'R'.repeat(400), findingsCount: 1, round: 0
  });

  const restored = fixture.reopen();
  assert.deepEqual(restored.chatNotifiedKeys, ['0']);
  notifyJobUpdate(fixture.store, { ...restored, chatNotifiedKeys: undefined });
  assert.equal(messages().length, 1);
  restored.status = 'complete';
  notifyJobUpdate(fixture.store, restored);
  assert.equal(messages().length, 1);

  restored.round = 1;
  restored.review = { summary: 'แก้ครบแล้ว', findings: [] };
  notifyJobUpdate(fixture.store, restored);
  notifyJobUpdate(fixture.store, restored);
  assert.equal(messages().length, 2);
  assert.deepEqual(messages()[1].jobUpdate, {
    jobId: 'job', title: job.title, status: 'complete', summary: 'แก้ครบแล้ว', findingsCount: 0, round: 1
  });
  assert.deepEqual(fixture.store.chatUsage(day, 1), { used: 1, limit: 1, remaining: 0 });
  assert.deepEqual(fixture.store.panelUsage(day, 2), { used: 0, limit: 2, remaining: 2 });
});

test('a cancelled fix uses the pending round and absent conversations are skipped', t => {
  const { store, job, messages } = setup(t);
  notifyJobUpdate(store, { ...job, id: 'unlinked', chatConversationId: undefined });
  notifyJobUpdate(store, { ...job, id: 'missing', chatConversationId: 'removed' });
  notifyJobUpdate(store, { ...job, status: 'waiting_approval' });
  assert.equal(messages().length, 0);
  assert.equal(store.getConversation('removed'), null);
  assert.equal(store.load().jobs.length, 1);
  assert.equal(store.load().jobs[0].chatNotifiedKeys, undefined);

  notifyJobUpdate(store, job);
  job.status = 'cancelled';
  job.fixRequest = { round: 1 };
  notifyJobUpdate(store, job);
  assert.deepEqual(messages().map(({ jobUpdate }) => [jobUpdate.status, jobUpdate.round]),
    [['needs_review', 0], ['cancelled', 1]]);
});

test('failure to append a job update rolls back the notification key and permits retry', t => {
  const { directory, store, job, messages } = setup(t);
  const db = new DatabaseSync(path.join(directory, 'relay.db'));
  try {
    db.exec(`CREATE TRIGGER reject_chat_update BEFORE UPDATE ON kv
      WHEN NEW.key = 'chat.conversations' BEGIN SELECT RAISE(ABORT, 'write rejected'); END`);

    job.status = 'failed';
    job.error = 'Worktree unavailable';
    assert.throws(() => notifyJobUpdate(store, job), /write rejected/);
    assert.equal(messages().length, 0);
    assert.equal(job.chatNotifiedKeys, undefined);
    assert.equal(store.load().jobs[0].chatNotifiedKeys, undefined);
    assert.equal(store.load().jobs[0].status, 'needs_review');

    db.exec('DROP TRIGGER reject_chat_update');
    notifyJobUpdate(store, job);
    assert.deepEqual(messages().map(message => message.jobUpdate), [{
      jobId: job.id, title: job.title, status: 'failed', summary: 'Worktree unavailable', findingsCount: 0, round: 0
    }]);
  } finally {
    db.close();
  }
});
