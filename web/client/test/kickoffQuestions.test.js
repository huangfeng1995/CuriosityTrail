/**
 * 开写前三问与开工卡。
 *
 * 验的是作者不填也能开写的底线：
 *   - 三题一屏一题，进度 1/3 → 3/3，每题都有默认答案；
 *   - 第二题从人物卡出选项，大纲点到名的那个人优先；
 *   - 「你定/跳过」用默认值也能拼出一份能开写的任务书；
 *   - 答案并进现有 chapterTask 字段，不新增协议字段。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  DEFAULT_ROLE,
  MEMORY_SUGGESTIONS,
  buildKickoffTask,
  characterChoices,
  defaultCharacter,
  defaultSentence,
  kickoffCard,
  kickoffQuestions,
} from '../src/components/Assistant/kickoffQuestions.js';
import { DEFAULT_TARGET_WORDS } from '../src/components/Assistant/chapterTaskForm.js';

const chapter = {
  id: 'c3',
  title: '第 3 章',
  outline: '杨平随父亲离开温县，途中第一次看见传车',
  perspective: '第三人称·主角',
};

const characters = [
  { id: 'p1', name: '杨俊', goal: '把家小平安送到许都', weakness: '怕旧交被牵连' },
  { id: 'p2', name: '杨平', goal: '查清父亲旧案', weakness: '怕父亲失望' },
];

test('三问：一屏一题，进度 1/3 到 3/3，每题都有默认答案', () => {
  const questions = kickoffQuestions({ characters, chapter });
  assert.strictEqual(questions.length, 3);
  assert.deepStrictEqual(
    questions.map((q) => `${q.step}/${q.total}`),
    ['1/3', '2/3', '3/3']
  );
  assert.ok(questions.every((q) => q.defaultAnswer !== undefined));
  assert.strictEqual(questions[0].defaultAnswer, DEFAULT_ROLE);
  assert.strictEqual(questions[2].defaultAnswer, MEMORY_SUGGESTIONS[0]);
  // 第一题是选择题：推进 / 转折 / 收束 / 铺垫
  assert.deepStrictEqual(
    questions[0].options.map((o) => o.value),
    ['推进', '转折', '收束', '铺垫']
  );
  // 每个选项都要有可读的标签（界面上显示的是 label，不是 hint）
  assert.ok(questions[0].options.every((o) => o.label));
});

test('第二题：从人物卡出选项，目标与弱点只作说明', () => {
  const choices = characterChoices(characters);
  assert.deepStrictEqual(
    choices.map((c) => c.value),
    ['杨俊', '杨平']
  );
  assert.ok(choices[1].hint.includes('查清父亲旧案'));
  assert.ok(choices[1].hint.includes('怕父亲失望'));

  // 大纲点到名的人优先，没点到就取第一个
  assert.strictEqual(defaultCharacter(choices, chapter.outline), '杨平');
  assert.strictEqual(defaultCharacter(choices, '一笔带过的过场'), '杨俊');
  assert.strictEqual(defaultCharacter([], '杨平'), '');
});

test('本章一句话：大纲优先，没有大纲用标题', () => {
  assert.strictEqual(defaultSentence(chapter), chapter.outline);
  assert.strictEqual(defaultSentence({ title: '第 4 章', outline: '' }), '第 4 章');
});

test('开工卡：一句话、在场人/视角、记忆点、目标字数', () => {
  const card = kickoffCard({
    answers: { role: '转折', who: '杨平', memory: '收在一张当票上' },
    chapter,
    task: { targetWords: 3200 },
  });
  assert.strictEqual(card.sentence, chapter.outline);
  assert.strictEqual(card.role, '转折');
  assert.strictEqual(card.cast, '杨平；第三人称·主角');
  assert.strictEqual(card.memory, '收在一张当票上');
  assert.strictEqual(card.targetWords, 3200);

  // 任务书还没字数口径时给默认值，不显示 0
  assert.strictEqual(
    kickoffCard({ answers: {}, chapter, task: {} }).targetWords,
    DEFAULT_TARGET_WORDS
  );
});

test('你定/跳过：一路取默认值也能拼出能开写的任务书', () => {
  // 界面上「你定/跳过」就是把每题 defaultAnswer 记成答案，
  // 这里按同样的口径拼一遍：不只 what 有值，三问的默认答案也都在。
  const questions = kickoffQuestions({ characters, chapter });
  const skipped = {};
  questions.forEach((question) => {
    skipped[question.key] = question.defaultAnswer;
  });
  assert.strictEqual(skipped.who, '杨平');

  const task = buildKickoffTask({
    answers: skipped,
    chapter,
    baseTask: { targetWords: 5000 },
  });
  assert.ok(task.what.includes(chapter.outline));
  assert.ok(task.what.includes(DEFAULT_ROLE));
  assert.strictEqual(task.cast, '杨平；第三人称·主角');
  assert.strictEqual(task.mustKeep, MEMORY_SUGGESTIONS[0]);
  assert.strictEqual(task.targetWords, 5000);
});

test('没有人物卡时，在场人只写视角，不编一个人名', () => {
  const task = buildKickoffTask({
    answers: { role: '推进', who: '', memory: '' },
    chapter,
    task: { targetWords: 3000 },
  });
  assert.strictEqual(task.cast, '第三人称·主角');
  // 没答记忆点就不写「必须保留」，不塞空串占位
  assert.strictEqual(task.mustKeep, '');
});

test('答案并进 chapterTask：不动作者已经填过的其他字段', () => {
  const baseTask = {
    what: '旧的一句话',
    cast: '杨平',
    targetWords: 2600,
    tone: '克制、白描',
    mustAvoid: '不要雨雪',
  };
  const task = buildKickoffTask({
    answers: { role: '收束', who: '杨俊', memory: '留一句没说完的话' },
    chapter,
    baseTask,
  });
  assert.strictEqual(task.what, `${chapter.outline}（本章作用：收束）`);
  assert.strictEqual(task.cast, '杨俊；第三人称·主角');
  assert.strictEqual(task.mustKeep, '留一句没说完的话');
  assert.strictEqual(task.targetWords, 2600);
  // 其余字段原样保留
  assert.strictEqual(task.tone, '克制、白描');
  assert.strictEqual(task.mustAvoid, '不要雨雪');
});
