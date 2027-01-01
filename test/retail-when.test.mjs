import test from 'node:test';
import assert from 'node:assert/strict';
import { retailWhen, retailWhenLabel, retailNameOf } from '../src/lib/retail-when.mjs';

const now = new Date('2026-12-22T06:00:00Z');
test('台中攤價：7 天內才寫這週，過期寫日期', () => {
  assert.equal(retailWhen({ lastVisit: '20261215', week: 40 }, now), '這週');
  assert.equal(retailWhen({ lastVisit: '20261221', week: null }, now), '最近');
  assert.equal(retailWhen({ lastVisit: '20261208', week: 40 }, now), '最近一次（12/8）');
  assert.equal(retailWhenLabel({ lastVisit: '20261208', week: 40 }, now), '最近一次 12/8');
  assert.equal(retailWhenLabel({ lastVisit: '20261214', week: 40 }, new Date('2026-12-21T16:30:00Z')), '最近一次 12/14', '用臺北日期算');
  assert.equal(retailWhenLabel({ week: 40 }, now), '這週');
});

test('欄名：停更超過 7 天才帶日期', () => {
  assert.equal(retailNameOf('20261215', now), '台中零售');
  assert.equal(retailNameOf('20261208', now), '台中零售 12/8');
  assert.equal(retailNameOf(null, now), '台中零售');
});
