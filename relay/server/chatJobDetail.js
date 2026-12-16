// Read-only job detail for the chat tool relay_job_detail. Never mutates the job.
const MAX_TOTAL = 6000;
const MAX_ERROR = 600;
const MAX_SUBTASKS = 10;
const MAX_CHECK = 300;
const MAX_FINDINGS = 10;
const MAX_FINDING = 400;
const MAX_FILES = 30;
const MIN_PREFIX = 8;

const list = value => Array.isArray(value) ? value : [];
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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
const boundedScalar = value => typeof value === 'number' ? value : typeof value === 'string' ? value.slice(0, 200) : undefined;
const formatSubtask = (role, item) => ({
  role: cut(role, 40), id: boundedScalar(item.id), title: cut(item.title, 200), check: cut(item.check, MAX_CHECK)
});
const formatFindings = findings => list(findings).filter(item => typeof item === 'string' || isRecord(item))
  .map(item => cut(item, MAX_FINDING)).filter(Boolean).slice(0, MAX_FINDINGS);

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

function changedPaths(files) {
  return list(files).map(file => isRecord(file) ? file.path ?? file.name ?? file.file : file)
    .filter(file => typeof file === 'string' && file.length > 0).slice(0, MAX_FILES).map(file => file.slice(0, 200));
}

function buildDetail(job, changedFiles) {
  const failedSubtasks = [];
  for (const role of ['backend', 'frontend']) {
    for (const item of list(job.team?.[role])) {
      if (item && (item.status === 'warning' || item.status === 'failed')) {
        failedSubtasks.push(formatSubtask(role, item));
      }
    }
  }
  const detail = {
    id: cut(job.id, MAX_TOTAL), title: cut(job.title, 200), status: cut(job.status, 40),
    error: cut(job.mergeConflict?.error || job.error, MAX_ERROR),
    failedSubtasks: failedSubtasks.slice(0, MAX_SUBTASKS),
    review: job.review ? { summary: cut(job.review.summary, 600), findings: formatFindings(job.review.findings) } : null,
    changedFiles,
    failedChecks: list(job.checks).filter(item => item && item.code !== 0 && item.code !== null && item.code !== undefined)
      .slice(0, 10).map(({ label, code }) => ({ label: cut(label, 200), code: boundedScalar(code) })),
    merge: { merged: Boolean(job.merged), ...(job.merged && { info: cut(job.merged, 200) }), ...(job.mergeConflict && { conflict: true }) }
  };
  if (job.previousAttempt) {
    const previous = job.previousAttempt;
    detail.previousAttempt = { jobId: cut(previous.jobId, 200), status: cut(previous.status, 40), error: cut(previous.error, MAX_ERROR),
      failedSubtasks: list(previous.failedSubtasks).filter(isRecord).slice(0, MAX_SUBTASKS)
        .map(item => ({ ...formatSubtask(item.role, item), status: cut(item.status, 40) })),
      findings: formatFindings(previous.findings) };
  }
  fitDetail(detail);
  return detail;
}

function fitDetail(detail) {
  const overBudget = () => JSON.stringify(detail).length - MAX_TOTAL;
  if (overBudget() <= 0) return;
  const trimList = (items, keep = 0) => {
    while (items?.length > keep && overBudget() > 0) items.pop();
  };
  const previous = detail.previousAttempt;
  trimList(previous?.findings, 3);
  trimList(previous?.failedSubtasks, 3);
  trimList(detail.changedFiles, 5);
  trimList(detail.review?.findings, 3);
  trimList(previous?.findings);
  trimList(detail.failedSubtasks, 3);
  trimList(previous?.failedSubtasks);
  trimList(detail.review?.findings);
  trimList(detail.changedFiles);
  trimList(detail.failedChecks, 1);
  trimList(detail.failedSubtasks, 1);

  // JSON escaping can expand even individually capped fields. Fit prefixes by their encoded lengths.
  const fields = [
    [previous, 'error'], [detail.merge, 'info'], [detail.review, 'summary'],
    [detail.failedSubtasks[0], 'title'], [detail, 'title'], [detail.failedChecks[0], 'label'],
    [detail.failedSubtasks[0], 'check'], [detail, 'error'], [detail, 'id']
  ];
  let excess = overBudget();
  for (const [record, key] of fields) {
    if (excess <= 0) break;
    const value = record?.[key];
    if (!value) continue;
    const budget = JSON.stringify(value).length - excess;
    let low = 0;
    let high = value.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (JSON.stringify(value.slice(0, middle)).length <= budget) low = middle;
      else high = middle - 1;
    }
    record[key] = value.slice(0, low);
    excess = overBudget();
  }
}

export async function jobDetailTool(jobs, jobId, readChangedFiles) {
  const { job, error } = findJobByPrefix(jobs, jobId);
  if (error) return { error };
  let files = changedPaths(job.changedFiles);
  const statFiles = job.diffStat?.files;
  if (!files.length) files = changedPaths(statFiles);
  // Some saved diff stats contain only a count. Read names from the job's Git result when available.
  if (!files.length && Number.isInteger(statFiles) && statFiles > 0 && readChangedFiles) {
    try {
      files = changedPaths(await readChangedFiles(job));
    } catch {
      files = [];
    }
  }
  return buildDetail(job, files);
}
