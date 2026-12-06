// 站內搜尋（首頁買菜清單、/crop/ 找食材、/today/）共用的比對規則與別名。
// 別名表在 overrides/crop-alias.json（規則見該檔 _note）。
//
// 比對方式：建置時把每個品項的名稱、行情站名、別名先經 normSearch 串成一個字串（k），
// 前端把使用者打的字經同一個 normSearch 後做 includes。normSearch 的原始碼同時給前端用
// （SEARCH_NORM_JS），兩邊一定是同一個函式，不會一邊改了另一邊沒改。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 全形轉半形、英文小寫、異體字統一（臺→台、蕃→番、筊→茭）、去掉空白 */
export function normSearch(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase()
    .replace(/臺/g, '台').replace(/蕃/g, '番').replace(/筊/g, '茭')
    .replace(/\s+/g, '');
}
export const SEARCH_NORM_JS = `window.hkNorm = ${normSearch.toString()};`;

let _alias;
const aliasTable = () => (_alias ??= (() => {
  try { return JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/crop-alias.json'), 'utf-8')); }
  catch { return { items: {}, hints: [] }; }
})());

/** 品項頁副標「也有人叫…」要加的名字（只有 show） */
export const aliasShow = (slug) => aliasTable().items?.[slug]?.show ?? [];

/** 搜尋用字串：名稱、行情站名、既有別名、別名表的 show 與 search，全部 normSearch 後以 | 串起 */
export function searchKey(slug, ...names) {
  const a = aliasTable().items?.[slug] ?? {};
  const all = [...names.flat(), ...(a.show ?? []), ...(a.search ?? [])].filter(Boolean);
  return [...new Set(all.map(normSearch))].join('|');
}

/** 查無結果時的提示，給前端：[{ q: [已 normSearch], text }] */
export const searchHints = () => (aliasTable().hints ?? []).map((h) => ({ q: h.q.map(normSearch), text: h.text }));

// 既有的俗名對照（overrides/crop-common-name.json）裡的 also，以官方作物名查
let _common;
export const commonAlso = (official) => {
  _common ??= (() => {
    try { return JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/crop-common-name.json'), 'utf-8')).names ?? {}; }
    catch { return {}; }
  })();
  return _common[official]?.also ?? [];
};

/** 別名原文（不含名稱與行情站名），給前端顯示「對到的是哪個別名」 */
export function aliasTerms(slug, ...extra) {
  const a = aliasTable().items?.[slug] ?? {};
  return [...new Set([...extra.flat(), ...(a.show ?? []), ...(a.search ?? [])].filter(Boolean))];
}
