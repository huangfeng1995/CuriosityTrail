/**
 * 右栏记忆面板显示口径的单测。
 *
 * 重点盯住三个边界：空列表、全部剔除、最后一条被剔除后入口还在。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  visibleRefs,
  panelVisible,
  regenerateEnabled,
} from '../src/components/Assistant/memoryView.js';

const refs = [
  { id: 'chapter:c1:0', label: '第 1 章·雨夜' },
  { id: 'conv_raw:m1:0', label: '对话·原文' },
];

test('visibleRefs：去掉已剔除的条目，其余原样保留', () => {
  assert.deepEqual(visibleRefs(refs, []), refs);
  assert.deepEqual(visibleRefs(refs, ['chapter:c1:0']), [refs[1]]);
  assert.deepEqual(visibleRefs(refs, ['chapter:c1:0', 'conv_raw:m1:0']), []);
});

test('visibleRefs：空/异常入参不抛错', () => {
  assert.deepEqual(visibleRefs([], []), []);
  assert.deepEqual(visibleRefs(null, null), []);
  assert.deepEqual(visibleRefs(undefined, ['x']), []);
  assert.deepEqual(visibleRefs([null, refs[0]], []), [refs[0]]);
});

test('panelVisible：有条目就显示', () => {
  assert.equal(panelVisible(refs, []), true);
  assert.equal(panelVisible(refs, ['chapter:c1:0']), true);
});

test('panelVisible：全部剔除后仍显示（保留重新生成入口）', () => {
  assert.equal(panelVisible(refs, ['chapter:c1:0', 'conv_raw:m1:0']), true);
});

test('panelVisible：没有条目也没有剔除记录时不显示', () => {
  assert.equal(panelVisible([], []), false);
  assert.equal(panelVisible(null, null), false);
  assert.equal(panelVisible(undefined, []), false);
});

test('regenerateEnabled：有原提问才可重新生成', () => {
  assert.equal(regenerateEnabled({ prompt: '继续写下一段' }), true);
  assert.equal(regenerateEnabled({ prompt: '继续写下一段', excludedRefIds: ['a'] }), true);
  assert.equal(regenerateEnabled({ prompt: '' }), false);
  assert.equal(regenerateEnabled({ prompt: '   ' }), false);
  assert.equal(regenerateEnabled({}), false);
  assert.equal(regenerateEnabled(null), false);
});
