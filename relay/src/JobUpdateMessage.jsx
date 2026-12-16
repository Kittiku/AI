import React, { useState } from 'react';
import { ArrowRight, Check, Wrench } from 'lucide-react';
import { getJobStatusBadge } from './jobBadge.js';
import { jobUpdateActions, jobUpdateView } from './chatHelpers.js';

// Assistant "job_update" message: summary of a finished job round plus buttons the user presses themselves.
// Buttons follow the job's CURRENT state. Merge uses the existing endpoints (merge-check, then POST merge) after a confirm step.
export default function JobUpdateMessage({ message, jobs, api, openJob, openJobFix, resumeJob, onJobChanged }) {
  const view = jobUpdateView(message);
  const [check, setCheck] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  if (!view) return null;
  const live = jobs?.find(item => item.id === view.jobId);
  const actions = jobUpdateActions(view, live);
  const badge = live ? getJobStatusBadge(live) : null;

  async function prepareMerge() {
    setBusy('check'); setError('');
    try { setCheck(await api('/jobs/' + encodeURIComponent(view.jobId) + '/merge-check')); }
    catch (failure) { setError(failure.message); }
    finally { setBusy(''); }
  }
  async function confirmMerge() {
    setBusy('merge'); setError('');
    try {
      const updated = await api('/jobs/' + encodeURIComponent(view.jobId) + '/merge', 'POST', { target: check.target, cleanup: false });
      setCheck(null);
      if (updated?.id) onJobChanged?.(updated);
    } catch (failure) { setError(failure.message); }
    finally { setBusy(''); }
  }

  const blockers = Array.isArray(check?.blockers) ? check.blockers : [];
  const blocked = Boolean(check?.blocked || blockers.length || check?.conflicts?.length);
  return <section className="chat-card chat-job-update" aria-label="สรุปงาน">
    <header className="chat-card-head">
      <strong>{view.title || 'งาน'}</strong>
      <span className={'status ' + (badge?.status ?? view.status)}>{badge?.label ?? view.statusLabel}</span>
    </header>
    {view.summary ? <p className="chat-job-summary preline">{view.summary}</p> : null}
    <p className="muted chat-job-meta">findings {view.findingsCount} · <code>{view.jobId}</code></p>
    {error ? <p role="alert" className="error">{error}</p> : null}
    {check && actions.merge ? <div className="chat-job-confirm" role="alertdialog" aria-label="ยืนยัน merge">
      {blocked ? <p className="error">ยัง merge ไม่ได้{check.target ? <> เข้า <code>{check.target}</code></> : null}</p>
        : <p>{check.alreadyMerged ? 'Relay จะบันทึกว่า merge แล้ว' : 'merge งานนี้เข้า '}{check.alreadyMerged ? null : <code>{check.target}</code>}</p>}
      {blockers.map(item => <p key={item} className="error">{item}</p>)}
      {check.blocked && !blockers.length && !check.conflicts?.length ? <p className="error">{typeof check.blocked === 'string' ? check.blocked : 'merge-check ระบุว่าตอนนี้ merge ไม่ได้'}</p> : null}
      {check.conflicts?.length ? <p className="error">คาดว่าจะชนกัน: {check.conflicts.join(', ')}</p> : null}
      <div className="action-row">
        {blocked ? null : <button type="button" className="button primary" onClick={confirmMerge} disabled={busy === 'merge'}>
          <Check size={16} aria-hidden="true" />{busy === 'merge' ? 'กำลัง merge…' : 'ยืนยัน merge'}</button>}
        <button type="button" className="button" onClick={() => setCheck(null)} disabled={busy === 'merge'}>ยกเลิก</button>
      </div>
    </div> : null}
    <div className="action-row">
      {actions.open && openJob ? <button type="button" className="button" onClick={() => openJob(view.jobId)}>เปิดงาน <ArrowRight size={16} aria-hidden="true" /></button> : null}
      {actions.merge && !check ? <button type="button" className="button primary" onClick={prepareMerge} disabled={busy === 'check'}>{busy === 'check' ? 'กำลังตรวจ…' : 'Merge'}</button> : null}
      {actions.fix && openJobFix ? <button type="button" className="button" onClick={() => openJobFix(view.jobId)}><Wrench size={16} aria-hidden="true" />แก้ต่ออีกรอบ</button> : null}
      {actions.resume && resumeJob ? <button type="button" className="button" onClick={() => resumeJob(view.jobId)}>ทำต่อจากจุดที่ค้าง</button> : null}
    </div>
  </section>;
}
