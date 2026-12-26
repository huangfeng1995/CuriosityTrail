/**
 * 开写前四问与开工卡。
 *
 * 验的是作者不填也能开写的底线，以及问题本身「和这一章有关」：
 *   - 首章与后续章各四问，一题一卡，进度 1/4 → 4/4；
 *   - 每题都有具体默认答案，不是「主角」「某人」这类占位名；
 *   - 「你定/跳过」用默认值也能拼出一份能开写的任务书；
 *   - 答案并进现有 chapterTask 字段，不新增协议字段。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  CARRY_SUGGESTIONS,
  FIRST_DEFAULTS,
  HOOK_SUGGESTIONS,
  LATER_DEFAULTS,
  WANT_SUGGESTIONS,
  buildKickoffTask,
  chapterStage,
  characterChoices,
  characterFlaw,
  defaultCharacter,
  defaultConflict,
  defaultSentence,
  emptyKickoffState,
  kickoffCard,
  kickoffQuestions,
  openThreads,
} from '../src/components/Assistant/kickoffQuestions.js';
import { DEFAULT_TARGET_WORDS } from '../src/components/Assistant/chapterTaskForm.js';

const firstChapter = {
  id: 'c1',
  seq: 1,
  title: '第 1 章',
  outline: '',
  perspective: '第三人称·主角',
};

const laterChapter = {
  id: 'c2',
  seq: 2,
  title: '第 2 章',
  outline: '他第一次被允许进祠堂，却被拦在门外',
  perspective: '第三人称·主角',
};

const characters = [
  { id: 'p1', name: '沈砚', goal: '查清父亲旧案', weakness: '怕被家族再次排除' },
  { id: 'p2', name: '沈崇', role: '反派', goal: '守住家主的位置', weakness: '怕旧事被翻出来' },
];

const previous = {
  id: 'c1',
  seq: 1,
  title: '第 1 章',
  summary: JSON.stringify({
    progress: '他拿到了钥匙，却没敢开门',
    open_threads: '钥匙到底能开哪一扇门；门外那个人是谁',
    characters: ['沈砚', '沈崇'],
  }),
};

test('首章四问：主角、要做成什么、第一处冲突、章末画面', () => {
  const questions = kickoffQuestions({ chapter: firstChapter, characters: [] });
  assert.strictEqual(questions.length, 4);
  assert.deepStrictEqual(
    questions.map((q) => `${q.step}/${q.total}`),
    ['1/4', '2/4', '3/4', '4/4']
  );
  assert.deepStrictEqual(
    questions.map((q) => q.key),
    ['protagonist', 'want', 'conflict', 'hook']
  );
  assert.strictEqual(questions[0].defaultAnswer, FIRST_DEFAULTS.protagonist);
  assert.strictEqual(questions[1].defaultAnswer, FIRST_DEFAULTS.want);
  assert.strictEqual(questions[2].defaultAnswer, FIRST_DEFAULTS.conflict);
  assert.strictEqual(questions[3].defaultAnswer, FIRST_DEFAULTS.hook);
  assert.deepStrictEqual(questions[1].suggestions, WANT_SUGGESTIONS);
  assert.deepStrictEqual(questions[3].suggestions, HOOK_SUGGESTIONS);
  // 题目问的是这一章能直接用的东西，不问「本章作用」这类元问题
  const titles = questions.map((q) => q.title).join(' ');
  assert.ok(!/本章作用|谁最想要|记忆点/.test(titles));
});

test('默认答案具体可写：没有占位名，也没有「第 1 章（推进）」', () => {
  const questions = kickoffQuestions({ chapter: firstChapter, characters: [] });
  questions.forEach((question) => {
    assert.ok(question.defaultAnswer.length > 8, `${question.key} 默认值太短`);
    assert.ok(
      !/^(主角|某人|某某|角色|待定|第\s*\d+\s*章)/.test(question.defaultAnswer),
      `${question.key} 默认值是占位名`
    );
  });
});

test('首章有人物卡时默认取人物卡，大纲点到名的人优先', () => {
  const questions = kickoffQuestions({
    chapter: { ...firstChapter, outline: '沈崇把钥匙收进袖子' },
    characters,
  });
  assert.strictEqual(questions[0].defaultAnswer, '沈崇');
  assert.strictEqual(characterFlaw(characters, '沈砚'), '怕被家族再次排除');
  assert.strictEqual(characterFlaw(characters, '沈崇'), '怕旧事被翻出来');
  assert.strictEqual(characterFlaw(characters, '查无此人'), '');
});

test('后续章问：接着写什么、谁挡着、何时变糟、章末钩子', () => {
  const questions = kickoffQuestions({
    chapter: laterChapter,
    characters,
    previous,
  });
  assert.deepStrictEqual(
    questions.map((q) => q.key),
    ['carry', 'blocker', 'worse', 'hook']
  );
  // 上一章的未解线索优先作默认答案
  assert.strictEqual(questions[0].defaultAnswer, '钥匙到底能开哪一扇门');
  assert.ok(questions[0].suggestions.includes('钥匙到底能开哪一扇门'));
  // 人物卡里标了反派的那个是当前对手
  assert.strictEqual(questions[1].defaultAnswer, '沈崇');
  assert.strictEqual(questions[2].defaultAnswer, LATER_DEFAULTS.worse);
  assert.strictEqual(questions[3].defaultAnswer, LATER_DEFAULTS.hook);
});

test('后续章没有上一章摘要时，默认答案仍然具体可点选', () => {
  const questions = kickoffQuestions({ chapter: laterChapter, characters: [] });
  assert.strictEqual(questions[0].defaultAnswer, LATER_DEFAULTS.carry);
  assert.ok(CARRY_SUGGESTIONS.includes(questions[0].defaultAnswer));
  assert.strictEqual(questions[1].defaultAnswer, LATER_DEFAULTS.blocker);
});

test('上一章摘要：未解线索取前三条，兼容数组与分号分隔', () => {
  assert.deepStrictEqual(openThreads(previous), ['钥匙到底能开哪一扇门', '门外那个人是谁']);
  assert.deepStrictEqual(
    openThreads({ summary: '{"open_threads":"甲；乙、丙"}' }),
    ['甲', '乙', '丙']
  );
  assert.deepStrictEqual(openThreads({ summary: '不是 JSON' }), []);
  assert.deepStrictEqual(openThreads(null), []);
});

test('本章一句话：大纲优先，没有大纲用标题', () => {
  assert.strictEqual(defaultSentence(laterChapter), laterChapter.outline);
  assert.strictEqual(defaultSentence({ title: '第 4 章', outline: '' }), '第 4 章');
});

test('第一处冲突：大纲里写了就用大纲，否则给具体场合', () => {
  assert.strictEqual(
    defaultConflict({ outline: '冲突：祠堂门口被族长拦住' }),
    '祠堂门口被族长拦住'
  );
  assert.strictEqual(defaultConflict({ outline: '' }), FIRST_DEFAULTS.conflict);
});

test('首章开工卡：主角/缺什么、要做成什么、冲突、章末画面、目标字数', () => {
  const card = kickoffCard({
    answers: {
      protagonist: '沈砚',
      want: '拿到族会上的地契，否则再也回不了家',
      conflict: '祠堂门口被族长拦住',
      hook: '门关上以前他回头看了一眼',
    },
    chapter: firstChapter,
    characters,
    task: { targetWords: 3200 },
  });
  assert.strictEqual(card.stage, 'first');
  assert.strictEqual(card.protagonist, '沈砚');
  assert.strictEqual(card.flaw, '怕被家族再次排除');
  assert.strictEqual(card.want, '拿到族会上的地契，否则再也回不了家');
  assert.strictEqual(card.conflict, '祠堂门口被族长拦住');
  assert.strictEqual(card.hook, '门关上以前他回头看了一眼');
  assert.strictEqual(card.cast, '沈砚；第三人称·主角');
  assert.strictEqual(card.targetWords, 3200);
  assert.deepStrictEqual(
    card.rows.map((row) => row.key),
    ['sentence', 'protagonist', 'want', 'conflict', 'hook', 'targetWords']
  );
  assert.ok(card.rows[1].value.includes('怕被家族再次排除'));

  // 任务书还没字数口径时给默认值，不显示 0
  assert.strictEqual(
    kickoffCard({ answers: {}, chapter: firstChapter, task: {} }).targetWords,
    DEFAULT_TARGET_WORDS
  );
});

test('后续章开工卡：接着写、谁挡着、何时变糟、章末钩子', () => {
  const card = kickoffCard({
    answers: {
      carry: '钥匙到底能开哪一扇门',
      blocker: '沈崇',
      worse: '他拿到了钥匙，却再也回不去那个家',
      hook: '门外有人叫出了他小时候的名字',
    },
    chapter: laterChapter,
    previous,
    characters,
    task: { targetWords: 4000 },
  });
  assert.strictEqual(card.stage, 'later');
  assert.deepStrictEqual(
    card.rows.map((row) => row.key),
    ['sentence', 'carry', 'blocker', 'worse', 'hook', 'targetWords']
  );
  assert.strictEqual(card.carry, '钥匙到底能开哪一扇门');
  assert.strictEqual(card.blocker, '沈崇');
  assert.strictEqual(card.worse, '他拿到了钥匙，却再也回不去那个家');
  assert.strictEqual(card.hook, '门外有人叫出了他小时候的名字');
});

test('你定/跳过：首章一路取默认值也能拼出能开写的任务书', () => {
  const questions = kickoffQuestions({ chapter: firstChapter, characters: [] });
  const skipped = { sentence: '第 1 章' };
  questions.forEach((question) => {
    skipped[question.key] = question.defaultAnswer;
  });

  const task = buildKickoffTask({
    answers: skipped,
    chapter: firstChapter,
    characters: [],
    baseTask: { targetWords: 5000 },
  });
  assert.ok(task.what.includes('第 1 章'));
  assert.ok(task.what.includes(FIRST_DEFAULTS.protagonist));
  assert.ok(task.what.includes(FIRST_DEFAULTS.want));
  assert.ok(task.what.includes(FIRST_DEFAULTS.conflict));
  assert.strictEqual(task.mustKeep, FIRST_DEFAULTS.hook);
  assert.strictEqual(task.targetWords, 5000);
  // 不再出现旧版「本章作用：推进」这类占位
  assert.ok(!task.what.includes('推进'));
});

test('后续章「就按这个写」：what 带三项，cast 不覆盖作者已有输入', () => {
  const task = buildKickoffTask({
    answers: {
      sentence: laterChapter.outline,
      carry: '钥匙到底能开哪一扇门',
      blocker: '沈崇',
      worse: '他拿到了钥匙，却再也回不去那个家',
      hook: '门外有人叫出了他小时候的名字',
    },
    chapter: laterChapter,
    previous,
    characters,
    baseTask: { targetWords: 2600, cast: '沈砚；第三人称限知', tone: '克制、白描' },
  });
  assert.ok(task.what.includes('接着上一章：钥匙到底能开哪一扇门'));
  assert.ok(task.what.includes('这章的阻碍：沈崇'));
  assert.ok(task.what.includes('局面变糟：他拿到了钥匙'));
  assert.strictEqual(task.mustKeep, '门外有人叫出了他小时候的名字');
  assert.strictEqual(task.cast, '沈砚；第三人称限知');
  assert.strictEqual(task.targetWords, 2600);
  assert.strictEqual(task.tone, '克制、白描');
});

test('没有人物卡时，在场人只写视角，不编一个人名', () => {
  const task = buildKickoffTask({
    answers: { protagonist: '', want: '', conflict: '', hook: '' },
    chapter: firstChapter,
    characters: [],
    baseTask: { targetWords: 3000 },
  });
  assert.strictEqual(task.cast, '第三人称·主角');
  // 没答章末画面也会用默认画面，不留空占位
  assert.strictEqual(task.mustKeep, FIRST_DEFAULTS.hook);
  assert.strictEqual(task.targetWords, 3000);
});

test('四问状态：答案、进度可整体保存与恢复', () => {
  const state = emptyKickoffState(firstChapter);
  assert.strictEqual(state.phase, 'intro');
  assert.strictEqual(state.index, 0);
  assert.strictEqual(state.answers.sentence, '第 1 章');
  assert.deepStrictEqual(state.answers, { sentence: '第 1 章' });

  const chapter2 = emptyKickoffState(laterChapter);
  assert.strictEqual(chapter2.answers.sentence, laterChapter.outline);
});

test('章节序号：1 是首章，其余按后续章处理', () => {
  assert.strictEqual(chapterStage(firstChapter), 'first');
  assert.strictEqual(chapterStage(laterChapter), 'later');
  assert.strictEqual(chapterStage({}), 'later');
});

test('人物卡选项：目标与弱点只作说明，不塞进答案', () => {
  const choices = characterChoices(characters);
  assert.deepStrictEqual(
    choices.map((c) => c.value),
    ['沈砚', '沈崇']
  );
  assert.ok(choices[0].hint.includes('查清父亲旧案'));
  assert.ok(choices[0].hint.includes('怕被家族再次排除'));
  assert.strictEqual(defaultCharacter(choices, laterChapter.outline), '沈砚');
  assert.strictEqual(defaultCharacter([], '沈砚'), '');
});
