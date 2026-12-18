import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const agyModelIdPattern = /^[a-z0-9][a-z0-9._-]{1,119}$/i;
const readOnlyDeny = ['command(*)', 'write_file(*)', 'edit_file(*)'];
const noToolDeny = ['command(*)', 'write_file(*)', 'edit_file(*)', 'read_file(*)'];
const editDeny = ['command(*)'];

export function parseAgyUsage(stdout) {
  const groups = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const [group = '', rawLabel = '', percentText = '', resetIso = ''] = line.split('\t');
    const match = percentText.trim().match(/^(\d+(?:\.\d+)?)%$/);
    if (!match) continue;
    const remaining = Math.max(0, Math.min(100, Number(match[1])));
    const trimmedLabel = rawLabel.trim();
    const label = /five\s*hour|5\s*hour/i.test(trimmedLabel) ? '5 ชม.'
      : /weekly|7\s*day/i.test(trimmedLabel) ? '7 วัน'
      : trimmedLabel || 'รอบปัจจุบัน';
    const resetAt = resetIso.trim() ? (Date.parse(resetIso.trim()) || null) : null;
    groups.push({ group: group.trim(), label, remaining, resetAt });
  }
  if (!groups.length) return [];
  const geminiRows = groups.filter(row => /gemini/i.test(row.group));
  const selected = geminiRows.length ? geminiRows : groups;
  const rank = label => label === '5 ชม.' ? 0 : label === '7 วัน' ? 1 : 2;
  return selected
    .slice()
    .sort((a, b) => rank(a.label) - rank(b.label))
    .map(({ label, remaining, resetAt }) => ({ label, remaining, resetAt }));
}

export function parseAgyModels(stdout) {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const id = line.split('\t')[0].trim();
    if (!agyModelIdPattern.test(id) || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
  }
  return models;
}

export function createAntigravityProvider({
  agyBinary, agyEnv, processes, USAGE, addModelArgument, rejectsModel,
  extractJsonObject, geminiCliTokens, mainModel
}) {
  let state = { ready: false, windows: [], updatedAt: null, note: 'กำลังตรวจการเชื่อมต่อ' };
  let refreshInFlight;
  let modelListInFlight;

  function runAgyCommand(args, { cwd, input = '', signal, stopOnResult = false, onEvent }) {
    return new Promise((resolve, reject) => {
      const child = processes.spawn(agyBinary, args, {
        cwd, env: agyEnv, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const done = payload => {
        if (settled) return;
        settled = true;
        resolve(payload);
      };
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
      child.on('error', error => {
        if (settled) return;
        settled = true;
        reject(error.code === 'ENOENT'
          ? Error('ไม่พบคำสั่ง agy ติดตั้ง Antigravity CLI (irm https://antigravity.google/cli/install.ps1 | iex) หรือตั้งค่า RELAY_AGY_BIN')
          : error);
      });
      child.stdin.on('error', () => {});
      child.on('close', code => done({ code, stdout, stderr }));
      if (stopOnResult || onEvent) {
        const lines = createInterface({ input: child.stdout });
        lines.on('line', line => {
          let event;
          try { event = JSON.parse(line); } catch { return; }
          onEvent?.(event);
          if (stopOnResult && event.event === 'result') {
            done({ code: 0, stdout: line, stderr, resultEvent: event.result });
            lines.close();
            child.kill();
          }
        });
      }
      child.stdin.end(input);
    });
  }

  function refreshAntigravity(cwd = process.cwd()) {
    refreshInFlight ??= (async () => {
      const version = await runAgyCommand(['--version'], { cwd, signal: AbortSignal.timeout(8_000) })
        .catch(error => ({ code: -1, stderr: error.message, stdout: '' }));
      if (version.code !== 0) {
        state = {
          ready: false,
          windows: [],
          updatedAt: Date.now(),
          note: 'ติดตั้ง Antigravity CLI (irm https://antigravity.google/cli/install.ps1 | iex) หรือตั้งค่า RELAY_AGY_BIN'
        };
        return;
      }
      const usage = await runAgyCommand(['usage'], { cwd, signal: AbortSignal.timeout(15_000) })
        .catch(error => ({ code: -1, stderr: error.message, stdout: '' }));
      const detail = (usage.stderr || usage.stdout || '').trim();
      if (usage.code !== 0 && /auth|login|sign in|unauthenticated|credential/i.test(detail)) {
        state = {
          ready: false,
          windows: [],
          updatedAt: Date.now(),
          note: 'ต้องลงชื่อเข้าใช้ Antigravity CLI ด้วยคำสั่ง agy login'
        };
        return;
      }
      const windows = usage.code === 0 ? parseAgyUsage(usage.stdout) : [];
      state = {
        ready: true,
        windows,
        updatedAt: Date.now(),
        note: windows.length ? '' : 'ยังอ่านโควตาจาก Antigravity CLI ไม่ได้'
      };
    })().finally(() => { refreshInFlight = null; });
    return refreshInFlight;
  }

  function listAntigravityModels(cwd = process.cwd()) {
    modelListInFlight ??= runAgyCommand(['models'], { cwd, signal: AbortSignal.timeout(12_000) })
      .then(({ code, stdout }) => code === 0 ? parseAgyModels(stdout) : [])
      .catch(() => [])
      .finally(() => { modelListInFlight = null; });
    return modelListInFlight;
  }

  function extractResultPayload(resultEvent, stdout, meta) {
    let outer = resultEvent;
    if (!outer) {
      for (const line of String(stdout || '').trimEnd().split('\n').reverse()) {
        let parsed;
        try { parsed = JSON.parse(line); } catch { continue; }
        if (parsed.event === 'result' && parsed.result) { outer = parsed.result; break; }
      }
    }
    if (!outer) throw Error('Antigravity CLI ไม่ส่งผลลัพธ์กลับ');
    Object.assign(meta, geminiCliTokens(outer));
    meta.model = mainModel(outer.stats?.models);
    if (typeof outer.model === 'string') meta.model ??= outer.model;
    if (outer.status && outer.status !== 'SUCCESS') {
      throw Error(outer.error || 'Antigravity CLI ไม่ได้ทำงานจนเสร็จ');
    }
    if (outer.error) {
      const message = typeof outer.error === 'string' ? outer.error : (outer.error.message || JSON.stringify(outer.error));
      throw Error(message);
    }
    if (outer.structured_output && typeof outer.structured_output === 'object') return outer.structured_output;
    if (typeof outer.response === 'string') return extractJsonObject(outer.response);
    if (typeof outer.result === 'string') return extractJsonObject(outer.result);
    return outer;
  }

  async function antigravityTurn(cwd, prompt, schema, signal, write, model, configured, {
    chat = false, panel = false, projectCwd, onProgress
  } = {}) {
    const readProject = chat && !panel && Boolean(projectCwd);
    const ephemeralChat = chat && !readProject;
    const settings = {
      permissions: { deny: write ? editDeny : ephemeralChat ? noToolDeny : readOnlyDeny }
    };
    const args = [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      ...(write ? ['--mode', 'accept-edits'] : []),
      '--sandbox',
      '--disable-slash-commands',
      '--settings', JSON.stringify(settings),
      '--json-schema', JSON.stringify(schema)
    ];
    addModelArgument(args, model, configured);

    const preamble = chat
      ? (readProject
        ? 'Answer the Relay chat request below. You may read files inside the current project directory to inspect code, but do not modify files or run shell commands.'
        : 'Answer the Relay chat request below using only the supplied text. Do not call tools, read or modify files, or run shell commands.')
      : (write
        ? 'Complete the Relay request below. Edit files only inside the current directory. Do not run shell commands.'
        : 'Complete the Relay request below. Use the files in the current directory only as read-only reference; do not modify files or run shell commands.');
    const input = JSON.stringify({ event: 'user', message: { content: preamble + '\n\n' + prompt } }) + '\n';

    const tempDir = ephemeralChat ? await mkdtemp(path.join(tmpdir(), 'relay-agy-chat-')) : null;
    const workDir = tempDir || (readProject ? projectCwd : cwd);
    let initModel = null;
    try {
      const { code, stdout, stderr, resultEvent } = await runAgyCommand(args, {
        cwd: workDir,
        input,
        signal,
        stopOnResult: true,
        onEvent(event) {
          if (event.event === 'init' && typeof event.init?.model === 'string') {
            initModel = event.init.model;
          } else if (onProgress && event.event === 'step_update') {
            const stepType = event.step_update?.step_type;
            if (stepType === 'tool') {
              onProgress({ kind: write ? 'edit' : 'read', text: write ? 'กำลังอ่านและแก้ไขไฟล์ใน worktree…' : 'กำลังอ่านโค้ดโปรเจกต์…' });
            } else if (stepType === 'thought' || stepType === 'thinking') {
              onProgress({ kind: 'thinking', text: 'กำลังคิดและวิเคราะห์…' });
            }
          }
        }
      });
      const meta = {};
      const usage = () => ({
        ...meta,
        costUsd: null,
        billing: 'subscription',
        model: meta.model || initModel || model || 'antigravity (ค่าเริ่มต้น)'
      });
      try {
        const result = extractResultPayload(resultEvent, stdout, meta);
        if (code !== 0) throw Error(stderr.trim() || `exit ${code}`);
        if (!chat && result && typeof result === 'object') result[USAGE] = usage();
        return result;
      } catch (parseError) {
        const detail = String(stderr || stdout || parseError.message || `exit ${code}`).trim();
        const error = Error(`Antigravity CLI (exit ${code}): ${detail.slice(0, 700)}`);
        if (meta.inputTokens != null || meta.outputTokens != null) error[USAGE] = usage();
        if (configured && model && [detail, parseError.message, stdout].some(text => rejectsModel(text))) {
          error.code = 'RELAY_MODEL_UNAVAILABLE';
          throw error;
        }
        if (/auth|login|credential|unauthenticated|sign in/i.test(detail)) {
          state = {
            ready: false,
            windows: [],
            updatedAt: Date.now(),
            note: 'ต้องลงชื่อเข้าใช้ Antigravity CLI ด้วยคำสั่ง agy login'
          };
        }
        if (/usage limit|rate limit|quota|resource_exhausted|overloaded|429/i.test(detail)) {
          error.cooldown = 15 * 60_000;
        }
        throw error;
      }
    } finally {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return {
    antigravityState: () => state,
    antigravityTurn,
    listAntigravityModels,
    refreshAntigravity
  };
}
