// 讀 transform/emit-page.mjs 產出的 per-page JSON。
// build 期間只做讀檔，不查 DuckDB（理由見 transform/STORAGE.md §1）。
import { dayVolumes, solidFloor, throughSolidDay } from './solid-day.mjs';
import { retailWhen, retailNameOf } from './retail-when.mjs';
import { readFile, readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CATTY_KG, fmtNum } from './unit.mjs';

// 不能用 new URL(..., import.meta.url)：build 時這個模組會被打包搬到 dist/.prerender/chunks/，
// 相對路徑就會指向 dist/data/page/（不存在）。一律以專案根目錄解析。
const PAGE = resolve(process.cwd(), 'data/page');

const readJson = async (rel) => JSON.parse(await readFile(join(PAGE, rel), 'utf-8'));
const listSlugs = async (dir) =>
  (await readdir(join(PAGE, dir))).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();

// 市場座標：人工整理（OSM Nominatim + 縣市驗證），不在 data/page 而在 overrides/
// 品項頁也要用它補市場名稱（行情站有幾個代號沒給名字），幾百頁各讀一次檔沒必要，快取住。
let _marketGeo;
export const marketGeo = () => (_marketGeo ??=
  readFile(resolve(process.cwd(), 'overrides/market-geo.json'), 'utf-8')
    .then((s) => JSON.parse(s).markets));

export const siteIndex = () => readJson('index.json');
// /about/ 與品項頁 FAQ 要交代的涵蓋範圍與覆蓋率：全部由 emit-page 算好，頁面不寫死數字
let _about;
export const about = () => (_about ??= readJson('about.json'));
// 台中零售的名稱（來源停更時帶最後訪價日）：整個來源同一天，首頁與各表共用
export const retailName = retailNameOf(JSON.parse(readFileSync(join(PAGE, 'about.json'), 'utf-8')).retail?.lastVisit);
export const cheapNow = () => readJson('cheap-now.json');
export const home = () => readJson('home.json');
// 買菜清單：整包內嵌到首頁，讓瀏覽器端自己查使用者清單上每一項現在貴不貴
export const listSource = () => readJson('list-source.json');
// 幾千個頁面都要用，快取住 promise，不要每頁讀一次檔
let _typhoon;
export const typhoon = () => (_typhoon ??= readJson('typhoon.json').catch(() => null));
// 寒流（transform/coldwave.mjs）：/typhoon/（天災與菜價）用
let _coldwave;
export const coldwave = () => (_coldwave ??= readJson('coldwave.json').catch(() => null));
// 休市：市場頁與市場清單都要用，同樣快取住
let _marketRest;
export const marketRest = () => (_marketRest ??= readJson('market-rest.json').catch(() => null));
// 年節：品項頁（往例）與首頁（節前提醒）都要用
let _festival;
export const festival = () => (_festival ??= readJson('festival.json').catch(() => null));
// 量價關係：品項頁「為什麼是這個價」用
let _volPrice;
export const volumePrice = () => (_volPrice ??= readJson('volume-price.json').catch(() => null));
// 產銷履歷／有機價差：樣本不足時 ready=false，頁面就不講（判準見 transform/tap.mjs）
let _tap;
export const tap = () => (_tap ??= readJson('tap.json').catch(() => null));
// 節日菜單：節日食材頁用（菜色對應是人工表，價格由轉換層接上）
let _festivalMenu;
export const festivalMenu = () => (_festivalMenu ??= readJson('festival-menu.json').catch(() => null));
// 節日用花（transform/festival-flower.mjs）：節日頁、花卉品項頁、花卉市場頁用
let _festivalFlower;
export const festivalFlower = () => (_festivalFlower ??= readJson('festival-flower.json').catch(() => null));
// 品種與進口佔比：品項頁用
let _cropVariety;
export const cropVariety = () => (_cropVariety ??= readJson('crop-variety.json').catch(() => null));
// 品項性格（產季、價格波動度）：品項頁用
let _cropProfile;
export const cropProfile = () => (_cropProfile ??= readJson('crop-profile.json').catch(() => null));
// 當季蔬果（/season/）與今日菜價（/today/）：transform/season-today.mjs 產出。導覽列每一頁都要讀，快取住
let _season;
export const seasonData = () => (_season ??= readJson('season.json').catch(() => null));
let _today;
export const todayData = () => (_today ??= readJson('today.json').catch(() => null));
// 水果「今年這一季跟去年比」（transform/season-yoy.mjs）：品項頁與 /festival/cny/ 共用同一份、同一套講法
let _seasonYoy;
export const seasonYoy = () => (_seasonYoy ??= readJson('season-yoy.json').catch(() => null));
const ymText = (iso) => `${iso.slice(0, 4)} 年 ${Number(iso.slice(5, 7))} 月`;
const mdText = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
// 一項水果的一句話。沒有可比的就講產季與去年整季（已經發生的事實），不講今年
export const seasonYoyText = (r) => {
  if (!r) return '';
  // 不在這裡講「產季幾月到幾月」：品種層的月份跟品項頁（作物層）的產季可能差一個月，同一頁會打架
  if (r.status === 'pre') {
    const ls = r.lastSeason;
    return `${r.name}這一季從 ${ymText(r.nextStart)}起算。`
      + (ls ? `上一季 ${ymText(ls.from)}到 ${ymText(ls.to)}，全國批發均價每公斤 ${price(ls.price)} 元，一半的交易日落在 ${price(ls.low)}–${price(ls.high)} 元。` : '');
  }
  if (!r.ready) return `${r.name}${r.seasonYear ? `這一季從 ${r.seasonYear} 年 ${Number(r.cur.from.slice(5, 7))} 月起算，剛開始` : '剛開始'}。`;
  const span = r.window === 'recent'
    ? `最近 ${Math.round((Date.parse(r.cur.to) - Date.parse(r.cur.from)) / 86_400_000) + 1} 天（到 ${mdText(r.cur.to)}），`
    : ` ${r.seasonYear} 年 ${Number(r.cur.from.slice(5, 7))} 月 1 日到 ${mdText(r.cur.to)}，`;
  return `${r.name}${span}全國批發均價每公斤 ${price(r.cur.price)} 元，${compareWord('去年同一段', r.changePct)}（${price(r.prev.price)} 元）；`
    + `一半的交易日落在 ${price(r.cur.low)}–${price(r.cur.high)} 元。`;
};
// 歷年同期新低／新高（transform/crop-profile.mjs 的 rank）：品項頁與 /cheap/ 共用講法
export const rankSpan = (r) => (r.fullMonth ? `${r.year} 年 ${r.month} 月` : `${r.month} 月 1–${r.toDay} 日`);
export const rankTag = (r) => (r?.kind ? `${r.years} 年同期${r.kind === 'low' ? '最低' : '最高'}` : '');
export const rankText = (name, r, unitWord = '每公斤') => (!r?.kind ? '' :
  `${name}${rankSpan(r)}全國批發均價${unitWord} ${price(r.price)} 元，是 ${r.fromYear} 年起有資料的 ${r.years} 年裡同期${r.kind === 'low' ? '最低' : '最高'}`
  + `（之前${r.kind === 'low' ? '最低' : '最高'}是 ${r.prev.year} 年的 ${price(r.prev.price)} 元）。`);
// 品項×市場頁頁首的常態比較（transform/cm-norm.mjs）：幾千頁都要讀，快取住。沒列在 pages 的頁＝不給這段
let _cmNorm;
export const cmNorm = () => (_cmNorm ??= readJson('cm-norm.json').catch(() => null));
// 市場集中度的說法。門檻在 transform/emit-page.mjs（cropsFor80），這裡只負責講法
export const MIX_TEXT = {
  focused: '專做型',
  mixed: '中型',
  broad: '綜合型',
};

// 波動度分級的說法。級距在 transform/crop-profile.mjs，這裡只負責講法
export const SWING_TEXT = {
  steady: { text: '價格很穩', advice: '不必等，什麼時候買差不多' },
  normal: { text: '價格一般', advice: '等幾天可能小幅變動' },
  jumpy: { text: '價格常跳動', advice: '過幾天再看常常差一兩成' },
};
export const crop = (slug) => readJson(`crop/${slug}.json`);
export const market = (slug) => readJson(`market/${slug}.json`);
export const cropMarket = (slug) => readJson(`crop-market/${slug}.json`);
// 畜禽（毛豬、家禽產地價）：資料形狀與蔬果不同，走 transform/animal.mjs 自己的管線
export const meatIndex = () => readJson('meat/index.json');
export const meat = (slug) => readJson(`meat/${slug}.json`);
export const meatSlugs = () => listSlugs('meat').then((s) => s.filter((x) => x !== 'index'));
export const cropSlugs = () => listSlugs('crop');
export const marketSlugs = () => listSlugs('market');
export const cropMarketSlugs = () => listSlugs('crop-market');

// ── 顯示格式 ──────────────────────────────
export const TC_LABEL = { N04: '蔬菜', N05: '水果', N06: '花卉' };
export const tcLabel = (tc) => TC_LABEL[tc] ?? '其他';

export const price = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}`);
export const pct = (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${Number(v).toFixed(1)}%`);

// 交易量：公斤 → 公噸（超過 10 噸才換單位，避免小品項顯示 0.0 噸）。
// 花卉（tc＝N06）的交易量是「把」，不是公斤，照原數字加「把」，不換算。
export const volume = (kg, tc) => {
  if (kg == null) return '—';
  const n = Number(kg);
  if (tc === 'N06') return `${n.toLocaleString('zh-TW', { maximumFractionDigits: 0 })} 把`;
  return n >= 10_000 ? `${(n / 1000).toFixed(0)} 公噸` : `${n.toLocaleString('zh-TW', { maximumFractionDigits: 0 })} 公斤`;
};

// 西元 ISO → 民國，因為來源與使用者的語彙都是民國年
export const roc = (iso) => {
  if (!iso) return '—';
  const [y, m, d] = iso.split('-');
  return `${Number(y) - 1911}/${m}/${d}`;
};
// 標題與摘要用的短日期「10/1」。跟參考日（全站最後交易日）不同年時改給民國全日期，
// 資料停很久的品項才不會看起來像今年的價。
export const shortDate = (iso, ref) => {
  if (!iso) return '';
  if (ref && iso.slice(0, 4) !== ref.slice(0, 4)) return roc(iso);
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
};

// 最近一個有成交的交易日、各市場交易量加權均價。只給單一市場的價用；對外講全國價一律用下面的 solidDayPrice
// （與 transform/season-today.mjs 的 dayPrice 同一規則，標題、摘要、品項頁、/today/ 講同一個數字）。
export const latestDayPrice = (daily90) => {
  const rows = (daily90 ?? []).filter((r) => r.price > 0 && r.volume > 0);
  if (!rows.length) return null;
  const d = rows.reduce((m, r) => (r.d > m ? r.d : m), rows[0].d);
  const on = rows.filter((r) => r.d === d);
  const vol = on.reduce((s, r) => s + r.volume, 0);
  return { date: d, price: +(on.reduce((s, r) => s + r.price * r.volume, 0) / vol).toFixed(1), volume: Math.round(vol) };
};
// 對外講「全國均價」用這個：最近一天成交量太少（週一多數市場休市）就退到前一個夠量的日子，判法見 solid-day.mjs。
export const solidDayPrice = (daily90) => latestDayPrice(throughSolidDay(daily90));
// 「跟上週比」的上週那一天：最近交易日往前 7 天當天或更早、最多再退 6 天的最後一個交易日。
// 與市場頁比價單（transform/emit-page.mjs 的 WOW_BACK／WOW_SLACK）同一規則，只是換成全國加權。
// 兩天的全國到貨量都要有近 90 天每日中位數的一半以上才比：週一與休市隔天常只有一兩個市場成交
// （2026-11 實測高麗菜、大白菜週一只有中位數的 35–47%，資料當天只進一個市場時 1–8%），拿那種日子比會報出假的「便宜 40%」。
export const weekAgoDayPrice = (daily90, ld) => {
  if (!ld) return null;
  const vol = dayVolumes(daily90);
  const floor = solidFloor(vol);
  if (!(ld.volume >= floor)) return null;
  const shift = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
  const [hi, lo] = [shift(ld.date, -7), shift(ld.date, -13)];
  const p = latestDayPrice((daily90 ?? []).filter((r) => r.d <= hi && r.d >= lo && vol.get(r.d) >= floor));
  return p && { ...p, pct: +(((ld.price - p.price) / p.price) * 100).toFixed(1) };
};
// 買菜的人問「X 今天多少錢、一斤多少」（GSC 2026-12：「高麗菜今日價格」「高麗菜一斤多少錢」）的那一句：
// 批發換台斤、跟上週比、台中攤價與買點。數字全部取自品項頁 JSON，算不出的部分整段不講。
export const buyerLine = (doc, ld) => {
  if (!ld || doc.tcType === 'N06') return '';
  const md = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}`;
  const wk = weekAgoDayPrice(doc.daily90, ld);
  const out = [`批發換算一台斤 ${fmtNum(ld.price * CATTY_KG)} 元`
    + (!wk ? '' : Math.abs(wk.pct) < 0.5 ? `，跟上週 ${md(wk.date)} 差不多`
      : `，比上週 ${md(wk.date)}（一台斤 ${fmtNum(wk.price * CATTY_KG)} 元）${wk.pct > 0 ? '貴' : '便宜'} ${Math.abs(wk.pct).toFixed(0)}%`)
    + '。'];
  const r = doc.retail;
  const now = r?.week ?? r?.perCatty;
  if (r && now != null) {
    out.push(`台中公有市場攤子上${retailWhen(r)}一台斤 ${now} 元`
      + (!r.buy ? ''
        : r.verdict === 'cheap' ? `，已在 ${r.buy.cheap} 元以下的便宜價位`
        : r.verdict === 'pricey' ? `，比平常的 ${r.buy.usual} 元貴，${r.buy.cheap} 元以下才算便宜`
        : `，平常 ${r.buy.usual} 元，${r.buy.cheap} 元以下算便宜`)
      + '。');
  }
  return out.join('');
};
// 旬標籤「2026-09 下旬」→ 給人看的「9 月下旬」；沒有標籤時講「最近一旬」
export const xunText = (label) => (label ? `${Number(label.slice(5, 7))} 月${label.slice(8)}` : '最近一旬');
// 休市日要講星期：使用者記的是「週一休市」，不是日期
const DOW = ['日', '一', '二', '三', '四', '五', '六'];
export const dowLabel = (iso) => DOW[new Date(`${iso}T00:00:00Z`).getUTCDay()];
// 休市日給人看的短格式：9/26（六）
export const restDate = (iso) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}（${dowLabel(iso)}）`;

export const ymLabel = (ym) => {
  const [y, m] = ym.split('-');
  return `${y}/${m}`;
};

// 漲跌方向：價格上漲對消費者不利，用 critical 色；下跌用 pass 色（見 site.css）
const roundsToZero = (v) => Math.abs(v).toFixed(0) === '0';

// 四捨五入後是 0% 的不上色（畫面上寫「跟常年差不多」，不該是紅或綠）。
export const dirClass = (v) => (v == null || roundsToZero(v) ? '' : v > 0 ? 'up' : 'down');

// 漲跌幅的 diverging 分級 → 色塊 class。級距取自 2026-09-12 當時榜單的實際分佈
// （便宜30%+ 5、便宜10–30% 24、持平±10% 34、貴10–30% 20、貴30–100% 17、貴100%+ 7；
// 現在的分佈跑 node scripts/status.mjs page 看候選數，級距本身是設計常數不隨資料變）。
// 色塊編碼「多便宜／多貴」，文字顏色仍由 dirClass 決定（色階淺端不足以當文字色）。
export const levelClass = (v) => {
  if (v == null) return 'lv';
  if (v <= -30) return 'lv lv-c3';
  if (v <= -10) return 'lv lv-c2';
  if (v < 10) return 'lv';
  if (v < 30) return 'lv lv-p1';
  if (v < 100) return 'lv lv-p2';
  return 'lv lv-p3';
};
export const levelText = (v) => {
  if (v == null) return '資料不足';
  if (v <= -30) return '比常年便宜很多';
  if (v <= -10) return '比常年便宜';
  if (v < 10) return '跟常年差不多';
  if (v < 30) return '比常年貴一些';
  if (v < 100) return '比常年貴很多';
  return '比常年貴一倍以上';
};

// ── 給買菜的人看的說法 ──────────────────────
// 主數字一律是「比常年便宜/貴幾 %」。絕對價格只當佐證，因為零售÷批發的倍數逐品項差很多，
// 用單一倍數推估攤價一定會錯（現值在 data/page/about.json 的 retail，別在註解裡寫死）。
export const verdict = (pct) => {
  if (pct == null) return { text: '資料不足', tone: '' };
  if (pct <= -30) return { text: '現在很便宜', tone: 'down' };
  if (pct <= -10) return { text: '比平常便宜', tone: 'down' };
  if (pct < 10) return { text: '跟平常差不多', tone: '' };
  if (pct < 30) return { text: '比平常貴', tone: 'up' };
  return { text: '現在很貴', tone: 'up' };
};

// 比常年便宜 38% → 「便宜 38%」；貴的話講「貴」。方向字比正負號好懂。
// 四捨五入是 0% 的不寫「便宜 0%」「貴 0%」，改說「跟常年差不多」。
export const changeWord = (pct) =>
  pct == null ? '—' : roundsToZero(pct) ? '跟常年差不多' : `${pct < 0 ? '便宜' : '貴'} ${Math.abs(pct).toFixed(0)}%`;

// 句中「比 X 便宜 38%」用這支：四捨五入是 0% 時整句改成「跟 X 差不多」，不會變成「比常年跟常年差不多」。
// compareWord('近三年同一旬', -38) → 「比近三年同一旬便宜 38%」；compareWord('常年', 0.2) → 「跟常年差不多」
export const compareWord = (ref, pct) =>
  pct == null ? '—' : roundsToZero(pct) ? `跟${ref}差不多` : `比${ref}${changeWord(pct)}`;

// 台中公有零售市場實測價。沒有對到的作物就不顯示，不推估。
export const cattyPrice = (retail) => (retail?.perCatty == null ? null : `${retail.perCatty} 元/斤`);

export const seasonText = (c) =>
  !c?.seasonal ? null : c.seasonCounties?.length ? `當季 · 產地 ${c.seasonCounties.slice(0, 2).join('、')}` : '當季';

// ── 市場名稱 ──────────────────────
// 一律讀 overrides/market-names.json，不用行情站每天給的名稱字串（同一代號不同日子給的名稱不同，
// 直接用會讓標題每天來回跳；另有幾個會講錯地方）。欄位定義與來源見該檔 _note。
let _marketNamesTable;
try {
  _marketNamesTable = JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/market-names.json'), 'utf-8'));
} catch {
  _marketNamesTable = { produce: {}, flower: {} };
  console.warn('[market-names] 讀不到 overrides/market-names.json，市場名稱全部退回行情站名稱');
}
let _marketGeoSync;
const geoSync = () => (_marketGeoSync ??= (() => {
  try { return JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/market-geo.json'), 'utf-8')).markets; }
  catch { return {}; }
})());
const _warned = new Set();

// 市場基本資料（地址、交易時間）：overrides/market-info.json，每欄都有官方出處（查證規則見該檔 _note）。
// 沒收錄的市場回 null；交易時間依類別（N04／N05／N06）給，沒有官方寫明的類別是 null。
let _marketInfo;
export const marketInfo = (code, tc) => {
  _marketInfo ??= (() => {
    try { return JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/market-info.json'), 'utf-8')); }
    catch { return {}; }
  })();
  const row = (tc === 'N06' ? _marketInfo.flower : _marketInfo.produce)?.[code];
  if (!row) return null;
  const hours = row.hours?.[tc] ?? null;
  const src = (f) => row.sources?.find((s) => s.field === f) ?? null;
  return { address: row.address ?? null, hours, addressSrc: src('address'), hoursSrc: hours ? src('hours') : null, checked: _marketInfo.checked };
};
// 蔬果怎麼保存、多久、什麼狀況要丟：overrides/crop-storage.json，每一欄都有官方原文出處
// （來源規則見該檔 _note）。查不到可靠來源的品項不在檔內，回 null，頁面整段不出現。
let _storage;
const storageTable = () => (_storage ??= (() => {
  try { return JSON.parse(readFileSync(resolve(process.cwd(), 'overrides/crop-storage.json'), 'utf-8')); }
  catch { return { items: {} }; }
})());
/** @param {string} tcType N04｜N05 @param {string} plv3Key */
export const cropStorage = (tcType, plv3Key) => {
  const t = storageTable();
  const row = t.items?.[`${tcType}|${plv3Key}`];
  return row ? { ...row, checked: t.checked } : null;
};
export const cropStorageAll = () => storageTable();

export const marketNames = (code, tc, rawName) => {
  const flower = tc === 'N06';
  const row = (flower ? _marketNamesTable.flower : _marketNamesTable.produce)?.[code];
  const g = geoSync()[code] ?? {};
  // 座標表只收果菜市場（105、700 例外，它們只有花卉）；同代號的花卉市場不在那個地址
  const geoApplies = !(flower && (g.fullName ?? '').includes('果菜'));
  const lat = geoApplies ? g.lat ?? null : null;
  const lon = geoApplies ? g.lon ?? null : null;
  if (!row) {
    const key = `${tc}-${code}`;
    if (!_warned.has(key)) {
      _warned.add(key);
      console.warn(`[market-names] ⚠ 市場代號 ${key}（行情站名稱「${rawName ?? ''}」）不在 overrides/market-names.json，暫用行情站名稱；請補進對照表`);
    }
    const name = rawName ?? code;
    const title = `${name}${flower ? '花卉' : '果菜'}市場`;
    return { known: false, title, full: (geoApplies && g.fullName) || title, short: name, place: name, nav: null, lat, lon };
  }
  return { known: true, ...row, nav: row.nav ?? null, lat, lon };
};

// 市場頁互連（pm 2026-12-05 關鍵字補強，第一階段不動標題）：依北中南東分組的市場頁清單，
// /today/ 與各市場頁的「其他市場」共用。蔬果市場一個市場一筆（有蔬菜頁連蔬菜、只有水果才連水果，
// 另一頁放 alt），花卉另成一組。分區照 src/lib/region.mjs（東部只有台東、花蓮，那邊不成區，這裡要列）。
export const marketDirectory = async () => {
  const { REGIONS } = await import('./region.mjs');
  const slugs = new Set(await marketSlugs());
  const groups = [...REGIONS.map((r) => ({ label: r.label, codes: r.markets })), { label: '東部', codes: ['930', '950'] }];
  const produce = groups.map((g) => ({
    label: g.label,
    items: g.codes.flatMap((code) => {
      const veg = slugs.has(`n04-${code}`), fruit = slugs.has(`n05-${code}`);
      if (!veg && !fruit) return [];
      const nm = marketNames(code, veg ? 'N04' : 'N05', null);
      return [{ code, name: nm.title, href: `/market/${veg ? 'n04' : 'n05'}-${code}/`, kind: veg ? '蔬菜' : '水果',
        alt: veg && fruit ? { href: `/market/n05-${code}/`, kind: '水果' } : null }];
    }),
  })).filter((g) => g.items.length);
  const flower = [...slugs].filter((s) => s.startsWith('n06-')).sort()
    .map((s) => { const code = s.slice(4); return { code, name: marketNames(code, 'N06', null).title, href: `/market/${s}/` }; });
  return { produce, flower };
};

// 只有代號、不知道類別時（/about/ 的市場清單）：果菜表優先，沒有才查花卉表
export const marketNameByCode = (code, rawName) => {
  const row = _marketNamesTable.produce?.[code] ?? _marketNamesTable.flower?.[code];
  if (row) return row.full;
  return marketNames(code, 'N04', rawName).full;
};

// 常查品項：首頁要連出去的「熱門品項」。
// 不手挑（手挑的清單會過期），取近 90 天全國交易量最大的可收錄蔬果——
// 交易量大的就是大家天天在買、也最常查價格的那些。
let _popular;
export const popularCrops = (n = 16) => (_popular ??= (async () => {
  const idx = await siteIndex();
  const docs = await Promise.all(idx.crops
    .filter((c) => c.indexable && c.tcType !== 'N06')
    .map((c) => crop(c.slug).then((d) => ({ slug: c.slug, name: c.name, tcType: c.tcType, vol: d.quality?.volume90 ?? 0 }))
      .catch(() => null)));
  return docs.filter(Boolean).sort((a, b) => b.vol - a.vol);
})()).then((all) => all.slice(0, n));


// 最新行情：依「最近一次有成交的日子」排序（新的在前），同一天再依當天全國成交量。
// 給首頁與 /cheap/ 的「最新交易日有成交」區塊：每天換一批，讓爬蟲從入口頁走得到最近資料有變的品項頁。
// 只收可收錄的蔬果（noindex 頁不該從入口頁導流），exclude 用來避開同一頁上已經列過的品項。
let _latestTraded;
export const latestTradedCrops = async (n = 20, exclude = []) => {
  _latestTraded ??= (async () => {
    const idx = await siteIndex();
    const rows = await Promise.all(idx.crops
      .filter((c) => c.indexable && c.tcType !== 'N06')
      .map((c) => crop(c.slug).then((d) => {
        const last = (d.daily90 ?? []).map((r) => r.d).sort().at(-1);
        if (!last) return null;
        const vol = d.daily90.filter((r) => r.d === last).reduce((s, r) => s + (r.volume ?? 0), 0);
        return { slug: c.slug, name: c.name, last, vol };
      }).catch(() => null)));
    return rows.filter(Boolean).sort((a, b) => b.last.localeCompare(a.last) || b.vol - a.vol || a.slug.localeCompare(b.slug));
  })();
  const ex = new Set(exclude);
  return (await _latestTraded).filter((c) => !ex.has(c.slug)).slice(0, n);
};
