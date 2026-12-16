import React, { useRef, useState } from 'react';
import { ArrowRight, Check, Sparkle } from 'lucide-react';
import { messageLimit, shouldSendOnEnter } from './chatHelpers.js';
import { getJobStatusBadge } from './jobBadge.js';
import { countFinishedThisWeek, selectDecisionJobs } from './overviewHelpers.js';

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
    <p className="overview-composer-hint">กด <kbd>Enter</kbd> เพื่อส่งไปร่างการ์ดในแชต · <kbd>Shift + Enter</kbd> ขึ้นบรรทัดใหม่</p>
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
            {(reserve[id] ?? 0) > 0 ? <i className="reserve-mark" style={{ left: reserve[id] + '%' }} title={'กันไว้ ' + reserve[id] + '%'} /> : null}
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
    <header className="card-head">
      <div className="card-head-title">
        <h2 id="overview-decisions-title">รอคุณตัดสินใจ</h2>
        <span className="settings-pill warn">{items.length} รายการ</span>
      </div>
    </header>
    <ul>{items.map(({ job, reason, destination }) => (
      <OverviewDecision key={job.id} job={job} reason={reason} label={decisionActions[destination]}
        onOpen={actions[destination]} onAcknowledge={onAcknowledge} />
    ))}</ul>
  </section>;
}
