import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  chatToolProgress, claudeToolProgress, createChatProgressRegistry, isChatRequestId
} from '../server/chatProgress.js';

const toolUse = (name, input) => ({ type: 'tool_use', id: 'tool-id', name, input });
const assistant = (...content) => ({ type: 'assistant', message: { content } });

test('reports each Claude read tool with only its project-relative path and search pattern', () => {
  const secret = 'private file contents';
  assert.deepEqual(claudeToolProgress(assistant(
    { type: 'text', text: secret },
    toolUse('Read', { file_path: '/work/project/relay/server/calls.js', content: secret }),
    toolUse('Grep', { path: './relay/server', pattern: 'chatTools', output: secret }),
    toolUse('Glob', { path: '/work/project/relay/test', pattern: '*.test.js', matches: [secret] }),
    toolUse('Bash', { command: secret }),
    { type: 'tool_result', content: secret }
  ), '/work/project'), [
    { kind: 'read', text: 'กำลังอ่าน relay/server/calls.js' },
    { kind: 'search', text: "กำลังค้นหา 'chatTools' ใน relay/server" },
    { kind: 'glob', text: "กำลังหาไฟล์ '*.test.js' ใน relay/test" }
  ]);
  assert.deepEqual(claudeToolProgress({ type: 'user', message: { content: [{ type: 'tool_result', content: secret }] } }), []);
  assert.deepEqual(claudeToolProgress({ type: 'result', result: secret }), []);
  assert.deepEqual(claudeToolProgress({ type: 'assistant', message: { content: secret } }), []);
});

test('handles Windows paths regardless of the host OS', () => {
  assert.deepEqual(claudeToolProgress(assistant(
    toolUse('Read', { file_path: 'c:\\WORK\\project\\src\\app.js' }),
    toolUse('Grep', { path: 'C:/Work/Project/src/lib', pattern: 'chatTools' }),
    toolUse('Glob', { path: '.\\relay\\test', pattern: '*.test.js' })
  ), 'C:\\Work\\Project'), [
    { kind: 'read', text: 'กำลังอ่าน src/app.js' },
    { kind: 'search', text: "กำลังค้นหา 'chatTools' ใน src/lib" },
    { kind: 'glob', text: "กำลังหาไฟล์ '*.test.js' ใน relay/test" }
  ]);
  assert.deepEqual(claudeToolProgress(
    toolUse('Read', { file_path: '\\\\?\\UNC\\host\\share\\project\\src\\app.js' }),
    '\\\\host\\share\\project'
  ), [{ kind: 'read', text: 'กำลังอ่าน src/app.js' }]);
});

test('reduces paths outside the project to their basename', () => {
  assert.deepEqual(claudeToolProgress(assistant(
    toolUse('Read', { file_path: '/work/project-copy/private/notes.md' }),
    toolUse('Grep', { path: '../outside/private/documents', pattern: 'test' }),
    toolUse('Glob', { path: '/other/hidden/specs', pattern: '*.test.js' })
  ), '/work/project'), [
    { kind: 'read', text: 'กำลังอ่าน notes.md' },
    { kind: 'search', text: "กำลังค้นหา 'test' ใน documents" },
    { kind: 'glob', text: "กำลังหาไฟล์ '*.test.js' ใน specs" }
  ]);
  assert.deepEqual(claudeToolProgress(assistant(
    toolUse('Read', { file_path: 'D:\\another\\project\\private\\app.js' }),
    toolUse('Grep', { path: '..\\private\\configs', pattern: 'name' }),
    toolUse('Glob', { path: '\\\\host\\share\\private\\specs', pattern: '*.js' })
  ), 'C:\\work\\project'), [
    { kind: 'read', text: 'กำลังอ่าน app.js' },
    { kind: 'search', text: "กำลังค้นหา 'name' ใน configs" },
    { kind: 'glob', text: "กำลังหาไฟล์ '*.js' ใน specs" }
  ]);
  assert.deepEqual(claudeToolProgress(toolUse('Read', { file_path: '/home/private/notes.md' })), [
    { kind: 'read', text: 'กำลังอ่าน notes.md' }
  ]);
});

test('keeps progress text short and handles absent tool inputs', () => {
  assert.deepEqual(claudeToolProgress(assistant(
    toolUse('Read', { file_path: 10, content: 'private' }),
    toolUse('Grep', { path: '/work/project', pattern: 'chatTools' }),
    toolUse('Glob', { pattern: 'a'.repeat(150) + '\nend' })
  ), '/work/project'), [
    { kind: 'read', text: 'กำลังอ่านไฟล์' },
    { kind: 'search', text: "กำลังค้นหา 'chatTools'" },
    { kind: 'glob', text: "กำลังหาไฟล์ '" + 'a'.repeat(79) + "…'" }
  ]);
});

test('describes the supported Relay chat tools in Thai', () => {
  for (const [name, text] of [
    ['relay_list_projects', 'กำลังดูรายการโปรเจกต์'],
    ['relay_job_status', 'กำลังดูสถานะงาน'],
    ['relay_job_detail', 'กำลังดูรายละเอียดงาน'],
    ['relay_quota', 'กำลังดูโควตา']
  ]) assert.deepEqual(chatToolProgress(name), { kind: 'tool', text });
  assert.equal(chatToolProgress('relay_cancel_job'), null);
  assert.equal(chatToolProgress('constructor'), null);
});

class SseResponse extends EventEmitter {
  headers = {};
  chunks = [];
  flushed = false;
  writableEnded = false;
  destroyed = false;

  setHeader(name, value) { this.headers[name] = value; }
  flushHeaders() { this.flushed = true; }
  write(chunk) { this.chunks.push(chunk); }
  end() { this.writableEnded = true; }
  disconnect() {
    this.destroyed = true;
    this.emit('close');
  }

  events() {
    return this.chunks.filter(chunk => chunk.startsWith('event: ')).map(chunk => {
      const [event, data] = chunk.trimEnd().split('\n');
      return [event.slice('event: '.length), JSON.parse(data.slice('data: '.length))];
    });
  }
}

const requestId = 'chat_1234';
const thinking = { kind: 'thinking', text: 'กำลังคิด…' };

test('streams live progress before and after start, then closes on done', () => {
  const registry = createChatProgressRegistry();
  const early = new SseResponse();
  assert.equal(registry.subscribe(requestId, early), true);
  assert.deepEqual(early.headers, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive'
  });
  assert.equal(early.flushed, true);
  assert.equal(registry.cancel(requestId), false);
  const request = registry.start(requestId);
  assert.equal(registry.start(requestId), null);
  request.publish(thinking);
  request.publish({ ...chatToolProgress('relay_job_status'), output: 'private' });
  const late = new SseResponse();
  registry.subscribe(requestId, late);
  const [[firstEvent, firstData], latest] = early.events();
  assert.equal(firstEvent, 'progress');
  assert.equal(Number.isInteger(firstData.ts), true);
  assert.deepEqual(firstData, { requestId, ...thinking, ts: firstData.ts });
  assert.deepEqual(latest, [
    'progress', { requestId, ...chatToolProgress('relay_job_status'), ts: latest[1].ts }
  ]);
  assert.deepEqual(late.events(), [latest]);

  assert.equal(request.finish(), true);
  const done = ['done', { requestId, status: 'completed' }];
  assert.deepEqual(late.events(), [latest, done]);
  assert.deepEqual(early.events().at(-1), done);
  assert.equal(early.writableEnded, true);
  assert.equal(late.writableEnded, true);
  assert.equal(registry.cancel(requestId), false);
  assert.equal(request.signal.aborted, false);
  request.publish(thinking);

  const replay = new SseResponse();
  registry.subscribe(requestId, replay);
  assert.deepEqual(replay.events(), [latest, done]);
  assert.equal(replay.writableEnded, true);
});

test('removes a disconnected SSE listener while the request keeps running', async () => {
  const registry = createChatProgressRegistry({ keepAliveMs: 5 });
  const request = registry.start(requestId);
  const disconnected = new SseResponse();
  const connected = new SseResponse();
  registry.subscribe(requestId, disconnected);
  registry.subscribe(requestId, connected);
  request.publish(thinking);
  await delay(20);
  assert.ok(disconnected.chunks.includes(': keep-alive\n\n'));
  disconnected.disconnect();
  const written = disconnected.chunks.length;
  assert.equal(disconnected.listenerCount('close'), 0);
  assert.equal(disconnected.listenerCount('error'), 0);
  assert.equal(request.signal.aborted, false);
  request.publish(chatToolProgress('relay_job_detail'));
  request.finish();
  await delay(10);
  assert.equal(disconnected.chunks.length, written);
  assert.equal(disconnected.writableEnded, false);
  assert.equal(request.signal.aborted, false);
  assert.deepEqual(connected.events().map(([event]) => event), ['progress', 'progress', 'done']);
});

test('cancels an active request once and closes SSE with the cancelled status', () => {
  const registry = createChatProgressRegistry();
  const request = registry.start(requestId);
  const response = new SseResponse();
  registry.subscribe(requestId, response);
  assert.equal(registry.cancel(requestId), true);
  assert.equal(request.signal.aborted, true);
  assert.deepEqual(response.events(), [['done', { requestId, status: 'cancelled' }]]);
  assert.equal(response.writableEnded, true);
  assert.equal(registry.cancel(requestId), false);
  assert.equal(request.finish('error'), false);
});

test('expires waiting listeners and terminal state without expiring a running request', async () => {
  const registry = createChatProgressRegistry({ ttlMs: 10 });
  const waiting = new SseResponse();
  registry.subscribe('waiting-id', waiting);
  const running = registry.start(requestId);
  const finished = registry.start('finished-id');
  finished.publish(thinking);
  finished.finish('error');
  await delay(30);

  assert.equal(waiting.writableEnded, true);
  assert.equal(waiting.listenerCount('close'), 0);
  assert.equal(registry.start(requestId), null);
  assert.equal(running.signal.aborted, false);
  const replay = new SseResponse();
  registry.subscribe('finished-id', replay);
  assert.deepEqual(replay.events(), []);
  assert.ok(registry.start('finished-id'));
  assert.ok(registry.start('waiting-id'));
  running.finish();
  replay.disconnect();
});

test('accepts only URL-safe request IDs between 8 and 128 characters', () => {
  const registry = createChatProgressRegistry();
  assert.equal(isChatRequestId('a'.repeat(128)), true);
  assert.equal(isChatRequestId(requestId), true);
  for (const invalid of ['short', 'a'.repeat(129), 'chat/1234', 'chat_1234\n', null, 12345678]) {
    assert.equal(isChatRequestId(invalid), false);
    assert.equal(registry.start(invalid), null);
    assert.equal(registry.subscribe(invalid, new SseResponse()), false);
    assert.equal(registry.cancel(invalid), false);
  }
});
