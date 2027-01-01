// 台中零售（taichung-retail）的抓取檔合併成一份：同一市場同一訪價日以後抓的為準，只留最近一年。
//
// 為什麼不能只讀最新一檔：2026-12-31 來源改版，資料集說明變成「近 2 個月」。買點要半年以上的月份
// （retail-buy.mjs 的 BUY_MIN_MONTHS），只讀一檔會讓全站買點一起消失；每天累積的舊檔裡有完整的一年。
// 留一年是為了維持買點「一年裡便宜的那四分之一月份」的定義，不隨累積檔變多而越拉越長。
export const RETAIL_WINDOW_DAYS = 365;

const ymdToMs = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));

// files：依抓取日由舊到新排好的各檔內容（每檔是列的陣列）
export function mergeRetail(files, windowDays = RETAIL_WINDOW_DAYS) {
  const seen = new Map();
  for (const rows of files) for (const r of rows) seen.set(`${r['市場名稱']}|${r['訪價日期']}`, r);
  const all = [...seen.values()];
  if (!all.length) return [];
  const last = all.reduce((m, r) => (r['訪價日期'] > m ? r['訪價日期'] : m), '');
  const from = ymdToMs(last) - (windowDays - 1) * 86400_000;
  return all.filter((r) => ymdToMs(r['訪價日期']) >= from);
}
