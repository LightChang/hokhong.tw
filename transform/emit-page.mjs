// 頁面層：data/agg → data/page/**.json，一頁一檔，Astro build 只做讀檔。
//
// 服務對象是「買菜的人」，所以這一層要把資料翻譯成他懂的東西：
//   官方名 → 俗名（甘藍 → 高麗菜）        overrides/crop-common-name.json
//   批發價 → 實際攤價（有台中實測才給）    overrides/crop-retail-map.json
//   現在當季嗎                            ingest/raw/peak-season-origin
//   太貴的話改買什麼（同官方中類）         plv3_key 第 4–5 碼就是 PLV2
//
// 主數字是「比常年便宜/貴幾 %」而不是絕對價格：零售÷批發的倍數逐品項差很多（實測範圍每天都在動，
// 現值在下面產出的 about.json，不寫在註解裡），用單一倍數推估一定會錯；
// 相對變化則在批發與零售之間可傳遞。
//
// 這一步同時產出 about.json：站上 /about/ 要講的「涵蓋範圍、覆蓋率、有幾個品項有零售實測、
// 價格鏈為什麼只有少數品項」全部從它讀。那些數字每天都會變，寫死在 .astro 裡隔天就是錯的。
//
// 用法：node transform/emit-page.mjs [--report]
import { solidDay, throughSolidDay } from '../src/lib/solid-day.mjs';
import { mkdir, writeFile, rm, readFile, readdir } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, q, one, DATA, RAW, ROOT, num, today as taipeiToday } from './_db.mjs';
import { seasonMonths } from '../src/lib/season-month.mjs';
import { INDEX_OUT, decideIndex, loadState, saveState } from './index-hysteresis.mjs';
import { weekPrice, buyLine, retailNow, retailVerdict, retailPct } from './retail-buy.mjs';
import { mergeRetail } from './retail-rows.mjs';
import { REGIONS, RETAIL_REGION, regionOfMarket } from '../src/lib/region.mjs';

const AGG = join(DATA, 'agg');
const PAGE = join(DATA, 'page');
// 收錄遲滯的狀態（進版控，daily.yml 部署後 commit）：規則見 index-hysteresis.mjs
const INDEX_STATE = join(ROOT, 'index-state', 'indexed.txt');
const INDEX_LOG = join(ROOT, 'index-state', 'log.ndjson');
const OVERRIDES = join(ROOT, 'overrides');
const rd = (v, p = 2) => (v == null ? null : +Number(v).toFixed(p));
const loadGz = async (p) => JSON.parse(gunzipSync(await readFile(p)).toString());
const loadJson = async (p, fb) => JSON.parse(await readFile(p, 'utf-8').catch(() => JSON.stringify(fb)));
// CROP_UID → 官方作物名（PLV3）。產地價只有品名沒有代碼，要靠這個落到站上的作物。
const uidName = (unified, uid) => (uid ? unified.find((u) => u.CROP_UID === uid)?.PLV3_NAME || null : null);

const INDEX_IN = { days90: 30, volume90: 10_000 };
// 退出門檻 INDEX_OUT（15 天／3,000 公斤）在 index-hysteresis.mjs：已在索引的頁跌破它才轉 noindex。
// 需求收錄路徑（站主 2026-09-28 核可，GROWTH.md／SEO.md S17）：交易量沒過 INDEX_IN、但「有人在查」的蔬果，
// 只要資料不薄也收錄。「有人在查」四種證據擇一（花卉不算，買菜情境外）：
//   search  overrides/search-demand.json（本站 GSC 查詢、Google 自動完成的「{品名} 價格」）
//   retail  台中公有零售市場有訪價的品項（overrides/crop-retail-map.json）——市場攤上天天在賣
//   menu    節日菜單或當季食譜要買的食材（overrides/festival-menu.json、recipes.json 的 have）
//   season  農糧署盛產表列得到的品項（任何月份）——/season/ 當季頁會連到它
// 「不薄」：品項頁近 90 天至少 DEMAND_IN.days90 個交易日，且最近一筆成交離全站最後交易日不超過
// DEMAND_IN.staleDays 天（頁面上要有「現在的價」）。門檻是設計常數：2026-09-28 查到沒過 INDEX_IN 的
// 58 個蔬果品項裡，近 90 天 ≥10 天的集中在 10–75 天，<10 天的多半 0–7 天（過季或幾乎沒貨）。
// 品項×市場頁只在資料多的時候放：交易日數仍要 INDEX_IN.days90，只把交易量放寬到 INDEX_OUT.volume90。
const DEMAND_IN = { days90: 10, staleDays: 14 };
const DEMAND_CM = { days90: INDEX_IN.days90, volume90: INDEX_OUT.volume90 };
const MIN_VOL = 5_000;        // 進漲跌榜的最低旬交易量
const MIN_YEARS = 3;          // 至少要有幾年同旬基準
const ALT_MAX_PCT = 20;       // 替代品自己不能貴超過 20%
const CATTY = 0.6;            // 1 台斤 = 0.6 公斤

const qualityScore = (days90, volume90, years) =>
  rd(Math.min(10, days90 / 9 + Math.log10(Math.max(volume90, 1)) + Math.min(years, 14) / 3), 2);

async function main() {
  const report = process.argv.includes('--report');
  const con = await connect();

  // ── 人工資產與參考資料
  const commonName = (await loadJson(join(OVERRIDES, 'crop-common-name.json'), { names: {} })).names ?? {};
  const retailMap = (await loadJson(join(OVERRIDES, 'crop-retail-map.json'), { columns: {} })).columns ?? {};
  const unified = await loadGz(join(RAW, 'crop-unified.json.gz'));
  // about.json 用得到的既有產物：對帳（覆蓋率、負值）、颱風、市場座標。都是前面幾步的產物，只讀不算。
  const coverage = await loadJson(join(DATA, 'coverage.meta.json'), null);
  const typhoonDoc = await loadJson(join(PAGE, 'typhoon.json'), null);
  const marketGeo = await loadJson(join(OVERRIDES, 'market-geo.json'), { markets: {} });
  const season = await loadGz(join(RAW, 'peak-season-origin.json.gz'));
  // 官方盛產表的作物名跟我們的官方名常常不同（芒果 vs 檬果、青蔥 vs 蔥、椪柑 vs 寬皮柑）。
  // 字串相等只對得上 89 個裡的 45 個，別名表補上其餘 31 個（清單與判準見該檔）。
  const seasonNameMap = (await loadJson(join(OVERRIDES, 'season-name-map.json'), { names: {} })).names ?? {};
  // 一筆盛產資料 → 我們的作物名（可能 0、1 或多個）
  const seasonNamesOf = (row) => {
    const m = seasonNameMap[row.crop];
    if (m === undefined) return [row.crop];          // 沒列在表裡就照原名對
    if (m === null) return [];                       // 明確不對應
    if (m === '@variety') {                          // 菇類：真正的品項在 variety 欄
      return String(row.variety ?? '').split('、').map((x) => x.trim()).filter(Boolean);
    }
    return Array.isArray(m) ? m : [m];
  };
  // 產地價只有品名沒有代碼，要靠官方對應表的 SAP（產地價格查詢系統）落到作物
  const crosswalk = await loadGz(join(RAW, 'crop-crosswalk.json.gz'));

  // plv3_key（CROP_UID 前 11 碼）→ 大類/中類名稱。PLV2 在第 4–5 碼，不必改 identify 就能拿到。
  const taxo = new Map();
  for (const u of unified) {
    const key = u.CROP_UID.slice(0, 11);
    if (!taxo.has(key)) taxo.set(key, { plv1: u.PLV1_NAME, plv2: u.PLV2_NAME, plv3: u.PLV3_NAME });
  }

  const nameOf = (official) => commonName[official]?.common ?? official;
  const aliasOf = (official) => commonName[official]?.also ?? [];

  // ── 產地價：只顯示「對得起來」的品項。
  //
  // 產地價查的是特定品種／等級，批發價是全品種加權，多數品項相除會得到荒謬的結果
  // （文旦產地 99 → 批發 21，農民賣得比批發貴）。實測 65 個可比品項有 21 個倒掛。
  // 判準見 transform/STORAGE.md §10：同一旬、倍數 1.0–4.0、一個作物只能對一個產地品名。
  const originNameMap = (await loadJson(join(OVERRIDES, 'crop-origin-name-map.json'), { names: {} })).names ?? {};
  const sapName = new Map();
  for (const r of crosswalk) if (r.SRC_SYS_ID === 'SAP') sapName.set(r.SRC_CNAME.trim(), r.CROP_UID);
  const originFile = join(DATA, 'parquet', 'origin_price.parquet');
  const RATIO_MIN = 1.0, RATIO_MAX = 4.0;

  let originXun = null;
  const originByCrop = new Map();
  // 產地價來源沒有單位欄位。單位只能從「農產品產地價格（月平均）」的作物名尾綴推：
  // 177 個品名是元/公斤，但花卉是元/支（19 個）、檳榔元/粒、滿天星元/把、蝴蝶蘭元/吋盆。
  // 這些混進來就會跟批發的元/公斤相除，算出沒有意義的倍率，所以只收元/公斤。
  const originUnit = new Map();
  for (const r of await loadGz(join(RAW, 'origin-price-monthly.json.gz')).catch(() => [])) {
    const m = /^(.*?)\((元\/\s*[^)]*)\)\s*$/.exec(r['作物'] ?? '');
    if (m) originUnit.set(m[1].trim(), m[2].replace(/\s+/g, ''));
  }
  const originIsKg = (name) => originUnit.get(name) === '元/公斤';
  let originSkippedUnit = 0;
  try {
    const OP = `read_parquet('${originFile}')`;
    originXun = await one(con, `SELECT year, month, xun FROM ${OP}
      WHERE period_type = 'xun' AND is_national AND price > 0
      ORDER BY year DESC, month DESC, xun DESC LIMIT 1`);
    const rows = await q(con, `SELECT product_name, price FROM ${OP}
      WHERE period_type = 'xun' AND is_national AND price > 0
        AND year = ${originXun.year} AND month = ${originXun.month} AND xun = ${originXun.xun}`);
    const counties = await q(con, `SELECT product_name, county, round(median(price), 1) AS price FROM ${OP}
      WHERE period_type = 'xun' AND NOT is_national AND price > 0 AND county IS NOT NULL
        AND year = ${originXun.year} AND month = ${originXun.month} AND xun = ${originXun.xun}
      GROUP BY 1, 2`);
    const byCounty = new Map();
    for (const r of counties) {
      if (!byCounty.has(r.product_name)) byCounty.set(r.product_name, []);
      byCounty.get(r.product_name).push({ county: r.county, price: rd(r.price, 1) });
    }
    // 同月同旬、前三年的全國產地價中位：農民問的是「這個價比往年好不好」
    const baseRows = await q(con, `SELECT product_name, round(median(price), 1) AS price, count(DISTINCT year) AS years FROM ${OP}
      WHERE period_type = 'xun' AND is_national AND price > 0
        AND month = ${originXun.month} AND xun = ${originXun.xun}
        AND year >= ${num(originXun.year) - 3} AND year < ${num(originXun.year)}
      GROUP BY 1`);
    const originBase = new Map(baseRows.map((r) => [r.product_name, { price: rd(r.price, 1), years: num(r.years) }]));
    // 產地品名 → 官方作物名：先查人工表，再查官方 SAP 對應
    const hits = new Map();
    for (const r of rows) {
      if (!originIsKg(r.product_name)) { originSkippedUnit++; continue; }
      const manual = originNameMap[r.product_name];
      const official = manual !== undefined ? manual : uidName(unified, sapName.get(r.product_name));
      if (!official) continue;
      if (!hits.has(official)) hits.set(official, []);
      const base = originBase.get(r.product_name) ?? null;
      const price = rd(r.price, 1);
      const all = (byCounty.get(r.product_name) ?? []).sort((a, b) => a.price - b.price);
      hits.get(official).push({
        productName: r.product_name, price,
        // 縣市清單給全部（原本只留 4 個）：出貨的人要看的就是自己那一縣市在哪個位置
        counties: all.map((c) => ({ ...c, vsNationalPct: price > 0 ? Math.round(((c.price - price) / price) * 100) : null })),
        base: base && base.price > 0
          ? { price: base.price, years: base.years, changePct: rd(((price - base.price) / base.price) * 100, 1) }
          : null,
      });
    }
    for (const [official, list] of hits) {
      // 一個作物對到多個產地品名（番茄的黑柿與牛蕃茄）→ 無法判斷哪個代表，不顯示
      originByCrop.set(official, list.length === 1 ? list[0] : { ambiguous: list.map((x) => x.productName) });
    }
  } catch (e) {
    // 只有「檔案還沒產生」才是可略過的情況；其他錯誤照實拋出。
    // （踩過：程式碼的 ReferenceError 被這裡吞成「先跑 origin-price.mjs」，害我查錯方向）
    const msg = e.message.split('\n')[0];
    if (!/No files found|IO Error|does not exist/i.test(msg)) throw e;
    console.error(`（略過產地價：找不到 ${originFile}——先跑 transform/origin-price.mjs）`);
  }
  if (originSkippedUnit) {
    console.error(`產地價：略過 ${originSkippedUnit} 個非元/公斤的品名（花卉元/支、檳榔元/粒等），不與批發的元/公斤相除`);
  }

  // ── 台中零售：近 30 個訪價日的中位數（元/台斤）。多欄對同一作物時把各欄訪價合起來算（見下）。
  // 另給這週價、買點與攤價判斷（week／buy／verdict，規則在 retail-buy.mjs）。
  const retailFiles = (await readdir(join(RAW, 'taichung-retail')).catch(() => [])).filter((f) => f.endsWith('.json.gz')).sort();
  const retailByCrop = new Map();
  let retailMarkets = 0;
  let retailLastVisit = null;
  if (retailFiles.length) {
    // 合併所有抓取檔、留最近一年：來源 2026-12-31 改版後可能只給近兩個月（retail-rows.mjs）
    const rows = mergeRetail(await Promise.all(retailFiles.map((f) => loadGz(join(RAW, 'taichung-retail', f)))));
    retailMarkets = new Set(rows.map((r) => r['市場名稱'])).size;
    retailLastVisit = rows.reduce((m, r) => (r['訪價日期'] > m ? r['訪價日期'] : m), '');
    const days = [...new Set(rows.map((r) => r['訪價日期']))].sort().slice(-30);
    const recent = rows.filter((r) => days.includes(r['訪價日期']));
    // 多個欄位對到同一作物（鳳梨 3 個品種、梨 3 種、寬皮柑 4 種）時，把所有欄位的訪價
    // 合在一起算中位數。只取覆蓋率最高的單一欄會白丟樣本：鳳梨最高那欄只有 38% 的訪價日
    // 有值，三欄合起來才涵蓋大部分日子。品種間有價差，但中位數本來就是要抓「市場上這類
    // 東西大概多少錢」，不是某一品種的牌價。
    const byCrop = new Map();
    for (const [col, crop] of Object.entries(retailMap)) {
      if (!crop) continue;
      if (!byCrop.has(crop)) byCrop.set(crop, []);
      byCrop.get(crop).push(col);
    }
    for (const [crop, cols] of byCrop) {
      const valuesOf = (r) => cols.map((c) => Number(r[c]));
      const vs = recent.flatMap((r) => cols.map((c) => Number(r[c]))).filter((v) => v > 0).sort((a, b) => a - b);
      if (!vs.length) continue;
      const at = (q) => vs[Math.min(vs.length - 1, Math.floor(vs.length * q))];
      const median = at(0.5);
      // 價帶用 p25–p75，不用 min–max：同一天各市場的 max/min 中位就有 1.85 倍，
      // 而且單一個離群攤位就能拉到 3.7 倍（香蕉有市場連 30 天報 100 元，其他 27–41）。
      // 去掉兩端之後的 p25–p75 中位只有 1.31 倍，那才是能對人說「這個價算正常」的寬度。
      // （實測數字見 2026-09-26 的零售分散度盤點；級距本身是設計決定。）
      const markets = new Set(recent.filter((r) => cols.some((c) => Number(r[c]) > 0)).map((r) => r['市場名稱'])).size;
      retailByCrop.set(crop, {
        perCatty: rd(median, 1), perKg: rd(median / CATTY, 1),
        p25: rd(at(0.25), 1), p75: rd(at(0.75), 1),
        markets, lastVisit: days.at(-1),
        cover: rd(vs.length / (recent.length * cols.length), 2),
        columns: cols, samples: vs.length, days: days.length,
        week: weekPrice(rows, valuesOf, (v) => rd(v, 1)), buy: buyLine(rows, valuesOf),
      });
      const r = retailByCrop.get(crop);
      r.verdict = retailVerdict(r);
    }
  }

  // ── 當季：本月盛產且站上有資料
  const [{ last_date }] = await q(con, `SELECT max(trans_date)::VARCHAR AS last_date FROM read_parquet('${join(AGG, 'plv3_day.parquet')}')`);
  const thisMonth = seasonMonths(taipeiToday()).month;   // 日曆月，跟 /season/ 同一個判準
  const seasonalNames = new Set();
  const seasonOrigin = new Map();
  for (const s of season) {
    if (Number((s.month ?? '').trim()) !== thisMonth) continue;
    for (const name of seasonNamesOf(s)) {
      seasonalNames.add(name);
      const a = seasonOrigin.get(name) ?? new Set();
      // 縣市名兩份資料不一致（盛產表用「臺」，產地價用「台」），這裡照盛產表原文，
      // 只在同一份資料內使用，不跨檔比對
      if (s.county) a.add(s.county);
      seasonOrigin.set(name, a);
    }
  }
  // 盛產表任何月份列得到的品項（需求收錄路徑的 season 證據；當月的 seasonalNames 在上面）
  const seasonAnyMonth = new Set(season.flatMap((s) => seasonNamesOf(s)));
  // 需求收錄路徑的其他證據（見檔頭 DEMAND_IN）
  const searchDemand = (await loadJson(join(OVERRIDES, 'search-demand.json'), { names: {} })).names ?? {};
  const retailOfficial = new Set(Object.values(retailMap).filter(Boolean));
  const menuNames = new Set();
  for (const f of (await loadJson(join(OVERRIDES, 'festival-menu.json'), { festivals: [] })).festivals ?? [])
    for (const d of f.dishes ?? []) for (const n of d.have ?? []) menuNames.add(n);
  for (const r of (await loadJson(join(OVERRIDES, 'recipes.json'), { recipes: [] })).recipes ?? [])
    for (const n of r.have ?? []) menuNames.add(n);
  const demandOf = (c) => (c.tc_type === 'N06' ? [] : [
    (searchDemand[c.name] || searchDemand[c.official]) && 'search',
    retailOfficial.has(c.official) && 'retail',
    (menuNames.has(c.name) || menuNames.has(c.official)) && 'menu',
    (seasonAnyMonth.has(c.official) || seasonAnyMonth.has(c.name)) && 'season',
  ].filter(Boolean));
  const staleSince = new Date(new Date(last_date).getTime() - DEMAND_IN.staleDays * 86400_000).toISOString().slice(0, 10);
  const fresh = (rows) => rows.some((x) => x.d >= staleSince);
  const indexCount = { crop: { volume: 0, demand: 0, hold: 0 }, cm: { volume: 0, demand: 0, hold: 0 }, market: { volume: 0, hold: 0 } };
  // 上一次部署時在索引裡的頁（遲滯用）。沒有狀態檔就沒有遲滯，全部照進場門檻判斷。
  const prevIndex = await loadState(INDEX_STATE);
  if (!prevIndex) console.error(`⚠ 找不到 ${INDEX_STATE}：這次沒有遲滯，全部照進場門檻判斷`);
  const wasIndexed = (path) => prevIndex?.paths.has(path) ?? false;
  const indexMetrics = new Map();   // path → { days90, volume90, by }，給進出記錄用
  const since90 = new Date(new Date(last_date).getTime() - 89 * 86400_000).toISOString().slice(0, 10);

  // ── 聚合資料
  const monthly = await q(con, `SELECT year, month, tc_type, plv3_key, plv3, market_code, wavg_price, volume, n_days
    FROM read_parquet('${join(AGG, 'plv3_month.parquet')}') ORDER BY year, month`);
  const daily90 = await q(con, `SELECT trans_date::VARCHAR AS d, tc_type, plv3_key, plv3, market_code, wavg_price, volume, min_price, max_price, n_codes
    FROM read_parquet('${join(AGG, 'plv3_day.parquet')}') WHERE trans_date >= DATE '${since90}' ORDER BY trans_date`);
  // 品項頁「價格走勢」的 K 線：全國日均價（跨市場量加權）逐月、逐週取開高低收。
  // 薄量日不進 K 線：當日全國量不到該月日量中位數的 KLINE_MIN_DAY 就略過——一兩百公斤的零星成交
  // 會把高低價拉成很長的影線。2026-10-28 實測蔬果 72 萬個作物日裡 6.2% 低於此門檻（0.1 → 4.1%、
  // 0.3 → 8.5%）；剔除後月內高低價差中位數 87% → 70%，甘藍這類大宗品項的 K 線不受影響。
  // 均價（MA 用的那個值）不受這個門檻影響：月 K 用 plv3_month 的月均，週 K 用整週量加權。
  const KLINE_MIN_DAY = 0.2;
  const kSince = new Date(new Date(last_date).getTime() - 7 * 66 * 86400_000).toISOString().slice(0, 10);
  const kDay = `WITH nd AS (SELECT trans_date AS d, tc_type, plv3_key, sum(wavg_price * volume) / sum(volume) AS p, sum(volume) AS v
      FROM read_parquet('${join(AGG, 'plv3_day.parquet')}') WHERE wavg_price > 0 AND volume > 0 GROUP BY 1, 2, 3)`;
  const kOhlc = (bucket, where = '') => `${kDay},
    b AS (SELECT *, ${bucket} AS k FROM nd ${where}),
    m AS (SELECT *, median(v) OVER (PARTITION BY tc_type, plv3_key, k) AS mv, sum(p * v) OVER (PARTITION BY tc_type, plv3_key, k) / sum(v) OVER (PARTITION BY tc_type, plv3_key, k) AS wavg,
      sum(v) OVER (PARTITION BY tc_type, plv3_key, k) AS vol FROM b)
    SELECT tc_type, plv3_key, k::VARCHAR AS k, arg_min(p, d) AS o, max(p) AS h, min(p) AS l, arg_max(p, d) AS c,
      any_value(wavg) AS a, any_value(vol) AS v
    FROM m WHERE v >= ${KLINE_MIN_DAY} * mv GROUP BY 1, 2, 3 ORDER BY 3`;
  const kMonth = await q(con, kOhlc(`strftime(d, '%Y-%m')`));
  // 週 K 只給近 66 週：畫一年，前面多 13 週讓 13 週均線從第一根就有值
  const kWeek = await q(con, kOhlc(`date_trunc('week', d)::DATE`, `WHERE d >= DATE '${kSince}'`));
  const marketDay90 = await q(con, `SELECT trans_date::VARCHAR AS d, tc_type, market_code, volume, wavg_price, n_codes, n_crops
    FROM read_parquet('${join(AGG, 'market_day.parquet')}') WHERE trans_date >= DATE '${since90}' ORDER BY trans_date`);
  const xun = await q(con, `SELECT year, month, xun, tc_type, plv3_key, plv3, market_code, wavg_price, volume
    FROM read_parquet('${join(AGG, 'plv3_xun.parquet')}') WHERE market_code = 'ALL'`);
  const marketNames = new Map(
    (await q(con, `SELECT DISTINCT "市場代號" AS code, "市場名稱" AS name, coalesce("種類代碼", '') AS tc
       FROM read_parquet('${join(DATA, 'parquet', 'farm_trans')}/year=${last_date.slice(0, 4)}/d-*.parquet', union_by_name=true)`))
      .map((r) => [`${r.tc}|${r.code}`, r.name]));

  // ── 作物
  const crops = new Map();
  for (const r of monthly) {
    if (!r.plv3_key || !(r.plv3 ?? '').trim()) continue;
    const key = `${r.tc_type}|${r.plv3_key}`;
    if (!crops.has(key)) {
      const t = taxo.get(r.plv3_key) ?? {};
      crops.set(key, {
        tc_type: r.tc_type, plv3_key: r.plv3_key, official: r.plv3,
        name: nameOf(r.plv3), also: aliasOf(r.plv3),
        plv1: t.plv1 ?? null, plv2: t.plv2 ?? null,
        retail: null,   // 官方名會對到多個作物實體，組完後才掛（見下方 attachRetail）
        // 當季是「這個月盛產、可以買」的意思，花卉不在這個語境裡（百合、蝴蝶蘭曾被標成當季）
        seasonal: r.tc_type !== 'N06' && seasonalNames.has(r.plv3),
        seasonCounties: [...(seasonOrigin.get(r.plv3) ?? [])],
        national: [], byMarket: new Map(),
      });
    }
    const c = crops.get(key);
    const point = { ym: `${num(r.year)}-${String(num(r.month)).padStart(2, '0')}`, price: rd(r.wavg_price), volume: rd(num(r.volume), 0), days: num(r.n_days) };
    if (r.market_code === 'ALL') c.national.push(point);
    else {
      if (!c.byMarket.has(r.market_code)) c.byMarket.set(r.market_code, []);
      c.byMarket.get(r.market_code).push(point);
    }
  }
  for (const r of daily90) {
    const c = crops.get(`${r.tc_type}|${r.plv3_key}`);
    if (!c) continue;
    (c.daily ??= []).push({ d: r.d, market: r.market_code, price: rd(r.wavg_price), volume: rd(num(r.volume), 0), min: rd(r.min_price), max: rd(r.max_price), codes: num(r.n_codes) });
  }
  // K 線一列一個陣列 [期別, 開, 高, 低, 收, 均價, 量]：幾百頁都內嵌這份，物件鍵名會讓頁面多一倍重
  for (const [field, rows] of [['month', kMonth], ['week', kWeek]]) {
    for (const r of rows) {
      const c = crops.get(`${r.tc_type}|${r.plv3_key}`);
      if (!c) continue;
      ((c.kline ??= { month: [], week: [] })[field]).push([r.k, rd(r.o, 1), rd(r.h, 1), rd(r.l, 1), rd(r.c, 1), rd(r.a, 1), rd(num(r.v), 0)]);
    }
  }

  // 最近一個交易日的各市場橫向比較。薄量門檻是「該市場當日量 < 該作物當日全國量的
  // MIN_SHARE」就標記為參考值，不進排序結論——去掉薄量之後市場間價差倍率會明顯收斂
  // （甘藍當日 1.70 倍 → 1.18 倍，實測 2026-09-26）。門檻是設計常數，不隨資料變。
  const MIN_SHARE = 0.05;
  function marketsDayOf(c) {
    const rows = throughSolidDay(c.daily);   // 週一只剩幾個小市場時退到前一個夠量的日子，跟頁首全國價同一天（solid-day.mjs）
    if (!rows.length) return null;
    const day = rows.reduce((m, r) => (r.d > m ? r.d : m), rows[0].d);
    const onDay = rows.filter((r) => r.d === day && r.volume > 0 && r.price > 0);
    if (!onDay.length) return null;
    const total = onDay.reduce((s, r) => s + r.volume, 0);
    const list = onDay.map((r) => ({
      code: r.market,
      name: marketNames.get(`${c.tc_type}|${r.market}`) ?? null,
      price: r.price, volume: r.volume,
      // 當日這個市場成交了幾個官方作物代號。市場之間的均價差有一部分來自這個
      // （香瓜：台北二賣的組合與宜蘭不同，均價差 284%），所以數字要讓人看得到。
      codes: r.codes ?? null,
      share: rd(r.volume / total, 3),
      thin: r.volume / total < MIN_SHARE,
    })).sort((a, b) => b.price - a.price);
    const solid = list.filter((m) => !m.thin);
    return {
      date: day, markets: list.length, solidMarkets: solid.length,
      minShare: MIN_SHARE, totalVolume: rd(total, 0),
      // 結論只用量夠的市場算；不足 2 個就講「比不出來」，不要硬給排行
      dearest: solid.length >= 2 ? solid[0] : null,
      cheapest: solid.length >= 2 ? solid.at(-1) : null,
      gapPct: solid.length >= 2 && solid.at(-1).price > 0
        ? Math.round(((solid[0].price - solid.at(-1).price) / solid.at(-1).price) * 100) : null,
      list,
    };
  }

  // ── 零售價回掛：一個官方名可能對到多個作物實體
  // 「紅龍果」就有三筆：N06 花卉一筆、N05 兩筆（其中一筆近 90 天只交易 6 天、批發 5 元）。
  // 照官方名一律掛的話，三筆都拿到同一個零售價，於是算出「零售是批發的 0.59 倍」和「21 倍」。
  // 規則：花卉不掛（零售表是蔬果攤價），其餘只掛給近 90 天交易日最多的那一筆。
  // 代表實體：同一個官方名底下，近 90 天交易日最多、且不是花卉的那一筆。
  // 零售價與產地價都只掛給它——這兩份資料的 key 都是官方名，照名字一律掛就會出事。
  const primarySlugByOfficial = new Map();
  {
    const best = new Map();
    for (const c of crops.values()) {
      if (c.tc_type === 'N06') continue;
      const days = new Set((c.daily ?? []).map((x) => x.d)).size;
      const prev = best.get(c.official);
      if (!prev || days > prev.days) best.set(c.official, { crop: c, days });
    }
    for (const [official, { crop }] of best) {
      primarySlugByOfficial.set(official, `${crop.tc_type.toLowerCase()}-${crop.plv3_key}`);
      if (retailByCrop.has(official)) crop.retail = retailByCrop.get(official);
    }
  }

  // ── 漲跌：最近一個「已結束」的旬 vs 近三年同旬
  const lastCompleteXun = (iso) => {
    const d = new Date(iso);
    let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    let x = day <= 10 ? 1 : day <= 20 ? 2 : 3;
    const endDay = (yy, mm, xx) => (xx === 1 ? 10 : xx === 2 ? 20 : new Date(Date.UTC(yy, mm, 0)).getUTCDate());
    if (day < endDay(y, m, x)) { x -= 1; if (x === 0) { x = 3; m -= 1; if (m === 0) { m = 12; y -= 1; } } }
    return { year: y, month: m, xun: x };
  };
  const target = lastCompleteXun(last_date);
  const xunLabel = `${target.year}-${String(target.month).padStart(2, '0')} ${['上', '中', '下'][target.xun - 1]}旬`;

  // rows：同一個範圍（全國或一個地區）逐旬的量加權均價。withRetail＝false 時不掛台中零售
  // （北部、南部的首頁不拿台中攤價判斷，見 src/lib/region.mjs 的 RETAIL_REGION）。
  const changesFrom = (rows, withRetail = true) => {
    const out = [];
    const histOf = new Map();   // 同旬往年的列先按品項分好，不要每一列都掃全表
    for (const r of rows) {
      if (num(r.month) !== target.month || num(r.xun) !== target.xun) continue;
      if (!(num(r.year) < target.year && num(r.year) >= target.year - 3)) continue;
      if (!(num(r.volume) >= MIN_VOL) || !r.wavg_price) continue;
      const k = `${r.tc_type}|${r.plv3_key}`;
      if (!histOf.has(k)) histOf.set(k, []);
      histOf.get(k).push(r);
    }
    for (const cur of rows) {
      if (num(cur.year) !== target.year || num(cur.month) !== target.month || num(cur.xun) !== target.xun) continue;
      if (!(num(cur.volume) >= MIN_VOL) || !cur.wavg_price) continue;
      const hist = histOf.get(`${cur.tc_type}|${cur.plv3_key}`) ?? [];
      if (hist.length < MIN_YEARS) continue;
      const base = hist.reduce((s, r) => s + Number(r.wavg_price), 0) / hist.length;
      if (!base) continue;
      const c = crops.get(`${cur.tc_type}|${cur.plv3_key}`);
      if (!c) continue;
      out.push({
        slug: `${cur.tc_type.toLowerCase()}-${cur.plv3_key}`,
        name: c.name, official: c.official, also: c.also, tcType: cur.tc_type,
        plv2: c.plv2, seasonal: c.seasonal, seasonCounties: c.seasonCounties,
        retail: withRetail ? c.retail : null, wholesale: rd(cur.wavg_price),
        baseline3y: rd(base), changePct: rd((Number(cur.wavg_price) - base) / base * 100, 1),
        volume: rd(num(cur.volume), 0), baseYears: hist.length,
      });
    }
    return out.sort((a, b) => a.changePct - b.changePct);
  };
  const changes = changesFrom(xun);

  // ── 各地區的漲跌（首頁地區切換，分區與理由見 src/lib/region.mjs）
  // 一區的價＝區內各市場該旬量加權（plv3_xun 的 wavg_price 本來就是量加權，乘回量再除就是區的加權均價）。
  // 各區跟「自己的」近三年同旬比，不跟全國比：區與區之間到貨的品種、等級組成不同，
  // 絕對價位不能直接相比，但自己跟自己的往年比，組成差異大致抵掉。
  // 門檻跟全國榜同一個 MIN_VOL，不用市場頁較寬的 MKT_MIN_VOL：2026-11-04 實測 2026-10 上／中旬，
  // 蔬菜在 5 公噸門檻下全國 72–76 項、北 61–63、中 42、南 46–49 項，六格的榜單綽綽有餘；
  // 降到 1 公噸各區多 12–20 項，多出來的漲跌幅比較極端（2026-09 上旬到 10 中旬五旬合計：
  // 1–5 公噸的 |漲跌| 第 90 百分位 65%、5 公噸以上 53%；超過 ±50% 的 16% vs 11%），
  // 而榜單只取最極端的前六名，正好會撿到這些量薄的。
  const regionCase = `CASE ${REGIONS.map((r) => `WHEN market_code IN (${r.markets.map((m) => `'${m}'`).join(',')}) THEN '${r.key}'`).join(' ')} END`;
  const xunRegion = await q(con, `SELECT year, month, xun, tc_type, plv3_key, region,
      sum(wavg_price * volume) / sum(volume) AS wavg_price, sum(volume) AS volume
    FROM (SELECT *, ${regionCase} AS region FROM read_parquet('${join(AGG, 'plv3_xun.parquet')}')
          WHERE market_code <> 'ALL' AND tc_type <> 'N06' AND volume > 0 AND wavg_price > 0
            AND month = ${target.month} AND xun = ${target.xun} AND year BETWEEN ${target.year - 3} AND ${target.year})
    WHERE region IS NOT NULL GROUP BY ALL`);
  const regionChanges = new Map(REGIONS.map((r) => [r.key,
    changesFrom(xunRegion.filter((x) => x.region === r.key), r.key === RETAIL_REGION)]));

  // 替代品：同官方中類、同期也有量、而且自己沒有變貴。只給 1 個——買菜的人要的是一個明確建議。
  //
  // 曾經試過「已推薦過的降權」來避免版面重複，結果是把最划算的讓給了排前面的品項，
  // 後面的只能拿到「改買韭菜 +13%」這種還在漲的替代品。使用者價值優先於版面多樣性：
  // 同一個高麗菜被推薦三次沒關係，那本來就是現在最划算的葉菜。
  const withAlt = (item, pool = changes) => {
    if (!item.plv2) return [];
    return pool
      // 攤價實測比平常貴一成以上的不推薦（批發便宜、攤子上沒跟著便宜，見 retail-buy.mjs）
      .filter((o) => o.plv2 === item.plv2 && o.slug !== item.slug && o.changePct <= ALT_MAX_PCT && o.tcType === item.tcType && o.retail?.verdict !== 'pricey')
      .sort((a, b) => a.changePct - b.changePct)
      .slice(0, 1)
      .map((o) => ({ slug: o.slug, name: o.name, changePct: o.changePct, retail: o.retail, wholesale: o.wholesale }));
  };

  // 首頁只給「菜」——花卉不屬於買菜情境，但仍保留在 /cheap 的完整榜單
  const food = changes.filter((c) => c.tcType !== 'N06');
  // 攤價已經到買點（或貴過頭）的排前面：那是攤子上量得到的；後面再接沒有實測、批發比常年便宜（貴）的。
  // 有實測但攤價「跟平常差不多」的兩邊都不列，就算批發大跌或大漲。list 已按批發 changePct 由便宜到貴排好。
  const cheapOf = (list) => [
    ...list.filter((c) => c.retail?.verdict === 'cheap').sort((a, b) => retailPct(a.retail) - retailPct(b.retail)),
    ...list.filter((c) => (c.retail?.verdict ?? null) === null && c.changePct < 0),
  ].slice(0, 6);
  const priceyOf = (list, pool = changes) => [
    ...list.filter((c) => c.retail?.verdict === 'pricey').sort((a, b) => retailPct(b.retail) - retailPct(a.retail)),
    ...list.filter((c) => (c.retail?.verdict ?? null) === null && c.changePct > 0).reverse(),
  ].slice(0, 6).map((c) => ({ ...c, alternatives: withAlt(c, pool) }));
  // 當季在首頁跟「划算／先別買」同一種呈現，所以要帶上漲跌與價格（原本只有名稱與產地）。
  // 便宜的排前面——當季又便宜才是真的該買。沒有漲跌的（該旬交易量不足）排最後。
  // 地區版：當季清單是同一批品項（盛產表是全國的），該區量不夠比的品項退回全國的數字並標 fallback，
  // 頁面上寫「全國批發價」；划算／先別買不退回——那兩欄是「這一區」的判斷，混進全國的就講不清楚了。
  const seasonalOf = (typeOk, pool = changes, withRetail = true) => [...crops.values()]
    .filter((c) => c.seasonal && typeOk(c.tc_type) && (c.daily?.length ?? 0) > 0)
    .map((c) => {
      const slug = `${c.tc_type.toLowerCase()}-${c.plv3_key}`;
      const own = pool.find((o) => o.slug === slug);
      const ch = own ?? (pool === changes ? null : changes.find((o) => o.slug === slug));
      return { slug, name: c.name, counties: c.seasonCounties.slice(0, 3),
        changePct: ch?.changePct ?? null, retail: withRetail ? ch?.retail ?? null : null, wholesale: ch?.wholesale ?? null,
        ...(ch && !own ? { fallback: true } : {}) };
    })
    .sort((a, b) => (a.changePct ?? Infinity) - (b.changePct ?? Infinity))
    .slice(0, 12);
  // 蔬果依類別各切一份（首頁分頁「這週青菜／這週水果」）。全國與各地區共用同一套切法。
  const byTypeOf = (pool, withRetail = true) => Object.fromEntries(['N04', 'N05'].map((tc) => {
    const list = pool.filter((c) => c.tcType === tc);
    return [tc, {
      cheap: cheapOf(list),
      pricey: priceyOf(list, pool),
      seasonalNow: seasonalOf((t) => t === tc, pool, withRetail),
    }];
  }));
  const home = {
    lastDate: last_date,
    targetXun: xunLabel,
    basis: `最近完整旬（${xunLabel}）全國加權均價 vs 近三年同旬平均`,
    filters: { minVolumeKg: MIN_VOL, minBaseYears: MIN_YEARS },
    cheap: cheapOf(food),
    pricey: priceyOf(food),
    seasonalNow: seasonalOf((tc) => tc !== 'N06'),
    // 首頁分頁「這週青菜／這週水果」（站主 2026-09-28）：同一套漲跌與當季，依類別各切一份。
    // 分類後品項少，所以「划算」只收便宜的、「先別買」只收貴的，兩塊不會出現同一個品項（判準見 cheapOf）。
    byType: byTypeOf(food),
    // 首頁地區切換（站主 2026-11-04）：同一套分頁，換成該區自己跟自己近三年同旬比。
    // 只有 RETAIL_REGION（中部）掛台中攤價；北部、南部只看該區批發。
    byRegion: Object.fromEntries(REGIONS.map((r) => [r.key, {
      label: r.label, candidates: regionChanges.get(r.key).length,
      byType: byTypeOf(regionChanges.get(r.key), r.key === RETAIL_REGION),
    }])),
    month: thisMonth,
  };

  // ── 寫檔
  const pageState = [];
  let written = 0;
  if (!report) {
    // 只清自己產的目錄與檔案。不能 rm 整個 data/page：transform/animal.mjs 的 meat/ 也放在這裡，
    // 整個刪掉會讓後面的 astro build 因為 getStaticPaths 讀不到 meat/ 而失敗（實測踩過）。
    for (const d of ['crop', 'market', 'crop-market']) {
      await rm(join(PAGE, d), { recursive: true, force: true });
      await mkdir(join(PAGE, d), { recursive: true });
    }
    // typhoon.json 不在這裡：那是上一步 transform/typhoon.mjs 的產物
    for (const f of ['index.json', 'home.json', 'cheap-now.json', 'list-source.json', 'page-state.ndjson'])
      await rm(join(PAGE, f), { force: true });
  }

  // 買菜清單要接上解釋層：這幾份都是前面步驟的產物（順序見 transform/run.mjs）。
  // 單獨跑 emit-page 時它們可能還不存在，所以讀不到就算了，清單少幾個標籤而已。
  const readPage = async (name) =>
    readFile(join(PAGE, name), 'utf-8').then(JSON.parse).catch(() => null);
  const tyData = await readPage('typhoon.json');
  const profData = await readPage('crop-profile.json');
  const fesData = await readPage('festival.json');
  const tyNowByKey = new Map((tyData?.now?.crops ?? []).map((r) => [`${r.tcType}|${r.key}`, r]));

  const changeBySlug = new Map(changes.map((c) => [c.slug, c]));
  const regionChangeBySlug = new Map([...regionChanges].map(([k, list]) => [k, new Map(list.map((c) => [c.slug, c]))]));
  const cropIndex = [];
  // /about/ 要交代「為什麼只有少數品項有價格鏈」「零售倍數差多少」，這些是逐品項算完才知道的，
  // 所以在迴圈裡累計，最後寫進 about.json。
  const facts = { retailRatios: [], chain: { candidates: 0, comparable: 0, threeLayer: 0, blocked: {}, worstBelowOrigin: null } };
  for (const [, c] of crops) {
    const nat = c.national;
    const recent = nat.at(-1);
    const sameMonthLastYear = nat.find((p) => p.ym === `${Number(recent?.ym.slice(0, 4)) - 1}-${recent?.ym.slice(5)}`);
    const days90 = new Set((c.daily ?? []).map((x) => x.d)).size;
    const volume90 = (c.daily ?? []).reduce((s, x) => s + (x.volume ?? 0), 0);
    const years = new Set(nat.map((p) => p.ym.slice(0, 4))).size;
    const score = qualityScore(days90, volume90, years);
    const byVolume = days90 >= INDEX_IN.days90 && volume90 >= INDEX_IN.volume90;
    const demand = demandOf(c);
    const byDemand = !byVolume && demand.length > 0 && days90 >= DEMAND_IN.days90 && fresh(c.daily ?? []);
    const slug = `${c.tc_type.toLowerCase()}-${c.plv3_key}`;
    const decided = decideIndex({ entry: byVolume || byDemand, wasIndexed: wasIndexed(`/crop/${slug}`), days90, volume90 });
    const indexable = decided.indexable;
    const indexBy = byVolume ? 'volume' : byDemand ? 'demand' : decided.by === 'hold' ? 'hold' : null;
    if (indexBy) indexCount.crop[indexBy]++;
    indexMetrics.set(`/crop/${slug}`, { days90, volume90: rd(volume90, 0), by: indexBy });
    const change = changeBySlug.get(slug) ?? null;

    // 價格鏈：產地 → 批發 → 零售。批發要取「產地那一旬」的價，不能用最新月（產地晚約一個月）。
    let chain = null;
    // 同一官方名只有代表實體能組價格鏈：否則「紅龍果」的花卉筆和只交易 6 天的那筆
    // 都會拿到同一份產地價，憑空生出一條鏈
    const og = primarySlugByOfficial.get(c.official) === slug ? originByCrop.get(c.official) : null;
    if (og && originXun) {
      const xr = xun.find((r) => r.plv3_key === c.plv3_key && r.tc_type === c.tc_type && r.market_code === 'ALL'
        && num(r.year) === num(originXun.year) && num(r.month) === num(originXun.month) && num(r.xun) === num(originXun.xun));
      const wholesale = xr?.wavg_price ? rd(xr.wavg_price) : null;
      const label = `${num(originXun.year)}-${String(num(originXun.month)).padStart(2, '0')} ${['上', '中', '下'][num(originXun.xun) - 1]}旬`;
      if (og.ambiguous) {
        chain = { comparable: false, reason: 'ambiguous-origin-item', detail: og.ambiguous, xun: label };
      } else if (wholesale && og.price) {
        const ratio = +(wholesale / og.price).toFixed(2);
        chain = ratio >= RATIO_MIN && ratio <= RATIO_MAX
          ? { comparable: true, xun: label, origin: og.price, originItem: og.productName, originCounties: og.counties,
              originBase: og.base, originUnit: '元/公斤',
              wholesale, retailPerKg: c.retail?.perKg ?? null,
              originToWholesale: ratio,
              wholesaleToRetail: c.retail?.perKg ? +(c.retail.perKg / wholesale).toFixed(2) : null,
              // 農民佔比會被當結論讀，所以要讓前端知道它建立在多少訪價上：
              // 過季水果（柿子 cover 0.13）的零售中位數只來自產季那幾週，不能跟全年天天有價的葉菜等量齊觀
              retailCover: c.retail?.cover ?? null,
              retailSamples: c.retail?.samples ?? null,
              farmerShare: c.retail?.perKg ? Math.round((og.price / c.retail.perKg) * 100) : null }
          : { comparable: false, reason: ratio < RATIO_MIN ? 'wholesale-below-origin' : 'ratio-too-high',
              detail: { origin: og.price, wholesale, ratio }, xun: label };
      }
    }

    const doc = {
      kind: 'crop', slug, tcType: c.tc_type, plv3Key: c.plv3_key,
      name: c.name, official: c.official, also: c.also,
      plv1: c.plv1, plv2: c.plv2, chain,
      retail: c.retail, seasonal: c.seasonal, seasonCounties: c.seasonCounties,
      change: change && { changePct: change.changePct, baseline3y: change.baseline3y, price: change.wholesale, xun: xunLabel, volume: change.volume },
      alternatives: change ? withAlt(change) : [],
      lastDate: last_date,
      latest: recent ? { ym: recent.ym, price: recent.price, volume: recent.volume } : null,
      yoy: recent && sameMonthLastYear?.price ? { lastYearPrice: sameMonthLastYear.price, changePct: rd((recent.price - sameMonthLastYear.price) / sameMonthLastYear.price * 100, 1) } : null,
      monthly: nat,
      markets: [...c.byMarket].map(([code, series]) => ({
        code, name: marketNames.get(`${c.tc_type}|${code}`) ?? null,
        latest: series.at(-1) ?? null, months: series.length,
      })).sort((a, b) => (b.latest?.volume ?? 0) - (a.latest?.volume ?? 0)),
      // 出貨的人要看的是「最近一個交易日各市場的成交均價與量」，月均價看不出來。
      // 逐日比的兩個陷阱都在這裡處理掉：①當天不是每個市場都開秤 ②薄量市場的均價會亂跳
      // （實測：宜蘭 9,600 公斤報 40.2 元 vs 台北一 176,372 公斤報 27.5 元）。
      marketsDay: marketsDayOf(c),
      daily90: c.daily ?? [],
      // 這週只有休市日零星成交時（週一）先不畫這根週 K，等夠量的日子進來再出現
      kline: c.kline ? { ...c.kline, week: c.kline.week.filter((w) => w[0] <= (solidDay(c.daily) ?? last_date)) } : { month: [], week: [] },
      quality: { days90, volume90: rd(volume90, 0), years, score, indexable,
        indexBy, demand },
    };
    if (c.retail?.perKg && recent?.price) {
      facts.retailRatios.push({ name: c.name, ratio: rd(c.retail.perKg / recent.price) });
    }
    if (chain) {
      facts.chain.candidates++;
      if (chain.comparable) {
        facts.chain.comparable++;
        if (chain.origin != null && chain.wholesale != null && chain.retailPerKg != null) facts.chain.threeLayer++;
      } else {
        facts.chain.blocked[chain.reason] = (facts.chain.blocked[chain.reason] ?? 0) + 1;
        // 「農民賣得比批發市場還貴」要舉一個例子才看得懂，取差距最大的那個
        if (chain.reason === 'wholesale-below-origin'
            && (!facts.chain.worstBelowOrigin || chain.detail.ratio < facts.chain.worstBelowOrigin.ratio)) {
          facts.chain.worstBelowOrigin = { name: c.name, ...chain.detail, originItem: og?.productName ?? null };
        }
      }
    }
    if (!report) { await writeFile(join(PAGE, 'crop', `${slug}.json`), JSON.stringify(doc)); written++; }
    pageState.push({ path: `/crop/${slug}`, qualityScore: score, indexable: indexable ? 1 : 0, days90, computedAt: last_date });
    cropIndex.push({ slug, tcType: c.tc_type, plv3Key: c.plv3_key, name: c.name, official: c.official, seasonal: c.seasonal, changePct: change?.changePct ?? null, indexable });

    for (const [code, series] of c.byMarket) {
      const d90 = (c.daily ?? []).filter((x) => x.market === code);
      const v90 = d90.reduce((s, x) => s + (x.volume ?? 0), 0);
      const dd = new Set(d90.map((x) => x.d)).size;
      const cmByVolume = dd >= INDEX_IN.days90 && v90 >= INDEX_IN.volume90;
      const cmByDemand = !cmByVolume && demand.length > 0 && dd >= DEMAND_CM.days90 && v90 >= DEMAND_CM.volume90 && fresh(d90);
      const cmPath = `/crop/${slug}/${code}`;
      const cmIndexable = decideIndex({ entry: cmByVolume || cmByDemand, wasIndexed: wasIndexed(cmPath), days90: dd, volume90: v90 }).indexable;
      const cmIndexBy = cmByVolume ? 'volume' : cmByDemand ? 'demand' : cmIndexable ? 'hold' : null;
      if (cmIndexBy) indexCount.cm[cmIndexBy]++;
      indexMetrics.set(cmPath, { days90: dd, volume90: rd(v90, 0), by: cmIndexBy });
      const cmSlug = `${slug}-${code}`;
      if (!report) {
        await writeFile(join(PAGE, 'crop-market', `${cmSlug}.json`), JSON.stringify({
          kind: 'crop-market', slug: cmSlug, tcType: c.tc_type, plv3Key: c.plv3_key,
          name: c.name, official: c.official,
          marketCode: code, marketName: marketNames.get(`${c.tc_type}|${code}`) ?? null,
          lastDate: last_date, monthly: series, daily90: d90,
          quality: { days90: dd, volume90: rd(v90, 0), score: qualityScore(dd, v90, new Set(series.map((p) => p.ym.slice(0, 4))).size), indexable: cmIndexable,
            indexBy: cmIndexBy },
        }));
        written++;
      }
      pageState.push({ path: cmPath, qualityScore: qualityScore(dd, v90, 1), indexable: cmIndexable ? 1 : 0, days90: dd, computedAt: last_date });
    }
  }

  // ── 市場
  const markets = new Map();
  for (const r of marketDay90) {
    const key = `${r.tc_type}|${r.market_code}`;
    if (!markets.has(key)) markets.set(key, { tc_type: r.tc_type, code: r.market_code, name: marketNames.get(key) ?? null, daily: [] });
    markets.get(key).daily.push({ d: r.d, volume: rd(num(r.volume), 0), price: rd(r.wavg_price), codes: num(r.n_codes), crops: num(r.n_crops) });
  }
  // 市場 × 作物的漲跌：這個市場現在什麼最便宜。
  // 門檻比全國榜寬鬆（單一市場的量本來就小），但仍要求近三年同旬都有量。
  const MKT_MIN_VOL = 1_000;
  // ⚠ 上面的 xun 是用 WHERE market_code='ALL' 查的（全國榜與價格鏈用），裡面沒有各市場的列。
  // 各市場要另外查，而且只取比較會用到的那幾旬，不要把百萬列全載進記憶體。
  const xunMkt = await q(con, `SELECT year, month, xun, tc_type, plv3_key, market_code, wavg_price, volume
    FROM read_parquet('${join(AGG, 'plv3_xun.parquet')}')
    WHERE market_code <> 'ALL' AND month = ${target.month} AND xun = ${target.xun}
      AND year BETWEEN ${target.year - 3} AND ${target.year}`);

  const mktChange = new Map();   // "tc|market" → [{ plv3Key, name, changePct, price, volume }]
  for (const cur of xunMkt) {
    if (num(cur.year) !== target.year || num(cur.month) !== target.month || num(cur.xun) !== target.xun) continue;
    if (!(num(cur.volume) >= MKT_MIN_VOL) || !cur.wavg_price) continue;
    const c = crops.get(`${cur.tc_type}|${cur.plv3_key}`);
    if (!c) continue;
    const hist = xunMkt.filter((r) => r.plv3_key === cur.plv3_key && r.tc_type === cur.tc_type && r.market_code === cur.market_code
      && num(r.year) < target.year && num(r.volume) >= MKT_MIN_VOL && r.wavg_price);
    if (hist.length < MIN_YEARS) continue;
    const base = hist.reduce((s, r) => s + Number(r.wavg_price), 0) / hist.length;
    if (!base) continue;
    const key = `${cur.tc_type}|${cur.market_code}`;
    if (!mktChange.has(key)) mktChange.set(key, []);
    mktChange.get(key).push({
      slug: `${cur.tc_type.toLowerCase()}-${cur.plv3_key}`,
      plv3Key: cur.plv3_key, name: c.name, seasonal: c.seasonal,
      price: rd(cur.wavg_price), baseline3y: rd(base),
      changePct: rd((Number(cur.wavg_price) - base) / base * 100, 1),
      volume: rd(num(cur.volume), 0),
    });
  }
  for (const list of mktChange.values()) list.sort((a, b) => a.changePct - b.changePct);

  // 市場頁第一屏「到貨跟常年同期比」（2026-10-04）：跟漲跌榜同一旬（最近一個已結束的旬），
  // 這個市場平均每個交易日到多少貨，對近三年同旬的同一個數字。用「每個交易日平均」不用旬總量：
  // 休市天數每年不同，總量會被休市拉低。一年同旬開市不到 MKT_VOL_MIN_DAYS 天的那年不算，
  // 基準湊不滿 MIN_YEARS 年就不給（頁面不出這張卡）。
  const MKT_VOL_MIN_DAYS = 3;
  const xunDay0 = target.xun === 1 ? 1 : target.xun === 2 ? 11 : 21;
  const xunDay1 = target.xun === 1 ? 10 : target.xun === 2 ? 20 : 31;
  const mktXunVol = await q(con, `SELECT tc_type, market_code, year(trans_date) AS y,
      count(DISTINCT trans_date) AS days, sum(volume) AS vol
    FROM read_parquet('${join(AGG, 'market_day.parquet')}')
    WHERE volume > 0 AND month(trans_date) = ${target.month}
      AND day(trans_date) BETWEEN ${xunDay0} AND ${xunDay1}
      AND year(trans_date) BETWEEN ${target.year - 3} AND ${target.year}
    GROUP BY 1, 2, 3`);
  const mktVolVsUsual = new Map();   // "tc|market" → { xun, perDay, baselinePerDay, changePct, days, baseYears }
  {
    const byMkt = new Map();
    for (const r of mktXunVol) {
      if (!(num(r.days) >= MKT_VOL_MIN_DAYS)) continue;
      const k = `${r.tc_type}|${r.market_code}`;
      if (!byMkt.has(k)) byMkt.set(k, []);
      byMkt.get(k).push({ y: num(r.y), days: num(r.days), perDay: Number(r.vol) / num(r.days) });
    }
    for (const [k, rows] of byMkt) {
      const cur = rows.find((r) => r.y === target.year);
      const hist = rows.filter((r) => r.y < target.year);
      if (!cur || hist.length < MIN_YEARS) continue;
      const base = hist.reduce((s, r) => s + r.perDay, 0) / hist.length;
      if (!(base > 0)) continue;
      mktVolVsUsual.set(k, { xun: xunLabel, perDay: rd(cur.perDay, 0), baselinePerDay: rd(base, 0),
        changePct: rd(((cur.perDay - base) / base) * 100, 1), days: cur.days, baseYears: hist.length });
    }
  }

  // 各市場第一筆資料的日期：市場清單隨年份變動，/about/ 要能誠實說「這幾個是後來才加入的」。
  // 用 market_day 而不是 L1：這一層已經按市場聚好，量小很多。
  const marketFirst = await q(con, `SELECT tc_type, market_code, min(trans_date)::VARCHAR AS first_date
    FROM read_parquet('${join(AGG, 'market_day.parquet')}') GROUP BY 1, 2`);
  const datasetFirst = marketFirst.reduce((a, r) => (a && a <= r.first_date ? a : r.first_date), null);

  // 市場頁「最近交易日行情表」用：tc|市場|日 → 當天該市場的各品項
  const cropDayByMkt = new Map();
  for (const c of crops.values()) {
    for (const x of c.daily ?? []) {
      if (!(x.volume > 0)) continue;
      const k = `${c.tc_type}|${x.market}|${x.d}`;
      if (!cropDayByMkt.has(k)) cropDayByMkt.set(k, []);
      cropDayByMkt.get(k).push({ slug: `${c.tc_type.toLowerCase()}-${c.plv3_key}`, name: c.name,
        max: x.max, price: x.price, min: x.min, volume: x.volume });
    }
  }

  // 市場頁「我的比價單」用：品項|日 → 當天有成交的各市場（價、量）。
  // 比價單回答採購的三個問題：這個品項今天在這裡多少、比上週漲還跌、同一天別的市場有沒有比較便宜。
  // 三個數字都在這裡算好寫進 latestDay，頁面與瀏覽器只負責顯示（瀏覽器只記使用者勾了哪幾項）。
  const cropDayAll = new Map();
  for (const c of crops.values()) {
    const slug = `${c.tc_type.toLowerCase()}-${c.plv3_key}`;
    for (const x of c.daily ?? []) {
      if (!(x.volume > 0) || !(x.price > 0)) continue;
      const k = `${slug}|${x.d}`;
      if (!cropDayAll.has(k)) cropDayAll.set(k, []);
      cropDayAll.get(k).push({ code: x.market, price: x.price, volume: x.volume });
    }
  }
  // 上週：這個市場在「最近交易日往前 7 天」當天或之前最後一個有交易的日子，最多再往前找 6 天
  // （剛好落在休市日時退一天，不會退到兩週前）。該品項那天沒成交就是 null，不拿更早的日子湊。
  const WOW_BACK = 7, WOW_SLACK = 6;
  const isoShift = (iso, n) => { const t = new Date(`${iso}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
  // 別的市場：同一天、同品項、量佔當天全國該品項 MIN_SHARE 以上（與品項頁當日各市場比較同一條薄量線），
  // 均價比這個市場低的，最多列 ALT_MAX 個。
  const ALT_MAX = 2;

  const marketIndex = [];
  for (const [, m] of markets) {
    const allCrops = [...crops.values()]
      .filter((c) => c.tc_type === m.tc_type)
      .map((c) => ({ name: c.name, official: c.official, plv3Key: c.plv3_key, tcType: c.tc_type, volume: (c.daily ?? []).filter((x) => x.market === m.code).reduce((s, x) => s + (x.volume ?? 0), 0) }))
      .filter((x) => x.volume > 0)
      .sort((a, b) => b.volume - a.volume);
    const top = allCrops.slice(0, 20);
    // 這個市場的集中度：有的市場幾乎只做梨與柿（東勢），有的什麼都收（台北一）。
    // 出貨的人要知道「這裡收不收我的貨」，買菜的人要知道「這個市場賣什麼」。
    // 用近 90 天的量：top5 佔比與「累積到八成需要幾個品項」，後者比佔比更好懂。
    const mktVol = allCrops.reduce((s, x) => s + x.volume, 0);
    let acc = 0, need80 = 0;
    for (const c of allCrops) { acc += c.volume; need80++; if (acc / mktVol >= 0.8) break; }
    const mix = mktVol > 0 ? {
      crops: allCrops.length,
      top5Pct: Math.round((allCrops.slice(0, 5).reduce((s, x) => s + x.volume, 0) / mktVol) * 100),
      cropsFor80: need80,
      // 專做型／綜合型：門檻是設計常數（2026-09-26 看全站分佈訂的）
      kind: need80 <= 3 ? 'focused' : need80 <= 10 ? 'mixed' : 'broad',
    } : null;
    const changes = mktChange.get(`${m.tc_type}|${m.code}`) ?? [];
    const changeBySlug = new Map(changes.map((x) => [x.slug, x]));
    // 最近交易日的全品項行情表：每個品項當天在這個市場的上價（各品種最高）、交易量加權均價、
    // 下價（各品種最低）與交易量。來源是 plv3_day，跟品項頁近 90 天走勢同一份，不另算。
    // 「中價」在品項層沒有（各品種的中價不能相加），所以只給均價，不冒充中價。
    const dayD = m.daily.at(-1)?.d ?? null;
    // 與前一交易日的漲跌：前一交易日＝這個市場上一個有交易的日子（m.daily 倒數第二筆），
    // 該品項前一交易日沒成交就是 null（畫面寫「—」，不拿更早的日子湊）。百分比取一位小數。
    const prevD = m.daily.at(-2)?.d ?? null;
    const prevByCrop = prevD ? new Map((cropDayByMkt.get(`${m.tc_type}|${m.code}|${prevD}`) ?? []).map((x) => [x.slug, x.price])) : new Map();
    const wowD = dayD ? (() => {
      const hi = isoShift(dayD, -WOW_BACK), lo = isoShift(dayD, -WOW_BACK - WOW_SLACK);
      for (let i = m.daily.length - 1; i >= 0; i--) { const d = m.daily[i].d; if (d <= hi) return d >= lo ? d : null; }
      return null;
    })() : null;
    const wowByCrop = wowD ? new Map((cropDayByMkt.get(`${m.tc_type}|${m.code}|${wowD}`) ?? []).map((x) => [x.slug, x.price])) : new Map();
    const latestDay = dayD ? {
      date: dayD,
      prevDate: prevD,
      wowDate: wowD,
      items: (cropDayByMkt.get(`${m.tc_type}|${m.code}|${dayD}`) ?? []).map((x) => {
        const p = prevByCrop.get(x.slug);
        // 這個品項在本市場「最近一個已結束的旬」跟近三年同旬比（與 cheapest／priciest 同一份），沒有基準就是 null
        const ch = changeBySlug.get(x.slug);
        const w = wowByCrop.get(x.slug);
        const others = cropDayAll.get(`${x.slug}|${dayD}`) ?? [];
        const dayTotal = others.reduce((s, r) => s + r.volume, 0);
        const solid = others.filter((r) => r.code !== m.code && dayTotal > 0 && r.volume / dayTotal >= MIN_SHARE);
        const alt = x.price > 0 ? solid.filter((r) => r.price < x.price).sort((a, b) => a.price - b.price).slice(0, ALT_MAX)
          .map((r) => ({ code: r.code, price: r.price, pct: rd(((r.price - x.price) / x.price) * 100, 1) })) : [];
        return { ...x, prevPrice: p > 0 ? p : null, dodPct: p > 0 && x.price > 0 ? rd(((x.price - p) / p) * 100, 1) : null,
          wowPrice: w > 0 ? w : null, wowPct: w > 0 && x.price > 0 ? rd(((x.price - w) / w) * 100, 1) : null,
          altCompared: solid.length, alt,
          xunPct: ch?.changePct ?? null, xunBase: ch?.baseline3y ?? null };
      }).sort((a, b) => b.volume - a.volume),
    } : null;
    const days90 = m.daily.length;
    const volume90 = m.daily.reduce((s, x) => s + (x.volume ?? 0), 0);
    const score = qualityScore(days90, volume90, 14);
    const slug = `${m.tc_type.toLowerCase()}-${m.code}`;
    const mEntry = days90 >= INDEX_IN.days90 && volume90 >= INDEX_IN.volume90;
    const indexable = decideIndex({ entry: mEntry, wasIndexed: wasIndexed(`/market/${slug}`), days90, volume90 }).indexable;
    const mIndexBy = mEntry ? 'volume' : indexable ? 'hold' : null;
    if (mIndexBy) indexCount.market[mIndexBy]++;
    indexMetrics.set(`/market/${slug}`, { days90, volume90: rd(volume90, 0), by: mIndexBy });
    if (!report) {
      await writeFile(join(PAGE, 'market', `${slug}.json`), JSON.stringify({
        kind: 'market', slug, ...m, lastDate: last_date,
        topCrops: top,
        mix,
        // 這個市場現在什麼最便宜／最貴（跟該市場自己的近三年同旬比）
        xun: xunLabel,
        cheapest: changes.slice(0, 10),
        priciest: changes.slice(-10).reverse(),
        changeCount: changes.length,
        latestDay,
        volumeVsUsual: mktVolVsUsual.get(`${m.tc_type}|${m.code}`) ?? null,
        quality: { days90, volume90: rd(volume90, 0), score, indexable, indexBy: mIndexBy },
      }));
      written++;
    }
    pageState.push({ path: `/market/${slug}`, qualityScore: score, indexable: indexable ? 1 : 0, days90, computedAt: last_date });
    marketIndex.push({ slug, tcType: m.tc_type, code: m.code, name: m.name, days90, indexable, mix,
      firstDate: marketFirst.find((r) => r.tc_type === m.tc_type && r.market_code === m.code)?.first_date ?? null });
  }

  // ── 買菜清單的資料來源
  // 靜態站沒有後端，清單是前端用 localStorage 記的，所以要把「所有品項現在貴不貴」
  // 整包給前端自己查。只放清單需要的欄位（幾個品項、多大：node scripts/status.mjs page）。

  // 官方中類（PLV2）太細也太書面——漿果類、仁果類、鱗莖類不是買菜的人腦中的分類。
  // 併成選單用的日常分類，陣列順序就是選單的分組順序，最後兩條是通吃，不會有漏網的。
  const CAT = [
    ['葉菜', (a, b, tc) => tc === 'N04' && b === '葉菜類'],
    ['瓜類', (a, b, tc) => tc === 'N04' && b === '瓜菜類'],
    ['根莖', (a, b, tc) => tc === 'N04' && (b === '莖菜類' || b === '根菜類' || b === '藷類')],
    ['菇類', (a, b, tc) => tc === 'N04' && b === '菇蕈類'],
    ['蔥蒜', (a, b, tc) => tc === 'N04' && b === '鱗莖類'],
    ['茄果椒', (a, b, tc) => tc === 'N04' && b === '果菜類'],
    ['豆類', (a, b, tc) => tc === 'N04' && (b === '豆菜類' || b === '豆類')],
    ['花椰菜', (a, b, tc) => tc === 'N04' && b === '花菜類'],
    ['芽菜', (a, b, tc) => tc === 'N04' && b === '芽菜類'],
    ['柑橘', (a, b, tc) => tc === 'N05' && b === '柑橘類'],
    ['水果', (a, b, tc) => tc === 'N05'],
    ['其他蔬菜', (a, b, tc) => tc === 'N04'],
  ];
  const CAT_ORDER = CAT.map(([n]) => n);
  const catOf = (c) => CAT.find(([, f]) => f(c.plv1, c.plv2, c.tc_type))?.[0] ?? '其他蔬菜';

  const indexableSlugs = new Set(cropIndex.filter((c) => c.indexable).map((c) => c.slug));
  const listSource = {
    lastDate: last_date, xun: xunLabel,
    // 預設清單：一般家庭常買的，全部確認過站上有頁面且資料足夠
    defaults: ['高麗菜', '青江菜', '空心菜', '地瓜葉', '青蔥', '洋蔥', '蘿蔔', '胡蘿蔔',
      '馬鈴薯', '小黃瓜', '番茄', '玉米', '香蕉', '木瓜', '鳳梨', '西瓜'],
    crops: [...crops.values()]
      .filter((c) => c.tc_type !== 'N06')
      .map((c) => {
        const slug = `${c.tc_type.toLowerCase()}-${c.plv3_key}`;
        const ch = changeBySlug.get(slug);
        // 清單只收可收錄的品項（交易量或需求路徑，判準同品項頁）
        if (!indexableSlugs.has(slug)) return null;
        const key = `${c.tc_type}|${c.plv3_key}`;
        const prof = profData?.byCrop?.[key]?.season ?? null;
        const tyNow = tyNowByKey.get(key) ?? null;
        const fesAll = fesData?.byCrop?.[c.plv3_key] ?? null;
        // 節前漲幅：每個節日各一個數字，前端再照「下一個節日」挑。
        // 只收算得出中位數的（判準見 transform/festival.mjs）
        const fesPct = {};
        for (const t of ['cny', 'midAutumn', 'duanwu', 'qingming']) {
          const v = fesAll?.[t]?.medianPeakPct;
          if (v != null) fesPct[t] = v;
        }
        return {
          slug, name: c.name, tcType: c.tc_type, cat: catOf(c),
          changePct: ch?.changePct ?? null,
          wholesale: ch?.wholesale ?? c.national.at(-1)?.price ?? null,
          // 解釋層的旗標：產季、颱風後還沒回穩、節前會漲
          inSeason: prof ? (prof.yearRound || prof.months.includes(Number(last_date.slice(5, 7)))) : null,
          cheapestMonth: prof?.cheapestMonth?.label ?? null,
          tyPct: tyNow && !tyNow.recovered ? tyNow.pct : null,
          fesPct: Object.keys(fesPct).length ? fesPct : null,
          retailPerCatty: retailNow(c.retail),
          // 買點與攤價判斷（見 retailVerdict）：首頁買菜清單跟上面三個分頁講同一件事
          buy: c.retail?.buy?.cheap ?? null,
          retailVerdict: c.retail?.verdict ?? null,
          seasonal: c.seasonal,
          alt: ch ? (withAlt(ch)[0]?.name ?? null) : null,
          // 首頁選了地區時清單也換成該區：[批發價, 比常年 %, 替代品]。該區量不夠比的品項不給，
          // 頁面退回全國數字並標「全國批發價」。陣列不用物件：這份整包內嵌在首頁。
          reg: (() => {
            const o = {};
            for (const r of REGIONS) {
              const rc = regionChangeBySlug.get(r.key).get(slug);
              if (rc) o[r.key] = [rc.wholesale, rc.changePct, withAlt(rc, regionChanges.get(r.key))[0]?.name ?? null];
            }
            return Object.keys(o).length ? o : null;
          })(),
        };
      })
      .filter(Boolean)
      // 選單的分組順序＝CAT 的宣告順序，所以先按分類排，同分類內才按名稱
      .sort((a, b) => (CAT_ORDER.indexOf(a.cat) - CAT_ORDER.indexOf(b.cat))
        || a.name.localeCompare(b.name, 'zh-Hant')),
  };

  // ── /about/ 的事實包：頁面上每一個會變的數字都從這裡讀，.astro 裡不留寫死的值
  const ratios = facts.retailRatios.filter((r) => r.ratio != null).sort((a, b) => a.ratio - b.ratio);
  const step = (name) => coverage?.steps?.find((x) => x.step.startsWith(name));
  const missingGeo = Object.entries(marketGeo.markets ?? {})
    .filter(([, g]) => g.lat == null || g.lon == null)
    .map(([code, g]) => ({ code, name: g.fullName ?? g.query ?? code }));
  const aboutDoc = {
    builtAt: new Date().toISOString(), lastDate: last_date,
    retail: {
      items: ratios.length, markets: retailMarkets, days: 30, lastVisit: retailLastVisit,
      ratioMin: ratios[0] ?? null, ratioMax: ratios.at(-1) ?? null,
      ratioMedian: ratios.length ? ratios[Math.floor(ratios.length / 2)].ratio : null,
      // 極端兩例各取兩個：一個「幾乎沒加價」、一個「接近三倍」，頁面用來說明倍數不可套用
      cheapEnd: ratios.slice(0, 2), dearEnd: ratios.slice(-2).reverse(),
    },
    chain: facts.chain,
    // 首頁地區切換：各區有哪些市場、近一年佔全國交易量幾成（「全國價偏向北部」要有數字撐）
    regions: await (async () => {
      const since365 = new Date(new Date(last_date).getTime() - 364 * 86400_000).toISOString().slice(0, 10);
      const vol = await q(con, `SELECT tc_type, market_code, sum(volume) AS v
        FROM read_parquet('${join(AGG, 'market_day.parquet')}')
        WHERE tc_type IN ('N04', 'N05') AND volume > 0 AND trans_date >= DATE '${since365}' GROUP BY 1, 2`);
      const share = (tc, key) => {
        const all = vol.filter((r) => r.tc_type === tc).reduce((s, r) => s + Number(r.v), 0);
        const part = vol.filter((r) => r.tc_type === tc && regionOfMarket(r.market_code) === key).reduce((s, r) => s + Number(r.v), 0);
        return all > 0 ? rd((part / all) * 100, 1) : null;
      };
      const active = new Set(vol.map((r) => r.market_code));
      const nameOfCode = (code) => marketNames.get(`N04|${code}`) ?? marketNames.get(`N05|${code}`) ?? code;
      return {
        since: since365,
        list: REGIONS.map((r) => ({
          key: r.key, label: r.label,
          markets: r.markets.filter((m) => active.has(m)).map(nameOfCode),
          shareVeg: share('N04', r.key), shareFruit: share('N05', r.key),
          candidates: regionChanges.get(r.key).length,
        })),
        // 不屬於任何一區、只算進全國的市場（台東、花蓮）
        outside: [...active].filter((m) => !regionOfMarket(m)).map(nameOfCode),
        shareOutsideVeg: share('N04', null), shareOutsideFruit: share('N05', null),
      };
    })(),
    typhoon: typhoonDoc
      ? { count: typhoonDoc.typhoons?.length ?? null, crops: Object.keys(typhoonDoc.byCrop ?? {}).length,
          firstYear: typhoonDoc.typhoons?.[0]?.start?.slice(0, 4) ?? null,
          definition: typhoonDoc.definition ?? null }
      : null,
    markets: (() => {
      // 一個市場同時報蔬菜與水果就會有兩筆頁面，所以這裡一律按市場代號去重——
      // /about/ 講的是「幾個市場」，不是幾個頁面。
      const byCode = new Map();
      for (const m of marketIndex) {
        const cur = byCode.get(m.code);
        if (!cur || (m.firstDate && (!cur.firstDate || m.firstDate < cur.firstDate))) {
          byCode.set(m.code, { code: m.code, name: m.name, firstDate: m.firstDate ?? cur?.firstDate ?? null });
        }
      }
      const all = [...byCode.values()];
      return {
        total: all.length, withGeo: all.length - missingGeo.length, missingGeo,
        // 後來才加入的市場：第一筆資料晚於整份資料起始年的，頁面用它講「市場清單隨年份變動」
        joinedLater: all
          .filter((m) => m.firstDate && datasetFirst && m.firstDate.slice(0, 4) > datasetFirst.slice(0, 4))
          .sort((a, b) => b.firstDate.localeCompare(a.firstDate))
          .slice(0, 5),
        firstDate: datasetFirst,
      };
    })(),
    coverage: coverage && {
      l1Rows: Number(coverage.l1Rows),
      byType: coverage.byType ?? null,
      negVolumeRows: coverage.negVolume?.rows != null ? Number(coverage.negVolume.rows) : null,
      nonTradedRows: step('3') ? Number(step('3').rows) : null,
      checkedAt: coverage.checkedAt,
    },
  };

  if (!report) {
    await writeFile(join(PAGE, 'list-source.json'), JSON.stringify(listSource));
    await writeFile(join(PAGE, 'home.json'), JSON.stringify(home, null, 1));
    await writeFile(join(PAGE, 'cheap-now.json'), JSON.stringify({
      lastDate: last_date, targetXun: xunLabel, basis: home.basis, filters: home.filters,
      candidates: changes.length,
      // 蔬果與花卉分開取前 40：花卉的價格是元/把、蔬果是元/公斤，兩者不在同一張榜上比。
      // 以前是全部一起排再取前 40，花卉會佔掉蔬果的名額（/cheap/ 與 llms-full 都讀這兩個陣列，用 tcType 分開顯示）。
      // 每組最多各 40（花卉各 20），候選不夠時兩邊對半，同一品項不會同時出現在便宜與貴兩邊。
      ...(() => {
        const flowers = changes.filter((c) => c.tcType === 'N06');
        const nf = Math.min(40, Math.floor(food.length / 2)), nw = Math.min(20, Math.floor(flowers.length / 2));
        return {
          cheaper: [...food.slice(0, nf), ...flowers.slice(0, nw)],
          pricier: [...food.slice(food.length - nf).reverse(), ...flowers.slice(flowers.length - nw).reverse()],
        };
      })(),
    }, null, 1));
    await writeFile(join(PAGE, 'index.json'), JSON.stringify({
      builtAt: new Date().toISOString(), lastDate: last_date,
      crops: cropIndex.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')), markets: marketIndex,
      counts: { crops: cropIndex.length, markets: marketIndex.length, cropMarket: pageState.filter((p) => p.path.split('/').length === 4).length },
    }));
    await writeFile(join(PAGE, 'about.json'), JSON.stringify(aboutDoc, null, 1));
    await writeFile(join(PAGE, 'page-state.ndjson'), pageState.map((x) => JSON.stringify(x)).join('\n') + '\n');
    const saved = await saveState({ stateFile: INDEX_STATE, logFile: INDEX_LOG, prev: prevIndex, asOf: last_date,
      paths: new Set(pageState.filter((p) => p.indexable).map((p) => p.path)), metrics: indexMetrics });
    if (!saved.written) console.error(`⚠ 收錄狀態：${saved.reason}`);
    else console.error(`收錄狀態 → index-state/indexed.txt（較上次部署 進 ${saved.changes.filter((c) => c.change === 'in').length}、出 ${saved.changes.filter((c) => c.change === 'out').length}）`);
  }

  const ix = pageState.filter((p) => p.indexable).length;
  console.error(`頁面 ${pageState.length} 個（作物 ${cropIndex.length}、市場 ${marketIndex.length}、作物×市場 ${pageState.length - cropIndex.length - marketIndex.length}）`);
  console.error(`可收錄 ${ix} 個（${(ix / pageState.length * 100).toFixed(1)}%）：品項頁 交易量 ${indexCount.crop.volume}＋需求 ${indexCount.crop.demand}、品項×市場 交易量 ${indexCount.cm.volume}＋需求 ${indexCount.cm.demand}＋遲滯 ${indexCount.cm.hold}、市場 ${indexCount.market.volume}＋遲滯 ${indexCount.market.hold}；品項頁遲滯 ${indexCount.crop.hold}`);
  console.error(`漲跌榜 ${changes.length} 個品項（其中菜 ${food.length}）；首頁便宜 ${home.cheap.length}、貴 ${home.pricey.length}、當季 ${home.seasonalNow.length}`);
  console.error(`俗名對照 ${Object.keys(commonName).length} 筆、台中實測零售對到 ${retailByCrop.size} 個作物`);
  console.error(`有替代建議的貴品項：${home.pricey.filter((p) => p.alternatives.length).map((p) => `${p.name}→${p.alternatives.map((a) => a.name).join('/')}`).join('、') || '無'}`);
  console.error(`寫出 ${written} 個檔案 → data/page/`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
