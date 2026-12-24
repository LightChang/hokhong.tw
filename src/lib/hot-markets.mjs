// 熱門市場最近交易日行情（首頁的台北一市、二市與 /market/ 共用）。
// 順序照查詢量：台北一市、二市（蔬菜、水果各一列）、溪湖、其他。名單是設計常數。
// 數字全部是 /market/<市場>/ 同一份 latestDay（emit-page），每列標自己的交易日——各市場休市日不同，最近一天不一定同一天。
// 市場頁不存在或不可收錄就跳過那列。
import { siteIndex, market, marketNames, shortDate, TC_LABEL } from './pagedata.mjs';

const HOT = [['109', 'N04'], ['109', 'N05'], ['104', 'N04'], ['104', 'N05'], ['514', 'N04'], ['400', 'N04'], ['241', 'N04'], ['648', 'N04'], ['220', 'N04'], ['800', 'N04']];
const ALIAS = { 109: '台北一市', 104: '台北二市' };   // 查詢用的簡稱，跟正式名稱並列

let _hot;
export const hotMarkets = () => (_hot ??= (async () => {
  const idx = await siteIndex();
  return (await Promise.all(HOT.map(async ([code, tc]) => {
    const m = idx.markets.find((x) => x.code === code && x.tcType === tc && x.indexable);
    if (!m) return null;
    const doc = await market(m.slug);
    const day = doc.latestDay;
    const items = (day?.items ?? []).filter((x) => x.price > 0 && x.volume > 0).sort((a, b) => b.volume - a.volume);
    if (!items.length) return null;
    return {
      code, slug: m.slug, kind: TC_LABEL[tc], name: marketNames(code, tc, m.name).title, alias: ALIAS[code] ?? null,
      date: day.date, md: shortDate(day.date, idx.lastDate), volume: doc.daily.find((x) => x.d === day.date)?.volume ?? null,
      count: day.items.length, top: items.slice(0, 4),
    };
  }))).filter(Boolean);
})());
