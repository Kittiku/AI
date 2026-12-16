import path from 'node:path';

const progressKinds = new Set(['thinking', 'read', 'search', 'glob', 'tool']);
const terminalStatuses = new Set(['completed', 'cancelled', 'error']);
const chatToolMessages = new Map([
  ['relay_list_projects', 'กำลังดูรายการโปรเจกต์'],
  ['relay_job_status', 'กำลังดูสถานะงาน'],
  ['relay_job_detail', 'กำลังดูรายละเอียดงาน'],
  ['relay_quota', 'กำลังดูโควตา']
]);

export const isChatRequestId = value =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(value);

export function chatToolProgress(name) {
  const text = chatToolMessages.get(name);
  return text ? { kind: 'tool', text } : null;
}

function shortText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const characters = Array.from(value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim());
  if (characters.length <= maxLength) return characters.join('');
  return characters.slice(0, maxLength - 1).join('') + '…';
}

function slashPath(value) {
  return value.replaceAll('\\', '/')
    .replace(/^\/\/\?\/UNC\//i, '//')
    .replace(/^\/\/\?\/(?=[a-z]:\/)/i, '');
}

const isWindowsPath = value => /^(?:[a-z]:|\/\/)/i.test(value);

function progressPath(value, projectCwd) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const target = slashPath(value);
  const cwd = projectCwd && slashPath(projectCwd);
  const targetStyle = isWindowsPath(target) ? path.win32 : path.posix;
  const basename = targetStyle.basename(target);
  const outside = () => basename === '.' || basename === '..' ? '' : shortText(basename, 160);
  if (!cwd || (isWindowsPath(target) && !isWindowsPath(cwd)) || /^[a-z]:(?!\/)/i.test(target)) return outside();
  const style = isWindowsPath(cwd) ? path.win32 : path.posix;
  const base = style.resolve(cwd);
  const relative = slashPath(style.relative(base, style.resolve(base, target)));
  if (style.isAbsolute(relative) || relative === '..' || relative.startsWith('../')) return outside();
  return shortText(relative || '.', 160);
}

function describeToolUse(block, projectCwd) {
  if (block?.type !== 'tool_use') return null;
  const input = block.input;
  if (block.name === 'Read') {
    const file = progressPath(input?.file_path, projectCwd);
    return { kind: 'read', text: file ? 'กำลังอ่าน ' + file : 'กำลังอ่านไฟล์' };
  }
  if (block.name !== 'Grep' && block.name !== 'Glob') return null;
  const search = block.name === 'Grep';
  const pattern = shortText(input?.pattern, 80);
  const directory = progressPath(input?.path, projectCwd);
  const label = search ? 'กำลังค้นหา' : 'กำลังหาไฟล์';
  const query = pattern ? " '" + pattern + "'" : '';
  const location = directory && directory !== '.' ? ' ใน ' + directory : '';
  return { kind: search ? 'search' : 'glob', text: label + query + location };
}

// A Claude assistant event can contain more than one tool call.
export function claudeToolProgress(event, projectCwd) {
  const blocks = event?.type === 'assistant' ? event.message?.content : [event];
  if (!Array.isArray(blocks)) return [];
  return blocks.map(block => describeToolUse(block, projectCwd)).filter(Boolean);
}

export function createChatProgressRegistry({ ttlMs = 60_000, keepAliveMs = 15_000 } = {}) {
  const requests = new Map();

  function expireLater(entry) {
    entry.expiry = setTimeout(() => {
      requests.delete(entry.requestId);
      for (const listener of entry.listeners) listener.close();
    }, ttlMs).unref();
  }

  function getOrCreate(requestId) {
    let entry = requests.get(requestId);
    if (!entry) {
      entry = { requestId, listeners: new Set(), controller: null, latest: null, done: null, expiry: null };
      requests.set(requestId, entry);
      expireLater(entry);
    }
    return entry;
  }

  function finish(entry, status) {
    if (!entry.controller || entry.done || !terminalStatuses.has(status)) return false;
    entry.done = { requestId: entry.requestId, status };
    if (status === 'cancelled') entry.controller.abort();
    entry.controller = null;
    expireLater(entry);
    for (const listener of entry.listeners) listener.send('done', entry.done);
    return true;
  }

  function start(requestId) {
    if (!isChatRequestId(requestId)) return null;
    const entry = getOrCreate(requestId);
    if (entry.controller || entry.done) return null;
    clearTimeout(entry.expiry);
    entry.controller = new AbortController();
    return {
      signal: entry.controller.signal,
      publish(progress) {
        if (entry.done || typeof progress?.text !== 'string' || !progressKinds.has(progress.kind)) return;
        const { text, kind } = progress;
        entry.latest = { requestId, text, kind, ts: Date.now() };
        for (const listener of entry.listeners) listener.send('progress', entry.latest);
      },
      finish: (status = 'completed') => finish(entry, status)
    };
  }

  function cancel(requestId) {
    const entry = requests.get(requestId);
    return entry ? finish(entry, 'cancelled') : false;
  }

  // Subscribe with an HTTP response. Only cancel() or finish('cancelled') aborts the chat.
  function subscribe(requestId, res) {
    if (!isChatRequestId(requestId) || res.destroyed || res.writableEnded) return false;
    const entry = getOrCreate(requestId);
    let heartbeat;
    const detach = () => {
      clearInterval(heartbeat);
      entry.listeners.delete(listener);
      res.off('close', detach);
      res.off('error', detach);
    };
    const close = () => {
      detach();
      if (!res.destroyed && !res.writableEnded) {
        try { res.end(); } catch {}
      }
    };
    const write = chunk => {
      if (res.destroyed || res.writableEnded) return detach();
      try { res.write(chunk); } catch { close(); }
    };
    const listener = {
      close,
      send(event, data) {
        write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
        if (event === 'done') close();
      }
    };
    entry.listeners.add(listener);
    res.once('close', detach);
    res.once('error', detach);
    heartbeat = setInterval(() => write(': keep-alive\n\n'), keepAliveMs).unref();
    try {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();
    } catch {
      close();
      return true;
    }
    if (entry.latest) listener.send('progress', entry.latest);
    if (entry.done) listener.send('done', entry.done);
    return true;
  }

  return { start, cancel, subscribe };
}
