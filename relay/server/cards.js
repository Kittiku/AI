// Task Card: the structured hand-off from a chat (or any client) to Relay.
// The same JSON Schema is served to MCP clients, so Claude sees exactly what Relay accepts.
const providerIds = ['claudecode', 'codex', 'gemini', 'antigravity'];
const roleIds = ['plan', 'backend', 'frontend', 'review'];
const subtaskRoles = ['backend', 'frontend'];

export const taskCardSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'project', 'goal'],
  properties: {
    version: { type: 'integer', enum: [1], description: 'Card format version. Use 1.' },
    title: { type: 'string', maxLength: 100, description: 'Short job name.' },
    project: { type: 'string', maxLength: 500, description: 'Name of a project saved in Relay, or the absolute path of a Git repository.' },
    type: { type: 'string', enum: ['feature', 'bugfix', 'refactor', 'docs', 'other'] },
    goal: { type: 'string', maxLength: 4000, description: 'What should be true when the job is done.' },
    context: { type: 'string', maxLength: 8000, description: 'Decisions and background agreed in the conversation.' },
    scope: {
      type: 'object', additionalProperties: false,
      properties: {
        include: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 }, description: 'Paths or globs the work should touch.' },
        exclude: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 }, description: 'Paths or globs that must not change.' }
      }
    },
    acceptance: {
      type: 'array', maxItems: 30,
      items: {
        type: 'object', additionalProperties: false, required: ['text'],
        properties: {
          text: { type: 'string', maxLength: 500 },
          check: { type: 'string', enum: ['command', 'review', 'manual'], description: 'command: Relay runs `command` and needs exit code 0. review: the reviewing AI checks it. manual: the user checks it after delivery.' },
          command: { type: 'string', maxLength: 300 }
        }
      }
    },
    subtasks: {
      type: 'array', maxItems: 20,
      description: 'Optional user-defined work breakdown. The configured task limit applies separately to each role.',
      items: {
        type: 'object', additionalProperties: false, required: ['role', 'title', 'goal', 'files', 'acceptance'],
        properties: {
          role: { type: 'string', enum: subtaskRoles },
          title: { type: 'string', maxLength: 120, pattern: '\\S' },
          goal: { type: 'string', maxLength: 2000, pattern: '\\S' },
          files: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 300 } },
          acceptance: { type: 'string', maxLength: 1000, pattern: '\\S' },
          dependsOn: {
            type: 'array', maxItems: 20, items: { type: 'integer', minimum: 1 },
            description: '1-based subtask numbers in the same role, in card order. No self-dependencies or cycles.'
          },
          prefer: { type: 'string', enum: providerIds, description: 'Preferred AI for this subtask.' }
        }
      }
    },
    constraints: { type: 'array', maxItems: 30, items: { type: 'string', maxLength: 500 } },
    routing: {
      type: 'object', additionalProperties: false,
      properties: {
        prefer: { type: 'object', additionalProperties: false, properties: Object.fromEntries(roleIds.map(role => [role, { type: 'string', enum: providerIds }])) },
        profile: { type: 'string', enum: ['balanced', 'fast', 'cheap'], description: 'How automatic routing weighs speed and cost for this job.' },
        budget_usd: { type: 'number', minimum: 0, description: 'Budget for this job in USD. Relay pauses for approval when it is reached.' }
      }
    },
    approvals: {
      type: 'array', maxItems: 3, items: { type: 'string', enum: ['after_plan', 'before_merge'] },
      description: 'after_plan: approve, revise or reject the plan. before_merge: approve or reject merging the result branch.'
    },
    source: {
      type: 'object', additionalProperties: false,
      properties: { kind: { type: 'string', maxLength: 40 }, note: { type: 'string', maxLength: 500 } }
    }
  }
};

// Small JSON Schema checker for the subset used above; returns the first problem as text.
function check(value, schema, where) {
  if (schema.enum && !schema.enum.includes(value)) return `${where} ต้องเป็นค่าใดค่าหนึ่งใน ${schema.enum.join(', ')}`;
  if (schema.type === 'string') {
    if (typeof value !== 'string') return `${where} ต้องเป็นข้อความ`;
    if (schema.maxLength && value.length > schema.maxLength) return `${where} ยาวเกิน ${schema.maxLength} ตัวอักษร`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${where} ต้องเป็นข้อความที่ไม่ว่าง`;
    return '';
  }
  if (schema.type === 'integer' || schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) return `${where} ต้องเป็นตัวเลข`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${where} ต้องไม่น้อยกว่า ${schema.minimum}`;
    return '';
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${where} ต้องเป็นรายการ`;
    if (schema.maxItems && value.length > schema.maxItems) return `${where} มีได้ไม่เกิน ${schema.maxItems} รายการ`;
    for (const [index, item] of value.entries()) { const problem = check(item, schema.items, `${where}[${index}]`); if (problem) return problem; }
    return '';
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return `${where} ต้องเป็น object`;
  for (const key of schema.required || []) if (value[key] === undefined || value[key] === '') return `${where}.${key} จำเป็นต้องมี`;
  for (const [key, item] of Object.entries(value)) {
    if (!Object.hasOwn(schema.properties, key)) { if (schema.additionalProperties === false) return `${where}.${key} ไม่รู้จักฟิลด์นี้`; continue; }
    const problem = check(item, schema.properties[key], `${where}.${key}`);
    if (problem) return problem;
  }
  return '';
}

function checkSubtaskDependencies(tasks, role) {
  for (const [index, task] of tasks.entries()) {
    const number = index + 1;
    for (const dependency of task.dependsOn || []) {
      const field = `งานย่อยฝั่ง ${role} #${number} (dependsOn)`;
      if (dependency > tasks.length) return `${field} อ้างถึง #${dependency} นอกช่วงของฝั่งเดียวกัน (1–${tasks.length})`;
      if (dependency === number) return `${field} ห้ามอ้างถึงตัวเอง (#${number})`;
    }
  }

  const chain = [];
  const checked = new Set();
  function visit(number) {
    if (checked.has(number)) return '';
    const start = chain.indexOf(number);
    if (start !== -1) {
      const cycle = [...chain.slice(start), number].map(item => `#${item}`).join(' → ');
      return `งานย่อยฝั่ง ${role} มี dependsOn วนกลับเป็นวงจร (${cycle})`;
    }
    chain.push(number);
    for (const dependency of tasks[number - 1].dependsOn || []) {
      const problem = visit(dependency);
      if (problem) return problem;
    }
    chain.pop();
    checked.add(number);
    return '';
  }

  for (let number = 1; number <= tasks.length; number++) {
    const problem = visit(number);
    if (problem) return problem;
  }
  return '';
}

export function validateCard(card, { maxSubtasks } = {}) {
  const problem = check(card, taskCardSchema, 'card');
  if (problem) return problem;
  if (!card.title.trim() || !card.goal.trim() || !card.project.trim()) return 'card ต้องมี title, project และ goal ที่ไม่ว่าง';
  const commandless = (card.acceptance || []).find(item => item.check === 'command' && !item.command?.trim());
  if (commandless) return 'เกณฑ์ "' + commandless.text + '" เป็นแบบ command แต่ไม่มีคำสั่ง';
  if (card.subtasks?.length) {
    for (const role of subtaskRoles) {
      const tasks = card.subtasks.filter(task => task.role === role);
      if (Number.isInteger(maxSubtasks) && tasks.length > maxSubtasks) {
        return `งานย่อยฝั่ง ${role} มี ${tasks.length} รายการ เกินเพดาน maxSubtasks ที่กำหนดไว้ ${maxSubtasks} รายการต่อฝั่ง`;
      }
      const problem = checkSubtaskDependencies(tasks, role);
      if (problem) return problem;
    }
  }
  return '';
}

const normalizeCommand = command => command.trim().replace(/\s+/g, ' ');

export function evaluateAcceptance(job) {
  const criteria = job.card?.acceptance;
  if (!Array.isArray(criteria)) return [];

  const review = job.reviewHistory?.at(-1) ?? job.review;
  return criteria.map(({ text, check = 'review', command }, index) => {
    const item = { index, text, check, command: check === 'command' ? command : null,
      status: 'pending', checked: false, matchedCheck: null };

    if (check === 'command') {
      const normalized = normalizeCommand(command);
      const result = job.checks?.findLast(({ label }) => normalizeCommand(label) === normalized);
      if (result) {
        const ok = result.code === 0;
        item.matchedCheck = { command: result.label, ok, exitCode: result.code };
        item.status = result.code === null ? 'skipped' : ok ? 'passed' : 'failed';
      }
    } else if (check === 'review') {
      if (review?.ok === true) item.status = 'passed';
      if (review?.ok === false) item.status = 'failed';
    } else if (check === 'manual') {
      item.checked = Boolean(job.manualChecks?.[String(index)]);
      if (item.checked) item.status = 'passed';
    }
    return item;
  });
}

// Turns a card into the fields of a Relay job. The prompt keeps every part of the card readable for the AIs.
export function cardToJob(card, settings) {
  const lines = ['# ' + card.title.trim(), '', '## Goal', card.goal.trim()];
  if (card.type) lines.push('', 'Type: ' + card.type);
  if (card.context?.trim()) lines.push('', '## Context (agreed with the user)', card.context.trim());
  const include = card.scope?.include || [];
  const exclude = card.scope?.exclude || [];
  if (include.length || exclude.length) {
    lines.push('', '## Scope');
    if (include.length) lines.push('Work in: ' + include.join(', '));
    if (exclude.length) lines.push('Do not change: ' + exclude.join(', '));
  }
  if (card.constraints?.length) lines.push('', '## Constraints', ...card.constraints.map(item => '- ' + item));
  const acceptance = card.acceptance || [];
  if (acceptance.length) {
    lines.push('', '## Acceptance criteria');
    for (const item of acceptance) {
      const kind = item.check || 'review';
      lines.push('- [' + kind + '] ' + item.text + (kind === 'command' ? ' (Relay runs: `' + item.command + '`)' : kind === 'manual' ? ' (the user checks this after delivery)' : ''));
    }
  }
  let cardSubtasks;
  if (card.subtasks?.length) {
    cardSubtasks = { backend: [], frontend: [] };
    for (const { role, title, goal, files, acceptance, dependsOn = [], prefer } of card.subtasks) {
      cardSubtasks[role].push({ title: title.trim(), goal: goal.trim(), files: [...files], acceptance: acceptance.trim(),
        dependsOn: [...dependsOn], ...(prefer ? { prefer } : {}) });
    }
    lines.push('', '## Subtasks', 'User-defined subtasks. Dependency numbers refer to subtasks in the same role.');
    for (const role of subtaskRoles) {
      const tasks = cardSubtasks[role];
      if (!tasks.length) continue;
      lines.push('', '### ' + role);
      for (const [index, task] of tasks.entries()) {
        lines.push(`${index + 1}. ${task.title}`, '   Goal: ' + task.goal, '   Acceptance: ' + task.acceptance);
        if (task.files.length) lines.push('   Files: ' + task.files.join(', '));
        if (task.dependsOn.length) lines.push('   Depends on: ' + task.dependsOn.join(', '));
        if (task.prefer) lines.push('   Preferred AI: ' + task.prefer);
      }
    }
  }
  const prompt = lines.join('\n');
  const commands = acceptance.filter(item => item.check === 'command').map(item => item.command.trim());

  let routes;
  const prefer = card.routing?.prefer || {};
  if (Object.keys(prefer).length) {
    routes = structuredClone(settings.routes);
    for (const [role, provider] of Object.entries(prefer)) {
      const [primary, fallback] = routes[role];
      routes[role] = [provider, primary !== provider ? primary : fallback === provider ? '' : fallback];
    }
  }
  const scope = include.length || exclude.length ? { include, exclude } : null;
  return { title: card.title.trim(), prompt, commands, routes, budgetUsd: card.routing?.budget_usd ?? null,
    type: card.type || 'feature', scope, approvals: card.approvals || [], pinned: prefer, profile: card.routing?.profile || null,
    ...(cardSubtasks ? { cardSubtasks } : {}) };
}

// Scope check for changed paths. A pattern without wildcards matches that file or everything under that folder;
// "*" stays inside one folder, "**" crosses folders. Matching ignores case, like Windows paths.
const normalizeScopePath = name => name.replaceAll('\\', '/').toLowerCase();
const normalizePattern = pattern => pattern.replaceAll('\\', '/').replace(/^\.\//, '').trim();

function matcher(pattern) {
  let glob = normalizePattern(pattern);
  if (glob.endsWith('/')) glob += '**';
  if (!/[*?]/.test(glob)) { const lower = glob.toLowerCase(); return name => name === lower || name.startsWith(lower + '/'); }
  let source = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index];
    if (char === '*' && glob[index + 1] === '*') { source += '.*'; index++; if (glob[index + 1] === '/') index++; }
    else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const regex = new RegExp('^' + source + '$', 'i');
  return name => regex.test(name);
}

export function outOfScope(scope, paths) {
  if (!scope) return [];
  const include = (scope.include || []).map(matcher);
  const exclude = (scope.exclude || []).map(matcher);
  return paths.filter(name => {
    const lower = normalizeScopePath(name);
    return exclude.some(test => test(lower)) || (include.length > 0 && !include.some(test => test(lower)));
  });
}

// Size thresholds for the warning shown when a card is accepted. They only warn; a card is never rejected for size.
export const CARD_SIZE_THRESHOLDS = Object.freeze({
  largeFileBytes: 100 * 1024,      // a single file bigger than this makes the AI context heavy
  maxTotalScopeBytes: 200 * 1024,  // total size of all files matched by scope.include
  maxFileCount: 30                 // number of files matched by scope.include
});

// Paths that match scope.include and are not in scope.exclude. No scope.include means nothing to measure.
export function matchScopePaths(scope, paths) {
  if (!scope?.include?.length || !Array.isArray(paths)) return [];
  const unique = [...new Set(paths)];
  const outside = new Set(outOfScope(scope, unique));
  return unique.filter(name => !outside.has(name));
}

const isTestPath = name => /(^|\/)(tests?|__tests__)\//.test(name) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(name);
// Each file counts for exactly one side. Frontend file extensions win, then the first side-specific
// folder in the path decides, so "backend/src/app.js" and "src/api/client.ts" are not counted twice.
const sideOfPath = name => {
  if (/\.(jsx|tsx|css|html)$/.test(name)) return 'frontend';
  const side = { server: 'backend', backend: 'backend', api: 'backend', mcp: 'backend',
    frontend: 'frontend', client: 'frontend', web: 'frontend', ui: 'frontend', public: 'frontend' };
  for (const part of name.split('/').slice(0, -1)) if (Object.hasOwn(side, part)) return side[part];
  return name.split('/').slice(0, -1).includes('src') ? 'frontend' : '';
};
const formatKb = bytes => (bytes / 1024).toFixed(0) + ' KB';

// matchedFiles: Array<{ path, size }>. Returns warnings with advice; never throws for missing scope.
export function assessCardSize(card, matchedFiles, thresholds = CARD_SIZE_THRESHOLDS) {
  const files = Array.isArray(matchedFiles)
    ? matchedFiles.filter(file => file && typeof file.path === 'string' && Number.isFinite(file.size) && file.size >= 0)
    : [];
  const hasScope = Boolean(card?.scope?.include?.length);
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const largeFiles = files.filter(file => file.size > thresholds.largeFileBytes).map(({ path, size }) => ({ path, size }));
  let hasBackend = false, hasFrontend = false;
  for (const { path } of files) {
    const name = normalizeScopePath(path);
    if (isTestPath(name)) continue;
    const side = sideOfPath(name);
    if (side === 'backend') hasBackend = true;
    if (side === 'frontend') hasFrontend = true;
  }
  const hasSubtasks = Boolean(card?.subtasks?.length);
  const metrics = { fileCount: files.length, totalBytes, largeFiles, hasBackend, hasFrontend, hasSubtasks };
  const warnings = [];
  if (!hasScope || !files.length) return { warnings, metrics };

  const splitAdvice = hasSubtasks ? '' : ' · แนะนำ: กำหนด subtasks เพื่อแบ่งงานเป็นชิ้นเล็ก';
  if (largeFiles.length) {
    const list = largeFiles.slice(0, 5).map(file => `${file.path} (${formatKb(file.size)})`).join(', ');
    warnings.push(`scope แตะไฟล์ใหญ่กว่า ${formatKb(thresholds.largeFileBytes)} ${largeFiles.length} ไฟล์: ${list} · ไฟล์ใหญ่ทำให้ context ใหญ่และรีวิวยาก${splitAdvice}`);
  }
  if (totalBytes > thresholds.maxTotalScopeBytes) {
    warnings.push(`ขนาดรวมของไฟล์ใน scope.include คือ ${formatKb(totalBytes)} เกินเกณฑ์ ${formatKb(thresholds.maxTotalScopeBytes)} · แนะนำ: จำกัด scope ให้แคบลงหรือแยกเป็นหลายการ์ด${splitAdvice}`);
  }
  if (files.length > thresholds.maxFileCount) {
    warnings.push(`scope.include ตรงกับ ${files.length} ไฟล์ เกินเกณฑ์ ${thresholds.maxFileCount} ไฟล์ · แนะนำ: แยกเป็นหลายการ์ดหรือจำกัด scope${splitAdvice}`);
  }
  if (hasBackend && hasFrontend) {
    warnings.push('scope ครอบคลุมทั้ง backend และ frontend ในการ์ดเดียว · แนะนำ: แยกเป็นการ์ด backend กับการ์ด frontend' + (hasSubtasks ? '' : ' หรือกำหนด subtasks แยกตามฝั่ง'));
  }
  return { warnings, metrics };
}

export async function validateScope(scope, paths, directoryExists, findDirectory) {
  if (!scope?.include?.length || paths === null) return '';
  const names = paths.map(normalizeScopePath);
  const directories = new Map();
  for (const name of paths) {
    for (let end = name.lastIndexOf('/'); end >= 0; end = name.lastIndexOf('/', end - 1)) {
      const directory = name.slice(0, end);
      if (directories.has(normalizeScopePath(directory))) break;
      directories.set(normalizeScopePath(directory), directory);
    }
  }

  for (const pattern of scope.include) {
    if (names.some(matcher(pattern))) continue;
    const normalized = normalizePattern(pattern);
    const glob = normalized.endsWith('/') ? normalized + '**' : normalized;
    const parts = glob.split('/');
    const usable = parts.every(part => part && !/^(?:\.{1,2}|\.git)$/i.test(part) && !/[:\0]/.test(part));
    const parent = parts.slice(0, -1).join('/');
    // Match with a child marker so a trailing "**" can also stand for zero directory levels.
    const parentMatches = matcher(parent ? parent + '/\0' : '\0');
    const matchesParent = directory => parentMatches(normalizeScopePath(directory ? directory + '/\0' : '\0'));
    const literalParent = parent.replace(/(?:^|\/)(?:\*\*\/)*\*\*$/, '');
    const suggestions = new Set();
    if (usable) {
      if (!/[*?]/.test(literalParent) && matchesParent(literalParent)) {
        const directory = directories.get(normalizeScopePath(literalParent)) ?? literalParent;
        if (!directory || await directoryExists(directory)) continue;
      }
      let hasParent = false;
      for (const directory of directories.values()) {
        if (matchesParent(directory) && await directoryExists(directory)) {
          hasParent = true;
          break;
        }
        for (let end = directory.indexOf('/'); end >= 0; end = directory.indexOf('/', end + 1)) {
          if (matchesParent(directory.slice(end + 1)) && suggestions.size < 3) {
            suggestions.add(directory.slice(0, end + 1) + normalized);
          }
        }
      }
      if (hasParent) continue;
      if (/[*?]/.test(parent) && await findDirectory?.(parent, matchesParent)) continue;
    }
    const hint = suggestions.size ? 'ลองใช้ ' + [...suggestions].map(item => JSON.stringify(item)).join(' หรือ ') : 'ระบุพาธจากราก Git repo ให้ตรงกับโฟลเดอร์ในโปรเจกต์';
    return 'scope.include ' + JSON.stringify(pattern) + ' ไม่ตรงกับไฟล์และไม่พบโฟลเดอร์แม่ใน Git repo กรุณาแก้การ์ดแล้วส่งใหม่ · ' + hint;
  }
  return '';
}
