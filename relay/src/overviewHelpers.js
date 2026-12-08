// Pure helpers for the overview and quota pages (display only).

// Filter jobs by free-text query (title, project name, branch) and project name.
// projectOf(job) returns the display name of the job's project.
export function filterJobs(jobs, { query = '', project = '', projectOf = job => job.repo } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  return (Array.isArray(jobs) ? jobs : []).filter(job => {
    if (project && projectOf(job) !== project) return false;
    if (!q) return true;
    return [job.title, projectOf(job), job.branch].some(value => typeof value === 'string' && value.toLowerCase().includes(q));
  });
}

// Sorted unique project names used by jobs.
export function jobProjectNames(jobs, projectOf) {
  return [...new Set((jobs || []).map(projectOf).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

// The AI with the most quota left (tightest current window), among those ready and not cooling down.
// Returns { id, remaining } or null when no AI has quota data.
export function bestProvider(quotas, ids, now = Date.now()) {
  let best = null;
  for (const id of ids) {
    const info = quotas?.[id];
    if (!info?.ready || info.cooldownUntil > now) continue;
    const remaining = (info.windows || []).filter(w => (!w.resetAt || w.resetAt > now) && Number.isFinite(w.remaining))
      .reduce((min, w) => Math.min(min, w.remaining), Infinity);
    if (!Number.isFinite(remaining)) continue;
    if (!best || remaining > best.remaining) best = { id, remaining };
  }
  return best;
}

export const activeStatuses = new Set(['running', 'stopping', 'waiting_approval']);
export const doneStatuses = new Set(['complete', 'needs_review']);
export const stuckStatuses = new Set(['failed', 'cancelled', 'interrupted']);

const queueWaitLabels = {
  max_concurrency: 'รอเพดานงานพร้อมกัน',
  file_conflict: 'รอไฟล์ซ้อนกับงานอื่น',
  provider_limit: 'รอเพดานการเรียก AI',
  merge_lock: 'รอคิว merge'
};

export function queueWait(job) {
  const reason = job.waitReason;
  const code = typeof reason === 'string' ? reason : reason?.code ?? reason?.reason;
  const label = Object.hasOwn(queueWaitLabels, code) ? queueWaitLabels[code] : null;
  if (job.merged || !label) return null;
  return {
    code, label,
    conflictingJobId: reason?.conflictingJobId ?? reason?.metadata?.conflictingJobId ?? job.conflictingJobId,
    conflictingFiles: reason?.conflictingFiles ?? reason?.metadata?.conflictingFiles ?? job.conflictingFiles,
    provider: reason?.provider ?? reason?.metadata?.provider ?? job.waitingProvider ?? job.waitProvider
  };
}

export const isQueueWaiting = job => job.status === 'queued' || Boolean(queueWait(job));
export const isQueueActive = job => activeStatuses.has(job.status) && !isQueueWaiting(job);
export const isRunningJob = job => job?.status === 'running' || job?.status === 'stopping';

const approvalReasons = {
  plan: 'รออนุมัติแผนก่อนลงมือ',
  before_merge: 'รออนุมัติ merge',
  budget: 'ถึงงบของงาน',
  daily_budget: 'ถึงงบต่อวัน'
};

function reviewReason(job) {
  if (job.mergeConflict) return job.mergeConflict.error || 'มีไฟล์ชนกันระหว่าง merge';
  const review = job.reviewHistory?.at(-1) ?? job.review;
  const findings = review?.findings?.length ?? 0;
  const failedChecks = (job.checks ?? []).filter(check => {
    const code = check.exitCode ?? check.code;
    return Number.isFinite(code) && code !== 0;
  }).length;
  const reasons = [
    findings ? 'ปัญหาจากรีวิว ' + findings + ' ข้อ' : '',
    failedChecks ? 'ทดสอบไม่ผ่าน ' + failedChecks + ' คำสั่ง' : '',
    review?.partial ? 'รีวิวได้เพียงบางส่วน' : ''
  ].filter(Boolean);
  return reasons.join(' · ') || 'ต้องตรวจผลและปัญหาที่ยังค้าง';
}

function decisionFor(job) {
  if (job.status === 'waiting_approval') {
    return { destination: 'approval', reason: job.approval?.message || approvalReasons[job.approval?.kind] || 'รออนุมัติเพื่อทำงานต่อ' };
  }
  if (job.status === 'needs_review') {
    return { destination: job.mergeConflict ? 'details' : 'review', reason: reviewReason(job) };
  }
  if (job.status === 'complete' && !job.merged && queueWait(job)?.code !== 'merge_lock') {
    return { destination: 'details', reason: 'งานเสร็จแล้ว รอตรวจผลและ merge' };
  }
  return null;
}

export function selectDecisionJobs(jobs) {
  const activityAt = job => job.approval?.requestedAt ?? job.finishedAt ?? job.createdAt ?? 0;
  return jobs.flatMap(job => {
    if (job.acknowledgedAt) return [];
    const decision = decisionFor(job);
    return decision ? [{ job, ...decision }] : [];
  }).sort((a, b) => activityAt(b.job) - activityAt(a.job));
}

const bangkokDate = new Intl.DateTimeFormat('en', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit'
});

function bangkokDay(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return '';
  const parts = Object.fromEntries(bangkokDate.formatToParts(date).map(({ type, value }) => [type, value]));
  return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day;
}

export function groupHistoryByDay(newestFirstJobs) {
  const days = new Map();
  for (const job of newestFirstJobs) {
    const day = Number.isFinite(job.createdAt) ? bangkokDay(job.createdAt) : '';
    if (!days.has(day)) days.set(day, []);
    days.get(day).push(job);
  }
  return [...days].map(([day, jobs]) => ({ day, jobs }));
}

export const historyPageSize = 10;

export function overviewHistory(jobs, limit = historyPageSize) {
  const active = [];
  const queued = [];
  const history = [];
  const newestFirst = [...jobs].reverse().sort((a, b) => (b.createdAt ?? -Infinity) - (a.createdAt ?? -Infinity));
  for (const job of newestFirst) {
    if (isQueueWaiting(job)) queued.push(job);
    else if (isQueueActive(job)) active.push(job);
    else history.push(job);
  }
  return { current: [...active, ...queued], days: groupHistoryByDay(history.slice(0, limit)), hasMore: history.length > limit };
}

export function countFinishedThisWeek(jobs, now) {
  const monday = new Date(bangkokDay(now));
  if (!Number.isFinite(monday.getTime())) return 0;
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const firstDay = monday.toISOString().slice(0, 10);
  return jobs.filter(job => doneStatuses.has(job.status) && Number.isFinite(job.finishedAt) &&
    job.finishedAt <= now && bangkokDay(job.finishedAt) >= firstDay).length;
}
