/**
 * 开写前三问的纯逻辑。
 *
 * 首章与后续章问的不是同一组问题：
 *   - 首章从「人」开始：主角是谁、缺什么；他要什么或想逃离什么；章末留下哪个画面。
 *   - 后续章从「上一章」接着问：哪件事必须接着写；谁挡着他；章末比开头更糟在哪。
 *
 * 每题都有默认答案，点「你定/跳过」就能一路开写；
 * 答完给一张开工卡，再并进现有 chapterTask 字段走原有生成流程，
 * 不新造生成协议。
 */

import { emptyChapterTask, DEFAULT_TARGET_WORDS } from './chapterTaskForm.js';

/** 首章三问的默认答案：空库也要能一次点选就开写。 */
export const FIRST_DEFAULTS = Object.freeze({
  protagonist: '被家族排除在外、想证明自己的年轻人',
  want: '一次证明机会',
  memory: '伸手去拿本该属于自己的东西，被按住',
});

/** 后续章三问的默认答案：从上一章的落点往前推一步。 */
export const LATER_DEFAULTS = Object.freeze({
  carry: '上一章没解开的线索',
  blocker: '当前对手',
  worse: '下一层冲突',
});

/** 章末记忆点的建议：默认就是第一条，作者可以改。 */
export const MEMORY_SUGGESTIONS = [
  FIRST_DEFAULTS.memory,
  '留一句没说完的话',
  '让一个人物做出与平时相反的动作',
];

/** 「他最想要或最想逃离什么」的建议。 */
export const WANT_SUGGESTIONS = [
  FIRST_DEFAULTS.want,
  '一个能自己做主的机会',
  '离开这个让他抬不起头的地方',
];

/** 「上一章哪件事必须接着写」的建议。 */
export const CARRY_SUGGESTIONS = [
  LATER_DEFAULTS.carry,
  '上一章那场没打完的冲突',
  '上一章刚出现、还没交代来路的人',
];

/** 「章末局面比开头更糟在哪」的建议。 */
export const WORSE_SUGGESTIONS = [
  LATER_DEFAULTS.worse,
  '他要的东西更远了，代价却更大了',
  '他刚甩掉一个对手，又来了一个更近的',
];

const text = (value, max = 400) =>
  String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);

/** 这一章是首章还是后续章。seq 缺失时按后续章处理，不假装是第一章。 */
export function chapterStage(chapter) {
  const seq = Number(chapter && chapter.seq);
  return Number.isFinite(seq) && seq === 1 ? 'first' : 'later';
}

/**
 * 三问的初始状态。
 *
 * 放在纯函数里而不是组件里：切章、刷新、从后续环节退回都要拿到同一份结构，
 * 组件只负责渲染，状态由侧栏保存，退回时答案才不会丢。
 */
export function emptyKickoffState(chapter) {
  return {
    phase: 'intro',
    index: 0,
    answers: { sentence: defaultSentence(chapter) },
    draft: '',
    sentenceDraft: '',
  };
}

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
      if (fears) parts.push(`缺/怕：${fears}`);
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

/** 人物卡里这个人「缺什么」：弱点优先，没有弱点用目标顶。 */
export function characterFlaw(characters, name) {
  const target = text(name, 40);
  if (!target) return '';
  const list = Array.isArray(characters) ? characters : [];
  const hit = list.find((item) => text(item && item.name, 40) === target);
  if (!hit) return '';
  return text(hit.weakness, 60) || text(hit.goal, 60);
}

/** 本章一句话：本章大纲优先，没有大纲就用章节标题。 */
export function defaultSentence(chapter) {
  return text(chapter && chapter.outline, 200) || text(chapter && chapter.title, 60);
}

/** 上一章摘要里的未解线索。summary 是服务端存的 JSON 字符串。 */
export function openThreads(previous) {
  if (!previous || !previous.summary) return [];
  let parsed = previous.summary;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch (e) {
      return [];
    }
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const raw = parsed.open_threads;
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[；;、\n]/)
        .map((item) => item.trim())
        .filter(Boolean);
  return list.map((item) => text(item, 80)).filter(Boolean).slice(0, 3);
}

/** 章末要更糟的那一层：本章大纲里写过冲突就用它，否则给出通用默认。 */
export function defaultWorse(chapter) {
  const outline = text(chapter && chapter.outline, 200);
  const match = /(?:冲突|阻碍|对手|失去|代价)[：:]?\s*([^。；;\n]{2,40})/.exec(outline);
  return match ? match[1].trim() : LATER_DEFAULTS.worse;
}

/** 当前对手：人物卡里标了对手/反派的优先，否则取主角之外的第二个人。 */
export function defaultBlocker(characters) {
  const list = Array.isArray(characters) ? characters : [];
  const marked = list.find((item) => {
    const hay = `${text(item && item.role, 20)}${text(item && item.description, 80)}`;
    return /对手|反派|敌|阻碍/.test(hay);
  });
  if (marked && text(marked.name, 20)) return text(marked.name, 20);
  const others = list.filter((item) => text(item && item.name, 20));
  if (others.length > 1) return text(others[1].name, 20);
  return LATER_DEFAULTS.blocker;
}

/**
 * 三问的题目。
 *
 * step/total 就是界面上的进度（1/3、2/3、3/3）；
 * defaultAnswer 是「你定/跳过」时采用的值。
 *
 * @param {{characters?: Array, chapter?: Object, previous?: Object}} params
 */
export function kickoffQuestions({ characters, chapter, previous } = {}) {
  const choices = characterChoices(characters);
  const outline = text(chapter && chapter.outline, 400);

  if (chapterStage(chapter) === 'first') {
    return [
      {
        key: 'protagonist',
        step: 1,
        total: 3,
        title: '主角是谁？他哪里不平常，或者缺了什么？',
        kind: 'character',
        options: choices,
        defaultAnswer: defaultCharacter(choices, outline) || FIRST_DEFAULTS.protagonist,
        placeholder: '也可以自己写一句：一个总被安排的人，缺一次自己拿主意的机会',
      },
      {
        key: 'want',
        step: 2,
        total: 3,
        title: '他最想要什么，或者最想逃离什么？',
        kind: 'text',
        suggestions: WANT_SUGGESTIONS,
        defaultAnswer: FIRST_DEFAULTS.want,
        placeholder: '也可以自己写一句：他想让父亲当众认他一次',
      },
      {
        key: 'memory',
        step: 3,
        total: 3,
        title: '章末读者会记住哪个画面？',
        kind: 'text',
        suggestions: MEMORY_SUGGESTIONS,
        defaultAnswer: FIRST_DEFAULTS.memory,
        placeholder: '也可以自己写一句：门关上以前，他回头看了一眼',
      },
    ];
  }

  const threads = openThreads(previous);
  return [
    {
      key: 'carry',
      step: 1,
      total: 3,
      title: '上一章哪件事必须接着写？',
      kind: 'text',
      suggestions: threads.length
        ? [...threads, LATER_DEFAULTS.carry]
        : CARRY_SUGGESTIONS,
      defaultAnswer: threads[0] || LATER_DEFAULTS.carry,
      placeholder: '也可以自己写一句：上一章他没拿到的那个东西',
    },
    {
      key: 'blocker',
      step: 2,
      total: 3,
      title: '这一章谁挡着他？',
      kind: 'character',
      options: choices,
      defaultAnswer: defaultBlocker(characters),
      placeholder: '也可以自己写一句：一直护着他的那位长辈',
    },
    {
      key: 'worse',
      step: 3,
      total: 3,
      title: '章末局面比开头更糟在哪？',
      kind: 'text',
      suggestions: WORSE_SUGGESTIONS,
      defaultAnswer: defaultWorse(chapter),
      placeholder: '也可以自己写一句：他拿到了东西，却再也回不去那个家',
    },
  ];
}

/**
 * 开工卡的内容。
 *
 * 首章展示人、想要什么、章末画面；后续章展示接着写什么、谁挡着、哪里更糟。
 * rows 是界面直接渲染的行，key 同时用来「改答案」跳回对应问题。
 */
export function kickoffCard({ answers, chapter, previous, characters, task } = {}) {
  const stage = chapterStage(chapter);
  const sentence = text(answers && answers.sentence, 200) || defaultSentence(chapter);
  const perspective = text(chapter && chapter.perspective, 40);
  const words =
    Number(task && task.targetWords) > 0
      ? Number(task.targetWords)
      : DEFAULT_TARGET_WORDS;

  if (stage === 'first') {
    const protagonist =
      text(answers && answers.protagonist, 80) ||
      defaultCharacter(characterChoices(characters), chapter && chapter.outline) ||
      FIRST_DEFAULTS.protagonist;
    const flaw = characterFlaw(characters, protagonist);
    const want = text(answers && answers.want, 80) || FIRST_DEFAULTS.want;
    const memory = text(answers && answers.memory, 120) || FIRST_DEFAULTS.memory;
    // 默认答案是一句描述而不是人名时，不把它塞进「在场人」：
    // cast 只放能指认的人，描述留在 what 里。
    const castName = flaw || protagonist.length <= 12 ? protagonist : '';

    return {
      stage,
      sentence,
      protagonist,
      flaw,
      want,
      memory,
      perspective,
      cast: [castName, perspective].filter(Boolean).join('；'),
      targetWords: words,
      rows: [
        { key: 'sentence', label: '本章一句话', value: sentence },
        {
          key: 'protagonist',
          label: '主角 / 缺什么',
          value: flaw ? `${protagonist}（${flaw}）` : protagonist,
        },
        { key: 'want', label: '他想要或想逃离', value: want },
        { key: 'memory', label: '章末画面', value: memory },
        { key: 'targetWords', label: '目标字数', value: `${words} 字` },
      ],
    };
  }

  const threads = openThreads(previous);
  const carry = text(answers && answers.carry, 80) || threads[0] || LATER_DEFAULTS.carry;
  const blocker = text(answers && answers.blocker, 80) || defaultBlocker(characters);
  const worse = text(answers && answers.worse, 80) || defaultWorse(chapter);

  return {
    stage,
    sentence,
    carry,
    blocker,
    worse,
    perspective,
    cast: perspective,
    targetWords: words,
    rows: [
      { key: 'sentence', label: '本章一句话', value: sentence },
      { key: 'carry', label: '接着上一章', value: carry },
      { key: 'blocker', label: '谁挡着他', value: blocker },
      { key: 'worse', label: '章末更糟在哪', value: worse },
      { key: 'targetWords', label: '目标字数', value: `${words} 字` },
    ],
  };
}

/**
 * 「就按这个写」：把三问的答案并进现有 chapterTask。
 *
 * 首章：what ← 一句话 + 主角缺什么 + 想要/逃离；mustKeep ← 章末画面；
 *       cast ← 主角 + 视角。
 * 后续章：what ← 一句话 + 接着写什么 + 谁挡着 + 哪里更糟。
 *
 * 其余字段（时间地点 / 禁止 / 调性 / 样例）保持原样，不清空作者的输入。
 */
export function buildKickoffTask({ answers, chapter, previous, characters, baseTask } = {}) {
  const task = { ...emptyChapterTask(), ...(baseTask || {}) };
  const card = kickoffCard({ answers, chapter, previous, characters, task });
  const sentence = card.sentence;

  if (card.stage === 'first') {
    const flaw = card.flaw ? `（${card.flaw}）` : '';
    task.what = `${sentence}；主角：${card.protagonist}${flaw}；他想要或想逃离：${card.want}`;
    if (card.memory) task.mustKeep = card.memory;
    if (card.cast) task.cast = card.cast;
  } else {
    task.what = `${sentence}；接着上一章：${card.carry}；这章的阻碍：${card.blocker}；章末更糟：${card.worse}`;
    if (!text(task.cast) && card.perspective) task.cast = card.perspective;
  }

  task.targetWords = card.targetWords;
  return task;
}
