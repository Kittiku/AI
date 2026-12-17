import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dirtySections, lowestQuotaRemaining, providerIds, validateSettingsDraft, withSettingsDefaults
} from '../src/settingsHelpers.js';

test('withSettingsDefaults normalizes all 4 providers and missing chat/budget/auto fields', () => {
  const normalized = withSettingsDefaults({
    routes: { plan: ['codex', 'claudecode'] },
    reserve: { claudecode: 15 }
  });
  assert.deepEqual(providerIds, ['claudecode', 'codex', 'gemini', 'antigravity']);
  assert.deepEqual(normalized.reserve, { claudecode: 15, codex: 20, gemini: 10, antigravity: 10 });
  assert.equal(normalized.chatDailyLimit, 50);
  assert.equal(normalized.chatPanelDailyLimit, 100);
  assert.equal(normalized.maxRounds, 2);
  assert.equal(normalized.agentEdits, true);
  assert.equal(normalized.approvals.afterPlan, false);
  assert.equal(normalized.budget.countSubscription, true);
  assert.equal(normalized.auto.waitMinutes, 60);
  assert.equal(normalized.selfUpdate.autoRestart, false);
  assert.equal(normalized.cleanup.autoPruneDays, 7);
});

test('dirtySections tracks unsaved changes accurately per section', () => {
  const base = withSettingsDefaults({
    routes: { plan: ['codex', 'claudecode'], backend: ['codex', ''], frontend: ['antigravity', ''], review: ['claudecode', ''] }
  });
  assert.deepEqual(dirtySections(base, base), {
    routing: false, models: false, workflow: false, limits: false, system: false
  });
  const edited = {
    ...base,
    models: { antigravity: { default: 'gemini-4-neon-high' } },
    chatDailyLimit: 80,
    selfUpdate: { autoRestart: true }
  };
  assert.deepEqual(dirtySections(edited, base), {
    routing: false, models: true, workflow: false, limits: true, system: true
  });
});

test('validateSettingsDraft points directly to the section with invalid input', () => {
  const valid = withSettingsDefaults({
    routes: { plan: ['codex', 'claudecode'], backend: ['codex', 'antigravity'], frontend: ['antigravity', ''], review: ['claudecode', ''] }
  });
  assert.equal(validateSettingsDraft(valid), null);

  assert.equal(validateSettingsDraft({ ...valid, routes: { ...valid.routes, plan: ['codex', 'codex'] } })?.section, 'routing');
  assert.equal(validateSettingsDraft({ ...valid, maxRounds: 9 })?.section, 'workflow');
  assert.equal(validateSettingsDraft({ ...valid, concurrency: { ...valid.concurrency, perProvider: { antigravity: 0 } } })?.section, 'workflow');
  assert.equal(validateSettingsDraft({ ...valid, reserve: { ...valid.reserve, antigravity: 100 } })?.section, 'limits');
  assert.equal(validateSettingsDraft({ ...valid, chatDailyLimit: -1 })?.section, 'limits');
  assert.equal(validateSettingsDraft({ ...valid, auto: { ...valid.auto, maxJobMinutes: 5 } })?.section, 'system');
  assert.equal(validateSettingsDraft({ ...valid, cleanup: { autoPruneDays: 400 } })?.section, 'system');
});

test('lowestQuotaRemaining ignores expired windows and picks the tightest active window', () => {
  const now = 1_000_000;
  assert.equal(lowestQuotaRemaining({ ready: false, windows: [{ remaining: 50 }] }, now), null);
  assert.equal(lowestQuotaRemaining({
    ready: true,
    windows: [
      { remaining: 10, resetAt: now - 1000 },
      { remaining: 81.4, resetAt: now + 60_000 },
      { remaining: 54.6, resetAt: now + 30_000 }
    ]
  }, now), 55);
});
