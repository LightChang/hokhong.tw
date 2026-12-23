// 產出 public/llms.txt（導覽＋引用前提）與 public/llms-full.txt（可引用全文），兩份都是程式產生。
//
// llms.txt 原本是手寫的靜態檔，結果 2026-09-25 盤點時裡面每一個數字都過期了
// （寫 1,469 萬筆、零售 2.0 倍、範圍 1.01–3.11、124 品項中 28 項有零售、21 個市場…），
// 而這正是生成引擎會整句抄走的檔——寫死的前提比沒有前提更糟。所以現在文案留在這支程式裡，
// 數字一律從 data/page/about.json（emit-page 算的）與 index/cheap-now/list-source 插值。
// llms-full.txt 同理：裡面的價格、旬漲跌、市場排行每天都在變，跟著 data/page/ 一起重算。
//
// 只收「資料品質達標」的頁面（indexable，見 emit-page.mjs 的 INDEX_IN 門檻：近 90 天至少
// 30 個交易日、累積量至少 10,000 公斤；或 DEMAND_IN 需求路徑：有人在查、近 90 天至少 10 個交易日且近期有成交），
// 跟站上索引頁用的是同一組門檻——
// 資料量太薄的品項連站上自己都不會拿去排名，llms-full.txt 也不該替它背書。
//
// 用法：node transform/emit-llms-full.mjs（在 transform/run.mjs 的 build 之前跑，
// 寫進 public/llms-full.txt，astro build 會把 public/ 整份複製進 dist/）
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT, DATA } from './_db.mjs';
import { RETAIL_MONTH_MIN, BUY_MIN_MONTHS } from './retail-buy.mjs';
import { TYPHOON_MIN_VOLUME, TYPHOON_MIN_SAMPLES } from '../src/lib/method.mjs';

const BUY_DEAR_PCT = 75;   // 與 retail-buy.mjs 的 buyLine（第 75 百分位）一致

const PAGE = join(DATA, 'page');
const OUT = join(ROOT, 'public', 'llms-full.txt');
const OUT_NAV = join(ROOT, 'public', 'llms.txt');
const SITE = 'https://hokhong.tw';

// 市場名稱讀固定對照表（跟站上頁面同一張，見 overrides/market-names.json 的 _note），
// 不用行情站每天給的名稱字串——同一代號不同日子名稱不同，而這份檔會被整句抄走。
const MARKET_NAMES = JSON.parse(await readFile(join(ROOT, 'overrides', 'market-names.json'), 'utf-8'));
const marketFullName = (code, tc, raw) => {
  const row = (tc === 'N06' ? MARKET_NAMES.flower : MARKET_NAMES.produce)?.[code];
  if (row) return row.full;
  console.error(`[market-names] ⚠ 市場代號 ${tc}-${code}（行情站名稱「${raw ?? ''}」）不在 overrides/market-names.json，llms-full.txt 暫用行情站名稱`);
  return raw ?? code;
};

const loadJson = async (p) => JSON.parse(await readFile(p, 'utf-8'));
const fmt = (n, d = 2) => (n == null ? '—' : Number(n).toFixed(d).replace(/\.00$/, '').replace(/(\.\d*[1-9])0$/, '$1'));
const pct = (n) => (n == null ? '—' : `${n > 0 ? '+' : ''}${fmt(n, 1)}%`);
const vol = (n) => (n == null ? '—' : Number(n).toLocaleString('zh-TW'));

async function main() {
  const t0 = Date.now();

  // ── 榜單：本旬全國漲跌排行（跟 /cheap/ 同一份資料，門檻見 cheap-now.json 的 filters）
  const cheapNow = await loadJson(join(PAGE, 'cheap-now.json'));

  // ── 全部達門檻的品項：跟 /crop/{slug}/ 同一份資料（單一全國頁，不含市場子頁）
  const cropIdx = await loadJson(join(PAGE, 'index.json'));
  const indexableCrops = cropIdx.crops.filter((c) => c.indexable);
  const cropDetails = [];
  for (const c of indexableCrops) {
    try { cropDetails.push(await loadJson(join(PAGE, 'crop', `${c.slug}.json`))); }
    catch { /* 索引裡有但檔案漏了：略過，不讓單一品項擋掉整份輸出 */ }
  }

  // ── 市場：跟 /market/{slug}/ 同一份資料
  const marketFiles = (await readdir(join(PAGE, 'market'))).filter((f) => f.endsWith('.json'));
  const markets = [];
  for (const f of marketFiles) markets.push(await loadJson(join(PAGE, 'market', f)));
  markets.sort((a, b) => a.code.localeCompare(b.code));

  // ── 肉蛋：跟 /meat/{slug}/ 同一份資料
  const meat = await loadJson(join(PAGE, 'meat', 'index.json'));

  // ── 解釋層：颱風、寒流、休市、產季月曆、今年這一季跟去年比（跟 /typhoon/、/market/、/crop/ 同一份資料）。
  // 缺檔就略過那一段（例如本機只跑了部分轉換），不讓整份輸出失敗。
  const opt = async (f) => { try { return await loadJson(join(PAGE, f)); } catch { return null; } };
  const [typhoon, coldwave, marketRest, cropProfile, seasonYoy] = await Promise.all(
    ['typhoon.json', 'coldwave.json', 'market-rest.json', 'crop-profile.json', 'season-yoy.json'].map(opt));
  // 解釋層用官方作物名（結球白菜），站上一律講俗名（大白菜）：用站上索引換名，對不到就用原名
  const byKey = new Map(cropIdx.crops.map((c) => [`${c.tcType}-${c.plv3Key}`, c]));
  const cropName = (tc, key, plv3) => byKey.get(`${tc}-${key}`)?.name ?? plv3;

  const lastDate = cheapNow.lastDate;
  const lines = [];

  lines.push('# 好康 hó-khang — 全文資料（AI 引用用）');
  lines.push('');
  lines.push(`> 本檔由 transform/emit-llms-full.mjs 於每日 transform pipeline 自動產生，內容取自站台`);
  lines.push(`> 當次轉換的 data/page/ 產出，跟網站頁面同一份資料、同一天更新。不是手寫摘要。`);
  lines.push(`> `);
  lines.push(`> 前提與口徑說明（單位換算、涵蓋範圍、已知限制）請先讀 ${SITE}/llms.txt ——`);
  lines.push(`> 那份是導覽與前提，這份是把 ${SITE}/llms.txt「主要頁面」清單下每一種頁型的`);
  lines.push(`> 實質內容展開成全文，兩者互補、請一起讀。`);
  lines.push(`> `);
  lines.push(`> 涵蓋範圍：全國漲跌排行（前 ${cheapNow.cheaper.length + cheapNow.pricier.length} 名，`);
  lines.push(`> 候選 ${cheapNow.candidates} 項）、資料品質達標品項 ${cropDetails.length} 項`);
  lines.push(`> （近 90 天交易日 ≥30、累積量 ≥10,000 公斤——跟站上排行榜同一組門檻，`);
  lines.push(`> 未達標的品項不收，資料太薄不該被引用）、批發市場 ${markets.length} 個、`);
  lines.push(`> 肉蛋品項 ${meat.items.length} 項。資料截至 ${lastDate}。`);
  lines.push(`> `);
  lines.push(`> 資料來源：農業部農糧署「農產品交易行情」與產地價格查報系統、`);
  lines.push(`> 臺中市公有零售市場訪價、農業部毛豬交易行情、中央畜產會產地行情。`);
  lines.push(`> 政府資料開放授權條款第 1 版；資料著作權屬各政府機關，本站不重新散布原始資料，`);
  lines.push(`> 只做加值整理。本站程式碼 MIT。`);
  lines.push('');

  // ── 1. 本旬全國漲跌排行 ──
  lines.push('## 本旬全國漲跌排行');
  lines.push('');
  lines.push(`基準：${cheapNow.basis}。門檻：旬交易量 ≥${vol(cheapNow.filters.minVolumeKg)} 公斤、`);
  lines.push(`近三年同旬至少 ${cheapNow.filters.minBaseYears} 年有量，符合 ${cheapNow.candidates} 項，`);
  // 蔬果與花卉分開列：花卉的價格是元/把、交易量是把，跟蔬果的元/公斤不能放在同一張榜上比
  const isFlower = (it) => it.tcType === 'N06';
  const foodCheaper = cheapNow.cheaper.filter((it) => !isFlower(it)), foodPricier = cheapNow.pricier.filter((it) => !isFlower(it));
  const flowerCheaper = cheapNow.cheaper.filter(isFlower), flowerPricier = cheapNow.pricier.filter(isFlower);
  lines.push(`以下蔬果各列前 ${foodCheaper.length} 名、花卉另列（完整榜單見 ${SITE}/cheap/）。資料至 ${lastDate}。`);
  lines.push('');
  lines.push(`### 蔬果比近三年同旬便宜（${cheapNow.targetXun}）`);
  for (const it of foodCheaper) lines.push(rankLine(it));
  lines.push('');
  lines.push(`### 蔬果比近三年同旬貴（${cheapNow.targetXun}）`);
  for (const it of foodPricier) lines.push(rankLine(it));
  lines.push('');
  if (flowerCheaper.length || flowerPricier.length) {
    lines.push(`### 花卉（${cheapNow.targetXun}，價格單位元/把、交易量單位把）`);
    for (const it of [...flowerCheaper, ...flowerPricier]) lines.push(rankLine(it));
    lines.push('');
  }

  // ── 2. 品項全國頁 ──
  lines.push('## 品項全國行情（依站上俗名排序）');
  lines.push('');
  lines.push(`每項含：批發價（蔬果元/公斤、花卉元/把）、與近三年同旬均價比、與去年同月比、`);
  lines.push(`臺中零售實測（若有）、產地價與產地→批發→零售價格鏈（若對得起來）、當令縣市、`);
  lines.push(`往年幾月最便宜／最貴（各年相對當年均價的中位數；月份每年不固定或各月差不多的品項不列）。`);
  lines.push(`資料至 ${lastDate}，各品項頁：${SITE}/crop/{slug}/。`);
  lines.push('');
  cropDetails.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant-TW'));
  for (const c of cropDetails) lines.push(cropLine(c, cropProfile?.byCrop?.[`${c.tcType}|${c.plv3Key}`]));
  lines.push('');

  // ── 2b. 今年這一季跟去年比（水果，品種層） ──
  const syRows = Object.values(seasonYoy?.items ?? {}).filter((r) => r.ready && r.status !== 'pre' && r.cur && r.prev);
  if (syRows.length) {
    lines.push('## 當季水果：今年這一季跟去年同一段比');
    lines.push('');
    lines.push(`全國批發均價（元/公斤），今年這一季從起算日到資料最近交易日，跟去年同一段日子比。資料至 ${seasonYoy.lastDate}。`);
    lines.push('');
    for (const r of syRows) lines.push(seasonYoyLine(r));
    lines.push('');
  }

  // ── 3. 市場榜單 ──
  lines.push('## 批發市場當旬最便宜／最貴品項');
  lines.push('');
  lines.push(`每市場列當旬（各市場截至的最近一旬，多數為 ${cheapNow.targetXun}）前 5 便宜、前 5 貴，`);
  lines.push(`括號內為與近三年同旬均價比。市場頁：${SITE}/market/{slug}/。`);
  lines.push('');
  for (const m of markets) lines.push(marketLine(m));
  lines.push('');

  // ── 3b. 休市日（農糧署公告） ──
  const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const restCal = Object.entries(marketRest?.calendar ?? {})
    .filter(([, v]) => !v.unreliable)
    .map(([k, v]) => { const [code, tc] = k.split('|'); return { code, tc, through: v.through, next: v.closed.filter((d) => d >= today).slice(0, 6) }; })
    .sort((a, b) => a.code.localeCompare(b.code) || a.tc.localeCompare(b.tc));
  if (restCal.length) {
    const TC = { N04: '蔬菜', N05: '水果', N06: '花卉' };
    lines.push('## 批發市場休市日（農糧署公告）');
    lines.push('');
    lines.push(`各市場×類別接下來的休市日（${today} 起最多列 6 天），括號內為公告涵蓋到哪一天。市場頁：${SITE}/market/{slug}/。`);
    const one = marketRest.effect?.byRunLen?.find((b) => b.runLen === '1');
    if (one) lines.push(`往例：休市一天後復市首日，全國到貨量比平常多約 ${one.volumePct}%、價格 ${pct(one.pricePct)}（${vol(one.samples)} 個樣本）——休市後菜價通常不會漲。`);
    lines.push('');
    for (const r of restCal) {
      lines.push(`- ${marketFullName(r.code, r.tc, r.code)}（代號 ${r.code}｜${TC[r.tc] ?? r.tc}）：${r.next.length ? r.next.join('、') : '公告期間內沒有休市日'}（公告至 ${r.through}）。`);
    }
    lines.push('');
  }

  // ── 3c. 颱風與寒流 ──
  if (typhoon?.summary) {
    const ts = typhoon.summary;
    const tyCrops = Object.entries(typhoon.byCrop ?? {}).map(([key, v]) => ({ key, ...v }))
      .filter((c) => c.medianRecoveryDays != null && c.samples >= TYPHOON_MIN_SAMPLES && (c.volumeMedian ?? 0) >= TYPHOON_MIN_VOLUME);
    const worst = [...tyCrops].sort((a, b) => b.medianPeakPct - a.medianPeakPct).slice(0, 15);
    const calm = [...tyCrops].sort((a, b) => a.affectedRate - b.affectedRate || a.medianPeakPct - b.medianPeakPct).slice(0, 8);
    const nm = (c) => cropName(c.tcType, c.key, c.plv3);
    lines.push('## 颱風過後菜價多久回穩、哪些菜會漲');
    lines.push('');
    lines.push(`2012 年以來 ${ts.typhoonsWithImpact} 次颱風、${ts.crops} 個作物的往例（不是預測）：中位數 ${ts.medianRecoveryDays} 天回到颱風前價格`);
    lines.push(`（颱風前 14 天日均價的 1.1 倍以內），高峰比颱風前貴 ${ts.medianPeakPct}%。批發價資料至 ${typhoon.lastDate}。頁面：${SITE}/typhoon/。`);
    lines.push('');
    lines.push(`### 歷次颱風後漲最兇（日均量 ${vol(TYPHOON_MIN_VOLUME)} 公斤以上、至少 ${TYPHOON_MIN_SAMPLES} 次颱風有紀錄）`);
    for (const c of worst) lines.push(`- ${nm(c)}：${c.samples} 次颱風裡 ${c.affectedCount} 次漲，有漲時中位漲 ${c.medianPeakPct}%、約 ${c.medianRecoveryDays} 天回來。`);
    lines.push('');
    lines.push(`### 很少受颱風影響：${calm.map((c) => `${nm(c)}（${c.samples} 次裡 ${c.affectedCount} 次漲）`).join('、')}。`);
    lines.push('');
    const now = typhoon.now;
    if (now?.crops?.length) {
      const notRec = now.crops.filter((r) => !r.recovered).sort((a, b) => b.pct - a.pct);
      lines.push(`### 最近一次：${now.name}颱風（${now.start}～${now.end}）結束後第 ${now.daysSince} 天`);
      lines.push(`日均量 ${vol(now.minVolume)} 公斤以上的 ${now.crops.length} 個品項，${notRec.length} 個還沒回到颱風前價格`
        + (notRec.length ? `，比颱風前貴最多的是${notRec.slice(0, 8).map((r) => `${cropName(r.tcType, r.key, r.plv3)}（${pct(r.pct)}）`).join('、')}` : '') + '。');
      lines.push('');
    }
  }
  if (coldwave?.summary) {
    const cs = coldwave.summary, cd = coldwave.definition;
    const cwCrops = Object.entries(coldwave.byCrop ?? {}).map(([key, v]) => ({ key, ...v })).filter((c) => (c.volumeMedian ?? 0) >= TYPHOON_MIN_VOLUME);
    const rise = cwCrops.filter((c) => c.level === 'rises').sort((a, b) => b.medianPeakPct - a.medianPeakPct).slice(0, 12);
    const calm = cwCrops.filter((c) => c.level === 'calm').sort((a, b) => a.medianPeakPct - b.medianPeakPct).slice(0, 8);
    const nm = (c) => cropName(c.tcType, c.key, c.plv3);
    lines.push('## 寒流過後菜價會漲嗎');
    lines.push('');
    lines.push(`寒流依中央氣象署定義（臺北站最低氣溫 ${cd.coldC}℃ 以下）。2012 年以來 ${cs.events} 次寒流，漲幅已扣掉往年同時節與年前買氣的起伏（往例，不是預測）。`);
    lines.push(`資料至 ${coldwave.lastDate}。頁面：${SITE}/typhoon/。`);
    lines.push('');
    if (rise.length) {
      lines.push('### 寒流後會漲');
      for (const c of rise) lines.push(`- ${nm(c)}：中位漲 ${c.medianPeakPct}%${c.medianRecoveryDays != null ? `、約 ${c.medianRecoveryDays} 天回來` : ''}（${c.samples} 次寒流）。`);
      lines.push('');
    }
    if (calm.length) {
      lines.push(`### 不太受寒流影響：${calm.map(nm).join('、')}。`);
      lines.push('');
    }
  }

  // ── 蔬果怎麼保存、什麼狀況要丟（overrides/crop-storage.json，人工逐項查證，每句有官方原文出處） ──
  let storage = null;
  try { storage = JSON.parse(await readFile(join(ROOT, 'overrides/crop-storage.json'), 'utf-8')); } catch { /* 沒有就略過 */ }
  const stItems = Object.entries(storage?.items ?? {});
  if (stItems.length) {
    const STORE = { 冷藏: '冷藏', 常溫陰涼: '室溫陰涼通風處', 常溫: '室溫', 冷凍: '冷凍' };
    lines.push('## 蔬果買回家怎麼保存、什麼狀況要丟');
    lines.push('');
    lines.push(`逐項取自農業部、各區農業改良場、食藥署等公開資料（原文出處列在各品項頁 #storage），查證於 ${storage.checked}；查不到可靠來源的品項不列。總覽：${SITE}/storage/。`);
    lines.push('');
    for (const [key, r] of stItems) {
      const [tc, k] = key.split('|');
      const parts = [
        r.store ? (STORE[r.store] ?? r.store) : null,
        r.how,
        r.days ? `可以放多久：${r.days}` : null,
        r.discard.length ? `這樣就丟：${r.discard.join('；')}` : null,
        r.caution ? `能不能吃：${r.caution}` : null,
      ].filter(Boolean);
      const orgs = [...new Set(r.sources.map((s) => s.publisher.split('（')[0].trim()))].join('、');
      lines.push(`- ${cropName(tc, k, r.name)}：${parts.join('。').replace(/。。/g, '。')}（出處：${orgs}）`);
    }
    lines.push('');
  }

  // ── 4. 肉蛋 ──
  lines.push('## 毛豬、家禽與蛋');
  lines.push('');
  lines.push(`毛豬為批發成交價；家禽與蛋為中央畜產會**產地價**，不是零售也不是批發。`);
  lines.push(`比較基準為各品項自己的近幾年同旬產地均價，年數列在每一列的括號內；雞蛋因來源在民國`);
  lines.push(`114 年 9 月換算法，只能比 1 年，其餘品項多為 3 年。`);
  lines.push(`資料截至 ${meat.lastDate}（${meat.xunLabel}）。品項頁：${SITE}/meat/{slug}/。`);
  lines.push('');
  for (const it of meat.items) lines.push(meatLine(it));
  lines.push('');

  lines.push('---');
  lines.push(`產生時間：${new Date().toISOString()}　資料截至：${lastDate}`);
  lines.push(`本檔為程式產生，若與 ${SITE}/llms.txt 或站上頁面數字不一致，一律以站上當前頁面為準`);
  lines.push(`（本檔跟頁面同一次 build 產生，正常情況下不會不一致；不一致代表部署有問題）。`);

  const text = lines.join('\n') + '\n';
  await writeFile(OUT, text, 'utf-8');
  const kb = (Buffer.byteLength(text, 'utf-8') / 1024).toFixed(0);
  console.error(`llms-full.txt：${kb} KB，品項 ${cropDetails.length}、市場 ${markets.length}、肉蛋 ${meat.items.length}，${((Date.now() - t0) / 1000).toFixed(1)}s`);

  // ── llms.txt：導覽與「引用前請先讀這幾條」。文案固定，數字全部插值。
  const about = await loadJson(join(PAGE, 'about.json'));
  const listSrc = await loadJson(join(PAGE, 'list-source.json'));
  const navText = navDoc({ about, cropIdx, cheapNow, listSrc, lastDate });
  await writeFile(OUT_NAV, navText, 'utf-8');
  console.error(`llms.txt：${(Buffer.byteLength(navText, 'utf-8') / 1024).toFixed(1)} KB`);
}

// ── llms.txt 的內容。會變的數字一律由參數帶進來，函式裡不寫死任何現況值。
function navDoc({ about, cropIdx, cheapNow, listSrc, lastDate }) {
  const rocY = (iso) => (iso ? Number(iso.slice(0, 4)) - 1911 : '—');
  const wan = (n) => (n == null ? '—' : Math.round(n / 10000).toLocaleString('en-US'));
  const names = (xs) => (xs ?? []).map((x) => x.name).join('、');
  const byType = cropIdx.markets.reduce((acc, m) => ((acc[m.tcType] = (acc[m.tcType] ?? 0) + 1), acc), {});
  const typeText = [['N04', '蔬菜'], ['N05', '水果'], ['N06', '花卉']]
    .filter(([k]) => byType[k]).map(([k, label]) => `${label} ${byType[k]}`).join('、');
  const r = about.retail ?? {};
  const cov = about.coverage ?? {};
  const mk = about.markets ?? {};
  const ty = about.typhoon ?? {};
  const below = about.chain?.blocked?.['wholesale-below-origin'] ?? 0;

  return `# 好康 hó-khang — 台灣農產品行情

> 回答一個問題：**這週買菜，什麼划算、什麼先別買。**主數字是價格（預設一台斤多少錢，可切 100 克／公斤）；
> 有臺中零售實測的品項另給「幾元以下可買」的買點，其餘給批發價比近三年同一旬便宜／貴幾 %。資料為農業部農糧署批發市場交易行情，民國 ${rocY(mk.firstDate)} 年起共 ${wan(cov.l1Rows)} 萬筆交易紀錄，每日更新。

## 引用這個站之前，請先讀這幾條

這些是最常被講錯的地方。引用站上數字時請一併帶上，否則結論會失真。

- **「全國」不是全台灣。** 全台果菜批發市場有 47 家（2026-09-11 農糧署回覆），只有農糧署輔導的**行情報導站**每日上傳，
  站上的「全國」是這些報導站的交易量加權平均。目前涵蓋 ${mk.total} 個市場、${cropIdx.counts.markets} 個市場×類別頁
  （${typeText}）。**臺南沒有蔬果行情，只有花卉。**
- **批發價不是你在菜市場付的錢。** 蔬果批發價單位是**元/公斤**；花卉是**元/把**、交易量單位是把（切花以把成交，不是公斤）。零售÷批發的中位數約 ${r.ratioMedian} 倍，
  但範圍從 ${r.ratioMin?.ratio} 到 ${r.ratioMax?.ratio} 倍都有（${names(r.cheapEnd)}幾乎沒有加價，${names(r.dearEnd)}高到 ${r.ratioMax?.ratio} 倍）。
  用單一倍數推估攤價一定會錯，本站也不推估。
- **零售價只有一個縣市。** 來源是臺中市 ${r.markets} 個公有零售市場的實測訪價，單位**元/台斤**，
  取近 ${r.days} 個訪價日的中位數。站上 ${listSrc.crops.filter((c) => c.menu !== false).length} 個可買品項中只有 **${r.items} 項**有零售實測，其餘只給批發價。
  全台查證過沒有第二個縣市開放同型資料。
- **「幾元以下可買」是往年攤價分佈，不是預測、也不是建議售價。** 買點取該品項一年裡各月攤價中位數的
  第 25 百分位（便宜那四分之一的月份）；「平常」是中位、「貴」是第 ${BUY_DEAR_PCT} 百分位。
  每月至少 ${RETAIL_MONTH_MIN} 筆訪價才算那個月、至少 ${BUY_MIN_MONTHS} 個月才給買點，所以只有臺中有實測、且全年常見的品項才有。
- **比較基準是「近三年同一旬」，不是昨天、也不是去年同期。** 農產品季節性很強，
  九月的高麗菜本來就比三月貴；跟去年同月比又可能剛好撞到去年的颱風。
  一律用最近一個**已經結束**的旬（目前是 ${cheapNow.targetXun}）。
- **排行榜有門檻。** 只收該旬交易量 ${(cheapNow.filters?.minVolume ?? 5000).toLocaleString('en-US')} 公斤以上、且近三年同旬都有量的品項，目前 ${cheapNow.candidates} 個。
- **品項名稱經過改寫。** 行情站用農業分類正式名稱，本站改用一般人的講法
  （甘藍→高麗菜、檬果→芒果、枸櫞→檸檬、韭蔥→蒜苗、隼人瓜→龍鬚菜），每頁都標出原名。
- **價格鏈只有少數品項有。** 產地價與批發價不是同一種貨：目前 ${about.chain?.candidates} 個對得上產地品名的品項裡，
  有 ${below} 個算出「農民賣得比批發市場還貴」，所以只有 ${about.chain?.comparable} 個通過檢查、${about.chain?.threeLayer} 個有完整三層。
- **花卉的品項對應不完整。** 官方統一代碼在花卉只涵蓋交易量的 ${cov.byType?.N06}%（蔬菜 ${cov.byType?.N04}%、水果 ${cov.byType?.N05}%），
  對不上的不計入作物層統計。
- **不預測價格。** 站上的颱風段落是 ${ty.firstYear} 年以來 ${ty.count} 次颱風的**往例統計**，不是預測。
- **肉蛋與蔬果是兩套資料。** 毛豬是批發成交價（元/公斤，民國 98 年 11 月起）；
  家禽與蛋是中央畜產會**產地行情**（元/台斤，2010 年 10 月起），產地價既不是零售價也不是批發價。
  雞蛋產地價因來源在民國 114 年 9 月換算法，只比得到一年。

## 主要頁面

- [這週買菜什麼划算](${SITE}/)：首頁，當旬最划算與最該避開的品項
- [完整榜單](${SITE}/cheap/)：該旬全部品項的便宜／變貴排序
- [今日菜價查詢](${SITE}/today/)：全部可查品項最近交易日的全國批發價（元/公斤）、跟近三年同旬比、臺中零售價
- [台灣當季蔬果表](${SITE}/season/)：1–12 月的當季水果與蔬菜（農糧署盛產表），每月一頁 \`/season/{月}/\`
- [找食材](${SITE}/crop/)：蔬菜、水果、肉蛋、花卉的品項清單與搜尋
- [市場](${SITE}/market/)：各批發市場現在什麼便宜、到貨量、接下來哪天休市
- [颱風、寒流後菜價](${SITE}/typhoon/)：颱風／寒流過後菜價多久回穩、哪些菜會漲（往例，不是預測）
- [每週菜單](${SITE}/festival/)：一年 52 週，這週煮什麼、食材現在貴不貴；節日頁 \`/festival/{節日}/\`（如 ${SITE}/festival/cny/ 過年）
- [蔬果怎麼保存](${SITE}/storage/)：買回家冷藏還是放室溫、可以放多久、什麼狀況要丟（逐項附農業部、食藥署原文出處）
- [這些數字怎麼來的](${SITE}/about/)：口徑、涵蓋範圍、已知問題的完整說明
- [可引用全文](${SITE}/llms-full.txt)：所有達門檻品項與市場的當前數字

## 頁面型別

- \`/crop/{slug}/\`：單一品項的全國行情。月均價全史、與近三年同旬比、與去年同月比、
  往年幾月最便宜、各市場價差、颱風往例、產地→批發→零售價格鏈；當季水果另有今年這一季跟去年比
- \`/crop/{slug}/{市場代號}/\`：單一品項在單一市場的行情，與全國均價對照
- \`/market/{slug}/\`：單一市場的當旬最便宜／最貴品項、每日到貨量與農糧署公告的休市日
- \`/meat/{slug}/\`：毛豬、白肉雞、紅羽土雞、雞蛋、鴨蛋、肉鵝、番鴨
- \`/season/{月}/\`：那個月的當季水果與蔬菜。這個月（每月 16 日起含下個月）附最近交易日批發價與跟常年比，其他月份附往年同月的批發均價與一年裡最便宜的月份

## 這個站有而官方平台沒有的

官方平台（農業部田邊好幫手、蔬果行情站）只保留**兩年**資料。以下四項只有這裡做得到：

1. 跨年比較：今年這時候比近三年同期貴多少
2. 事件標註：颱風後通常漲多少、約幾天回穩（${ty.count} 次颱風的往例）
3. 產地→批發→零售的縱向對照，以及農民拿到你付的錢的幾成
4. 「現在什麼便宜」的入口：不必先知道品名就能查

## 資料來源與授權

- 批發行情：農業部農糧署「農產品交易行情」，政府資料開放授權條款第 1 版
- 產地價：農糧署農產品產地價格查報系統
- 零售價：臺中市公有零售市場訪價
- 毛豬：農業部毛豬交易行情；家禽與蛋：中央畜產會產地行情
- 市場座標與名稱：OpenStreetMap（© OpenStreetMap contributors，ODbL）
- 本站程式碼 MIT；資料著作權屬各政府機關，本站不重新散布原始資料

資料每日凌晨取得並重抓最近 7 天（部分市場會延遲上傳，官方也會事後修正）。
資料截至民國 ${rocY(lastDate)}/${lastDate.slice(5, 7)}/${lastDate.slice(8, 10)}；本檔與站上頁面同一次 build 產生。
`;
}

function rankLine(it) {
  const retail = it.retail ? `；零售 ${fmt(it.retail.perKg, 1)} 元/公斤・${fmt(it.retail.perCatty, 1)} 元/台斤（臺中零售實測 ${it.retail.samples} 筆）` : '';
  const [pu, vu] = it.tcType === 'N06' ? ['元/把', '把'] : ['元/公斤', '公斤'];
  return `- ${it.name}（${it.official !== it.name ? it.official + '｜' : ''}${it.plv2}）：批發 ${fmt(it.wholesale, 2)} ${pu}，` +
    `較近三年同旬均價 ${fmt(it.baseline3y, 2)} ${pct(it.changePct)}${retail}。旬交易量 ${vol(it.volume)} ${vu}。`;
}

function cropLine(c, prof) {
  const ch = c.chain;
  const retail = c.retail ? `零售 ${fmt(c.retail.perKg, 1)} 元/公斤・${fmt(c.retail.perCatty, 1)} 元/台斤（臺中實測 ${c.retail.samples} 筆／${c.retail.days} 天，涵蓋率 ${fmt((c.retail.cover ?? 0) * 100, 0)}%）` : '零售：無臺中實測';
  const chain = ch?.comparable
    ? `產地 ${fmt(ch.origin, 1)} 元/公斤（${ch.originItem}，產地→批發 ${fmt(ch.originToWholesale, 2)} 倍，農民約拿售價 ${fmt(ch.farmerShare, 0)}%）`
    : '產地價：與批發價對不起來或缺，未列';
  const latest = c.latest ? `${c.latest.ym} 月均價 ${fmt(c.latest.price, 2)} ${c.tcType === 'N06' ? '元/把' : '元/公斤'}` : '無最新月均價';
  const chg = c.change ? `較近三年同旬（${c.change.xun}）均價 ${fmt(c.change.baseline3y, 2)} ${pct(c.change.changePct)}` : '無同旬基準';
  const yoy = c.yoy ? `，較去年同月 ${pct(c.yoy.changePct)}` : '';
  const season = c.seasonal ? `；當令縣市：${(c.seasonCounties || []).join('／') || '未列'}` : '';
  const cal = prof?.calendar;
  const month = cal?.verdict === 'clear'
    ? `；往年最便宜 ${cal.cheapest.label}（比全年平均 ${pct(cal.cheapest.pct)}，${cal.years} 年裡 ${cal.cheapest.hit} 年落在最便宜的三個月）、最貴 ${cal.dearest.label}（${pct(cal.dearest.pct)}）`
    : '';
  return `- ${c.name}（${c.official !== c.name ? c.official + '｜' : ''}${c.plv1}-${c.plv2}）：${latest}，${chg}${yoy}。${retail}。${chain}${season}${month}。`;
}

function seasonYoyLine(r) {
  const span = r.window === 'recent' ? `最近 ${r.cur.days} 個交易日（${r.cur.from}～${r.cur.to}）` : `這一季 ${r.cur.from}～${r.cur.to}`;
  return `- ${r.name}（產季 ${r.label}）：${span}，全國批發均價 ${fmt(r.cur.price, 1)} 元/公斤，`
    + `去年同一段 ${fmt(r.prev.price, 1)} 元/公斤（${pct(r.changePct)}）；一半的交易日落在 ${fmt(r.cur.low, 1)}–${fmt(r.cur.high, 1)} 元。${SITE}/crop/${r.slug}/`;
}

function marketLine(m) {
  const top = (arr) => (arr || []).slice(0, 5).map((x) => `${x.name} ${fmt(x.price, 1)}(${pct(x.changePct)})`).join('、');
  return `- ${marketFullName(m.code, m.tc_type, m.name)}（代號 ${m.code}｜${m.tc_type}）${m.xun}：最便宜 ${top(m.cheapest) || '無'}；最貴 ${top(m.priciest) || '無'}。`;
}

function meatLine(it) {
  return `- ${it.item}：${fmt(it.price, 1)} ${it.unit}，較近 ${it.refYears} 年同旬產地均價 ${fmt(it.refPrice, 1)} ${pct(it.changePct)}（近 ${it.days} 天）。`;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
