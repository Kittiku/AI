import { checkExternalMerge, publicJob, staleWorktreeJobs } from '../merge.js';
import { buildStats } from '../stats.js';
import { autoCandidates, publicQuotas, routingStats } from '../calls.js';
import { activeJobs, findJob, monitor, restartController, roles, root, serverBoot, state, store } from '../runtime.js';

export const restartPath = '/api/system/restart';
export const restartActions = new Set([restartPath, restartPath + '/cancel']);

export function registerSystemRoutes(app, { names, listModels, refreshCodex, refreshClaudeCode, refreshAntigravity, chatPanelState }) {
  app.get('/api/monitor', (req, res) => monitor.json(req, res));
  app.get('/api/monitor/events', (req, res) => monitor.events(req, res));
  async function jobMonitor(req, res) {
    const job = findJob(req.params.id);
    if (job) await checkExternalMerge(job);
    return monitor.jobJson(req, res);
  }
  app.get('/api/monitor/jobs/:id', jobMonitor);
  app.get('/api/jobs/:id/monitor', jobMonitor);

  function restartPayload(restart = restartController.getState()) {
    return { server: serverBoot, restart };
  }
  app.get('/api/health', (_req, res) => res.set('Cache-Control', 'no-store').json({
    ok: true, ...serverBoot, restart: restartController.getState()
  }));
  app.get(restartPath, (_req, res) => res.set('Cache-Control', 'no-store').json(restartPayload()));
  app.post(restartPath, async (req, res) => {
    const { jobId, reason } = req.body || {};
    const job = typeof jobId === 'string' ? findJob(jobId) : null;
    const message = (typeof reason === 'string' && reason.trim().slice(0, 400)) || job?.title || null;
    const restart = await restartController.requestRestart({ source: 'manual', reason: message });
    if (restart.status === 'failed') {
      return res.status(500).json({ ok: false, error: restart.error, ...restartPayload(restart) });
    }
    res.status(202).json({ ok: true, ...restartPayload(restart) });
  });
  app.post(restartPath + '/cancel', (_req, res) => {
    const restart = restartController.cancelRestart();
    if (restart.status === 'restarting') {
      return res.status(409).json({ ok: false, error: 'Relay กำลังรีสตาร์ทอยู่ ไม่สามารถยกเลิกได้', ...restartPayload(restart) });
    }
    res.json({ ok: true, ...restartPayload(restart) });
  });
  app.get('/api/state', (_req, res) => res.json({
    ...state, jobs: state.jobs.map(publicJob), activeJobs: activeJobs().map(publicJob),
    usage: undefined, quotas: publicQuotas(), chatPanel: chatPanelState(), staleWorktrees: staleWorktreeJobs().length, ...restartPayload()
  }));
  app.get('/api/models', async (_req, res) => res.set('Cache-Control', 'no-store').json(await listModels(root)));
  app.post('/api/quota/refresh', async (_req, res) => { await Promise.all([refreshCodex(root), refreshClaudeCode(root), refreshAntigravity?.(root)]); res.json(publicQuotas()); });
  // AI usage statistics for the stats page: which AI and model did what kind of work, how often, how fast and at what cost.
  app.get('/api/stats', (req, res) => {
    const days = Math.min(365, Math.max(1, Math.round(Number(req.query.days) || 30)));
    const now = Date.now();
    const jobs = new Map(state.jobs.map(job => [job.id, job.title]));
    const jobStatuses = new Map(state.jobs.map(job => [job.id, job.status]));
    res.json(buildStats(store.stepsSince(now - days * 86_400_000, now + 1), { jobs, jobStatuses, now, days, providers: Object.keys(names) }));
  });
  // What automatic routing would pick right now for each role, with the scores and the data behind them.
  app.get('/api/routing/preview', (_req, res) => {
    const values = publicQuotas();
    const now = Date.now();
    const stats = routingStats();
    const rolesView = {};
    for (const role of Object.keys(roles)) {
      const list = autoCandidates(role, state.settings, null, values, now, {}, stats);
      rolesView[role] = { ranking: list.decision.ranking, skipped: list.decision.skipped };
    }
    res.json({ mode: state.settings.routing.mode, profile: state.settings.routing.profile, minSamples: state.settings.routing.minSamples,
      roles: rolesView, stats: [...stats].map(([key, value]) => ({ key, ...value })) });
  });
}
