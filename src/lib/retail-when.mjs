// 台中攤價的時間說法：最近 7 天內有訪價才講「這週」。
// 來源停更時資料會停在舊的那幾天（2026-12-09～12-22 停兩週，頁面照樣寫「這週」），這時講明是哪一天的價。
export const RETAIL_FRESH_DAYS = 7;

/** @param {{lastVisit?: string, week?: number|null}} r lastVisit 是來源的 YYYYMMDD @returns {string|null} 過期時的 M/D；還新鮮回 null */
export const retailStaleDate = (r, now = new Date()) => {
  const m = String(r?.lastVisit ?? '').match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  const today = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
  const age = (Date.parse(today) - Date.parse(`${m[1]}-${m[2]}-${m[3]}`)) / 86400_000;
  return age > RETAIL_FRESH_DAYS ? `${Number(m[2])}/${Number(m[3])}` : null;
};
/** 表格欄名、首頁小字用：「台中零售」；來源停更超過 7 天寫「台中零售 12/30」 */
export const retailNameOf = (lastVisit, now) => {
  const d = retailStaleDate({ lastVisit }, now);
  return d ? `台中零售 ${d}` : '台中零售';
};
/** 句子裡用：「這週」「最近」「最近一次（12/8）」 */
export const retailWhen = (r, now) => {
  const d = retailStaleDate(r, now);
  return d ? `最近一次（${d}）` : r?.week != null ? '這週' : '最近';
};
/** 已經在括號裡的標籤用：「這週」「最近一次 12/8」 */
export const retailWhenLabel = (r, now) => {
  const d = retailStaleDate(r, now);
  return d ? `最近一次 ${d}` : '這週';
};
