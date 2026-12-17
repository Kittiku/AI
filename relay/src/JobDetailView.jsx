import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, GitBranch, RotateCcw, TriangleExclamationPoint, Wrench, X } from 'lucide-react';
import { Button, LiveMonitor, MonitorActivityList, MonitorTimeline, TeamTree } from './AppLayout.jsx';
import {
  activeMonitorJobs, api, busyStatuses, complexityNames, dateTime, duration, factorLabels, jobDuration, jobTypes,
  profileNames, providerName, readState, roleNames, sameApproval, stageName, stageNames, stageStatus, time, tokens,
  usd, useSavedJobMonitor, workKeys
} from './appHelpers.js';
import JobActions, { useJobMerge } from './JobDetailActions.jsx';
import { AcceptanceChecklist, OutcomeTiles, ReviewHistoryList, StageStepper } from './JobDetailPanels.jsx';
import { getJobStatusBadge } from './jobBadge.js';
import { PreviousAttemptMeta } from './JobPreviousAttempt.js';
import { Markdown, InlineMarkdown } from './markdown.js';
import { doneStatuses, stuckStatuses } from './overviewHelpers.js';
import { groupSystemSteps } from './systemSteps.js';

function stagesOf(job, inactive) {
  const keys = ['plan', 'backend', ...(job.single ? [] : ['frontend']), 'checks', 'review'];
  return keys.map(key => {
    const stage = job.stages?.[key] || {};
    let status = stage.status || 'pending';
    if (key === 'checks' && !job.runChecks && status === 'pending') return { key, status: 'skipped', skippedText: 'ไม่ได้ทดสอบ' };
    if (key === 'checks' && status === 'skipped') return { key, ...stage, status, skippedText: 'ไม่ได้ทดสอบ' };
    if (inactive && ['running', 'waiting', 'retrying'].includes(status)) {
      return { key, status: job.status === 'queued' ? 'pending' : 'skipped' };
    }
    if (status === 'pending' && stuckStatuses.has(job.status)) status = 'skipped';
    return { key, ...stage, status };
  });
}

function Stepper({ job, inactive }) {
  const stages = stagesOf(job, inactive);
  const now = Date.now();
  return <ol className="stepper" aria-label="ขั้นตอนการทำงาน">
    {stages.map(stage => <li key={stage.key} className={'stage ' + stage.status}>
      <span className="stage-dot" aria-hidden="true">{stage.status === 'done' ? <Check size={14} /> : stage.status === 'failed' ? <X size={14} /> : null}</span>
      <div>
        <strong>{stageName(job, stage.key)}</strong>
        <small>{stage.status === 'skipped' ? stage.skippedText || (stage.note ? 'ข้าม · ' + stage.note : 'ไม่ได้ทำ') : stageStatus[stage.status] || stage.status}
          {stage.status === 'waiting' && stage.waitUntil ? ' ถึง ' + time(stage.waitUntil) : ''}
          {stage.provider && stage.status !== 'waiting' ? ' · ' + providerName(stage.provider) : ''}
          {stage.startedAt && stage.status !== 'pending' ? ' · ' + duration((stage.endedAt || now) - stage.startedAt) : ''}
          {stage.round ? ' · แก้รอบ ' + stage.round : ''}</small>
      </div>
    </li>)}
  </ol>;
}

function parseDiff(text) {
  const files = [];
  let current;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      current = { path: match ? match[2] : line.slice(11), lines: [], added: 0, removed: 0, isNew: false };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file')) current.isNew = true;
    if (/^(index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(line)) continue;
    if (line.startsWith('+')) current.added++;
    else if (line.startsWith('-')) current.removed++;
    current.lines.push(line);
  }
  return files;
}

function DiffView({ diff, focus }) {
  const files = useMemo(() => parseDiff(diff.diff || ''), [diff]);
  const refs = useRef({});
  useEffect(() => {
    if (!focus) return;
    const target = files.find(file => file.path === focus || file.path.endsWith('/' + focus) || focus.endsWith(file.path));
    const element = target && refs.current[target.path];
    if (element) { element.open = true; element.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
  }, [focus, files]);
  if (!files.length) return <p className="muted">ยังไม่มีการเปลี่ยนแปลงใน branch</p>;
  const added = files.reduce((sum, file) => sum + file.added, 0);
  const removed = files.reduce((sum, file) => sum + file.removed, 0);
  return <div className="diff">
    <p className="diff-summary">{files.length} ไฟล์ · <span className="plus">+{added}</span> <span className="minus">−{removed}</span>{diff.truncated ? ' · diff ยาวเกินขนาดที่แสดง' : ''}</p>
    {files.map(file => <details key={file.path} className="diff-file" ref={element => { refs.current[file.path] = element; }} open={files.length <= 3}>
      <summary><code>{file.path}</code>{file.isNew ? <span className="tag">ใหม่</span> : null}<span className="plus">+{file.added}</span><span className="minus">−{file.removed}</span></summary>
      <pre className="diff-lines">{file.lines.map((line, index) => <span key={index} className={line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : ''}>{line + '\n'}</span>)}</pre>
    </details>)}
  </div>;
}

const filePattern = /([\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z][\w]{0,6})(?::\d+(?:-\d+)?)?/g;
function Finding({ text, openFile }) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(filePattern)) {
    if (!match[1].includes('/') && !/\.(?:jsx?|tsx?|css|html|json|md|py|go|rs|vue|svelte|mjs|cjs)$/.test(match[1])) continue;
    parts.push(<InlineMarkdown key={'t' + match.index} text={text.slice(last, match.index)} />);
    parts.push(<button type="button" className="file-link" key={match.index} onClick={() => openFile(match[1])}>{match[0]}</button>);
    last = match.index + match[0].length;
  }
  parts.push(<InlineMarkdown key="tail" text={text.slice(last)} />);
  return <>{parts}</>;
}

const sourceNames = { chat: 'Chat (MCP)', paste: 'วางเอง', card: 'Task Card' };
const stepStatus = { done: 'สำเร็จ', failed: 'ล้มเหลว', rejected: 'ใช้ผลไม่ได้', running: 'กำลังทำ', cancelled: 'หยุด', interrupted: 'ถูกขัดจังหวะ' };

// One row per AI call: who did what, how long it took, tokens and cost.
// Cost on a subscription login is what the same tokens would cost on the API, not money spent.
function UsageView({ job }) {
  const [steps, setSteps] = useState(null);
  const [error, setError] = useState('');
  const running = busyStatuses.has(job.status);
  const stepCount = job.usage?.calls;
  useEffect(() => {
    api('/jobs/' + job.id + '/steps').then(setSteps, error => setError(error.message));
  }, [job.id, running, stepCount]);
  const total = job.usage;
  if (error) return <p className="error">{error}</p>;
  if (!steps) return <p>กำลังโหลด…</p>;
  return <div className="usage">
    <div className="usage-totals">
      <div><small>เรียก AI</small><strong>{steps.length} ครั้ง</strong></div>
      <div><small>Token เข้า / ออก</small><strong>{tokens(total?.inputTokens ?? 0)} / {tokens(total?.outputTokens ?? 0)}</strong></div>
      <div><small>จ่ายจริงผ่าน API</small><strong>{usd(total?.apiCostUsd ?? 0)}</strong></div>
      <div><small>มูลค่าเทียบ API (ใช้ subscription)</small><strong>{usd(total?.subscriptionCostUsd ?? 0)}</strong></div>
    </div>
    {steps.length ? <div className="table-scroll"><table className="steps">
      <thead><tr><th>ขั้น</th><th>AI</th><th>ผล</th><th>เวลา</th><th>Token เข้า/ออก</th><th>ค่าใช้จ่าย</th></tr></thead>
      <tbody>{steps.map(step => <tr key={step.id} className={step.status}>
        <td>{stageNames[step.role] || step.role}{step.round ? ' · รอบ ' + step.round : ''}</td>
        <td>{providerName(step.provider)}</td>
        <td title={step.error || ''}>{stepStatus[step.status] || step.status}</td>
        <td>{step.ended_at ? duration(step.ended_at - step.started_at) : '…'}</td>
        <td>{tokens(step.input_tokens)} / {tokens(step.output_tokens)}</td>
        <td>{usd(step.cost_usd)}{step.billing === 'subscription' && step.cost_usd != null ? ' *' : ''}</td>
      </tr>)}</tbody>
    </table></div> : <p className="muted">ยังไม่มีการเรียก AI ในงานนี้</p>}
    <p className="muted">* ใช้บัญชี subscription ตัวเลขคือมูลค่าเทียบราคา API ไม่ใช่เงินที่จ่ายจริง · Codex และ Gemini CLI ยังไม่รายงาน token</p>
  </div>;
}

function PlanTaskGroups({ plan, single, Heading = 'h3' }) {
  const minTasks = plan.subtasksFromCard === true ? 1 : 2;
  return ['backend', 'frontend'].map(role => {
    const tasks = plan[role + 'Tasks'];
    if (!tasks || tasks.length < minTasks) return null;
    return <div key={role} className="plan-tasks">
      <Heading>งานย่อย {single ? '' : roleNames[role]} ({tasks.length})</Heading>
      <ol>{tasks.map((task, index) => <li key={index}>
        <strong>{task.title}</strong>
        {task.prefer ? <> <span className="plan-task-prefer">AI ที่ต้องการ · {providerName(task.prefer)}</span></> : null}
        <p>{task.goal}</p>
        {task.files?.length ? <small>ไฟล์: {task.files.join(', ')}</small> : null}
      </li>)}</ol>
    </div>;
  });
}

function CardSubtaskBadge({ plan }) {
  return plan?.subtasksFromCard === true ? <> <span className="plan-source-badge">งานย่อยจากการ์ด</span></> : null;
}

// Shown while a job waits for a decision on the plan, budget or merge.
function ApprovalPanel({ job, panelRef, onAcceptanceUpdated }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const verification = useRef(null);
  const { kind, requestedAt } = job.approval;
  const plan = kind === 'plan' ? job.plan : null;
  const merging = kind === 'before_merge';
  const partial = merging && job.review?.partial === true;
  useEffect(() => () => verification.current?.abort(), []);
  async function decide(decision) {
    if (busy || verification.current) return;
    if (decision === 'revise' && !note.trim()) { setError('บอกด้วยว่าต้องการให้แก้แผนตรงไหน'); return; }
    if (decision === 'reject' && !confirm(merging ? 'ปฏิเสธ merge? branch ของงานนี้จะยังอยู่' : 'หยุดงานนี้?')) return;
    const controller = new AbortController();
    verification.current = controller;
    setBusy(true); setError('');
    try {
      const { jobs } = await readState(controller.signal);
      if (controller.signal.aborted) return;
      const current = jobs.find(item => item.id === job.id);
      if (current?.status !== 'waiting_approval' || !sameApproval(job.approval, current.approval)) {
        setError('คำขออนุมัติเปลี่ยนแล้ว รอรายละเอียดล่าสุดก่อนส่งคำตอบ');
        return;
      }
      await api('/jobs/' + job.id + '/approve', 'POST', { decision, note, kind, requestedAt });
    } catch (error) {
      if (!controller.signal.aborted) { setError(error.message); setBusy(false); }
    } finally {
      verification.current = null;
    }
  }
  return <section ref={panelRef} tabIndex={-1} className="card approval-panel" aria-label="รออนุมัติ">
    <h2>{plan ? 'ตรวจแผนก่อนลงมือ' : merging ? 'อนุมัติก่อน merge' : 'ถึงงบที่ตั้งไว้'}<CardSubtaskBadge plan={plan} /></h2>
    <p>{job.approval.message}</p>
    {partial ? <p className="partial-badge" role="note"><TriangleExclamationPoint size={14} aria-hidden="true" /> รีวิวบางส่วน (diff ถูกตัด)</p> : null}
    {merging ? <AcceptanceChecklist job={job} onUpdated={onAcceptanceUpdated} manualOnly /> : null}
    {plan ? <div className="plan-view">
      <div><h3>{job.single ? 'สิ่งที่จะทำ' : 'Backend'}</h3><p className="preline">{plan.backend}</p>{plan.backendFiles?.length ? <small>ไฟล์: {plan.backendFiles.join(', ')}</small> : null}</div>
      {job.single ? null : <div><h3>Frontend</h3><p className="preline">{plan.frontend}</p>{plan.frontendFiles?.length ? <small>ไฟล์: {plan.frontendFiles.join(', ')}</small> : null}</div>}
      <div><h3>ข้อตกลงระหว่างส่วน</h3><p className="preline">{plan.contract}</p></div>
      <div><h3>เกณฑ์รับงาน</h3><p className="preline">{plan.acceptance}</p></div>
      <PlanTaskGroups plan={plan} single={job.single} />
    </div> : null}
    {plan?.complexity ? <p className="muted">ความยากที่ประเมิน: {complexityNames[plan.complexity] || plan.complexity}</p> : null}
    {plan ? <label>หมายเหตุ (ต้องใส่ถ้าขอแก้แผน)<textarea rows={3} value={note} onChange={event => setNote(event.target.value)} placeholder="เช่น อย่าแตะไฟล์ CSS ของหน้า Records" /></label> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row">
      <Button primary icon={Check} disabled={busy} onClick={() => decide('approve')}>{plan ? 'อนุมัติแผน' : merging ? 'อนุมัติ merge' : 'อนุมัติให้ทำต่อ'}</Button>
      {plan ? <Button icon={RotateCcw} disabled={busy} onClick={() => decide('revise')}>ขอแก้แผน</Button> : null}
      <Button danger icon={X} disabled={busy} onClick={() => decide('reject')}>{plan ? 'ไม่อนุมัติ หยุดงาน' : merging ? 'ปฏิเสธ merge (เก็บ branch ไว้)' : 'หยุดงาน'}</Button>
    </div>
  </section>;
}

function adjustText(row) {
  return [row.adjust?.independence ? 'ตัดคะแนนเพราะเป็นตัวที่เขียนโค้ด' : '', row.adjust?.spread ? 'ตัดคะแนนเพราะซ้ำกับส่วนที่ทำพร้อมกัน' : ''].filter(Boolean).join(' · ');
}

// Every automatic choice made for this job: who was picked for which step, why, and the scores of all AIs.
function RoutingView({ job }) {
  const decisions = [...(job.routing || [])].reverse();
  return <div className="routing-view">
    <p className="muted">{job.settings?.routing?.mode === 'auto' ? 'โปรไฟล์ ' + (profileNames[job.settings.routing.profile] || job.settings.routing.profile) : 'งานนี้ใช้ตารางกำหนดเอง'}
      {job.pinned ? ' · Task Card กำหนด: ' + Object.entries(job.pinned).map(([role, provider]) => (roleNames[role] || role) + ' → ' + providerName(provider)).join(', ') : ''}</p>
    <ol className="events">{decisions.map((decision, index) => <li key={decision.at + ':' + index}>
      <span>{time(decision.at)}</span>
      <div>
        <strong>{roleNames[decision.role] || decision.role}{decision.round ? ' · รอบแก้ ' + decision.round : ''} → {decision.attempts?.length ? decision.attempts.map(providerName).join(' แล้วลอง ') : 'ยังไม่ได้เลือก'}</strong>
        <p>{decision.ranking[0]?.reason || '—'}</p>
        <details><summary>คะแนนของทุก AI</summary>
          <table className="steps"><thead><tr><th>อันดับ</th><th>AI</th><th>รวม</th>{Object.keys(factorLabels).map(key => <th key={key}>{factorLabels[key]}</th>)}</tr></thead>
            <tbody>{decision.ranking.map(row => <tr key={row.provider}><td>{row.rank}</td><td>{providerName(row.provider)}{adjustText(row) ? <small>{adjustText(row)}</small> : null}</td><td>{row.score}</td>
              {Object.keys(factorLabels).map(key => <td key={key}>{row.parts[key]}</td>)}</tr>)}</tbody></table>
          {decision.skipped?.length ? <small>ข้าม: {decision.skipped.map(item => providerName(item.provider) + ' (' + item.reason + ')').join(', ')}</small> : null}
        </details>
      </div>
    </li>)}</ol>
  </div>;
}

// History line: long AI summaries are clamped to three lines until clicked.
function EventItem({ event }) {
  const [open, setOpen] = useState(false);
  const long = (event.detail || '').length > 220;
  return <li className={event.provider ? 'by-' + event.provider : ''}>
    <span className="event-time">{time(event.at)}</span>
    <div>
      <strong>{event.title}{event.provider ? <em>{providerName(event.provider)}</em> : null}</strong>
      <div className={long && !open ? 'clamp' : ''}><Markdown text={event.detail} /></div>
      {long ? <button type="button" className="link small" onClick={() => setOpen(value => !value)}>{open ? 'ย่อ' : 'อ่านต่อ'}</button> : null}
    </div>
  </li>;
}

// Main steps stay visible; system steps (worktree cleanup, Relay update, merge) fold into one group.
function EventTimeline({ events }) {
  const { main, system } = useMemo(() => groupSystemSteps(events), [events]);
  if (!main.length && !system.length) return <ol className="events timeline"><li><p>รอเริ่มงาน</p></li></ol>;
  return <>
    {system.length ? <details className="system-steps">
      <summary>ขั้นตอนระบบ ({system.length})</summary>
      <ol className="events timeline">{[...system].reverse().map(({ event, index }) => <EventItem key={index} event={event} />)}</ol>
    </details> : null}
    <ol className="events timeline">{[...main].reverse().map(({ event, index }) => <EventItem key={index} event={event} />)}</ol>
  </>;
}

const jobDetailTabs = [
  ['events', 'ประวัติการทำงาน'], ['review', 'รีวิว'], ['checks', 'ผลทดสอบ'],
  ['diff', 'Git diff'], ['usage', 'การใช้ AI'], ['routing', 'การจ่ายงาน']
];

function JobChecks({ checks = [] }) {
  if (!checks.length) return <p className="muted">ยังไม่มีผลทดสอบ</p>;
  return checks.map((check, index) => {
    const code = check.exitCode ?? check.code;
    const status = check.ok ?? (code == null ? null : code === 0);
    return <details key={index} className="check">
      <summary><span className={'check-dot ' + (status === true ? 'ok' : status === false ? 'bad' : 'off')} />
        {check.command ?? check.label}<em>{status === true ? 'ผ่าน' : status === false ? 'ไม่ผ่าน' : 'ไม่ได้รัน'}</em></summary>
      {Array.isArray(check.failedTests) && check.failedTests.length ? <div className="failed-tests">
        <strong>เทสต์ที่ล้ม ({check.failedTests.length})</strong>
        <ul>{check.failedTests.map((test, i) => <li key={i}><code>{test.name}</code>{test.error ? <pre>{test.error}</pre> : null}</li>)}</ul>
      </div> : null}
      <pre>{check.output}</pre>
    </details>;
  });
}

export default function JobDetailView({ job, projectName, monitor, relayRestart, approvalRequested, reviewRequested, fixRequested, onApproval, onDestinationFocused, back, retry, updated,
  removed, onAcceptanceUpdated, roundLimit }) {
  const [tab, setTab] = useState(() => reviewRequested ? 'review' : 'events');
  const [diff, setDiff] = useState(null);
  const [diffAttempt, setDiffAttempt] = useState(0);
  const [focus, setFocus] = useState(null);
  const [cancelError, setCancelError] = useState('');
  const [fixOpen, setFixOpen] = useState(false);
  const approvalRef = useRef(null);
  const nextStepRef = useRef(null);
  const detailRef = useRef(null);
  const mergeAction = useJobMerge(job, updated);
  const { snapshot } = monitor;
  const active = monitor.connection === 'stale' ? null : activeMonitorJobs(snapshot).find(item => item.id === job.id);
  const latest = snapshot?.lastFinishedJob;
  // A manual fix reuses the job ID. Ignore snapshots from the previous round.
  const liveJob = active?.id === job.id && (active.startedAt ?? 0) >= (job.fixRequest?.at ?? 0) &&
    (!job.finishedAt || active.startedAt > job.finishedAt) ? active : null;
  const finishedJob = latest?.id === job.id &&
    latest.finishedAt >= Math.max(job.startedAt ?? 0, job.fixRequest?.at ?? 0, job.finishedAt ?? 0) ? latest : null;
  const status = liveJob?.status ?? finishedJob?.status ?? job.status;
  const savedJob = useSavedJobMonitor(job.id, Boolean(liveJob), status, monitor.connection === 'stale');
  const monitorJob = liveJob ?? (savedJob?.status === status ? savedJob : null);
  const busy = busyStatuses.has(status);
  const canAct = !busy && !busyStatuses.has(job.status);
  // Approval is also checked against fresh state before a decision is sent.
  const showApproval = job.status === 'waiting_approval' && Number.isFinite(job.approval?.requestedAt) &&
    (job.approval.kind !== 'plan' || Boolean(job.plan)) && (!liveJob || sameApproval(job.approval, liveJob.approval));
  const hasBranch = Boolean(job.worktree || job.branchKept);
  const hasResult = hasBranch || Boolean(job.merged);
  const mergeNeedsApproval = job.approvalGates?.includes('before_merge');
  const canMerge = canAct && hasBranch && !job.merged && (!mergeNeedsApproval || doneStatuses.has(job.status));
  const canFix = canMerge && doneStatuses.has(job.status);
  const primaryMerge = canMerge && status === 'complete';
  const primaryFix = canFix && status === 'needs_review';
  const primaryResume = canAct && stuckStatuses.has(status);
  const canCancel = ['queued', 'running', 'waiting_approval'].includes(status);

  // Fetch the diff for the tab or for older finished jobs that lack diffStat.
  const needsDiffStat = !busy && !job.diffStat && job.diff == null;
  const shouldLoadDiff = hasResult && (tab === 'diff' || needsDiffStat);
  const diffVersion = (busy ? 'live' : finishedJob?.finishedAt ?? job.finishedAt ?? 'finished') + ':' + diffAttempt;
  const currentDiff = diff?.version === diffVersion ? diff : null;
  useEffect(() => {
    if (!shouldLoadDiff || currentDiff) return;
    const controller = new AbortController();
    const { signal } = controller;
    api('/jobs/' + job.id + '/diff', 'GET', undefined, { signal, cache: 'no-store' }).then(
      value => { if (!signal.aborted) setDiff({ version: diffVersion, value }); },
      error => { if (!signal.aborted) setDiff({ version: diffVersion, error: error.message }); }
    );
    return () => controller.abort();
  }, [job.id, shouldLoadDiff, diffVersion, currentDiff]);

  useEffect(() => {
    if (!fixRequested) return;
    if (canFix) { setFixOpen(true); jumpTo(nextStepRef); }
    else if (!busy) jumpTo(detailRef);
    else return;
    onDestinationFocused();
  }, [fixRequested, canFix, busy, onDestinationFocused]);

  useEffect(() => {
    if (reviewRequested) {
      setTab('review');
      jumpTo(detailRef);
    } else if (approvalRequested && busy && showApproval) {
      jumpTo(approvalRef);
    } else return;
    onDestinationFocused();
  }, [reviewRequested, approvalRequested, busy, showApproval, onDestinationFocused]);

  function openDetailTab(nextTab, file) {
    if (nextTab === 'diff') {
      setFocus(file || null);
      if (currentDiff && (busy || currentDiff.error)) setDiffAttempt(attempt => attempt + 1);
    }
    setTab(nextTab);
  }

  function jumpTo(ref) {
    ref.current?.focus({ preventScroll: true });
    ref.current?.scrollIntoView({ block: 'start' });
  }

  async function cancel() {
    setCancelError('');
    try { updated(await api('/jobs/' + job.id + '/cancel', 'POST')); }
    catch (error) { setCancelError(error.message); }
  }

  const mergeButton = canMerge ? <Button primary={primaryMerge} icon={GitBranch}
    onClick={() => {
      jumpTo(nextStepRef);
      if (!mergeAction.check) void mergeAction.prepare();
    }} disabled={Boolean(mergeAction.busyState)}>
    {mergeAction.busyState === 'check' ? 'กำลังตรวจ…' : mergeNeedsApproval ? 'ขออนุมัติ merge' :
      primaryMerge || job.status !== 'needs_review' ? 'Merge เข้า repo' : 'Merge ทั้งที่ยังมีปัญหา'}
  </Button> : null;
  const roleStages = monitorJob?.stages.filter(stage => workKeys.has(stage.key)) ?? [];
  const archivedStages = monitorJob?.stages.filter(stage =>
    ['prepare', 'integrate', 'delivery'].includes(stage.key) && stage.status !== 'pending') ?? [];
  const stepperStages = { ...job.stages, ...Object.fromEntries(
    (monitorJob?.stages ?? []).map(stage => [stage.key, { ...job.stages?.[stage.key], ...stage }])
  ) };
  const diffText = currentDiff?.value?.diff;
  const emptyDiffStat = diffText === '' ? { files: 0, additions: 0, deletions: 0 } : undefined;
  const detailTab = tab === 'routing' && !job.routing?.length ? 'events' : tab;
  const keepPipeline = status === 'needs_review';
  const heroBadge = getJobStatusBadge({ ...job, status });
  const tabCounts = {
    events: job.events?.length || null,
    review: job.reviewHistory?.length || (job.review ? 1 : null),
    checks: job.checks?.length || null,
    diff: job.diffStat?.files ?? null,
    usage: job.usage?.calls ?? null,
    routing: job.routing?.length || null
  };

  return <div className="job-detail">
    <header className={'job-header card is-' + heroBadge.status}>
      <div className="job-header-top">
        <button type="button" className="back" onClick={back}><ChevronLeft size={15} /> กลับไปภาพรวม</button>
        {canCancel || primaryMerge || primaryFix || primaryResume ? <div className="job-header-actions">
          {canCancel ? <Button danger icon={X} onClick={cancel}>หยุดงาน</Button> : null}
          {primaryMerge ? mergeButton : null}
          {primaryFix ? <Button primary icon={Wrench} aria-expanded={fixOpen} onClick={() => { setFixOpen(true); jumpTo(nextStepRef); }}>แก้ต่ออีกรอบ</Button> : null}
          {primaryResume ? <Button primary icon={RotateCcw} onClick={() => retry(job)}>ทำต่อจากจุดที่ค้าง</Button> : null}
        </div> : null}
      </div>
      <div className="job-header-main">
        <div className="job-title-row">
          <h1>{job.title}</h1>
          <span className={'status ' + heroBadge.status}>{heroBadge.label}</span>
          {job.review?.partial === true ? <span className="partial-badge" title="diff ใหญ่เกินที่ส่งให้ผู้รีวิว จึงไม่ merge อัตโนมัติ"><TriangleExclamationPoint size={13} aria-hidden="true" /> รีวิวบางส่วน (diff ถูกตัด)</span> : null}
        </div>
        <div className="job-meta">
          {projectName ? <span className="job-meta-chip project">{projectName}</span> : null}
          <span className="job-meta-chip">{jobTypes[job.type || 'feature']}</span>
          <span className="job-meta-chip">สร้าง {dateTime(job.createdAt)}</span>
          {!busy && job.startedAt ? <span className="job-meta-chip">ใช้เวลา {jobDuration({ ...job, finishedAt: finishedJob?.finishedAt ?? job.finishedAt })}</span> : null}
          {job.card ? <span className="job-meta-chip">{job.source && job.source !== 'card' ? 'Task Card · ' + (sourceNames[job.source] || job.source) : 'Task Card'}</span> : null}
          <PreviousAttemptMeta job={job} />
        </div>
      </div>
    </header>
    {job.error ? <p className="error banner" role="alert"><TriangleExclamationPoint size={16} aria-hidden="true" /> {job.error}</p> : null}
    {cancelError ? <p className="error banner" role="alert">{cancelError}</p> : null}
    {busy || keepPipeline ? <LiveMonitor monitor={monitor} job={monitorJob} saved={keepPipeline || (!liveJob && Boolean(monitorJob))}
      fallbackJob={{ ...job, status }} onApproval={onApproval} hideIdentity detailJob={job} pipelineOnly={keepPipeline} roundLimit={roundLimit}
      onReview={() => { openDetailTab('review'); jumpTo(detailRef); }}>
      <div className="monitor-legacy-progress">
        {savedJob === undefined ? <p className="muted" role="status">กำลังโหลดข้อมูลติดตามงาน…</p> :
          <Stepper job={{ ...job, status }} inactive={Boolean(snapshot) || status === 'queued'} />}
        <TeamTree job={job} />
      </div>
    </LiveMonitor> : null}
    {busy && showApproval ? <ApprovalPanel key={job.approval.kind + ':' + job.approval.requestedAt}
      job={job} panelRef={approvalRef} onAcceptanceUpdated={onAcceptanceUpdated} /> : null}
    {!busy ? <>
      <OutcomeTiles job={job} diffStat={emptyDiffStat} diffText={diffText}
        onOpenTab={nextTab => { openDetailTab(nextTab); jumpTo(detailRef); }} />
      <div className={'job-overview' + (canAct ? '' : ' single')}>
        {canAct ? <section ref={nextStepRef} tabIndex={-1} className="card detail next-step" aria-label="ขั้นต่อไป">
          <JobActions job={job} relayRestart={relayRestart} updated={updated} removed={removed} retry={retry}
            canFix={canFix} fixOpen={fixOpen} setFixOpen={setFixOpen} primaryFix={primaryFix}
            canMerge={canMerge} mergeNeedsApproval={mergeNeedsApproval} mergeAction={mergeAction}
            mergeButton={primaryMerge || mergeAction.check ? null : mergeButton} />
        </section> : null}
        <AcceptanceChecklist job={job} onUpdated={onAcceptanceUpdated} readOnly={!canAct} />
      </div>
      <StageStepper job={{ ...job, status, stages: stepperStages }}>
        <div className="archived-stage-details">
          {archivedStages.length ? <MonitorTimeline job={monitorJob} keys={archivedStages.map(stage => stage.key)} /> : null}
          <TeamTree job={job} team={job.team ?? monitorJob?.team} roleStages={roleStages} archived />
          {monitorJob?.activities.length ? <MonitorActivityList key={job.id} job={monitorJob} rounds={job.roundHistory ?? job.rounds} /> : null}
        </div>
      </StageStepper>
    </> : null}
    <div className="detail-grid">
      <section className="card detail job-detail-tabs" ref={detailRef} tabIndex={-1} aria-label="รายละเอียดผลและประวัติงาน">
        <div className="filters tabs" role="group" aria-label="รายละเอียดงาน">
          {jobDetailTabs.filter(([key]) => key !== 'routing' || job.routing?.length).map(([key, label]) => (
            <button key={key} type="button" aria-pressed={detailTab === key} onClick={() => openDetailTab(key)}>
              {label}{tabCounts[key] != null ? <span className="count">{tabCounts[key]}</span> : null}
            </button>
          ))}
        </div>
        {detailTab === 'review' ? <ReviewHistoryList job={job}
          renderFinding={hasResult ? text => <Finding text={text} openFile={file => openDetailTab('diff', file)} /> : undefined} /> :
          detailTab === 'checks' ? <JobChecks checks={job.checks} /> :
          detailTab === 'routing' ? <RoutingView job={job} /> :
          detailTab === 'usage' ? <UsageView job={job} /> :
          detailTab === 'diff' ? !hasResult ? <p className="muted">ยังไม่มีผลลัพธ์ของงานนี้</p> :
            currentDiff?.error ? <p role="alert" className="error">{currentDiff.error}</p> :
            currentDiff?.value ? <DiffView diff={currentDiff.value} focus={focus} /> : <p role="status">กำลังโหลด diff…</p> :
          <EventTimeline events={job.events} />}
      </section>
      <aside className="facts-column">
        <section className="card detail facts">
          <h2>สรุปงาน</h2>
          <details className="fact" open={job.prompt.length < 500}><summary><h3>โจทย์</h3></summary><p className="preline">{job.prompt}</p></details>
          {job.plan ? <details className="fact"><summary><h3>แผนงาน</h3><CardSubtaskBadge plan={job.plan} /></summary>
            <h4>ข้อตกลงระหว่างส่วน</h4><p className="preline">{job.plan.contract}</p>
            {busy && !(showApproval && job.approval.kind === 'plan') && job.plan.acceptance ? <><h4>เกณฑ์รับงาน</h4><p className="preline">{job.plan.acceptance}</p></> : null}
            {job.plan.subtasksFromCard === true ? <PlanTaskGroups plan={job.plan} single={job.single} Heading="h4" /> : null}
          </details> : null}
          {job.scope ? <div className="fact"><h3>Scope</h3><p>{job.scope.include?.length ? 'แก้ได้เฉพาะ ' + job.scope.include.join(', ') : ''}{job.scope.exclude?.length ? ' · ห้ามแก้ ' + job.scope.exclude.join(', ') : ''}</p></div> : null}
          {job.branch && hasResult ? <div className="fact"><h3>Branch ผลลัพธ์</h3><code>{job.branch}</code>{job.worktree ? <small>{job.worktree}</small> : null}</div> : null}
          {job.budgetUsd != null ? <div className="fact"><h3>งบ</h3><p>{'$' + job.budgetUsd}</p></div> : null}
        </section>
      </aside>
    </div>
  </div>;
}
