// SQLite storage for Relay. The app keeps working state in memory and persists it here:
// settings and Gemini usage as key/value rows, projects and jobs as JSON documents,
// chat conversations/messages in dedicated indexed tables, and one row per AI step so
// tokens, cost and duration can be queried.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const defaultConcurrencySettings = Object.freeze({
  maxJobs: 1, planAhead: true, perProvider: Object.freeze({})
});

export const defaultCleanupSettings = Object.freeze({
  autoPruneDays: 7
});
export const validAutoPruneDays = value => Number.isInteger(value) && value >= 0 && value <= 365;

export const defaultChatDailyLimit = 50;
export const defaultChatPanelDailyLimit = 100;
export const validChatDailyLimit = value => Number.isInteger(value) && value >= 0 && value <= 1_000_000;
const chatHistoryLimit = 100;
export const conversationListLimit = 20;
const conversationKeep = 200;
const conversationMessageKeep = 400;
export const legacyConversationTitle = 'แชตเดิม';

// A conversation title comes from its first message: one line, trimmed, with a fallback.
export function conversationTitle(message) {
  const text = String(message ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return 'แชตใหม่';
  return text.length > 60 ? text.slice(0, 59).trimEnd() + '…' : text;
}

const providerIds = ['claudecode', 'codex', 'gemini', 'antigravity'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validMaxJobs = value => Number.isInteger(value) && value >= 1 && value <= 4;
const validProviderLimit = value => Number.isSafeInteger(value) && value >= 1;

// Old or malformed stored settings are normalized field by field. Missing provider limits are unlimited.
export function normalizeConcurrencySettings(settings) {
  return {
    maxJobs: validMaxJobs(settings?.maxJobs) ? settings.maxJobs : defaultConcurrencySettings.maxJobs,
    planAhead: typeof settings?.planAhead === 'boolean' ? settings.planAhead : defaultConcurrencySettings.planAhead,
    perProvider: Object.fromEntries(providerIds.filter(id => validProviderLimit(settings?.perProvider?.[id]))
      .map(id => [id, settings.perProvider[id]]))
  };
}

export function readConcurrencySettings(input, previous) {
  if (input === undefined) return normalizeConcurrencySettings(previous);
  if (!object(input)) throw Error('settings.concurrency ต้องเป็นออบเจ็กต์');
  const { maxJobs, planAhead, perProvider } = input;
  if (Object.hasOwn(input, 'maxJobs') && !validMaxJobs(maxJobs)) throw Error('maxJobs ต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 4');
  if (Object.hasOwn(input, 'planAhead') && typeof planAhead !== 'boolean') throw Error('planAhead ต้องเป็น true หรือ false');
  if (Object.hasOwn(input, 'perProvider') && (!object(perProvider) ||
      Object.entries(perProvider).some(([id, value]) => !providerIds.includes(id) || !validProviderLimit(value)))) {
    throw Error('perProvider ต้องระบุชื่อ AI ที่รองรับและเพดานเป็นจำนวนเต็มบวก');
  }
  return normalizeConcurrencySettings({ ...previous, ...input });
}

export function normalizeCleanupSettings(settings) {
  return {
    autoPruneDays: validAutoPruneDays(settings?.autoPruneDays) ? settings.autoPruneDays : defaultCleanupSettings.autoPruneDays
  };
}

export function readCleanupSettings(input, previous) {
  if (input === undefined) return normalizeCleanupSettings(previous);
  if (!object(input)) throw Error('settings.cleanup ต้องเป็นออบเจ็กต์');
  if (Object.hasOwn(input, 'autoPruneDays') && !validAutoPruneDays(input.autoPruneDays)) {
    throw Error('จำนวนวันล้าง worktree อัตโนมัติต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 365');
  }
  return normalizeCleanupSettings({ ...previous, ...input });
}

export function openStore(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'relay.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, doc TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL, doc TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, role TEXT NOT NULL, provider TEXT NOT NULL,
      round INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER,
      input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, billing TEXT, error TEXT);
    CREATE INDEX IF NOT EXISTS steps_job ON steps (job_id);
    CREATE TABLE IF NOT EXISTS chat_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      project_id TEXT,
      has_project INTEGER NOT NULL DEFAULT 0,
      seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS chat_conversations_updated ON chat_conversations (updated_at DESC, seq DESC);
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      doc TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES chat_conversations(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS chat_messages_conv ON chat_messages (conversation_id, id);
  `);
  // Added later: the model an AI used and the kind of work (plan, subtask, lead check, review fix...). Older rows keep NULL.
  const stepColumns = new Set(db.prepare('PRAGMA table_info(steps)').all().map(column => column.name));
  if (!stepColumns.has('model')) db.exec('ALTER TABLE steps ADD COLUMN model TEXT');
  if (!stepColumns.has('action')) db.exec('ALTER TABLE steps ADD COLUMN action TEXT');
  if (!stepColumns.has('round')) db.exec('ALTER TABLE steps ADD COLUMN round INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE INDEX IF NOT EXISTS steps_started ON steps (started_at)');

  const written = new Map();
  const selectKv = db.prepare('SELECT value FROM kv WHERE key = ?');
  const upsertKv = db.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const deleteKv = db.prepare('DELETE FROM kv WHERE key = ?');
  const upsertProject = db.prepare('INSERT INTO projects (id, doc) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc');
  const deleteProject = db.prepare('DELETE FROM projects WHERE id = ?');
  const selectJob = db.prepare('SELECT doc FROM jobs WHERE id = ?');
  const upsertJob = db.prepare('INSERT INTO jobs (id, status, created_at, doc) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, doc = excluded.doc');
  const deleteJob = db.prepare('DELETE FROM jobs WHERE id = ?');
  const deleteJobSteps = db.prepare('DELETE FROM steps WHERE job_id = ?');

  const selectMonitorSteps = db.prepare(`SELECT role, action, provider, model, round, status,
      started_at AS startedAt, ended_at AS endedAt FROM steps WHERE job_id = ? ORDER BY id`);
  const insertStep = db.prepare('INSERT INTO steps (job_id, role, provider, round, status, started_at, action) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const updateStep = db.prepare('UPDATE steps SET status = ?, ended_at = ?, input_tokens = ?, output_tokens = ?, cost_usd = ?, billing = ?, error = ?, model = COALESCE(?, model) WHERE id = ?');
  const closeStepsStmt = db.prepare("UPDATE steps SET status = 'interrupted', ended_at = ? WHERE status = 'running'");
  const selectSpend = db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM steps WHERE started_at >= ? AND (billing = 'api' OR ?)");
  const selectProviderStats = db.prepare(`SELECT provider, role, COUNT(*) AS n, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done,
      AVG(CASE WHEN status = 'done' THEN ended_at - started_at END) AS avg_ms
    FROM steps WHERE ended_at IS NOT NULL AND status IN ('done', 'failed', 'rejected') AND started_at >= ? GROUP BY provider, role`);
  const selectStepsSince = db.prepare(`SELECT id, job_id AS jobId, role, action, provider, model, round, status, started_at AS startedAt, ended_at AS endedAt,
      input_tokens AS inputTokens, output_tokens AS outputTokens, cost_usd AS costUsd, billing, error
    FROM steps WHERE started_at >= ? AND started_at < ? ORDER BY started_at DESC`);

  const selectConversationSummaries = db.prepare(`
    SELECT c.id, c.title, c.updated_at AS updatedAt, c.project_id AS projectId, c.has_project AS hasProject,
      (SELECT COUNT(*) FROM chat_messages m WHERE m.conversation_id = c.id) AS messageCount
    FROM chat_conversations c
    ORDER BY c.updated_at DESC, c.seq DESC
    LIMIT ?
  `);
  const selectConversationRow = db.prepare('SELECT id, title, updated_at AS updatedAt, project_id AS projectId, has_project AS hasProject FROM chat_conversations WHERE id = ?');
  const selectConversationMessages = db.prepare('SELECT doc FROM chat_messages WHERE conversation_id = ? ORDER BY id');
  const countConversationMessages = db.prepare('SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id = ?');
  const selectNextConversationSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM chat_conversations');
  const insertConversationRow = db.prepare('INSERT INTO chat_conversations (id, title, updated_at, project_id, has_project, seq) VALUES (?, ?, ?, ?, ?, ?)');
  const updateConversationRow = db.prepare('UPDATE chat_conversations SET updated_at = ?, seq = ? WHERE id = ?');
  const updateConversationWithProject = db.prepare('UPDATE chat_conversations SET updated_at = ?, project_id = ?, has_project = 1, seq = ? WHERE id = ?');
  const updateConversationProjectOnly = db.prepare('UPDATE chat_conversations SET project_id = ?, has_project = 1 WHERE id = ?');
  const insertChatMessage = db.prepare('INSERT INTO chat_messages (conversation_id, doc) VALUES (?, ?)');
  const trimChatMessages = db.prepare(`
    DELETE FROM chat_messages
    WHERE conversation_id = ? AND id NOT IN (
      SELECT id FROM chat_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?
    )
  `);
  const countConversations = db.prepare('SELECT COUNT(*) AS n FROM chat_conversations');
  const trimConversations = db.prepare(`
    DELETE FROM chat_conversations
    WHERE id NOT IN (
      SELECT id FROM chat_conversations ORDER BY updated_at DESC, seq DESC LIMIT ?
    )
  `);

  const readKv = (key, fallback) => {
    const row = selectKv.get(key);
    return row ? JSON.parse(row.value) : fallback;
  };

  function rowToSummary(row, messageCount = row.messageCount) {
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt,
      ...(row.hasProject ? { projectId: row.projectId ?? null } : {}),
      messageCount
    };
  }

  function rowToDetails(row) {
    const messages = selectConversationMessages.all(row.id).map(entry => JSON.parse(entry.doc));
    return {
      id: row.id,
      title: row.title,
      updatedAt: row.updatedAt,
      messages,
      ...(row.hasProject ? { projectId: row.projectId ?? null } : {})
    };
  }

  function chatUsage(day, limit) {
    const daily = readKv('chat.daily', null);
    const used = daily?.day === day ? daily.used : 0;
    return { used, limit, remaining: Math.max(0, limit - used) };
  }

  function writeChat(update) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = update();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Separate daily allowance for the multi-AI panel, counted in model calls.
  function panelUsage(day, limit) {
    const daily = readKv('chat.panel.daily', null);
    const used = daily?.day === day ? daily.used : 0;
    return { used, limit, remaining: Math.max(0, limit - used - reservedFor(day)) };
  }

  // Calls held for requests in progress. Kept in memory only: `used` (persisted) counts real calls,
  // so a stopped process never leaves unmade calls charged for the day.
  let panelReserved = { day: null, count: 0 };
  const reservedFor = day => panelReserved.day === day ? panelReserved.count : 0;

  // Hold `count` calls so concurrent requests cannot overspend; false (nothing held) when fewer remain.
  function reservePanel({ day, limit, count }) {
    if (panelUsage(day, limit).remaining < count) return false;
    panelReserved = { day, count: reservedFor(day) + count };
    return true;
  }

  // A held call was really started: it becomes used.
  function recordPanelCall({ day }) {
    writeChat(() => {
      const daily = readKv('chat.panel.daily', null);
      // A request that began before midnight must not overwrite a newer day's counter.
      if (daily?.day && daily.day > day) return;
      const used = daily?.day === day ? daily.used : 0;
      upsertKv.run('chat.panel.daily', JSON.stringify({ day, used: used + 1 }));
    });
    if (panelReserved.day === day) panelReserved.count = Math.max(0, panelReserved.count - 1);
  }

  // Give back held calls that were never made.
  function releasePanel({ day, count }) {
    if (!(count > 0) || panelReserved.day !== day) return;
    panelReserved.count = Math.max(0, panelReserved.count - count);
  }

  const chatHistory = () => readKv('chat.history', []);

  // Newest first; equal timestamps keep the later-created conversation first.
  function listConversations(limit = conversationListLimit) {
    const count = Math.min(conversationListLimit, Math.max(0, Math.trunc(Number(limit)) || 0));
    if (!count) return [];
    return selectConversationSummaries.all(count).map(row => rowToSummary(row));
  }

  function getConversation(id) {
    const row = selectConversationRow.get(id);
    return row ? rowToDetails(row) : null;
  }

  function updateConversationProject(id, projectId) {
    if (projectId === undefined) return getConversation(id);
    return writeChat(() => {
      const existing = selectConversationRow.get(id);
      if (!existing) return null;
      updateConversationProjectOnly.run(projectId ?? null, id);
      return rowToDetails(selectConversationRow.get(id));
    });
  }

  // Job updates require an existing conversation and commit with the job's notification key.
  // Other messages may create a conversation with the supplied title.
  function appendConversation({ id, title, at, messages, projectId }, notification) {
    let notifiedKeys, jobDoc;
    const result = writeChat(() => {
      let existing = selectConversationRow.get(id);
      if (notification) {
        if (!existing) return null;
        const { job, key } = notification;
        const row = selectJob.get(job.id);
        const keys = row ? JSON.parse(row.doc).chatNotifiedKeys ?? [] : [];
        if (keys.includes(key)) return null;
        notifiedKeys = [...keys, key];
        jobDoc = JSON.stringify({ ...job, chatNotifiedKeys: notifiedKeys });
        upsertJob.run(job.id, job.status, job.createdAt || at, jobDoc);
      }
      const seq = selectNextConversationSeq.get().next;
      if (!existing) {
        const hasProject = projectId !== undefined ? 1 : 0;
        insertConversationRow.run(id, title || conversationTitle(''), at, hasProject ? (projectId ?? null) : null, hasProject, seq);
      } else if (projectId !== undefined) {
        updateConversationWithProject.run(at, projectId ?? null, seq, id);
      } else {
        updateConversationRow.run(at, seq, id);
      }
      for (const message of messages) {
        insertChatMessage.run(id, JSON.stringify(message));
      }
      let messageCount = countConversationMessages.get(id).n;
      if (messageCount > conversationMessageKeep) {
        trimChatMessages.run(id, id, conversationMessageKeep);
        messageCount = conversationMessageKeep;
      }
      if (countConversations.get().n > conversationKeep) {
        trimConversations.run(conversationKeep);
      }
      const saved = selectConversationRow.get(id);
      return saved ? rowToSummary(saved, messageCount) : null;
    });
    if (jobDoc) {
      notification.job.chatNotifiedKeys = notifiedKeys;
      written.set('job:' + notification.job.id, jobDoc);
    }
    return result;
  }

  // Migrate legacy kv['chat.conversations'] JSON array and kv['chat.history'] into indexed tables once.
  function migrateChatStorage() {
    const legacyBlob = selectKv.get('chat.conversations');
    const historyMigrated = readKv('chat.conversations.migrated', false);
    if (!legacyBlob && historyMigrated) return;
    writeChat(() => {
      let seq = selectNextConversationSeq.get().next;
      const blobRow = selectKv.get('chat.conversations');
      if (blobRow) {
        const list = JSON.parse(blobRow.value);
        if (Array.isArray(list)) {
          for (const item of list) {
            if (!item || typeof item.id !== 'string') continue;
            if (selectConversationRow.get(item.id)) continue;
            const hasProject = Object.hasOwn(item, 'projectId') && item.projectId !== undefined ? 1 : 0;
            insertConversationRow.run(
              item.id,
              item.title || conversationTitle(''),
              Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
              hasProject ? (item.projectId ?? null) : null,
              hasProject,
              seq++
            );
            const msgs = Array.isArray(item.messages) ? item.messages.slice(-conversationMessageKeep) : [];
            for (const msg of msgs) insertChatMessage.run(item.id, JSON.stringify(msg));
          }
        }
        deleteKv.run('chat.conversations');
      }
      if (!readKv('chat.conversations.migrated', false)) {
        const history = chatHistory();
        if (history.length) {
          const messages = history.flatMap(item => [
            { id: item.id + ':user', role: 'user', content: String(item.message ?? ''), at: item.at },
            ...(typeof item.reply === 'string' ? [{ id: item.id + ':assistant', role: 'assistant', content: item.reply, at: item.at, card: item.card ?? null }] : [])
          ]).slice(-conversationMessageKeep);
          const legacyId = randomUUID();
          insertConversationRow.run(legacyId, legacyConversationTitle, history.at(-1).at ?? Date.now(), null, 0, seq++);
          for (const msg of messages) insertChatMessage.run(legacyId, JSON.stringify(msg));
        }
        upsertKv.run('chat.conversations.migrated', 'true');
      }
      if (countConversations.get().n > conversationKeep) trimConversations.run(conversationKeep);
    });
  }
  migrateChatStorage();

  function beginChat({ id, at, message, day, limit }) {
    return writeChat(() => {
      const daily = chatUsage(day, limit);
      if (!daily.remaining) return false;
      upsertKv.run('chat.daily', JSON.stringify({ day, used: daily.used + 1 }));
      const history = chatHistory();
      history.push({ id, at, message });
      upsertKv.run('chat.history', JSON.stringify(history.slice(-chatHistoryLimit)));
      return true;
    });
  }

  function finishChat(id, { reply, card }) {
    writeChat(() => {
      const history = chatHistory();
      const exchange = history.find(item => item.id === id);
      if (!exchange) return;
      Object.assign(exchange, { reply, card });
      upsertKv.run('chat.history', JSON.stringify(history));
    });
  }

  // A chat cancelled before any answer is not counted: undo what beginChat wrote.
  function cancelChat(id, day) {
    writeChat(() => {
      const history = chatHistory();
      const index = history.findIndex(item => item.id === id);
      if (index < 0) return;
      history.splice(index, 1);
      upsertKv.run('chat.history', JSON.stringify(history));
      const daily = readKv('chat.daily', null);
      if (daily?.day === day && daily.used > 0) upsertKv.run('chat.daily', JSON.stringify({ day, used: daily.used - 1 }));
    });
  }

  function load(fallback) {
    const settings = selectKv.get('settings');
    if (!settings) return migrateJson(fallback);
    const usage = selectKv.get('usage');
    const projects = db.prepare('SELECT doc FROM projects').all().map(row => JSON.parse(row.doc));
    const jobs = db.prepare('SELECT doc FROM jobs ORDER BY created_at').all().map(row => JSON.parse(row.doc));
    const state = { settings: JSON.parse(settings.value), usage: usage ? JSON.parse(usage.value) : {}, projects, jobs };
    remember(state);
    return state;
  }

  // First run after the SQLite switch: import state.json once and keep the old file as a backup.
  function migrateJson(fallback) {
    const file = path.join(dataDir, 'state.json');
    let state = fallback;
    if (existsSync(file)) {
      state = { ...fallback, ...JSON.parse(readFileSync(file, 'utf8')) };
      persist(state);
      renameSync(file, file + '.migrated');
    }
    return state;
  }

  function remember(state) {
    written.clear();
    written.set('kv:settings', JSON.stringify(state.settings));
    written.set('kv:usage', JSON.stringify(state.usage || {}));
    for (const project of state.projects || []) written.set('project:' + project.id, JSON.stringify(project));
    for (const job of state.jobs || []) written.set('job:' + job.id, JSON.stringify(job));
  }

  function writeKvIfChanged(key, value) {
    const text = JSON.stringify(value);
    if (written.get('kv:' + key) !== text) {
      upsertKv.run(key, text);
      written.set('kv:' + key, text);
    }
  }

  function writeProjectIfChanged(project) {
    const key = 'project:' + project.id;
    const text = JSON.stringify(project);
    if (written.get(key) !== text) {
      upsertProject.run(project.id, text);
      written.set(key, text);
    }
  }

  function writeJobIfChanged(job) {
    const key = 'job:' + job.id;
    const text = JSON.stringify(job);
    if (written.get(key) !== text) {
      upsertJob.run(job.id, job.status, job.createdAt || Date.now(), text);
      written.set(key, text);
    }
  }

  // Writes only rows whose JSON changed since the last save.
  // When `scope` is passed ({ jobIds, projectIds, settings, usage, deletedJobIds, deletedProjectIds }),
  // only those dirty entities are inspected and serialized (O(1) per hot-path save).
  function persist(state, scope) {
    db.exec('BEGIN');
    try {
      if (scope) {
        if (scope.settings) writeKvIfChanged('settings', state.settings);
        if (scope.usage) writeKvIfChanged('usage', state.usage || {});
        if (scope.projectIds) {
          const wanted = new Set(scope.projectIds);
          for (const project of state.projects || []) {
            if (wanted.has(project.id)) writeProjectIfChanged(project);
          }
        }
        if (scope.jobIds) {
          const wanted = new Set(scope.jobIds);
          for (const job of state.jobs || []) {
            if (wanted.has(job.id)) writeJobIfChanged(job);
          }
        }
        if (scope.deletedProjectIds) {
          for (const id of scope.deletedProjectIds) {
            deleteProject.run(id);
            written.delete('project:' + id);
          }
        }
        if (scope.deletedJobIds) {
          for (const id of scope.deletedJobIds) {
            deleteJob.run(id);
            deleteJobSteps.run(id);
            written.delete('job:' + id);
          }
        }
      } else {
        const live = new Set(['kv:settings', 'kv:usage']);
        writeKvIfChanged('settings', state.settings);
        writeKvIfChanged('usage', state.usage || {});
        for (const project of state.projects || []) {
          live.add('project:' + project.id);
          writeProjectIfChanged(project);
        }
        for (const job of state.jobs || []) {
          live.add('job:' + job.id);
          writeJobIfChanged(job);
        }
        for (const key of [...written.keys()]) {
          if (live.has(key)) continue;
          const [kind, id] = key.split(/:(.*)/s);
          if (kind === 'project') deleteProject.run(id);
          if (kind === 'job') { deleteJob.run(id); deleteJobSteps.run(id); }
          written.delete(key);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function startStep({ jobId, role, provider, round, action, startedAt = Date.now() }) {
    return Number(insertStep.run(jobId, role, provider, round || 0, 'running', startedAt, action || null).lastInsertRowid);
  }

  function finishStep(id, { status, usage, error }) {
    updateStep.run(status, Date.now(), usage?.inputTokens ?? null, usage?.outputTokens ?? null, usage?.costUsd ?? null, usage?.billing ?? null,
      error ? String(error).slice(0, 1000) : null, usage?.model ? String(usage.model).slice(0, 120) : null, id);
  }

  // Steps left "running" by a crash are closed so totals stay honest.
  function closeOpenSteps() {
    closeStepsStmt.run(Date.now());
  }

  // Spend since a time, for the daily budget. Subscription rows count only when asked to.
  function spendSince(since, includeSubscription) {
    return selectSpend.get(since, includeSubscription ? 1 : 0).total;
  }

  // Per AI and role: how many finished steps, how many succeeded, and the average time of the successful ones.
  // The router uses this once a pair has enough samples; interrupted and cancelled steps say nothing about the AI.
  function providerStats(since) {
    const rows = selectProviderStats.all(since);
    return new Map(rows.map(row => [row.provider + ':' + row.role, { n: row.n, done: row.done, avgMs: row.avg_ms }]));
  }

  // Every AI step in a time window, newest first, for the stats page. Aggregation happens in stats.js.
  function stepsSince(since, until = Date.now()) {
    return selectStepsSince.all(since, until);
  }

  function steps(jobId) {
    return db.prepare('SELECT * FROM steps WHERE job_id = ? ORDER BY id').all(jobId);
  }

  function monitorSteps(jobId) {
    return selectMonitorSteps.all(jobId);
  }

  function close() {
    db.close();
  }

  return { load, persist, startStep, finishStep, closeOpenSteps, steps, monitorSteps, stepsSince, spendSince, providerStats,
    listConversations, getConversation, appendConversation, updateConversationProject, chatUsage, chatHistory, beginChat, finishChat, cancelChat,
    panelUsage, reservePanel, recordPanelCall, releasePanel, close };
}
