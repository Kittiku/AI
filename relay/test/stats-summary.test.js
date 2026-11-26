import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatStatsSummary } from '../src/statsSummary.js';

test('stats summary formats calls, success rate, the top model and each billing total', () => {
  const totals = { calls: 1234, successRate: 0.876, apiCostUsd: 0.0025, subscriptionCostUsd: 21.4 };
  assert.equal(formatStatsSummary(totals, { model: 'gpt-5' }),
    'ทุก AI · เรียก AI 1,234 ครั้ง อัตราสำเร็จ 88% · รุ่นที่ใช้มากสุด gpt-5 · จ่ายจริงผ่าน API $0.0025 · มูลค่าเทียบ API $21.40');
});

test('stats summary displays dashes when values were not reported', () => {
  const totals = { calls: 0, successRate: null, apiCostUsd: 0, subscriptionCostUsd: 0, costPerJob: null };
  assert.equal(formatStatsSummary(totals, null),
    'ทุก AI · เรียก AI 0 ครั้ง อัตราสำเร็จ – · รุ่นที่ใช้มากสุด – · ค่าใช้จ่ายที่รายงาน –');
  assert.match(formatStatsSummary({}), /เรียก AI – อัตราสำเร็จ –/);
});

test('stats summary keeps a measured zero and distinguishes subscription value from spending', () => {
  assert.match(formatStatsSummary({ calls: 3, successRate: 0, costPerJob: 0 }), /อัตราสำเร็จ 0%.*ค่าใช้จ่ายที่รายงาน \$0\.00/);
  const subscription = formatStatsSummary({ calls: 3, apiCostUsd: 0, subscriptionCostUsd: 3 });
  assert.match(subscription, /มูลค่าเทียบ API \$3\.00$/);
  assert.doesNotMatch(subscription, /จ่ายจริง/);
});
