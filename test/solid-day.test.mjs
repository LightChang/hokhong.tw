import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solidDay, throughSolidDay } from '../src/lib/solid-day.mjs';
import { latestDayPrice, solidDayPrice } from '../src/lib/pagedata.mjs';

const row = (d, volume, price = 40, market = '109') => ({ d, volume, price, market });
const normal = Array.from({ length: 12 }, (_, i) => row(`2026-12-${String(i + 8).padStart(2, '0')}`, 5000));

test('週一只有零星成交：退回前一個夠量的日子，價格與日期一起換', () => {
  const rows = [...normal, row('2026-12-20', 4000, 48.8), row('2026-12-21', 185, 112.1)];
  assert.equal(latestDayPrice(rows).price, 112.1);
  assert.deepEqual(solidDayPrice(rows), { date: '2026-12-20', price: 48.8, volume: 4000 });
});
test('最近一天夠量就用最近一天', () => {
  assert.equal(solidDay([...normal, row('2026-12-20', 2600)]), '2026-12-20');
});
test('三天內沒有夠量的日子（產季尾聲）維持最近一天，不拿更早的價', () => {
  assert.equal(solidDay([...normal, row('2026-12-24', 50)]), '2026-12-24');
});
test('同一天多個市場的量合計後才判斷；0 元與 0 量不算', () => {
  const rows = [...normal, row('2026-12-20', 1500), row('2026-12-20', 1500, 41, '104'), row('2026-12-21', 9999, 0)];
  assert.equal(solidDay(rows), '2026-12-20');
});
test('沒有資料', () => {
  assert.equal(solidDay([]), null);
  assert.deepEqual(throughSolidDay(undefined), []);
  assert.equal(solidDayPrice([]), null);
});
