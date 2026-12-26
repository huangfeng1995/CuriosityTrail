/**
 * 开写前的问题：首章四问、后续章四问。
 *
 * 问的是写手真正要用的东西，不是写作课上的元问题：
 *   - 首章从「人」开始：主角是谁、缺什么；这章要做成什么、失败失去什么；
 *     谁在挡他、第一处冲突在什么具体场合；章末哪个具体画面让人想翻页。
 *   - 后续章从「上一章」接着问：哪件事必须接着写；谁挡着他；
 *     局面在哪一刻变糟；章末留什么具体钩子。
 *
 * 每题都有具体默认答案，点「你定/跳过」就能一路开写；
 * 答完给一张开工卡，再并进现有 chapterTask 字段走原有生成流程，
 * 不新造生成协议。
 */

import { emptyChapterTask, DEFAULT_TARGET_WORDS } from './chapterTaskForm.js';

/**
 * 首章四问的默认答案。
 *
 * 空库也要给能直接开写的具体例子：写清人、处境、场合与画面，
 * 不用「主角」「某人」「第 1 章（推进）」这类占位名。
 */
export const FIRST_DEFAULTS = Object.freeze({
  protagonist: '在当铺做学徒的十七岁少年，左手多一根指头，别人都躲着他',
  want: '把这批当死的皮货赎回来，赎不回来师父就要被赶出铺子',
  conflict: '铺子后巷，管事带人来封门，他挡在门口不让贴封条',
  hook: '他把最后一枚铜钱压在柜台上，说「再当一次」',
});

/** 后续章四问的默认答案。 */
export const LATER_DEFAULTS = Object.freeze({
  carry: '上一章最后那封没拆开的信',
  blocker: '上一章刚露面、还没交代来路的对手',
  worse: '他刚拿到的凭据被当众作废',
  hook: '门外有人叫出了他小时候的名字',
});

/** 「这章他要做成什么、失败失去什么」的建议：每条都带代价。 */
export const WANT_SUGGESTIONS = [
  FIRST_DEFAULTS.want,
  '在族会上拿到属于自己的那份地契，拿不到就再也回不了家',
  '让师父相信他没有偷东西，否则今晚就得卷铺盖走',
];

/** 「谁在挡他、第一处冲突在什么场合」的建议：写到具体地点与动作。 */
export const CONFLICT_SUGGESTIONS = [
  FIRST_DEFAULTS.conflict,
  '祠堂门口，族长当众把他的名字从族谱上划掉',
  '账房里，二掌柜把账本摔在他面前，要他当场认下亏空',
];

/** 「章末哪个画面让人想翻页」的建议。 */
export const HOOK_SUGGESTIONS = [
  FIRST_DEFAULTS.hook,
  '他吹灭灯，黑暗里有人替他应了一声',
  '门闩刚落下，门外传来他死去父亲的声音',
];

/** 「上一章哪件事必须接着写」的建议。 */
export const CARRY_SUGGESTIONS = [
  LATER_DEFAULTS.carry,
  '上一章那场没打完的冲突',
  '上一章刚出现、还没交代来路的人',
];

/** 「局面在哪一刻变糟」的建议。 */
export const WORSE_SUGGESTIONS = [
  LATER_DEFAULTS.worse,
  '他刚要开口解释，唯一肯替他说话的人转身走了',
  '他拿到了想要的东西，却当场被人看见',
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
 * 问题的初始状态。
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

/** 从大纲里抓一句和某个主题有关的话，抓不到就用给定的具体默认值。 */
function outlineClause(chapter, keywords, fallback) {
  const outline = text(chapter && chapter.outline, 400);
  if (!outline) return fallback;
  const pattern = new RegExp(`(?:${keywords})[：:]?\\s*([^。；;\\n]{2,60})`);
  const match = pattern.exec(outline);
  return match ? match[1].trim() : fallback;
}

/** 章末要更糟的那一层：本章大纲里写过冲突就用它，否则给出具体默认。 */
export function defaultWorse(chapter) {
  return outlineClause(chapter, '冲突|阻碍|对手|失去|代价|变糟', LATER_DEFAULTS.worse);
}

/** 第一处冲突的场合：大纲里提到就用，否则给具体默认。 */
export function defaultConflict(chapter) {
  return outlineClause(chapter, '冲突|阻碍|对手|拦住|封门|场合', FIRST_DEFAULTS.conflict);
}

/** 章末画面：大纲里写到就用，否则给具体默认。 */
export function defaultHook(chapter, stage) {
  const fallback = stage === 'first' ? FIRST_DEFAULTS.hook : LATER_DEFAULTS.hook;
  return outlineClause(chapter, '章末|结尾|最后|钩子', fallback);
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
 * 开写前的问题。
 *
 * step/total 就是界面上的进度（1/4、2/4…）；
 * defaultAnswer 是「你定/跳过」时采用的值，必须是能直接交给写手的具体内容。
 *
 * @param {{characters?: Array, chapter?: Object, previous?: Object}} params
 */
export function kickoffQuestions({ characters, chapter, previous } = {}) {
  const choices = characterChoices(characters);
  const outline = text(chapter && chapter.outline, 400);
  const stage = chapterStage(chapter);

  if (stage === 'first') {
    return [
      {
        key: 'protagonist',
        step: 1,
        total: 4,
        title: '主角是谁？他现在缺什么，或者哪里和别人不一样？',
        kind: 'character',
        options: choices,
        defaultAnswer: defaultCharacter(choices, outline) || FIRST_DEFAULTS.protagonist,
        placeholder: '写具体：在当铺做学徒的十七岁少年，左手多一根指头',
      },
      {
        key: 'want',
        step: 2,
        total: 4,
        title: '这一章他最想做成什么？如果失败，会失去什么？',
        kind: 'text',
        suggestions: WANT_SUGGESTIONS,
        defaultAnswer: FIRST_DEFAULTS.want,
        placeholder: '写具体：把这批皮货赎回来，赎不回来师父就要被赶走',
      },
      {
        key: 'conflict',
        step: 3,
        total: 4,
        title: '谁（或什么）在挡他？第一处冲突发生在什么具体场合？',
        kind: 'text',
        suggestions: CONFLICT_SUGGESTIONS,
        defaultAnswer: defaultConflict(chapter),
        placeholder: '写具体：铺子后巷，管事带人来贴封条，他挡在门口',
      },
      {
        key: 'hook',
        step: 4,
        total: 4,
        title: '章末用哪个具体画面或动作，让读者想翻下一章？',
        kind: 'text',
        suggestions: HOOK_SUGGESTIONS,
        defaultAnswer: defaultHook(chapter, 'first'),
        placeholder: '写具体：他把最后一枚铜钱压在柜台上，说「再当一次」',
      },
    ];
  }

  const threads = openThreads(previous);
  return [
    {
      key: 'carry',
      step: 1,
      total: 4,
      title: '上一章哪件事必须接着写？',
      kind: 'text',
      suggestions: threads.length
        ? [...threads, LATER_DEFAULTS.carry]
        : CARRY_SUGGESTIONS,
      defaultAnswer: threads[0] || LATER_DEFAULTS.carry,
      placeholder: '写具体：上一章他没拿到的那封信',
    },
    {
      key: 'blocker',
      step: 2,
      total: 4,
      title: '这一章谁挡着他？',
      kind: 'character',
      options: choices,
      defaultAnswer: defaultBlocker(characters),
      placeholder: '写具体：一直护着他的那位长辈',
    },
    {
      key: 'worse',
      step: 3,
      total: 4,
      title: '局面在哪一刻变糟？',
      kind: 'text',
      suggestions: WORSE_SUGGESTIONS,
      defaultAnswer: defaultWorse(chapter),
      placeholder: '写具体：他刚要解释，唯一替他说话的人转身走了',
    },
    {
      key: 'hook',
      step: 4,
      total: 4,
      title: '章末留什么具体钩子？',
      kind: 'text',
      suggestions: HOOK_SUGGESTIONS,
      defaultAnswer: defaultHook(chapter, 'later'),
      placeholder: '写具体：门外有人叫出了他小时候的名字',
    },
  ];
}

/**
 * 开工卡的内容。
 *
 * 首章展示人、缺什么、要做成什么、冲突场合、章末画面；
 * 后续章展示接着写什么、谁挡着、哪里变糟、章末钩子。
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
    const want = text(answers && answers.want, 100) || FIRST_DEFAULTS.want;
    const conflict = text(answers && answers.conflict, 100) || defaultConflict(chapter);
    const hook = text(answers && answers.hook, 120) || defaultHook(chapter, 'first');
    // 默认答案是一句描述而不是人名时，不把它塞进「在场人」：
    // cast 只放能指认的人，描述留在 what 里。
    const castName = flaw || protagonist.length <= 12 ? protagonist : '';

    return {
      stage,
      sentence,
      protagonist,
      flaw,
      want,
      conflict,
      hook,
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
        { key: 'want', label: '要做成什么 / 失败失去什么', value: want },
        { key: 'conflict', label: '第一处冲突在哪', value: conflict },
        { key: 'hook', label: '章末画面', value: hook },
        { key: 'targetWords', label: '目标字数', value: `${words} 字` },
      ],
    };
  }

  const threads = openThreads(previous);
  const carry = text(answers && answers.carry, 100) || threads[0] || LATER_DEFAULTS.carry;
  const blocker = text(answers && answers.blocker, 80) || defaultBlocker(characters);
  const worse = text(answers && answers.worse, 100) || defaultWorse(chapter);
  const hook = text(answers && answers.hook, 120) || defaultHook(chapter, 'later');

  return {
    stage,
    sentence,
    carry,
    blocker,
    worse,
    hook,
    perspective,
    cast: perspective,
    targetWords: words,
    rows: [
      { key: 'sentence', label: '本章一句话', value: sentence },
      { key: 'carry', label: '接着上一章', value: carry },
      { key: 'blocker', label: '谁挡着他', value: blocker },
      { key: 'worse', label: '局面何时变糟', value: worse },
      { key: 'hook', label: '章末钩子', value: hook },
      { key: 'targetWords', label: '目标字数', value: `${words} 字` },
    ],
  };
}

/**
 * 「就按这个写」：把四问的答案并进现有 chapterTask。
 *
 * 首章：what ← 主角缺什么 + 要做什么 + 第一处冲突；mustKeep ← 章末画面；
 *       cast ← 主角 + 视角。
 * 后续章：what ← 接着写什么 + 谁挡着 + 哪里变糟；mustKeep ← 章末钩子。
 *
 * 其余字段（时间地点 / 禁止 / 调性 / 样例）保持原样，不清空作者的输入。
 */
export function buildKickoffTask({ answers, chapter, previous, characters, baseTask } = {}) {
  const task = { ...emptyChapterTask(), ...(baseTask || {}) };
  const card = kickoffCard({ answers, chapter, previous, characters, task });
  const sentence = card.sentence;

  if (card.stage === 'first') {
    const flaw = card.flaw ? `（${card.flaw}）` : '';
    task.what = `${sentence}；主角：${card.protagonist}${flaw}；这章要做成：${card.want}；第一处冲突：${card.conflict}`;
    if (card.hook) task.mustKeep = card.hook;
    if (card.cast) task.cast = card.cast;
  } else {
    task.what = `${sentence}；接着上一章：${card.carry}；这章的阻碍：${card.blocker}；局面变糟：${card.worse}`;
    if (card.hook) task.mustKeep = card.hook;
    if (!text(task.cast) && card.perspective) task.cast = card.perspective;
  }

  task.targetWords = card.targetWords;
  return task;
}
