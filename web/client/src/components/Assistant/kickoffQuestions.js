/**
 * 开写前三问的纯逻辑。
 *
 * 空章的第一屏不再直接给一张八字段任务书，而是先问三件事：
 *   1. 本章作用（推进 / 转折 / 收束 / 铺垫）
 *   2. 谁最想要、谁最怕（人物卡给选项，也可自由输入）
 *   3. 章末记忆点（自由输入，给 3 个建议）
 *
 * 每题都有默认答案，点「你定/跳过」就能一路开写；
 * 答完给一张开工卡，再并进现有 chapterTask 字段走原有生成流程，
 * 不新造生成协议。
 */

import { emptyChapterTask, DEFAULT_TARGET_WORDS } from './chapterTaskForm.js';

/** 本章作用的四个选项。hint 只作说明，不进请求体。 */
export const ROLE_OPTIONS = [
  { value: '推进', label: '推进', hint: '把故事往前推一步' },
  { value: '转折', label: '转折', hint: '让人物的处境翻个面' },
  { value: '收束', label: '收束', hint: '把这一段落的线收回来' },
  { value: '铺垫', label: '铺垫', hint: '埋下后面要用的东西' },
];

/** 没选作用时的默认值：绝大多数章节都是推进。 */
export const DEFAULT_ROLE = '推进';

/** 章末记忆点的三个建议。 */
export const MEMORY_SUGGESTIONS = [
  '收在一个具体物件上，不解释它',
  '留一句没说完的话',
  '让一个人物做出与平时相反的动作',
];

const text = (value, max = 400) =>
  String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);

/**
 * 人物卡 → 选项。
 *
 * 只把「谁」作为答案，目标与弱点放在说明里，
 * 避免把整张人物卡塞进请求体。
 */
export function characterChoices(characters) {
  const list = Array.isArray(characters) ? characters : [];
  return list
    .filter((item) => item && text(item.name, 20))
    .map((item) => {
      const name = text(item.name, 20);
      const wants = text(item.goal, 60);
      const fears = text(item.weakness, 60);
      const parts = [];
      if (wants) parts.push(`想要：${wants}`);
      if (fears) parts.push(`怕：${fears}`);
      return { value: name, label: name, hint: parts.join('；') };
    });
}

/** 首选人物：本章大纲里点到名的那个，没有就按人物卡顺序取第一个。 */
export function defaultCharacter(choices, outline) {
  const options = Array.isArray(choices) ? choices : [];
  if (!options.length) return '';
  const haystack = text(outline, 400);
  const hit = haystack
    ? options.find((option) => haystack.includes(option.value))
    : null;
  return (hit || options[0]).value;
}

/** 本章一句话：本章大纲优先，没有大纲就用章节标题。 */
export function defaultSentence(chapter) {
  return text(chapter && chapter.outline, 200) || text(chapter && chapter.title, 60);
}

/**
 * 三问的题目。
 *
 * step/total 就是界面上的进度（1/3、2/3、3/3）；
 * defaultAnswer 是「你定/跳过」时采用的值。
 */
export function kickoffQuestions({ characters, chapter } = {}) {
  const choices = characterChoices(characters);
  const outline = text(chapter && chapter.outline, 400);
  return [
    {
      key: 'role',
      step: 1,
      total: 3,
      title: '这一章起什么作用？',
      kind: 'choice',
      options: ROLE_OPTIONS,
      defaultAnswer: DEFAULT_ROLE,
    },
    {
      key: 'who',
      step: 2,
      total: 3,
      title: '这一章里，谁最想要、谁最怕？',
      kind: 'character',
      options: choices,
      defaultAnswer: defaultCharacter(choices, outline),
    },
    {
      key: 'memory',
      step: 3,
      total: 3,
      title: '章末想给读者留一个什么记忆点？',
      kind: 'text',
      suggestions: MEMORY_SUGGESTIONS,
      defaultAnswer: MEMORY_SUGGESTIONS[0],
    },
  ];
}

/**
 * 开工卡的内容：本章一句话、在场人/视角、章末记忆点、目标字数。
 */
export function kickoffCard({ answers, chapter, task } = {}) {
  const sentence = text(answers && answers.sentence, 200) || defaultSentence(chapter);
  const role = text(answers && answers.role, 10) || DEFAULT_ROLE;
  const who = text(answers && answers.who, 80);
  const perspective = text(chapter && chapter.perspective, 40);
  const memory = text(answers && answers.memory, 120);
  const words =
    Number(task && task.targetWords) > 0
      ? Number(task.targetWords)
      : DEFAULT_TARGET_WORDS;

  return {
    sentence,
    role,
    who,
    perspective,
    cast: [who, perspective].filter(Boolean).join('；'),
    memory,
    targetWords: words,
  };
}

/**
 * 「就按这个写」：把三问的答案并进现有 chapterTask。
 *
 *   - what（这一章要发生什么）← 一句话 + 本章作用
 *   - cast（谁在场 / 视角）← 最想要/最怕的人 + 本章视角
 *   - mustKeep（必须保留）← 章末记忆点
 *   - targetWords 沿用任务书里已有的字数
 *
 * 其余字段（时间地点 / 禁止 / 调性 / 样例）保持原样，不清空作者的输入。
 */
export function buildKickoffTask({ answers, chapter, baseTask } = {}) {
  const task = { ...emptyChapterTask(), ...(baseTask || {}) };
  const card = kickoffCard({ answers, chapter, task });

  task.what = `${card.sentence}（本章作用：${card.role}）`;
  if (card.cast) task.cast = card.cast;
  if (card.memory) task.mustKeep = card.memory;
  task.targetWords = card.targetWords;
  return task;
}
