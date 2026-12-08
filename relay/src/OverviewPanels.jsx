import React, { useRef, useState } from 'react';
import { ArrowRight, Check, Clock, FolderPlus, Plus, Search, Sparkle, Terminal } from 'lucide-react';
import { messageLimit, shouldSendOnEnter } from './chatHelpers.js';
import { getJobStatusBadge } from './jobBadge.js';
import {
  countFinishedThisWeek, doneStatuses, filterJobs, historyPageSize, isQueueActive, isQueueWaiting,
  jobProjectNames, overviewHistory, queueWait, selectDecisionJobs, stuckStatuses
} from './overviewHelpers.js';

const thaiDate = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'long' });
const thaiTime = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' });

export function OverviewComposer({ jobs, onDraft }) {
  const [text, setText] = useState('');
  const composing = useRef(false);
  const ready = Boolean(text.trim());
  const finished = countFinishedThisWeek(jobs, Date.now());

  function submit(event) {
    event.preventDefault();
    if (ready && !composing.current) onDraft(text);
  }

  return <section className="card overview-composer" aria-labelledby="overview-composer-title">
    <header className="card-head">
      <h2 id="overview-composer-title">สั่งงาน</h2>
      <p className="overview-week"><Check size={16} aria-hidden="true" /> สัปดาห์นี้เสร็จ {finished} งาน</p>
    </header>
    <form className="overview-composer-form" onSubmit={submit}>
      <textarea aria-label="งานที่ต้องการให้ทำ" placeholder="อยากให้ Relay ทำอะไร?" rows={2} maxLength={messageLimit}
        value={text} onChange={event => setText(event.target.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => {
          if (composing.current || !shouldSendOnEnter(event)) return;
          event.preventDefault();
          if (!event.repeat && ready) onDraft(text);
        }} />
      <button type="submit" className="button primary" disabled={!ready}>
        <Sparkle size={17} aria-hidden="true" />ร่างการ์ดในแชต
      </button>
    </form>
  </section>;
}

export function OverviewQuotas({ quotas, reserve, providers, ProviderIcon, onMore }) {
  const now = Date.now();
  return <section className="card ai-status" aria-labelledby="overview-quota-title">
    <header className="card-head">
      <h2 id="overview-quota-title">โควตา AI</h2>
      <button type="button" className="link" onClick={onMore}>ดูโควตาทั้งหมด</button>
    </header>
    <ul>{Object.entries(providers).map(([id, model]) => {
      const info = quotas?.[id];
      const cooling = info?.cooldownUntil > now;
      const tight = info?.ready ? (info.windows ?? [])
        .filter(window => Number.isFinite(window.remaining) && (!window.resetAt || window.resetAt > now))
        .sort((a, b) => a.remaining - b.remaining)[0] : null;
      const low = tight && tight.remaining <= (reserve[id] ?? 0);
      const remaining = tight ? Math.round(Math.max(0, Math.min(100, tight.remaining))) : null;
      return <li key={id}>
        <ProviderIcon id={id} size={16} />
        <div className="ai-status-main">
          <div className="ai-status-line">
            <strong>{model.name}</strong>
            <span className={'dot ' + (cooling ? 'warn' : info?.ready ? 'ok' : 'off')}>
              {cooling ? 'พักถึง ' + thaiTime.format(info.cooldownUntil) : info?.ready ? 'พร้อม' : 'ไม่พร้อม'}
            </span>
          </div>
          <div className="bar" role={tight ? 'meter' : undefined} aria-hidden={tight ? undefined : true}
            aria-label={tight ? 'โควตาคงเหลือ ' + model.name + ' · ' + tight.label : undefined}
            aria-valuemin={tight ? 0 : undefined} aria-valuemax={tight ? 100 : undefined} aria-valuenow={remaining ?? undefined}>
            {tight ? <span className={id + (low ? ' low' : '')} style={{ width: remaining + '%' }} /> : null}
          </div>
          <small>{tight ? 'เหลือ ' + remaining + '%' + (tight.resetAt ? ' · รีเซ็ต ' + thaiTime.format(tight.resetAt) : '') :
            info?.note || 'ไม่มีข้อมูลโควตา'}</small>
        </div>
      </li>;
    })}</ul>
  </section>;
}

const decisionActions = {
  approval: 'ไปหน้าอนุมัติ',
  review: 'ดูผลรีวิว',
  details: 'ไปจัดการ'
};

function OverviewDecision({ job, reason, label, onOpen, onAcknowledge }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const canAcknowledge = job.status === 'needs_review' && Boolean(job.merged) && !job.acknowledgedAt;
  const badge = getJobStatusBadge(job);
  const acknowledgeLabel = sending ? 'กำลังส่ง…' : 'รับทราบ';

  async function acknowledge() {
    if (sending) return;
    setSending(true);
    setError('');
    try {
      await onAcknowledge(job.id);
    } catch (error) {
      setError(error.data?.error || 'รับทราบงานไม่สำเร็จ กรุณาลองอีกครั้ง');
    } finally {
      setSending(false);
    }
  }

  return <li>
    <div className="overview-decision-text">
      <span className={'status ' + badge.status}>{badge.label}</span>
      <strong>{job.title}</strong>
      <p>{reason}</p>
    </div>
    <div className="overview-decision-actions">
      <button type="button" className="button" aria-label={label + ' ' + job.title} onClick={() => onOpen(job.id)}>
        {label}<ArrowRight size={15} aria-hidden="true" />
      </button>
      {canAcknowledge ? <button type="button" className="button" aria-label={acknowledgeLabel + ' ' + job.title}
        disabled={sending} onClick={acknowledge}>{acknowledgeLabel}</button> : null}
    </div>
    {canAcknowledge && error ? <p className="error" role="alert">{error}</p> : null}
  </li>;
}

export function OverviewDecisions({ jobs, select, openApproval, openReview, onAcknowledge }) {
  const items = selectDecisionJobs(jobs);
  if (!items.length) return null;
  const actions = { approval: openApproval, review: openReview, details: select };
  return <section className="card overview-decisions" aria-labelledby="overview-decisions-title">
    <header className="card-head"><h2 id="overview-decisions-title">รอคุณตัดสินใจ</h2></header>
    <ul>{items.map(({ job, reason, destination }) => (
      <OverviewDecision key={job.id} job={job} reason={reason} label={decisionActions[destination]}
        onOpen={actions[destination]} onAcknowledge={onAcknowledge} />
    ))}</ul>
  </section>;
}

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
    return <li key={job.id}>
      <button type="button" className={'job-row is-' + badge.status} onClick={() => select(job.id)}>
        <span className="job-main">
          <strong>{job.title}</strong>
          <small>{[projectOf(job), formatJobTime(job)].filter(Boolean).join(' · ')}</small>
        </span>
        <span className="job-ais">{jobAis.map(id =>
          <span key={id} title={providers[id].name}><ProviderIcon id={id} size={13} /></span>)}</span>
        <span className="job-tags">{job.status === 'complete' && badge.status === 'merged' ?
          <Check className="job-merged-icon" size={19} role="img" aria-hidden={false} aria-label={badge.label} /> :
          <span className={'status ' + badge.status}>{badge.label}</span>}</span>
        <ArrowRight className="job-arrow" size={16} aria-hidden="true" />
        {stage ? <span className="queue-stage">ขั้นตอน · {stage}</span> : null}
        {wait ? <QueueWait wait={wait} jobsById={jobsById} providers={providers} /> : null}
      </button>
    </li>;
  })}</ul>;
}

export function OverviewHistory({ jobs, activeById, providers, ProviderIcon, projectOf, formatJobTime, stageOf,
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
    <header className="card-head"><h2 id="overview-history-title">ประวัติงาน</h2></header>
    <div className="queue-search">
      <div className="projects-search">
        <Search size={17} aria-hidden="true" />
        <input type="search" aria-label="ค้นหางาน" placeholder="ค้นหาชื่องานหรือโปรเจกต์" value={query}
          onChange={event => { setQuery(event.target.value); setLimit(historyPageSize); }} />
      </div>
      {projectNames.length > 1 ? <select aria-label="กรองตามโปรเจกต์" value={project}
        onChange={event => { setProjectFilter(event.target.value); setLimit(historyPageSize); }}>
        <option value="">ทุกโปรเจกต์</option>
        {projectNames.map(name => <option key={name} value={name}>{name}</option>)}
      </select> : null}
    </div>
    <div className="filters" role="group" aria-label="ตัวกรองสถานะงาน">{filters.map(([id, label]) => {
      const count = searched.filter(matchesStatus[id]).length;
      return <button key={id} type="button" aria-pressed={filter === id}
        onClick={() => { setFilter(id); setLimit(historyPageSize); }}>{label}{count ? <span className="count">{count}</span> : null}</button>;
    })}</div>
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
