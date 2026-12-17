import { hasDuplicate } from './appHelpers.js';

export const providerIds = ['claudecode', 'codex', 'gemini', 'antigravity'];

export const defaultReserve = Object.freeze({
  claudecode: 10,
  codex: 20,
  gemini: 10,
  antigravity: 10
});

export function withSettingsDefaults(settings = {}) {
  const team = settings.team;
  const routing = settings.routing;
  const auto = settings.auto;
  const budget = settings.budget;
  const reserve = Object.fromEntries(providerIds.map(id => [
    id,
    Number.isInteger(settings.reserve?.[id]) ? settings.reserve[id] : defaultReserve[id]
  ]));
  return {
    ...settings,
    routes: settings.routes ?? {},
    reserve,
    models: settings.models ?? {},
    geminiDailyLimit: Number.isInteger(settings.geminiDailyLimit) ? settings.geminiDailyLimit : 0,
    maxRounds: Number.isInteger(settings.maxRounds) ? settings.maxRounds : 2,
    chatDailyLimit: Number.isInteger(settings.chatDailyLimit) ? settings.chatDailyLimit : 50,
    chatPanelDailyLimit: Number.isInteger(settings.chatPanelDailyLimit) ? settings.chatPanelDailyLimit : 100,
    agentEdits: settings.agentEdits !== false,
    approvals: { afterPlan: settings.approvals?.afterPlan === true },
    routing: {
      mode: routing?.mode ?? 'auto',
      profile: routing?.profile ?? 'balanced',
      minSamples: Number.isInteger(routing?.minSamples) ? routing.minSamples : 5
    },
    concurrency: {
      maxJobs: settings.concurrency?.maxJobs ?? 1,
      planAhead: settings.concurrency?.planAhead ?? true,
      perProvider: settings.concurrency?.perProvider ?? {}
    },
    selfUpdate: {
      ...settings.selfUpdate,
      autoRestart: settings.selfUpdate?.autoRestart === true
    },
    cleanup: {
      autoPruneDays: Number.isInteger(settings.cleanup?.autoPruneDays) ? settings.cleanup.autoPruneDays : 7
    },
    team: {
      ...team,
      mode: team?.mode ?? 'auto',
      maxSubtasks: team?.maxSubtasks ?? 4,
      parallel: team?.parallel ?? 2,
      check: team?.check ?? 'always'
    },
    budget: {
      perJobUsd: Number.isFinite(budget?.perJobUsd) ? budget.perJobUsd : 0,
      dailyUsd: Number.isFinite(budget?.dailyUsd) ? budget.dailyUsd : 0,
      countSubscription: budget?.countSubscription !== false
    },
    auto: {
      allProviders: auto?.allProviders !== false,
      waitMinutes: Number.isInteger(auto?.waitMinutes) ? auto.waitMinutes : 60,
      retries: Number.isInteger(auto?.retries) ? auto.retries : 2,
      maxJobMinutes: Number.isInteger(auto?.maxJobMinutes) ? auto.maxJobMinutes : 180
    }
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function dirtySections(draft, initial) {
  return {
    routing: !same(draft.routing, initial.routing) || !same(draft.routes, initial.routes),
    models: !same(draft.models, initial.models),
    workflow:
      draft.agentEdits !== initial.agentEdits ||
      !same(draft.approvals, initial.approvals) ||
      draft.maxRounds !== initial.maxRounds ||
      !same(draft.team, initial.team) ||
      !same(draft.concurrency, initial.concurrency),
    limits:
      !same(draft.reserve, initial.reserve) ||
      draft.geminiDailyLimit !== initial.geminiDailyLimit ||
      draft.chatDailyLimit !== initial.chatDailyLimit ||
      draft.chatPanelDailyLimit !== initial.chatPanelDailyLimit ||
      !same(draft.budget, initial.budget),
    system:
      !same(draft.auto, initial.auto) ||
      !same(draft.selfUpdate, initial.selfUpdate) ||
      !same(draft.cleanup, initial.cleanup)
  };
}

export function validateSettingsDraft(draft) {
  if (hasDuplicate(draft.routes)) {
    return { section: 'routing', message: 'ในตารางกำหนดเอง ห้ามเลือก AI ตัวหลักและตัวสำรองซ้ำกันในขั้นเดียวกัน' };
  }
  const intIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
  if (!intIn(draft.routing?.minSamples, 1, 50)) {
    return { section: 'routing', message: 'จำนวนข้อมูลขั้นต่ำต้องเป็นจำนวนเต็มระหว่าง 1 ถึง 50' };
  }
  if (!intIn(draft.maxRounds, 0, 6)) {
    return { section: 'workflow', message: 'จำนวนรอบแก้สูงสุดต้องอยู่ระหว่าง 0 ถึง 6' };
  }
  if (!intIn(draft.team?.maxSubtasks, 2, 6)) {
    return { section: 'workflow', message: 'งานย่อยสูงสุดต่อฝั่งต้องอยู่ระหว่าง 2 ถึง 6' };
  }
  if (Object.values(draft.concurrency?.perProvider ?? {}).some(value => !Number.isSafeInteger(value) || value < 1)) {
    return { section: 'workflow', message: 'เพดานการเรียกพร้อมกันต่อ AI ต้องเป็นจำนวนเต็มตั้งแต่ 1 ขึ้นไป หรือเว้นว่าง' };
  }
  for (const id of providerIds) {
    if (!intIn(draft.reserve?.[id], 0, 99)) {
      return { section: 'limits', message: 'เปอร์เซ็นต์กันโควตาต้องอยู่ระหว่าง 0 ถึง 99' };
    }
  }
  if (!intIn(draft.geminiDailyLimit, 0, 1_000_000)) {
    return { section: 'limits', message: 'เพดาน Gemini API ต่อวันต้องอยู่ระหว่าง 0 ถึง 1,000,000' };
  }
  if (!intIn(draft.chatDailyLimit, 0, 1_000_000) || !intIn(draft.chatPanelDailyLimit, 0, 1_000_000)) {
    return { section: 'limits', message: 'เพดานแชตต่อวันต้องอยู่ระหว่าง 0 ถึง 1,000,000' };
  }
  const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10_000;
  if (!money(draft.budget?.perJobUsd) || !money(draft.budget?.dailyUsd)) {
    return { section: 'limits', message: 'งบประมาณต้องอยู่ระหว่าง 0 ถึง 10,000 USD' };
  }
  if (!intIn(draft.auto?.waitMinutes, 0, 600) || !intIn(draft.auto?.retries, 0, 5) || !intIn(draft.auto?.maxJobMinutes, 10, 1440)) {
    return { section: 'system', message: 'ค่าทำงานต่อเนื่องอยู่นอกช่วงที่กำหนด (รอโควตา 0–600 นาที, ลองซ้ำ 0–5 ครั้ง, เวลาสูงสุด 10–1440 นาที)' };
  }
  if (!intIn(draft.cleanup?.autoPruneDays, 0, 365)) {
    return { section: 'system', message: 'จำนวนวันล้าง worktree อัตโนมัติต้องอยู่ระหว่าง 0 ถึง 365' };
  }
  return null;
}

export function lowestQuotaRemaining(info, now = Date.now()) {
  if (!info?.ready || !Array.isArray(info.windows)) return null;
  const active = info.windows.filter(window => Number.isFinite(window.remaining) && (!window.resetAt || window.resetAt > now));
  if (!active.length) return null;
  return Math.round(Math.min(...active.map(window => window.remaining)));
}
