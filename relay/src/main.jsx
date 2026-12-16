import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans-thai';
import { Check, ChevronLeft, FolderOpen, TriangleExclamationPoint, Clock, GitBranch, RotateCcw, Trash, Wrench, X } from 'lucide-react';
import AppLayout, {
  Button, CopyButton, LiveMonitor, MonitorActivityList, MonitorTimeline, ProviderCard, ProviderIcon, RouteTable, TeamTree
} from './AppLayout.jsx';
import {
  activeJobId, activeMonitorJobs, api, busyStatuses, complexityNames, dateTime, duration, factorLabels,
  hasDuplicate, isEditableTarget, jobDuration, jobTypes, providerName, providers, quote, readState,
  readStorage, repoName, restartUnconfirmedMessage, restartWaitingMessage, roleNames, sameApproval, samePath,
  stageName, stageNames, stageStatus, time, tokens, updateRoutes, usd, useJobAlerts, useRelayConnection,
  useSavedJobMonitor, workKeys, writeStorage
} from './appHelpers.js';
import StatsPage from './StatsPage.jsx';
import ChatPage from './ChatPage.jsx';
import OverviewPage from './OverviewPage.jsx';
import ProjectsPage from './ProjectsPage.jsx';
import SettingsPage from './SettingsPage.jsx';
import { AcceptanceChecklist, OutcomeTiles, ReviewHistoryList, StageStepper } from './JobDetailPanels.jsx';
import { Markdown, InlineMarkdown } from './markdown.js';
import { getJobStatusBadge, statusLabels } from './jobBadge.js';
import { groupSystemSteps } from './systemSteps.js';
import { bestProvider, doneStatuses, isQueueActive, isQueueWaiting, isRunningJob, stuckStatuses } from './overviewHelpers.js';
import './style.css';

const draftKey = 'relay.newJobDraft';
const promptLimit = 8000;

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

function NewJob({ close, created, previous, jobs, projects, settings, quotas }) {
  const cardRequiresMergeApproval = previous?.card?.approvals?.includes('before_merge') === true;
  const [form, setForm] = useState(() => {
    const draft = previous?.title ? null : readStorage(draftKey);
    const source = previous?.title ? previous : { ...draft, ...(previous?.repo ? { repo: previous.repo } : {}) };
    return { title: source.title || '', repo: source.repo || '', prompt: source.prompt || '', runChecks: Boolean(source.runChecks),
      type: source.type || 'feature', approvePlan: Boolean(source.approvalGates?.includes('after_plan') ?? source.approvePlan),
      approveMerge: cardRequiresMergeApproval || Boolean(source.approvalGates?.includes('before_merge') ?? source.approveMerge) };
  });
  const [override, setOverride] = useState(Boolean(previous?.settings) && JSON.stringify(previous.settings.routes) !== JSON.stringify(settings.routes));
  const [routes, setRoutes] = useState(structuredClone(previous?.settings?.routes || settings.routes));
  const [repoInfo, setRepoInfo] = useState(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [mode, setMode] = useState('form');
  const [cardText, setCardText] = useState('');
  const recentRepos = [...new Set([...jobs].reverse().map(job => job.repo))]
    .filter(repo => !projects.some(project => samePath(project.path, repo))).slice(0, 8);
  const chosenProject = projects.find(project => samePath(project.path, form.repo.trim()));
  const set = (key, value) => setForm(current => ({ ...current, [key]: value }));

  useEffect(() => { if (!previous?.title) writeStorage(draftKey, form); }, [form, previous]);
  useEffect(() => {
    const repo = form.repo.trim();
    if (!repo) { setRepoInfo(null); return; }
    const timer = setTimeout(async () => {
      try { setRepoInfo({ ok: true, ...(await api('/repo/check', 'POST', { repo })) }); }
      catch (error) { setRepoInfo({ ok: false, error: error.message }); }
    }, 450);
    return () => clearTimeout(timer);
  }, [form.repo]);
  useEffect(() => {
    const escape = event => { if (event.key === 'Escape' && !pending) close(); };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [close, pending]);

  async function submit(event) {
    event.preventDefault();
    if (mode === 'form' && override && hasDuplicate(routes)) { setError('ตัวหลักและตัวสำรองต้องไม่ซ้ำกัน'); return; }
    let card;
    if (mode === 'card') {
      try { card = JSON.parse(cardText); } catch (error) { setError('JSON ไม่ถูกต้อง: ' + error.message); return; }
    }
    setPending(true);
    setError('');
    try {
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
      const approvals = [];
      if (form.approvePlan) approvals.push('after_plan');
      if (form.approveMerge) approvals.push('before_merge');
      const job = mode === 'card' ? await api('/cards', 'POST', { card: { ...card, source: card.source || { kind: 'paste' } } }) :
        await api('/jobs', 'POST', { title: form.title, repo: form.repo, prompt: form.prompt, runChecks: form.runChecks, type: form.type,
          approvals, routes: override ? routes : undefined, fromJob: previous?.id,
          cardFrom: previous?.card ? previous.cardFrom ?? previous.id : undefined });
      if (!previous?.title) writeStorage(draftKey, null);
      created(job);
    } catch (error) { setError(error.message); setPending(false); }
  }
  const limit = previous?.card ? Math.max(20_000, previous.prompt?.length || 0) : promptLimit;
  const canReusePlan = previous?.plan && previous.prompt === form.prompt.trim();
  const resumable = previous?.stages?.backend?.status === 'done' && previous?.stages?.frontend?.status === 'done' && (previous.worktree || previous.branchKept);
  return <div className="overlay new-job-overlay">
    <form role="dialog" aria-modal="true" aria-labelledby="create-title" className="card dialog new-job-dialog" onSubmit={submit}>
      <header><h2 id="create-title">{previous?.title ? 'สร้างงานจากโจทย์เดิม' : 'สร้างงาน'}</h2>
        <button title="ปิด" aria-label="ปิด" className="icon-button" type="button" onClick={close} disabled={pending}><X size={22} /></button>
      </header>
      <div className="new-job-body">
        {previous?.title ? null : <div className="filters" aria-label="วิธีสร้างงาน">
          <button type="button" aria-pressed={mode === 'form'} onClick={() => { setMode('form'); setError(''); }}>กรอกเอง</button>
          <button type="button" aria-pressed={mode === 'card'} onClick={() => { setMode('card'); setError(''); }}>วาง Task Card</button>
        </div>}
        {mode === 'card' ? <>
          <label>Task Card (JSON)<textarea className="card-json" required rows={14} value={cardText} spellCheck={false}
            placeholder={'{\n  "title": "…",\n  "project": "ชื่อโปรเจกต์ใน Relay",\n  "goal": "…",\n  "acceptance": [{ "text": "…", "check": "command", "command": "…" }]\n}'}
            onChange={event => setCardText(event.target.value)} /></label>
          <small>วาง Task Card ที่ได้จาก Chat ฟิลด์ที่จำเป็นคือ title, project และ goal ส่วน acceptance แบบ command Relay จะรันเป็นคำสั่งทดสอบให้</small>
          <small>ถ้าต้องการอนุมัติก่อน merge ให้ใส่ <code>before_merge</code> ในรายการ <code>approvals</code></small>
        </> : <>
          <label>ชื่องาน<input autoFocus required name="title" maxLength={100} placeholder="เพิ่มระบบจองคิว" value={form.title} onChange={event => set('title', event.target.value)} /></label>
          {projects.length ? <label>โปรเจกต์<select value={chosenProject?.id || ''} onChange={event => {
            const project = projects.find(item => item.id === event.target.value);
            set('repo', project ? project.path : '');
            if (project?.checks?.length) set('runChecks', true);
          }}>
            <option value="">พาธอื่น (พิมพ์เอง)</option>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select></label> : null}
          <label>พาธ Git repo<input required name="repo" maxLength={500} list="recent-repos" placeholder={'D:\\Projects\\my-app'} value={form.repo} onChange={event => set('repo', event.target.value)} /></label>
          <datalist id="recent-repos">{recentRepos.map(repo => <option key={repo} value={repo} />)}</datalist>
          {repoInfo?.ok ? <p className="repo-info"><GitBranch size={15} aria-hidden="true" /> {repoInfo.branch} · <code>{repoInfo.base}</code> {repoInfo.subject}
            {repoInfo.uncommitted ? <span className="warn-text"> · มี {repoInfo.uncommitted} ไฟล์ที่ยังไม่ commit จะไม่ถูกส่งไป</span> : null}</p> :
            repoInfo ? <p className="repo-info bad">{repoInfo.error}</p> :
            <small>แอปส่งไฟล์โค้ดจาก commit HEAD และโจทย์ไปยัง AI ที่เลือกตามการตั้งค่า</small>}
          <label>โจทย์และเกณฑ์รับงาน<textarea required name="prompt" maxLength={limit} rows={6} placeholder="ระบุสิ่งที่ต้องการให้ AI ทำและวิธีตรวจว่าเสร็จแล้ว" value={form.prompt} onChange={event => set('prompt', event.target.value)} /></label>
          <small className={'counter' + (form.prompt.length > limit * 0.9 ? ' warn-text' : '')}>{form.prompt.length.toLocaleString()} / {limit.toLocaleString()} ตัวอักษร{previous?.title ? '' : ' · บันทึกร่างอัตโนมัติ'}</small>
          {previous?.card ? <p className="repo-info">ใช้ค่าจาก Task Card เดิมด้วย: {[
            previous.scope ? 'ขอบเขตไฟล์' : null,
            previous.checkCommands?.length ? 'คำสั่งตรวจ ' + previous.checkCommands.length + ' คำสั่ง' : null,
            previous.pinned ? 'AI ที่ต้องการ' : null,
            previous.cardSubtasks ? 'งานย่อยที่กำหนดเอง' : null,
            previous.card.routing?.budget_usd !== undefined ? 'งบของการ์ด' : null
          ].filter(Boolean).join(' · ') || 'ที่มาของการ์ด'}</p> : null}
          {canReusePlan ? <p className="repo-info">{resumable ?
            'ทำต่อจากจุดที่ค้างได้ ถ้า repo ยังอยู่ที่ commit เดิม Relay จะใช้แผนและผล Backend / Frontend เดิม แล้วไปขั้นทดสอบและรีวิวต่อ' :
            'ใช้แผนจากงานเดิมได้ ถ้า repo ยังอยู่ที่ commit เดิม Relay จะข้ามขั้นวางแผนเพื่อประหยัดโควตา'}</p> : null}
          <label>ประเภทงาน<select value={form.type} onChange={event => set('type', event.target.value)}>
            {Object.entries(jobTypes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label className="checkbox"><input type="checkbox" checked={form.approvePlan} onChange={event => set('approvePlan', event.target.checked)} />หยุดให้ฉันตรวจและอนุมัติแผนก่อนลงมือแก้โค้ด</label>
          <label className="checkbox"><input type="checkbox" checked={form.approveMerge} disabled={cardRequiresMergeApproval}
            onChange={event => set('approveMerge', event.target.checked)} />{cardRequiresMergeApproval ? 'Task Card เดิมกำหนดให้อนุมัติก่อน merge' : 'ให้ฉันตรวจผลและอนุมัติก่อน merge'}</label>
          <label className="checkbox"><input type="checkbox" name="runChecks" checked={form.runChecks} onChange={event => set('runChecks', event.target.checked)} />
            {chosenProject?.checks?.length ? 'รันคำสั่งทดสอบของโปรเจกต์ (' + chosenProject.checks.length + ' คำสั่ง) และให้ AI แก้จนผ่าน' : 'รัน npm test และ build ที่มีใน repo นี้ และให้ AI แก้จนผ่าน'}</label>
          <small>เลือกสำหรับ repo ที่คุณไว้วางใจ แอปอาจติดตั้ง dependencies จาก lockfile และรันโค้ดที่เพิ่งแก้บนเครื่อง</small>
          <details className="advanced" open={override} onToggle={event => setOverride(event.currentTarget.open)}>
            <summary>เลือก AI เฉพาะงานนี้ (งานนี้จะไม่ใช้การเลือกอัตโนมัติ)</summary>
            <RouteTable routes={routes} quotas={quotas} label="AI สำหรับงานนี้" onChange={(role, index, value) => setRoutes(current => updateRoutes(current, role, index, value))} />
          </details>
        </>}
      </div>
      <footer>
        {error ? <p role="alert" className="error">{error}</p> : null}
        <Button disabled={pending} onClick={close}>ยกเลิก</Button>
        <button type="submit" className="button primary" disabled={pending}>{pending ? 'กำลังเพิ่มงาน…' : 'เพิ่มเข้าคิว'}</button>
      </footer>
    </form>
  </div>;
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

// Merge in two steps: check first (target branch, uncommitted files, predicted conflicts), then confirm.
function useJobMerge(job, updated) {
  const [preview, setPreview] = useState(null);
  const version = job.finishedAt ?? job.status;
  const check = preview?.version === version ? preview.check : null;
  const [cleanupAfter, setCleanupAfter] = useState(true);
  const [busyState, setBusyState] = useState('');
  const [error, setError] = useState('');
  async function prepare() {
    setBusyState('check'); setError('');
    try { setPreview({ version, check: await api('/jobs/' + job.id + '/merge-check') }); }
    catch (error) { setError(error.message); } finally { setBusyState(''); }
  }
  async function merge() {
    setBusyState('merge'); setError('');
    try { updated(await api('/jobs/' + job.id + '/merge', 'POST', { target: check.target, cleanup: cleanupAfter })); close(); }
    catch (error) { setError(error.message); if (error.data?.check) setPreview({ version, check: error.data.check }); }
    finally { setBusyState(''); }
  }
  function close() { setPreview(null); setError(''); }
  return { check, cleanupAfter, setCleanupAfter, busyState, error, prepare, merge, close };
}

function MergePanel({ job, mergeAction, mergeNeedsApproval }) {
  const { check, cleanupAfter, setCleanupAfter, busyState, error, prepare, merge, close } = mergeAction;
  if (!check) return error ? <p role="alert" className="error">{error}</p> : null;
  const blocked = check.blockers.length > 0;
  const confirmLabel = mergeNeedsApproval ? 'ขออนุมัติ merge เข้า ' + check.target :
    check.alreadyMerged ? 'บันทึกว่า merge แล้ว' : 'ยืนยัน merge เข้า ' + check.target;
  const pendingLabel = mergeNeedsApproval ? 'กำลังขออนุมัติ…' : 'กำลัง merge…';
  return <div className={'merge-panel open' + (blocked ? ' blocked' : '')}>
    <strong>{check.alreadyMerged ? 'branch นี้อยู่ใน ' + check.target + ' แล้ว' : 'Merge ' + job.branch + ' → ' + check.target}</strong>
    {check.stat ? <small>{check.stat}</small> : null}
    <ul>
      {check.alreadyMerged ? <li>ไม่ต้อง merge ซ้ำ Relay จะบันทึกว่า merge แล้ว</li> :
        check.fastForward ? <li>fast-forward: ไม่มี commit ใหม่บน {check.target} ระหว่างทาง จึงไม่มีทางชนกัน</li> :
        !check.conflicts.length ? <li>{check.target} มี commit ใหม่ระหว่างทาง Relay จะสร้าง merge commit ให้ จำลองแล้วไม่ชนกัน</li> : null}
      {check.otherBranch ? <li className="warn-text">งานนี้เริ่มจาก {check.expected} แต่ตอนนี้ repo อยู่บน {check.target}</li> : null}
      {check.blockers.map(item => <li key={item} className="bad-text">{item}</li>)}
      {check.overlap?.length ? <li className="files">ไฟล์ที่แก้ค้างและงานนี้จะ merge ทับ: {check.overlap.join(', ')}</li> : null}
      {check.staged?.length ? <li className="files">ไฟล์ที่ stage ไว้: {check.staged.join(', ')}</li> : null}
      {!check.overlap && check.dirty.length ? <li className="files">{check.dirty.join(', ')}</li> : null}
      {check.untouched ? <li>repo มีไฟล์ที่แก้ค้างไว้ {check.untouched} ไฟล์ซึ่งงานนี้ไม่ได้แตะ merge ได้ และไฟล์เหล่านั้นจะอยู่เหมือนเดิม</li> : null}
      {check.conflicts.length ? <li className="files">ไฟล์ที่จะชน: {check.conflicts.join(', ')}</li> : null}
    </ul>
    {blocked ? null : <label className="checkbox"><input type="checkbox" checked={cleanupAfter} onChange={event => setCleanupAfter(event.target.checked)} />หลัง merge ล้าง worktree และลบ branch ของงานนี้</label>}
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row">
      {blocked ? <Button onClick={prepare} disabled={Boolean(busyState)}>ตรวจอีกครั้ง</Button> :
        <Button primary icon={Check} onClick={merge} disabled={Boolean(busyState)}>{busyState === 'merge' ? pendingLabel : confirmLabel}</Button>}
      <Button onClick={close} disabled={busyState === 'merge'}>ยกเลิก</Button>
    </div>
  </div>;
}

// A ready-to-paste brief for a Claude Code session: where the work is, what is still wrong, and what done means.
function handoffPrompt(job) {
  const findings = job.review?.findings || [];
  const failed = (job.checks || []).filter(item => item.code !== 0 && item.code !== null);
  const lines = [
    'งานนี้มาจาก Relay: "' + job.title + '" ช่วยแก้ปัญหาที่ยังค้างให้เสร็จ',
    '',
    ...(job.merged ? ['repo: ' + job.repo, 'งานนี้ merge เข้า ' + job.merged.into + ' แล้ว (commit ' + job.merged.commit.slice(0, 10) + ') ให้แก้ต่อบน ' + job.merged.into]
      : [job.worktree ? 'ทำงานในโฟลเดอร์นี้ (เป็น git worktree ที่อยู่บน branch ของงานแล้ว): ' + job.worktree
        : 'repo: ' + job.repo + ' ให้ checkout branch ' + job.branch + ' ก่อน',
      'branch: ' + job.branch + (job.base ? ' (เริ่มจาก commit ' + job.base.slice(0, 10) + ')' : '')]),
    ''
  ];
  if (findings.length) {
    lines.push('ปัญหาที่รีวิวเจอ:');
    findings.forEach((item, index) => {
      const detail = typeof item === 'string' ? item : item.detail || item.text || item.summary || JSON.stringify(item);
      const owner = item.owner ? '[' + (roleNames[item.owner] || item.owner) + '] ' : '';
      lines.push((index + 1) + '. ' + owner + detail);
    });
    lines.push('');
  }
  if (failed.length) {
    lines.push('เทสที่ไม่ผ่าน:');
    for (const item of failed) lines.push('- ' + item.label + ' (exit ' + item.code + ')\n' + String(item.output || '').slice(-1200).trim());
    lines.push('');
  }
  if (job.review?.summary) lines.push('สรุปจากรีวิว: ' + job.review.summary, '');
  if (job.prompt) lines.push('โจทย์เดิม:', job.prompt.slice(0, 2500), '');
  const tip = job.merged ? (job.merged.tip || job.merged.commit).slice(0, 10) : 'HEAD';
  lines.push('ดูการเปลี่ยนแปลงของงานนี้ได้ด้วย git diff ' + (job.base ? job.base.slice(0, 10) : tip + '~1') + '..' + tip,
    'แก้ให้ครบ รันเทสให้ผ่าน แล้ว commit ' + (job.merged ? 'บน ' + job.merged.into : 'บน branch นี้') + ' ห้าม push');
  return lines.join('\n');
}

// One more fix round on the same branch, or hand the open problems to a Claude Code session.
function FixPanel({ job, updated, open, setOpen, showTrigger }) {
  const [note, setNote] = useState('');
  const [provider, setProvider] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const findings = job.review?.findings?.length || 0;
  const failed = (job.checks || []).filter(item => item.code !== 0 && item.code !== null).length;
  async function send() {
    setSending(true); setError('');
    try { updated(await api('/jobs/' + job.id + '/fix', 'POST', { note, provider })); setOpen(false); setNote(''); }
    catch (error) { setError(error.message); } finally { setSending(false); }
  }
  const attention = job.status === 'needs_review';
  return <div className={'fix-panel' + (attention ? ' attention' : '')}>
    {attention ? <p className="fix-lead"><Wrench size={15} aria-hidden="true" /> ยังเหลือ{findings ? ' ปัญหาจากรีวิว ' + findings + ' ข้อ' : ''}{findings && failed ? ' ·' : ''}{failed ? ' เทสไม่ผ่าน ' + failed + ' คำสั่ง' : ''}</p> : null}
    {open ? <div className="fix-form">
      <label>บอก AI เพิ่ม (ไม่บังคับ{findings ? '' : ' แต่งานนี้ไม่มีปัญหาค้าง ต้องบอกว่าจะให้แก้อะไร'})
        <textarea rows={3} value={note} onChange={event => setNote(event.target.value)} placeholder="เช่น ข้อ 2 ไม่ต้องแก้ ให้เน้นทำเทสให้ผ่าน" />
      </label>
      <label>ให้ AI ตัวไหนแก้
        <select value={provider} onChange={event => setProvider(event.target.value)}>
          <option value="">ให้ Relay เลือกเอง</option>
          {Object.entries(providers).map(([id, item]) => <option key={id} value={id}>{item.name}</option>)}
        </select>
      </label>
      <small>แก้บน branch เดิม <code>{job.branch}</code> แล้วทดสอบและรีวิวใหม่ 1 รอบ</small>
      {error ? <p role="alert" className="error">{error}</p> : null}
      <div className="action-row">
        <Button primary icon={Wrench} onClick={send} disabled={sending || (!findings && !note.trim())}>{sending ? 'กำลังส่ง…' : 'เริ่มแก้'}</Button>
        <Button onClick={() => { setOpen(false); setError(''); }} disabled={sending}>ยกเลิก</Button>
      </div>
    </div> : <div className="action-row">
      {showTrigger ? <Button icon={Wrench} onClick={() => setOpen(true)}>แก้ต่ออีกรอบ</Button> : null}
      <CopyButton text={handoffPrompt(job)}>คัดลอก prompt ให้ Claude Code</CopyButton>
    </div>}
  </div>;
}

function SelfUpdatePanel({ job, relayRestart }) {
  const { restart, phase, pending, requestError, restartUnconfirmed, changeRestart } = relayRestart;
  const { ui, built, dependencies, restarted } = job.selfUpdate;
  const needsRestart = job.selfUpdate.restart === true && !restarted;
  const status = restart?.status;
  const waiting = status === 'waiting';
  const restarting = phase === 'reconnecting';
  const timedOut = phase === 'timeout';
  const failed = status === 'failed';

  return <div className={'self-update' + (built === false || needsRestart || dependencies ? ' warn' : '')}>
    <strong>อัปเดต Relay</strong>
    {ui || dependencies ? <ul>
      {ui ? <li>{built ? <>build หน้าเว็บใหม่แล้ว <button type="button" className="link small" onClick={() => location.reload()}>รีเฟรชหน้านี้</button> เพื่อใช้เวอร์ชันใหม่</> : <>build หน้าเว็บไม่สำเร็จ รัน <code>npm.cmd run build</code> ในโฟลเดอร์ relay เอง</>}</li> : null}
      {dependencies ? <li>งานนี้แก้ package.json ต้องรัน <code>npm.cmd install</code> ในโฟลเดอร์ relay ก่อน</li> : null}
    </ul> : null}
    {restarted ? <p role="status" className="self-update-status success"><Check size={16} aria-hidden="true" />รีสตาร์ท Relay แล้ว</p> : null}
    {needsRestart ? <>
      {waiting && !restarting && !timedOut ? <p role="status" className="self-update-status warn-text"><Clock size={16} aria-hidden="true" />{restartWaitingMessage(restart.busyCount)}</p> : null}
      {restarting ? <p className="self-update-status">กำลังรอเชื่อมต่อ Relay ใหม่…</p> : null}
      {failed && !restarting && !timedOut ? <div className="error">
        <TriangleExclamationPoint size={16} aria-hidden="true" />
        <div>
          <strong>รีสตาร์ท Relay ไม่สำเร็จ</strong>
          {restart.error ? <p>{restart.error}</p> : null}
          <p>ตรวจข้อความในหน้าต่าง <code>start-relay.bat</code> แล้วเปิด Relay เองหากจำเป็น</p>
        </div>
      </div> : null}
      {requestError && !restarting && !timedOut ? <p className="error">{requestError}</p> : null}
      {restartUnconfirmed && status === 'idle' && !restarting && !timedOut ? <p className="self-update-status warn-text">{restartUnconfirmedMessage}</p> : null}
      {!restarting && !timedOut ? <div className="action-row">
        {waiting ? <Button icon={X} disabled={pending} onClick={() => changeRestart(true)}>ยกเลิกการรอรีสตาร์ท</Button> :
          <Button primary icon={RotateCcw} disabled={pending} onClick={() => changeRestart(false, job.id)}>รีสตาร์ท Relay ตอนนี้</Button>}
      </div> : null}
    </> : null}
  </div>;
}

function JobActions({ job, relayRestart, updated, removed, retry, canFix, fixOpen, setFixOpen, primaryFix,
  canMerge, mergeNeedsApproval, mergeAction, mergeButton }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const hasBranch = Boolean(job.worktree || job.branchKept);
  async function run(task) {
    setWorking(true); setError('');
    try { await task(); } catch (error) { setError(error.message); } finally { setWorking(false); }
  }
  const mergeCommand = 'git -C ' + quote(job.repo) + ' merge ' + job.branch;
  const canCopyMergeCommand = canMerge && !mergeNeedsApproval;
  const merged = job.merged;
  const undoCommand = merged && (merged.fastForward && merged.before ? 'git -C ' + quote(job.repo) + ' revert --no-edit ' + merged.before.slice(0, 10) + '..' + merged.commit.slice(0, 10)
    : 'git -C ' + quote(job.repo) + ' revert --no-edit -m 1 ' + merged.commit.slice(0, 10));
  return <div className="job-actions">
    <h2>ขั้นต่อไป</h2>
    {merged ? <div className="merged-box">
      <p><Check size={16} aria-hidden="true" /> merge เข้า <code>{merged.into}</code> แล้วเมื่อ {dateTime(merged.at)} · commit <code>{merged.commit.slice(0, 7)}</code>{merged.fastForward ? ' (fast-forward)' : ''}</p>
      {merged.before !== null ? <><small>ถ้าต้องการย้อน ใช้คำสั่งนี้ จะได้ commit ใหม่ที่ยกเลิกการเปลี่ยนแปลง ประวัติเดิมไม่หาย</small>
        <div className="action-row"><CopyButton text={undoCommand}>คัดลอกคำสั่งย้อน</CopyButton></div></> : null}
    </div> : null}
    {merged && job.selfUpdate ? <SelfUpdatePanel job={job} relayRestart={relayRestart} /> : null}
    {merged && job.status === 'needs_review' ? <div className="fix-panel attention">
      <p className="fix-lead"><Wrench size={15} aria-hidden="true" /> merge แล้วแต่ยังมีปัญหาค้าง ส่งต่อให้ Claude Code แก้บน {merged.into} ได้</p>
      <div className="action-row"><CopyButton text={handoffPrompt(job)}>คัดลอก prompt ให้ Claude Code</CopyButton></div>
    </div> : null}
    {canFix ? <FixPanel job={job} updated={updated} open={fixOpen} setOpen={setFixOpen} showTrigger={!primaryFix} /> : null}
    {canMerge ? <>{mergeButton}<MergePanel job={job} mergeAction={mergeAction} mergeNeedsApproval={mergeNeedsApproval} /></> : null}
    {hasBranch ? <>
      {canCopyMergeCommand ? <p>หรือ merge เองด้วย Git ที่ branch <code>{job.branch}</code></p> : null}
      <div className="action-row">
        <CopyButton text={job.branch}>คัดลอกชื่อ branch</CopyButton>
        {canCopyMergeCommand ? <CopyButton text={mergeCommand}>คัดลอกคำสั่ง merge</CopyButton> : null}
        {job.worktree ? <Button icon={FolderOpen} disabled={working} onClick={() => run(() => api('/jobs/' + job.id + '/open', 'POST'))}>เปิดโฟลเดอร์</Button> : null}
      </div>
    </> : merged ? null : <p>{job.cleanedAt ? 'ล้าง worktree และ branch ของงานนี้แล้ว' : 'งานนี้ไม่มี branch ผลลัพธ์'}</p>}
    <div className="action-row">
      <Button icon={RotateCcw} onClick={() => retry({ ...job, plan: undefined, id: undefined, cardFrom: job.id })}>สั่งงานนี้อีกครั้ง</Button>
    </div>
    <details className="job-management">
      <summary>จัดการ worktree และงาน</summary>
      <div className="action-row">
        {job.worktree ? <Button icon={Trash} disabled={working} onClick={() => run(async () => {
          if (confirm('ลบโฟลเดอร์ worktree ของงานนี้? branch ' + job.branch + ' ยังอยู่ใน repo')) updated(await api('/jobs/' + job.id + '/cleanup', 'POST', {}));
        })}>ล้าง worktree</Button> : null}
        {hasBranch ? <Button danger icon={GitBranch} disabled={working} onClick={() => run(async () => {
          if (confirm('ลบ branch ' + job.branch + ' ด้วย? ถ้ายังไม่ได้ merge ผลงานจะหายและกู้คืนไม่ได้')) updated(await api('/jobs/' + job.id + '/cleanup', 'POST', { deleteBranch: true }));
        })}>ลบ branch</Button> : null}
        <Button danger icon={Trash} disabled={working} onClick={() => run(async () => {
          if (confirm('ลบงานนี้ออกจากประวัติ? Relay จะล้าง worktree ด้วย แต่ branch ผลลัพธ์ยังอยู่ใน repo')) { await api('/jobs/' + job.id, 'DELETE', {}); removed(job.id); }
        })}>ลบงานนี้</Button>
      </div>
    </details>
    {error ? <p role="alert" className="error">{error}</p> : null}
  </div>;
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

function JobDetail({ job, projectName, monitor, relayRestart, approvalRequested, reviewRequested, onApproval, onDestinationFocused, back, retry, updated,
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

  return <div className="job-detail">
    <button type="button" className="back" onClick={back}><ChevronLeft size={16} /> กลับไปภาพรวม</button>
    <header className="job-header card">
      <div className="job-header-main">
        <div className="job-title-row"><h1>{job.title}</h1>{(() => {
          const badge = getJobStatusBadge({ ...job, status });
          return <span className={'status ' + badge.status}>{badge.label}</span>;
        })()}
          {job.review?.partial === true ? <span className="partial-badge" title="diff ใหญ่เกินที่ส่งให้ผู้รีวิว จึงไม่ merge อัตโนมัติ"><TriangleExclamationPoint size={13} aria-hidden="true" /> รีวิวบางส่วน (diff ถูกตัด)</span> : null}</div>
        <p className="job-meta">
          <span>{projectName}</span><span>{jobTypes[job.type || 'feature']}</span><span>สร้าง {dateTime(job.createdAt)}</span>
          {!busy && job.startedAt ? <span>ใช้เวลา {jobDuration({ ...job, finishedAt: finishedJob?.finishedAt ?? job.finishedAt })}</span> : null}
          {job.card ? <span>{job.source && job.source !== 'card' ? 'Task Card · ' + (sourceNames[job.source] || job.source) : 'Task Card'}</span> : null}
          {job.resumedFrom ? <span>ทำต่อจากงานเดิม</span> : null}
        </p>
      </div>
      {canCancel || primaryMerge || primaryFix || primaryResume ? <div className="job-header-actions">
        {canCancel ? <Button danger icon={X} onClick={cancel}>หยุดงาน</Button> : null}
        {primaryMerge ? mergeButton : null}
        {primaryFix ? <Button primary icon={Wrench} aria-expanded={fixOpen} onClick={() => { setFixOpen(true); jumpTo(nextStepRef); }}>แก้ต่ออีกรอบ</Button> : null}
        {primaryResume ? <Button primary icon={RotateCcw} onClick={() => retry(job)}>ทำต่อจากจุดที่ค้าง</Button> : null}
      </div> : null}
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
          {jobDetailTabs.filter(([key]) => key !== 'routing' || job.routing?.length).map(([key, label]) =>
            <button key={key} type="button" aria-pressed={detailTab === key} onClick={() => openDetailTab(key)}>{label}</button>)}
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

function App() {
  const { data, setData, monitor, networkError, setNetworkError, relayRestart,
    onAcceptanceUpdated, onSettingsUpdated, acknowledgeJob } = useRelayConnection();
  const [page, setPage] = useState(() => {
    try { return sessionStorage.getItem('relay.chat.open') === 'true' ? 'chat' : 'queue'; } catch { return 'queue'; }
  });
  useEffect(() => {
    try {
      if (page === 'chat') sessionStorage.setItem('relay.chat.open', 'true');
      else sessionStorage.removeItem('relay.chat.open');
    } catch {}
  }, [page]);
  const [selection, setSelection] = useState(null);
  const [detailTarget, setDetailTarget] = useState(null);
  const [chatDraft, setChatDraft] = useState(null);
  const consumeChatDraft = useCallback(text => setChatDraft(current => current === text ? null : current), []);
  const [filter, setFilter] = useState('all');
  const [dialog, setDialog] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const { snapshot, connection } = monitor;
  useEffect(() => {
    if (!settingsDirty) return;
    const warn = event => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [settingsDirty]);
  useEffect(() => {
    if (page === 'projects') return;
    setSearchQuery('');
    setSelectedProjectId(null);
  }, [page]);
  useJobAlerts(data?.jobs);
  const leaveSettings = () => !settingsDirty || confirm('ออกจากหน้าตั้งค่าโดยไม่บันทึก?');
  function open(next) { if (next !== page && !leaveSettings()) return; setPage(next); setSelection(null); setDetailTarget(null); }
  function openChatDraft(text) {
    setChatDraft(text);
    open('chat');
  }
  function select(id, kind) {
    if (!leaveSettings()) return;
    setPage('queue');
    setSelection(id);
    setDetailTarget(kind ? { id, kind } : null);
  }
  const openApproval = id => select(id, 'approval');
  const openReview = id => select(id, 'review');
  function updateJob(job) {
    setData(previous => previous && ({ ...previous, jobs: [...previous.jobs.filter(item => item.id !== job.id), job].sort((a, b) => a.createdAt - b.createdAt) }));
  }
  function removeJob(id) {
    setData(previous => ({ ...previous, jobs: previous.jobs.filter(item => item.id !== id) }));
    setSelection(null);
  }
  async function refresh() {
    setRefreshing(true);
    try {
      const quotas = await api('/quota/refresh', 'POST');
      setData(previous => previous ? { ...previous, quotas } : previous);
    } catch (error) { setNetworkError(error.message); }
    finally { setRefreshing(false); }
  }
  const jobs = data?.jobs ?? [];
  const projects = data?.projects ?? [];
  const jobsById = new Map(jobs.map(item => [item.id, item]));
  const projectOf = item => projects.find(project => samePath(project.path, item.repo))?.name ||
    (item.repo ? repoName(item.repo) : item.card?.project);
  const addProject = project => setData(previous => ({ ...previous, projects: [...previous.projects.filter(item => item.id !== project.id), project] }));
  const updateProject = (saved, field) => setData(previous => ({ ...previous,
    projects: previous.projects.map(project => project.id === saved.id ? { ...project, [field]: saved[field] } : project)
  }));
  const removeProject = id => setData(previous => ({ ...previous, projects: previous.projects.filter(item => item.id !== id) }));
  const job = jobsById.get(selection);
  const projectName = job && projectOf(job);
  const query = searchQuery.trim().toLowerCase();
  const visibleProjects = page === 'projects' ? projects.filter(project =>
    project.name.toLowerCase().includes(query) || project.path.toLowerCase().includes(query)) : [];
  const selectedProject = visibleProjects.find(project => project.id === selectedProjectId) ?? visibleProjects[0];
  const contextRepo = job?.repo ?? selectedProject?.path;
  const openNewJob = useCallback(() => setDialog({ repo: contextRepo }), [contextRepo]);
  const hasData = Boolean(data);
  useEffect(() => {
    if (!hasData || dialog) return;
    const onKeyDown = event => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key?.toLowerCase() !== 'n') return;
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return;
      if (document.querySelector('dialog[open], [role="dialog"], [aria-modal="true"]')) return;
      event.preventDefault();
      openNewJob();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasData, dialog, openNewJob]);
  const currentSnapshot = connection === 'stale' ? null : snapshot;
  const liveJobs = activeMonitorJobs(currentSnapshot);
  const activeEntries = currentSnapshot?.activeJobs ?? data?.activeJobs ?? jobs.filter(isQueueActive);
  const activeById = new Map(activeEntries.map(entry => [activeJobId(entry), entry]).filter(([id]) => id));
  for (const entry of liveJobs) activeById.set(entry.id, entry);
  // Resolve status from the entry, then from /api/state; before state loads, an entry with no status and no approval counts as running.
  const entryRunning = (id, entry) => {
    if (entry?.status) return isRunningJob(entry);
    const known = jobsById.get(id);
    if (known) return isRunningJob(known);
    return !data && !entry?.approval;
  };
  const runningCount = [...activeById].filter(([id, entry]) => entryRunning(id, entry)).length;
  const waitingCount = data ? jobs.filter(item => item.status === 'waiting_approval').length :
    liveJobs.filter(item => item.approval).length;
  const queuedCount = data ? jobs.filter(isQueueWaiting).length : currentSnapshot?.queuedCount ?? 0;
  const reserve = data?.settings.reserve ?? {};
  const badges = { queue: waitingCount ? { value: waitingCount, tone: 'warn' } : runningCount ? { value: runningCount, tone: 'brand' } : null,
    projects: projects.length ? { value: projects.length, tone: '' } : null };
  const cards = detailed => <div className="providers">{Object.keys(providers).map(id => <ProviderCard id={id} key={id} info={data?.quotas[id]} detailed={detailed} reserve={reserve[id] ?? 0} />)}</div>;
  return <AppLayout page={page} job={job} badges={badges} data={data} networkError={networkError}
    runningCount={runningCount} waitingCount={waitingCount} queuedCount={queuedCount}
    refresh={refresh} refreshing={refreshing} open={open} openNewJob={openNewJob} relayRestart={relayRestart}
    jobDialog={dialog ? <NewJob previous={dialog} jobs={jobs} projects={projects} settings={data.settings} quotas={data.quotas} close={() => setDialog(null)} created={created => {
      updateJob(created); setPage('queue'); setSelection(created.id); setDialog(null);
    }} /> : null}>
    {job ? <JobDetail key={job.id} job={job} projectName={projectName} monitor={monitor} relayRestart={relayRestart}
      approvalRequested={detailTarget?.id === job.id && detailTarget.kind === 'approval'}
      reviewRequested={detailTarget?.id === job.id && detailTarget.kind === 'review'}
      onApproval={openApproval} onDestinationFocused={() => setDetailTarget(null)} back={() => open('queue')}
      retry={setDialog} updated={updateJob} removed={removeJob} onAcceptanceUpdated={onAcceptanceUpdated} roundLimit={data?.settings?.maxRounds} /> :
      page === 'settings' ? <>
        {data ? <SettingsPage initial={data.settings} quotas={data.quotas} onDirty={setSettingsDirty} changed={onSettingsUpdated} /> : null}</> :
      page === 'projects' ? (data ? <ProjectsPage projects={projects} jobs={jobs} createJob={openNewJob}
        searchQuery={searchQuery} setSearchQuery={setSearchQuery} visibleProjects={visibleProjects}
        selectedProject={selectedProject} setSelectedProjectId={setSelectedProjectId}
        added={addProject} removed={removeProject} select={select} updated={updateProject} /> : null) :
      page === 'quota' ? <>
        {(() => {
          const best = bestProvider(data?.quotas, Object.keys(providers));
          return best ? <p className="quota-tip" role="status">แนะนำ: ใช้ {providers[best.id].name} ตอนนี้ เหลือโควตามากที่สุด ({Math.round(best.remaining)}%)</p>
            : data ? <p className="quota-tip" role="status">ยังไม่มี AI ที่พร้อมใช้พร้อมข้อมูลโควตา</p> : null;
        })()}
        {cards(true)}</> :
      page === 'chat' ? <ChatPage api={api} jobs={data?.jobs} jobsError={networkError}
        initialDraft={chatDraft} onInitialDraftConsumed={consumeChatDraft}
        openJob={select} onJobCreated={updateJob} openAllJobs={() => { setFilter('all'); open('queue'); }} /> :
      page === 'stats' ? <StatsPage api={api} providers={providers} ProviderIcon={ProviderIcon} openJob={select} /> :
      <OverviewPage monitor={monitor} liveJobs={liveJobs} entryRunning={entryRunning} jobs={jobs}
        activeById={activeById} jobsById={jobsById} roundLimit={data?.settings?.maxRounds}
        quotas={data?.quotas} reserve={reserve} open={open} select={select} openApproval={openApproval}
        openReview={openReview} openChatDraft={openChatDraft} acknowledgeJob={acknowledgeJob}
        projectOf={projectOf} filter={filter} setFilter={setFilter} openNewJob={openNewJob}
        hasData={hasData} hasProjects={projects.length > 0} />}
  </AppLayout>;
}

createRoot(document.getElementById('root')).render(<App />);
