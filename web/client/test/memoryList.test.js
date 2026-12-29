/**
 * 左栏记忆面板纯函数单测：确认摘要、错误文案、建议过滤、默认不勾选。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  summarizeDelete,
  mapError,
  filterSuggestible,
  defaultCheckedSuggestions,
} from '../src/components/Sidebar/memoryList.js';

test('summarizeDelete：空数组返回空摘要', () => {
  const result = summarizeDelete([]);
  assert.equal(result.count, 0);
  assert.deepEqual(result.previews, []);
  assert.equal(result.more, 0);
  assert.equal(result.text, '');
  assert.equal(summarizeDelete(null).count, 0);
});

test('summarizeDelete：单条取前 20 字', () => {
  const long = '一二三四五六七八九十一二三四五六七八九十多出来的字';
  const result = summarizeDelete([{ text: long }]);
  assert.equal(result.count, 1);
  assert.equal(result.previews.length, 1);
  assert.equal(result.previews[0], long.slice(0, 20));
  assert.equal(result.more, 0);
  assert.equal(result.text, long.slice(0, 20));
});

test('summarizeDelete：最多 3 条，超出显示「等 N 条」', () => {
  const items = [
    { text: '甲条记忆' },
    { text: '乙条记忆' },
    { text: '丙条记忆' },
    { text: '丁条记忆' },
    { text: '戊条记忆' },
  ];
  const result = summarizeDelete(items);
  assert.equal(result.count, 5);
  assert.equal(result.previews.length, 3);
  assert.equal(result.more, 2);
  assert.match(result.text, /^甲条记忆；乙条记忆；丙条记忆；等 2 条$/);
});

test('summarizeDelete：块条目用 preview 兜底', () => {
  const result = summarizeDelete([{ label: '第 1 章·雨夜', preview: '雨夜的巷子很窄' }]);
  assert.equal(result.previews[0], '雨夜的巷子很窄');
});

test('mapError：取响应体里的中文 error', () => {
  const err = { response: { status: 500, data: { error: '删除失败，请稍后重试', code: 'MEMORY_DELETE_FAILED' } } };
  assert.equal(mapError(err, '兜底'), '删除失败，请稍后重试');
});

test('mapError：缺字段/网络错误回落到兜底中文', () => {
  assert.equal(mapError(new Error('Request failed with status code 500'), '删除失败，请稍后重试'), '删除失败，请稍后重试');
  assert.equal(mapError({ response: { data: {} } }, '剔除失败'), '剔除失败');
  assert.equal(mapError({ response: { data: { error: '   ' } } }, '剔除失败'), '剔除失败');
  assert.equal(mapError({ response: { data: { error: 123 } } }, '剔除失败'), '剔除失败');
  assert.equal(mapError(null, '剔除失败'), '剔除失败');
});

test('filterSuggestible：去掉保护项、重复项与空文本', () => {
  const items = [
    { id: 'n1', kind: 'note', text: '失效记忆' },
    { id: 'n1', kind: 'note', text: '重复出现' },
    { id: 'n2', kind: 'note', text: '手动记的', protected: true },
    { id: 'n3', kind: 'chunk', text: '不可删', deletable: false },
    { id: 'n4', kind: 'note', text: '   ' },
    { id: '', kind: 'note', text: '没有 id' },
    { id: 'c1', kind: 'chunk', text: '孤儿块', preview: '正文' },
  ];
  const kept = filterSuggestible(items);
  assert.deepEqual(kept.map((item) => item.id), ['n1', 'c1']);
});

test('filterSuggestible：异常入参返回空数组', () => {
  assert.deepEqual(filterSuggestible(null), []);
  assert.deepEqual(filterSuggestible(undefined), []);
});

test('defaultCheckedSuggestions：默认一条都不勾，且每次是新数组', () => {
  const first = defaultCheckedSuggestions();
  const second = defaultCheckedSuggestions();
  assert.deepEqual(first, []);
  assert.notEqual(first, second);
});
