import { createInterface } from 'node:readline';

export const GEMINI_CLI_CONTEXT_LIMIT = 88_000;

const tokenCount = (...values) => values.find(value => Number.isFinite(value) && value >= 0) ?? null;
function sumTokenCounts(...values) {
  const reported = values.filter(value => value !== null);
  return reported.length ? tokenCount(reported.reduce((sum, value) => sum + value, 0)) : null;
}

const tokenKeys = ['inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningOutputTokens'];
const withContext = (prompt, context) => context ? prompt + '\nCONTEXT\n' + context : prompt;

const quotaDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
export const pacificDay = date => quotaDate.format(date);

export function dailyReset(now) {
  const day = pacificDay(now);
  let low = now;
  let high = now + 26 * 3600_000;
  while (high - low > 1000) {
    const time = Math.floor((low + high) / 2);
    if (pacificDay(time) === day) low = time;
    else high = time;
  }
  return high;
}

function geminiTokenCounts(tokens) {
  const prompt = tokenCount(tokens?.prompt, tokens?.promptTokenCount, tokens?.prompt_token_count);
  const input = tokenCount(tokens?.input, tokens?.inputTokens, tokens?.input_tokens);
  const cached = tokenCount(tokens?.cached, tokens?.cachedContentTokenCount, tokens?.cached_content_token_count,
    tokens?.cacheReadTokens, tokens?.cache_read_tokens, tokens?.cachedInputTokens, tokens?.cached_input_tokens);
  const candidates = tokenCount(tokens?.candidates, tokens?.candidatesTokenCount, tokens?.candidates_token_count);
  const output = tokenCount(tokens?.output, tokens?.outputTokens, tokens?.output_tokens);
  const thoughts = tokenCount(tokens?.thoughts, tokens?.thoughtsTokenCount, tokens?.thoughts_token_count,
    tokens?.thinkingTokens, tokens?.thinking_tokens);
  // Gemini's prompt includes cached input. Antigravity's output already includes thinking.
  const uncachedInput = tokenCount(tokens?.input, tokens?.cacheReadTokens, tokens?.cache_read_tokens) !== null;
  return {
    inputTokens: prompt ?? (input !== null && uncachedInput ? sumTokenCounts(input, cached) : input),
    outputTokens: output ?? sumTokenCounts(candidates, thoughts),
    cachedInputTokens: cached,
    reasoningOutputTokens: thoughts
  };
}

export function geminiCliTokens({ stats, usageMetadata, usage_metadata, usage }) {
  const byModel = Object.values(stats?.models ?? {}).map(value =>
    geminiTokenCounts(value?.tokens ?? value?.usageMetadata ?? value?.usage_metadata ?? value));
  const summaries = [stats?.tokens, stats?.usageMetadata, stats?.usage_metadata, stats?.usage, stats, usageMetadata, usage_metadata, usage]
    .filter(Boolean).map(geminiTokenCounts);
  const totals = {};
  for (const key of tokenKeys) {
    totals[key] = sumTokenCounts(...byModel.map(tokens => tokens[key])) ??
      tokenCount(...summaries.map(tokens => tokens[key]));
  }
  return totals;
}

function geminiContextSizeError(limit) {
  return Object.assign(
    Error('บริบทเกินขนาดที่ส่งให้ Gemini CLI ได้ (' + limit + ' ไบต์) ระบบจะลอง AI ตัวถัดไปที่พร้อมใช้'),
    { code: 'RELAY_CONTEXT_TOO_LARGE' }
  );
}

// Keep the entire encoded CLI request below the size that has caused silent truncation.
// `encode` turns a context string into the exact stdin text; its UTF-8 size is what is measured.
// Integrated reviews can shorten the diff while retaining their plan and checks.
// Required files the snapshot could not include (too large or past its budget) are not an error: they are listed
// first in omittedPaths. Only when the required files that are present, with nothing optional, still exceed the
// limit does this throw RELAY_CONTEXT_TOO_LARGE so the caller can move on to the next AI.
export function fitGeminiCliInput(context, encode, limit = GEMINI_CLI_CONTEXT_LIMIT, trimReviewDiff = false) {
  const fits = text => Buffer.byteLength(text, 'utf8') <= limit;
  const oversized = text => Object.assign(geminiContextSizeError(limit), { bytes: Buffer.byteLength(text, 'utf8') });
  const input = encode(context);
  if (fits(input)) return input;
  let data = null;
  try { data = context ? JSON.parse(context) : null; } catch {}
  if (trimReviewDiff && typeof data?.diff === 'string' && data.diff.length) {
    const packDiff = count => encode(JSON.stringify({
      ...data, diff: data.diff.slice(0, count).replace(/[\uD800-\uDBFF]$/, ''), truncated: true
    }));
    const minimum = packDiff(0);
    if (!fits(minimum)) throw oversized(minimum);
    return largest(0, data.diff.length - 1, packDiff);
  }
  const repo = data?.repo;
  if (!repo || !Array.isArray(repo.files)) throw oversized(input);

  const key = name => String(name).replaceAll('\\', '/').toLowerCase();
  const requiredPaths = Array.isArray(repo.requiredPaths) ? repo.requiredPaths : [];
  const needed = new Set(requiredPaths.map(key));
  const present = new Set(repo.files.map(file => key(file.path)));
  const required = repo.files.filter(file => needed.has(key(file.path)));
  const optional = repo.files.filter(file => !needed.has(key(file.path)));
  const missingRequired = [...new Set(requiredPaths.filter(name => !present.has(key(name))))];
  const earlierOmitted = Array.isArray(repo.omittedPaths) ? repo.omittedPaths : [];
  const omittedBase = Number.isFinite(repo.omitted) ? repo.omitted : 0;

  // count: optional files kept (in snapshot order). listed: entries kept in omittedPaths (missing required files first).
  function pack(count, listed) {
    const omittedPaths = [...new Set([...missingRequired, ...optional.slice(count).map(file => file.path), ...earlierOmitted])]
      .slice(0, Math.max(listed, 0));
    return encode(JSON.stringify({ ...data, repo: {
      ...repo, files: [...required, ...optional.slice(0, count)], omitted: omittedBase + optional.length - count, omittedPaths
    } }));
  }
  // Largest n in [low, high] for which make(n) fits; make(low) must already fit.
  function largest(low, high, make) {
    let best = make(low);
    while (low < high) {
      const middle = Math.floor((low + high + 1) / 2);
      const candidate = make(middle);
      if (fits(candidate)) { low = middle; best = candidate; } else high = middle - 1;
    }
    return best;
  }

  const fullList = 100;
  if (fits(pack(0, fullList))) return largest(0, optional.length, count => pack(count, fullList));
  // No optional file fits: shorten omittedPaths, but keep the required files that are missing listed.
  const minimum = Math.min(missingRequired.length, fullList);
  const smallest = pack(0, minimum);
  if (!fits(smallest)) throw oversized(smallest);
  return largest(minimum, fullList, listed => pack(0, listed));
}

const geminiCliInstruction = schema => [
  'Complete the Relay request below using only the supplied CONTEXT. Do not call tools, read or modify files, or run shell commands.',
  'Return ONLY a single valid JSON object conforming to this exact JSON Schema (no markdown code fences, no explanation):',
  JSON.stringify(schema)
].join(' ');

// The exact stdin text for the Gemini / Antigravity CLI: plain prompt text, or one stream-json user event for agy.
export function geminiCliEncoder(prompt, schema, stream) {
  const instruction = geminiCliInstruction(schema);
  return packed => stream
    ? JSON.stringify({ event: 'user', message: { content: instruction + '\n\n' + withContext(prompt, packed) } }) + '\n'
    : withContext(prompt, packed);
}

export function createGeminiProvider({
  processes, agyBinary, agyCliEnv, geminiBinary, geminiMode, geminiKey, geminiDefaultDailyLimit,
  USAGE, addModelArgument, rejectsModel, extractJsonObject, mainModel
}) {
  let geminiCli = { ready: false, backend: null, updatedAt: null, note: 'กำลังตรวจการเชื่อมต่อ Gemini / Antigravity CLI' };
  let geminiCliInFlight;

  function runCliBinary(binary, args, { cwd, env, input = '', signal, notFoundMessage, stopOnResult = false }) {
    return new Promise((resolve, reject) => {
      const child = processes.spawn(binary, args, { cwd, env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
      child.on('error', error => reject(error.code === 'ENOENT' ? Error(notFoundMessage) : error));
      child.stdin.on('error', () => {});
      child.on('close', code => resolve({ code, stdout, stderr }));
      if (stopOnResult) {
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          if (event.event !== 'result') return;
          resolve({ code: 0, stdout: line, stderr });
          lines.close();
          child.kill();
        });
      }
      child.stdin.end(input);
    });
  }

  function cliJsonResult(outer, meta) {
    if (outer && typeof outer === 'object') {
      Object.assign(meta, geminiCliTokens(outer));
      meta.model = mainModel(outer.stats?.models);
      if (typeof outer.model === 'string') meta.model ??= outer.model;
      if (outer.error) {
        const errMsg = typeof outer.error === 'string' ? outer.error : (outer.error.message || JSON.stringify(outer.error));
        throw Error(errMsg);
      }
      if (outer.structured_output && typeof outer.structured_output === 'object') return outer.structured_output;
      if (typeof outer.response === 'string') return extractJsonObject(outer.response);
      if (typeof outer.result === 'string') return extractJsonObject(outer.result);
    }
    return outer;
  }

  function parseCliJsonOutput(stdout, meta = {}) {
    return cliJsonResult(extractJsonObject(stdout), meta);
  }

  function parseAgyOutput(stdout, meta = {}) {
    for (const line of stdout.trimEnd().split('\n').reverse()) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.event !== 'result') continue;
      if (event.result?.status !== 'SUCCESS') {
        if (event.result) Object.assign(meta, geminiCliTokens(event.result));
        throw Error(event.result?.error || 'Antigravity CLI ไม่ได้ทำงานจนเสร็จ');
      }
      return cliJsonResult(event.result, meta);
    }
    throw Error('Antigravity CLI ไม่ส่งผลลัพธ์กลับ');
  }

  function shouldUseCli() {
    if (geminiMode === 'api' || geminiMode === 'auto') return false;
    if (geminiMode === 'cli' || geminiMode === 'agy') return true;
    return geminiCli.ready;
  }

  async function geminiCliTurn(cwd, prompt, context, schema, signal, onUsage, model, configured, trimReviewDiff) {
    const backend = geminiCli.backend || 'agy';
    const binary = backend === 'agy' ? agyBinary : geminiBinary;
    const label = backend === 'agy' ? 'Antigravity CLI (agy)' : 'Gemini CLI';
    const useStream = backend === 'agy';
    const args = useStream
      ? ['--input-format', 'stream-json', '--output-format', 'stream-json', '--json-schema', JSON.stringify(schema), '--disable-slash-commands']
      : ['-p', geminiCliInstruction(schema), '--output-format', 'json'];
    const encode = geminiCliEncoder(prompt, schema, useStream);
    const input = fitGeminiCliInput(context, encode, undefined, trimReviewDiff);
    addModelArgument(args, model, configured);
    const { code, stdout, stderr } = await runCliBinary(binary, args, {
      cwd,
      env: backend === 'agy' ? agyCliEnv : process.env,
      input,
      signal,
      stopOnResult: useStream,
      notFoundMessage: `ไม่พบคำสั่ง ${backend} ติดตั้ง Antigravity CLI (irm https://antigravity.google/cli/install.ps1 | iex) หรือตั้งค่า GEMINI_API_KEY`
    });
    if (code === 0 && !configured) onUsage?.();
    const meta = {};
    const usage = () => ({ ...meta, costUsd: null, billing: 'subscription',
      model: meta.model || model || (backend === 'agy' ? 'agy (ค่าเริ่มต้น)' : 'gemini-cli (ค่าเริ่มต้น)') });
    try {
      const result = useStream ? parseAgyOutput(stdout, meta) : parseCliJsonOutput(stdout, meta);
      if (code !== 0) throw Error(stderr.trim() || `exit ${code}`);
      if (configured) onUsage?.();
      if (result && typeof result === 'object') result[USAGE] = usage();
      return { result, diffTruncated: trimReviewDiff && input !== encode(context) };
    } catch (parseError) {
      const detail = String(stderr || stdout || parseError.message || `exit ${code}`).trim();
      const error = Error(`${label} (exit ${code}): ${detail.slice(0, 700)}`);
      if (meta.inputTokens != null || meta.outputTokens != null) error[USAGE] = usage();
      if (configured && model && [detail, parseError.message, stdout].some(text => rejectsModel(text))) {
        error.code = 'RELAY_MODEL_UNAVAILABLE';
        throw error;
      }
      if (code === 0 && configured) onUsage?.();
      if (/auth|login|credential|unauthenticated|sign in|no longer supported/i.test(detail)) {
        geminiCli = {
          ready: false,
          backend,
          updatedAt: Date.now(),
          note: 'ต้องลงชื่อเข้าใช้ด้วยคำสั่ง agy ใน PowerShell (หรือตั้งค่า GEMINI_API_KEY ใน .env)'
        };
      }
      if (/usage limit|rate limit|quota|resource_exhausted|overloaded|429/i.test(detail)) error.cooldown = 15 * 60_000;
      throw error;
    }
  }

  async function geminiApiTurn(prompt, schema, signal, onUsage, model) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', responseJsonSchema: schema, maxOutputTokens: 20000 }
      })
    });
    if (response.ok) onUsage?.();
    const data = await response.json();
    if (!response.ok) {
      const error = Error(`Gemini HTTP ${response.status}: ${data.error?.message || 'request failed'}`);
      if (response.status === 404) error.code = 'RELAY_MODEL_UNAVAILABLE';
      error.cooldown = response.status === 429 ? (Number(response.headers.get('retry-after')) || 60) * 1000 : 0;
      throw error;
    }
    return {
      output: data.candidates?.[0]?.content?.parts?.filter(x => !x.thought).map(x => x.text || '').join(''),
      usage: { inputTokens: data.usageMetadata?.promptTokenCount || 0,
        outputTokens: (data.usageMetadata?.candidatesTokenCount || 0) + (data.usageMetadata?.thoughtsTokenCount || 0), costUsd: null, billing: 'api',
        model: data.modelVersion || model }
    };
  }

  function refreshGemini(cwd = process.cwd()) {
    if (geminiMode === 'api' || geminiMode === 'auto') {
      geminiCli = {
        ready: Boolean(geminiKey),
        backend: 'api',
        updatedAt: Date.now(),
        note: geminiKey ? '' : 'ใส่ GEMINI_API_KEY ใน .env (สำหรับ Antigravity CLI ใช้ช่อง Antigravity แทน)'
      };
      return Promise.resolve();
    }
    geminiCliInFlight ??= (async () => {
      // 1. Check Antigravity CLI (agy) — Google's official CLI for Google AI Pro OAuth since June 2026
      const agyCheck = await runCliBinary(agyBinary, ['--version'], {
        cwd,
        env: agyCliEnv,
        signal: AbortSignal.timeout(8_000),
        notFoundMessage: 'ไม่พบ agy'
      }).catch(() => ({ code: -1 }));
      if (agyCheck.code === 0) {
        geminiCli = { ready: true, backend: 'agy', updatedAt: Date.now(), note: '' };
        return;
      }
      // 2. If GEMINI_API_KEY is set, use direct Gemini API (or Gemini CLI with API key)
      if (geminiKey) {
        geminiCli = { ready: true, backend: 'api', updatedAt: Date.now(), note: '' };
        return;
      }
      // 3. Fallback: check standalone gemini CLI
      const gemCheck = await runCliBinary(geminiBinary, ['--version'], {
        cwd,
        env: process.env,
        signal: AbortSignal.timeout(8_000),
        notFoundMessage: 'ไม่พบ gemini'
      }).catch(() => ({ code: -1 }));
      if (gemCheck.code === 0) {
        geminiCli = {
          ready: false,
          backend: 'gemini',
          updatedAt: Date.now(),
          note: 'Gemini CLI ยกเลิกล็อกอินบัญชี AI Pro แล้ว ให้ติดตั้ง Antigravity CLI (agy) หรือใส่ GEMINI_API_KEY ใน .env'
        };
        return;
      }
      geminiCli = {
        ready: false,
        backend: null,
        updatedAt: Date.now(),
        note: 'ติดตั้ง Antigravity CLI (irm https://antigravity.google/cli/install.ps1 | iex) หรือใส่ GEMINI_API_KEY ใน .env'
      };
    })().finally(() => { geminiCliInFlight = null; });
    return geminiCliInFlight;
  }

  function geminiQuota(name, settings, usage, now = Date.now()) {
    const useCli = shouldUseCli();
    const daily = settings.geminiDailyLimit || ((useCli || geminiKey) ? geminiDefaultDailyLimit : 0);
    const used = usage[pacificDay(now)] || 0;
    const ready = useCli ? geminiCli.ready : Boolean(geminiKey);
    const mode = useCli
      ? (geminiCli.backend === 'agy' ? 'Antigravity CLI (Google AI Pro)' : 'Gemini CLI')
      : 'Gemini API';
    const note = useCli
      ? (geminiCli.ready
        ? (settings.geminiDailyLimit ? 'นับเฉพาะคำขอจาก Relay' : `โควตา AI Pro ${daily} คำขอ/วัน (นับเฉพาะ Relay)`)
        : geminiCli.note)
      : (geminiKey ? (settings.geminiDailyLimit ? 'นับเฉพาะคำขอจาก Relay' : `เพดานเริ่มต้น ${daily} คำขอ/วัน (นับเฉพาะ Relay)`) : geminiCli.note || 'ต้องตั้งค่า GEMINI_API_KEY');
    return {
      name,
      ready,
      mode,
      source: 'estimate',
      updatedAt: now,
      windows: (ready && daily) ? [{ label: `${used} / ${daily} คำขอต่อวัน`, remaining: Math.max(0, (daily - used) / daily * 100), resetAt: dailyReset(now) }] : [],
      note
    };
  }

  return {
    geminiCliState: () => geminiCli,
    shouldUseCli,
    geminiCliTurn,
    geminiApiTurn,
    refreshGemini,
    geminiQuota
  };
}
