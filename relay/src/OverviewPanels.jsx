import React, { useRef, useState } from 'react';
import { ArrowRight, Check, ChevronRight, Sparkle } from 'lucide-react';
import { messageLimit, shouldSendOnEnter } from './chatHelpers.js';
import { getJobStatusBadge } from './jobBadge.js';
import { countFinishedThisWeek, doneStatuses, selectDecisionJobs, stuckStatuses } from './overviewHelpers.js';

const thaiTime = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' });

const quickStarters = [
  ['แก้บั๊ก', 'ช่วยตรวจสอบและแก้บั๊กในโปรเจกต์: '],
  ['เพิ่มฟีเจอร์', 'ช่วยออกแบบและเพิ่มฟีเจอร์ใหม่: '],
  ['เขียนเทส', 'ช่วยเพิ่ม unit test ครอบคลุมส่วน: '],
  ['รีแฟกเตอร์', 'ช่วยปรับโครงสร้างโค้ดให้อ่านง่ายและดูแลง่ายขึ้นที่: ']
];

export function OverviewComposer({ jobs, onDraft }) {
  const [text, setText] = useState('');
  const composing = useRef(false);
  const inputRef = useRef(null);
  const ready = Boolean(text.trim());
  const finished = countFinishedThisWeek(jobs, Date.now());
  const totalDone = jobs.filter(job => doneStatuses.has(job.status)).length;
  const totalStuck = jobs.filter(job => stuckStatuses.has(job.status)).length;

  function submit(event) {
    event.preventDefault();
    if (ready && !composing.current) onDraft(text);
  }

  function applyStarter(prefix) {
    setText(current => current.trim() ? current : prefix);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
    });
  }

  return <section className="card overview-composer" aria-labelledby="overview-composer-title">
    <header className="overview-composer-head">
      <div className="overview-composer-title">
        <span className="overview-composer-badge" aria-hidden="true"><Sparkle size={16} /></span>
        <div>
          <h2 id="overview-composer-title">สั่งงานใหม่</h2>
          <p className="muted">พิมพ์สิ่งที่ต้องการให้ AI ช่วยทำ ระบบจะร่าง Task Card ให้ตรวจในแชตก่อนเริ่ม</p>
        </div>
      </div>
      <div className="overview-metrics" aria-label="สรุปสถิติงาน">
        <span className="overview-week"><Check size={14} aria-hidden="true" /> สัปดาห์นี้เสร็จ {finished} งาน</span>
        <span className="overview-stat-pill">เสร็จทั้งหมด <strong>{totalDone}</strong></span>
        {totalStuck > 0 ? <span className="overview-stat-pill warn">ติดขัด <strong>{totalStuck}</strong></span> : null}
      </div>
    </header>
    <form className="overview-composer-box" onSubmit={submit}>
      <textarea ref={inputRef} aria-label="งานที่ต้องการให้ทำ" placeholder="อยากให้ Relay ทำอะไร? เช่น เพิ่มหน้าสรุปรายงาน หรือแก้บั๊กการบันทึกข้อมูล..." rows={2} maxLength={messageLimit}
        value={text} onChange={event => setText(event.target.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }}
        onBlur={() => { composing.current = false; }}
        onKeyDown={event => {
          if (composing.current || !shouldSendOnEnter(event)) return;
          event.preventDefault();
          if (!event.repeat && ready) onDraft(text);
        }} />
      <div className="overview-composer-footer">
        <div className="overview-starters" role="group" aria-label="ตัวอย่างคำสั่งด่วน">
          {quickStarters.map(([label, prefix]) => (
            <button key={label} type="button" className="starter-chip" onClick={() => applyStarter(prefix)}>{label}</button>
          ))}
        </div>
        <div className="overview-composer-submit">
          <span className="overview-composer-hint"><kbd>Enter</kbd> ส่ง · <kbd>Shift + Enter</kbd> ขึ้นบรรทัดใหม่</span>
          <button type="submit" className="button primary" disabled={!ready}>
            <Sparkle size={16} aria-hidden="true" />ร่างการ์ดในแชต
          </button>
        </div>
      </div>
    </form>
  </section>;
}

export function OverviewQuotas({ quotas, reserve, providers, ProviderIcon, onMore }) {
  const now = Date.now();
  return <section className="ai-status" aria-labelledby="overview-quota-title">
    <header className="ai-status-head">
      <div className="ai-status-title">
        <h2 id="overview-quota-title">สถานะและโควตา AI</h2>
        <span className="muted">แสดงหน้าต่างโควตาที่ใกล้เต็มที่สุดของแต่ละตัว</span>
      </div>
      <button type="button" className="link ai-status-more" onClick={onMore}>ดูโควตาทั้งหมด<ChevronRight size={15} aria-hidden="true" /></button>
    </header>
    <ul>{Object.entries(providers).map(([id, model]) => {
      const info = quotas?.[id];
      const cooling = info?.cooldownUntil > now;
      const tight = info?.ready ? (info.windows ?? [])
        .filter(window => Number.isFinite(window.remaining) && (!window.resetAt || window.resetAt > now))
        .sort((a, b) => a.remaining - b.remaining)[0] : null;
      const low = tight && tight.remaining <= (reserve[id] ?? 0);
      const remaining = tight ? Math.round(Math.max(0, Math.min(100, tight.remaining))) : null;
      const stateClass = cooling ? 'warn' : info?.ready ? (low ? 'low' : 'ok') : 'off';
      return <li key={id} className={'ai-quota-card ' + id + ' is-' + stateClass}>
        <div className="ai-quota-top">
          <div className="ai-quota-id">
            <ProviderIcon id={id} size={17} />
            <div className="ai-quota-name">
              <strong>{model.name}</strong>
              <span className={'dot ' + (cooling ? 'warn' : info?.ready ? 'ok' : 'off')}>
                {cooling ? 'พักถึง ' + thaiTime.format(info.cooldownUntil) : info?.ready ? 'พร้อม' : 'ไม่พร้อม'}
              </span>
            </div>
          </div>
          {remaining !== null ? <span className={'ai-quota-pct' + (low ? ' low' : '')}>{remaining}%</span> : null}
        </div>
        <div className="bar" role={tight ? 'meter' : undefined} aria-hidden={tight ? undefined : true}
          aria-label={tight ? 'โควตาคงเหลือ ' + model.name + ' · ' + tight.label : undefined}
          aria-valuemin={tight ? 0 : undefined} aria-valuemax={tight ? 100 : undefined} aria-valuenow={remaining ?? undefined}>
          {tight ? <span className={id + (low ? ' low' : '')} style={{ width: remaining + '%' }} /> : null}
          {(reserve[id] ?? 0) > 0 ? <i className="reserve-mark" style={{ left: reserve[id] + '%' }} title={'กันไว้ ' + reserve[id] + '%'} /> : null}
        </div>
        <small>{tight ? (tight.label ? tight.label + ' · ' : '') + (tight.resetAt ? 'รีเซ็ต ' + thaiTime.format(tight.resetAt) : 'พร้อมใช้งาน') :
          info?.note || 'ไม่มีข้อมูลโควตา'}</small>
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
      <button type="button" className="button primary" aria-label={label + ' ' + job.title} onClick={() => onOpen(job.id)}>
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
