import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Each copy freezes the Gemini mode and environment at module load.
for (const name of ['GOOGLE_API_KEY', 'RELAY_GEMINI_CLI_MODEL', 'RELAY_GEMINI_MODEL', 'RELAY_CLAUDE_CODE_MODEL', 'RELAY_CODEX_MODEL']) {
  delete process.env[name];
}
process.env.RELAY_AGY_BIN = path.join(tmpdir(), 'relay-test-missing-agy.exe');
process.env.RELAY_GEMINI_BIN = path.join(tmpdir(), 'relay-test-missing-gemini.exe');
process.env.RELAY_GEMINI_MODE = 'api';
process.env.GEMINI_API_KEY = 'test-key';
const api = await import('../server/providers.js?mode=api');
delete process.env.GEMINI_API_KEY;
process.env.RELAY_GEMINI_MODE = 'agy';
const cli = await import('../server/providers.js?mode=cli');
// Let the start-up connection check (which fails: the binaries do not exist) finish before faking processes.
await cli.refreshGemini();

const { fitGeminiCliInput, geminiCliEncoder, reviewSchema } = api;

test('context limit is shared: 88,000 bytes for the Gemini CLI only', () => {
  assert.equal(api.GEMINI_CLI_CONTEXT_LIMIT, 88_000);
  assert.equal(cli.contextLimit('gemini'), 88_000);
  assert.equal(cli.contextLimit('claudecode'), Infinity);
  assert.equal(cli.contextLimit('codex'), Infinity);
  assert.equal(api.contextLimit('gemini'), Infinity);
  assert.equal(cli.exceedsContext('gemini', 88_001), true);
  assert.equal(cli.exceedsContext('gemini', 88_000), false);
  assert.equal(cli.exceedsContext('claudecode', 10_000_000), false);
});
const thai = 'ข้อความภาษาไทยสำหรับทดสอบ';
const prompt = 'คำสั่งของงาน: แก้ไฟล์ตามแผน\nUSER TASK\nทดสอบ';
const bytes = text => Buffer.byteLength(text, 'utf8');
const file = (name, repeat) => ({ path: name, content: thai.repeat(repeat) });

function contextOf({ files, requiredPaths, omittedPaths = [], omitted = 0 }) {
  return JSON.stringify({ plan: { backend: 'แผน ' + thai }, subtask: { title: 'งานย่อย' },
    repo: { trackedPaths: files.map(item => item.path), files, requiredPaths, omitted, omittedPaths } });
}

const encoders = { text: geminiCliEncoder(prompt, reviewSchema, false), stream: geminiCliEncoder(prompt, reviewSchema, true) };
function unpack(input, mode) {
  const text = mode === 'stream' ? JSON.parse(input).message.content : input;
  return JSON.parse(text.slice(text.indexOf('\nCONTEXT\n') + '\nCONTEXT\n'.length));
}

for (const mode of ['text', 'stream']) {
  const encode = encoders[mode];

  test(`${mode}: context that fits is sent unchanged`, () => {
    const context = contextOf({ files: [file('a.js', 20), file('b.js', 20)], requiredPaths: ['a.js'] });
    const input = fitGeminiCliInput(context, encode, 88_000);
    assert.equal(input, encode(context));
    assert.ok(bytes(input) <= 88_000);
    if (mode === 'stream') assert.ok(input.endsWith('\n') && JSON.parse(input).event === 'user');
    else assert.equal(input, prompt + '\nCONTEXT\n' + context);
  });

  test(`${mode}: size is measured in UTF-8 bytes and optional files are trimmed`, () => {
    // Each file is about 7.5 KB of Thai text (3 bytes per character, about 2.5 KB of characters).
    const files = [file('required.js', 100), ...Array.from({ length: 8 }, (_, index) => file('optional' + index + '.js', 100))];
    const context = contextOf({ files, requiredPaths: ['required.js'], omittedPaths: ['big.css'], omitted: 2 });
    const limit = 40_000;
    assert.ok(encode(context).length < limit, 'the character count alone would fit');
    assert.ok(bytes(encode(context)) > limit, 'the encoded bytes do not fit');
    const input = fitGeminiCliInput(context, encode, limit);
    assert.ok(bytes(input) <= limit);
    const repo = unpack(input, mode).repo;
    assert.equal(repo.files[0].path, 'required.js');
    assert.equal(repo.files[0].content, thai.repeat(100));
    const kept = repo.files.slice(1).map(item => item.path);
    assert.ok(kept.length > 0 && kept.length < 8);
    assert.deepEqual(kept, files.slice(1, 1 + kept.length).map(item => item.path), 'optional files keep their order');
    const dropped = files.slice(1 + kept.length).map(item => item.path);
    assert.deepEqual(repo.omittedPaths, [...dropped, 'big.css']);
    assert.equal(repo.omitted, 2 + dropped.length);
    // As many optional files as possible: one more would not fit.
    const more = JSON.parse(JSON.stringify(unpack(input, mode)));
    more.repo.files.push(files[1 + kept.length]);
    more.repo.omittedPaths.shift();
    assert.ok(bytes(encode(JSON.stringify(more))) > limit);
  });

  test(`${mode}: required files missing from the snapshot do not block sending`, () => {
    const small = contextOf({ files: [file('a.js', 10)], requiredPaths: ['a.js', 'missing.js'], omittedPaths: ['missing.js'] });
    assert.equal(fitGeminiCliInput(small, encode, 88_000), encode(small));

    const files = [file('a.js', 100), file('b.js', 100), file('c.js', 100)];
    const context = contextOf({ files, requiredPaths: ['A.js', 'missing.js'], omittedPaths: ['other.md'] });
    const limit = 20_000;
    const input = fitGeminiCliInput(context, encode, limit);
    assert.ok(bytes(input) <= limit);
    const repo = unpack(input, mode).repo;
    assert.deepEqual(repo.files.map(item => item.path), ['a.js', 'b.js']);
    assert.equal(repo.omittedPaths[0], 'missing.js', 'a missing required file is listed first');
    assert.deepEqual(repo.omittedPaths, ['missing.js', 'c.js', 'other.md']);
  });

  test(`${mode}: omittedPaths is shortened when only the required files fit`, () => {
    const omittedPaths = Array.from({ length: 100 }, (_, index) => 'src/ส่วนที่ไม่ได้ส่ง/' + 'ไฟล์'.repeat(10) + index + '.js');
    const context = contextOf({ files: [file('a.js', 400), file('b.js', 50)], requiredPaths: ['a.js', 'gone.js'], omittedPaths });
    const required = bytes(encode(contextOf({ files: [file('a.js', 400)], requiredPaths: ['a.js', 'gone.js'], omittedPaths: ['gone.js'] })));
    const limit = required + 3_000;
    const input = fitGeminiCliInput(context, encode, limit);
    assert.ok(bytes(input) <= limit);
    const repo = unpack(input, mode).repo;
    assert.deepEqual(repo.files.map(item => item.path), ['a.js']);
    assert.equal(repo.omittedPaths[0], 'gone.js');
    assert.equal(repo.omittedPaths[1], 'b.js');
    assert.ok(repo.omittedPaths.length > 2 && repo.omittedPaths.length < 100);
  });

  test(`${mode}: required files over the limit raise RELAY_CONTEXT_TOO_LARGE`, () => {
    const context = contextOf({ files: [file('a.js', 2_000), file('b.js', 10)], requiredPaths: ['a.js'] });
    assert.throws(() => fitGeminiCliInput(context, encode, 30_000), error => error.code === 'RELAY_CONTEXT_TOO_LARGE');
    assert.throws(() => fitGeminiCliInput(thai.repeat(2_000), encode, 30_000), error => error.code === 'RELAY_CONTEXT_TOO_LARGE');
  });
}

// --- Messages sent to each AI, checked byte for byte with stand-in processes ---

const answer = { summary: 'ตรวจแล้ว ' + thai, findings: [] };
const bigContext = contextOf({ files: Array.from({ length: 20 }, (_, index) => file('f' + index + '.js', 300)), requiredPaths: ['f0.js'] });
const cliContext = contextOf({ files: [file('f0.js', 300)], requiredPaths: ['f0.js'] });
const expected = prompt + '\nCONTEXT\n' + bigContext;
// Results carry token usage under a symbol key; compare only the JSON fields.
const plain = value => JSON.parse(JSON.stringify(value));

function fakeProcess() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    if (!child.closed) { child.closed = true; setImmediate(() => child.emit('close', null)); }
    return true;
  };
  child.reply = (text, code = 0) => {
    child.stdout.once('end', () => { if (!child.closed) { child.closed = true; child.emit('close', code); } });
    child.stdout.end(text);
  };
  return child;
}

function withStdin(onInput) {
  const calls = [];
  const spawn = (binary, args, { cwd } = {}) => {
    const child = fakeProcess();
    const chunks = [];
    child.stdin.on('data', chunk => chunks.push(chunk));
    child.stdin.on('end', () => {
      const input = Buffer.concat(chunks);
      calls.push({ binary, args, input, cwd });
      child.reply(onInput(input));
    });
    return child;
  };
  return { spawn, calls };
}

const run = (module, provider, options) => module.generate(provider, tmpdir(), prompt, reviewSchema, new AbortController().signal, () => {}, options);

test('Claude Code gets prompt + CONTEXT + context, byte for byte', async () => {
  const fake = withStdin(() => JSON.stringify({ structured_output: answer, is_error: false, usage: {} }) + '\n');
  api.processes.spawn = fake.spawn;
  const result = await run(api, 'claudecode', { context: bigContext, geminiCliContext: cliContext });
  assert.deepEqual(plain(result), answer);
  assert.equal(fake.calls.length, 1);
  assert.ok(fake.calls[0].input.equals(Buffer.from(expected, 'utf8')));
});

function fakeCodex(module, {
  models = [{ model: 'test-model', isDefault: true }], rejected = new Set(),
  account = { type: 'chatgpt' }, list = () => ({ data: models }), response = answer,
  notifyTokens = () => {}, reuseThread = false, hang = false
} = {}) {
  const requests = [];
  const sent = [];
  const attempted = [];
  const args = [];
  module.processes.spawn = (_binary, flags) => {
    if (flags[0] !== 'app-server') {
      const child = fakeProcess();
      queueMicrotask(() => child.emit('error', Object.assign(Error('Missing binary'), { code: 'ENOENT' })));
      return child;
    }
    args.push(flags);
    const child = fakeProcess();
    const send = message => child.stdout.write(JSON.stringify(message) + '\n');
    const threads = new Map();
    createInterface({ input: child.stdin }).on('line', line => {
      const message = JSON.parse(line);
      const { method, id, params } = message;
      requests.push({ method, params });
      if (method === 'initialize') send({ id, result: {} });
      else if (method === 'account/read') send({ id, result: { account } });
      else if (method === 'model/list') {
        const result = list(params);
        if (result instanceof Error) send({ id, error: { message: result.message } });
        else send({ id, result });
      } else if (message.method === 'thread/start') {
        const { model } = message.params;
        attempted.push(model);
        const id = reuseThread ? 'shared-thread' : 'thread-' + attempted.length;
        threads.set(id, model);
        send({ id: message.id, result: { thread: { id } } });
      } else if (message.method === 'turn/start') {
        const { threadId, input } = message.params;
        const turnId = String(id);
        const model = threads.get(threadId);
        sent.push(input[0].text);
        notifyTokens({ send, threadId, turnId, model });
        send({ id: message.id, result: { turn: { id: turnId } } });
        if (hang) return;
        if (rejected.has(model)) {
          send({ method: 'turn/completed', params: { threadId,
            turn: { id: turnId, status: 'failed', error: { message: 'model_not_found' } } } });
        } else {
          send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', text: JSON.stringify(response) } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
        }
      }
    });
    return child;
  };
  return { sent, attempted, args, requests };
}

test('model suggestions list selectable Codex IDs across pages without starting a turn', async () => {
  const { requests, args } = fakeCodex(api, {
    list: ({ cursor }) => cursor === 'more'
      ? { data: [{ model: 'account-first' }, { model: 'account-third' }], nextCursor: null }
      : { data: [{ id: 'entry-id', model: 'account-first' }, { id: 'account-second' },
        { model: 'hidden', hidden: true }, { model: '' }, { model: 42 }, null], nextCursor: 'more' }
  });
  const [models, concurrent] = await Promise.all([api.listModels(tmpdir()), api.listModels(tmpdir())]);
  assert.deepEqual(models, {
    claudecode: ['opus', 'sonnet', 'haiku'],
    codex: ['account-first', 'account-second', 'account-third'],
    gemini: ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite'],
    antigravity: []
  });
  assert.deepEqual(concurrent, models);
  assert.deepEqual(args, [['app-server']]);
  assert.deepEqual(requests.map(({ method }) => method), ['initialize', 'initialized', 'account/read', 'model/list', 'model/list']);
  assert.deepEqual(requests.slice(2).map(({ params }) => params), [
    { refreshToken: false },
    { includeHidden: false, limit: 50 },
    { includeHidden: false, limit: 50, cursor: 'more' }
  ]);
});

test('model suggestions survive missing Codex, a signed-out account and a failed model list', async () => {
  const unavailable = {
    claudecode: ['opus', 'sonnet', 'haiku'],
    codex: [],
    gemini: ['gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite'],
    antigravity: []
  };
  api.processes.spawn = () => {
    const child = fakeProcess();
    queueMicrotask(() => child.emit('error', Object.assign(Error('Missing Codex binary'), { code: 'ENOENT' })));
    return child;
  };
  assert.deepEqual(await api.listModels(tmpdir()), unavailable);

  const signedOut = fakeCodex(api, { account: null });
  assert.deepEqual(await api.listModels(tmpdir()), unavailable);
  assert.ok(!signedOut.requests.some(({ method }) => method === 'model/list'));

  fakeCodex(api, { list: () => Error('Catalog unavailable') });
  assert.deepEqual(await api.listModels(tmpdir()), unavailable);

  fakeCodex(api, { models: [{ id: 'available-again' }] });
  assert.deepEqual(await api.listModels(tmpdir()), { ...unavailable, codex: ['available-again'] });
});

test('Codex gets prompt + CONTEXT + context, byte for byte', async () => {
  const { sent } = fakeCodex(api);
  const result = await run(api, 'codex', { context: bigContext, geminiCliContext: cliContext });
  assert.deepEqual(plain(result), answer);
  assert.equal(sent.length, 1);
  assert.ok(Buffer.from(sent[0], 'utf8').equals(Buffer.from(expected, 'utf8')));
});

test('Codex counts the latest thread totals for a new turn without double-counting notifications', async () => {
  fakeCodex(api, {
    notifyTokens({ send, threadId, turnId }) {
      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { total: { inputTokens: 110, outputTokens: 20 } } } });
      const final = { method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { last: { inputTokens: 50, outputTokens: 10 },
          total: { inputTokens: 160, outputTokens: 30, cachedInputTokens: 32, reasoningOutputTokens: 5 } } } };
      send(final);
      send(final);
      send({ ...final, params: { ...final.params, threadId: 'other-thread',
        tokenUsage: { total: { inputTokens: 900, outputTokens: 900 } } } });
      send({ ...final, params: { ...final.params, turnId: 'other-turn',
        tokenUsage: { total: { inputTokens: 1000, outputTokens: 1000 } } } });
    }
  });
  const result = await run(api, 'codex');
  assert.deepEqual(plain(result), answer);
  assert.deepEqual(result[api.USAGE], {
    inputTokens: 160, outputTokens: 30, cachedInputTokens: 32, reasoningOutputTokens: 5,
    costUsd: null, billing: 'subscription', model: 'test-model'
  });
});

test('Codex subtracts prior usage for a reused thread and ignores delayed events from the old turn', async () => {
  let previousTurnId;
  fakeCodex(api, {
    reuseThread: true,
    rejected: new Set(['rejected-model']),
    notifyTokens({ send, threadId, turnId, model }) {
      if (model === 'rejected-model') {
        previousTurnId = turnId;
        send({ method: 'codex/event/token_count', params: { conversationId: threadId, id: turnId,
          msg: { info: { total_token_usage: { input_tokens: 80, output_tokens: 15 } } } } });
        return;
      }
      send({ method: 'codex/event/token_count', params: { conversation_id: threadId, id: previousTurnId,
        msg: { info: { total_token_usage: { input_tokens: 900, output_tokens: 900 } } } } });
      send({ method: 'thread/tokenUsage/updated', params: { thread_id: threadId, turn_id: turnId,
        token_usage: { total: { input_tokens: 105, output_tokens: 20 } } } });
      send({ method: 'codex/event/token_count', params: { conversationId: threadId, id: turnId,
        msg: { info: { totalTokenUsage: { inputTokens: 140, outputTokens: 28 } } } } });
    }
  });
  const result = await run(api, 'codex', { model: 'rejected-model' });
  assert.equal(result[api.USAGE].inputTokens, 60);
  assert.equal(result[api.USAGE].outputTokens, 13);
});

test('Codex keeps usage null when the app-server sends no token counts', async () => {
  for (const notifyTokens of [
    undefined,
    ({ send, threadId, turnId }) => {
      send({ method: 'codex/event/token_count', params: { conversationId: threadId, id: turnId, msg: { info: null } } });
      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { total: { inputTokens: '0', outputTokens: -1 } } } });
    }
  ]) {
    fakeCodex(api, { notifyTokens });
    const result = await run(api, 'codex');
    assert.equal(result[api.USAGE].inputTokens, null);
    assert.equal(result[api.USAGE].outputTokens, null);
  }
});

test('Codex keeps usage on a turn that produced tokens before failing', async () => {
  fakeCodex(api, {
    notifyTokens({ send, threadId, turnId }) {
      send({ method: 'codex/event/token_count', params: { conversationId: threadId, id: turnId,
        msg: { info: { last_token_usage: { input_tokens: 25, output_tokens: 0 } } } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'turn failed' } } } });
    }
  });
  await assert.rejects(run(api, 'codex'), error => {
    assert.match(error.message, /turn failed/);
    assert.equal(error[api.USAGE].inputTokens, 25);
    assert.equal(error[api.USAGE].outputTokens, 0);
    return true;
  });
});

for (const model of ['test-model', undefined]) {
  test('Codex keeps measured usage when the job is cancelled mid-turn' + (model ? ' with a configured model' : ''), async () => {
    const controller = new AbortController();
    fakeCodex(api, {
      hang: true,
      notifyTokens({ send, threadId, turnId }) {
        send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
          tokenUsage: { total: { inputTokens: 70, outputTokens: 9 } } } });
        setTimeout(() => controller.abort(), 30);
      }
    });
    await assert.rejects(api.generate('codex', tmpdir(), prompt, reviewSchema, controller.signal, () => {}, { model }), error => {
      assert.equal(error.name, 'AbortError');
      assert.equal(error[api.USAGE]?.inputTokens, 70);
      assert.equal(error[api.USAGE]?.outputTokens, 9);
      return true;
    });
  });
}

const agentPrompt = 'Start by reading the existing files listed in requiredFiles. Open other files as needed in the current worktree before editing.\n' + prompt;
const agentContext = {
  plan: { contract: 'Keep the existing interface' },
  requiredFiles: ['src/entry.js', 'src/schema.js'],
  repo: { trackedPaths: ['README.md', 'src/entry.js', 'src/schema.js'] }
};
const editResult = { status: 'done', summary: 'แก้ไฟล์แล้ว', files: [], edits: [] };
const editOptions = {
  write: true,
  context: JSON.stringify(agentContext),
  geminiCliContext: contextOf({
    files: [{ path: 'src/entry.js', content: 'SNAPSHOT_FILE_BODY_MARKER' }],
    requiredPaths: agentContext.requiredFiles
  })
};
const runAgentEdit = provider => api.generate(provider, tmpdir(), agentPrompt, api.editSchema,
  new AbortController().signal, () => {}, editOptions);

function assertAgentEditInput(input) {
  assert.equal(input, agentPrompt + '\nCONTEXT\n' + editOptions.context);
  assert.deepEqual(unpack(input, 'text'), agentContext);
  assert.doesNotMatch(input, /SNAPSHOT_FILE_BODY_MARKER/);
}

test('Claude Code receives the read instructions and path-only context on stdin in write mode', async () => {
  const fake = withStdin(() => JSON.stringify({ structured_output: editResult, is_error: false }));
  api.processes.spawn = fake.spawn;

  assert.deepEqual(plain(await runAgentEdit('claudecode')), editResult);
  assert.equal(fake.calls.length, 1);
  const [{ args, input }] = fake.calls;
  assert.ok(args.includes('Read,Glob,Grep,Edit,Write'));
  assert.ok(args.includes('acceptEdits'));
  assertAgentEditInput(input.toString('utf8'));
});

test('Codex receives the read instructions and path-only context through turn/start in write mode', async () => {
  const { requests, sent } = fakeCodex(api, { response: editResult });

  assert.deepEqual(plain(await runAgentEdit('codex')), editResult);
  assert.equal(requests.find(({ method }) => method === 'thread/start')?.params.sandbox, 'workspace-write');
  assert.equal(sent.length, 1);
  assertAgentEditInput(sent[0]);
});

test('Gemini API gets prompt + CONTEXT + context, byte for byte', async t => {
  const bodies = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { ok: true, status: 200, headers: new Headers(),
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }], usageMetadata: {} }) };
  };
  const result = await run(api, 'gemini', { context: bigContext, geminiCliContext: cliContext });
  assert.deepEqual(plain(result), answer);
  assert.equal(bodies.length, 1);
  assert.ok(Buffer.from(bodies[0].contents[0].parts[0].text, 'utf8').equals(Buffer.from(expected, 'utf8')));
});

test('Antigravity CLI gets geminiCliContext as stream JSON within the limit', async () => {
  const fake = withStdin(() => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: answer } }) + '\n');
  cli.processes.spawn = fake.spawn;
  const result = await run(cli, 'gemini', { context: bigContext, geminiCliContext: cliContext });
  assert.deepEqual(plain(result), answer);
  assert.equal(fake.calls.length, 1);
  const input = fake.calls[0].input;
  assert.ok(input.equals(Buffer.from(cli.geminiCliEncoder(prompt, reviewSchema, true)(cliContext), 'utf8')));
  assert.ok(input.length <= 88_000);
  assert.ok(fake.calls[0].args.includes('stream-json'));
});

test('Antigravity CLI takes token usage from the final result event', async () => {
  const fake = withStdin(() => JSON.stringify({ event: 'result', result: {
    status: 'SUCCESS', structured_output: answer,
    usage: { input_tokens: 100, output_tokens: 23, thinking_tokens: 20, cache_read_tokens: 40, total_tokens: 123 }
  } }) + '\n');
  cli.processes.spawn = fake.spawn;
  const result = await run(cli, 'gemini');
  assert.deepEqual(plain(result), answer);
  assert.equal(result[cli.USAGE].inputTokens, 140);
  assert.equal(result[cli.USAGE].outputTokens, 23);
  assert.equal(result[cli.USAGE].cachedInputTokens, 40);
  assert.equal(result[cli.USAGE].reasoningOutputTokens, 20);
});

test('Antigravity CLI retains measured usage from an error result', async () => {
  const fake = withStdin(() => JSON.stringify({ event: 'result', result: {
    status: 'ERROR', error: 'agent stopped',
    usage: { input_tokens: 19, output_tokens: 0 }
  } }) + '\n');
  cli.processes.spawn = fake.spawn;
  await assert.rejects(run(cli, 'gemini'), error => {
    assert.match(error.message, /agent stopped/);
    assert.equal(error[cli.USAGE].inputTokens, 19);
    assert.equal(error[cli.USAGE].outputTokens, 0);
    return true;
  });
});

test('Antigravity CLI trims the normal context when no CLI context is given', async () => {
  const fake = withStdin(() => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: answer } }) + '\n');
  cli.processes.spawn = fake.spawn;
  assert.ok(bytes(cli.geminiCliEncoder(prompt, reviewSchema, true)(bigContext)) > 88_000);
  await run(cli, 'gemini', { context: bigContext });
  const input = fake.calls[0].input;
  assert.ok(input.length <= 88_000);
  const repo = unpack(input.toString('utf8'), 'stream').repo;
  assert.equal(repo.files[0].path, 'f0.js');
  assert.ok(repo.files.length < 20);
});

test('Antigravity CLI truncates the review diff to fit the encoded request and retains failed tests', async () => {
  const fake = withStdin(() => JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: answer } }) + '\n');
  cli.processes.spawn = fake.spawn;
  const review = {
    plan: { acceptance: 'Keep the default behavior' },
    diff: ('+ const text = "ไทย😀";\n').repeat(4000),
    truncated: false,
    checks: [{ label: 'npm test', code: 1, failedTests: [{ name: 'ค่าเริ่มต้น', error: 'Expected default' }] }]
  };
  const context = JSON.stringify(review);
  assert.ok(review.diff.length < 105_000);
  assert.ok(bytes(geminiCliEncoder(prompt, reviewSchema, true)(context)) > 88_000);
  let truncations = 0;
  await run(cli, 'gemini', { context, onReviewDiffTruncated: () => { truncations++; } });
  assert.equal(fake.calls.length, 1);
  assert.equal(truncations, 1);
  const input = fake.calls[0].input;
  assert.ok(input.length <= 88_000);
  const received = unpack(input.toString('utf8'), 'stream');
  assert.ok(received.diff.length > 0 && received.diff.length < review.diff.length);
  assert.ok(review.diff.startsWith(received.diff));
  assert.doesNotMatch(received.diff, /[\uD800-\uDBFF]$/);
  assert.equal(received.truncated, true);
  assert.deepEqual(received.plan, review.plan);
  assert.deepEqual(received.checks, review.checks);

  const shortContext = JSON.stringify({ ...review, diff: 'small diff' });
  await run(cli, 'gemini', { context: shortContext, onReviewDiffTruncated: () => { truncations++; } });
  assert.equal(truncations, 1);
  assert.equal(fake.calls[1].input.toString('utf8'), geminiCliEncoder(prompt, reviewSchema, true)(shortContext));
});

test('Antigravity CLI is not started when even the required files are too large', async () => {
  const fake = withStdin(() => '');
  cli.processes.spawn = fake.spawn;
  const huge = contextOf({ files: [file('f0.js', 4_000)], requiredPaths: ['f0.js'] });
  await assert.rejects(run(cli, 'gemini', { context: huge }), error => error.code === 'RELAY_CONTEXT_TOO_LARGE');
  assert.equal(fake.calls.length, 0);
});

const claudeArgs = [
  '-p', 'Complete the Relay request provided on stdin. Use the files in the current directory only as read-only reference.',
  '--output-format', 'json', '--json-schema', JSON.stringify(reviewSchema),
  '--tools', 'Read,Glob,Grep', '--allowedTools', 'Read,Glob,Grep',
  '--max-turns', String(Number(process.env.RELAY_CLAUDE_CODE_MAX_TURNS) || 40), '--no-session-persistence'
];
const agyArgs = ['--input-format', 'stream-json', '--output-format', 'stream-json',
  '--json-schema', JSON.stringify(reviewSchema), '--disable-slash-commands'];
const claudeResult = JSON.stringify({ structured_output: answer, is_error: false, usage: {} });
const agyResult = JSON.stringify({ event: 'result', result: { status: 'SUCCESS', structured_output: answer } }) + '\n';
const claudeChatResult = JSON.stringify({ type: 'result', result: JSON.stringify(answer), is_error: false });

test('project chat runs Claude Code in the project with only read tools and at most 12 turns', async t => {
  const fake = withStdin(() => claudeChatResult);
  const spawn = api.processes.spawn;
  t.after(() => { api.processes.spawn = spawn; });
  api.processes.spawn = fake.spawn;
  const relayCwd = path.join(tmpdir(), 'relay root');
  const projectCwd = path.join(tmpdir(), 'project root');
  const signal = new AbortController().signal;

  const result = await api.generateChat('claudecode', relayCwd, prompt, reviewSchema, signal, { projectCwd, model: 'sonnet' });
  assert.deepEqual(result, answer);
  assert.equal(fake.calls.length, 1);
  const [{ cwd, args }] = fake.calls;
  assert.equal(cwd, projectCwd);
  const arg = flag => args[args.indexOf(flag) + 1];
  assert.equal(arg('--output-format'), 'stream-json');
  assert.ok(args.includes('--verbose'));
  for (const flag of ['--tools', '--allowedTools']) {
    assert.deepEqual(arg(flag).split(',').sort(), ['Glob', 'Grep', 'Read']);
  }
  assert.equal(arg('--disallowedTools'), 'mcp__*');
  assert.ok(args.includes('--safe-mode'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.deepEqual(JSON.parse(arg('--mcp-config')), { mcpServers: {} });
  const settings = JSON.parse(arg('--settings'));
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.disableClaudeAiConnectors, true);
  assert.equal(settings.permissions.blockReadsOutsideWorkingDirectories, true);
  const maxTurns = Number(arg('--max-turns'));
  assert.ok(Number.isInteger(maxTurns) && maxTurns > 1 && maxTurns <= 12);
});

test('unbound Claude Code chat preserves the legacy arguments apart from stream output', async t => {
  const fake = withStdin(() => claudeChatResult);
  const spawn = api.processes.spawn;
  t.after(() => { api.processes.spawn = spawn; });
  api.processes.spawn = fake.spawn;
  const cwd = path.join(tmpdir(), 'relay root');
  const signal = new AbortController().signal;
  for (const options of [{ model: 'sonnet' }, { model: 'sonnet', projectCwd: null }]) {
    assert.deepEqual(await api.generateChat('claudecode', cwd, prompt, reviewSchema, signal, options), answer);
  }
  const args = [
    '-p', 'Answer the Relay chat request provided on stdin.',
    '--output-format', 'stream-json', '--verbose',
    '--safe-mode', '--tools', '', '--disallowedTools', '*',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--settings', '{"disableAllHooks":true}', '--disable-slash-commands', '--no-chrome',
    '--max-turns', '1', '--no-session-persistence', '--model', 'sonnet'
  ];
  assert.deepEqual(fake.calls.map(call => [call.cwd, call.args]), [[cwd, args], [cwd, args]]);
});

test('Claude Code reports tools from complete NDJSON lines before returning the result event', async t => {
  const child = fakeProcess();
  const originalSpawn = api.processes.spawn;
  t.after(() => { api.processes.spawn = originalSpawn; });
  api.processes.spawn = () => child;
  const projectCwd = path.join(tmpdir(), 'project root');
  const progress = [];
  const pending = api.generateChat('claudecode', tmpdir(), prompt, reviewSchema, new AbortController().signal, {
    projectCwd, onProgress: value => progress.push(value)
  });
  const assistant = Buffer.from(JSON.stringify({
    type: 'assistant', message: { content: [
      { type: 'text', text: 'private model text' },
      { type: 'tool_use', name: 'Read', input: { file_path: path.join(projectCwd, 'server', 'แชต.js') } },
      { type: 'tool_use', name: 'Grep', input: { pattern: 'chatTools' } },
      { type: 'tool_use', name: 'Glob', input: { pattern: '*.test.js' } }
    ] }
  }) + '\r\n');
  const split = assistant.indexOf(Buffer.from('แชต')) + 1;
  child.stdout.write(assistant.subarray(0, split));
  assert.deepEqual(progress, []);
  child.stdout.write(assistant.subarray(split));
  child.stdout.write('{"type":"user","message":{"content":[{"type":"tool_result","content":"private file contents"}]}}\n');
  assert.deepEqual(progress, [
    { kind: 'read', text: 'กำลังอ่าน server/แชต.js' },
    { kind: 'search', text: "กำลังค้นหา 'chatTools'" },
    { kind: 'glob', text: "กำลังหาไฟล์ '*.test.js'" }
  ]);
  child.reply(claudeChatResult + '\n{"type":"system","subtype":"shutdown"}');
  assert.deepEqual(await pending, answer);
});

test('aborting Claude Code chat stops the running child before the request rejects', { timeout: 10_000 }, async t => {
  const controller = new AbortController();
  const originalSpawn = api.processes.spawn;
  let child;
  t.after(() => { api.processes.spawn = originalSpawn; child?.kill(); });
  api.processes.spawn = (_binary, _args, options) => {
    child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000);'], options);
    return child;
  };
  const pending = api.generateChat('claudecode', tmpdir(), prompt, reviewSchema, controller.signal, {});
  const closed = once(child, 'close');
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await once(child.stdout, 'data');
  controller.abort();
  await rejected;
  await closed;
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});

test('Claude Code panel calls keep JSON output', async t => {
  const fake = withStdin(() => JSON.stringify({ result: JSON.stringify(answer), is_error: false }));
  const originalSpawn = api.processes.spawn;
  t.after(() => { api.processes.spawn = originalSpawn; });
  api.processes.spawn = fake.spawn;
  const result = await api.generateChat('claudecode', tmpdir(), prompt, reviewSchema, new AbortController().signal, { panel: true });
  assert.deepEqual(result, answer);
  const [{ args }] = fake.calls;
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.ok(!args.includes('--verbose'));
});

test('Claude and Antigravity retain their full argument lists when the call uses automatic model selection', async t => {
  const claude = withStdin(() => claudeResult);
  const agy = withStdin(() => agyResult);
  api.processes.spawn = claude.spawn;
  cli.processes.spawn = agy.spawn;
  for (const options of [undefined, { model: '' }]) {
    await run(api, 'claudecode', options);
    await run(cli, 'gemini', options);
  }
  assert.deepEqual(claude.calls.map(call => call.args), [claudeArgs, claudeArgs]);
  assert.deepEqual(agy.calls.map(call => call.args), [agyArgs, agyArgs]);

  process.env.RELAY_CLAUDE_CODE_MODEL = 'test-claude-env';
  process.env.RELAY_GEMINI_CLI_MODEL = 'test-gemini-cli-env';
  process.env.RELAY_GEMINI_MODEL = 'test-gemini-api-env';
  t.after(() => {
    delete process.env.RELAY_CLAUDE_CODE_MODEL;
    delete process.env.RELAY_GEMINI_CLI_MODEL;
    delete process.env.RELAY_GEMINI_MODEL;
  });
  const fromEnv = await import('../server/providers.js?mode=cli-model-env');
  await fromEnv.refreshGemini();
  fromEnv.processes.spawn = agy.spawn;
  for (const options of [undefined, { model: '' }, { model: 'role-model' }, undefined]) {
    await run(api, 'claudecode', options);
    await run(fromEnv, 'gemini', options);
  }
  assert.deepEqual(claude.calls.slice(2).map(call => call.args), ['test-claude-env', 'test-claude-env', 'role-model', 'test-claude-env']
    .map(model => [...claudeArgs, '--model', model]));
  assert.deepEqual(agy.calls.slice(2).map(call => call.args), ['test-gemini-cli-env', 'test-gemini-cli-env', 'role-model', 'test-gemini-cli-env']
    .map(model => [...agyArgs, '--model', model]));
});

test('Claude Code and Antigravity retry rejected models with the default CLI arguments', async () => {
  const rejected = 'unavailable-pinned-model';
  for (const { module, provider, baseArgs, failure, success } of [
    { module: api, provider: 'claudecode', baseArgs: claudeArgs, success: claudeResult,
      failure: JSON.stringify({ is_error: true, result: 'There is an issue with the selected model. It may not exist.' }) },
    { module: cli, provider: 'gemini', baseArgs: agyArgs, success: agyResult,
      failure: JSON.stringify({ event: 'result', result: { status: 'ERROR', error: 'ModelNotFoundError' } }) + '\n' }
  ]) {
    const warnings = [];
    let tries = 0;
    let counted = 0;
    const fake = withStdin(() => ++tries === 1 ? failure : success);
    module.processes.spawn = fake.spawn;
    const result = await module.generate(provider, tmpdir(), prompt, reviewSchema, new AbortController().signal, () => { counted++; }, {
      model: rejected, beforeModelRetry: model => { warnings.push(model); assert.equal(counted, 0); }
    });
    assert.deepEqual(plain(result), answer);
    assert.deepEqual(warnings, [rejected]);
    assert.deepEqual(fake.calls.map(call => call.args), [[...baseArgs, '--model', rejected], baseArgs]);
    assert.notEqual(result[module.USAGE].model, rejected);
    assert.equal(counted, provider === 'gemini' ? 1 : 0);
  }
});

test('Codex keeps its automatic model order and an override only affects that call', async t => {
  const preferred = { model: 'preferred', isDefault: true };
  const alternate = { id: 'alternate' };
  const rejected = new Set(['preferred']);
  const { attempted, args } = fakeCodex(api, { models: [preferred, alternate], rejected });
  const automatic = await run(api, 'codex');
  assert.deepEqual(attempted.splice(0), ['preferred', 'alternate']);
  assert.equal(automatic[api.USAGE].model, 'alternate');
  rejected.clear();

  const pinned = await run(api, 'codex', { model: 'role-model' });
  assert.equal(pinned[api.USAGE].model, 'role-model');
  await run(api, 'codex', { model: '' });
  assert.deepEqual(attempted.splice(0), ['role-model', 'alternate']);

  process.env.RELAY_CODEX_MODEL = 'env-model';
  t.after(() => { delete process.env.RELAY_CODEX_MODEL; });
  const warnings = [];
  rejected.add('env-model');
  await run(api, 'codex', { model: 'another-role-model' });
  const fallback = await run(api, 'codex', { beforeModelRetry: model => warnings.push(model) });
  assert.equal(fallback[api.USAGE].model, 'alternate');
  assert.deepEqual(warnings, ['env-model']);
  assert.deepEqual(attempted.splice(0), ['another-role-model', 'env-model', 'alternate']);

  rejected.add('alternate');
  const afterRejection = await run(api, 'codex', { model: 'alternate', beforeModelRetry: model => warnings.push(model) });
  assert.equal(afterRejection[api.USAGE].model, 'preferred');
  assert.deepEqual(attempted, ['alternate', 'preferred']);
  assert.deepEqual(warnings, ['env-model', 'alternate']);
  assert.ok(args.every(flags => flags.length === 1 && flags[0] === 'app-server'));
});

test('Gemini API uses the override and falls back to the legacy API environment model', async t => {
  process.env.RELAY_GEMINI_MODE = 'api';
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.RELAY_GEMINI_MODEL = 'test-gemini-env';
  t.after(() => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.RELAY_GEMINI_MODEL;
    process.env.RELAY_GEMINI_MODE = 'agy';
  });
  const fromEnv = await import('../server/providers.js?mode=api-model-env');
  const models = [];
  const warnings = [];
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async url => {
    const model = new URL(url).pathname.split('/').at(-1).replace(':generateContent', '');
    models.push(model);
    const ok = model !== 'rejected';
    return { ok, status: ok ? 200 : 404, headers: new Headers(),
      json: async () => ok ? { modelVersion: model + '-actual', candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] }
        : { error: { status: 'NOT_FOUND', message: 'Unknown model' } } };
  };
  await run(fromEnv, 'gemini', { model: 'role-model' });
  const result = await run(fromEnv, 'gemini', { model: 'rejected', beforeModelRetry: model => warnings.push(model) });
  await run(fromEnv, 'gemini', { model: '' });
  assert.deepEqual(models, ['role-model', 'rejected', 'test-gemini-env', 'test-gemini-env']);
  assert.deepEqual(warnings, ['rejected']);
  assert.equal(result[fromEnv.USAGE].model, 'test-gemini-env-actual');
});

async function fakeStandaloneGemini(onInput) {
  const standalone = await import('../server/providers.js?mode=standalone');
  await standalone.refreshGemini();
  const cliCalls = withStdin(onInput);
  standalone.processes.spawn = (binary, args) => {
    if (args[0] !== '--version') return cliCalls.spawn(binary, args);
    const child = fakeProcess();
    child.stdin.on('data', () => {});
    child.stdin.on('end', () => child.reply('test-version', binary === process.env.RELAY_GEMINI_BIN ? 0 : 1));
    return child;
  };
  await standalone.refreshGemini();
  return { standalone, cliCalls };
}

test('standalone Gemini CLI adds a model argument only when configured for the call', async () => {
  const { standalone, cliCalls } = await fakeStandaloneGemini(() => JSON.stringify({ response: JSON.stringify(answer) }));
  const legacyArgs = ['-p',
    'Complete the Relay request below using only the supplied CONTEXT. Do not call tools, read or modify files, or run shell commands. ' +
    'Return ONLY a single valid JSON object conforming to this exact JSON Schema (no markdown code fences, no explanation): ' +
    JSON.stringify(reviewSchema), '--output-format', 'json'];
  for (const options of [undefined, { model: 'gemini-role' }, { model: '' }]) {
    await run(standalone, 'gemini', options);
  }
  assert.deepEqual(cliCalls.calls.map(call => call.args), [legacyArgs, [...legacyArgs, '--model', 'gemini-role'], legacyArgs]);
});

test('standalone Gemini CLI reads token counts across models from headless JSON stats', async () => {
  const { standalone } = await fakeStandaloneGemini(() => 'CLI startup message\n' + JSON.stringify({
    response: JSON.stringify(answer),
    stats: { models: {
      'gemini-pro': { tokens: { prompt: 100, input: 70, candidates: 15, cached: 30, thoughts: 6, total: 121 } },
      'gemini-flash': { tokens: { input: 30, output: 3 } }
    } }
  }, null, 2));
  const result = await run(standalone, 'gemini');
  assert.deepEqual(plain(result), answer);
  assert.equal(result[standalone.USAGE].model, 'gemini-pro');
  assert.equal(result[standalone.USAGE].inputTokens, 130);
  assert.equal(result[standalone.USAGE].outputTokens, 24);
  assert.equal(result[standalone.USAGE].cachedInputTokens, 30);
  assert.equal(result[standalone.USAGE].reasoningOutputTokens, 6);
});

test('standalone Gemini CLI reads flat stats and preserves missing counts independently', async () => {
  const cases = [
    [{ stats: { inputTokens: 12, outputTokens: 0 } }, 12, 0],
    [{ stats: { usageMetadata: { promptTokenCount: 41, candidatesTokenCount: 9, thoughtsTokenCount: 2 } } }, 41, 11],
    [{ usageMetadata: { candidatesTokenCount: 4 } }, null, 4],
    [{ stats: { models: { 'gemini-flash': { tokens: { input: null, candidates: '0' } } } } }, null, null],
    [{}, null, null]
  ];
  for (const [metadata, inputTokens, outputTokens] of cases) {
    const { standalone } = await fakeStandaloneGemini(() =>
      JSON.stringify({ response: JSON.stringify(answer), ...metadata }));
    const result = await run(standalone, 'gemini');
    assert.equal(result[standalone.USAGE].inputTokens, inputTokens);
    assert.equal(result[standalone.USAGE].outputTokens, outputTokens);
  }
});
