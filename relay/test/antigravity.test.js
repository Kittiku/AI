import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseAgyModels, parseAgyUsage } from '../server/providerAntigravity.js';
import { createClaudeProvider } from '../server/providerClaude.js';
import { GEMINI_CLI_CONTEXT_LIMIT, dailyReset, pacificDay } from '../server/providerGemini.js';
import { rank } from '../server/router.js';
import { taskCardSchema, validateCard } from '../server/cards.js';
import { canReadCode, codeReadingNotice, providerColor, providerName } from '../src/chatHelpers.js';

process.env.RELAY_AGY_BIN = path.join(tmpdir(), 'relay-test-agy.exe');
process.env.RELAY_GEMINI_MODE = 'api';
delete process.env.GEMINI_API_KEY;
delete process.env.RELAY_ANTIGRAVITY_MODEL;

const providers = await import('../server/providers.js?antigravity-test=1');
const { USAGE, canGenerateChat, contextLimit, generate, generateChat, listModels, names, processes, quota, refreshAntigravity } = providers;

const editSchema = providers.editSchema;
const chatSchema = {
  type: 'object',
  properties: { reply: { type: 'string' }, cardJson: { type: 'string' }, tool: { type: 'string' }, jobId: { type: 'string' } },
  required: ['reply', 'cardJson', 'tool', 'jobId'],
  additionalProperties: false
};

function fakeSpawn(handler) {
  const original = processes.spawn;
  const calls = [];
  processes.spawn = (binary, args, options) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    if (args[0] === 'app-server') {
      queueMicrotask(() => child.emit('close', 1));
      return child;
    }
    let input = '';
    child.stdin.setEncoding('utf8');
    child.stdin.on('data', chunk => { input += chunk; });
    child.stdin.on('finish', () => {
      const record = { binary, args, options, input };
      calls.push(record);
      queueMicrotask(() => handler(child, record));
    });
    return child;
  };
  return { calls, restore: () => { processes.spawn = original; } };
}

test('parseAgyUsage parses Gemini 5h and 7d quota windows in display order', () => {
  const sample = [
    'Gemini Models\tWeekly Limit Remaining\t85%\t2026-12-23T09:07:20Z',
    'Gemini Models\tFive Hour Limit Remaining\t67%\t2026-12-16T22:22:06Z',
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t'
  ].join('\n');
  const windows = parseAgyUsage(sample);
  assert.deepEqual(windows, [
    { label: '5 ชม.', remaining: 67, resetAt: Date.parse('2026-12-16T22:22:06Z') },
    { label: '7 วัน', remaining: 85, resetAt: Date.parse('2026-12-23T09:07:20Z') }
  ]);
  assert.deepEqual(parseAgyUsage('no tabs here'), []);
});

test('parseAgyModels parses unique model ids from agy models TSV output', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-neon-high\tDuplicate',
    'invalid id with space\tBad'
  ].join('\n');
  assert.deepEqual(parseAgyModels(sample), ['gemini-4-neon-high', 'gemini-4-carbon-high']);
});

test('Antigravity is registered as the 4th provider with unlimited context and valid card schema', () => {
  assert.equal(names.antigravity, 'Antigravity');
  assert.equal(contextLimit('antigravity'), Infinity);
  assert.ok(taskCardSchema.properties.routing.properties.prefer.properties.backend.enum.includes('antigravity'));
  assert.equal(validateCard({
    title: 'Add feature',
    project: 'Relay',
    goal: 'Test antigravity card',
    routing: { prefer: { backend: 'antigravity', review: 'codex' } },
    subtasks: [{ role: 'backend', title: 'Part 1', goal: 'Do work', files: ['a.js'], acceptance: 'Passes', prefer: 'antigravity' }]
  }), '');
});

test('refreshAntigravity reads agy --version and agy usage, and listModels reads agy models', async () => {
  const spy = fakeSpawn((child, { args }) => {
    if (args[0] === '--version') {
      child.stdout.write('1.5.32\n');
      child.emit('close', 0);
    } else if (args[0] === 'usage') {
      child.stdout.write('Gemini Models\tFive Hour Limit Remaining\t72%\t2026-12-17T10:00:00Z\nGemini Models\tWeekly Limit Remaining\t91%\t2026-12-24T10:00:00Z\n');
      child.emit('close', 0);
    } else if (args[0] === 'models') {
      child.stdout.write('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n');
      child.emit('close', 0);
    } else {
      child.emit('close', 1);
    }
  });
  try {
    await refreshAntigravity(process.cwd());
    const info = quota({ geminiDailyLimit: 0 }, {}, Date.now()).antigravity;
    assert.equal(info.ready, true);
    assert.equal(info.source, 'provider');
    assert.equal(info.mode, 'Antigravity CLI');
    assert.equal(info.windows.length, 2);
    assert.equal(info.windows[0].label, '5 ชม.');
    assert.equal(info.windows[0].remaining, 72);
    assert.equal(canGenerateChat('antigravity', '', { geminiDailyLimit: 0 }, {}, Date.now()), true);

    const models = await listModels(process.cwd());
    assert.deepEqual(models.antigravity, ['gemini-4-neon-high', 'gemini-4-hydrogen-high']);
  } finally {
    spy.restore();
  }
});

test('generate(antigravity) uses accept-edits + sandbox when write=true and denies writes when read-only', async () => {
  const spy = fakeSpawn((child, { args }) => {
    if (args[0] === '--version') { child.stdout.write('1.5.32\n'); return child.emit('close', 0); }
    if (args[0] === 'usage') { child.stdout.write('Gemini Models\tFive Hour Limit Remaining\t80%\t\n'); return child.emit('close', 0); }
    child.stdout.write(JSON.stringify({ event: 'init', init: { model: 'gemini-4-neon-high' } }) + '\n');
    child.stdout.write(JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        structured_output: { summary: 'done', status: 'done', files: [], edits: [] },
        usage: { input_tokens: 1200, output_tokens: 300, thinking_tokens: 100, cache_read_tokens: 400 }
      }
    }) + '\n');
    child.emit('close', 0);
  });
  try {
    const writeResult = await generate('antigravity', process.cwd(), 'Edit file', editSchema, AbortSignal.timeout(5_000), undefined, {
      write: true, model: 'gemini-4-neon-high'
    });
    assert.equal(writeResult.status, 'done');
    assert.equal(writeResult[USAGE].model, 'gemini-4-neon-high');
    assert.equal(writeResult[USAGE].billing, 'subscription');
    assert.equal(writeResult[USAGE].inputTokens, 1600);
    assert.equal(writeResult[USAGE].outputTokens, 300);

    const writeCall = spy.calls.find(call => call.args.includes('--mode'));
    assert.ok(writeCall);
    assert.ok(writeCall.args.includes('accept-edits'));
    assert.ok(writeCall.args.includes('--sandbox'));
    const writeSettings = JSON.parse(writeCall.args[writeCall.args.indexOf('--settings') + 1]);
    assert.deepEqual(writeSettings.permissions.deny, ['command(*)']);

    await generate('antigravity', process.cwd(), 'Plan only', editSchema, AbortSignal.timeout(5_000), undefined, { write: false });
    const readCall = spy.calls.at(-1);
    assert.ok(!readCall.args.includes('--mode'));
    const readSettings = JSON.parse(readCall.args[readCall.args.indexOf('--settings') + 1]);
    assert.ok(readSettings.permissions.deny.includes('write_file(*)'));
    assert.ok(readSettings.permissions.deny.includes('edit_file(*)'));
    assert.ok(readSettings.permissions.deny.includes('command(*)'));
  } finally {
    spy.restore();
  }
});

test('generateChat(antigravity) reads project code with progress events and isolates non-project chats', async () => {
  const progress = [];
  const spy = fakeSpawn(child => {
    child.stdout.write(JSON.stringify({ event: 'init', init: { model: 'gemini-4-hydrogen-high' } }) + '\n');
    child.stdout.write(JSON.stringify({ event: 'step_update', step_update: { step_type: 'tool' } }) + '\n');
    child.stdout.write(JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        structured_output: { reply: 'สวัสดีจาก Antigravity', cardJson: '', tool: '', jobId: '' }
      }
    }) + '\n');
    child.emit('close', 0);
  });
  try {
    const projectReply = await generateChat('antigravity', process.cwd(), 'Read project', chatSchema, AbortSignal.timeout(5_000), {
      projectCwd: process.cwd(),
      onProgress: item => progress.push(item)
    });
    assert.equal(projectReply.reply, 'สวัสดีจาก Antigravity');
    assert.equal(progress.length, 1);
    assert.equal(progress[0].kind, 'read');
    assert.equal(spy.calls[0].options.cwd, process.cwd());

    const plainReply = await generateChat('antigravity', process.cwd(), 'Plain chat', chatSchema, AbortSignal.timeout(5_000), {});
    assert.equal(plainReply.reply, 'สวัสดีจาก Antigravity');
    assert.notEqual(spy.calls[1].options.cwd, process.cwd());
    const settings = JSON.parse(spy.calls[1].args[spy.calls[1].args.indexOf('--settings') + 1]);
    assert.ok(settings.permissions.deny.includes('read_file(*)'));
  } finally {
    spy.restore();
  }
});

test('router ranks antigravity cleanly and frontend chat helpers treat antigravity as code-reading capable', () => {
  const rows = rank({
    role: 'backend',
    candidates: ['claudecode', 'codex', 'gemini', 'antigravity'],
    quotas: {
      claudecode: { windows: [{ remaining: 50 }] },
      codex: { windows: [{ remaining: 50 }] },
      gemini: { windows: [{ remaining: 50 }] },
      antigravity: { windows: [{ remaining: 95 }] }
    },
    settings: { routing: { profile: 'balanced', minSamples: 5 }, reserve: { claudecode: 10, codex: 20, gemini: 10, antigravity: 10 } }
  });
  assert.equal(rows[0].provider, 'antigravity');
  assert.equal(canReadCode('antigravity'), true);
  assert.equal(codeReadingNotice({ projectId: 'p1', model: 'antigravity' }), '');
  assert.equal(providerName('antigravity'), 'Antigravity');
  assert.equal(providerColor('antigravity'), '#8b5cf6');
});

test('providerGemini and providerClaude export expected constants and functions', () => {
  assert.equal(GEMINI_CLI_CONTEXT_LIMIT, 88000);
  assert.equal(typeof pacificDay, 'function');
  assert.equal(typeof dailyReset, 'function');
  assert.equal(typeof createClaudeProvider, 'function');

  const sample = Date.UTC(2026, 0, 15, 20, 0, 0);
  assert.equal(pacificDay(sample), '2026-01-15');
  const reset = dailyReset(sample);
  assert.ok(Number.isFinite(reset) && reset > sample);
  assert.equal(pacificDay(reset), '2026-01-16');
  assert.notEqual(pacificDay(reset), pacificDay(sample));
});
