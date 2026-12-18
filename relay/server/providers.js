import spawn from 'cross-spawn';
import { existsSync } from 'node:fs';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCodexProvider } from './providerCodex.js';
import { createAntigravityProvider } from './providerAntigravity.js';
import { createClaudeProcessRunner } from './providerClaudeProcess.js';
import { createClaudeProvider } from './providerClaude.js';
import {
  GEMINI_CLI_CONTEXT_LIMIT, createGeminiProvider, fitGeminiCliInput, geminiCliEncoder, geminiCliTokens, pacificDay
} from './providerGemini.js';

export { GEMINI_CLI_CONTEXT_LIMIT, fitGeminiCliInput, geminiCliEncoder, pacificDay };

export const names = { claudecode: 'Claude Code', gemini: 'Gemini', codex: 'Codex', antigravity: 'Antigravity' };
// Every AI process is started through this object, so tests can replace `spawn` with a stand-in process.
export const processes = { spawn };
const desktopCodexBin = process.platform === 'win32' && process.env.PATH?.split(path.delimiter)
  .filter(folder => /[\\/]WindowsApps[\\/]OpenAI\.Codex_[^\\/]+[\\/]app[\\/]resources[\\/]?$/i.test(folder))
  .map(folder => path.join(folder, 'codex.exe'))
  .find(file => existsSync(file));
const codexBinary = process.env.RELAY_CODEX_BIN || [
  desktopCodexBin,
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin', 'codex.exe')
].find(file => file && existsSync(file)) || 'codex';
const claudeCodeBinary = process.env.RELAY_CLAUDE_CODE_BIN || [
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin', 'claude.exe'),
  process.env.HOME && path.join(process.env.HOME, '.local', 'bin', 'claude')
].find(file => file && existsSync(file)) || 'claude';
const agyBinary = process.env.RELAY_AGY_BIN || [
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'agy.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'agy', 'agy.exe'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin', 'agy.exe'),
  process.env.HOME && path.join(process.env.HOME, '.local', 'bin', 'agy')
].find(file => file && existsSync(file)) || 'agy';
const geminiBinary = process.env.RELAY_GEMINI_BIN || [
  process.env.APPDATA && path.join(process.env.APPDATA, 'npm', process.platform === 'win32' ? 'gemini.cmd' : 'gemini'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'gemini-cli', 'gemini.exe'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, '.local', 'bin', 'gemini.exe'),
  process.env.HOME && path.join(process.env.HOME, '.local', 'bin', 'gemini')
].find(file => file && existsSync(file)) || 'gemini';

const geminiMode = (process.env.RELAY_GEMINI_MODE || 'auto').toLowerCase();
const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const openAiKey = process.env.OPENAI_API_KEY;
export const openAiChatMode = process.env.RELAY_OPENAI_CHAT_MODE === 'api' ? 'api' : 'subscription';
const defaultGeminiApiModel = 'gemini-3.8-flash';
const geminiApiModel = process.env.RELAY_GEMINI_MODEL || defaultGeminiApiModel;
const geminiCliModel = process.env.RELAY_GEMINI_CLI_MODEL ||
  (process.env.RELAY_GEMINI_MODEL && !/flash-lite/i.test(process.env.RELAY_GEMINI_MODEL) ? process.env.RELAY_GEMINI_MODEL : '');
const geminiDefaultDailyLimit = Number(process.env.RELAY_GEMINI_DAILY_LIMIT) || 1500;

const codexEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|ANTHROPIC_API_KEY|CODEX_THREAD_ID)$/i.test(key)));
// Claude Code uses the claude.ai login on this machine, so API keys and nested-session markers are removed.
const claudeCodeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CODEX_THREAD_ID|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/i.test(key)));
// Antigravity CLI (agy) uses the personal Google AI Pro OAuth login when API keys are removed.
const agyCliEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CODEX_THREAD_ID|CLAUDECODE|CLAUDE_CODE_ENTRYPOINT)$/i.test(key)));
const claudeCodeTools = 'Read,Glob,Grep';

// Token and cost details ride on each result under a symbol, so schema validation (Object.keys) ignores them.
export const USAGE = Symbol('usage');

const makeObject = fields => ({ type: 'object', properties: fields, required: Object.keys(fields), additionalProperties: false });
const string = { type: 'string' };
const paths = { type: 'array', items: string };
// Subtasks: the lead of a role splits its work into ordered pieces; each piece gets a goal, files and its own acceptance.
const makeSubtask = requireDependencies => {
  const schema = makeObject({ title: string, goal: string, files: paths, acceptance: string });
  schema.properties.dependsOn = { type: 'array', items: { type: 'integer', minimum: 1 } };
  if (requireDependencies) schema.required.push('dependsOn');
  return schema;
};
const makePlanSchema = requireDependencies => {
  const subtasks = { type: 'array', items: makeSubtask(requireDependencies) };
  return makeObject({ backend: string, frontend: string, contract: string, acceptance: string, backendFiles: paths, frontendFiles: paths,
    complexity: { type: 'string', enum: ['simple', 'medium', 'hard'] }, backendTasks: subtasks, frontendTasks: subtasks });
};
export const planSchema = makePlanSchema(false);
// Codex's strict output schema needs every property in required. Use [] for an independent subtask.
const codexPlanSchema = makePlanSchema(true);
// The lead's check of one subtask before the next one starts.
export const subtaskCheckSchema = makeObject({ verdict: { type: 'string', enum: ['pass', 'fix'] }, summary: string, problems: { type: 'array', items: string } });
export const editSchema = makeObject({
  summary: string,
  status: { type: 'string', enum: ['done', 'no_work', 'blocked'] },
  files: { type: 'array', items: makeObject({ path: string, content: string }) },
  edits: { type: 'array', items: makeObject({ path: string, find: string, replace: string }) }
});
export const reviewSchema = makeObject({
  summary: string,
  findings: { type: 'array', items: makeObject({ owner: { type: 'string', enum: ['backend', 'frontend'] }, detail: string }) }
});

export function validate(result, schema) {
  if (schema.type === 'string') return typeof result === 'string' && (!schema.enum || schema.enum.includes(result));
  if (schema.type === 'array') return Array.isArray(result) && result.every(item => validate(item, schema.items));
  if (schema.type === 'integer') return Number.isInteger(result) && (schema.minimum === undefined || result >= schema.minimum);
  return Boolean(result && typeof result === 'object' && !Array.isArray(result) &&
    schema.required.every(key => Object.hasOwn(result, key)) &&
    Object.entries(result).every(([key, value]) => Object.hasOwn(schema.properties, key) && validate(value, schema.properties[key])));
}

const modelRejectionPatterns = [
  /\b(?:model_not_found|unsupported_model|invalid_model|modelNotFoundError|unsupportedModelError)\b/i,
  /\b(?:unknown model|invalid model|unsupported model|no such model|issue with the selected model)\b/i,
  /(?:no|not have|denied) access to (?:the |this |that )?model\b/i,
  /\bmodels?\b[^\r\n]*(?:not[ -](?:found|supported|available|accessible|allowed|recognized|exist|enabled)|no longer supported|unavailable)/i,
  /\bmodel\b[^\r\n]*(?:doesn't exist|may not exist|cannot be used|you may not have access|access denied)/i
];
const rejectsModel = message => modelRejectionPatterns.some(pattern => pattern.test(message));
const isModelUnavailable = error => error.code === 'RELAY_MODEL_UNAVAILABLE' || rejectsModel(error.message);

function addModelArgument(args, model, configured) {
  if (!model) return;
  if (configured && (/^-/.test(model) || model.includes('\0'))) {
    throw Object.assign(Error('Model ID cannot be passed to the CLI'), { code: 'RELAY_MODEL_UNAVAILABLE' });
  }
  args.push('--model', model);
}

// With no override, the legacy environment and default path run exactly as before.
async function runWithModel(model, legacyModel, defaultModel, run, signal, beforeModelRetry) {
  if (!model) return run(legacyModel);
  const candidates = [...new Set([model, legacyModel, defaultModel])];
  for (const [index, candidate] of candidates.entries()) {
    signal.throwIfAborted();
    try {
      return await run(candidate, true);
    } catch (error) {
      signal.throwIfAborted();
      if (!candidate || !isModelUnavailable(error)) throw error;
      const canRetry = index < candidates.length - 1;
      if (canRetry || index === 0) await beforeModelRetry?.(candidate, canRetry);
      if (!canRetry) throw error;
    }
  }
}

function extractJsonObject(raw) {
  const text = String(raw || '').trim();
  if (!text) throw Error('ไม่มีข้อมูลตอบกลับ');
  try { return JSON.parse(text); } catch {}
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch {}
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try { return JSON.parse(text.slice(first, last + 1)); } catch {}
    for (let i = text.lastIndexOf('{', last); i >= first; i = text.lastIndexOf('{', i - 1)) {
      try { return JSON.parse(text.slice(i, last + 1)); } catch {}
      if (i === 0) break;
    }
  }
  throw Error('ไม่ได้ส่งผลเป็น JSON ที่ถูกต้อง');
}

// The model that did most of the work, from a usage map keyed by model id (Claude Code's modelUsage, Gemini CLI's stats.models).
export function mainModel(usageByModel) {
  if (!usageByModel || typeof usageByModel !== 'object') return null;
  const size = value => {
    const tokens = value?.tokens || value || {};
    return Number(tokens.outputTokens ?? tokens.output_tokens ?? tokens.candidates ?? tokens.total ?? tokens.costUSD ?? 0) || 0;
  };
  const entries = Object.entries(usageByModel);
  if (!entries.length) return null;
  return entries.sort((a, b) => size(b[1]) - size(a[1]))[0][0];
}

const tokenCount = (...values) => values.find(value => Number.isFinite(value) && value >= 0) ?? null;
const tokenFields = {
  inputTokens: 'input_tokens', outputTokens: 'output_tokens',
  cachedInputTokens: 'cached_input_tokens', reasoningOutputTokens: 'reasoning_output_tokens'
};
const withContext = (prompt, context) => context ? prompt + '\nCONTEXT\n' + context : prompt;

const { codexTurn, listCodexModels, withCodex } = createCodexProvider({
  codexBinary, codexEnv, processes, USAGE, tokenCount, tokenFields, isModelUnavailable
});
const { antigravityState, antigravityTurn, listAntigravityModels, refreshAntigravity } = createAntigravityProvider({
  agyBinary, agyEnv: agyCliEnv, processes, USAGE, addModelArgument, rejectsModel,
  extractJsonObject, geminiCliTokens, mainModel
});
const runClaudeCode = createClaudeProcessRunner(processes, claudeCodeBinary, claudeCodeEnv);
const { claudeCodeState, claudeCodeTurn, refreshClaudeCode: refreshClaudeOnly } = createClaudeProvider({
  runClaudeCode, claudeCodeTools, USAGE, addModelArgument, rejectsModel, extractJsonObject, mainModel
});
const { geminiCliState, shouldUseCli, geminiCliTurn, geminiApiTurn, refreshGemini, geminiQuota } = createGeminiProvider({
  processes, agyBinary, agyCliEnv, geminiBinary, geminiMode, geminiKey, geminiDefaultDailyLimit,
  USAGE, addModelArgument, rejectsModel, extractJsonObject, mainModel
});

export { refreshAntigravity, refreshGemini };

export function refreshClaudeCode(cwd) {
  void refreshGemini(cwd);
  return refreshClaudeOnly(cwd);
}

let codex = { ready: false, windows: [], updatedAt: null, note: 'กำลังตรวจการเชื่อมต่อ' };
let refreshInFlight;
export function refreshCodex(cwd) {
  refreshInFlight ??= withCodex(cwd, AbortSignal.timeout(12_000), async rpc => {
    const { account } = await rpc.request('account/read', { refreshToken: false });
    if (!account) throw Error('ต้องลงชื่อเข้าใช้ Codex');
    const data = await rpc.request('account/rateLimits/read').catch(() => null);
    const buckets = data?.rateLimitsByLimitId;
    const limit = buckets?.codex || data?.rateLimits;
    codex = { ready: true, accountType: account.type, windows: [limit?.primary, limit?.secondary].filter(x => Number.isFinite(x?.usedPercent)).map(x => ({
      label: x.windowDurationMins ? `${x.windowDurationMins / 60} ชม.` : 'รอบปัจจุบัน',
      remaining: Math.max(0, 100 - x.usedPercent), resetAt: x.resetsAt ? x.resetsAt * 1000 : null
    })), updatedAt: Date.now(), note: limit ? '' : 'ยังไม่มีข้อมูลโควตาจาก Codex' };
  }).catch(error => { codex = { ...codex, ready: false, accountType: null, note: error.message }; }).finally(() => { refreshInFlight = null; });
  return refreshInFlight;
}

void refreshGemini();

export async function listModels(cwd) {
  return {
    claudecode: ['opus', 'sonnet', 'haiku'],
    codex: await listCodexModels(cwd),
    gemini: [defaultGeminiApiModel, 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite'],
    antigravity: await listAntigravityModels(cwd)
  };
}

// Largest encoded request (UTF-8 bytes) a provider accepts; Infinity when it has no such limit.
// Only the Gemini / Antigravity CLI path is limited, the same limit that raises RELAY_CONTEXT_TOO_LARGE.
export function contextLimit(provider) {
  return provider === 'gemini' && shouldUseCli() ? GEMINI_CLI_CONTEXT_LIMIT : Infinity;
}
export const exceedsContext = (provider, bytes) => bytes > contextLimit(provider);

export function contextSizeError(provider, limit) {
  const label = provider === 'gemini' ? 'Gemini CLI' : names[provider];
  return Object.assign(
    Error('บริบทเกินขนาดที่ส่งให้ ' + label + ' ได้ (' + limit + ' ไบต์) ระบบจะลอง AI ตัวถัดไปที่พร้อมใช้'),
    { code: 'RELAY_CONTEXT_TOO_LARGE' }
  );
}

// Measure the encoded input after the same packing the CLI uses at execution time.
export function contextBytesFor(provider, prompt, schema, { context, geminiCliContext, trimReviewDiff, limit } = {}) {
  if (provider !== 'gemini' || !shouldUseCli()) return Buffer.byteLength(withContext(prompt, context), 'utf8');
  const encode = geminiCliEncoder(prompt, schema, (geminiCliState().backend || 'agy') === 'agy');
  return Buffer.byteLength(fitGeminiCliInput(geminiCliContext ?? context, encode, limit, trimReviewDiff), 'utf8');
}

export function quota(settings, usage, now = Date.now()) {
  return {
    claudecode: { name: names.claudecode, mode: 'Claude Code CLI', source: 'provider', ...claudeCodeState() },
    gemini: geminiQuota(names.gemini, settings, usage, now),
    codex: { name: names.codex, mode: 'Codex App Server', source: 'provider', ...codex },
    antigravity: { name: names.antigravity, mode: 'Antigravity CLI', source: 'provider', ...antigravityState() }
  };
}

// Chat can use only transports that can disable their native tools and session customization.
// Model the OpenAI API path uses when none is configured, so a key alone is enough (panel mode).
export function defaultChatModel(provider) {
  if (provider !== 'codex') return undefined;
  if (openAiChatMode === 'api') return process.env.RELAY_OPENAI_CHAT_MODEL?.trim() || 'gpt-5-mini';
  return process.env.RELAY_CODEX_CHAT_MODEL?.trim() || '';
}

export function canGenerateChat(provider, model, settings, usage, now = Date.now()) {
  if (provider === 'claudecode') return claudeCodeState().ready;
  if (provider === 'antigravity') {
    const info = antigravityState();
    return info.ready && !info.windows.some(window => window.remaining <= 0 && (!window.resetAt || window.resetAt > now));
  }
  if (provider === 'codex') {
    if (openAiChatMode === 'api') return Boolean(openAiKey && model);
    return codex.ready && codex.accountType === 'chatgpt' &&
      !codex.windows.some(window => window.remaining <= 0 && (!window.resetAt || window.resetAt > now));
  }
  return provider === 'gemini' && Boolean(geminiKey) &&
    (usage[pacificDay(now)] || 0) < (settings.geminiDailyLimit || geminiDefaultDailyLimit);
}

export async function generateChat(provider, cwd, prompt, schema, signal, { context, model, onUsage, projectCwd, onProgress, panel }) {
  signal.throwIfAborted();
  const input = withContext(prompt, context);
  let result;
  if (provider === 'claudecode') {
    const selected = model || process.env.RELAY_CLAUDE_CODE_MODEL || '';
    result = await claudeCodeTurn(cwd, input, schema, signal, false, selected, Boolean(model),
      { chat: true, panel, projectCwd, onProgress });
  } else if (provider === 'antigravity') {
    const selected = model || process.env.RELAY_ANTIGRAVITY_MODEL || '';
    result = await antigravityTurn(cwd, input, schema, signal, false, selected, Boolean(model),
      { chat: true, panel, projectCwd, onProgress });
  } else if (provider === 'gemini' && geminiKey) {
    const { output } = await geminiApiTurn(input, schema, signal, onUsage, model || geminiApiModel);
    result = JSON.parse(output);
  } else if (provider === 'codex' && openAiChatMode === 'subscription') {
    const chatDirectory = await mkdtemp(path.join(tmpdir(), 'relay-chat-'));
    try {
      const turn = await codexTurn(chatDirectory, input, schema, signal, false, model, undefined, true);
      result = JSON.parse(turn.output);
    } finally {
      await rmdir(chatDirectory).catch(() => {});
    }
  } else if (provider === 'codex' && openAiKey && model) {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + openAiKey },
      body: JSON.stringify({
        model, input, store: false, tools: [], tool_choice: 'none',
        text: { format: { type: 'json_schema', name: 'relay_chat', strict: true, schema } }
      })
    });
    if (!response.ok) {
      const error = Error('OpenAI HTTP ' + response.status);
      if (response.status === 429) error.cooldown = (Number(response.headers.get('retry-after')) || 60) * 1000;
      throw error;
    }
    const data = await response.json();
    const output = data.output?.filter(item => item.type === 'message')
      .flatMap(item => item.content).filter(part => part.type === 'output_text').map(part => part.text).join('');
    result = JSON.parse(output);
  } else {
    throw Error('ไม่มีช่องทางเรียกโมเดลสำหรับแชตที่ปิดเครื่องมือในตัวได้');
  }
  signal.throwIfAborted();
  if (!validate(result, schema)) throw Error('AI ส่งข้อมูลแชตไม่ตรงกับรูปแบบที่กำหนด');
  return result;
}

// geminiCliContext replaces context on the Gemini / Antigravity CLI path, for example a snapshot built for its size limit.
export async function generate(provider, cwd, prompt, schema, jobSignal, onUsage, {
  write = false, context, geminiCliContext, model, beforeModelRetry, onReviewDiffTruncated, onProgress
} = {}) {
  if (provider === 'gemini' && !geminiCliState().updatedAt) await refreshGemini(cwd);
  if (provider === 'antigravity' && !antigravityState().updatedAt) await refreshAntigravity(cwd);
  const useCli = provider === 'gemini' && shouldUseCli();
  // Agents that read the repo themselves (Claude Code, Codex, Antigravity, Gemini CLI) get 15 minutes; one-shot API calls get 4.
  const timeoutMs = (provider === 'claudecode' || provider === 'codex' || provider === 'antigravity' || useCli) ? 900_000 : 240_000;
  const signal = AbortSignal.any([jobSignal, AbortSignal.timeout(timeoutMs)]);
  const fullPrompt = withContext(prompt, context);
  const tryModel = (legacyModel, defaultModel, run) => runWithModel(model, legacyModel, defaultModel, run, signal, beforeModelRetry);

  let result, diffTruncated, usage;
  if (provider === 'claudecode') {
    result = await tryModel(process.env.RELAY_CLAUDE_CODE_MODEL || '', '', (selected, configured) =>
      claudeCodeTurn(cwd, fullPrompt, schema, signal, write, selected, configured));
  } else if (provider === 'antigravity') {
    result = await tryModel(process.env.RELAY_ANTIGRAVITY_MODEL || '', '', (selected, configured) =>
      antigravityTurn(cwd, fullPrompt, schema, signal, write, selected, configured, { onProgress }));
  } else if (useCli) {
    ({ result, diffTruncated } = await tryModel(geminiCliModel, '', (selected, configured) =>
      geminiCliTurn(cwd, prompt, geminiCliContext ?? context, schema, signal, onUsage, selected, configured,
        Boolean(onReviewDiffTruncated))));
  } else {
    let output;
    if (provider === 'codex') {
      const turn = await codexTurn(cwd, fullPrompt, schema === planSchema ? codexPlanSchema : schema, signal, write,
        model || process.env.RELAY_CODEX_MODEL, beforeModelRetry, false, onProgress);
      output = turn.output;
      usage = turn.usage;
    } else {
      ({ output, usage } = await tryModel(geminiApiModel, defaultGeminiApiModel, selected =>
        geminiApiTurn(fullPrompt, schema, signal, onUsage, selected)));
    }
    try { result = JSON.parse(output); } catch {
      const error = Error(names[provider] + ' ส่ง JSON ไม่สมบูรณ์');
      if (usage) error[USAGE] = usage;
      throw error;
    }
    if (result && typeof result === 'object') result[USAGE] = usage;
  }
  if (!validate(result, schema)) {
    const error = Error(names[provider] + ' ส่งข้อมูลไม่ตรงกับรูปแบบที่กำหนด');
    const measured = result?.[USAGE] ?? usage;
    if (measured) error[USAGE] = measured;
    throw error;
  }
  if (diffTruncated) onReviewDiffTruncated();
  return result;
}
