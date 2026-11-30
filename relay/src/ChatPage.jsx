import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Sparkle, X } from 'lucide-react';
import { Markdown } from './markdown.js';
import { getJobStatusBadge } from './jobBadge.js';
import {
  buildHistory, canSend, cardRequestBody, cardSummaryRows, isLimitReached, messageLimit, normalizeUsage, parseCardText, usageText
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

export default function ChatPage({ api, openJob, onJobCreated }) {
  const [messages, setMessages] = useState(load);
  const [input, setInput] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [usage, setUsage] = useState(null);
  const endRef = useRef(null);

  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify(messages.slice(-keep).map(({ openJob: _o, ...rest }) => rest))); } catch {}
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages]);

  const limited = isLimitReached(normalizeUsage(usage));

  async function send(event) {
    event.preventDefault();
    if (!canSend(input, { pending, usage })) return;
    const text = input.trim();
    const history = buildHistory(messages);
    setMessages(current => [...current, { id: Date.now() + 'u', role: 'user', content: text }]);
    setInput(''); setPending(true); setError('');
    try {
      const result = await api('/chat', 'POST', { message: text, history });
      if (result.dailyUsage) setUsage(result.dailyUsage);
      setMessages(current => [...current, { id: Date.now() + 'a', role: 'assistant', content: String(result.reply ?? ''), card: result.card || null }]);
    } catch (failure) {
      if (failure.data?.dailyUsage) setUsage(failure.data.dailyUsage);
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
        <div className="chat-bubble">
          {message.role === 'user' ? <p className="preline">{message.content}</p> : <Markdown text={message.content} />}
        </div>
        {message.card ? <DraftCard message={{ ...message, openJob }} api={api} onResult={patch => cardResult(message.id, patch)} /> : null}
      </div>) : <div className="empty"><span className="terminal"><Sparkle size={30} aria-hidden="true" /></span>
        <h3>สั่งงานด้วยภาษาธรรมดา</h3><p>พิมพ์สิ่งที่ต้องการ บอทจะร่างการ์ดให้ตรวจ และส่งเข้าคิวเมื่อคุณกดยืนยันเท่านั้น</p></div>}
      {pending ? <p className="muted" role="status">บอทกำลังพิมพ์…</p> : null}
      <div ref={endRef} />
    </div>
    {error ? <p role="alert" className="error">{error}</p> : null}
    {usage ? <p className={'chat-usage' + (limited ? ' bad-text' : ' muted')} role="status">{usageText(usage)}</p> : null}
    <form className="chat-form card" onSubmit={send}>
      <label className="visually-hidden-label">ข้อความ
        <textarea rows={2} maxLength={messageLimit} value={input} disabled={limited} placeholder={limited ? 'ถึงเพดานข้อความวันนี้แล้ว' : 'พิมพ์สั่งงาน…'}
          onChange={event => setInput(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) send(event); }} /></label>
      <button type="submit" className="button primary" disabled={!canSend(input, { pending, usage })}>ส่ง</button>
    </form>
  </div>;
}
