// Pure logic for the job pipeline map (display only). It turns a monitor job plus the stored job
// (review history, error, round limit) into node statuses, edges, back edges and a one-line summary.

const providerNames = { claudecode: 'Claude Code', codex: 'Codex', gemini: 'Gemini', reused: 'ใช้ของเดิม' };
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
const busy = new Set(['queued', 'running', 'stopping']);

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

function reviewEntries(job) {
  if (Array.isArray(job?.reviewHistory) && job.reviewHistory.length) return job.reviewHistory;
  return job?.review ? [job.review] : [];
}

// Which work lanes a review sent back. Findings without a known owner go back to every lane.
function sidesOf(review, laneKeys) {
  const sides = new Set();
  const findings = Array.isArray(review?.findings) ? review.findings : [];
  for (const finding of findings) {
    const owner = finding && typeof finding === 'object' ? finding.owner : null;
    if (owner === 'single') sides.add('backend');
    else if (laneKeys.includes(owner)) sides.add(owner);
    else for (const lane of laneKeys) sides.add(lane);
  }
  if (!sides.size) for (const lane of laneKeys) sides.add(lane);
  return sides;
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
  const stages = Array.isArray(monitorJob?.stages) ? monitorJob.stages : [];
  const byKey = Object.fromEntries(stages.map(stage => [stage.key, stage]));
  const single = Boolean(monitorJob?.single ?? job?.single);
  const laneKeys = single ? ['backend'] : lanes;
  const jobStatus = monitorJob?.status ?? job?.status;
  const approval = monitorJob?.approval ?? (job?.status === 'waiting_approval' ? job.approval : null) ?? null;

  const entries = reviewEntries(job);
  const last = entries.at(-1);
  const partial = job?.review?.partial === true || last?.partial === true;
  const limit = roundLimit ?? job?.settings?.maxRounds ?? job?.roundLimit ?? 0;
  // A partial review needs the user's eyes; it is not a send-back to a lane.
  const rejections = entries.filter(review => isRejected(review) && review.partial !== true && !(partial && review === last));
  const exhausted = isRejected(last) && !partial && limit > 0 && entries.length - 1 >= limit;
  const frozen = exhausted && (jobStatus === 'waiting_approval' || !busy.has(jobStatus));
  const activeSides = isRejected(last) && !partial && ['running', 'queued', 'waiting_approval', 'needs_review'].includes(jobStatus)
    ? sidesOf(last, laneKeys) : new Set();

  const counts = Object.fromEntries(laneKeys.map(lane => [lane,
    rejections.filter(review => sidesOf(review, laneKeys).has(lane)).length]));

  const keys = [...(byKey.prepare ? ['prepare'] : []), 'plan', ...laneKeys, 'integrate', 'checks', 'review',
    ...(byKey.delivery ? ['delivery'] : [])];
  const nodes = keys.map(key => {
    const stage = byKey[key];
    let status = mapStageStatus(stage?.status);
    if (key === 'checks' && !stage && job?.runChecks === false) status = 'skipped';
    if (!frozen && activeSides.size) {
      if (laneKeys.includes(key) && activeSides.has(key) && status === 'done') status = 'redo';
      if (downstream.includes(key) && (status === 'done' || status === 'pending')) status = 'redo';
    }
    if (key === 'review' && (partial || frozen) && (status === 'done' || status === 'review_needed')) status = 'review_needed';
    const label = single && key === 'backend' ? 'ลงมือทำ' : stageLabels[key];
    const provider = stage?.provider ? providerNames[stage.provider] || stage.provider : null;
    return {
      key, label, status, statusText: nodeText(stage, status, label), provider,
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

  const backEdges = laneKeys.filter(lane => counts[lane] > 0).map(lane => ({
    lane, side: lane === 'backend' ? 'above' : 'below', count: counts[lane],
    dimmed: frozen || !activeSides.has(lane)
  }));

  return { summary: summarize({ nodes, single, frozen, approval, partial, activeSides, rejections, limit, job, jobStatus, laneKeys }),
    nodes, edges, backEdges, single, frozen };
}

function summarize({ nodes, single, frozen, approval, partial, activeSides, rejections, limit, job, jobStatus, laneKeys }) {
  const names = list => list.map(node => node.label + (node.provider ? ' (' + node.provider + ')' : '')).join(' และ ');
  const laneLabel = lane => single ? 'ลงมือทำ' : stageLabels[lane];
  if (frozen) {
    return { text: 'แก้ครบ ' + limit + ' รอบแล้วยังไม่ผ่านรีวิว หยุดรอคุณตัดสินใจ', tone: 'warn',
      action: { kind: 'details', label: 'ดูรายละเอียด' } };
  }
  if (approval) {
    const what = approvalNames[approval.kind] || '';
    return { text: 'รอคุณอนุมัติ' + (what ? ' ' + what : '') + (partial ? ' · รีวิวบางส่วน (diff ถูกตัด) ควรตรวจเอง' : ''),
      tone: 'warn', action: { kind: 'approval', label: 'ไปที่แผงอนุมัติ' } };
  }
  const failed = nodes.find(node => node.status === 'failed');
  if (failed) {
    return { text: 'ล้มเหลวที่ขั้น ' + failed.label + (job?.error ? ' · ' + job.error : ''), tone: 'bad', action: null };
  }
  if (partial) {
    return { text: 'รีวิวบางส่วน (diff ถูกตัด) รอคุณตรวจ', tone: 'warn', action: { kind: 'details', label: 'ดูรายละเอียด' } };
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
    return { text: 'ต้องตรวจเพิ่ม', tone: 'warn', action: { kind: 'details', label: 'ดูรายละเอียด' } };
  }
  if (nodes.every(node => node.status === 'done' || node.status === 'skipped')) {
    return { text: 'ทำครบทุกขั้นแล้ว', tone: 'ok', action: null };
  }
  return { text: 'ยังไม่เริ่มทำงาน', tone: 'idle', action: null };
}
