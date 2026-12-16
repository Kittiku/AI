import { useCallback, useEffect, useRef, useState } from 'react';
import { CodeXml, Orbit, Sparkle, Terminal } from 'lucide-react';
import { statusLabels } from './jobBadge.js';
import { activeStatuses } from './overviewHelpers.js';

export const providers = {
  claudecode: { name: 'Claude Code', company: 'Anthropic', icon: Terminal },
  gemini: { name: 'Gemini', company: 'Google', icon: Sparkle },
  codex: { name: 'Codex', company: 'OpenAI', icon: CodeXml },
  antigravity: { name: 'Antigravity', company: 'Google', icon: Orbit }
};

export const jobTypes = { feature: 'ฟีเจอร์ใหม่ (Backend + Frontend)', bugfix: 'แก้ bug (AI ตัวเดียว)', refactor: 'ปรับโครงสร้างโค้ด (AI ตัวเดียว)', docs: 'เอกสาร (AI ตัวเดียว)', other: 'อื่นๆ (Backend + Frontend)' };
export const stageName = (job, key) => job.single && key === 'backend' ? 'ลงมือทำ' : stageNames[key];
export const roleNames = { plan: 'วางแผน', backend: 'Backend', frontend: 'Frontend', review: 'รีวิว' };
export const factorLabels = { fit: 'เหมาะกับขั้น', quota: 'โควตา', success: 'อัตราสำเร็จ', speed: 'ความเร็ว', cost: 'ต้นทุน' };
export const profileNames = { balanced: 'สมดุล', fast: 'เร็วที่สุด', cheap: 'ประหยัดที่สุด' };
export const stageNames = { plan: 'วางแผน', backend: 'Backend', frontend: 'Frontend', checks: 'ทดสอบ', review: 'รีวิว' };
export const stageStatus = { pending: 'รอ', running: 'กำลังทำ', done: 'เสร็จ', warning: 'ตรวจเพิ่ม', failed: 'ล้มเหลว', cancelled: 'หยุด', waiting: 'รอโควตา', retrying: 'กำลังลองใหม่' };
export const busyStatuses = new Set(['queued', ...activeStatuses]);
const clock = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit' });
const calendar = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'medium', timeStyle: 'short' });
export const time = date => clock.format(date);
export const dateTime = date => calendar.format(date);

export function duration(ms) {
  if (!(ms >= 0)) return '';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return seconds + ' วิ';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + ' นาที ' + (seconds % 60) + ' วิ';
  return Math.floor(minutes / 60) + ' ชม. ' + (minutes % 60) + ' นาที';
}
export const jobDuration = job => job.startedAt ? duration((job.finishedAt || Date.now()) - job.startedAt) : '';
export const formatOverviewJobTime = job => Number.isFinite(job.createdAt) ?
  dateTime(job.createdAt) + (job.startedAt ? ' · ' + jobDuration(job) : '') : '';
export const repoName = repo => repo.split(/[\\/]/).filter(Boolean).at(-1) || repo;
export const samePath = (a, b) => Boolean(a && b) && a.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() === b.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
export const providerName = id => id === 'reused' ? 'ใช้ของเดิม' : providers[id]?.name || id;
export const quote = value => '"' + value.replaceAll('"', '\\"') + '"';

export function readStorage(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
export function writeStorage(key, value) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

export async function api(url, method = 'GET', body, options) {
  const response = await fetch('/api' + url, method === 'GET' ? options : {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {})
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error(result.error || 'เชื่อมต่อเซิร์ฟเวอร์ไม่สำเร็จ'), { data: result, status: response.status });
  return result;
}

export const readState = signal => api('/state', 'GET', undefined, { signal, cache: 'no-store' });

export const monitorStageNames = {
  ...stageNames, prepare: 'เตรียมงาน', integrate: 'รวมงาน', delivery: 'ส่งมอบ', merge: 'Merge', rebase: 'รีเบส'
};

export const sameApproval = (first, second) => Number.isFinite(first?.requestedAt) &&
  first.kind === second?.kind && first.requestedAt === second?.requestedAt;
export const workKeys = new Set(['backend', 'frontend']);
const monitorClock = new Intl.DateTimeFormat('th-TH', {
  timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', second: '2-digit'
});
export const monitorTime = at => monitorClock.format(at);

function isMonitorJob(value) {
  return Boolean(value?.id && Array.isArray(value.stages) && Array.isArray(value.activities));
}

export const activeJobId = entry => typeof entry === 'string' ? entry : entry?.id ?? entry?.jobId;

export function activeMonitorJobs(snapshot) {
  if (!Array.isArray(snapshot?.activeJobs)) return isMonitorJob(snapshot?.activeJob) ? [snapshot.activeJob] : [];
  const legacy = snapshot.activeJob;
  return snapshot.activeJobs.map(entry => isMonitorJob(entry) ? entry :
    activeJobId(entry) === legacy?.id ? legacy : null).filter(isMonitorJob);
}

function isMonitorSnapshot(value) {
  return Number.isFinite(value?.updatedAt) && Number.isInteger(value.queuedCount) &&
    (value.lastFinishedJob == null || Boolean(value.lastFinishedJob.id)) &&
    (Array.isArray(value.activeJobs) || value.activeJob === null || isMonitorJob(value.activeJob));
}

export function useSavedJobMonitor(id, isLive, status, isStale) {
  const [savedJob, setSavedJob] = useState(undefined);
  useEffect(() => {
    if (isLive) {
      setSavedJob(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    api('/jobs/' + encodeURIComponent(id) + '/monitor', 'GET', undefined, { signal, cache: 'no-store' }).then(result => {
      if (!signal.aborted) setSavedJob(isMonitorJob(result) && result.id === id ? result : null);
    }, () => {
      if (!signal.aborted) setSavedJob(previous => previous ?? null);
    });
    return () => controller.abort();
  }, [id, isLive, status, isStale]);
  return savedJob;
}

function useMonitor(paused, epoch, onSnapshot) {
  const [monitor, setMonitor] = useState({ snapshot: null, receivedAt: null, connection: 'connecting' });
  useEffect(() => {
    if (paused) {
      setMonitor(previous => ({ ...previous, connection: 'stale' }));
      return;
    }
    setMonitor({ snapshot: null, receivedAt: null, connection: 'connecting' });
    const silenceLimit = 25_000;
    const pollInterval = 2200;
    let disposed = false;
    let stream;
    let watchdog;
    let reconnectTimer;
    let pollTimer;
    let request;
    let live = false;
    let latestUpdatedAt = -Infinity;

    function applySnapshot(snapshot, connection) {
      latestUpdatedAt = snapshot.updatedAt;
      setMonitor({ snapshot, receivedAt: Date.now(), connection });
      onSnapshot(snapshot, epoch);
    }

    function stopPolling() {
      clearInterval(pollTimer);
      pollTimer = undefined;
      request?.abort();
      request = undefined;
    }

    async function poll() {
      if (request) return;
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await fetch('/api/monitor', { signal: controller.signal, cache: 'no-store' });
        if (!response.ok) throw Error('Monitor unavailable');
        const snapshot = await response.json();
        if (!isMonitorSnapshot(snapshot)) throw Error('Invalid monitor snapshot');
        if (request !== controller || controller.signal.aborted) return;
        // A fresh, uncached poll can establish a lower baseline after a server restart.
        // Reopen the stream so frames from the previous connection cannot cross that baseline.
        if (snapshot.updatedAt < latestUpdatedAt && stream) {
          stream.close();
          stream = undefined;
          clearTimeout(watchdog);
          reconnectTimer = setTimeout(connect, 0);
        }
        applySnapshot(snapshot, 'polling');
      } catch {
        if (request === controller) setMonitor(previous => ({ ...previous, connection: 'stale' }));
      } finally {
        clearTimeout(timeout);
        if (request === controller) request = undefined;
      }
    }

    function fallBack() {
      clearTimeout(watchdog);
      stream?.close();
      stream = undefined;
      live = false;
      setMonitor(previous => previous.connection === 'stale' || !previous.snapshot
        ? previous : { ...previous, connection: 'polling' });
      if (pollTimer === undefined) {
        pollTimer = setInterval(poll, pollInterval);
        void poll();
      }
      if (typeof EventSource === 'function') reconnectTimer = setTimeout(connect, pollInterval);
    }

    function watchStream() {
      clearTimeout(watchdog);
      watchdog = setTimeout(fallBack, silenceLimit);
    }

    function connect() {
      const source = new EventSource('/api/monitor/events');
      stream = source;
      watchStream();
      source.addEventListener('snapshot', event => {
        if (disposed || stream !== source) return;
        let snapshot;
        try { snapshot = JSON.parse(event.data); } catch { return; }
        if (!isMonitorSnapshot(snapshot) || snapshot.updatedAt < latestUpdatedAt) return;
        live = true;
        stopPolling();
        watchStream();
        applySnapshot(snapshot, 'live');
      });
      source.addEventListener('heartbeat', () => {
        if (stream === source && live) watchStream();
      });
      source.addEventListener('error', () => {
        if (stream === source) fallBack();
      });
    }

    if (typeof EventSource === 'function') connect();
    else fallBack();
    return () => {
      disposed = true;
      stream?.close();
      stream = undefined;
      clearTimeout(watchdog);
      clearTimeout(reconnectTimer);
      stopPolling();
    };
  }, [paused, epoch, onSnapshot]);
  return monitor;
}

export const restartUnconfirmedMessage = 'Relay ยังไม่ได้ยืนยันคำขอรีสตาร์ท';

export function useRelayConnection() {
  const [data, setData] = useState(null);
  const [networkError, setNetworkError] = useState('');
  const [restart, setRestart] = useState(null);
  const [phase, setPhase] = useState(null);
  const [monitorEpoch, setMonitorEpoch] = useState(0);
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState('');
  const [restartUnconfirmed, setRestartUnconfirmed] = useState(false);
  const session = useRef(null);
  const onSnapshot = useCallback((snapshot, epoch) => session.current?.receiveSnapshot(snapshot, epoch), []);
  const monitor = useMonitor(phase === 'reconnecting' || phase === 'timeout', monitorEpoch, onSnapshot);
  const approvalKey = JSON.stringify(activeMonitorJobs(monitor.snapshot).filter(job => job.approval)
    .map(({ id, approval }) => [id, approval.kind, approval.requestedAt]).sort());

  useEffect(() => {
    const checkInterval = 800;
    const checkTimeout = 2500;
    const reconnectTimeout = 20_000;
    let server;
    let currentRestart;
    let restartVersion = 0;
    let restartAt = -Infinity;
    let epoch = 0;
    let recovery;
    let timedOut = false;
    let stateRequest;
    let stateTimer;
    let actionPending = false;
    let disposed = false;

    function stopStatePoll() {
      clearTimeout(stateTimer);
      stateRequest?.abort();
      stateRequest = undefined;
    }

    function stopRecovery() {
      clearTimeout(recovery?.timer);
      recovery?.request?.abort();
      recovery = undefined;
    }

    function reopenMonitor(nextPhase) {
      timedOut = false;
      setPhase(nextPhase);
      setMonitorEpoch(++epoch);
    }

    function receiveRestart(next, version = restartVersion, snapshotAt) {
      if (!next) return;
      const updatedAt = next.updatedAt ?? -Infinity;
      // A state request or action response can arrive after a newer monitor snapshot.
      if ((next.updatedAt != null && updatedAt < restartAt) ||
          (next.updatedAt == null && snapshotAt <= restartAt) ||
          (version !== restartVersion && updatedAt <= restartAt)) return;
      if (next.status !== 'idle') setRestartUnconfirmed(false);
      if (currentRestart && ['status', 'updatedAt', 'busyCount', 'error'].every(key => currentRestart[key] === next[key])) return;
      if (next.status !== currentRestart?.status) setRequestError('');
      currentRestart = next;
      if (next.status !== 'idle') setPhase(previous => previous === 'connected' ? null : previous);
      restartAt = Math.max(restartAt, updatedAt);
      restartVersion++;
      setRestart(next);
      if (next.status === 'restarting' && !timedOut) startRecovery();
    }

    function receiveSnapshot(snapshot, snapshotEpoch) {
      if (snapshotEpoch !== epoch || recovery || timedOut) return;
      receiveRestart(snapshot.restart, restartVersion, snapshot.updatedAt);
    }

    function receiveState(next, version, recovered = false) {
      const newBoot = server?.bootId && next.server?.bootId && server.bootId !== next.server.bootId;
      const reachableAfterTimeout = timedOut && next.server?.bootId && next.restart?.status !== 'restarting';
      if (newBoot) {
        setRestartUnconfirmed(false);
        currentRestart = null;
        restartAt = -Infinity;
        restartVersion++;
        setRestart(null);
      }
      if (newBoot || recovered || reachableAfterTimeout) {
        setRequestError('');
        reopenMonitor(next.restart?.status === 'idle' ? 'connected' : null);
      }
      server = next.server ?? server;
      setData(next);
      setNetworkError('');
      receiveRestart(next.restart, newBoot || recovered ? restartVersion : version);
    }

    async function pollState() {
      if (recovery) return;
      stopStatePoll();
      const controller = new AbortController();
      stateRequest = controller;
      const version = restartVersion;
      try {
        const next = await readState(controller.signal);
        if (!controller.signal.aborted) receiveState(next, version);
      } catch (error) {
        if (controller.signal.aborted) return;
        setNetworkError(error.message);
        if (server?.bootId && !timedOut) startRecovery(true);
      }
      if (!controller.signal.aborted) stateTimer = setTimeout(pollState, 2200);
    }

    function startRecovery(connectionLost = false) {
      if (recovery || disposed) return;
      stopStatePoll();
      timedOut = false;
      setPhase('reconnecting');
      const attempt = recovery = {
        bootId: server?.bootId, connectionLost, deadline: performance.now() + reconnectTimeout
      };
      void checkHealth(attempt);
    }

    function expireRecovery() {
      stopRecovery();
      timedOut = true;
      setPhase('timeout');
      void pollState();
    }

    async function checkHealth(attempt) {
      const started = performance.now();
      const remaining = attempt.deadline - started;
      if (remaining <= 0) {
        expireRecovery();
        return;
      }
      const canReconnect = (bootId, status) => Boolean(attempt.bootId && bootId !== attempt.bootId) ||
        (status !== 'restarting' && (attempt.connectionLost || !attempt.bootId));
      const controller = new AbortController();
      attempt.request = controller;
      const timer = setTimeout(() => controller.abort(), Math.min(checkTimeout, remaining));
      try {
        const health = await api('/health', 'GET', undefined, { signal: controller.signal, cache: 'no-store' });
        if (recovery !== attempt || controller.signal.aborted) return;
        if (!health?.ok || typeof health.bootId !== 'string' || !health.bootId || !health.restart) throw Error('Invalid Relay health');
        const sameBoot = !attempt.bootId || health.bootId === attempt.bootId;
        if (sameBoot && health.restart.status === 'failed') {
          receiveRestart(health.restart);
          stopRecovery();
          setNetworkError('');
          reopenMonitor(null);
          void pollState();
          return;
        }
        if (canReconnect(health.bootId, health.restart.status)) {
          const next = await readState(controller.signal);
          if (recovery !== attempt || controller.signal.aborted) return;
          const nextBootId = next.server?.bootId;
          if (nextBootId && canReconnect(nextBootId, next.restart?.status)) {
            stopRecovery();
            receiveState(next, restartVersion, true);
            if (!recovery) stateTimer = setTimeout(pollState, 2200);
            return;
          }
        }
        attempt.bootId ??= health.bootId;
      } catch {
        if (recovery === attempt) attempt.connectionLost = true;
      } finally {
        clearTimeout(timer);
        attempt.request = undefined;
        if (recovery === attempt) {
          const now = performance.now();
          attempt.timer = setTimeout(() => { void checkHealth(attempt); },
            Math.max(0, Math.min(checkInterval - (now - started), attempt.deadline - now)));
        }
      }
    }

    async function changeRestart(cancel, jobId) {
      if (actionPending || recovery || timedOut) return;
      actionPending = true;
      setPending(true);
      setRequestError('');
      setRestartUnconfirmed(false);
      const version = restartVersion;
      const requestEpoch = epoch;
      function receiveAction(result) {
        if (requestEpoch !== epoch || disposed) return;
        if (server?.bootId && result.server?.bootId && server.bootId !== result.server.bootId) {
          void pollState();
          return;
        }
        server ??= result.server;
        receiveRestart(result.restart, version);
      }
      try {
        receiveAction(cancel ? await api('/system/restart/cancel', 'POST') :
          await api('/system/restart', 'POST', { jobId }));
      } catch (error) {
        if (disposed || epoch !== requestEpoch) return;
        if (error.data?.restart) receiveAction(error.data);
        if (!cancel && !error.status) {
          setRestartUnconfirmed(true);
          startRecovery(true);
        } else if (!error.data?.restart?.error) {
          setRequestError(error.message);
        }
      } finally {
        actionPending = false;
        if (!disposed) setPending(false);
      }
    }

    function updateManualChecks({ id, manualChecks }) {
      setData(previous => previous && {
        ...previous,
        jobs: previous.jobs.map(job => job.id === id ? { ...job, manualChecks } : job)
      });
      // Refresh after saving so any in-flight poll cannot restore an older set of checks.
      void pollState();
    }

    async function acknowledgeJob(id) {
      const { acknowledgedAt, round, finishedAt } = await api('/jobs/' + encodeURIComponent(id) + '/acknowledge', 'POST');
      if (disposed) return;
      setData(previous => previous && {
        ...previous,
        jobs: previous.jobs.map(job => job.id === id && job.status === 'needs_review' && job.merged &&
          job.round === round && job.finishedAt === finishedAt ? { ...job, acknowledgedAt } : job)
      });
      // Replace any in-flight poll that may still have the job before acknowledgement.
      void pollState();
    }

    function updateSettings(settings) {
      setData(previous => previous && { ...previous, settings });
      void pollState();
    }

    session.current = {
      pollState, receiveSnapshot, changeRestart, updateManualChecks, acknowledgeJob, updateSettings,
      retry: () => { setRequestError(''); startRecovery(true); }
    };
    return () => {
      disposed = true;
      session.current = null;
      stopStatePoll();
      stopRecovery();
    };
  }, []);

  useEffect(() => { void session.current?.pollState(); }, [approvalKey]);
  return {
    data, setData, networkError, setNetworkError, monitor,
    onSettingsUpdated: settings => session.current?.updateSettings(settings),
    onAcceptanceUpdated: result => session.current?.updateManualChecks(result),
    acknowledgeJob: id => session.current?.acknowledgeJob(id),
    relayRestart: {
      restart, phase, pending, requestError, restartUnconfirmed,
      changeRestart: (cancel, jobId) => session.current?.changeRestart(cancel, jobId),
      retry: () => session.current?.retry(),
      dismiss: () => setPhase(null)
    }
  };
}

export function restartWaitingMessage(busyCount) {
  return busyCount > 0
    ? 'รอให้งานค้างเสร็จก่อนรีสตาร์ท (' + busyCount + ' งาน)'
    : 'รอให้การดำเนินการปัจจุบันเสร็จก่อนรีสตาร์ท';
}

export function monitorStageStatus(stage) {
  if (stage.status === 'waiting') {
    return stage.action === 'wait_approval' ? 'รออนุมัติ' : stage.action === 'wait_quota' ? 'รอโควตา' : 'กำลังรอ';
  }
  if (stage.status === 'skipped') return stage.key === 'checks' ? 'ข้ามการทดสอบ' : stage.note ? 'ข้าม · ' + stage.note : 'ข้ามขั้นนี้';
  return stageStatus[stage.status] || 'ยังไม่มีข้อมูล';
}

export function queueStage(job, active) {
  const name = key => stageName(job, key) || monitorStageNames[key];
  const current = name(active?.stage ?? active?.currentStage);
  if (current) return current;
  const entries = active?.stages ?? job.stages ?? {};
  const stages = Array.isArray(entries) ? entries : Object.entries(entries).map(([key, stage]) => ({ key, ...stage }));
  const labels = stages.filter(stage => ['running', 'waiting', 'retrying'].includes(stage.status) && name(stage.key))
    .map(stage => name(stage.key) + (stage.status === 'running' ? '' : ' · ' + monitorStageStatus(stage)));
  return labels.join(' / ') || name(job.stage);
}

export const updateRoutes = (routes, role, index, value) => ({ ...routes, [role]: routes[role].map((item, i) => i === index ? value : item) });
export const hasDuplicate = routes => Object.values(routes).some(route => route[0] === route[1]);

export const complexityNames = { simple: 'ง่าย ทำรวดเดียว', medium: 'กลาง แบ่งงานย่อย', hard: 'ยาก แบ่งงานย่อยมากขึ้น' };

export const tokens = value => value == null ? '–' : value >= 10_000 ? Math.round(value / 1000).toLocaleString() + 'k' : value.toLocaleString();
export const usd = value => value == null ? '–' : '$' + value.toFixed(value < 0.1 ? 4 : 2);

export function useJobAlerts(jobs) {
  const previous = useRef(null);
  const [unseen, setUnseen] = useState(0);
  useEffect(() => {
    if (!jobs) return;
    const statuses = Object.fromEntries(jobs.map(job => [job.id, job.status]));
    if (previous.current) {
      for (const job of jobs) {
        const before = previous.current[job.id];
        const asks = job.status === 'waiting_approval' && before !== 'waiting_approval';
        if (before && ((busyStatuses.has(before) && !busyStatuses.has(job.status)) || asks)) {
          if (document.hidden) setUnseen(count => count + 1);
          if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
            try { new Notification('Relay · ' + statusLabels[job.status], { body: job.title, icon: '/relay.svg' }); } catch {}
          }
        }
      }
    }
    previous.current = statuses;
  }, [jobs]);
  useEffect(() => {
    const seen = () => { if (!document.hidden) setUnseen(0); };
    document.addEventListener('visibilitychange', seen);
    window.addEventListener('focus', seen);
    return () => { document.removeEventListener('visibilitychange', seen); window.removeEventListener('focus', seen); };
  }, []);
  const running = jobs?.filter(job => job.status === 'running' || job.status === 'stopping').length || 0;
  const waiting = jobs?.filter(job => job.status === 'waiting_approval').length || 0;
  useEffect(() => {
    document.title = (waiting ? '(❗ ' + waiting + ') ' : unseen ? '(✓ ' + unseen + ') ' : running ? '(⏳) ' : '') + 'Relay';
  }, [unseen, running, waiting]);
}

export function isEditableTarget(node) {
  const element = node?.nodeType === 1 ? node : node?.parentElement;
  if (!element) return false;
  if (element.isContentEditable || element.closest?.('input, textarea, select')) return true;
  const editable = element.closest?.('[contenteditable]');
  return Boolean(editable && editable.getAttribute('contenteditable')?.toLowerCase() !== 'false');
}
