const statusText = {
  complete: 'งานเสร็จแล้ว',
  needs_review: 'งานรอตรวจเพิ่ม',
  failed: 'งานล้มเหลว',
  cancelled: 'งานถูกยกเลิก'
};

export function notifyJobUpdate(store, job) {
  const { id: jobId, title, status, chatConversationId, fixRequest, review } = job;
  if (!chatConversationId || !Object.hasOwn(statusText, status)) return;

  // A queued fix can be cancelled before review sets job.round.
  const currentRound = job.round ?? 0;
  const round = fixRequest ? (fixRequest.round ?? currentRound + 1) : currentRound;
  const key = String(round);
  if (job.chatNotifiedKeys?.includes(key)) return;

  const outcome = statusText[status];
  const detail = status === 'failed' || status === 'cancelled' ? job.error : review?.summary;
  const summary = (String(detail ?? '').replace(/\s+/g, ' ').trim() || outcome).slice(0, 400);
  const findingsCount = Array.isArray(review?.findings) ? review.findings.length : 0;
  const at = Date.now();
  store.appendConversation({ id: chatConversationId, at, messages: [{
    role: 'assistant',
    kind: 'job_update',
    text: outcome + ' · ' + title + (summary === outcome ? '' : '\n' + summary),
    at,
    jobUpdate: { jobId, title, status, summary, findingsCount, round }
  }] }, { job, key });
}
