import { createInterface } from 'node:readline';

export function createCodexProvider({
  codexBinary, codexEnv, processes, USAGE, tokenCount, tokenFields, isModelUnavailable
}) {
  function codexRpc(cwd, signal, chatOnly) {
    const args = ['app-server'];
    const env = { ...codexEnv };
    if (chatOnly) {
      delete env.OPENAI_API_KEY;
      delete env.CODEX_ACCESS_TOKEN;
      for (const feature of ['shell_tool', 'apps', 'plugins', 'hooks', 'memories', 'multi_agent', 'view_image']) args.push('--disable', feature);
      args.push('-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-c', 'skills.include_instructions=false');
    }
    const processHandle = processes.spawn(codexBinary, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: processHandle.stdout });
    const requests = new Map();
    let listener = () => {};
    let fail = () => {};
    let nextId = 0;
    let terminalError;
    let diagnostics = '';
    const close = () => { lines.close(); processHandle.kill(); };
    const abort = () => { stop(signal.reason); close(); };
    function stop(error) {
      if (terminalError) return;
      terminalError = error;
      for (const { reject } of requests.values()) reject(error);
      requests.clear();
      fail(error);
    }
    processHandle.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-1000); });
    processHandle.on('error', stop);
    processHandle.stdin.on('error', stop);
    processHandle.on('close', code => stop(Error(`Codex App Server ปิดการเชื่อมต่อ (${code}) ${diagnostics.trim()}`)));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method && typeof message.id !== 'undefined') {
        processHandle.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Interactive requests are unavailable in Relay.' } }) + '\n');
        return;
      }
      const pending = requests.get(message.id);
      if (pending) {
        requests.delete(message.id);
        if (message.error) pending.reject(Error(message.error.message || 'Codex RPC error'));
        else pending.resolve(message.result);
      } else if (message.method) listener(message);
    });
    return {
      request(method, params) {
        if (terminalError) return Promise.reject(terminalError);
        const id = ++nextId;
        return new Promise((resolve, reject) => {
          requests.set(id, { resolve, reject });
          processHandle.stdin.write(JSON.stringify({ id, method, params }) + '\n');
        });
      },
      notify(method) { processHandle.stdin.write(JSON.stringify({ method }) + '\n'); },
      events(onMessage, onError) { listener = onMessage; fail = onError; },
      close() { signal.removeEventListener('abort', abort); close(); }
    };
  }

  async function withCodex(cwd, signal, task, chatOnly = false) {
    const rpc = codexRpc(cwd, signal, chatOnly);
    try {
      await rpc.request('initialize', { clientInfo: { name: 'relay', title: 'Relay', version: '0.1.0' } });
      rpc.notify('initialized');
      return await task(rpc);
    } finally { rpc.close(); }
  }

  const codexModelId = model => model?.model ?? model?.id;
  const requestCodexModels = (rpc, cursor) => rpc.request('model/list', {
    includeHidden: false, limit: 50, ...(cursor ? { cursor } : {})
  });

  let modelListInFlight;
  function listCodexModels(cwd) {
    modelListInFlight ??= withCodex(cwd, AbortSignal.timeout(12_000), async rpc => {
      const { account } = await rpc.request('account/read', { refreshToken: false });
      if (!account) return [];

      const models = new Set();
      const seenCursors = new Set();
      let cursor;
      do {
        const { data, nextCursor } = await requestCodexModels(rpc, cursor);
        if (!Array.isArray(data)) throw Error('Codex returned an invalid model list');
        for (const entry of data) {
          const id = codexModelId(entry);
          if (!entry?.hidden && typeof id === 'string' && id.trim()) models.add(id);
        }
        cursor = nextCursor;
        if (cursor && seenCursors.has(cursor)) throw Error('Codex returned a repeated model list cursor');
        seenCursors.add(cursor);
      } while (cursor);
      return [...models];
    }).catch(() => []).finally(() => { modelListInFlight = null; });
    return modelListInFlight;
  }

  // On cancel, rethrow the turn's own error when it carries measured usage, so the step still records its tokens.
  function throwIfAbortedKeepingUsage(signal, error) {
    if (!signal.aborted) return;
    if (error?.[USAGE]) throw error;
    signal.throwIfAborted();
  }

  let lastCodexModel;
  async function codexTurn(cwd, prompt, schema, signal, write, model, beforeModelRetry, chatOnly = false, onProgress = null) {
    return withCodex(cwd, signal, async rpc => {
      const threadTotals = new Map();
      let chatConfig;
      if (chatOnly) {
        const { account } = await rpc.request('account/read', { refreshToken: false });
        if (account?.type !== 'chatgpt') throw Error('ลงชื่อเข้าใช้ Codex ด้วยบัญชี ChatGPT เพื่อใช้แชตผ่านแพ็กเกจรายเดือน');
        const { config } = await rpc.request('config/read', { includeLayers: false, cwd });
        chatConfig = { mcp_servers: Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map(name => [name, { enabled: false }])) };
      }
      if (model) {
        signal.throwIfAborted();
        try {
          return await runCodexModel(rpc, threadTotals, cwd, model, prompt, schema, write, chatConfig, onProgress);
        } catch (error) {
          throwIfAbortedKeepingUsage(signal, error);
          if (!isModelUnavailable(error)) throw error;
          await beforeModelRetry?.(model, true);
        }
      }
      signal.throwIfAborted();
      const { data: models } = await requestCodexModels(rpc);
      const modelIds = models.map(codexModelId);
      const recommended = models.find(model => model.isDefault);
      const candidates = new Set([
        modelIds.includes(lastCodexModel) && lastCodexModel, codexModelId(recommended), ...modelIds
      ].filter(Boolean));
      candidates.delete(model);
      for (const candidate of candidates) {
        signal.throwIfAborted();
        try {
          const result = await runCodexModel(rpc, threadTotals, cwd, candidate, prompt, schema, write, chatConfig, onProgress);
          lastCodexModel = candidate;
          return result;
        } catch (error) {
          if (!/model_not_found|model.+not supported when using Codex with a ChatGPT account/i.test(error.message)) throw error;
          throwIfAbortedKeepingUsage(signal, error);
          candidates.delete(candidate);
          if (model && candidates.size) await beforeModelRetry?.();
        }
      }
      throw Error('Codex ไม่พบโมเดลที่บัญชีนี้อนุญาตให้ใช้ ตรวจว่า Codex CLI เป็นเวอร์ชันล่าสุดแล้วลองอีกครั้ง');
    }, chatOnly);
  }

  // write: Codex may change files inside cwd (its workspace-write sandbox); otherwise it can only read.
  async function runCodexModel(rpc, threadTotals, cwd, model, prompt, schema, write, chatConfig, onProgress = null) {
    const { thread, model: threadModel } = await rpc.request('thread/start', {
      cwd, model, sandbox: write ? 'workspace-write' : 'read-only', approvalPolicy: 'never', ephemeral: true,
      ...(chatConfig ? { config: chatConfig, developerInstructions: 'Answer from the supplied conversation and context. Return the requested structured output. Do not use tools or access files.' } : {})
    });
    const fields = Object.entries(tokenFields);
    const previous = threadTotals.get(thread.id);
    const baseline = previous || thread.turns?.length
      ? { ...previous }
      : Object.fromEntries(fields.map(([key]) => [key, 0]));
    const totals = { ...baseline };
    threadTotals.set(thread.id, totals);
    const usage = { costUsd: null, billing: 'subscription', model: threadModel || model };
    for (const [key] of fields) usage[key] = null;

    const sawTotal = {};
    let output = '';
    let completed = false;
    // Register the listener before writing turn/start. Notifications can arrive before its reply.
    const started = Promise.resolve().then(() => rpc.request('turn/start', {
      threadId: thread.id, input: [{ type: 'text', text: prompt }], outputSchema: schema
    }));
    const completion = new Promise((resolve, reject) => {
      rpc.events(({ method, params }) => {
        if (!params) return;
        const threadId = params.threadId ?? params.thread_id ?? params.conversationId ?? params.conversation_id;
        if (threadId !== thread.id) return;
        started.then(({ turn }) => {
          if (completed) return;
          const eventTurnId = params.turnId ?? params.turn_id ?? params.turn?.id ??
            (method === 'codex/event/token_count' ? params.id : undefined);
          if (turn?.id != null && eventTurnId != null && eventTurnId !== turn.id) return;

          if (method === 'thread/tokenUsage/updated' || method === 'codex/event/token_count') {
            const info = params.tokenUsage ?? params.token_usage ?? params.msg?.info ?? params.info;
            const total = info?.total ?? info?.totalTokenUsage ?? info?.total_token_usage;
            const last = info?.last ?? info?.lastTokenUsage ?? info?.last_token_usage;
            for (const [key, snakeCase] of fields) {
              const count = tokenCount(total?.[key], total?.[snakeCase]);
              const increment = tokenCount(last?.[key], last?.[snakeCase]);
              if (count !== null) {
                // A reused thread without a known baseline can recover it from the first update.
                if (baseline[key] == null && increment !== null) baseline[key] = tokenCount(count - increment);
                const turnCount = baseline[key] == null ? null : tokenCount(count - baseline[key]);
                usage[key] = turnCount ?? usage[key];
                totals[key] = count;
                sawTotal[key] = true;
              } else if (!sawTotal[key] && increment !== null) {
                usage[key] = increment;
              }
            }
          }
          if (onProgress && (method === 'item/started' || method === 'item/completed') && params.item?.type) {
            const type = params.item.type;
            if (type === 'fileChange') {
              const rawPath = params.item.changes?.[0]?.path || params.item.path || '';
              const file = rawPath ? String(rawPath).replaceAll('\\', '/').split('/').slice(-2).join('/') : '';
              onProgress({ kind: 'edit', text: file ? 'กำลังแก้ไฟล์ ' + file : 'กำลังแก้ไขไฟล์…' });
            } else if (type === 'reasoning') {
              onProgress({ kind: 'thinking', text: 'กำลังคิดและวิเคราะห์โค้ด…' });
            } else if (type === 'commandExecution' || type === 'mcpToolCall') {
              onProgress({ kind: 'tool', text: 'กำลังตรวจสอบข้อมูลในโปรเจกต์…' });
            } else if (type === 'agentMessage' && method === 'item/started') {
              onProgress({ kind: 'thinking', text: 'กำลังสรุปผลการทำงาน…' });
            }
          }
          if (method === 'item/completed' && params.item?.type === 'agentMessage') output = params.item.text;
          if (method === 'turn/completed') {
            completed = true;
            if (params.turn.status === 'completed') resolve({ output, usage });
            else reject(Object.assign(Error(params.turn.error?.message || 'Codex turn: ' + params.turn.status), { [USAGE]: usage }));
          }
        }).catch(reject);
      }, error => {
        const measured = fields.some(([key]) => usage[key] != null);
        // Wrap rather than mutate: the error may be a shared AbortError.
        if (measured && error && typeof error === 'object' && !error[USAGE]) {
          const wrapped = new Error(error.message, { cause: error });
          wrapped.name = error.name;
          if (error.code !== undefined) wrapped.code = error.code;
          wrapped[USAGE] = usage;
          reject(wrapped);
        } else reject(error);
      });
    });
    return Promise.all([started, completion]).then(([, result]) => result);
  }

  return { codexTurn, listCodexModels, withCodex };
}
