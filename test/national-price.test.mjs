// 對外的全國價只准走「成交量夠的交易日」：直接用 latestDayPrice 的只能是單一市場的價
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('/today/ 與品項頁的全國價用同一個函式', () => {
  for (const p of ['src/pages/today.astro', 'src/pages/crop/[slug].astro']) {
    assert.ok(src(p).includes('solidDayPrice('), p);
    assert.ok(!src(p).includes('latestDayPrice'), p);
  }
});
test('轉換層挑「最近一天」的幾支都先過 throughSolidDay', () => {
  for (const p of ['season-today', 'festival-flower', 'emit-page']) assert.ok(src(`transform/${p}.mjs`).includes('throughSolidDay('), p);
});
