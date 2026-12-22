// 「最近交易日全國均價」該用哪一天（2026-12-22）。
// 週一多數批發市場休市，只剩幾個小市場有成交，拿那一天當全國價會嚴重失真：香菜 2026-11-16、11-30、12-07、12-21
// 四個週一分別是 100.3、94.4、80.8、112.1 元，前後一天都在 28–54 元。週二重建後標題、摘要、頁首整天都掛著這個價。
// 規則：最近一天的全國到貨量不到近 90 天每日中位數的一半，就往前最多退 3 天找一個夠量的日子；
// 找不到（產季尾聲、本來就零星的品項）維持最近一天。日期跟著價格一起回傳，頁面照樣標是哪一天。
export const SOLID_DAY = 0.5;
export const MAX_BACK = 3;
const ok = (r) => r.price > 0 && r.volume > 0;

export function dayVolumes(rows) {
  const vol = new Map();
  for (const r of rows ?? []) if (ok(r)) vol.set(r.d, (vol.get(r.d) ?? 0) + r.volume);
  return vol;
}
export function solidFloor(vol) {
  const vs = [...vol.values()].sort((a, b) => a - b);
  return (vs[Math.floor(vs.length / 2)] ?? 0) * SOLID_DAY;
}
export function solidDay(rows) {
  const vol = dayVolumes(rows);
  const days = [...vol.keys()].sort().reverse();
  if (!days.length) return null;
  const floor = solidFloor(vol);
  const oldest = new Date(Date.parse(`${days[0]}T00:00:00Z`) - MAX_BACK * 864e5).toISOString().slice(0, 10);
  return days.find((d) => d >= oldest && vol.get(d) >= floor) ?? days[0];
}
// 只留到代表日為止的列，交給既有的「最近一天均價」去算
export const throughSolidDay = (rows) => {
  const d = solidDay(rows);
  return d ? (rows ?? []).filter((r) => r.d <= d) : [];
};
