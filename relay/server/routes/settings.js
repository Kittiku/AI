import { readCleanupSettings, readConcurrencySettings, validChatDailyLimit } from '../store.js';
import { normalizeSelfUpdateSettings } from '../restart.js';
import { PROFILES } from '../router.js';
import { normalizeTeamSettings } from '../team.js';
import { drain, readRoutes } from '../pipeline.js';
import { dispatchProvider } from '../calls.js';
import { defaults, save, state } from '../runtime.js';

const modelRoles = ['default', 'plan', 'implement', 'review', 'check'];

export function registerSettingsRoutes(app, { names }) {
  function readModels(models) {
    const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
    if (!isObject(models)) throw Error('settings.models ต้องเป็นออบเจ็กต์');
    const result = {};
    for (const [provider, roles] of Object.entries(models)) {
      const field = 'settings.models.' + provider;
      if (!Object.hasOwn(names, provider)) throw Error('ไม่รู้จัก AI ใน ' + field);
      if (!isObject(roles)) throw Error(field + ' ต้องเป็นออบเจ็กต์');
      const selected = result[provider] = {};
      for (const [role, model] of Object.entries(roles)) {
        const slot = field + '.' + role;
        if (!modelRoles.includes(role)) throw Error('ไม่รู้จักบทบาทใน ' + slot);
        if (typeof model !== 'string' || model.trim().length > 120) {
          throw Error(slot + ' ต้องเป็นข้อความที่ยาวไม่เกิน 120 ตัวอักษร');
        }
        selected[role] = model.trim();
      }
    }
    return result;
  }

  function readSettings(input) {
    const limit = Number(input.geminiDailyLimit);
    const rounds = Number(input.maxRounds);
    if (!Number.isInteger(limit) || limit < 0 || limit > 1_000_000 || !Number.isInteger(rounds) || rounds < 0 || rounds > 6) throw Error('จำนวนรอบแก้หรือเพดาน Gemini อยู่นอกช่วงที่กำหนด');
    const chatDailyLimit = Object.hasOwn(input, 'chatDailyLimit') ? input.chatDailyLimit : state.settings.chatDailyLimit;
    if (!validChatDailyLimit(chatDailyLimit)) throw Error('เพดานข้อความแชตต่อวันต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 1000000');
    const chatPanelDailyLimit = Object.hasOwn(input, 'chatPanelDailyLimit') ? input.chatPanelDailyLimit : state.settings.chatPanelDailyLimit;
    if (!validChatDailyLimit(chatPanelDailyLimit)) throw Error('เพดานการเรียกของโหมดถามหลาย AI ต่อวันต้องเป็นจำนวนเต็มระหว่าง 0 ถึง 1000000');
    const routes = readRoutes(input.routes);
    const reserveMap = {};
    for (const provider of Object.keys(names)) {
      const reserve = Object.hasOwn(input.reserve || {}, provider) ? input.reserve[provider] : defaults.reserve[provider];
      if (!Number.isInteger(reserve) || reserve < 0 || reserve > 99) throw Error('เปอร์เซ็นต์ที่กันไว้ต้องอยู่ระหว่าง 0 ถึง 99');
      reserveMap[provider] = reserve;
    }
    const auto = { ...defaults.auto, ...input.auto };
    const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
    if (typeof auto.allProviders !== 'boolean' || !whole(auto.waitMinutes, 0, 600) || !whole(auto.retries, 0, 5) || !whole(auto.maxJobMinutes, 10, 1440)) {
      throw Error('ค่าโหมดอัตโนมัติอยู่นอกช่วง: รอโควตา 0–600 นาที ลองใหม่ 0–5 ครั้ง เวลาสูงสุด 10–1440 นาที');
    }
    const budget = { ...defaults.budget, ...input.budget };
    const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000;
    if (!money(budget.perJobUsd) || !money(budget.dailyUsd) || typeof budget.countSubscription !== 'boolean') throw Error('งบต้องเป็นตัวเลข 0–10000 ดอลลาร์');
    const routing = { ...defaults.routing, ...input.routing };
    if (!['auto', 'fixed'].includes(routing.mode) || !Object.hasOwn(PROFILES, routing.profile) || !whole(routing.minSamples, 1, 50)) {
      throw Error('ค่าการจ่ายงานไม่ถูกต้อง: โหมด auto หรือ fixed โปรไฟล์ balanced/fast/cheap และจำนวนข้อมูลขั้นต่ำ 1–50');
    }
    const approvals = { ...defaults.approvals, ...input.approvals };
    if (typeof approvals.afterPlan !== 'boolean' || typeof (input.agentEdits ?? true) !== 'boolean') throw Error('ค่าการอนุมัติไม่ถูกต้อง');
    const team = normalizeTeamSettings({ ...defaults.team, ...state.settings.team, ...input.team });
    if (!['auto', 'off'].includes(team.mode) || !whole(team.maxSubtasks, 2, 6)) throw Error('ค่าการแบ่งงานย่อยไม่ถูกต้อง: โหมด auto หรือ off และจำนวนงานย่อย 2–6');
    return { routes, reserve: reserveMap, geminiDailyLimit: limit, maxRounds: rounds,
      auto: { allProviders: auto.allProviders, waitMinutes: auto.waitMinutes, retries: auto.retries, maxJobMinutes: auto.maxJobMinutes },
      agentEdits: input.agentEdits ?? true, approvals: { afterPlan: approvals.afterPlan },
      routing: { mode: routing.mode, profile: routing.profile, minSamples: routing.minSamples },
      team, selfUpdate: normalizeSelfUpdateSettings(input.selfUpdate ?? state.settings.selfUpdate),
      cleanup: readCleanupSettings(input.cleanup, state.settings.cleanup),
      concurrency: readConcurrencySettings(input.concurrency, state.settings.concurrency),
      models: Object.hasOwn(input, 'models') ? readModels(input.models) : state.settings.models,
      chatDailyLimit, chatPanelDailyLimit,
      budget: { perJobUsd: budget.perJobUsd, dailyUsd: budget.dailyUsd, countSubscription: budget.countSubscription } };
  }

  app.put('/api/settings', (req, res) => {
    state.settings = readSettings(req.body);
    for (const provider of Object.keys(names)) dispatchProvider(provider);
    save(undefined, { settings: true });
    setImmediate(drain);
    res.json(state.settings);
  });
}
