/**
 * 本章任务书的自动填充与提交字段。
 *
 * 这里验的是「作者不填也能开写」的底线：
 *   - 本章大纲优先，没有就退到作品大纲；
 *   - 上一章摘要里的人物能带出「谁在场」；
 *   - 目标字数取作品写法配置；
 *   - 作者已经填过的内容不被覆盖。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  emptyChapterTask,
  autofillChapterTask,
  isTaskReady,
  summarizeTask,
  taskFromPrompt,
  taskToMessage,
  taskPayload,
  DEFAULT_TARGET_WORDS,
} from '../src/components/Assistant/chapterTaskForm.js';

const work = {
  outline: '作品大纲：杨平从温县到许都。',
  writing_config: JSON.stringify({ chapterWords: 3200 }),
  chapters: [
    { id: 'c1', seq: 1, summary: JSON.stringify({ characters: ['杨平', '司马朗'] }) },
    { id: 'c2', seq: 2, summary: '' },
  ],
};

test('自动填充：本章大纲优先，其次作品大纲', () => {
  const withOutline = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '本章：杨平在司马府门前告别。' },
    work,
  });
  assert.strictEqual(withOutline.what, '本章：杨平在司马府门前告别。');

  const withoutOutline = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '' },
    work,
  });
  assert.strictEqual(withoutOutline.what, work.outline);
});

test('自动填充：上一章摘要里的人物带出「谁在场」，字数取作品配置', () => {
  const task = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '' },
    work,
  });
  assert.strictEqual(task.cast, '杨平、司马朗');
  assert.strictEqual(task.targetWords, 3200);
});

test('自动填充：建章卡选的视角也带进「谁在场 / 视角」', () => {
  const withCast = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '', perspective: '第三人称·主角' },
    work,
  });
  assert.strictEqual(withCast.cast, '杨平、司马朗；第三人称·主角');

  // 上一章没有人物摘要时，只有视角也要带上
  const onlyPerspective = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '', perspective: '第一人称·主角' },
    work: { ...work, chapters: [{ id: 'c1', seq: 1, summary: '' }] },
  });
  assert.strictEqual(onlyPerspective.cast, '第一人称·主角');
});

test('自动填充：没有写法配置时用默认字数，不填 0', () => {
  const task = autofillChapterTask({
    current: null,
    chapter: { id: 'c2', seq: 2, outline: '' },
    work: { ...work, writing_config: '' },
  });
  assert.strictEqual(task.targetWords, DEFAULT_TARGET_WORDS);
});

test('自动填充：作者已经写过的内容不被覆盖', () => {
  const task = autofillChapterTask({
    current: { what: '我自己写的', cast: '只写杨平', targetWords: 2200 },
    chapter: { id: 'c2', seq: 2, outline: '大纲里的话' },
    work,
  });
  assert.strictEqual(task.what, '我自己写的');
  assert.strictEqual(task.cast, '只写杨平');
  assert.strictEqual(task.targetWords, 2200);
});

test('必填判定与摘要', () => {
  assert.strictEqual(isTaskReady(emptyChapterTask()), false);
  const task = { ...emptyChapterTask(), what: '杨平随父赴许都', targetWords: 3000 };
  assert.strictEqual(isTaskReady(task), true);
  assert.ok(summarizeTask(task).includes('杨平随父赴许都'));
  assert.ok(summarizeTask(task).includes('3000'));
  assert.ok(summarizeTask(emptyChapterTask()).includes('还没写'));
});

test('开写指令由任务书生成，空任务书不给指令', () => {
  assert.strictEqual(taskToMessage(emptyChapterTask()), '');
  assert.ok(taskToMessage({ ...emptyChapterTask(), what: '告别司马朗' }).includes('告别司马朗'));
});

test('提交字段：空值不提交，字数转成数字', () => {
  const payload = taskPayload({
    what: '告别',
    cast: '  ',
    targetWords: '2800',
    tone: '',
    mustAvoid: '不要雨雪',
  });
  assert.deepStrictEqual(payload, { what: '告别', targetWords: 2800, mustAvoid: '不要雨雪' });
  assert.strictEqual(taskPayload(emptyChapterTask()), null, '一项都没填就不带这个字段');
});

/* ---------- 空章入口：输入框那一句就是任务书的 what ---------- */

test('空章入口：输入覆盖 what，先补齐目标字数与在场人', () => {
  const task = taskFromPrompt({
    task: emptyChapterTask(),
    prompt: '  写一场雪夜追捕，别用回忆  ',
    chapter: { id: 'c2', seq: 2, outline: '本章：杨平在司马府门前告别。' },
    work,
  });
  // 作者刚写的要求优先于本章大纲：大纲只用来补空字段。
  assert.strictEqual(task.what, '写一场雪夜追捕，别用回忆');
  assert.strictEqual(task.targetWords, 3200);
  assert.strictEqual(task.cast, '杨平、司马朗');
});

test('空章入口：不要求是正文，提示词原样进入 what', () => {
  const task = taskFromPrompt({
    task: emptyChapterTask(),
    prompt: '按现有人设写开篇',
    chapter: { id: 'c2', seq: 2 },
    work: { ...work, outline: '' },
  });
  assert.strictEqual(task.what, '按现有人设写开篇');
});

test('空章入口：作者已填的其它字段保留', () => {
  const filled = {
    ...emptyChapterTask(),
    cast: '杨平',
    tone: '冷硬',
    targetWords: '1500',
    mustKeep: '抄本',
  };
  const task = taskFromPrompt({
    task: filled,
    prompt: '从屋顶翻出去',
    chapter: { id: 'c2', seq: 2, outline: '本章：杨平在司马府门前告别。' },
    work,
  });
  assert.strictEqual(task.what, '从屋顶翻出去');
  assert.strictEqual(task.cast, '杨平');
  assert.strictEqual(task.tone, '冷硬');
  assert.strictEqual(task.targetWords, '1500');
  assert.strictEqual(task.mustKeep, '抄本');
});

test('空章入口：开了任务书就能直接开写（what 非空即就绪）', () => {
  const task = taskFromPrompt({
    task: null,
    prompt: '先来一段雪夜场景',
    chapter: { id: 'c2', seq: 2 },
    work,
  });
  assert.strictEqual(isTaskReady(task), true);
  assert.ok(taskToMessage(task).includes('先来一段雪夜场景'));
});
