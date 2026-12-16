const RESUMABLE = ['failed', 'cancelled', 'interrupted'];
const MAX_ERROR = 600;
const MAX_ITEMS = 10;
const MAX_TEXT = 3000;
const MAX_CHECK = 300;
const MAX_FINDING = 400;

function text(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const detail = value.detail ?? value.text ?? value.summary ?? value.message;
    const body = typeof detail === 'string' ? detail : JSON.stringify(value);
    return value.owner ? value.owner + ': ' + body : body;
  }
  return String(value);
}

function buildPreviousAttempt(fromJob) {
  if (!fromJob || typeof fromJob !== 'object' || !RESUMABLE.includes(fromJob.status)) return undefined;
  const failedSubtasks = [];
  for (const role of ['backend', 'frontend']) {
    const list = fromJob.team?.[role];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || (item.status !== 'warning' && item.status !== 'failed')) continue;
      failedSubtasks.push({ role, id: item.id, title: text(item.title).slice(0, 200), status: item.status, check: text(item.check).slice(0, MAX_CHECK) });
    }
  }
  const findings = Array.isArray(fromJob.review?.findings) ? fromJob.review.findings.map(text).filter(Boolean).map(item => item.slice(0, MAX_FINDING)) : [];
  return {
    jobId: fromJob.id, status: fromJob.status, error: text(fromJob.error).slice(0, MAX_ERROR),
    failedSubtasks: failedSubtasks.slice(0, MAX_ITEMS), findings: findings.slice(0, MAX_ITEMS)
  };
}

function formatPreviousAttempt(previousAttempt) {
  if (!previousAttempt || typeof previousAttempt !== 'object') return '';
  const lines = ['PREVIOUS ATTEMPT',
    'This job continues an earlier attempt that did not finish. Avoid repeating the same mistakes.',
    'Job: ' + previousAttempt.jobId, 'Status: ' + previousAttempt.status];
  if (previousAttempt.error) lines.push('Error: ' + previousAttempt.error);
  if (previousAttempt.failedSubtasks?.length) {
    lines.push('Subtasks that did not pass:');
    for (const item of previousAttempt.failedSubtasks) lines.push('- [' + item.role + ' #' + item.id + '] ' + item.title + ' (' + item.status + ')' + (item.check ? ': ' + item.check : ''));
  }
  if (previousAttempt.findings?.length) {
    lines.push('Review findings:');
    for (const item of previousAttempt.findings) lines.push('- ' + item);
  }
  const out = lines.join('\n');
  return out.length > MAX_TEXT ? out.slice(0, MAX_TEXT - 1) + '…' : out;
}

export { buildPreviousAttempt, formatPreviousAttempt };
