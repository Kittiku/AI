import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, Plus, Sparkle, X } from 'lucide-react';
import { Markdown } from './markdown.js';
import { getJobStatusBadge } from './jobBadge.js';
import JobUpdateMessage from './JobUpdateMessage.jsx';
import {
  chatJobsSignature, canSend, cardRequestBody, cardSummaryRows, isLimitReached, messageLimit, normalizeUsage, parseCardText, usageText,
  panelCallsText, panelPlan, panelSections, normalizePanelInfo, selectPendingTaskCards, shouldFocusDraft, shouldSendOnEnter,
  codeReadingNotice, conversationProjectId, projectIdForRequest, projectOptions,
  createRequestId, openProgressStream, cancelChatRequest, isCancelledResponse, initialProgress, applyProgressEvent, progressLabel
} from './chatHelpers.js';

const conversationPath = '/chat/conversations';
const selectedConversationKey = 'relay.chat.selectedConversation';
const cardEditsKey = 'relay.chat.cardEdits';
const chatTabs = [['chat', 'แชต', 'chat-main'], ['tasks', 'งาน', 'chat-tasks']];
const dateTime = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' });

function readCardEdits() {
  try { return JSON.parse(localStorage.getItem(cardEditsKey)) ?? {}; } catch { return {}; }
}

function rememberedConversation() {
  try { return sessionStorage.getItem(selectedConversationKey); } catch { return null; }
}

function rememberConversation(id) {
  try { sessionStorage.setItem(selectedConversationKey, id); } catch {}
}

// A draft card. "ยืนยันส่ง" is the only place in the chat page that creates a job (POST /api/cards).
function DraftCard({ message, openJob, pending, onConfirm, onEdit }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const { card, job } = message;
  const rows = cardSummaryRows(card);

  function startEdit() { setText(JSON.stringify(card, null, 2)); setError(''); setEditing(true); }
  function applyEdit() {
    const result = parseCardText(text);
    if (result.error) { setError(result.error); return; }
    setEditing(false); setError('');
    onEdit(result.card);
  }
  async function confirm() {
    let body = card;
    if (editing) {
      const result = parseCardText(text);
      if (result.error) { setError(result.error); return; }
      body = result.card;
    }
    setError('');
    try {
      await onConfirm(body);
      setEditing(false);
    } catch (failure) { setError(failure.message); }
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
      {openJob ? <button type="button" className="button" onClick={() => openJob(job.id)}>ดูงาน <ArrowRight size={16} aria-hidden="true" /></button> : null}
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

function PendingTasks({ jobs, jobsError, openJob, openAllJobs }) {
  const pendingTasks = selectPendingTaskCards(jobs);
  return <section role="tabpanel" id="chat-tasks" className="chat-tasks card" aria-labelledby="chat-tab-tasks">
    <h2 id="chat-tasks-title">งานที่รอคุณ</h2>
    {jobsError ? <p className="error" role="alert">โหลดรายการงานไม่สำเร็จ · {jobsError}</p> : null}
    {pendingTasks.length ? <ul className="chat-task-list">
      {pendingTasks.map(job => {
        const badge = getJobStatusBadge(job);
        return <li key={job.id}>
          <button className="chat-task card" type="button" onClick={() => openJob(job.id)}>
            <span className={'status ' + badge.status}>{badge.label}</span>
            <strong>{job.title}</strong>
            {job.card?.project ? <small>{job.card.project}</small> : null}
            <ArrowRight size={16} aria-hidden="true" />
          </button>
        </li>;
      })}
    </ul> : jobsError ? null : jobs ?
      <p className="muted" role="status">ไม่มีงานที่รอตรวจหรืออนุมัติ</p> :
      <p className="muted" role="status">กำลังโหลดงาน…</p>}
    <button type="button" className="link chat-all-jobs" onClick={openAllJobs}>ดูงานทั้งหมด <ArrowRight size={15} aria-hidden="true" /></button>
  </section>;
}

export default function ChatPage({ api, jobs, jobsError, openJob, openJobFix, resumeJob, openAllJobs, onJobCreated, initialDraft, onInitialDraftConsumed }) {
  const [conversations, setConversations] = useState(null);
  const [listError, setListError] = useState('');
  const [listAttempt, setListAttempt] = useState(0);
  const [conversationId, setConversationId] = useState(() => initialDraft ? null : undefined);
  const [thread, setThread] = useState(null);
  const [threadAttempt, setThreadAttempt] = useState(0);
  const [tab, setTab] = useState('chat');
  const [drafts, setDrafts] = useState(() => initialDraft ? { '': initialDraft } : {});
  const [cardEdits, setCardEdits] = useState(readCardEdits);
  const [pendingCards, setPendingCards] = useState(new Set());
  const [outgoing, setOutgoing] = useState(null);
  const [sendError, setSendError] = useState('');
  const [usage, setUsage] = useState(null);
  const [panelInfo, setPanelInfo] = useState(null);
  const [panelWanted, setPanelWanted] = useState(false);
  const [projects, setProjects] = useState([]);
  const [chatModel, setChatModel] = useState(null);
  const [projectChoice, setProjectChoice] = useState('');
  const [projectError, setProjectError] = useState('');
  const [savingProject, setSavingProject] = useState(false);
  const listRef = useRef(null);
  const sending = useRef(false);
  const composing = useRef(false);
  const currentConversation = useRef(null);
  const [progress, setProgress] = useState(null);
  const stopDisabled = progress?.status !== 'running' || progress.stopping;
  const activeRequest = useRef({ id: null, stream: null });

  function closeProgress() {
    activeRequest.current.stream?.close();
    activeRequest.current = { id: null, stream: null };
  }

  // Close the progress stream when leaving the page.
  useEffect(() => () => closeProgress(), []);

  async function stopChat() {
    const id = activeRequest.current.id;
    if (!id || stopDisabled) return;
    setProgress(current => ({ ...current, stopping: true }));
    const { ok, cancelled } = await cancelChatRequest(id);
    if ((ok && cancelled) || activeRequest.current.id !== id) return;
    setProgress(current => current?.status === 'running' ? { ...current, stopping: false } : current);
  }

  useEffect(() => {
    if (initialDraft) onInitialDraftConsumed?.(initialDraft);
  }, [initialDraft, onInitialDraftConsumed]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api('/state', 'GET', undefined, { signal, cache: 'no-store' }).then(state => {
      if (signal.aborted) return;
      if (state?.chatPanel) setPanelInfo(state.chatPanel);
      if (Array.isArray(state?.projects)) setProjects(state.projects);
      const model = state?.chatModel ?? state?.chatPanel?.chatModel;
      if (model) setChatModel(model);
    }, () => {});
    return () => controller.abort();
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function loadConversations() {
      try {
        const { conversations: items } = await api(conversationPath, 'GET', undefined, { signal, cache: 'no-store' });
        if (signal.aborted) return;
        if (!Array.isArray(items)) throw Error('รายการบทสนทนาจากเซิร์ฟเวอร์ไม่ถูกต้อง');
        setConversations(items);
        const remembered = rememberedConversation();
        const initial = items.find(item => item.id === remembered) ?? items[0];
        setConversationId(current => current === undefined ? initial?.id ?? null : current);
      } catch (failure) {
        if (!signal.aborted) setListError(failure.message);
      }
    }
    void loadConversations();
    return () => controller.abort();
  }, [api, listAttempt]);

  useEffect(() => {
    if (!conversationId) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadThread() {
      try {
        const { conversation } = await api(conversationPath + '/' + encodeURIComponent(conversationId), 'GET', undefined, { signal, cache: 'no-store' });
        if (signal.aborted) return;
        if (conversation?.id !== conversationId || !Array.isArray(conversation.messages)) {
          throw Error('ข้อความจากเซิร์ฟเวอร์ไม่ถูกต้อง');
        }
        setThread(conversation);
      } catch (failure) {
        if (!signal.aborted) setThread({ id: conversationId, error: failure.message });
      }
    }
    void loadThread();
    return () => controller.abort();
  }, [api, conversationId, threadAttempt]);

  // Reload the thread (without clearing it) when a job linked to this conversation finishes a round.
  const jobsSignature = chatJobsSignature(jobs, conversationId);
  const lastSignature = useRef({ id: conversationId, value: jobsSignature });
  useEffect(() => {
    const last = lastSignature.current;
    lastSignature.current = { id: conversationId, value: jobsSignature };
    if (last.id === conversationId && last.value !== jobsSignature && jobsSignature) setThreadAttempt(attempt => attempt + 1);
  }, [conversationId, jobsSignature]);

  const activeThread = thread?.id === conversationId ? thread : null;
  const loadedProjectId = activeThread?.messages ? conversationProjectId(activeThread) : null;
  const loadedThreadId = activeThread?.messages ? activeThread.id : null;
  // Sync the selector when a conversation is opened/loaded; a new chat starts as "ไม่ระบุ".
  useEffect(() => {
    if (loadedThreadId) setProjectChoice(loadedProjectId ?? '');
  }, [loadedThreadId, loadedProjectId]);
  const threadLoading = conversationId ? !activeThread : conversationId === undefined && !listError;
  const threadReady = conversationId === null || Boolean(activeThread?.messages);
  const title = activeThread?.title ?? conversations?.find(item => item.id === conversationId)?.title;
  const draftKey = conversationId ?? '';
  const input = drafts[draftKey] ?? '';
  const pending = outgoing !== null;
  const plan = panelPlan(panelInfo);
  const panelOn = panelWanted && plan.enabled;
  // Panel mode has its own daily limit, so the plain chat limit does not block it.
  const limited = !panelOn && isLimitReached(normalizeUsage(usage));
  currentConversation.current = conversationId ?? null;
  const sendable = threadReady && !savingProject && canSend(input, { pending, usage: panelOn ? null : usage });

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [activeThread, outgoing, tab]);

  function refreshConversations() {
    setListError('');
    setListAttempt(attempt => attempt + 1);
  }

  function retryThread() {
    setThread(null);
    setThreadAttempt(attempt => attempt + 1);
  }

  function openConversation(id) {
    if (sending.current || id === conversationId) return;
    currentConversation.current = id;
    setThread(null);
    setSendError('');
    setProjectError('');
    if (!id) setProjectChoice('');
    setConversationId(id);
    composing.current = false;
    if (id) rememberConversation(id);
  }

  function updatePanelInfo(data) {
    const hasAvailable = Array.isArray(data?.available);
    if (!data?.panelUsage && !hasAvailable) return;
    setPanelInfo(current => ({ ...current, ...normalizePanelInfo(current), ...(data.panelUsage || {}),
      ...(hasAvailable ? { available: data.available } : {}) }));
  }

  async function changeProject(value) {
    const previous = projectChoice;
    setProjectChoice(value);
    setProjectError('');
    if (!conversationId) return;
    const id = conversationId;
    setSavingProject(true);
    try {
      const saved = await api(conversationPath + '/' + encodeURIComponent(id), 'PATCH', { projectId: projectIdForRequest(value) });
      const savedId = conversationProjectId(saved?.conversation ?? saved) || conversationProjectId({ projectId: value });
      setThread(current => current?.id === id ? { ...current, projectId: savedId || null } : current);
      setConversations(current => current?.map(item => item.id === id ? { ...item, projectId: savedId || null } : item) ?? current);
    } catch (failure) {
      if (currentConversation.current === id) {
        setProjectChoice(previous);
        setProjectError(failure.message);
      }
    } finally {
      setSavingProject(false);
    }
  }

  async function send(event) {
    event.preventDefault();
    if (!sendable || savingProject || sending.current || composing.current) return;
    const text = input.trim();
    sending.current = true;
    setOutgoing(text);
    setSendError('');
    let requestId = null;
    if (!panelOn) {
      requestId = createRequestId();
      setProgress(initialProgress());
      const stream = openProgressStream(requestId, {
        onProgress: data => setProgress(current => applyProgressEvent(current, 'progress', data)),
        onDone: data => setProgress(current => applyProgressEvent(current, 'done', data))
      });
      activeRequest.current = { id: requestId, stream };
    }
    try {
      const result = await api('/chat', 'POST', { message: text, conversationId,
        ...(conversationId ? {} : { projectId: projectIdForRequest(projectChoice) }),
        ...(panelOn ? { mode: 'panel' } : { requestId }) });
      if (isCancelledResponse(200, result)) return;
      if (result.dailyUsage) setUsage(result.dailyUsage);
      if (result.codeReading?.provider) setChatModel(result.codeReading.provider);
      updatePanelInfo(result);
      const id = result.conversationId;
      if (typeof id !== 'string' || !id || (conversationId && conversationId !== id)) {
        throw Error('เซิร์ฟเวอร์ไม่ยืนยันบทสนทนาที่บันทึก');
      }
      setDrafts(current => ({ ...current, [draftKey]: '' }));
      if (id === conversationId) retryThread();
      else setConversationId(id);
      rememberConversation(id);
      refreshConversations();
    } catch (failure) {
      if (failure.data?.dailyUsage) setUsage(failure.data.dailyUsage);
      updatePanelInfo(failure.data);
      if (!isCancelledResponse(failure.status, failure.data)) setSendError(failure.message);
    } finally {
      closeProgress();
      setProgress(null);
      sending.current = false;
      setOutgoing(null);
    }
  }

  function saveCardEdit(key, patch) {
    const edits = readCardEdits();
    const edit = { ...edits[key], ...patch };
    setCardEdits(current => ({ ...current, [key]: edit }));
    try { localStorage.setItem(cardEditsKey, JSON.stringify({ ...edits, [key]: edit })); } catch {}
  }

  async function confirmCard(key, card) {
    if (pendingCards.has(key)) return;
    setPendingCards(current => new Set(current).add(key));
    try {
      const job = await api('/cards', 'POST', cardRequestBody(card, conversationId));
      saveCardEdit(key, { card, job: { id: job.id, title: job.title, status: job.status } });
      onJobCreated?.(job);
    } finally {
      setPendingCards(current => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  function onTabKeyDown(event) {
    const { key } = event;
    let next;
    if (key === 'Home') next = 'chat';
    else if (key === 'End') next = 'tasks';
    else if (key === 'ArrowLeft' || key === 'ArrowRight') next = tab === 'chat' ? 'tasks' : 'chat';
    else return;
    event.preventDefault();
    setTab(next);
    event.currentTarget.querySelector('#chat-tab-' + next)?.focus();
  }

  return <div className="chat-page" data-tab={tab}>
    <div className="filters chat-tabs" role="tablist" aria-label="มุมมองแดชบอร์ด" onKeyDown={onTabKeyDown}>
      {chatTabs.map(([id, label, panel]) => <button key={id} type="button" role="tab" id={'chat-tab-' + id}
        aria-selected={tab === id} aria-controls={panel} tabIndex={tab === id ? 0 : -1}
        onClick={() => setTab(id)}>{label}</button>)}
    </div>
    <section role="tabpanel" id="chat-main" className="chat-main" aria-labelledby="chat-tab-chat">
      <section className="chat-conversations card" aria-labelledby="chat-conversations-title">
        <header className="card-head">
          <h2 id="chat-conversations-title">แชตล่าสุด</h2>
          <button type="button" className="button primary" onClick={() => openConversation(null)} disabled={pending}>
            <Plus size={17} aria-hidden="true" />แชตใหม่
          </button>
        </header>
        {listError ? <div className="chat-load-error">
          <p className="error" role="alert">โหลดรายการบทสนทนาไม่สำเร็จ · {listError}</p>
          <button type="button" className="link" onClick={refreshConversations}>ลองใหม่</button>
        </div> : conversations === null ? <p className="muted" role="status">กำลังโหลดบทสนทนา…</p> :
          !conversations.length ? <p className="muted" role="status">ยังไม่มีบทสนทนาที่บันทึกไว้</p> : null}
        {conversations?.length ? <ul className="chat-conversation-list">
          {conversations.map(item => <li key={item.id}>
            <button className="chat-conversation" type="button" disabled={pending} aria-pressed={item.id === conversationId}
              onClick={() => openConversation(item.id)}>
              <strong>{item.title}</strong>
              <small>{item.messageCount} ข้อความ · {dateTime.format(item.updatedAt)}</small>
            </button>
          </li>)}
        </ul> : null}
      </section>
      <div className="chat-stage">
        <section className="chat-thread card" aria-labelledby="chat-thread-title">
          <div className="chat-thread-head">
            <h2 id="chat-thread-title">{title ?? (conversationId === null ? 'แชตใหม่' : 'ข้อความแชต')}</h2>
            {usage ? <span className={'chat-usage' + (limited ? ' bad-text' : ' muted')} role="status">{usageText(usage)}</span> : null}
          </div>
          <div className="chat-list" ref={listRef} role="log" aria-live="polite" aria-labelledby="chat-thread-title" tabIndex={0}>
            {threadLoading ? <p className="muted" role="status">กำลังโหลดข้อความ…</p> :
              activeThread?.error ? <div className="chat-load-error">
                <p className="error" role="alert">โหลดข้อความไม่สำเร็จ · {activeThread.error}</p>
                <button type="button" className="link" onClick={retryThread}>ลองโหลดข้อความอีกครั้ง</button>
              </div> : !threadReady ? <p className="muted">กดแชตใหม่เพื่อเริ่มบทสนทนา</p> :
              activeThread?.messages?.length ? activeThread.messages.map((message, index) => {
                const key = JSON.stringify([activeThread.id, message.id ?? message.at ?? index, message.role]);
                const saved = { ...message, ...cardEdits[key] };
                const job = saved.job && (jobs?.find(item => item.id === saved.job.id) ?? saved.job);
                const content = message.content ?? message.text;
                return <div key={key} className={'chat-msg ' + message.role}>
                  {message.kind === 'job_update' ? <JobUpdateMessage message={message} jobs={jobs} api={api} openJob={openJob}
                    openJobFix={openJobFix} resumeJob={resumeJob} onJobChanged={onJobCreated} /> :
                  message.panel ? <PanelResult panel={message.panel} /> : <div className="chat-bubble">
                    {message.role === 'user' ? <p className="preline">{content}</p> : <Markdown text={content} />}
                  </div>}
                  {saved.card ? <DraftCard message={{ ...saved, job }} openJob={openJob} pending={pendingCards.has(key)}
                    onEdit={card => saveCardEdit(key, { card })} onConfirm={card => confirmCard(key, card)} /> : null}
                </div>;
              }) : outgoing ? null : <div className="empty">
                <span className="terminal"><Sparkle size={30} aria-hidden="true" /></span>
                <h3>{conversationId ? 'ยังไม่มีข้อความในบทสนทนานี้' : 'เริ่มบทสนทนา'}</h3>
                <p>ถาม Relay หรือขอให้ช่วยร่าง Task Card</p>
              </div>}
            {outgoing ? <>
              <div className="chat-msg user"><div className="chat-bubble"><p className="preline">{outgoing}</p></div></div>
              {progress ? <div className="chat-progress" role="status">
                <span className="pulse" aria-hidden="true" />
                <span className="chat-progress-text">{progressLabel(progress)}</span>
                <button type="button" className="button chat-stop" onClick={stopChat} disabled={stopDisabled}>หยุด</button>
              </div> : <p className="muted" role="status">กำลังรอคำตอบ…</p>}
            </> : null}
          </div>
          <div className="chat-dock">
            <div className="chat-controls-bar">
              <div className="chat-project">
                <label>โปรเจกต์
                  <select value={projectChoice} disabled={pending || savingProject || !threadReady}
                    onChange={event => void changeProject(event.target.value)}>
                    {projectOptions(projects, projectChoice).map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select></label>
                {projectError ? <p role="alert" className="error">บันทึกโปรเจกต์ไม่สำเร็จ · {projectError}</p> : null}
                {codeReadingNotice({ projectId: projectChoice, model: chatModel, panel: panelOn }) ?
                  <p className="chat-project-warning" role="status">{codeReadingNotice({ projectId: projectChoice, model: chatModel, panel: panelOn })}</p> : null}
              </div>
              <div className={'chat-panel-toggle' + (plan.enabled ? '' : ' off')}>
                <label><input type="checkbox" role="switch" className="settings-switch" checked={panelOn} disabled={!plan.enabled || pending}
                  onChange={event => setPanelWanted(event.target.checked)} />ถามหลาย AI</label>
                <p className="chat-panel-note" role="status">{panelCallsText(plan)}</p>
                {panelInfo?.openAi ? <p className="chat-panel-note muted">ChatGPT · {panelInfo.openAi.reason ||
                  (panelInfo.openAi.mode === 'subscription'
                    ? 'ใช้โควตาแพ็กเกจผ่าน Codex' + (panelInfo.openAi.model ? ' · ' + panelInfo.openAi.model : '')
                    : panelInfo.openAi.model)}</p> : null}
              </div>
            </div>
            {sendError ? <p role="alert" className="error chat-send-error">ส่งข้อความไม่สำเร็จ · {sendError}</p> : null}
            <form className="chat-form" onSubmit={send}>
              <textarea aria-label="ข้อความ" rows={2} maxLength={messageLimit} value={input} disabled={limited} autoFocus={shouldFocusDraft(initialDraft, globalThis.matchMedia)}
                readOnly={pending || !threadReady} enterKeyHint="send" placeholder={limited ? 'ถึงเพดานข้อความวันนี้แล้ว' : 'พิมพ์ข้อความ หรือสั่งให้ร่าง Task Card…'}
                onChange={event => {
                  const value = event.target.value;
                  setDrafts(current => ({ ...current, [draftKey]: value }));
                }}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onBlur={() => { composing.current = false; }}
                onKeyDown={event => {
                  if (composing.current || !shouldSendOnEnter(event)) return;
                  if (event.repeat) event.preventDefault();
                  else void send(event);
                }} />
              <button type="submit" className="button primary" disabled={!sendable}>{panelOn ? 'ส่ง (' + plan.calls + ' การเรียก)' : 'ส่ง'}</button>
            </form>
          </div>
        </section>
      </div>
    </section>
    <PendingTasks jobs={jobs} jobsError={jobsError} openJob={openJob} openAllJobs={openAllJobs} />
  </div>;
}
