// Pure logic for the job pipeline map (display only). It turns a monitor job plus the stored job
// (review history, error, round limit) into node statuses, edges, back edges and a one-line summary.

const providerNames = { claudecode: 'Claude Code', codex: 'Codex', gemini: 'Gemini', antigravity: 'Antigravity', reused: 'ใช้ของเดิม' };
export const stageLabels = {
  prepare: 'เตรียมงาน', plan: 'วางแผน', backend: 'Backend', frontend: 'Frontend', integrate: 'รวมงาน',
  checks: 'ทดสอบ', review: 'รีวิว', delivery: 'ส่งมอบ'
};
export const statusTexts = {
  pending: 'ยังไม่เริ่ม', running: 'กำลังทำ', waiting: 'รอ', done: 'เสร็จ', failed: 'ล้มเหลว',
  skipped: 'ข้าม', redo: 'รอทำซ้ำ', review_needed: 'รอคุณตรวจ'
};
const approvalNames = { plan: 'แผน', budget: 'งบงาน', daily_budget: 'งบรายวัน', before_merge: 'merge' };
const lanes = ['backend', 'frontend'];
const downstream = ['integrate', 'checks', 'review', 'delivery'];
const fixingStatuses = new Set(['queued', 'running', 'waiting_approval']);
const roundNumber = value => Number.isInteger(value) && value >= 0 ? value : null;

export function mapStageStatus(status) {
  switch (status) {
    case 'running': case 'retrying': return 'running';
    case 'waiting': return 'waiting';
    case 'done': return 'done';
    case 'warning': return 'review_needed';
    case 'failed': case 'cancelled': return 'failed';
    case 'skipped': return 'skipped';
    default: return 'pending';
  }
}

const isRejected = review => Boolean(review) && (review.ok === false ||
  (review.ok === undefined && Array.isArray(review.findings) && review.findings.length > 0));

function reviewEntries(job, monitorRounds, reviewStage) {
  const history = Array.isArray(job?.reviewHistory) ? job.reviewHistory : [];
  const storedReview = job?.stages?.review;
  const last = history.at(-1);
  const recordedRound = last?.round ?? (history.length || 1);
  const requestedRound = roundNumber(job?.fixRequest?.round);
  let workerRound = null;
  if (job?.status === 'needs_review' || job?.status === 'complete') workerRound = roundNumber(job.round);
  else if (requestedRound !== null) workerRound = requestedRound - 1;
  else if (storedReview?.status === 'done' || (storedReview?.status === 'failed' && job?.review?.partial)) {
    workerRound = roundNumber(storedReview.round);
  }
  // Review history can start after the initial review for an older job.
  const offset = workerRound === null ? 0 : Math.max(0, workerRound + 1 - recordedRound);
  const entries = new Map(history.map((review, index) => [
    (review.round ?? index + 1) + offset, review
  ]));
  if (job?.review) {
    const round = recordedRound + offset;
    entries.set(round, { ...job.review, ...entries.get(round) });
  }
  for (const entry of monitorRounds) {
    if (entry.findings?.length) {
      entries.set(entry.round, { ...entries.get(entry.round), ok: false, findings: entry.findings });
    }
  }
  // A completed live review with no findings can arrive before the matching stored result.
  if (reviewStage?.status === 'done' && roundNumber(reviewStage.round) !== null) {
    const round = reviewStage.round + 1;
    if (monitorRounds.some(entry => entry.round === round) && !entries.has(round)) {
      entries.set(round, { ok: true, findings: [] });
    }
  }
  return [...entries].sort(([left], [right]) => left - right)
    .map(([round, review]) => ({ ...review, round }));
}

function findingsByLane(review, laneKeys) {
  const counts = new Map();
  const findings = Array.isArray(review?.findings) ? review.findings : [];
  for (const finding of findings) {
    const owner = finding && typeof finding === 'object' ? finding.owner : null;
    const owners = owner === 'single' ? ['backend'] : laneKeys.includes(owner) ? [owner] : laneKeys;
    for (const lane of owners) counts.set(lane, (counts.get(lane) ?? 0) + 1);
  }
  return counts;
}

function nodeText(stage, status, label) {
  if (status === 'waiting') {
    return stage?.action === 'wait_approval' ? 'รออนุมัติ' : stage?.action === 'wait_quota' ? 'รอโควตา' : statusTexts.waiting;
  }
  if (status === 'skipped') return stage?.key === 'checks' ? 'ข้ามการทดสอบ' : statusTexts.skipped;
  if (status === 'running') {
    const base = stage?.status === 'retrying' ? 'กำลังลองใหม่' : statusTexts.running;
    return stage?.round > 0 ? base + ' · แก้รอบ ' + stage.round : base;
  }
  return statusTexts[status] || label;
}

export function buildPipeline({ monitorJob, job, roundLimit } = {}) {
  const stages = monitorJob?.stages ?? Object.entries(job?.stages ?? {}).map(([key, stage]) => ({ ...stage, key }));
  const byKey = Object.fromEntries(stages.map(stage => [stage.key, stage]));
  const single = Boolean(monitorJob?.single ?? job?.single);
  const laneKeys = single ? ['backend'] : lanes;
  const jobStatus = monitorJob?.status ?? job?.status;
  const approval = jobStatus === 'waiting_approval' ? monitorJob?.approval ?? job?.approval : null;

  const monitorRounds = (monitorJob?.roundHistory ?? []).filter(entry => Number.isInteger(entry?.round) && entry.round > 0);
  const entries = reviewEntries(job, monitorRounds, byKey.review);
  const last = entries.at(-1);
  const partial = last?.partial === true;
  const limit = roundNumber(job?.roundLimit ?? job?.settings?.maxRounds ?? roundLimit);
  const rejections = entries.filter(review => isRejected(review) && review.partial !== true && review.findings?.length)
    .map(review => ({ round: review.round, counts: findingsByLane(review, laneKeys) }));
  const frozen = jobStatus === 'needs_review' && !partial && isRejected(last) && limit !== null && last.round - 1 >= limit;
  // A review in public round N is fixed in worker round N, since worker rounds start at zero.
  const fixRound = last?.round ?? 0;
  const currentRound = Math.max(job?.fixRequest?.round ?? job?.round ?? 0,
    ...monitorRounds.map(entry => entry.round - 1), ...stages.map(stage => stage.round ?? 0));
  const needsRedo = rejections.at(-1)?.round === fixRound && currentRound <= fixRound && fixingStatuses.has(jobStatus) &&
    approval?.kind !== 'before_merge' && (limit === null || fixRound <= limit || currentRound >= fixRound);
  const targets = needsRedo ? rejections.at(-1).counts : new Map();
  const activeSides = new Set([...targets.keys()].filter(key => {
    const stage = byKey[key];
    return mapStageStatus(stage?.status) !== 'failed' &&
      !(['done', 'skipped'].includes(stage?.status) && stage.round >= fixRound);
  }));

  const checkingFix = downstream.slice(1).some(key => byKey[key]?.round >= fixRound && byKey[key].status !== 'pending');
  const partialNeedsReview = partial && (jobStatus === 'needs_review' ||
    (currentRound < fixRound && !['running', 'waiting', 'retrying'].includes(byKey.review?.status)));

  const keys = ['prepare', 'plan', ...laneKeys, ...downstream];
  const nodes = keys.map(key => {
    const stage = byKey[key];
    let status = mapStageStatus(stage?.status);
    if (key === 'checks' && !stage && job?.runChecks === false) status = 'skipped';
    if (key === 'delivery' && !stage && jobStatus === 'needs_review') status = 'review_needed';
    if (needsRedo) {
      const staleResult = (stage?.round ?? -1) < fixRound;
      if (activeSides.has(key) && (status === 'pending' || (staleResult && ['done', 'skipped'].includes(status)))) status = 'redo';
      // Relay applies fixes directly on the integrated branch before starting the next checks.
      const reusesIntegration = key === 'integrate' && checkingFix;
      if (downstream.includes(key) && !reusesIntegration &&
          (status === 'pending' || (staleResult && ['done', 'review_needed'].includes(status)))) status = 'redo';
    }
    if (key === 'review' && (partialNeedsReview || frozen)) status = 'review_needed';
    const label = single && key === 'backend' ? 'ลงมือทำ' : stageLabels[key];
    const providerId = stage?.provider ?? null;
    const provider = providerId ? providerNames[providerId] || providerId : null;
    return {
      key, label, status, statusText: nodeText(stage, status, label), provider, providerId,
      model: stage?.model ?? null, startedAt: stage?.startedAt ?? null, endedAt: stage?.endedAt ?? null,
      liveDetail: stage?.liveDetail ?? null, action: stage?.action ?? null,
      lane: laneKeys.includes(key) ? key : 'main', round: stage?.round ?? 0
    };
  });
  const status = key => nodes.find(node => node.key === key)?.status;

  const pairs = [];
  const head = nodes.map(node => node.key).filter(key => !laneKeys.includes(key));
  const before = head.slice(0, head.indexOf('integrate'));
  for (let i = 1; i < before.length; i++) pairs.push([before[i - 1], before[i]]);
  for (const lane of laneKeys) pairs.push([before.at(-1), lane], [lane, 'integrate']);
  const after = head.slice(head.indexOf('integrate'));
  for (let i = 1; i < after.length; i++) pairs.push([after[i - 1], after[i]]);
  const edges = pairs.map(([from, to]) => ({ from, to, flowing: !frozen && status(to) === 'running' }));

  const backEdges = laneKeys.flatMap(lane => {
    const returns = rejections.filter(review => review.counts.has(lane));
    if (!returns.length) return [];
    const recent = returns.at(-1);
    return [{
      lane, side: lane === 'backend' ? 'above' : 'below', count: returns.length,
      dimmed: !activeSides.has(lane), findingCount: recent.counts.get(lane), reviewRound: recent.round
    }];
  });

  return { summary: summarize({ nodes, single, frozen, approval, partial: partialNeedsReview, activeSides, rejections, limit, job, jobStatus, laneKeys }),
    nodes, edges, backEdges, single, frozen, reviewedRound: Math.max(last?.round ?? 0, currentRound - 1) };
}

function summarize({ nodes, single, frozen, approval, partial, activeSides, rejections, limit, job, jobStatus, laneKeys }) {
  const names = list => list.map(node => node.label + (node.provider ? ' (' + node.provider + ')' : '')).join(' และ ');
  const laneLabel = lane => single ? 'ลงมือทำ' : stageLabels[lane];
  if (frozen) {
    return { text: 'แก้ครบ ' + limit + ' รอบแล้วยังไม่ผ่านรีวิว หยุดรอคุณตัดสินใจ', tone: 'warn',
      action: { kind: 'details', label: 'ดูผลรีวิว' } };
  }
  if (approval) {
    const what = approvalNames[approval.kind] || '';
    return { text: 'รอคุณอนุมัติ' + (what ? ' ' + what : '') + (partial ? ' · รีวิวบางส่วน รอคุณตรวจ' : ''),
      tone: 'warn', action: { kind: 'approval', label: 'ไปที่แผงอนุมัติ' } };
  }
  const failed = nodes.find(node => node.status === 'failed');
  if (failed) {
    return { text: 'ล้มเหลวที่ขั้น ' + failed.label + (job?.error ? ' · ' + job.error : ''), tone: 'bad', action: null };
  }
  if (partial) {
    return { text: 'รีวิวบางส่วน รอคุณตรวจ', tone: 'warn', action: { kind: 'details', label: 'ดูผลรีวิว' } };
  }
  if (activeSides.size) {
    return { text: 'รีวิวตีกลับ ' + laneKeys.filter(lane => activeSides.has(lane)).map(laneLabel).join(' และ ') +
      ' (ครั้งที่ ' + rejections.length + ') กำลังแก้ไข', tone: 'info', action: null };
  }
  const running = nodes.filter(node => node.status === 'running');
  if (running.length) {
    return { text: 'กำลังทำ ' + (running.length > 1 ? names(running) + ' พร้อมกัน' : names(running)), tone: 'info', action: null };
  }
  const waiting = nodes.find(node => node.status === 'waiting');
  if (waiting) return { text: 'กำลังรอที่ขั้น ' + waiting.label + ' · ' + waiting.statusText, tone: 'warn', action: null };
  if (jobStatus === 'needs_review') {
    return { text: 'ต้องตรวจเพิ่ม', tone: 'warn', action: { kind: 'details', label: 'ดูผลรีวิว' } };
  }
  if (nodes.every(node => node.status === 'done' || node.status === 'skipped')) {
    return { text: 'ทำครบทุกขั้นแล้ว', tone: 'ok', action: null };
  }
  return { text: 'ยังไม่เริ่มทำงาน', tone: 'idle', action: null };
}
