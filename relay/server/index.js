import express from 'express';
import spawn from 'cross-spawn';
import path from 'node:path';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { git, repository } from './git.js';
import { configureMerge, pruneStaleWorktrees, scanExternalMerges } from './merge.js';
import { createJob, drain } from './pipeline.js';
import { npm } from './checks.js';
import { changedFileNames } from './review.js';
import * as chatProviders from './providers.js';
import { listModels, names, refreshClaudeCode, refreshCodex } from './providers.js';
import { restartMessages } from './restart.js';
import {
  closeStore, configureRuntime, defaults, initializeState, isRestarting, jobWrites, monitor, reopenStore, root, save,
  shutdownError, state, store, workers
} from './runtime.js';
import { jobWait, publicQuotas } from './calls.js';
import { createCardIntake } from './routes/cardIntake.js';
import { registerChatRoutes } from './routes/chat.js';
import { registerJobRoutes } from './routes/jobs.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSystemRoutes, restartActions } from './routes/system.js';

// createJob, defaults, jobWrites, publicQuotas, save, state, store and workers are imported for tests that
// append their own exports to this module.
export { findingKey, reviewStalled, splitReviewDiff } from './review.js';

const restartHandoff = process.env.RELAY_RESTART_HANDOFF === '1' && typeof process.send === 'function';
if (restartHandoff) delete process.env.RELAY_RESTART_HANDOFF;
let httpServer;
let acceptingRequests = false;
configureRuntime({ closeServer, reopenServer, jobWait });
configureMerge({ npm, changedFileNames });

const app = express();
let port = Number(process.env.RELAY_PORT || 4782);
const host = '127.0.0.1';
app.disable('x-powered-by');
app.use((req, res, next) => {
  if (![host + ':' + port, 'localhost:' + port].includes(req.get('host'))) return res.sendStatus(403);
  if (!acceptingRequests) return res.status(503).json({ error: 'Relay กำลังเริ่มทำงาน' });
  if (req.method !== 'GET') {
    const restartAction = req.method === 'POST' && restartActions.has(req.path);
    const origin = req.get('origin');
    const emptyBody = !req.get('transfer-encoding') && Number(req.get('content-length') || 0) === 0;
    if ((origin && origin !== 'http://' + req.get('host')) ||
        (!req.is('application/json') && !(restartAction && emptyBody))) return res.sendStatus(403);
  }
  next();
});
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => {
  if (isRestarting() && req.method !== 'GET' &&
      !(req.method === 'POST' && restartActions.has(req.path))) return res.status(503).json({ error: shutdownError });
  next();
});

// Routes get the modules tests replace (git, providers, child processes, fs) from here.
const intake = createCardIntake({ git, repository });
const { chatPanelState } = registerChatRoutes(app, { chatProviders, intake });
registerSystemRoutes(app, { names, listModels, refreshCodex, refreshClaudeCode, refreshAntigravity: chatProviders.refreshAntigravity, chatPanelState });
registerSettingsRoutes(app, { names });
registerJobRoutes(app, { git, spawn, existsSync, names, intake });
registerProjectRoutes(app, { git, repository, spawn, existsSync, readdirSync, statSync, writeFileSync });
app.use(express.static(path.join(root, 'dist')));
app.use((error, _req, res, _next) => res.status(error.status === 503 ? 503 : 400).json({ error: error.message.slice(0, 1800) }));

async function closeServer() {
  monitor.close();
  if (httpServer?.listening) {
    await new Promise((resolve, reject) => {
      httpServer.close(error => error ? reject(error) : resolve());
      httpServer.closeAllConnections();
    });
  }
  closeStore();
}

async function listen() {
  // On Windows a recently closed listener can briefly leave the port unavailable.
  for (let attempt = 0; ; attempt++) {
    try {
      httpServer = await new Promise((resolve, reject) => {
        const server = app.listen(port, host, error => error ? reject(error) : resolve(server));
      });
      port = httpServer.address().port;
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || attempt >= 8) throw error;
      await delay(125);
    }
  }
}

async function reopenServer() {
  acceptingRequests = false;
  // Reclaim the port before touching SQLite. If another Relay took the port, listen fails here and this
  // process leaves that Relay's database alone.
  if (!httpServer?.listening) await listen();
  reopenStore();
  // Serve requests only once the state is restored.
  acceptingRequests = true;
}

async function startServer() {
  await listen();
  // A process waiting for the port must leave the live server's database alone.
  initializeState();
  if (restartHandoff) {
    if (!process.connected) throw Error('ขาดการเชื่อมต่อกับ Relay ตัวเดิมก่อนส่งสัญญาณพร้อม');
    // Stay closed to requests until the parent accepts readiness and releases the IPC channel.
    await new Promise((resolve, reject) => {
      process.once('disconnect', resolve);
      process.send({ type: restartMessages.ready }, error => { if (error) reject(error); });
    });
  }
  acceptingRequests = true;
  console.log('Relay · http://' + host + ':' + port);
  const refreshProviders = () => { void refreshCodex(root); void refreshClaudeCode(root); void chatProviders.refreshAntigravity?.(root); };
  refreshProviders();
  setInterval(refreshProviders, 180_000).unref();
  void scanExternalMerges().then(() => pruneStaleWorktrees());
  setInterval(scanExternalMerges, 5 * 60_000).unref();
  setInterval(() => { void pruneStaleWorktrees(); }, 6 * 3600_000).unref();
  void drain();
}

const serverReady = startServer();
void serverReady.catch(error => {
  console.error('เปิด Relay ไม่สำเร็จ · ' + error.message);
  if (restartHandoff && process.connected) {
    process.send({ type: restartMessages.failed, error: error.message }, () => process.exit(1));
    return;
  }
  process.exit(1);
});
