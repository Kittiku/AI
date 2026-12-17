import React, { useEffect, useState } from 'react';
import { ArrowRight, Check, Clock, FolderPlus, GitBranch, Plus, Search, Terminal, X } from 'lucide-react';
import { Button, RouteTable } from './AppLayout.jsx';
import { api, hasDuplicate, jobTypes, readStorage, samePath, updateRoutes, writeStorage } from './appHelpers.js';
import { getJobStatusBadge } from './jobBadge.js';
import { PreviousAttemptNotice } from './JobPreviousAttempt.js';
import {
  doneStatuses, filterJobs, historyPageSize, isQueueActive, isQueueWaiting,
  jobProjectNames, overviewHistory, queueWait, stuckStatuses
} from './overviewHelpers.js';

const thaiDate = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'long' });

const filters = [['all', 'ทั้งหมด'], ['running', 'กำลังทำ'], ['queued', 'รอคิว'], ['done', 'เสร็จแล้ว'], ['stuck', 'ติดขัด']];
const matchesStatus = {
  all: () => true,
  running: isQueueActive,
  queued: isQueueWaiting,
  done: job => !isQueueWaiting(job) && doneStatuses.has(job.status),
  stuck: job => stuckStatuses.has(job.status)
};

function QueueWait({ wait, jobsById, providers }) {
  const { code, label, conflictingJobId, conflictingFiles, provider } = wait;
  const blocker = jobsById.get(conflictingJobId)?.title || conflictingJobId;
  return <span className="queue-wait">
    <span><Clock size={14} aria-hidden="true" />{label}{code === 'provider_limit' && provider ?
      ' · ' + (providers[provider]?.name ?? provider) : ''}</span>
    {code === 'file_conflict' && blocker ? <span>งานที่ใช้ไฟล์อยู่ · {blocker}</span> : null}
    {code === 'file_conflict' && Array.isArray(conflictingFiles) && conflictingFiles.length ?
      <span>ไฟล์ที่ซ้อนกัน · {conflictingFiles.map((file, index) => <React.Fragment key={file}>{index ? ', ' : ''}<code>{file}</code></React.Fragment>)}</span> : null}
  </span>;
}

function JobList({ jobs, jobsById, activeById, providers, ProviderIcon, projectOf, formatJobTime, stageOf, select }) {
  return <ul className="jobs">{jobs.map(job => {
    const wait = queueWait(job);
    const stage = isQueueActive(job) || activeById.has(job.id) ? stageOf(job, activeById.get(job.id)) : null;
    const badge = wait ? { status: 'queued', label: 'รอคิว' } : getJobStatusBadge(job);
    const jobAis = [...new Set(Object.values(job.stages ?? {}).map(stage => stage.provider).filter(id => providers[id]))];
    const projectLabel = projectOf(job);
    const timeLabel = formatJobTime(job);
    const isMergedDone = job.status === 'complete' && badge.status === 'merged';
    return <li key={job.id}>
      <button type="button" className={'job-row is-' + badge.status} onClick={() => select(job.id)}>
        <span className="job-main">
          <strong>{job.title}</strong>
          <small className="job-subline">
            {projectLabel ? <span className="job-project-tag">{projectLabel}</span> : null}
            {timeLabel ? <span>{timeLabel}</span> : null}
          </small>
        </span>
        <span className="job-ais">{jobAis.map(id =>
          <span key={id} title={providers[id].name}><ProviderIcon id={id} size={13} /></span>)}</span>
        <span className="job-tags">{isMergedDone ?
          <span className="status merged job-merged-pill"><Check size={12} aria-hidden="true" />{badge.label}</span> :
          <span className={'status ' + badge.status}>{badge.label}</span>}</span>
        <ArrowRight className="job-arrow" size={16} aria-hidden="true" />
        {stage ? <span className="queue-stage">ขั้นตอน · {stage}</span> : null}
        {wait ? <QueueWait wait={wait} jobsById={jobsById} providers={providers} /> : null}
      </button>
    </li>;
  })}</ul>;
}

export default function JobsPage({ jobs, activeById, providers, ProviderIcon, projectOf, formatJobTime, stageOf,
  filter, setFilter, select, create, canCreate, hasProjects, addProject }) {
  const [query, setQuery] = useState('');
  const [projectFilter, setProjectFilter] = useState('');
  const [limit, setLimit] = useState(historyPageSize);
  const projectNames = jobProjectNames(jobs, projectOf);
  const project = projectNames.includes(projectFilter) ? projectFilter : '';
  const searched = filterJobs(jobs, { query, project, projectOf });
  const items = searched.filter(matchesStatus[filter]);
  const { current, days, hasMore } = overviewHistory(items, limit);
  const jobsById = new Map(jobs.map(job => [job.id, job]));
  const listProps = { jobsById, activeById, providers, ProviderIcon, projectOf, formatJobTime, stageOf, select };
  return <section className="card queue" aria-labelledby="overview-history-title">
    <header className="queue-header">
      <div className="queue-title-group">
        <h2 id="overview-history-title">ประวัติงาน</h2>
        <span className="queue-total">{items.length} รายการ</span>
      </div>
      <div className="queue-toolbar">
        <div className="filters" role="group" aria-label="ตัวกรองสถานะงาน">{filters.map(([id, label]) => {
          const count = searched.filter(matchesStatus[id]).length;
          return <button key={id} type="button" aria-pressed={filter === id}
            onClick={() => { setFilter(id); setLimit(historyPageSize); }}>{label}{count ? <span className="count">{count}</span> : null}</button>;
        })}</div>
        <div className="queue-search">
          <div className="projects-search">
            <Search size={16} aria-hidden="true" />
            <input type="search" aria-label="ค้นหางาน" placeholder="ค้นหาชื่องานหรือโปรเจกต์" value={query}
              onChange={event => { setQuery(event.target.value); setLimit(historyPageSize); }} />
          </div>
          {projectNames.length > 1 ? <select aria-label="กรองตามโปรเจกต์" value={project}
            onChange={event => { setProjectFilter(event.target.value); setLimit(historyPageSize); }}>
            <option value="">ทุกโปรเจกต์</option>
            {projectNames.map(name => <option key={name} value={name}>{name}</option>)}
          </select> : null}
        </div>
      </div>
    </header>
    {current.length ? <JobList jobs={current} {...listProps} /> : null}
    {days.map(({ day, jobs }) => <div className="overview-history-day" key={day}>
      <h3>{day ? <time dateTime={day}>{thaiDate.format(new Date(day))}</time> : 'ไม่ทราบวันที่'}</h3>
      <JobList jobs={jobs} {...listProps} />
    </div>)}
    {hasMore ? <div className="overview-history-more">
      <button type="button" className="button" onClick={() => setLimit(value => value + historyPageSize)}>ดูเพิ่ม</button>
    </div> : null}
    {!items.length ? <div className="empty">
      <span className="terminal"><Terminal size={30} aria-hidden="true" /></span>
      <h3>{query.trim() || project ? 'ไม่พบงานที่ตรงกับการค้นหา' : filter === 'all' ? 'ยังไม่มีงาน' : 'ไม่มีงานในสถานะนี้'}</h3>
      {filter === 'all' && !query.trim() && !project ? <>
        <p>{hasProjects ? 'สร้างงานใหม่เพื่อเริ่มให้ AI ดำเนินการ' : 'เพิ่มโปรเจกต์หรือสร้างงานด้วยพาธของ repo'}</p>
        <div className="action-row center">
          {hasProjects ? null : <button type="button" className="button" onClick={addProject} disabled={!canCreate}>
            <FolderPlus size={18} aria-hidden="true" />เพิ่มโปรเจกต์
          </button>}
          <button type="button" className="button primary" onClick={create} disabled={!canCreate}>
            <Plus size={18} aria-hidden="true" />สร้างงาน
          </button>
        </div>
      </> : null}
    </div> : null}
  </section>;
}

const draftKey = 'relay.newJobDraft';
const promptLimit = 8000;

export function NewJob({ close, created, previous, jobs, projects, settings, quotas }) {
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
          <PreviousAttemptNotice fromJob={previous} />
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
