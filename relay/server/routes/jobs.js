import path from 'node:path';
import {
  busy, checkExternalMerge, cleanup, cleanupStaleWorktrees, mergeCheck, mergeJob, publicJob, queueMerge, resultRef,
  reviewDetails, staleWorktreeJobs
} from '../merge.js';
import { createJob, drain, hasIntegratedBuild } from '../pipeline.js';
import { jobWait } from '../calls.js';
import { cardToJob, evaluateAcceptance, taskCardSchema, validateCard } from '../cards.js';
import {
  addEvent, approvals, closeJobStages, findJob, finishBeforeRestart, finishMergeApproval, jobWrites, queueWaits,
  requireJobIntake, requiresMergeApproval, restartController, save, state, stopJob, store, waitingForMergeApproval, workers
} from '../runtime.js';

export function registerJobRoutes(app, { git, spawn, existsSync, names, intake }) {
  const { findCardProject, checkCardScope, cardSizeWarnings } = intake;

  app.post('/api/jobs', async (req, res) => {
    const { title, prompt, repo, runChecks, routes, fromJob, type, approvals, cardFrom } = req.body || {};
    // Re-running or resuming a Task Card job keeps what the card asked for: file scope, command checks, AI preferences,
    // budget and its own subtasks. They are rebuilt from the stored card the same way /api/cards builds them.
    // Title, prompt, type, plan approval and the AI table still come from the dialog, where the user can change them.
    const origin = typeof cardFrom === 'string' ? findJob(cardFrom) : null;
    const spec = origin?.card ? cardToJob(origin.card, state.settings) : null;
    const job = await createJob({ title, prompt, repo, routes, fromJob, type, approvals,
      runChecks: runChecks === true || Boolean(spec?.commands.length),
      ...(spec ? {
        card: origin.card, scope: spec.scope, extraChecks: spec.commands, pinned: spec.pinned, profile: spec.profile,
        cardSubtasks: spec.cardSubtasks, budgetUsd: spec.budgetUsd, maxPrompt: Math.max(20_000, origin.prompt.length)
      } : {}) });
    res.status(201).json(publicJob(job));
  });

  // Task Card intake: validate, resolve the project by saved name or path, then queue a job.
  app.post('/api/cards', async (req, res) => {
    const card = req.body?.card ?? req.body;
    const problem = validateCard(card, { maxSubtasks: state.settings.team?.maxSubtasks });
    if (problem) return res.status(400).json({ error: 'Task Card ไม่ถูกต้อง: ' + problem });
    const project = findCardProject(card.project);
    if (!project && !path.isAbsolute(card.project.trim())) {
      return res.status(400).json({ error: 'ไม่พบโปรเจกต์ "' + card.project + '" ใน Relay ใช้ชื่อโปรเจกต์ที่บันทึกไว้หรือพาธเต็มของ repo', projects: state.projects.map(item => item.name) });
    }
    const repo = project?.path ?? card.project.trim();
    const scopeProblem = await checkCardScope(card.scope, repo);
    if (scopeProblem) return res.status(400).json({ error: scopeProblem });
    const spec = cardToJob(card, state.settings);
    // Size warnings never reject the card; any failure while measuring just means no warnings.
    // They are computed before the job exists so the job is saved with them from the start.
    const warnings = await cardSizeWarnings(card, repo).catch(() => []);
    const job = await createJob({ title: spec.title, prompt: spec.prompt, repo, warnings, routes: state.settings.routing?.mode === 'fixed' ? spec.routes : undefined,
      runChecks: Boolean(spec.commands.length || project?.checks?.length), extraChecks: spec.commands,
      maxPrompt: spec.cardSubtasks ? spec.prompt.length : 20_000,
      pinned: spec.pinned, profile: spec.profile, cardSubtasks: spec.cardSubtasks,
      chatConversationId: req.body?.chatConversationId,
      card: { ...card, receivedAt: Date.now() }, budgetUsd: spec.budgetUsd, type: spec.type, scope: spec.scope, approvals: spec.approvals });
    res.status(201).json({ ...publicJob(job), warnings });
  });

  // A compact result for clients like the MCP server: status, stages, review, checks, usage and the diff.
  app.get('/api/jobs/:id/summary', async (req, res) => {
    const job = state.jobs.find(item => item.id === req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    await checkExternalMerge(job);
    if (findJob(req.params.id) !== job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    const ref = resultRef(job);
    const [diffStatText, diff] = ref ? await Promise.all([
      git(job.repo, 'diff', '--stat', job.base, ref, '--').catch(() => ''),
      git(job.repo, 'diff', '--no-ext-diff', job.base, ref, '--').catch(() => '')
    ]) : ['', ''];
    const limit = Math.min(Number(req.query.diffChars) || 20_000, 200_000);
    res.json({ id: job.id, title: job.title, status: job.status, error: job.mergeConflict?.error || job.error || null, repo: job.repo, branch: job.worktree || job.branchKept ? job.branch : null, merged: job.merged || null,
      mergeCommand: (job.worktree || job.branchKept) && !job.merged && !requiresMergeApproval(job) ? `git -C "${job.repo}" merge ${job.branch}` : null,
      type: job.type || 'feature', approval: job.approval || null, plan: job.plan || null, scope: job.scope || null, budgetUsd: job.budgetUsd ?? null,
      ...jobWait(job),
      stages: job.stages || {}, card: job.card ?? null, review: job.review || null,
      ...reviewDetails(job), manualChecks: job.manualChecks ?? {}, acceptance: evaluateAcceptance(job),
      checks: (job.checks || []).map(({ label, code, output, failedTests }) => ({ label, code,
        output: String(output ?? '').slice(-1500), ...(failedTests?.length && { failedTests }) })),
      usage: job.usage || null, startedAt: job.startedAt || null, finishedAt: job.finishedAt || null,
      events: job.events.slice(-15), diffStatText, diff: diff.slice(0, limit), diffTruncated: diff.length > limit });
  });
  app.patch('/api/jobs/:id/acceptance', finishBeforeRestart((req, res) => {
    const job = findJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    const { index, checked } = req.body || {};
    const criteria = job.card?.acceptance;
    if (!Number.isInteger(index) || index < 0 || !Array.isArray(criteria) || index >= criteria.length) {
      return res.status(400).json({ error: 'index ต้องเป็นจำนวนเต็มในช่วงเกณฑ์รับงานของ Task Card' });
    }
    if (criteria[index]?.check !== 'manual') {
      return res.status(400).json({ error: 'ติ๊กได้เฉพาะเกณฑ์รับงานแบบ manual' });
    }
    if (typeof checked !== 'boolean') return res.status(400).json({ error: 'checked ต้องเป็น true หรือ false' });

    job.manualChecks = { ...job.manualChecks, [String(index)]: checked };
    save(undefined, { jobIds: [job.id] });
    res.json({ ok: true, id: job.id, manualChecks: job.manualChecks, acceptance: evaluateAcceptance(job) });
  }));
  app.post('/api/jobs/:id/approve', async (req, res) => {
    const job = state.jobs.find(item => item.id === req.params.id);
    const approval = job?.approval;
    const resolve = job && approvals.get(job.id)?.resolve;
    if (job?.status !== 'waiting_approval' || !approval || (!resolve && !waitingForMergeApproval(job))) {
      return res.status(409).json({ error: 'งานนี้ไม่ได้รออนุมัติ' });
    }
    const { decision, note, kind, requestedAt } = req.body || {};
    // MCP clients can still answer without an identifier. If supplied, both fields must match.
    if ((kind !== undefined || requestedAt !== undefined) &&
        (kind !== approval.kind || requestedAt !== approval.requestedAt)) {
      return res.status(409).json({ error: 'คำขออนุมัติเปลี่ยนแล้ว กรุณาตรวจคำขอล่าสุด' });
    }
    if (!['approve', 'revise', 'reject'].includes(decision)) throw Error('decision ต้องเป็น approve, revise หรือ reject');
    if (decision === 'revise' && approval.kind !== 'plan') throw Error('ขอแก้ได้เฉพาะตอนตรวจแผน');
    const text = typeof note === 'string' ? note.trim().slice(0, 4000) : '';
    if (decision === 'revise' && !text) throw Error('บอกด้วยว่าต้องการให้แก้แผนตรงไหน');
    if (waitingForMergeApproval(job)) {
      if (jobWrites.has(job.id)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
      return restartController.runWrite(() => decideMergeApproval(job, approval, decision, text, res));
    }
    approvals.delete(job.id);
    resolve({ decision, note: text });
    // Let the approval gate publish the job's current state before replying.
    await Promise.resolve();
    res.json({ ok: true, id: job.id, status: job.status });
  });
  function decideMergeApproval(job, approval, decision, note, res) {
    if (decision === 'approve') {
      return queueMerge(job, () => mergeJob(job, approval, res, { approved: true, note }));
    }
    finishMergeApproval(job, 'cancelled');
    addEvent(job, 'ปฏิเสธ merge', 'เก็บ branch ' + job.branch + ' ไว้' + (note ? ' · ' + note : ''));
    return res.json({ ok: true, id: job.id, status: job.status });
  }

  // One more fix round on a finished job's own branch: the open review findings plus the user's note, then test and review again.
  app.post('/api/jobs/:id/fix', async (req, res) => {
    requireJobIntake();
    const job = findJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    if (!['complete', 'needs_review'].includes(job.status)) return res.status(409).json({ error: 'แก้ต่อได้เฉพาะงานที่ทำเสร็จแล้ว' });
    if (job.merged) return res.status(409).json({ error: 'งานนี้ merge แล้ว สั่งงานใหม่แทน' });
    if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
    if (!hasIntegratedBuild(job)) return res.status(409).json({ error: 'งานนี้ยังไม่มีผล Backend และ Frontend ให้แก้ต่อ' });
    const branchExists = await git(job.repo, 'rev-parse', '--verify', 'refs/heads/' + job.branch).then(() => true, () => false);
    if (!branchExists) return res.status(409).json({ error: 'ไม่พบ branch ' + job.branch + ' แล้ว (อาจถูกลบไป) สั่งงานใหม่แทน' });
    const { note, provider } = req.body || {};
    const text = typeof note === 'string' ? note.trim().slice(0, 4000) : '';
    if (provider && !Object.hasOwn(names, provider)) throw Error('AI ที่เลือกไม่ถูกต้อง');
    const findings = (job.review?.findings || []).slice(0, 30);
    if (!findings.length && !text) throw Error('งานนี้ไม่มีปัญหาค้าง บอกด้วยว่าต้องการให้แก้อะไร');
    requireJobIntake();
    if (findJob(job.id) !== job || !['complete', 'needs_review'].includes(job.status) || job.merged || busy(job)) {
      return res.status(409).json({ error: 'สถานะงานเปลี่ยนไป กรุณาตรวจงานล่าสุดก่อนสั่งแก้ต่อ' });
    }
    delete job.mergeConflict;
    delete job.acknowledgedAt;
    if (!job.reviewHistory?.length && job.review) {
      job.monitorLegacyReview ??= { ...job.review, round: (job.round || 0) + 1, startedAt: job.startedAt, at: job.finishedAt };
    }
    job.fixRequest = { note: text, provider: provider || null, findings, at: Date.now(), round: (job.round || 0) + 1 };
    job.diffStat = null;
    job.status = 'queued';
    job.resuming = true;
    job.error = null;
    job.finishedAt = null;
    addEvent(job, 'แก้ต่อ', 'ผู้ใช้สั่งแก้ต่ออีกรอบ' + (findings.length ? ' · ปัญหาค้าง ' + findings.length + ' ข้อ' : '') +
      (provider ? ' · ให้ ' + names[provider] + ' แก้' : '') + (text ? ' · ' + text : ''));
    setImmediate(drain);
    res.json(publicJob(job));
  });
  // The user saw a merged job that still had open review items and accepts it. Only records the time;
  // status, review and acceptance results stay as they were.
  app.post('/api/jobs/:id/acknowledge', finishBeforeRestart((req, res) => {
    const job = findJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    if (job.status !== 'needs_review' || !job.merged) {
      return res.status(400).json({ error: 'รับทราบได้เฉพาะงานที่ merge แล้วและยังมีสถานะต้องตรวจเพิ่มเท่านั้น' });
    }
    job.acknowledgedAt ??= Date.now();
    save(undefined, { jobIds: [job.id] });
    res.json(publicJob(job));
  }));
  app.get('/api/jobs/:id/steps', (req, res) => res.json(store.steps(req.params.id)));
  app.get('/api/cards/schema', (_req, res) => res.json(taskCardSchema));

  app.get('/api/jobs/:id/diff', async (req, res) => {
    const job = state.jobs.find(item => item.id === req.params.id);
    if (!job || !resultRef(job)) return res.status(404).json({ error: 'ยังไม่มีผลลัพธ์ของงานนี้' });
    const diff = await git(job.repo, 'diff', '--no-ext-diff', job.base, resultRef(job), '--');
    res.json({ diff: diff.slice(0, 300_000), truncated: diff.length > 300_000 });
  });

  app.get('/api/jobs/:id/merge-check', async (req, res) => {
    const job = findJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
    res.json((await mergeCheck(job)).check);
  });

  app.post('/api/jobs/:id/merge', finishBeforeRestart((req, res) => {
    const job = findJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'ไม่พบงานนี้' });
    if (busy(job)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
    return queueMerge(job, () => mergeJob(job, req.body, res));
  }));

  app.post('/api/jobs/:id/open', (req, res) => {
    const job = findJob(req.params.id);
    if (!job?.worktree || !existsSync(job.worktree)) return res.status(404).json({ error: 'ไม่มีโฟลเดอร์ worktree ของงานนี้' });
    spawn(process.platform === 'win32' ? 'explorer.exe' : 'xdg-open', [job.worktree], { detached: true, stdio: 'ignore' }).unref();
    res.json({ ok: true });
  });
  async function cleanupJob(req, res, remove) {
    const job = findJob(req.params.id);
    if (!job || busy(job)) return res.status(409).json({ error: (remove ? 'ลบ' : 'ล้าง') + 'งานที่ยังทำงานอยู่ไม่ได้' });
    jobWrites.set(job.id, 'cleanup');
    try {
      await cleanup(job, req.body?.deleteBranch === true);
      if (!remove) return res.json(publicJob(job));
      state.jobs = state.jobs.filter(item => item !== job);
      save(undefined, { deletedJobIds: [job.id] });
      res.json({ ok: true });
    } finally {
      jobWrites.delete(job.id);
    }
  }
  app.post('/api/jobs/cleanup-stale', finishBeforeRestart(async (req, res) => {
    const rawDays = req.body?.olderThanDays;
    const olderThanDays = rawDays === undefined ? 0 : Number(rawDays);
    if (!Number.isInteger(olderThanDays) || olderThanDays < 0 || olderThanDays > 365) {
      throw Error('olderThanDays ต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 365');
    }
    const result = await cleanupStaleWorktrees({ olderThanDays });
    res.json({ ok: true, ...result, staleWorktrees: staleWorktreeJobs().length });
  }));
  app.post('/api/jobs/:id/cleanup', finishBeforeRestart((req, res) => cleanupJob(req, res, false)));
  app.delete('/api/jobs/:id', finishBeforeRestart((req, res) => cleanupJob(req, res, true)));
  app.post('/api/jobs/:id/cancel', (req, res) => {
    const job = state.jobs.find(item => item.id === req.params.id);
    if (!job || !['queued', 'running', 'waiting_approval'].includes(job.status)) return res.status(409).json({ error: 'งานนี้หยุดไม่ได้แล้ว' });
    if (jobWrites.has(job.id)) return res.status(409).json({ error: 'งานกำลังดำเนินการอยู่' });
    if (workers.has(job.id)) stopJob(job, Error('ผู้ใช้หยุดงาน'));
    else {
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      queueWaits.delete(job.id);
      closeJobStages(job, 'cancelled');
      save(job, { jobIds: [job.id] });
      setImmediate(drain);
    }
    res.json(publicJob(job));
  });
}
