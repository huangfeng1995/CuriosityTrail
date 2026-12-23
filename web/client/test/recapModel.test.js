/**
 * 跨章前情：计数与清单口径的单测。
 *
 * 编辑区与右栏必须用同一份数字，作者才不会看到「说参考 3 条、清单里 4 条」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  recapCount,
  recapReferenceItems,
  recapPlaceholder,
  recapSourceLabel,
} from '../src/components/Assistant/recapModel.js';

const recap = {
  previous: { seq: 3, title: '夜行' },
  items: [
    { key: 'summary', label: '上一章摘要', text: '主角连夜出城。' },
    { key: 'threads', label: '未解线索', text: '那封信没有送出' },
    { key: 'characters', label: '在场人物', text: '林昭、老周' },
  ],
  note: '',
};

test('没有改的那句时，参考条数等于结构化前情', () => {
  assert.equal(recapCount(recap), 3);
  assert.equal(recapCount(null), 0);
  assert.equal(recapCount({ items: [] }), 0);
});

test('改了一句后计数加一，清单里多一条「你改的那句」', () => {
  const edited = { ...recap, note: '林昭怀里还揣着那封信。' };
  assert.equal(recapCount(edited), 4);
  const items = recapReferenceItems(edited);
  assert.equal(items.length, 4);
  assert.equal(items[3].key, 'note');
  assert.equal(items[3].label, '你改的那句');
});

test('空白 note 不算一条', () => {
  assert.equal(recapCount({ ...recap, note: '   ' }), 3);
  assert.equal(recapReferenceItems({ ...recap, note: '   ' }).length, 3);
});

test('来源行与占位文案', () => {
  assert.equal(recapSourceLabel(recap), '来自第 3 章《夜行》');
  assert.equal(recapSourceLabel({ previous: null }), '');
  assert.match(recapPlaceholder(recap), /^例：主角连夜出城/);
  assert.match(recapPlaceholder(null), /可补一句前情/);
});
