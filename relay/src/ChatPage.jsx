import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Sparkle, X } from 'lucide-react';
import { Markdown } from './markdown.js';
import { getJobStatusBadge } from './jobBadge.js';
import {
  buildHistory, canSend, cardRequestBody, cardSummaryRows, isLimitReached, messageLimit, normalizeUsage, parseCardText, usageText,
  panelCallsText, panelPlan, panelSections, normalizePanelInfo
} from './chatHelpers.js';

const storageKey = 'relay.chat';
const keep = 40;

function load() {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey));
    return Array.isArray(value) ? value : [];
  } catch { return []; }
}

// A draft card. "ยืนยันส่ง" is the only place in the chat page that creates a job (POST /api/cards).
function DraftCard({ message, api, onResult }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [card, setCard] = useState(message.card);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const job = message.job;
  const rows = cardSummaryRows(card);

  function startEdit() { setText(JSON.stringify(card, null, 2)); setError(''); setEditing(true); }
  function applyEdit() {
    const result = parseCardText(text);
    if (result.error) { setError(result.error); return; }
    setCard(result.card); setEditing(false); setError('');
    onResult({ card: result.card });
  }
  async function confirm() {
    let body = card;
    if (editing) {
      const result = parseCardText(text);
      if (result.error) { setError(result.error); return; }
      body = result.card;
    }
    setPending(true); setError('');
    try {
      const created = await api('/cards', 'POST', cardRequestBody(body));
      setEditing(false);
      onResult({ card: body, job: created });
    } catch (failure) { setError(failure.message); }
    finally { setPending(false); }
  }

  const badge = job ? getJobStatusBadge(job) : null;
  return <section className="chat-card" aria-label="การ์ดร่าง">
    <header className="chat-card-head">
      <strong>ร่าง Task Card</strong>
      {badge ? <span className={'status ' + badge.status}>{badge.label}</span> : <span className="chip">ยังไม่ส่ง</span>}
    </header>
    {editing ? <label>แก้ไข Task Card (JSON)
      <textarea className="card-json" rows={12} spellCheck={false} value={text} onChange={event => setText(event.target.value)} /></label> :
      <dl className="chat-card-rows">{rows.map(row => <div key={row.label}><dt>{row.label}</dt><dd><Markdown text={row.value} /></dd></div>)}</dl>}
    {error ? <p role="alert" className="error">{error}</p> : null}
    {job ? <div className="action-row">
      <p className="success">ส่งเข้าคิวแล้ว: {job.title}</p>
      {message.openJob ? <button type="button" className="button" onClick={() => message.openJob(job.id)}>ดูงาน <ArrowRight size={16} aria-hidden="true" /></button> : null}
    </div> : <div className="action-row">
      <button type="button" className="button primary" onClick={confirm} disabled={pending}><Check size={18} aria-hidden="true" />{pending ? 'กำลังส่ง…' : 'ยืนยันส่ง'}</button>
      {editing ? <>
        <button type="button" className="button" onClick={applyEdit} disabled={pending}>ใช้ค่าที่แก้</button>
        <button type="button" className="button" onClick={() => { setEditing(false); setError(''); }} disabled={pending}><X size={18} aria-hidden="true" />ยกเลิกแก้</button>
      </> : <button type="button" className="button" onClick={startEdit} disabled={pending}>แก้ไข</button>}
    </div>}
  </section>;
}

// Result of "ask many AIs": summary on top, then one collapsible block per AI (answer + critique), then skipped AIs.
// All text goes through Markdown, which builds React elements only (escaped).
function PanelResult({ panel }) {
  const { summary, members, skipped, calls } = panelSections(panel);
  return <details className="chat-panel" open aria-label="ผลถามหลาย AI">
    <summary>ถามหลาย AI · {members.length} ตัว{calls ? ' · ใช้ ' + calls.used + ' การเรียก' : ''}</summary>
    <div className="chat-panel-body">
      <section className="chat-panel-summary" aria-label="สรุป">
        <h4>สรุป (ตรงกัน / ต่างกัน / ข้อแนะนำ){summary?.provider ? ' · โดย ' + summary.name : ''}</h4>
        {summary ? <Markdown text={summary.text} /> : <p className="muted">ไม่มีสรุป</p>}
      </section>
      {members.map(member => <details key={member.provider} className="chat-panel-ai" style={{ '--ai-color': member.color }}>
        <summary><span className="chat-ai-tag">{member.name}</span>คำตอบและข้อวิจารณ์</summary>
        <section><h4>คำตอบ</h4>{member.answer ? <Markdown text={member.answer} /> : <p className="muted">ไม่มีคำตอบ</p>}</section>
        <section><h4>วิจารณ์ตัวอื่น</h4>{member.critique ? <Markdown text={member.critique} /> : <p className="muted">ไม่มีข้อวิจารณ์</p>}</section>
      </details>)}
      {skipped.length ? <ul className="chat-panel-skipped" aria-label="ตัวที่ข้าม">
        {skipped.map((item, index) => <li key={index}>ข้าม {item.name} ({item.stage}): {item.reason}</li>)}
      </ul> : null}
    </div>
  </details>;
}

export default function ChatPage({ api, openJob, onJobCreated }) {
  const [messages, setMessages] = useState(load);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [usage, setUsage] = useState(null);
  const endRef = useRef(null);
  const [panelInfo, setPanelInfo] = useState(null);
  const [panelWanted, setPanelWanted] = useState(false);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve(api('/state')).then(state => { if (!cancelled && state?.chatPanel) setPanelInfo(state.chatPanel); }, () => {});
    return () => { cancelled = true; };
  }, []); // load once; api may be a new function on every render

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(messages.slice(-keep).map(({ openJob: _o, ...rest }) => rest))); } catch {}
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages]);

  const plan = panelPlan(panelInfo);
  const panelOn = panelWanted && plan.enabled;
  // Panel mode has its own daily limit, so the plain chat limit does not block it.
  const limited = !panelOn && isLimitReached(normalizeUsage(usage));
  const sendable = canSend(input, { pending, usage: panelOn ? null : usage });

  function updatePanelInfo(data) {
    const hasAvailable = Array.isArray(data?.available);
    if (!data?.panelUsage && !hasAvailable) return;
    setPanelInfo(current => ({ ...current, ...normalizePanelInfo(current), ...(data.panelUsage || {}),
      ...(hasAvailable ? { available: data.available } : {}) }));
  }

  async function send(event) {
    event.preventDefault();
    if (!sendable) return;
    const asPanel = panelOn;
    const text = input.trim();
    const history = buildHistory(messages);
    setMessages(current => [...current, { id: Date.now() + 'u', role: 'user', content: text }]);
    setInput(''); setPending(true); setError('');
    try {
      const result = await api('/chat', 'POST', asPanel ? { message: text, history, mode: 'panel' } : { message: text, history });
      if (result.dailyUsage) setUsage(result.dailyUsage);
      updatePanelInfo(result);
      setMessages(current => [...current, { id: Date.now() + 'a', role: 'assistant', content: String(result.reply ?? ''), card: result.card || null,
        panel: asPanel && result.panel ? result.panel : null }]);
    } catch (failure) {
      if (failure.data?.dailyUsage) setUsage(failure.data.dailyUsage);
      updatePanelInfo(failure.data);
      setError(failure.message);
    } finally { setPending(false); }
  }

  function cardResult(id, patch) {
    setMessages(current => current.map(item => item.id === id ? { ...item, ...patch } : item));
    if (patch.job) onJobCreated?.(patch.job);
  }

  return <div className="chat-page">
    <div className="chat-list card" role="log" aria-live="polite" aria-label="ข้อความแชต">
      {messages.length ? messages.map(message => <div key={message.id} className={'chat-msg ' + message.role}>
        <div className="chat-bubble" hidden={Boolean(message.panel)}>
          {message.role === 'user' ? <p className="preline">{message.content}</p> : <Markdown text={message.content} />}
        </div>
        {message.panel ? <PanelResult panel={message.panel} /> : null}
        {message.card ? <DraftCard message={{ ...message, openJob }} api={api} onResult={patch => cardResult(message.id, patch)} /> : null}
      </div>) : <div className="empty"><span className="terminal"><Sparkle size={30} aria-hidden="true" /></span>
        <h3>สั่งงานด้วยภาษาธรรมดา</h3><p>พิมพ์สิ่งที่ต้องการ บอทจะร่างการ์ดให้ตรวจ และส่งเข้าคิวเมื่อคุณกดยืนยันเท่านั้น</p></div>}
      {pending ? <p className="muted" role="status">บอทกำลังพิมพ์…</p> : null}
      <div ref={endRef} />
    </div>
    {error ? <p role="alert" className="error">{error}</p> : null}
    {usage ? <p className={'chat-usage' + (limited ? ' bad-text' : ' muted')} role="status">{usageText(usage)}</p> : null}
    <div className={'chat-panel-toggle card' + (plan.enabled ? '' : ' off')}>
      <label><input type="checkbox" role="switch" checked={panelOn} disabled={!plan.enabled || pending}
        onChange={event => setPanelWanted(event.target.checked)} />ถามหลาย AI</label>
      <p className="chat-panel-note" role="status">{panelCallsText(plan)}</p>
      {panelInfo?.openAi ? <p className="chat-panel-note muted">ChatGPT · {panelInfo.openAi.reason ||
        (panelInfo.openAi.mode === 'subscription'
          ? 'ใช้โควตาแพ็กเกจผ่าน Codex' + (panelInfo.openAi.model ? ' · ' + panelInfo.openAi.model : '')
          : panelInfo.openAi.model)}</p> : null}
    </div>
    <form className="chat-form card" onSubmit={send}>
      <label className="visually-hidden-label">ข้อความ
        <textarea rows={2} maxLength={messageLimit} value={input} disabled={limited} placeholder={limited ? 'ถึงเพดานข้อความวันนี้แล้ว' : 'พิมพ์สั่งงาน…'}
          onChange={event => setInput(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) send(event); }} /></label>
      <button type="submit" className="button primary" disabled={!sendable}>{panelOn ? 'ส่ง (' + plan.calls + ' การเรียก)' : 'ส่ง'}</button>
    </form>
  </div>;
}
