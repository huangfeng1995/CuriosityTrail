/**
 * 建书两步与建章卡的纯逻辑。
 *
 * 验的是三件作者能直接感知的事：
 *   - 书的第二步两个字段都可以不填，请求与老版本一致；
 *   - 建章卡的标题预填「第 N 章」，N 按本章最大序号往后排；
 *   - 视角默认沿用上一章，没有上一章就用第三人称·主角。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  DEFAULT_PERSPECTIVE,
  buildWorkPayload,
  buildChapterPayload,
  defaultChapterCard,
  nextChapterSeq,
  previousChapter,
} from '../src/components/createForms.js';

const chapters = [
  { id: 'c1', work_id: 'w1', seq: 1, perspective: '' },
  { id: 'c2', work_id: 'w1', seq: 2, perspective: '第一人称·主角' },
  { id: 'c9', work_id: 'w2', seq: 7, perspective: '第三人称·全知' },
];

test('新建作品：只填书名时请求体与老版本一致', () => {
  assert.deepStrictEqual(buildWorkPayload({ title: ' 温县 ' }), { title: '温县' });
  assert.strictEqual(buildWorkPayload({ title: '   ' }), null);
});

test('新建作品：题材与预计字数填了才带上', () => {
  assert.deepStrictEqual(
    buildWorkPayload({ title: '温县', genre: ' 历史 ', targetWords: 300000 }),
    { title: '温县', genre: '历史', targetWords: 300000 }
  );
  // 0 与负数都当作「没填」，不写进库
  assert.deepStrictEqual(buildWorkPayload({ title: '温县', targetWords: 0 }), {
    title: '温县',
  });
});

test('下一章序号：只看这部作品，取最大值加一', () => {
  assert.strictEqual(nextChapterSeq(chapters, 'w1'), 3);
  assert.strictEqual(nextChapterSeq(chapters, 'w2'), 8);
  assert.strictEqual(nextChapterSeq([], 'w1'), 1);
  assert.strictEqual(nextChapterSeq(chapters, 'w3'), 1);
});

test('上一章：序号最大的那一章', () => {
  assert.strictEqual(previousChapter(chapters, 'w1').id, 'c2');
  assert.strictEqual(previousChapter(chapters, 'w2').id, 'c9');
  assert.strictEqual(previousChapter([], 'w1'), null);
});

test('建章卡：标题预填第 N 章，视角沿用上一章', () => {
  const card = defaultChapterCard({ chapters, workId: 'w1' });
  assert.strictEqual(card.title, '第 3 章');
  assert.strictEqual(card.outline, '');
  assert.strictEqual(card.perspective, '第一人称·主角');
});

test('建章卡：上一章没记视角、或还没有章节时用默认视角', () => {
  const noPerspective = [
    { id: 'c1', work_id: 'w1', seq: 1, perspective: '' },
    { id: 'c2', work_id: 'w1', seq: 2, perspective: null },
  ];
  assert.strictEqual(
    defaultChapterCard({ chapters: noPerspective, workId: 'w1' }).perspective,
    DEFAULT_PERSPECTIVE
  );
  const empty = defaultChapterCard({ chapters: [], workId: 'w1' });
  assert.strictEqual(empty.title, '第 1 章');
  assert.strictEqual(empty.perspective, DEFAULT_PERSPECTIVE);
});

test('建章并开写：标题、大纲、视角一起提交', () => {
  assert.deepStrictEqual(
    buildChapterPayload({
      title: ' 第 3 章 ',
      outline: ' 杨平离开温县 ',
      perspective: '第三人称·主角',
    }),
    { title: '第 3 章', perspective: '第三人称·主角', outline: '杨平离开温县' }
  );
});

test('先建空章：不带大纲，也不带空标题', () => {
  assert.deepStrictEqual(
    buildChapterPayload({
      title: '第 3 章',
      outline: '杨平离开温县',
      perspective: '第三人称·主角',
      withOutline: false,
    }),
    { title: '第 3 章', perspective: '第三人称·主角' }
  );
  // 标题留空时交给服务端兜底「第 N 章」，不在前端硬编一个序号
  assert.deepStrictEqual(buildChapterPayload({ title: '  ' }), {});
});
