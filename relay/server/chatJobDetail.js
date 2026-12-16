// Read-only job detail for the chat tool relay_job_detail. Never mutates the job.
const MAX_TOTAL = 6000;
const MAX_ERROR = 600;
const MAX_SUBTASKS = 10;
const MAX_CHECK = 300;
const MAX_FINDINGS = 10;
const MAX_FINDING = 400;
const MAX_FILES = 30;
const MIN_PREFIX = 8;

const text = value => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const detail = value.detail ?? value.text ?? value.summary ?? value.message;
    return typeof detail === 'string' ? detail : JSON.stringify(value);
  }
  return String(value);
};
const cut = (value, max) => text(value).slice(0, max);

function findJobByPrefix(jobs, jobId) {
  const id = typeof jobId === 'string' ? jobId.trim() : '';
  if (!id) return { error: 'ต้องระบุ jobId' };
  const exact = jobs.find(job => job.id === id);
  if (exact) return { job: exact };
  if (id.length < MIN_PREFIX) return { error: 'jobId สั้นเกินไป ต้องมีอย่างน้อย ' + MIN_PREFIX + ' ตัวอักษร' };
  const matches = jobs.filter(job => typeof job.id === 'string' && job.id.startsWith(id));
  if (!matches.length) return { error: 'ไม่พบงานนี้' };
  if (matches.length > 1) return { error: 'jobId ย่อนี้ตรงกับหลายงาน (' + matches.length + ' งาน) กรุณาระบุ id ให้ยาวขึ้น' };
  return { job: matches[0] };
}

function buildDetail(job) {
  const failedSubtasks = [];
  for (const role of ['backend', 'frontend']) {
    const list = job.team?.[role];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (item && (item.status === 'warning' || item.status === 'failed')) {
        failedSubtasks.push({ role, id: item.id, title: cut(item.title, 200), check: cut(item.check, MAX_CHECK) });
      }
    }
  }
  const findings = Array.isArray(job.review?.findings) ? job.review.findings.map(item => cut(item, MAX_FINDING)).filter(Boolean) : [];
  const files = Array.isArray(job.changedFiles) ? job.changedFiles.map(file => cut(file, 200)) : [];
  const detail = {
    id: job.id, title: cut(job.title, 200), status: job.status,
    error: cut(job.mergeConflict?.error || job.error, MAX_ERROR),
    failedSubtasks: failedSubtasks.slice(0, MAX_SUBTASKS),
    review: job.review ? { summary: cut(job.review.summary, 600), findings: findings.slice(0, MAX_FINDINGS) } : null,
    changedFiles: files.slice(0, MAX_FILES),
    failedChecks: (Array.isArray(job.checks) ? job.checks : []).filter(item => item && item.code !== 0 && item.code !== null && item.code !== undefined)
      .slice(0, 10).map(({ label, code }) => ({ label: cut(label, 200), code })),
    merge: { merged: Boolean(job.merged), ...(job.merged && { info: cut(job.merged, 200) }), ...(job.mergeConflict && { conflict: true }) }
  };
  if (job.previousAttempt) {
    const previous = job.previousAttempt;
    detail.previousAttempt = { jobId: previous.jobId, status: previous.status, error: cut(previous.error, MAX_ERROR),
      failedSubtasks: (previous.failedSubtasks ?? []).slice(0, MAX_SUBTASKS).map(item => ({ ...item, check: cut(item.check, MAX_CHECK) })),
      findings: (previous.findings ?? []).slice(0, MAX_FINDINGS).map(item => cut(item, MAX_FINDING)) };
  }
  // Shrink the least important parts until the serialized size fits.
  const fits = () => JSON.stringify(detail).length <= MAX_TOTAL;
  if (!fits() && detail.previousAttempt) { detail.previousAttempt.findings = detail.previousAttempt.findings.slice(0, 3); }
  if (!fits() && detail.previousAttempt) { detail.previousAttempt.failedSubtasks = detail.previousAttempt.failedSubtasks.slice(0, 3); }
  while (!fits() && detail.changedFiles.length > 5) detail.changedFiles.pop();
  while (!fits() && detail.review?.findings.length > 3) detail.review.findings.pop();
  if (!fits() && detail.previousAttempt) delete detail.previousAttempt.findings;
  while (!fits() && detail.failedSubtasks.length > 3) detail.failedSubtasks.pop();
  if (!fits() && detail.previousAttempt) detail.previousAttempt = { jobId: detail.previousAttempt.jobId, status: detail.previousAttempt.status };
  while (!fits() && detail.review?.findings.length) detail.review.findings.pop();
  while (!fits() && detail.changedFiles.length) detail.changedFiles.pop();
  return detail;
}

export function jobDetailTool(jobs, jobId) {
  const { job, error } = findJobByPrefix(jobs, jobId);
  return error ? { error } : buildDetail(job);
}
