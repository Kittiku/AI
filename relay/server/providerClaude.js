const claudeCodeLimitLabels = { session: '5 ชม.', weekly_all: '7 วัน' };

export function createClaudeProvider({
  runClaudeCode, claudeCodeTools, USAGE, addModelArgument, rejectsModel, extractJsonObject, mainModel
}) {
  let claudeCode = { ready: false, windows: [], updatedAt: null, note: 'กำลังตรวจการเชื่อมต่อ' };
  let claudeCodeInFlight;
  let claudeCodeBilling = 'subscription';

  // write: Claude Code may also use Edit and Write on files in cwd; it still has no shell.
  async function claudeCodeTurn(cwd, prompt, schema, signal, write, model, configured, { chat = false, panel = false, projectCwd, onProgress } = {}) {
    const streamChat = chat && !panel;
    const readProject = chat && Boolean(projectCwd);
    const tools = write ? claudeCodeTools + ',Edit,Write' : claudeCodeTools;
    const chatSettings = { disableAllHooks: true };
    if (readProject) {
      chatSettings.disableClaudeAiConnectors = true;
      chatSettings.permissions = { blockReadsOutsideWorkingDirectories: true };
    }
    const args = chat ? [
      '-p', 'Answer the Relay chat request provided on stdin.',
      '--output-format', streamChat ? 'stream-json' : 'json', ...(streamChat ? ['--verbose'] : []),
      '--safe-mode', '--tools', readProject ? claudeCodeTools : '',
      ...(readProject ? ['--allowedTools', claudeCodeTools] : []), '--disallowedTools', readProject ? 'mcp__*' : '*',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--settings', JSON.stringify(chatSettings), '--disable-slash-commands', '--no-chrome',
      '--max-turns', readProject ? '12' : '1', '--no-session-persistence'
    ] : ['-p', write ? 'Complete the Relay request provided on stdin. Edit files only inside the current directory.' :
      'Complete the Relay request provided on stdin. Use the files in the current directory only as read-only reference.',
      '--output-format', 'json', '--json-schema', JSON.stringify(schema),
      '--tools', tools, '--allowedTools', tools, ...(write ? ['--permission-mode', 'acceptEdits'] : []),
      '--max-turns', String(Number(process.env.RELAY_CLAUDE_CODE_MAX_TURNS) || 40), '--no-session-persistence'];
    addModelArgument(args, model, configured);
    const { code, stdout, stderr, result } = await runClaudeCode(args, {
      cwd: readProject ? projectCwd : cwd, input: prompt, signal, streamChat, projectCwd, onProgress
    });
    let data = result;
    if (!streamChat) {
      try { data = JSON.parse(stdout.trim().split('\n').at(-1)); } catch {}
    }
    if (!data) {
      const error = Error(`Claude Code ไม่ได้ส่งผล JSON (exit ${code}) ${(stderr || stdout).trim().slice(0, 600)}`);
      if (configured && model && rejectsModel(stderr || stdout)) error.code = 'RELAY_MODEL_UNAVAILABLE';
      throw error;
    }
    if (chat && code === 0 && !data.is_error) return extractJsonObject(data.result);
    if (!chat && data.structured_output && !data.is_error) {
      const tokens = data.usage || {};
      data.structured_output[USAGE] = {
        inputTokens: (tokens.input_tokens || 0) + (tokens.cache_read_input_tokens || 0) + (tokens.cache_creation_input_tokens || 0),
        outputTokens: tokens.output_tokens || 0,
        costUsd: Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : null,
        billing: claudeCodeBilling,
        model: mainModel(data.modelUsage) || model || null
      };
      return data.structured_output;
    }
    const message = String(data.result || data.subtype || stderr || 'ไม่มีผลลัพธ์ตาม schema').trim();
    const error = Error('Claude Code: ' + message.slice(0, 700));
    if (configured && model && (rejectsModel(message) || rejectsModel(stderr))) error.code = 'RELAY_MODEL_UNAVAILABLE';
    if (/usage limit|rate limit|limit reached|overloaded|429/i.test(message)) error.cooldown = 15 * 60_000;
    throw error;
  }

  // "/usage" is a local Claude Code command: it reads plan limits without calling the model.
  async function readClaudeCodeLimits(cwd) {
    const { stdout } = await runClaudeCode(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'],
      { cwd, signal: AbortSignal.timeout(20_000) });
    for (const line of stdout.split('\n')) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const limits = message.usage_report?.rate_limits?.limits;
      if (Array.isArray(limits)) return limits.filter(limit => claudeCodeLimitLabels[limit.kind] && Number.isFinite(limit.percent)).map(limit => ({
        label: claudeCodeLimitLabels[limit.kind],
        remaining: Math.max(0, Math.min(100, 100 - limit.percent)),
        resetAt: Date.parse(limit.resets_at) || null
      }));
    }
    return null;
  }

  function refreshClaudeCode(cwd) {
    claudeCodeInFlight ??= (async () => {
      const { code, stdout } = await runClaudeCode(['auth', 'status'], { cwd, signal: AbortSignal.timeout(15_000) });
      let status = {};
      try { status = JSON.parse(stdout); } catch {}
      const method = status.authMethod;
      if (code !== 0 || method === 'none') throw Error('ต้องลงชื่อเข้าใช้ Claude Code ด้วย claude auth login');
      claudeCodeBilling = method === 'claude.ai' ? 'subscription' : 'api';
      if (method && method !== 'claude.ai') {
        claudeCode = { ready: true, windows: [], updatedAt: Date.now(), note: 'ลงชื่อเข้าใช้แบบ ' + method + ' (อาจคิดค่าบริการตาม API)' };
        return;
      }
      const windows = await readClaudeCodeLimits(cwd).catch(() => null);
      claudeCode = { ready: true, windows: windows || [], updatedAt: Date.now(),
        note: windows?.length ? '' : 'ยังอ่านโควตาจาก Claude Code ไม่ได้' };
    })().catch(error => { claudeCode = { ...claudeCode, ready: false, note: error.message }; })
      .finally(() => { claudeCodeInFlight = null; });
    return claudeCodeInFlight;
  }

  return {
    claudeCodeState: () => claudeCode,
    claudeCodeTurn,
    refreshClaudeCode
  };
}
