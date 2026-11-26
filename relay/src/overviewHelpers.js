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
