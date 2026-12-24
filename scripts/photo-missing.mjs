#!/usr/bin/env node
// 哪些品項還沒有照片。先列首頁現在會出現的（全國＋北中南的划算、先別買、當季，以及肉蛋），再列其餘可收錄的蔬果。
//   node scripts/photo-missing.mjs
import { readFileSync, existsSync } from 'node:fs';
const read = (p) => JSON.parse(readFileSync(p, 'utf-8'));
const { items } = read('overrides/crop-photos.json');
const h = read('data/page/home.json');
const now = new Map();
for (const b of [h, ...Object.values(h.byRegion ?? {})]) for (const t of ['N04', 'N05']) for (const k of ['cheap', 'pricey', 'seasonalNow']) {
  for (const c of b.byType?.[t]?.[k] ?? []) now.set(c.slug, c.name);
}
const meat = new Map();
for (const m of read('data/page/meat/index.json').items) {
  if (m.retail?.length) for (const r of m.retail) meat.set(`meat/${r.column}`, r.name ?? r.column);
  else meat.set(`meat/${m.slug}`, m.item);
}
const rest = new Map(read('data/page/index.json').crops.filter((c) => c.indexable && c.tcType !== 'N06' && !now.has(c.slug)).map((c) => [c.slug, c.name]));
for (const [label, m] of [['首頁這週會出現', now], ['肉蛋', meat], ['其餘可收錄蔬果', rest]]) {
  const miss = [...m].filter(([k]) => !items[k]);
  console.log(`${label}：${m.size - miss.length}／${m.size} 有照片${miss.length ? `，缺 ${miss.map(([, n]) => n).join('、')}` : ''}`);
}
const lost = Object.entries(items).filter(([, p]) => !existsSync(`public/photos/${p.file}.webp`) || !existsSync(`public/photos/${p.file}-s.webp`));
if (lost.length) { console.log(`✗ 對照表有、檔案不在：${lost.map(([k]) => k).join('、')}`); process.exitCode = 1; }
