import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight, ChartColumn, ChartPie, Check, CircleCheck, ClipboardList, Clock, CodeXml, Copy, FlaskConical,
  FolderGit2, GitBranch, Layers, LayoutDashboard, Plus, RefreshCw, Settings, Sparkle, Terminal, TriangleExclamationPoint, X
} from 'lucide-react';
import {
  complexityNames, dateTime, duration, monitorStageNames, monitorStageStatus, monitorTime, providerName, providers,
  restartUnconfirmedMessage, restartWaitingMessage, roleNames, stageStatus, time, workKeys
} from './appHelpers.js';
import { statusLabels } from './jobBadge.js';
import JobPipeline from './JobPipeline.jsx';
import { buildPipeline } from './pipelineHelpers.js';

const navGroups = [
  {
    label: 'การทำงาน',
    items: [
      ['queue', 'ภาพรวม', LayoutDashboard],
      ['chat', 'แชต', Sparkle],
      ['projects', 'โปรเจกต์', FolderGit2]
    ]
  },
  {
    label: 'ระบบและ AI',
    items: [
      ['quota', 'โควตา AI', ChartPie],
      ['stats', 'สถิติ AI', ChartColumn],
      ['settings', 'ตั้งค่า', Settings]
    ]
  }
];
const pageInfo = {
  queue: ['ภาพรวม', 'สั่งงาน ติดตามงาน และดูประวัติ'],
  chat: ['แชต', 'พิมพ์สั่งงาน บอทร่างการ์ดให้ตรวจ แล้วยืนยันก่อนส่งเข้าคิว'],
  projects: ['โปรเจกต์', 'โฟลเดอร์งานที่บันทึกไว้ คำสั่งทดสอบ และบันทึกที่ AI อ่านทุกงาน'],
  quota: ['โควตา AI', 'โควตาคงเหลือ เวลารีเซ็ต และระดับที่กันไว้ของแต่ละ AI'],
  stats: ['สถิติ AI', 'เรียก AI ตัวไหน โมเดลอะไร ทำงานอะไร บ่อยแค่ไหน เร็วแค่ไหน และใช้ token เท่าไร'],
  settings: ['ตั้งค่า', 'การจ่ายงาน โมเดล การทำงานและทีม โควตา แชต งบ และระบบ'],
  job: ['รายละเอียดงาน', 'ติดตามความคืบหน้า ตรวจผล และ merge']
};

export default function AppLayout({
  page, job, badges, data, networkError, runningCount, waitingCount, queuedCount,
  refresh, refreshing, open, openNewJob, relayRestart, jobDialog, children
}) {
  const pageKey = job ? 'job' : page;
  const quotas = data?.quotas;
  const readyCount = quotas ? Object.keys(providers).filter(id => quotas[id]?.ready).length : 0;
  const topbarTone = runningCount ? ' is-running' : waitingCount ? ' is-waiting' : '';
  return <div className={pageKey === 'chat' ? 'shell chat-shell' : 'shell'}>
    <aside className="sidebar">
      <button className="brand" onClick={() => open('queue')}>
        <img src="/relay.svg" alt="" width="34" height="34" />
        <span className="brand-copy"><strong>Relay</strong><small>AI Orchestrator</small></span>
      </button>
      <nav aria-label="เมนูหลัก">
        {navGroups.map(group => <div key={group.label} className="nav-group">
          <div className="nav-group-label" aria-hidden="true">{group.label}</div>
          {group.items.map(([id, label, Icon]) => <button key={id} type="button" aria-current={page === id && !job ? 'page' : undefined} onClick={() => open(id)}>
            <Icon size={18} aria-hidden="true" /><span>{label}</span>{badges[id] ? <i className={'nav-badge ' + badges[id].tone}>{badges[id].value}</i> : null}</button>)}
        </div>)}
      </nav>
      <footer>
        {quotas ? <button type="button" className="sidebar-ai-strip" onClick={() => open('quota')} title="ดูสถานะโควตา AI ทั้งหมด">
          <span className="sidebar-ai-dots">
            {Object.keys(providers).map(id => <i key={id} className={'sidebar-ai-dot ' + id + (quotas[id]?.ready ? ' ready' : '')}
              title={providers[id].name + ' · ' + (quotas[id]?.ready ? 'พร้อมใช้งาน' : 'ยังไม่เชื่อมต่อ')} />)}
          </span>
          <small>AI พร้อม {readyCount}/{Object.keys(providers).length}</small>
        </button> : null}
        <div className="sidebar-server">
          <span className={data && !networkError ? 'live' : ''} />
          <div>Local Server · {networkError ? 'ออฟไลน์' : data ? 'พร้อมใช้งาน' : 'กำลังเชื่อมต่อ'}<small>{location.host}</small></div>
        </div>
      </footer>
    </aside>
    <div className="workspace">
      <div className="workspace-header">
        <header className="topbar">
          <div className="page-title"><h1>{pageInfo[pageKey][0]}</h1><p>{pageInfo[pageKey][1]}</p></div>
          <div className={'topbar-status' + topbarTone} role="status">
            {runningCount ? <span className="pulse" aria-hidden="true" /> : <span className="idle-dot" aria-hidden="true" />}
            {runningCount ? 'กำลังทำ ' + runningCount + ' งาน' : 'ว่าง'}{waitingCount ? ' · รออนุมัติ ' + waitingCount : ''}{queuedCount ? ' · รอ ' + queuedCount : ''}</div>
          <div className="actions">
            <Button icon={RefreshCw} onClick={refresh} disabled={refreshing}>{refreshing ? 'กำลังรีเฟรช' : 'รีเฟรชโควตา'}</Button>
            <Button primary icon={Plus} onClick={openNewJob} disabled={!data} title="สร้างงาน (N)" aria-keyshortcuts="n">
              สร้างงาน <kbd className="kbd-hint" aria-hidden="true">N</kbd>
            </Button>
          </div>
        </header>
        <RestartBanner relayRestart={relayRestart} />
      </div>
      <main>
        {networkError && !relayRestart.phase ? <p className="error banner" role="alert">{networkError}</p> : null}
        {children}
      </main>
    </div>
    {jobDialog}
  </div>;
}

function RestartBanner({ relayRestart }) {
  const { restart, phase, pending, requestError, restartUnconfirmed, changeRestart, retry, dismiss } = relayRestart;
  const waiting = restart?.status === 'waiting';
  const timedOut = phase === 'timeout';
  const failed = restart?.status === 'failed' || Boolean(requestError);
  let tone, title, detail, Icon, action;
  if (phase === 'reconnecting') {
    tone = 'progress';
    Icon = RefreshCw;
    title = restart?.status === 'restarting' ? 'กำลังรีสตาร์ท Relay และรอเชื่อมต่อใหม่…' : 'กำลังรอเชื่อมต่อ Relay ใหม่…';
  } else if (timedOut) {
    tone = 'bad';
    Icon = TriangleExclamationPoint;
    title = 'หมดเวลารอเชื่อมต่อ Relay';
    action = <Button icon={RefreshCw} onClick={retry}>ลองเชื่อมต่อใหม่</Button>;
  } else if (waiting) {
    tone = 'warn';
    Icon = Clock;
    title = restartWaitingMessage(restart.busyCount);
    detail = requestError;
    action = <Button icon={X} onClick={() => changeRestart(true)} disabled={pending}>ยกเลิกการรอรีสตาร์ท</Button>;
  } else if (pending) {
    tone = 'progress';
    Icon = RefreshCw;
    title = 'กำลังส่งคำขอรีสตาร์ท Relay…';
  } else if (failed) {
    tone = 'bad';
    Icon = TriangleExclamationPoint;
    title = 'รีสตาร์ท Relay ไม่สำเร็จ';
    detail = restart?.error || requestError;
    action = <Button icon={RefreshCw} onClick={retry}>ลองเชื่อมต่อใหม่</Button>;
  } else if (restartUnconfirmed) {
    tone = 'warn';
    Icon = TriangleExclamationPoint;
    title = restartUnconfirmedMessage;
    detail = 'กด “รีสตาร์ท Relay ตอนนี้” ในกล่อง “อัปเดต Relay” เพื่อส่งคำขออีกครั้ง';
  } else if (phase === 'connected') {
    tone = 'ok';
    Icon = CircleCheck;
    title = 'เชื่อมต่อ Relay ใหม่เรียบร้อยแล้ว';
    action = <button type="button" className="icon-button" aria-label="ปิดแถบสถานะการเชื่อมต่อ" onClick={dismiss}><X size={18} aria-hidden="true" /></button>;
  } else {
    return null;
  }

  return <div className={'restart-banner ' + tone}>
    <Icon className="restart-banner-icon" size={19} aria-hidden="true" />
    <div className="restart-banner-message" role={tone === 'bad' ? 'alert' : 'status'}>
      <strong>{title}</strong>
      {detail ? <p>{detail}</p> : null}
      {tone === 'bad' ? <p>ตรวจข้อความในหน้าต่าง <code>start-relay.bat</code> แล้วเปิด Relay เองหากจำเป็น</p> : null}
    </div>
    {action}
  </div>;
}

export function Button({ children, icon: Icon, primary, danger, ...props }) {
  return <button type="button" className={'button' + (primary ? ' primary' : '') + (danger ? ' danger' : '')} {...props}>
    {Icon ? <Icon aria-hidden="true" size={18} /> : null}{children}
  </button>;
}

export function ProviderIcon({ id, size = 27 }) {
  const Icon = providers[id]?.icon || Check;
  return <span className={'provider-icon ' + id}><Icon size={size} aria-hidden="true" /></span>;
}

export function ProviderCard({ id, info, detailed, reserve }) {
  const model = providers[id];
  const windows = info?.windows ?? [];
  const now = Date.now();
  const fresh = info?.ready && (id === 'gemini' || (info.updatedAt && now - info.updatedAt < 300_000));
  const currentWindows = windows.filter(window => !window.resetAt || window.resetAt > now);
  const ordered = [...currentWindows].sort((a, b) => a.remaining - b.remaining);
  const display = detailed ? windows : ordered.slice(0, 1);
  return <article className="provider card">
    <header className="provider-head">
      <ProviderIcon id={id} />
      <div><h2>{model.name}</h2><p>{model.company}</p></div>
      <span className={'connection ' + (info?.ready ? 'connected' : '')}>{info?.ready ? 'เชื่อมต่อแล้ว' : 'รอเชื่อมต่อ'}</span>
    </header>
    {display.length ? display.map(window => {
      const current = fresh && (!window.resetAt || window.resetAt > now);
      const low = current && window.remaining <= reserve;
      return <div className="quota-window" key={window.label}>
        <div className="quota-label">โควตาคงเหลือ · {window.label}{low ? <span className="low-note"> · ต่ำกว่าที่กันไว้</span> : null}</div>
        <div className="bar-row">
          <div className="bar" role="meter" aria-label={'โควตา ' + window.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={current ? window.remaining : undefined}>
            {current ? <span className={id + (low ? ' low' : '')} style={{ width: window.remaining + '%' }} /> : null}
            {reserve > 0 ? <i className="reserve-mark" style={{ left: reserve + '%' }} title={'กันไว้ ' + reserve + '%'} /> : null}
          </div>
          <strong className={low ? 'low-text' : ''}>{current ? Math.round(window.remaining) + '%' : '–'}</strong>
        </div>
        {window.resetAt ? <small>รีเซ็ต {detailed ? dateTime(window.resetAt) : time(window.resetAt)}</small> : null}
      </div>;
    }) : <div className="quota-window"><div className="quota-label">โควตาคงเหลือ</div><div className="bar-row"><div className="bar" /><strong>–</strong></div></div>}
    <p className="quota-note">{info?.cooldownUntil > now ? 'พักถึง ' + time(info.cooldownUntil) :
      currentWindows.length && fresh ? (info.source === 'estimate' ? 'ประมาณการจาก Relay' : 'ข้อมูลจากผู้ให้บริการ') + ' · ' + time(info.updatedAt) :
      info?.note || 'ยังไม่มีข้อมูลโควตาล่าสุด'}</p>
    {detailed ? <p className="mode">{info?.mode}{info?.updatedAt ? ' · อัปเดต ' + dateTime(info.updatedAt) : ''}{reserve ? ' · กันไว้ ' + reserve + '%' : ''}</p> : null}
  </article>;
}

export function RouteTable({ routes, onChange, quotas, label }) {
  const columns = ['ตัวหลัก', 'ตัวสำรอง'];
  return <div className="route-table" role="group" aria-label={label}>
    <div className="route-table-head" aria-hidden="true">
      <span>บทบาท</span>{columns.map(column => <span key={column}>{column}</span>)}
    </div>
    {Object.entries(roleNames).map(([role, name]) => {
      const duplicate = routes[role][0] === routes[role][1];
      return <div className="route-row" key={role}>
        <strong>{name}</strong>
        {columns.map((column, index) => <label key={column}>
          <span aria-hidden="true">{column}</span>
          <select aria-label={name + ' ' + column} value={routes[role][index]}
            aria-invalid={index === 1 && duplicate} onChange={event => onChange(role, index, event.target.value)}>
            {index ? <option value="">ไม่มี</option> : null}
            {Object.entries(providers).map(([id, model]) => <option key={id} value={id}>
              {model.name}{quotas && !quotas[id]?.ready ? ' (ยังไม่เชื่อมต่อ)' : ''}</option>)}
          </select>
        </label>)}
        {duplicate ? <p className="row-warning">ตัวหลักและตัวสำรองซ้ำกัน เลือกตัวสำรองอื่นหรือ "ไม่มี"</p> : null}
      </div>;
    })}
  </div>;
}

export function CopyButton({ text, children }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch {}
  }
  return <Button icon={copied ? Check : Copy} onClick={copy}>{copied ? 'คัดลอกแล้ว' : children}</Button>;
}

const monitorStageIcons = {
  prepare: FolderGit2, plan: ClipboardList, work: CodeXml, integrate: GitBranch,
  checks: FlaskConical, review: ClipboardList, delivery: Check
};
const monitorActions = {
  prepare_worktree: 'เตรียม worktree', plan: 'จัดทำแผน', implement: 'ลงมือแก้ไฟล์',
  integrate: 'รวมผลจากแต่ละส่วน', run_check: 'รันคำสั่งทดสอบ', review: 'ตรวจผลการแก้ไข',
  fix_review: 'แก้ตามรีวิว', apply_result: 'นำผลไปใช้', wait_quota: 'รอโควตา AI',
  wait_approval: 'รอการอนุมัติ', retry: 'ลองใหม่', finish: 'ส่งมอบงาน',
  subtask: 'ทำงานย่อย', fix_subtask: 'แก้งานย่อยตามที่หัวหน้าตรวจ', check_subtask: 'หัวหน้าตรวจงานย่อย'
};
const monitorActivities = {
  started: 'เริ่มทำงาน', provider_fallback: 'เปลี่ยนไปใช้ AI สำรอง', quota_wait: 'รอโควตา AI',
  retry_scheduled: 'เตรียมลองใหม่', approval_requested: 'ขออนุมัติ', completed: 'เสร็จแล้ว',
  failed: 'ล้มเหลว', cancelled: 'หยุดแล้ว'
};
const monitorConnections = {
  connecting: 'กำลังเชื่อมต่อ', live: 'สด', polling: 'อัปเดตเป็นระยะ', stale: 'ข้อมูลล่าสุดอาจล้าสมัย'
};

function implementationStage(roles) {
  const statusOrder = ['running', 'retrying', 'waiting', 'failed', 'warning', 'cancelled', 'pending', 'done', 'skipped'];
  const stage = statusOrder.map(status => roles.find(role => role.status === status)).find(Boolean);
  const running = roles.filter(role => role.status === 'running').length;
  const skipped = roles.length > 1 ? roles.filter(role => role.status === 'skipped' && role.note) : [];
  const label = running && roles.length > 1 ? 'กำลังทำ ' + running + '/' + roles.length + ' ส่วน' : monitorStageStatus(stage || {});
  return {
    key: 'work', status: stage?.status,
    label: skipped.length && skipped.length < roles.length ? label + ' · ข้าม ' + skipped.map(role => monitorStageNames[role.key]).join(', ') : label
  };
}

function MonitorActivity({ activity }) {
  return <><strong>{monitorActivities[activity.code] || 'อัปเดตสถานะ'}</strong>
    {activity.provider ? <span> · {providerName(activity.provider)}</span> : null}</>;
}

const monitorTimelineKeys = ['prepare', 'plan', 'work', 'integrate', 'checks', 'review', 'delivery'];

export function MonitorTimeline({ job, roles, keys = monitorTimelineKeys }) {
  const byKey = Object.fromEntries(job.stages.map(stage => [stage.key, stage]));
  return <ol className="monitor-timeline" aria-label="ขั้นตอนการทำงาน">
    {keys.filter(key => !['prepare', 'delivery'].includes(key) || byKey[key]).map(key => {
      const stage = key === 'work' ? implementationStage(roles) : byKey[key] || { key };
      const Icon = monitorStageIcons[key];
      const current = ['running', 'waiting', 'retrying'].includes(stage.status);
      const activity = job.activities.find(item => item.stageKey === key);
      return <li key={key} className={'monitor-step ' + (stage.status || 'pending')} aria-current={current ? 'step' : undefined}>
        <span className="monitor-step-icon"><Icon size={16} aria-hidden="true" /></span>
        <div>
          <strong>{key === 'work' ? 'ลงมือทำ' : monitorStageNames[key]}</strong>
          <small>{stage.label || monitorStageStatus(stage)}</small>
          {stage.action && current ? <small>{monitorActions[stage.action]}{stage.waitUntil ? ' ถึง ' + monitorTime(stage.waitUntil) : ''}</small> : null}
          {activity?.code === 'provider_fallback' && activity.provider === stage.provider ?
            <small>{monitorActivities.provider_fallback}</small> : null}
          {stage.provider ? <small>{providerName(stage.provider)}</small> : null}
          {stage.round > 0 ? <small>แก้รอบ {stage.round}</small> : null}
        </div>
      </li>;
    })}
  </ol>;
}

function MonitorFiles({ label, files, unknown, empty }) {
  return <details className="monitor-files">
    <summary>{label}{files != null ? <span>{files.length}</span> : null}</summary>
    {files?.length ? <ul>{files.map(file => <li key={file}><code>{file}</code></li>)}</ul> :
      <p>{files == null ? unknown : empty}</p>}
  </details>;
}

function MonitorRole({ stage, single, activities }) {
  const activity = activities.find(item => item.stageKey === stage.key);
  const Icon = stage.key === 'frontend' ? Layers : CodeXml;
  const skippedNote = stage.status === 'skipped' && stage.note ? stage.note : null;
  const running = ['running', 'retrying'].includes(stage.status);
  return <article className={'monitor-role ' + stage.status + (stage.provider ? ' by-' + stage.provider : '')}>
    <header>
      <div className="monitor-role-title">
        {stage.provider ? <ProviderIcon id={stage.provider} size={16} /> : <span className="monitor-role-fallback-icon"><Icon size={16} aria-hidden="true" /></span>}
        <div>
          <h3>{single ? 'ลงมือทำ' : monitorStageNames[stage.key]}</h3>
          {stage.provider ? <small className="monitor-role-provider">{providerName(stage.provider)}{stage.model ? ' · ' + stage.model : ''}</small> : null}
        </div>
      </div>
      <span className="monitor-role-status">{skippedNote ? 'ข้ามขั้นนี้' : monitorStageStatus(stage)}</span>
    </header>
    {skippedNote ? <p className="monitor-role-note" role="note">{skippedNote}</p> :
      running && stage.liveDetail ? <p className="monitor-role-live" role="status"><span className="live-dot" aria-hidden="true" />{stage.liveDetail}</p> :
      <p className="monitor-role-action">
        {monitorActions[stage.action] || monitorStageStatus(stage)}
        {stage.waitUntil ? <> ถึง <time dateTime={new Date(stage.waitUntil).toISOString()}>{dateTime(stage.waitUntil)}</time></> : null}
      </p>}
    {activity && !stage.liveDetail ? <p className="monitor-role-activity">
      <time dateTime={new Date(activity.at).toISOString()}>{monitorTime(activity.at)}</time> <MonitorActivity activity={activity} />
    </p> : null}
    <dl className="monitor-role-meta">
      <div><dt>รอบแก้</dt><dd>{stage.round ?? 0}</dd></div>
      <div><dt>Branch</dt><dd><code>{stage.branch || '–'}</code></dd></div>
    </dl>
    <MonitorRoleFiles stage={stage} />
  </article>;
}

function MonitorRoleFiles({ stage }) {
  const planned = Array.isArray(stage.plannedFiles) ? stage.plannedFiles : [];
  const changed = Array.isArray(stage.changedFiles) ? stage.changedFiles : [];
  const changedSet = new Set(changed.map(file => file.toLowerCase()));
  const plannedSet = new Set(planned.map(file => file.toLowerCase()));
  const extraChanged = changed.filter(file => !plannedSet.has(file.toLowerCase()));
  const matchedCount = planned.filter(file => changedSet.has(file.toLowerCase())).length;

  if (!planned.length && !changed.length) {
    return <p className="monitor-files-empty">ยังไม่มีรายการไฟล์ในขั้นนี้</p>;
  }
  const compactList = planned.length <= 10 && extraChanged.length <= 6;
  const content = <ul className="monitor-file-checklist">
    {planned.map(file => {
      const done = changedSet.has(file.toLowerCase());
      return <li key={'p:' + file} className={done ? 'edited' : 'planned'}>
        <span className="file-check-icon" aria-hidden="true">{done ? <Check size={12} /> : null}</span>
        <code>{file}</code>
        {done ? <span className="file-state-tag ok">แก้แล้ว</span> : null}
      </li>;
    })}
    {extraChanged.map(file => <li key={'e:' + file} className="edited extra">
      <span className="file-check-icon" aria-hidden="true"><Check size={12} /></span>
      <code>{file}</code>
      <span className="file-state-tag extra">แก้เพิ่ม</span>
    </li>)}
  </ul>;

  if (compactList) {
    return <div className="monitor-files-inline">
      <div className="monitor-files-head">
        <span>ไฟล์ในขั้นนี้</span>
        <span className="monitor-files-counter">
          {planned.length ? 'แก้แล้ว ' + matchedCount + '/' + planned.length : 'แก้แล้ว ' + changed.length + ' ไฟล์'}
          {extraChanged.length && planned.length ? ' (+' + extraChanged.length + ')' : ''}
        </span>
      </div>
      {content}
    </div>;
  }
  return <>
    <MonitorFiles label="ไฟล์ตามแผน" files={stage.plannedFiles} unknown="ยังไม่มีข้อมูลไฟล์ตามแผน" empty="ไม่มีไฟล์ในแผน" />
    <MonitorFiles label="ไฟล์ที่ตรวจพบว่าแก้แล้ว" files={stage.changedFiles} unknown="ยังไม่มีผลตรวจไฟล์" empty="ตรวจแล้วไม่พบการแก้ไข" />
  </>;
}

const roundLimit = 5;
const roundLabel = round => round > 1 ? 'รอบแก้ ' + (round - 1) : 'รอบแรก';
const endCodes = new Set(['completed', 'failed', 'cancelled']);

// Activities arrive newest first. Build one line per stage: a start and its finish become a single line,
// and repeated events (same stage, time and AI) are dropped.
function timelineLines(activities) {
  const seen = new Set();
  const lines = [];
  const open = new Map();
  const ordered = [...activities].sort((a, b) => a.at - b.at);
  for (const activity of ordered) {
    const sig = [activity.stageKey, activity.at, activity.provider, activity.code].join('|');
    if (seen.has(sig)) continue;
    seen.add(sig);
    if (activity.code === 'started') {
      if (open.has(activity.stageKey)) {
        const existing = open.get(activity.stageKey);
        existing.provider = activity.provider ?? existing.provider;
        existing.model = activity.model ?? existing.model;
      } else {
        const line = { id: activity.id, stageKey: activity.stageKey, at: activity.at, endedAt: null,
          provider: activity.provider, model: activity.model ?? null, code: 'started' };
        lines.push(line);
        open.set(activity.stageKey, line);
      }
    } else if (endCodes.has(activity.code) && open.has(activity.stageKey)) {
      const line = open.get(activity.stageKey);
      open.delete(activity.stageKey);
      line.endedAt = activity.at;
      line.code = activity.code;
      line.provider = activity.provider ?? line.provider;
      line.model = activity.model ?? line.model;
    } else {
      lines.push({ id: activity.id, stageKey: activity.stageKey, at: activity.at, endedAt: null,
        provider: activity.provider, model: activity.model ?? null, code: activity.code });
    }
  }
  return lines.reverse();
}

function groupRounds(activities, history) {
  const map = new Map();
  const entry = round => {
    if (!map.has(round)) map.set(round, { round, activities: [], info: null });
    return map.get(round);
  };
  for (const item of Array.isArray(history) ? history : []) {
    if (Number.isInteger(item?.round) && item.round >= 1) entry(item.round).info = item;
  }
  for (const activity of activities) {
    entry(Number.isInteger(activity.round) && activity.round >= 1 ? activity.round : 1).activities.push(activity);
  }
  return [...map.values()].sort((a, b) => b.round - a.round)
    .map(group => ({ ...group, lines: timelineLines(group.activities) }));
}

function RoundSection({ group, current, single }) {
  const [all, setAll] = useState(false);
  const { round, lines, info } = group;
  const shown = all ? lines : lines.slice(0, roundLimit);
  const startedAt = info?.startedAt ?? lines.at(-1)?.at;
  const endedAt = info?.endedAt ?? (current ? null : lines[0]?.endedAt ?? lines[0]?.at);
  const status = info?.status ? statusLabels[info.status] || stageStatus[info.status] || info.status : current ? 'กำลังดำเนินการ' : 'จบแล้ว';
  const span = startedAt && endedAt ? duration(endedAt - startedAt) : '';
  return <details className="round-section" open={current ? true : undefined}>
    <summary>
      <strong>{roundLabel(round)}</strong>
      <span className="round-status">{status}</span>
      {span ? <span className="round-span">{span}</span> : null}
      <span className="round-count">{lines.length}</span>
      {info?.reason ? <span className="round-reason">สาเหตุ: {info.reason}</span> : null}
    </summary>
    {lines.length ? <ol className="round-lines">
      {shown.map(line => {
        const stage = line.stageKey === 'backend' && single ? 'ลงมือทำ' : monitorStageNames[line.stageKey] || 'งาน';
        return <li key={line.id} className={'round-line ' + line.code}>
          <time dateTime={new Date(line.at).toISOString()}>{monitorTime(line.at)}</time>
          <span className="round-line-main">
            <strong>{stage}</strong>
            <span className="round-line-result">{monitorActivities[line.code] || 'อัปเดตสถานะ'}</span>
          </span>
          <span className="round-line-meta">
            {line.provider ? <span className={'round-provider ' + line.provider}>{providerName(line.provider)}</span> : null}
            {line.model ? <span>{line.model}</span> : null}
            {line.endedAt ? <span>{duration(line.endedAt - line.at)}</span> : null}
          </span>
        </li>;
      })}
    </ol> : <p className="muted">ยังไม่มีกิจกรรมในรอบนี้</p>}
    {lines.length > roundLimit ? <button type="button" className="link small round-more" aria-expanded={all}
      onClick={() => setAll(value => !value)}>{all ? 'ย่อ' : 'ดูทั้งหมด (' + lines.length + ')'}</button> : null}
  </details>;
}

export function MonitorActivityList({ job, expanded, rounds }) {
  const groups = useMemo(() => groupRounds(job.activities, rounds ?? job.roundHistory ?? job.rounds), [job.activities, rounds, job.roundHistory, job.rounds]);
  const total = groups.reduce((sum, group) => sum + group.lines.length, 0);
  return <details className="monitor-activity-list" open={expanded ? true : undefined}>
    <summary>กิจกรรมแยกตามรอบ <span>{total}</span></summary>
    <div className="rounds">
      {groups.map((group, index) => <RoundSection key={group.round} group={group} current={index === 0} single={job.single} />)}
    </div>
  </details>;
}

export function LiveMonitor({ monitor, job, fallbackJob, saved, onDetails, onApproval, onReview, showTeam, hideIdentity = false,
  detailJob, stateJob, roundLimit, pipelineOnly = false, children }) {
  const { snapshot, receivedAt, connection } = monitor;
  const [now, setNow] = useState(Date.now);
  const latest = snapshot?.lastFinishedJob;
  const summary = job || fallbackJob || latest;
  const finishedAt = summary?.finishedAt;
  const ticking = Boolean(job?.startedAt) && !saved && finishedAt == null && connection !== 'stale';
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  const roles = job?.stages.filter(stage => workKeys.has(stage.key) && !(job.single && stage.key === 'frontend')) || [];
  const elapsed = summary?.startedAt == null || (saved && finishedAt == null) ? '' : duration(Math.max(0,
    (finishedAt ?? (connection === 'stale' ? receivedAt ?? now : Math.max(now, receivedAt ?? 0))) - summary.startedAt));
  const fullJob = detailJob ?? stateJob ?? fallbackJob;
  const pipelineJob = job ?? ((pipelineOnly || fallbackJob?.status === 'waiting_approval') ? fallbackJob : null);
  const pipeline = pipelineJob ? buildPipeline({ monitorJob: job ?? { status: pipelineJob.status }, job: fullJob, roundLimit }) : null;
  const action = pipeline?.summary.action;
  const onPipelineAction = action?.kind === 'approval' ? onApproval : onReview ?? onDetails;
  return <section className="card monitor" aria-label="ติดตามงานสด">
    <header className="monitor-header">
      <h2><span><Terminal size={19} aria-hidden="true" /></span>ติดตามงานสด</h2>
      <span className={'monitor-connection' + (saved ? '' : ' ' + connection)} role="status">
        {saved ? 'ข้อมูลที่บันทึกไว้' : monitorConnections[connection]}
      </span>
    </header>
    <div className={'monitor-summary' + (hideIdentity ? ' monitor-summary-detail' : '')}>
      {!hideIdentity ? <div className="monitor-job">
        {summary ? <>
          {!job && !fallbackJob ? <small>งานล่าสุดที่จบ</small> : null}
          <h3>{summary.title}</h3>
          {summary.projectName || summary.branch ? <p className="monitor-project">
            {summary.projectName ? <span>{summary.projectName}</span> : null}
            {summary.branch ? <span><GitBranch size={14} aria-hidden="true" /><code>{summary.branch}</code></span> : null}
          </p> : null}
        </> : <h3>{snapshot ? 'ไม่มีงานที่กำลังทำ' : 'ยังไม่มีข้อมูลติดตามงาน'}</h3>}
      </div> : summary?.branch ? <p className="monitor-project">
        <span><GitBranch size={14} aria-hidden="true" /><code>{summary.branch}</code></span>
      </p> : null}
      {!hideIdentity ? <div className="monitor-summary-right">
        {summary ? <span className={'status ' + summary.status}>{statusLabels[summary.status] || 'ยังไม่มีสถานะ'}</span> : null}
        {onDetails && summary && !(action && onPipelineAction) ? <button type="button" className="monitor-link" onClick={() => onDetails(summary.id)}>
          ดูรายละเอียด <ArrowRight size={15} aria-hidden="true" />
        </button> : null}
      </div> : null}
      <dl className="monitor-metrics">
        {(job && !saved) || elapsed ? <div><dt>เวลาที่ผ่านไป</dt><dd>{elapsed || '–'}</dd></div> : null}
        {finishedAt != null ? <div><dt>จบเมื่อ</dt><dd>{dateTime(finishedAt)}</dd></div> : null}
        {saved ? null : <><div><dt>ได้รับข้อมูลล่าสุด</dt><dd>{receivedAt == null ? '–' :
          <time dateTime={new Date(receivedAt).toISOString()} title={'ข้อมูลจากเซิร์ฟเวอร์ ' + dateTime(snapshot.updatedAt)}>
            {monitorTime(receivedAt)}
          </time>}</dd></div>
        <div><dt>รอในคิว</dt><dd>{snapshot ? snapshot.queuedCount + ' งาน' : '–'}</dd></div></>}
      </dl>
    </div>
    {pipeline ? <JobPipeline key={pipelineJob.id} pipeline={pipeline} now={ticking ? now : null} ProviderIcon={ProviderIcon}
      onAction={onPipelineAction && (() => onPipelineAction(pipelineJob.id))} /> : null}
    {pipelineOnly ? null : job ? <>
      {detailJob ? <TeamTree job={detailJob} team={detailJob.team ?? job.team} roleStages={roles} /> :
        roles.length ? <div className={'monitor-roles' + (roles.length === 1 ? ' single' : '')} key={job.id}>
        {roles.map(stage => <MonitorRole key={stage.key} stage={stage} single={job.single} activities={job.activities} />)}
      </div> : null}
      {showTeam && job.team ? <TeamTree key={'team:' + job.id} job={job} team={job.team} compact /> : null}
      {job.activities.length ? <MonitorActivityList key={job.id} job={job} expanded={Boolean(fallbackJob) && !saved} /> : null}
    </> : children}
  </section>;
}

const subtaskStatus = {
  pending: ['รอคิว', ''], running: ['กำลังทำ', 'running'], checking: ['หัวหน้ากำลังตรวจ', 'running'], fixing: ['แก้ตามที่หัวหน้าตรวจ', 'warn'],
  passed: ['ผ่าน', 'ok'], warning: ['ยังมีปัญหา', 'warn'], skipped: ['ไม่มีงาน', ''], done: ['เสร็จ', 'ok'],
  waiting: ['รอชิ้นอื่น', 'waiting'], merging: ['กำลังรวมงาน', 'running'], rerun: ['รวมแล้วชนกัน ทำใหม่', 'warn'],
  failed: ['ล้มเหลว', 'bad'], cancelled: ['หยุดแล้ว', '']
};
const subtaskFinished = new Set(['passed', 'skipped', 'done']);
const subtaskActive = new Set(['running', 'checking', 'fixing', 'merging', 'rerun']);
const subtaskNumber = (item, index) => Number.isInteger(item.index) ? item.index : Number.isInteger(item.id) ? item.id : Number.isInteger(Number(item.id)) && String(item.id).trim() ? Number(item.id) : index + 1;

// Use the server's waitingOn list, including an empty list. Infer dependencies only for older records.
function waitingFor(item, items) {
  if (Array.isArray(item.waitingOn)) return item.waitingOn;
  if (!['pending', 'waiting'].includes(item.status || 'pending') || !Array.isArray(item.dependsOn)) return [];
  return item.dependsOn.filter(number => {
    const index = items.findIndex((other, i) => subtaskNumber(other, i) === number);
    return index >= 0 && !subtaskFinished.has(items[index].status);
  });
}

// Team view: each role's lead, its subtasks in order, who did each one and what the lead's check said.
// Takes the full job.team from /api/state, or the monitor's { fromCard, backend, frontend } via `team`.
// `compact` is the short form shown inside the live monitor on the home page.
export function TeamTree({ job = {}, team = job.team, compact = false, roleStages = [], archived = false }) {
  const groups = ['backend', 'frontend'].map(role => ({
    role,
    items: Array.isArray(team?.[role]) ? team[role] : [],
    stage: roleStages.find(stage => stage.key === role)
  })).filter(({ items, stage }) => items.length || stage);
  if (!groups.length) return null;
  const fromCard = team?.fromCard === true || job.plan?.subtasksFromCard === true;
  const Wrapper = compact ? 'div' : 'section';
  const Title = compact ? 'h3' : 'h2';
  return <Wrapper className={compact ? 'team compact' : 'card team'} aria-label="ทีมงาน">
    <div className="card-head"><Title>ทีมงาน{fromCard ? <> <span className="plan-source-badge">งานย่อยจากการ์ด</span></> : null}</Title>
      {!compact && job.plan?.complexity ? <span className="chip">{complexityNames[job.plan.complexity]}</span> : null}</div>
    <div className={'team-groups' + (groups.length === 1 ? ' single' : '')}>
      {groups.map(({ role, items, stage }) => {
        const passed = items.filter(item => subtaskFinished.has(item.status)).length;
        const active = items.filter(item => subtaskActive.has(item.status)).length;
        const waiting = items.filter(item => waitingFor(item, items).length).length;
        return <div key={role} className="team-group">
          <header><strong>{job.single ? 'ผู้ลงมือ' : role === 'frontend' ? 'Frontend' : 'Backend'}</strong>
            {items.length ? <small>{compact ? '' : fromCard ? 'จากการ์ด ' : 'หัวหน้าแบ่ง '}{items.length} งานย่อย · ผ่านแล้ว {passed}</small> : null}
            {stage && !archived ? <span className="chip team-role-status">
              {stage.status === 'skipped' ? 'ข้ามขั้นนี้' : monitorStageStatus(stage)}
            </span> : null}
            {active > 1 || waiting ? <span className="team-badges">
              {active > 1 ? <span className="team-badge parallel">ทำพร้อมกัน {active} ชิ้น</span> : null}
              {waiting ? <span className="team-badge waiting">รอชิ้นอื่น {waiting}</span> : null}
            </span> : null}
          </header>
          {stage ? <div className="team-role-details">
            {!archived && (stage.action || stage.waitUntil) ? <p className="monitor-role-action">
              {monitorActions[stage.action]}
              {stage.waitUntil ? <> ถึง <time dateTime={new Date(stage.waitUntil).toISOString()}>{dateTime(stage.waitUntil)}</time></> : null}
            </p> : null}
            {!archived && stage.note ? <p className="team-role-note">{stage.note}</p> : null}
            {!archived || stage.branch ? <dl className="monitor-role-meta">
              {!archived ? <>
                <div><dt>AI</dt><dd>{stage.provider ? providerName(stage.provider) : '–'}</dd></div>
                <div><dt>รอบแก้</dt><dd>{stage.round ?? '–'}</dd></div>
              </> : null}
              {stage.branch || !archived ? <div><dt>Branch</dt><dd><code>{stage.branch || '–'}</code></dd></div> : null}
            </dl> : null}
            <MonitorRoleFiles stage={stage} />
          </div> : null}
          {items.length ? <ol className="subtasks">
            {items.map((item, index) => {
              const waits = waitingFor(item, items);
              const [text, tone] = waits.length ? ['รอ #' + waits.join(', #'), 'waiting'] : subtaskStatus[item.status] || [item.status, ''];
              const parallel = active > 1 && subtaskActive.has(item.status);
              const deps = Array.isArray(item.dependsOn) ? item.dependsOn : [];
              const worker = item.provider && item.provider !== 'reused' ? item.provider : null;
              const prefer = providers[item.prefer] && item.prefer !== worker ? item.prefer : null;
              return <li key={item.id ?? item.index ?? index} className={'subtask ' + (tone || 'idle') + (parallel ? ' parallel' : '')}>
                <span className="subtask-no">{subtaskNumber(item, index)}</span>
                <div className="subtask-body">
                  <div className="subtask-line"><strong>{item.title}</strong><em className={'subtask-status ' + tone}
                    title={waits.length ? 'เริ่มได้เมื่องานย่อย #' + waits.join(', #') + ' ผ่านการตรวจแล้ว' : undefined}>{text}</em></div>
                  {parallel || (deps.length && !waits.length && !subtaskFinished.has(item.status)) ? <div className="subtask-flags">
                    {parallel ? <span className="subtask-flag parallel">ทำพร้อมกัน</span> : null}
                    {deps.length && !waits.length && !subtaskFinished.has(item.status) ? <span className="subtask-flag">ต่อจาก #{deps.join(', #')}</span> : null}
                  </div> : null}
                  {worker || prefer || item.checker || item.fixes ? <div className="subtask-who">
                    {worker ? <span><ProviderIcon id={worker} size={12} /> ทำโดย {providerName(worker)}</span> : null}
                    {prefer ? <span className="subtask-prefer">AI ที่ต้องการ · {providerName(prefer)}</span> : null}
                    {item.checker ? <span><ProviderIcon id={item.checker} size={12} /> ตรวจโดย {providerName(item.checker)}</span> : null}
                    {item.fixes ? <span>แก้ {item.fixes} รอบ</span> : null}
                  </div> : null}
                  {compact ? null : item.check ? <p className="subtask-check">{item.check}</p> : item.summary ? <p className="subtask-check">{item.summary}</p> : null}
                </div>
              </li>;
            })}
          </ol> : null}
        </div>;
      })}
    </div>
  </Wrapper>;
}
