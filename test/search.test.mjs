// 站內搜尋的比對規則（src/lib/search.mjs）與別名表（overrides/crop-alias.json）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normSearch, searchKey, SEARCH_NORM_JS } from '../src/lib/search.mjs';

test('異體字、全形、大小寫、空白都視為同一個字', () => {
  assert.equal(normSearch('蕃茄'), normSearch('番茄'));
  assert.equal(normSearch('臺東'), '台東');
  assert.equal(normSearch('筊白筍'), normSearch('茭白筍'));
  assert.equal(normSearch('Ａ菜'), 'a菜');
  assert.equal(normSearch(' 高 麗菜 '), '高麗菜');
});

test('前端拿到的是同一個函式', () => {
  const window = {};
  new Function('window', SEARCH_NORM_JS)(window);
  for (const s of ['蕃茄', 'Ａ菜', '臺 中', '筊白筍']) assert.equal(window.hkNorm(s), normSearch(s));
});

test('別名進搜尋字串：芭樂找得到番石榴、豬肉找得到毛豬', () => {
  assert.ok(searchKey('n05-00302079005', '番石榴').includes('芭樂'));
  assert.ok(searchKey('hog', '毛豬').includes('豬肉'));
});

test('別名表的鍵都是站上的頁（slug 形狀正確、沒有重複的 show）', () => {
  const t = JSON.parse(readFileSync('overrides/crop-alias.json', 'utf-8'));
  for (const [slug, v] of Object.entries(t.items)) {
    assert.match(slug, /^(n0[456]-\d{11}|[a-z0-9-]+)$/, slug);
    for (const k of Object.keys(v)) assert.ok(['show', 'search'].includes(k), `${slug}.${k}`);
    assert.equal(new Set(v.show ?? []).size, (v.show ?? []).length, slug);
  }
});
