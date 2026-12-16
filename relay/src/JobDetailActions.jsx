import React, { useState } from 'react';
import { Check, Clock, FolderOpen, GitBranch, RotateCcw, Trash, TriangleExclamationPoint, Wrench, X } from 'lucide-react';
import { Button, CopyButton } from './AppLayout.jsx';
import { api, dateTime, providers, quote, restartUnconfirmedMessage, restartWaitingMessage, roleNames } from './appHelpers.js';

// Merge in two steps: check first (target branch, uncommitted files, predicted conflicts), then confirm.
export function useJobMerge(job, updated) {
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

export default function JobActions({ job, relayRestart, updated, removed, retry, canFix, fixOpen, setFixOpen, primaryFix,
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
