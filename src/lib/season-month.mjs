// 站上「現在是幾月」與「下個月的當季頁要不要先準備好」的唯一判準（2026-12-23）。
// 導覽列、首頁、當季頁、品項頁的「當季」標籤都從這裡來，換月不必有人記得改。
//
// 用台北的日曆月，不用資料的最後交易日：原本等 1 日的行情進來才換月，遇到元旦、過年休市或來源
// 停更，日曆已經換月、站上還停在上個月。價格仍照實標最近交易日，跟月份是兩回事。
//
// PREP_FROM_DAY（設計常數）：每月 16 日起，下個月的當季頁就先放現在的價格、站內各入口也連過去。
// 依據：GSC 2026 年「11月…」查詢 10 月下旬就上來（/season/11/ 10/26–11/01 一週 1,188 次曝光、名次 4.9），
// 比月初早一到兩週；Google 還要時間重爬，所以再往前留幾天。
export const PREP_FROM_DAY = 16;

/** @param {string} today 台北日期 YYYY-MM-DD @returns {{ month: number, next: number|null }} next：準備期內才有值 */
export function seasonMonths(today) {
  const month = Number(today.slice(5, 7));
  const day = Number(today.slice(8, 10));
  if (!(month >= 1 && month <= 12 && day >= 1)) throw new Error(`seasonMonths：日期格式不對 ${today}`);
  return { month, next: day >= PREP_FROM_DAY ? (month % 12) + 1 : null };
}
