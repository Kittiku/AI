import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/noto-sans-thai';
import {
  Check, ChevronLeft, Ellipsis, FolderGit2, FolderOpen, FolderPlus, TriangleExclamationPoint, Clock,
  GitBranch, Plus, RefreshCw, RotateCcw, Search, Trash, Wrench, X
} from 'lucide-react';
import AddProjectModal from './AddProjectModal.jsx';
import AppLayout, {
  Button, CopyButton, LiveMonitor, MonitorActivityList, MonitorTimeline, ProviderCard, ProviderIcon, RouteTable, TeamTree
} from './AppLayout.jsx';
import {
  activeJobId, activeMonitorJobs, api, busyStatuses, complexityNames, dateTime, duration, formatOverviewJobTime,
  hasDuplicate, isEditableTarget, jobDuration, jobTypes, providerName, providers, queueStage, quote, readState,
  readStorage, repoName, restartUnconfirmedMessage, restartWaitingMessage, roleNames, sameApproval, samePath,
  stageName, stageNames, stageStatus, time, tokens, updateRoutes, usd, useJobAlerts, useRelayConnection,
  useSavedJobMonitor, workKeys, writeStorage
} from './appHelpers.js';
import StatsPage from './StatsPage.jsx';
import ChatPage from './ChatPage.jsx';
import { OverviewComposer, OverviewDecisions, OverviewHistory, OverviewQuotas } from './OverviewPanels.jsx';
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

const profileNames = { balanced: 'สมดุล', fast: 'เร็วที่สุด', cheap: 'ประหยัดที่สุด' };
const profileHints = {
  balanced: 'สมดุล: ให้น้ำหนักความเหมาะกับขั้น โควตา และอัตราสำเร็จเป็นหลัก',
  fast: 'เร็วที่สุด: ให้น้ำหนักความเร็วที่วัดได้จริงมากขึ้น เหมาะเมื่อมีคนรอผล',
  cheap: 'ประหยัดที่สุด: เลือก AI ที่โควตาเหลือมากและต้นทุนต่ำก่อน เก็บโควตาของตัวที่เหลือน้อยไว้'
};
const factorLabels = { fit: 'เหมาะกับขั้น', quota: 'โควตา', success: 'อัตราสำเร็จ', speed: 'ความเร็ว', cost: 'ต้นทุน' };

function ScoreBars({ row }) {
  return <span className="score-bars" title={Object.entries(row.parts).map(([key, value]) => factorLabels[key] + ' ' + value).join(' · ')}>
    {Object.entries(row.parts).map(([key, value]) => <i key={key} style={{ height: Math.max(8, value * 100) + '%' }} />)}
  </span>;
}

function adjustText(row) {
  return [row.adjust?.independence ? 'ตัดคะแนนเพราะเป็นตัวที่เขียนโค้ด' : '', row.adjust?.spread ? 'ตัดคะแนนเพราะซ้ำกับส่วนที่ทำพร้อมกัน' : ''].filter(Boolean).join(' · ');
}

// What automatic routing would choose for each role right now, from the saved settings.
function RoutingPreview({ refreshKey }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    api('/routing/preview').then(result => { if (live) { setData(result); setError(''); } }, failure => { if (live) setError(failure.message); });
    return () => { live = false; };
  }, [refreshKey]);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">กำลังโหลดตัวอย่างการเลือก…</p>;
  const enough = data.stats.filter(item => item.n >= data.minSamples).length;
  const ranks = ['อันดับ 1', 'อันดับ 2', 'อันดับ 3'];
  return <div className="routing-preview">
    <h3 id="routing-preview-title">ถ้าสั่งงานตอนนี้ Relay จะเลือก</h3>
    <div className="table-scroll"><table className="steps" role="table" aria-labelledby="routing-preview-title">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">ขั้น</th>
        {ranks.map(rank => <th key={rank} role="columnheader" scope="col">{rank}</th>)}
      </tr></thead>
      <tbody role="rowgroup">{Object.entries(roleNames).map(([role, label]) => {
        const { ranking, skipped } = data.roles[role];
        return <tr key={role} role="row">
          <th role="rowheader" scope="row">{label}</th>
          {ranks.map((rank, index) => <td key={rank} role="cell" className={index === 0 ? 'wrap' : undefined}>
            <span className="routing-rank-label" aria-hidden="true">{rank}</span>
            {ranking[index] ? <><strong>{providerName(ranking[index].provider)}</strong> {ranking[index].score} <ScoreBars row={ranking[index]} /></> : index ? '–' : 'ไม่มี AI ที่พร้อมใช้'}
            {index === 0 && ranking[0]?.reason ? <small>{ranking[0].reason}</small> : null}
            {index === 0 && skipped.length ? <small>ข้าม: {skipped.map(item => providerName(item.provider) + ' (' + item.reason + ')').join(', ')}</small> : null}</td>)}
        </tr>;
      })}</tbody>
    </table></div>
    <p className="muted">แท่งสีเล็กๆ คือคะแนนย่อย (เหมาะกับขั้น · โควตา · อัตราสำเร็จ · ความเร็ว · ต้นทุน) เอาเมาส์ชี้เพื่อดูตัวเลข ข้อมูลที่ใช้: {data.stats.length} คู่ AI/ขั้นที่เคยทำ มี {enough} คู่ที่ข้อมูลพอให้ใช้สถิติจริง ที่เหลือใช้ค่าตั้งต้น คำนวณจากค่าที่บันทึกแล้ว</p>
  </div>;
}

const modelRoles = [
  ['default', 'ค่าเริ่มต้นของ AI'],
  ['plan', roleNames.plan],
  ['implement', 'ลงมือทำ'],
  ['review', roleNames.review],
  ['check', 'ตรวจงานย่อย']
];
const modelProviderIds = ['claudecode', 'codex', 'gemini'];
const modelIdLimit = 120;

function ModelSettings({ models, onChange, saving }) {
  const [suggestions, setSuggestions] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api('/models', 'GET', undefined, { signal, cache: 'no-store' }).then(
      result => { if (!signal.aborted) setSuggestions(result ?? {}); },
      () => { if (!signal.aborted) setSuggestions({}); }
    );
    return () => controller.abort();
  }, []);

  const suggestionsByProvider = Object.fromEntries(modelProviderIds.map(id => {
    const list = Array.isArray(suggestions?.[id]) ? suggestions[id] : [];
    const validIds = list.filter(model => typeof model === 'string' && model.length > 0 && model.length <= modelIdLimit);
    return [id, [...new Set(validIds)]];
  }));
  return <section className="model-settings" aria-labelledby="model-settings-title">
    <h2 id="model-settings-title">โมเดล</h2>
    <p className="muted" id="model-settings-help">เลือกจากรายการแนะนำหรือพิมพ์ชื่อโมเดลเอง ล้างช่องเพื่อกลับเป็นอัตโนมัติ
      บทบาทที่ตั้งเป็นอัตโนมัติจะใช้ค่าเริ่มต้นของ AI ถ้าตั้งไว้</p>
    <div className="model-list-status muted" role="status">
      {suggestions === null ? 'กำลังโหลดรายชื่อโมเดลแนะนำ…' :
        Object.values(suggestionsByProvider).every(list => list.length === 0) ? 'ยังไม่มีรายการแนะนำ พิมพ์ชื่อโมเดลเองได้' : null}
    </div>
    <table className="model-table" role="table" aria-labelledby="model-settings-title" aria-describedby="model-settings-help">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">AI</th>
        {modelRoles.map(([role, label]) => <th key={role} role="columnheader" scope="col">{label}</th>)}
      </tr></thead>
      <tbody role="rowgroup">{modelProviderIds.map(id => {
        const name = providerName(id);
        const list = suggestionsByProvider[id];
        const listId = 'model-list-' + id;
        return <tr role="row" key={id}>
          <th role="rowheader" scope="row"><span className="model-provider"><ProviderIcon id={id} size={15} />{name}</span></th>
          {modelRoles.map(([role, label]) => <td key={role} role="cell">
            <span className="model-role-label" aria-hidden="true">{label}</span>
            <input type="text" aria-label={name + ' · ' + label} placeholder="อัตโนมัติ"
              list={list.length ? listId : undefined} value={models?.[id]?.[role] ?? ''}
              maxLength={modelIdLimit} autoComplete="off" autoCapitalize="none" spellCheck={false}
              readOnly={saving} onChange={event => onChange(id, role, event.target.value)} />
          </td>)}
        </tr>;
      })}</tbody>
    </table>
    {modelProviderIds.map(id => <datalist key={id} id={'model-list-' + id}>
      {suggestionsByProvider[id].map(model => <option key={model} value={model} />)}
    </datalist>)}
  </section>;
}

function ConcurrencySettings({ concurrency, setConcurrency, setProviderLimit, saving }) {
  return <section className="concurrency-settings" aria-labelledby="concurrency-title">
    <h2 id="concurrency-title">การทำงานพร้อมกัน</h2>
    <label className="settings-field concurrency-max">จำนวนงานสูงสุดที่ทำพร้อมกัน
      <select value={concurrency.maxJobs} disabled={saving}
        onChange={event => setConcurrency('maxJobs', Number(event.target.value))}>
        <option value={1}>1 งาน (ทำทีละงาน)</option>
        {[2, 3, 4].map(count => <option key={count} value={count}>{count} งาน</option>)}
      </select>
    </label>
    <label className="checkbox concurrency-plan">
      <input type="checkbox" role="switch" className="settings-switch" checked={concurrency.planAhead} disabled={saving}
        aria-describedby="plan-ahead-help" onChange={event => setConcurrency('planAhead', event.target.checked)} />
      วางแผนงานถัดไปล่วงหน้า
    </label>
    <p id="plan-ahead-help" className="muted">ให้ Relay เริ่มวางแผนงานถัดไประหว่างที่งานก่อนหน้ากำลังทดสอบหรือรีวิว</p>
    <fieldset className="provider-limits">
      <legend>เพดานการเรียกพร้อมกันต่อ AI</legend>
      <p id="provider-limit-help" className="muted">เว้นว่างหากไม่ต้องการตั้งเพดานให้ AI ตัวนั้น</p>
      <div className="settings-grid">
        {Object.entries(providers).map(([id, provider]) => <label key={id}>{provider.name}
          <input type="number" min={1} step={1} value={concurrency.perProvider[id] ?? ''} disabled={saving}
            aria-describedby="provider-limit-help" placeholder="ไม่ระบุ"
            onChange={event => setProviderLimit(id, event.target.value)} />
        </label>)}
      </div>
    </fieldset>
  </section>;
}

function withSettingsDefaults(settings) {
  const team = settings.team;
  return {
    ...settings,
    models: settings.models ?? {},
    concurrency: {
      maxJobs: settings.concurrency?.maxJobs ?? 1,
      planAhead: settings.concurrency?.planAhead ?? true,
      perProvider: settings.concurrency?.perProvider ?? {}
    },
    selfUpdate: {
      ...settings.selfUpdate,
      autoRestart: settings.selfUpdate?.autoRestart === true
    },
    team: {
      ...team,
      mode: team?.mode ?? 'auto',
      maxSubtasks: team?.maxSubtasks ?? 4,
      parallel: team?.parallel ?? 2,
      check: team?.check ?? 'always'
    }
  };
}

function SettingsForm({ initial: storedSettings, changed, quotas, onDirty }) {
  const initial = withSettingsDefaults(storedSettings);
  const [draft, setDraft] = useState(initial);
  const [notice, setNotice] = useState(null);
  const [saving, setSaving] = useState(false);
  const [section, setSection] = useState('routing');
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const duplicate = hasDuplicate(draft.routes);
  const setAuto = (key, value) => setDraft(current => ({ ...current, auto: { ...current.auto, [key]: value } }));
  const setBudget = (key, value) => setDraft(current => ({ ...current, budget: { ...current.budget, [key]: value } }));
  function setModel(provider, role, value) {
    setNotice(null);
    setDraft(current => {
      const models = { ...current.models };
      const roles = { ...models[provider] };
      if (value === '') delete roles[role];
      else roles[role] = value;
      if (Object.keys(roles).length) models[provider] = roles;
      else delete models[provider];
      return { ...current, models };
    });
  }
  const { team, concurrency } = draft;
  function setConcurrency(key, value) {
    setNotice(null);
    setDraft(current => ({ ...current, concurrency: { ...current.concurrency, [key]: value } }));
  }
  function setProviderLimit(id, value) {
    setNotice(null);
    setDraft(current => {
      const perProvider = { ...current.concurrency.perProvider };
      if (value === '') delete perProvider[id];
      else perProvider[id] = Number(value);
      return { ...current, concurrency: { ...current.concurrency, perProvider } };
    });
  }
  const setTeam = (key, value) => setDraft(current => ({ ...current, team: { ...current.team, [key]: value } }));
  useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);
  async function submit(event) {
    event.preventDefault();
    if (saving || !dirty || duplicate) return;
    if (Object.values(concurrency.perProvider).some(value => !Number.isSafeInteger(value) || value < 1)) {
      setSection('concurrency');
      setNotice({ text: 'เพดานต่อ AI ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป หรือเว้นว่าง', error: true });
      return;
    }
    setNotice(null); setSaving(true);
    try {
      const saved = await api('/settings', 'PUT', draft);
      changed(saved);
      const next = withSettingsDefaults(saved);
      if (!saved.concurrency && JSON.stringify(concurrency) !== JSON.stringify(initial.concurrency)) {
        setDraft({ ...next, concurrency });
        setNotice({ text: 'เซิร์ฟเวอร์ยังไม่ยืนยันการบันทึกค่าการทำงานพร้อมกัน', error: true });
        return;
      }
      setDraft(next);
      setNotice({ text: 'บันทึกการตั้งค่าแล้ว' });
    } catch (error) { setNotice({ text: error.message, error: true }); }
    finally { setSaving(false); }
  }
  const routing = draft.routing || { mode: 'auto', profile: 'balanced', minSamples: 5 };
  const setRouting = (key, value) => setDraft(current => ({ ...current, routing: { ...routing, [key]: value } }));
  const table = <RouteTable routes={draft.routes} quotas={quotas} label="การมอบหมายงาน" onChange={(role, index, value) => setDraft(current => ({ ...current, routes: updateRoutes(current.routes, role, index, value) }))} />;
  const sections = [['routing', 'การจ่ายงาน', 'Relay เลือก AI ให้แต่ละขั้นอย่างไร'], ['models', 'โมเดล', 'เลือกโมเดลแยกตาม AI และบทบาท'],
    ['concurrency', 'การทำงานพร้อมกัน', 'จำนวนงาน วางแผนล่วงหน้า และเพดานต่อ AI'],
    ['quota', 'โควตาและรอบแก้', 'กันโควตาไว้ใช้รีวิว และจำนวนรอบแก้'],
    ['edit', 'การแก้โค้ดและอนุมัติ', 'ให้ AI แก้ไฟล์เอง และจุดหยุดรออนุมัติ'], ['budget', 'งบ', 'หยุดรออนุมัติเมื่อถึงงบ'],
    ['auto', 'ทำงานต่อเนื่อง', 'ลองซ้ำ รอโควตา และเวลาสูงสุด'], ['self-update', 'อัปเดต Relay', 'ตั้งค่าการรีสตาร์ทหลัง merge']];
  const show = key => section === key;
  return <form className={'settings-layout' + (show('models') ? ' show-models' : '')} onSubmit={submit}>
    <nav className="card settings-nav" aria-label="หมวดการตั้งค่า">{sections.map(([key, label, hint]) =>
      <button key={key} type="button" aria-current={section === key ? 'page' : undefined} onClick={() => setSection(key)}><strong>{label}</strong><small>{hint}</small></button>)}</nav>
    <label className="settings-section-select">หมวดการตั้งค่า
      <select value={section} onChange={event => setSection(event.target.value)}>
        {sections.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </label>
    <div className="card settings">
    {show('routing') ? <>
    <h2>การจ่ายงาน</h2>
    <div className="filters" aria-label="โหมดการจ่ายงาน">
      <button type="button" aria-pressed={routing.mode === 'auto'} onClick={() => setRouting('mode', 'auto')}>อัตโนมัติ (Relay เลือกให้)</button>
      <button type="button" aria-pressed={routing.mode === 'fixed'} onClick={() => setRouting('mode', 'fixed')}>กำหนดเอง</button>
    </div>
    {routing.mode === 'auto' ? <>
      <p className="muted">Relay ให้คะแนน AI ทุกตัวที่พร้อมใช้ในแต่ละขั้น แล้วเลือกตัวที่คะแนนสูงสุด ไม่ต้องเรียก AI ช่วยเลือก จึงไม่เสียโควตา ตัวที่เหลือเรียงเป็นตัวสำรองตามลำดับคะแนน คะแนนมาจากความเหมาะกับขั้นนั้น โควตาที่เหลือ อัตราสำเร็จและความเร็วจริง ต้นทุน และขั้นรีวิวจะเลี่ยง AI ที่เขียนโค้ดงานนั้น</p>
      <div className="settings-grid">
        <label>โปรไฟล์<select value={routing.profile} onChange={event => setRouting('profile', event.target.value)}>
          {Object.entries(profileNames).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>ใช้สถิติจริงเมื่อมีข้อมูลอย่างน้อย (ครั้งต่อ AI ต่อขั้น)<input type="number" required min="1" max="50" value={routing.minSamples} onChange={event => setRouting('minSamples', Number(event.target.value))} /></label>
      </div>
      <p className="muted">{profileHints[routing.profile]}</p>
      <RoutingPreview refreshKey={JSON.stringify(initial.routing) + JSON.stringify(initial.reserve)} />
      <details className="advanced"><summary>ตารางกำหนดเอง (ใช้เมื่อเลือกโหมดกำหนดเอง)</summary>{table}</details>
    </> : <>
      <p className="muted">Relay ใช้ตัวหลักก่อน ถ้าตัวหลักยังไม่เชื่อมต่อ โควตาต่ำกว่าที่กันไว้ หรือเรียกไม่สำเร็จ จะเปลี่ยนไปใช้ตัวสำรอง</p>
      {table}
    </>}
    </> : null}
    {show('models') ? <ModelSettings models={draft.models} onChange={setModel} saving={saving} /> : null}
    {show('concurrency') ? <ConcurrencySettings concurrency={concurrency} setConcurrency={setConcurrency}
      setProviderLimit={setProviderLimit} saving={saving} /> : null}
    {show('quota') ? <>
    <h2>โควตาและรอบแก้</h2>
    <p className="muted">ในขั้นวางแผน Backend และ Frontend Relay จะข้าม AI ที่โควตาคงเหลือต่ำกว่าค่านี้ เพื่อเก็บโควตาไว้ใช้ในขั้นรีวิว หลอดโควตาจะมีเส้นบอกระดับนี้</p>
    <div className="settings-grid">
      {Object.entries(providers).map(([id, model]) => <label key={id}>กันโควตา {model.name} (%)<input type="number" required min="0" max="99" value={draft.reserve[id]} onChange={event => setDraft({ ...draft, reserve: { ...draft.reserve, [id]: Number(event.target.value) } })} /></label>)}
      <label>เพดาน Gemini ต่อวัน (0 = ยังไม่ระบุ)<input type="number" required min="0" max="1000000" value={draft.geminiDailyLimit} onChange={event => setDraft({ ...draft, geminiDailyLimit: Number(event.target.value) })} /></label>
      <label>จำนวนรอบแก้สูงสุด<input type="number" required min="0" max="6" value={draft.maxRounds} onChange={event => setDraft({ ...draft, maxRounds: Number(event.target.value) })} /></label>
    </div>
    </> : null}
    {show('edit') ? <>
    <h2>การแก้โค้ดและการอนุมัติ</h2>
    <label className="checkbox"><input type="checkbox" checked={draft.agentEdits !== false} onChange={event => setDraft({ ...draft, agentEdits: event.target.checked })} />ให้ Claude Code และ Codex แก้ไฟล์เองใน worktree ของงาน (เห็นทั้ง repo แก้ไฟล์ใหญ่ได้ตรงจุด) Gemini ยังส่งผลเป็น JSON</label>
    <label className="checkbox"><input type="checkbox" checked={draft.approvals?.afterPlan} onChange={event => setDraft({ ...draft, approvals: { ...draft.approvals, afterPlan: event.target.checked } })} />ทุกงาน: หยุดให้ฉันอนุมัติแผนก่อนลงมือแก้โค้ด</label>
    <h2 className="section-gap">ทำงานเป็นทีม</h2>
    <p className="muted">ผู้วางแผนประเมินความยากของงาน งานง่ายทำรวดเดียว งานระดับกลางและงานยากจะแบ่งเป็นงานย่อยของแต่ละฝั่ง งานย่อยที่ไม่ต้องรอกันทำพร้อมกันได้</p>
    <div className="settings-grid">
      <label>แบ่งงานย่อย
        <select value={team.mode} onChange={event => setTeam('mode', event.target.value)}>
          <option value="auto">อัตโนมัติตามความยาก</option>
          <option value="off">ปิด ทำทั้งฝั่งรวดเดียว</option>
        </select>
      </label>
      <label>งานย่อยสูงสุดต่อฝั่ง<input type="number" required min="2" max="6" disabled={team.mode === 'off'} value={team.maxSubtasks}
        onChange={event => setTeam('maxSubtasks', Number(event.target.value))} /></label>
      <div className="settings-field">
        <label htmlFor="team-parallel">งานย่อยที่ทำพร้อมกันต่อฝั่ง</label>
        <select id="team-parallel" aria-describedby="team-parallel-help" value={team.parallel}
          onChange={event => setTeam('parallel', Number(event.target.value))}>
          <option value={1}>1</option>
          <option value={2}>2 (ค่าเริ่มต้น)</option>
          <option value={3}>3</option>
        </select>
        <small id="team-parallel-help">เลือก 1 เพื่อทำงานทีละชิ้นตามลำดับเหมือนเดิม</small>
      </div>
      <div className="settings-field">
        <label htmlFor="team-check">ให้หัวหน้าตรวจงานย่อยเมื่อไร</label>
        <select id="team-check" aria-describedby="team-check-help" value={team.check}
          onChange={event => setTeam('check', event.target.value)}>
          <option value="always">ตรวจทุกงานย่อย (ค่าเริ่มต้น)</option>
          <option value="hard">ตรวจเฉพาะงานที่ประเมินว่ายาก</option>
          <option value="off">ข้ามการตรวจงานย่อย</option>
        </select>
        <small id="team-check-help">เมื่อข้ามการตรวจงานย่อย ให้รีวิวรวมตอนท้ายตัดสิน</small>
      </div>
    </div>
    </> : null}
    {show('budget') ? <>
    <h2>งบ</h2>
    <p className="muted">เมื่อถึงงบ Relay จะหยุดงานและรอคุณอนุมัติก่อนเรียก AI ต่อ ใส่ 0 ถ้าไม่จำกัด Task Card ตั้งงบเฉพาะงานได้ด้วย routing.budget_usd</p>
    <div className="settings-grid">
      <label>งบต่องาน (USD)<input type="number" required min="0" max="10000" step="0.01" value={draft.budget?.perJobUsd ?? 0} onChange={event => setBudget('perJobUsd', Number(event.target.value))} /></label>
      <label>งบต่อวัน (USD)<input type="number" required min="0" max="10000" step="0.01" value={draft.budget?.dailyUsd ?? 0} onChange={event => setBudget('dailyUsd', Number(event.target.value))} /></label>
    </div>
    <label className="checkbox"><input type="checkbox" checked={draft.budget?.countSubscription !== false} onChange={event => setBudget('countSubscription', event.target.checked)} />นับมูลค่าเทียบ API ของงานที่ใช้ subscription ด้วย (ถ้าไม่ติ๊ก นับเฉพาะเงินที่จ่ายจริงผ่าน API)</label>
    </> : null}
    {show('auto') ? <>
    <h2>ทำงานต่อเนื่อง (โหมดอัตโนมัติ)</h2>
    <p className="muted">สั่งครั้งเดียวแล้วให้ Relay จัดการจนจบ: ลอง AI ตัวอื่นเมื่อทำไม่ได้ รอโควตาแทนการหยุด ลองขั้นที่ล้มใหม่ และส่ง error จากการทดสอบให้ AI แก้จนผ่านหรือครบจำนวนรอบ ผลงานยังอยู่บน branch ให้คุณตรวจก่อน merge เสมอ</p>
    <label className="checkbox"><input type="checkbox" checked={draft.auto.allProviders} onChange={event => setAuto('allProviders', event.target.checked)} />ถ้าตัวหลักและตัวสำรองทำไม่ได้ ให้ลอง AI ตัวอื่นที่เชื่อมต่ออยู่</label>
    <div className="settings-grid">
      <label>รอโควตากลับมาได้นานสุด (นาที, 0 = ไม่รอ)<input type="number" required min="0" max="600" value={draft.auto.waitMinutes} onChange={event => setAuto('waitMinutes', Number(event.target.value))} /></label>
      <label>ลองขั้นที่ล้มใหม่ (ครั้ง)<input type="number" required min="0" max="5" value={draft.auto.retries} onChange={event => setAuto('retries', Number(event.target.value))} /></label>
      <label>เวลาสูงสุดต่องาน (นาที)<input type="number" required min="10" max="1440" value={draft.auto.maxJobMinutes} onChange={event => setAuto('maxJobMinutes', Number(event.target.value))} /></label>
    </div>
    </> : null}
    {show('self-update') ? <>
    <h2>อัปเดต Relay</h2>
    <label className="checkbox">
      <input type="checkbox" role="switch" className="settings-switch" checked={draft.selfUpdate.autoRestart}
        aria-describedby="auto-restart-help" onChange={event => {
          const autoRestart = event.target.checked;
          setDraft(current => ({ ...current, selfUpdate: { ...current.selfUpdate, autoRestart } }));
        }} />
      รีสตาร์ท Relay อัตโนมัติหลัง merge งานที่แก้ server
    </label>
    <p id="auto-restart-help" className="muted">การตั้งค่านี้มีผลกับงานที่แก้ server หรือ MCP และ Relay จะรอให้งานค้างเสร็จทั้งหมดก่อนรีสตาร์ทเสมอ</p>
    </> : null}
    <div className={'form-actions save-bar' + (dirty ? ' dirty' : '')}>
      {notice ? <span role="status" className={notice.error ? 'error' : 'success'}>{notice.text}</span> :
        dirty ? <span role="status" className="warn-text">มีการแก้ที่ยังไม่บันทึก</span> : <span className="muted">บันทึกแล้ว</span>}
      <span className="spacer" />
      {dirty ? <Button disabled={saving} onClick={() => { setDraft(initial); setNotice(null); }}>ยกเลิกการแก้</Button> : null}
      <button className="button primary" type="submit" disabled={saving || !dirty || duplicate}>บันทึกการตั้งค่า</button></div>
    </div>
  </form>;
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

// Notes the AIs read on every job in this project: how to run it, conventions, things to avoid.
function NotesEditor({ project, updated }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  async function save() {
    setError('');
    try { updated(await api('/projects/' + project.id, 'PUT', { notes: text })); setEditing(false); }
    catch (error) { setError(error.message); }
  }
  if (!editing) return <div className="checks-list">
    <strong>บันทึกของโปรเจกต์</strong>{project.notes ? <p className="preline notes-text">{project.notes}</p> : <span> · ยังไม่มี</span>}
    <div><button type="button" className="link" onClick={() => { setText(project.notes || ''); setEditing(true); }}>{project.notes ? 'แก้บันทึก' : 'เขียนบันทึกให้ AI'}</button></div>
  </div>;
  return <div className="checks-editor">
    <label>บันทึกที่ AI อ่านทุกงานในโปรเจกต์นี้ เช่น วิธีรัน ข้อตกลงในโค้ด สิ่งที่ห้ามทำ
      <textarea rows={5} maxLength={4000} value={text} placeholder={'แอป Flask รันด้วย run_web_app.bat พอร์ต 6001\nข้อมูลรูปอยู่ใน Report Images (ห้ามแก้)\nใช้ธีมพาสเทล รองรับธีมมืด'} onChange={event => setText(event.target.value)} /></label>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row"><Button primary onClick={save}>บันทึก</Button><Button onClick={() => setEditing(false)}>ยกเลิก</Button></div>
  </div>;
}

function ChecksEditor({ project, updated }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const checks = project.checks || [];
  async function save() {
    setError('');
    try { updated(await api('/projects/' + project.id, 'PUT', { checks: text.split('\n') })); setEditing(false); }
    catch (error) { setError(error.message); }
  }
  if (!editing) return <div className="checks-list">
    <strong>คำสั่งทดสอบ</strong>{checks.length ? checks.map(command => <code key={command}>{command}</code>) :
      <span> · ยังไม่ได้ตั้ง (ใช้ npm test / build ถ้ามี)</span>}
    <div><button type="button" className="link" onClick={() => { setText(checks.join('\n')); setEditing(true); }}>{checks.length ? 'แก้คำสั่ง' : 'ตั้งคำสั่งทดสอบ'}</button></div>
  </div>;
  return <div className="checks-editor">
    <label>คำสั่งทดสอบ บรรทัดละ 1 คำสั่ง (รันในโฟลเดอร์งาน ถ้า exit code ไม่ใช่ 0 ถือว่าไม่ผ่าน)
      <textarea rows={3} value={text} placeholder={'python -m py_compile webapp/app.py\npython -m pytest -q'} onChange={event => setText(event.target.value)} /></label>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <div className="action-row"><Button primary onClick={save}>บันทึก</Button><Button onClick={() => setEditing(false)}>ยกเลิก</Button></div>
  </div>;
}

function ProjectDetail({ project, info, projectJobs, createJob, removed, select, updated }) {
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState(false);
  const detailRef = useRef(null);
  const latest = projectJobs.at(-1);
  const running = projectJobs.some(job => busyStatuses.has(job.status));

  async function open() {
    setError('');
    try { await api('/projects/' + project.id + '/open', 'POST'); }
    catch (error) { setError(error.message); }
  }

  async function remove() {
    if (running || removing) return;
    if (!confirm('เอา "' + project.name + '" ออกจากรายการ? ไฟล์และ Git repo ในโฟลเดอร์จะไม่ถูกลบ')) return;
    setError('');
    setRemoving(true);
    try {
      await api('/projects/' + project.id, 'DELETE', {});
      removed(project.id, detailRef.current?.contains(document.activeElement));
    } catch (error) {
      setError(error.message);
    } finally {
      setRemoving(false);
    }
  }

  return <article ref={detailRef} className="card projects-detail-pane" aria-labelledby="project-detail-title">
    <header className="project-detail-header">
      <div className="project-head">
        <span className="provider-icon project-icon"><FolderGit2 size={24} aria-hidden="true" /></span>
        <div>
          <h2 id="project-detail-title">{project.name}</h2>
          <p className="project-detail-path">{project.path}</p>
        </div>
      </div>
      <div className="action-row project-detail-actions">
        <Button primary icon={Plus} onClick={createJob} disabled={removing || Boolean(info && !info.ok)}>สร้างงาน</Button>
        <Button icon={FolderOpen} onClick={open}>เปิดโฟลเดอร์</Button>
        <details className="project-actions-menu" onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.key !== 'Escape' || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          event.currentTarget.querySelector('summary')?.focus();
        }}>
          <summary className="button"><Ellipsis size={18} aria-hidden="true" />จัดการ</summary>
          <div className="project-actions-menu-content">
            <Button danger icon={Trash} onClick={remove} disabled={running}
              aria-disabled={removing || undefined} title={running ? 'มีงานที่กำลังทำอยู่' : undefined}>
              {removing ? 'กำลังเอาออก…' : 'เอาออก'}
            </Button>
            {running ? <p className="muted">มีงานที่กำลังทำอยู่</p> : null}
          </div>
        </details>
      </div>
    </header>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <section className="project-detail-section project-git">
      <h3>สถานะ Git ในเครื่อง</h3>
      {info?.ok ? <>
        <p className="repo-info project-git-status"><GitBranch size={15} aria-hidden="true" /> <code>{info.branch}</code>
          {info.uncommitted === 0 ? <span>ไม่มีไฟล์ที่ยังไม่ commit</span> : null}</p>
        <p className="project-commit"><span>Commit ล่าสุด</span> <code>{info.base}</code> {info.subject}</p>
        {info.uncommitted > 0 ? <p className="project-dirty-warning warn-text">
          <TriangleExclamationPoint size={16} aria-hidden="true" /> ยังไม่ commit {info.uncommitted} ไฟล์
        </p> : null}
      </> : info ? <p className="repo-info bad">{info.error}</p> : <p className="muted" role="status">กำลังตรวจ repo…</p>}
    </section>
    <section className="project-detail-section">
      <h3>งานล่าสุด</h3>
      <p className="project-jobs">{latest ? <>
        <button type="button" className="link" onClick={() => select(latest.id)}>{latest.title}</button>
        <span className={'status ' + getJobStatusBadge(latest).status}>{getJobStatusBadge(latest).label}</span>
        <span>งานทั้งหมด {projectJobs.length} งาน</span>
      </> : 'ยังไม่มีงานในโปรเจกต์นี้'}</p>
    </section>
    <ChecksEditor project={project} updated={saved => updated(saved, 'checks')} />
    <NotesEditor project={project} updated={saved => updated(saved, 'notes')} />
    <details className="memory project-collapsible">
      <summary>งานล่าสุดที่ AI จำได้ ({project.memory?.length ?? 0})</summary>
      {project.memory?.length ? <ul>
        {project.memory.slice(0, 5).map(item => <li key={item.jobId}><strong>{item.title}</strong> · {statusLabels[item.status]} · {dateTime(item.at)}
          {item.summary ? <small>{item.summary}</small> : null}</li>)}
      </ul> : <p className="muted">ยังไม่มีงานที่ AI จำไว้</p>}
    </details>
  </article>;
}

function ProjectsPage({ projects, jobs, createJob, added, removed, select, updated,
  searchQuery, setSearchQuery, visibleProjects, selectedProject, setSelectedProjectId }) {
  const [addOpen, setAddOpen] = useState(false);
  const addProjectButtonRef = useRef(null);
  const projectListRef = useRef(null);
  const [folder, setFolder] = useState('');
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [needsInit, setNeedsInit] = useState(null);
  const [statusRefresh, setStatusRefresh] = useState(0);
  const [statusResult, setStatusResult] = useState(null);
  const repoTargets = JSON.stringify(projects.map(project => [project.id, project.path]).sort());
  const statuses = statusResult?.targets === repoTargets ? statusResult.entries : {};
  const refreshing = projects.length > 0 && (statusResult?.targets !== repoTargets || statusResult.refresh !== statusRefresh);
  const jobsByProject = useMemo(() => new Map(projects.map(project => [
    project.id, jobs.filter(job => samePath(job.repo, project.path))
  ])), [projects, jobs]);

  useEffect(() => {
    const targets = JSON.parse(repoTargets);
    if (!targets.length) return;
    let current = true;
    async function loadStatuses() {
      const entries = await Promise.all(targets.map(async ([id, repo]) => {
        try { return [id, { ok: true, ...(await api('/repo/check', 'POST', { repo })) }]; }
        catch (error) { return [id, { ok: false, error: error.message }]; }
      }));
      if (current) setStatusResult({ targets: repoTargets, refresh: statusRefresh, entries: Object.fromEntries(entries) });
    }
    void loadStatuses();
    return () => { current = false; };
  }, [repoTargets, statusRefresh]);

  function projectAdded(project) {
    added(project);
    setSelectedProjectId(project.id);
    setSearchQuery('');
  }

  function projectRemoved(id, restoreFocus) {
    if (restoreFocus) {
      const next = projectListRef.current?.querySelector('button[aria-pressed="false"]');
      (next ?? addProjectButtonRef.current)?.focus();
    }
    setSelectedProjectId(current => current === id ? null : current);
    removed(id);
  }

  async function pick() {
    setPicking(true); setError('');
    try { const { path } = await api('/projects/pick', 'POST'); if (path) { setFolder(path); setNeedsInit(null); } }
    catch (error) { setError(error.message); }
    finally { setPicking(false); }
  }
  async function add(event) {
    event.preventDefault();
    if (pending || picking || !folder.trim()) return;
    setPending(true); setError(''); setNotice(''); setNeedsInit(null);
    try {
      const project = await api('/projects', 'POST', { path: folder, name });
      projectAdded(project);
      setNotice('เพิ่ม "' + project.name + '" แล้ว' + (samePath(project.path, folder) ? '' : ' (ใช้ root ของ repo: ' + project.path + ')'));
      setFolder(''); setName('');
    } catch (error) {
      if (error.data?.needsInit) setNeedsInit(error.data); else setError(error.message);
    } finally { setPending(false); }
  }
  async function useParent() {
    setPending(true); setError('');
    try {
      const project = await api('/projects', 'POST', { path: needsInit.folder, name, useParent: true });
      projectAdded(project);
      setNotice('เพิ่ม "' + project.name + '" แล้ว (ใช้ repo ที่ ' + project.path + ')');
      setNeedsInit(null); setFolder(''); setName('');
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  async function init() {
    setPending(true); setError('');
    try {
      const project = await api('/projects/init', 'POST', { path: needsInit.folder, name });
      projectAdded(project);
      setNotice('สร้าง Git repo และ commit แรก ' + project.committed + ' ไฟล์แล้ว' + (project.createdIgnore ? ' พร้อมไฟล์ .gitignore' : '') + ' · เพิ่ม "' + project.name + '" แล้ว');
      setNeedsInit(null); setFolder(''); setName('');
    } catch (error) { setError(error.message); }
    finally { setPending(false); }
  }
  return <>
    <div className="projects-page" inert={addOpen}>
      <header className="projects-toolbar">
        <h2 id="projects-list-title">โปรเจกต์ของคุณ ({projects.length})</h2>
        <div className="projects-toolbar-actions">
          <div className="projects-search">
            <Search size={17} aria-hidden="true" />
            <input type="search" aria-label="ค้นหาโปรเจกต์จากชื่อหรือพาธ" placeholder="ค้นหาชื่อหรือพาธ"
              value={searchQuery} onChange={event => setSearchQuery(event.target.value)} />
          </div>
          <Button ref={addProjectButtonRef} primary icon={FolderPlus} aria-haspopup="dialog"
            onClick={() => { setNotice(''); setAddOpen(true); }}>เพิ่มโปรเจกต์</Button>
          <Button icon={RefreshCw} onClick={() => setStatusRefresh(count => count + 1)}
            disabled={!projects.length || refreshing} aria-busy={refreshing || undefined}>
            {refreshing ? 'กำลังตรวจสถานะ…' : 'ตรวจสถานะใหม่'}
          </Button>
        </div>
      </header>
      {visibleProjects.length ? <div className="projects-split">
        <section className="card projects-list-pane" aria-labelledby="projects-list-title">
          <ul ref={projectListRef} className="projects-list">
            {visibleProjects.map(project => {
              const latest = jobsByProject.get(project.id).at(-1);
              const pathLabel = project.path.length > 48 ? project.path.slice(0, 16) + '…' + project.path.slice(-28) : project.path;
              return <li key={project.id}>
                <button type="button" className="project-row" aria-pressed={project.id === selectedProject.id}
                  onClick={() => setSelectedProjectId(project.id)}>
                  <span className="provider-icon project-icon"><FolderGit2 size={19} aria-hidden="true" /></span>
                  <span className="project-row-main">
                    <strong>{project.name}</strong>
                    <span className="project-row-path" title={project.path}>{pathLabel}</span>
                  </span>
                  {latest ? <span className={'status ' + getJobStatusBadge(latest).status}>{getJobStatusBadge(latest).label}</span> : null}
                </button>
              </li>;
            })}
          </ul>
        </section>
        <ProjectDetail key={selectedProject.id} project={selectedProject} info={statuses[selectedProject.id]}
          projectJobs={jobsByProject.get(selectedProject.id)} createJob={createJob} removed={projectRemoved}
          select={select} updated={updated} />
      </div> : <section className="card empty project-empty-state" role="status">
        <span className="terminal">
          {projects.length ? <Search aria-hidden="true" /> : <FolderGit2 aria-hidden="true" />}
        </span>
        {projects.length ? <>
          <h3>ไม่พบโปรเจกต์</h3>
          <p>ลองค้นหาด้วยชื่อหรือพาธอื่น</p>
        </> : <>
          <h3>ยังไม่มีโปรเจกต์</h3>
          <p>เพิ่มโฟลเดอร์งานที่มีอยู่แล้ว เพื่อให้ AI เข้าไปทำงานต่อได้</p>
        </>}
      </section>}
    </div>
    <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)} returnFocusRef={addProjectButtonRef}
      folder={folder} name={name} onFolderChange={value => { setFolder(value); setNeedsInit(null); }} onNameChange={setName}
      onPick={pick} picking={picking} pending={pending} needsInit={needsInit} onInit={init} onUseParent={useParent}
      onCancelInit={() => setNeedsInit(null)} error={error} notice={notice} onSubmit={add} />
  </>;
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
  const liveOverviewJob = liveJobs.find(entry => entryRunning(entry.id, entry));
  const monitorFallback = liveOverviewJob ? null : jobs.find(item => isRunningJob(item) && activeById.has(item.id));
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
        {data ? <SettingsForm initial={data.settings} quotas={data.quotas} onDirty={setSettingsDirty} changed={onSettingsUpdated} /> : null}</> :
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
      <div className="overview">
        {liveOverviewJob || monitorFallback ?
          <LiveMonitor monitor={monitor} job={liveOverviewJob} fallbackJob={monitorFallback}
            onDetails={select} onApproval={openApproval} onReview={openReview} showTeam pipelineOnly={!liveOverviewJob}
            stateJob={jobsById.get((liveOverviewJob ?? monitorFallback).id)} roundLimit={data?.settings?.maxRounds} /> :
          <OverviewComposer jobs={jobs} onDraft={openChatDraft} />}
        <OverviewQuotas quotas={data?.quotas} reserve={reserve} providers={providers} ProviderIcon={ProviderIcon}
          onMore={() => open('quota')} />
        <OverviewDecisions jobs={jobs} select={select} openApproval={openApproval} openReview={openReview}
          onAcknowledge={acknowledgeJob} />
        <OverviewHistory jobs={jobs} activeById={activeById} providers={providers} ProviderIcon={ProviderIcon}
          projectOf={projectOf} formatJobTime={formatOverviewJobTime} stageOf={queueStage}
          filter={filter} setFilter={setFilter} select={select} create={openNewJob} canCreate={hasData}
          hasProjects={projects.length > 0} addProject={() => open('projects')} />
      </div>}
  </AppLayout>;
}

createRoot(document.getElementById('root')).render(<App />);
