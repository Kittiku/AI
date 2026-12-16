import { createElement, Fragment } from 'react';
import { roleNames, stageStatus } from './appHelpers.js';
import { getJobStatusBadge } from './jobBadge.js';
import { stuckStatuses } from './overviewHelpers.js';

const errorPreviewLimit = 160;

export function PreviousAttemptNotice({ fromJob }) {
  if (!fromJob?.id || !stuckStatuses.has(fromJob.status)) return null;

  const error = (fromJob.error ?? '').trim().replace(/\s+/g, ' ');
  const characters = Array.from(error);
  const preview = characters.length > errorPreviewLimit
    ? characters.slice(0, errorPreviewLimit - 1).join('') + '…'
    : error;

  return createElement('p', { className: 'repo-info previous-attempt-notice' },
    'Relay จะส่งสาเหตุจากงานเดิมไปกับงานใหม่', preview ? ' · ' + preview : '');
}

export function PreviousAttemptMeta({ job }) {
  const attempt = job.previousAttempt;
  if (!attempt && !job.resumedFrom) return null;

  const badge = createElement('span', null, 'ทำต่อจากงานเดิม');
  if (!attempt) return badge;

  const { failedSubtasks = [], findings = [] } = attempt;
  const subtaskItems = failedSubtasks.map(task => createElement('li', { key: task.role + ':' + task.id },
    createElement('strong', null, roleNames[task.role] || task.role, ' #', task.id, ' · ', task.title),
    ' · ', stageStatus[task.status] || task.status,
    task.check ? createElement('p', { className: 'preline' }, task.check) : null));
  const findingItems = findings.map((finding, index) =>
    createElement('li', { className: 'preline', key: index }, finding));

  return createElement(Fragment, null, badge,
    createElement('details', { className: 'previous-attempt' },
      createElement('summary', null, 'ข้อมูลจากรอบก่อน'),
      createElement('div', { className: 'previous-attempt-body' },
        createElement('p', null, 'สถานะงานเดิม · ', getJobStatusBadge(attempt).label),
        attempt.error ? createElement('p', { className: 'preline' }, attempt.error) : null,
        subtaskItems.length ? createElement('div', null,
          createElement('h2', null, 'งานย่อยที่ไม่ผ่าน'),
          createElement('ul', null, subtaskItems)) : null,
        findingItems.length ? createElement('div', null,
          createElement('h2', null, 'ข้อสังเกตจากรีวิว'),
          createElement('ul', null, findingItems)) : null)));
}
