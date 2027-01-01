import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeRetail } from '../transform/retail-rows.mjs';
import { buyLine, BUY_MIN_MONTHS } from '../transform/retail-buy.mjs';

const row = (d, v, m = '甲') => ({ 市場名稱: m, 訪價日期: d, 絲瓜: String(v) });

test('同市場同日以後抓的檔為準，不重複計算', () => {
  const out = mergeRetail([[row('20261230', 40)], [row('20261230', 45), row('20261231', 46)]]);
  assert.deepEqual(out.map((r) => r['絲瓜']).sort(), ['45', '46']);
});

test('只留最近一年', () => {
  const out = mergeRetail([[row('20251231', 1), row('20260101', 2)], [row('20261231', 3)]]);
  assert.deepEqual(out.map((r) => r['訪價日期']).sort(), ['20260101', '20261231']);
});

test('最新一檔只有兩個月時，買點仍由舊檔補足', () => {
  const month = (ym) => Array.from({ length: 24 }, (_, i) => row(`${ym}${String(i + 1).padStart(2, '0')}`, 40));
  const old = ['202605', '202606', '202607', '202608', '202609', '202610', '202611'].flatMap(month);
  const recent = ['202611', '202612'].flatMap(month);
  const vals = (r) => [Number(r['絲瓜'])];
  assert.equal(buyLine(recent, vals), null);
  assert.ok(buyLine(mergeRetail([old, recent]), vals).months >= BUY_MIN_MONTHS);
});

test('沒有資料回空陣列', () => assert.deepEqual(mergeRetail([]), []));
