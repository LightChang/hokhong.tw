import { test } from 'node:test';
import assert from 'node:assert/strict';
import { seasonMonths } from '../src/lib/season-month.mjs';

test('16 日起下個月先準備，15 日還沒', () => {
  assert.deepEqual(seasonMonths('2026-12-15'), { month: 12, next: null });
  assert.deepEqual(seasonMonths('2026-12-16'), { month: 12, next: 1 });
  assert.deepEqual(seasonMonths('2027-01-16'), { month: 1, next: 2 });
});
test('換月看日曆：1 日就換，跨年也一樣', () => {
  assert.deepEqual(seasonMonths('2026-12-31'), { month: 12, next: 1 });
  assert.deepEqual(seasonMonths('2027-01-01'), { month: 1, next: null });
});
test('一年每一天都給得出月份，下個月一定是接著的那個月', () => {
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2028, 0, 1); t += 86400000) {
    const iso = new Date(t).toISOString().slice(0, 10);
    const { month, next } = seasonMonths(iso);
    assert.equal(month, Number(iso.slice(5, 7)));
    if (next != null) assert.equal(next, month === 12 ? 1 : month + 1);
  }
});
test('壞日期直接丟錯，不要默默算出 NaN 月', () => {
  assert.throws(() => seasonMonths(''));
});
