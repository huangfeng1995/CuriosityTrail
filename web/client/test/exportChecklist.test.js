/**
 * 导出前检查：范围、质量档与警告文案的单测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  QUALITY_META,
  qualityMeta,
  volumeOptions,
  chaptersInRange,
  planExport,
} from '../src/components/exportChecklist.js';

function chapter(id, status, volume = '', seq = 1) {
  return { id, title: id, volume, seq, quality: { status } };
}

const chapters = [
  chapter('c1', 'pass', '第一卷', 1),
  chapter('c2', 'draft', '第一卷', 2),
  chapter('c3', 'unchecked', '第二卷', 3),
  chapter('c4', 'pass', '', 4),
];

test('质量档文案：可交付 / 草稿 / 未检查', () => {
  assert.equal(qualityMeta(chapters[0]).label, '可交付');
  assert.equal(qualityMeta(chapters[1]).label, '草稿');
  assert.equal(qualityMeta(chapters[2]).label, '未检查');
  assert.equal(qualityMeta({}).label, '未检查');
  assert.equal(QUALITY_META.pass.tone, 'is-pass');
});

test('范围：全书 / 本卷 / 本章 / 勾选', () => {
  assert.equal(chaptersInRange(chapters, 'all').length, 4);
  assert.deepEqual(
    chaptersInRange(chapters, 'volume', { currentVolume: '第一卷' }).map((c) => c.id),
    ['c1', 'c2']
  );
  assert.deepEqual(
    chaptersInRange(chapters, 'chapter', { currentChapterId: 'c3' }).map((c) => c.id),
    ['c3']
  );
  assert.deepEqual(
    chaptersInRange(chapters, 'selected', { selectedIds: ['c2', 'c4'] }).map((c) => c.id),
    ['c2', 'c4']
  );
});

test('默认只导可交付，并说明排除了什么', () => {
  const plan = planExport(chapters, { includeDrafts: false });
  assert.deepEqual(plan.ids, ['c1', 'c4']);
  assert.match(plan.warning, /已排除 1 章草稿、1 章未检查/);
});

test('勾包含草稿后才带草稿与未检查，并给出警告', () => {
  const plan = planExport(chapters, { includeDrafts: true });
  assert.deepEqual(plan.ids, ['c1', 'c2', 'c3', 'c4']);
  assert.match(plan.warning, /可能还不完整/);
});

test('全部可交付时没有多余警告', () => {
  const plan = planExport([chapter('a', 'pass'), chapter('b', 'pass')], {
    includeDrafts: false,
  });
  assert.equal(plan.warning, '');
  assert.equal(plan.ids.length, 2);
});

test('本卷选项去重且跳过空卷', () => {
  assert.deepEqual(volumeOptions(chapters), ['第一卷', '第二卷']);
});
