export const number = value => (value ?? 0).toLocaleString('en-US');
export const percent = value => value == null ? '–' : Math.round(value * 100) + '%';
// Two decimals for normal amounts; tiny per-call amounts keep four so they do not show as $0.00.
export const money = value => value == null ? '–' : '$' + value.toLocaleString('en-US',
  Math.abs(value) > 0 && Math.abs(value) < 0.01 ? { minimumFractionDigits: 4, maximumFractionDigits: 4 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatStatsSummary(totals, topModel) {
  const calls = totals.calls == null ? '–' : number(totals.calls) + ' ครั้ง';
  const model = topModel?.model ?? '–';
  const costs = [];
  if (totals.apiCostUsd) costs.push('จ่ายจริงผ่าน API ' + money(totals.apiCostUsd));
  if (totals.subscriptionCostUsd) costs.push('มูลค่าเทียบ API ' + money(totals.subscriptionCostUsd));

  // The API initializes both billing subtotals to zero even when no cost was reported.
  const cost = costs.length ? costs.join(' · ') :
    'ค่าใช้จ่ายที่รายงาน ' + money(totals.costPerJob === 0 ? 0 : null);
  return 'ทุก AI · เรียก AI ' + calls + ' อัตราสำเร็จ ' + percent(totals.successRate) +
    ' · รุ่นที่ใช้มากสุด ' + model + ' · ' + cost;
}
