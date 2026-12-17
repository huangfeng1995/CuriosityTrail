'use strict';

/**
 * 章节节拍规划与覆盖自检。
 *
 * 纯逻辑 + 一次 provider 调用：不碰数据库、不认识 Express。
 * 规划与写作共用同一份上下文快照，这里只负责两件事：
 *   1. 把一部长篇的「这一章要发生什么」拆成 4–8 拍，并校验模型给的 JSON；
 *   2. 正文写完后，逐拍判断它有没有真的落到正文里。
 *
 * 之所以要单独拆成模块：规划、自检、重写这三个环节都需要同一套
 * 字段定义与校验规则。规则散在路由里，改一处漏一处就会静默放行
 * 一份缺拍的节拍表。
 */

const { parseModelJson } = require('./parse');
const { countWords } = require('../wordCount');

/** 节拍类型：七选一（险露 仅在历史悬疑模板启用时可用） */
const BEAT_TYPES = ['行动', '转折', '冲突', '揭示', '决定', '过渡', '险露'];

/**
 * 高风险拍「险露」：每章差点暴露。
 *
 * 它不是「遇到危险」的动作拍，而是**人物在险境中被迫暴露信息**：
 * 审问、试探、错拿东西、说漏半句——张力来自「差一点被看穿」，
 * 而不是打斗场面。这条语义写进规划提示词，校验只负责数量与相邻章。
 */
const DANGER_TYPE = '险露';

/** 单拍规模：默认 small；一章 large 至多 1 拍。 */
const SCALE_VALUES = ['small', 'medium', 'large'];
const DEFAULT_SCALE = 'small';

/** 单拍压力类型；一章 动作 至多 1 拍。 */
const PRESSURE_VALUES = ['心理', '对峙', '误导', '动作'];

/**
 * 关键抉择暂停点（HP12）。
 *
 * 只有「决定」拍可以设 critical：作者要在正文开写之前先拍板。
 * options 必须 2–3 项且每项带 label 与 consequence——不写后果的选项
 * 等于让作者掷骰子，宁可判这一拍不合格。
 */
const DECISION_TYPE = '决定';
const PAUSE_OPTION_MIN = 2;
const PAUSE_OPTION_MAX = 3;

/**
 * function 是自由标签：这一拍在事件链里承担什么，由规划器按本章自己的
 * 事件命名（如「入场」「试探」「交底」），长度封顶即可。
 *
 * 早期版本要求 function 落在从一篇范文实测出来的六类里，并按那六类给
 * 每拍派固定篇幅份额。那是把一篇范文的结构当成所有章节的模板——作者
 * 没写大纲时 AI 就退回那六段套路，写出来的不是这一章该发生的事。
 * 范文只做验收标尺，不做写作模板，所以六类枚举与固定配比一并删除。
 */
const MAX_FUNCTION_LABEL = 20;

/** 变量：每拍至少改变一个 */
const DELTA_VARIABLES = ['处境', '关系', '信息', '决心'];

/**
 * 每拍必须写清的四件事（定事）。
 *
 * 链路过去全程处理「量」：规划按全章字数给每拍派 targetChars 与段数，写不够就
 * 扩写、写多了就压缩。写手第一步就知道要交多少字，只能注水——同一件事换个说法
 * 再讲一遍，姿态段占掉半章。
 *
 * 现在改成「按事写」：一拍能不能进本章，看这四样全不全——
 * 谁做了选择、选了什么、为此放弃了什么、读者读完新知道了什么。
 * 四样缺一，这一拍就不成立，规划阶段直接判不合格，不留给写手去圆。
 */
const EVENT_FIELDS = Object.freeze([
  { key: 'actor', label: '谁做出选择' },
  { key: 'choice', label: '做了什么选择' },
  { key: 'givesUp', label: '为此放弃了什么' },
  { key: 'newInfo', label: '读者读完这一拍新知道了什么' },
]);

/** 节拍数范围 */
const MIN_BEATS = 4;
const MAX_BEATS = 8;

/** 空钩子话术，出现即判不合格 */
const EMPTY_HOOKS = ['且听下回分解', '欲知后事', '下回分解'];

/**
 * 逐拍份额的容差（百分点）。
 *
 * 比的是「这一拍实际写了多少」与「拍表自己给这一拍定的目标」，
 * 与任何范文无关：目标来自本章拍表，不是某一篇范文的固定配比。
 */
const SHARE_TOLERANCE = 5;

/** 完整交付的机械识别：把某人交给某人。预备动作（递、接、握住手）不算。 */
const DELIVERY_FULL_RE = /把[\u4e00-\u9fa5]{2,4}交给[\u4e00-\u9fa5]{2,4}/;

function beatNarrative(beat) {
  return [beat.goal, beat.obstacle, beat.cost, beat.infoGain, beat.endHook].join('\n');
}

/** 覆盖证据的长度上限：够定位原句，又不至于把正文抄一遍 */
const MAX_EVIDENCE_CHARS = 30;

/**
 * 规划提示词（作者没写本章大纲时用）。独立于 writer.js 的正文提示词——
 * 规划器只描述节拍表，不写正文，避免模型顺手开始写小说。
 *
 * 没有大纲时事件链由 AI 起草：只能从给定资料里长出来，并且会在开写前
 * 交给作者过目（作者可以改）。绝不能退回「某篇范文分成哪六段、每段占
 * 多少篇幅」那种固定套路——那是把一篇范文的结构当成所有章节的模板。
 *
 * 规划器不再分派篇幅：不给每拍字数、不给段数、不给对白占比。写手拿到的是
 * 「这一拍要写清哪几件事」，写多写少由事件本身决定。
 */
function buildPlanPrompt() {
  return `你是章节节拍规划器。只输出一个 JSON 对象，不要解释、不要 markdown、不要正文。
本章没有作者写好的大纲。事件链由你根据「可用实体」清单、上一章结尾、情节卡与作者本次指令拟出来，
作者会在开写前看到并可以改。不要套用任何固定的功能模板或固定篇幅配比——排出来的是这一章该发生的事。
字段：chapterGoal, protagonistIntent, obstacle, cost, hook, avoidRepeat（数组，可为空）, mainType, beats[], namedCast[], namedPlaces[]。
关键交锋要留给人物亲口说，不要只写概述；背景、判断与心理写进 beats[].goal/infoGain，由叙述、动作与停顿承载。
beats ${MIN_BEATS}–${MAX_BEATS} 个；每拍含 id（B1…Bn）、
function（自由标签，按本章事件命名，如「入场」「试探」「交底」，不超过 ${MAX_FUNCTION_LABEL} 字）、
functionReason（一句话说明「谁在场、发生什么、改变了什么」）、
type（行动|转折|冲突|揭示|决定|过渡|险露）、
goal、obstacle、turn（这一拍的转折）、cost、delta{variable:处境|关系|信息|决心, from, to}、
infoGain、endHook（这一拍结束时的悬念或钩子）、entities（数组）、
${EVENT_FIELDS.map((field) => `${field.key}（${field.label}）`).join('、')}、
scale（small|medium|large，默认 small）、pressure（心理|对峙|误导|动作）。
险露=人物在险境中被迫暴露信息（被试探、说漏、错拿），不是单纯遇险；每章至多 1 拍。
决定拍若会改变后文走向，设 critical=true 并给 options（2–3 个 {id,label,consequence}），
consequence 写清选它之后人物付出什么、失去什么；每章至多 1 拍 critical=true，其余拍不要给 options。

硬规则：
1. 每拍必须有主角的一个具体目标（他要做什么、想得到什么）、一个阻碍、一个转折、一个代价。
   主角不能只被事件推着走：他要主动做出至少一个选择，并承担选择的后果。
2. 每拍必须写清四件事，缺一件这一拍就不成立，不要排进来：
   actor（谁做出选择）、choice（他做了什么选择）、givesUp（他为此放弃了什么）、
   newInfo（读者读完这一拍新知道了什么）。
   没有选择、没有代价、读者读不读都一样的拍不要排；不要靠把同一件事换个说法再讲一遍来凑拍数。
3. 事件必须从给定资料里长出来：上一章结尾留下的处境、情节卡里待写/进行中的节点、
   人物卡的目标与弱点、作者本次指令。资料里没有的因果不要凭空补；确实需要新东西时，
   只补人物卡与设定能支撑的场面细节，不新增人物、设定与关键道具。
4. entities 列出这一拍出现的人名、物名、关键道具。只能用「可用实体」清单、上一章结尾、
   本章情节卡里已经出现过的名字；这些来源之外的人名、物名、关键道具一律不许出现，
   也不许用「父亲/老师/领导/陌生人」这类新角色来补拍。
5. 情节卡里 status=待写/进行中的节点是本章要发生的事件，应排进拍表，不要写进 avoidRepeat；
   status=已完成的节点才是已经写过的内容，只能承接、不得重演。
6. 每个节拍必须让至少一个变量发生改变，必须写出代价，禁止空转抒情段。
7. mainType 必须与某一个 beats[].type 相同。
8. namedCast：2–5 个本章会出场、有名有姓的配角（主角不计），每项 {name, role, beat, action}：
   name 必须取自「人物与设定」清单或给定资料；role 是他的身份；action 是他在本章具体做的一件事（至少 6 字）；
   beat 是所在拍的 id。只报名字、没有具体动作的人物一律不要——为凑密度硬塞人名比缺名字更差。
9. namedPlaces：1–4 个本章会写到、有名可称的地点或官署，每项 {name, kind: place|office, beat}；
   name 必须取自设定或给定资料。地点与官署第一次出现要用这个全称，不要写成「一座官署」「城外」。`;
}

/** 默认规划提示词；导出名保持不变，外部与测试都按它比对。 */
const PLAN_PROMPT = buildPlanPrompt();

/**
 * 有本章大纲时的规划提示词。
 *
 * 把作者给的本章大纲按因果拆成 4–8 拍。每拍仍要求「目标 / 阻碍 / 转折 / 代价」，
 * 保证写手拿到的是事件链，不是功能标签。没有大纲时走 buildPlanPrompt，
 * 由 AI 起草事件链，但同样不套任何固定功能模板与配比。
 *
 * 与无大纲版同一条口径：不派字数、不派段数、不派对白占比，只要求把四件事写清。
 */
function buildOutlinePlanPrompt() {
  return `你是章节节拍规划器。只输出一个 JSON 对象，不要解释、不要 markdown、不要正文。
本章已有作者写好的大纲。请把大纲里的事件按因果顺序拆成 4–8 拍，不要套用任何固定功能模板。
字段：chapterGoal, protagonistIntent, obstacle, cost, hook, avoidRepeat（数组，可为空）, mainType, beats[], namedCast[], namedPlaces[]。
关键交锋要留给人物亲口说，不要只写概述；背景、判断与心理写进 beats[].goal/infoGain，由叙述、动作与停顿承载。
每拍含 id（B1…Bn）、function（自由标签，如「入场」「试探」「冲突」「决定」，不要求六类）、
type（行动|转折|冲突|揭示|决定|过渡|险露）、goal、obstacle、turn（这一拍的转折）、cost、
delta{variable:处境|关系|信息|决心, from, to}、infoGain、endHook、entities（数组）、
${EVENT_FIELDS.map((field) => `${field.key}（${field.label}）`).join('、')}、
scale（small|medium|large，默认 small）、pressure（心理|对峙|误导|动作）。
险露=人物在险境中被迫暴露信息（被试探、说漏、错拿），不是单纯遇险；每章至多 1 拍。
决定拍若会改变后文走向，设 critical=true 并给 options（2–3 个 {id,label,consequence}），
consequence 写清选它之后人物付出什么、失去什么；每章至多 1 拍 critical=true，其余拍不要给 options。

硬规则：
1. 4–8 拍。
2. 每拍必须有主角的一个具体目标（他要做什么、想得到什么）、一个阻碍、一个转折、一个代价。
   主角不能只被事件推着走：他要主动做出至少一个选择，并承担选择的后果。
3. 每拍必须写清四件事，缺一件这一拍就不成立：actor（谁做出选择）、choice（他做了什么选择）、
   givesUp（他为此放弃了什么）、newInfo（读者读完这一拍新知道了什么）。
   大纲里没有选择、没有代价的段落不要单独凑成一拍。
4. entities 列出这一拍出现的人名、物名、关键道具。只能用「可用实体」清单、本章大纲、
   本章情节卡里已经出现过的名字；这些来源之外的人名、物名、关键道具一律不许出现。
   不许用「父亲/老师/领导/陌生人」这类新角色来补拍，也不许新增证明、信件、名额之类
   这些来源里没有的关键道具。
5. 情节卡里 status=待写/进行中的节点是本章要发生的事件，应排进拍表，不要写进 avoidRepeat；
   status=已完成的节点才是已经写过的内容，只能承接、不得重演。
   不得新增本章大纲与情节卡都没有的事件，不得改变事件结果；可以细化动作、对话与场面。
6. 只依据给定资料，不新增人物或设定；卡里没有的东西不要补。
7. mainType 必须与某一个 beats[].type 相同。
8. namedCast：2–5 个本章出场、有名有姓的配角（主角不计），每项 {name, role, beat, action}。
   name 只能取自「可用实体」/本章大纲/情节卡；role 是他的身份；action 是他在本章具体做的一件事（至少 6 字）。
   只报名字、没有具体动作的人物不要写——为凑密度硬塞人名比缺名字更差。
9. namedPlaces：1–4 个本章会写到、有名可称的地点或官署，每项 {name, kind: place|office, beat}。
   name 只能取自设定/本章大纲。写手会在它们首次出现时用全称，不要写成「那座官署」「城里」。`;
}

/** 默认大纲规划提示词；导出名保持不变，外部与测试都按它比对。 */
const OUTLINE_PLAN_PROMPT = buildOutlinePlanPrompt();

/** 代词与泛称：不算「新实体」，不需要在资料里有出处。 */
const GENERIC_ENTITIES = new Set([
  '主角',
  '我',
  '他',
  '她',
  '他们',
  '她们',
  '我们',
  '你们',
  '自己',
  '对方',
  '众人',
  '有人',
  '人们',
  '旁白',
]);

/** 实体归一化：去空白与书名/引号，大小写不敏感。 */
function normalizeEntity(value) {
  return String(value == null ? '' : value)
    .replace(/[「」“”《》\s]/g, '')
    .toLowerCase();
}

/**
 * 把 grounding 资料压成一段可做包含判断的语料。
 *
 * 语料必须等于「规划器实际拿到的资料」，而不是它的一个子集：
 *   - 本章大纲、作者本次指令、作品信息；
 *   - 人物卡整张（名/别名/身份/性格/说话风格/目标/成长弧/关系/备注/弱点）；
 *   - 设定名与设定正文；
 *   - 素材标题与正文；
 *   - 本章情节卡（标题/备注）；
 *   - 上一章结尾原文（规划上下文里的「末句/衔接」）；
 *   - 分场 brief 里非 inferred 的条目（brief 会原样拼进规划提示词，
 *     其中的器物名/动作名本来就属于给定输入）。
 *
 * 旧实现只取人物姓名与设定名，于是人物卡身份里的「征辟」、上一章末句里的
 * 「弓」、brief 里的「名刺/门吏」都被判成找不到出处，规划被连着拒掉后只能
 * 降级直写——这不是「卡外可编」，是语料比提示词窄。
 *
 * 边界不变：以上来源之外的人名/物名/关键道具仍然找不到出处。
 * brief 里 inferred=true 的条目是模型推断，不能给自己当出处。
 */
function groundCorpus(ground) {
  if (!ground) return '';
  const briefItems = ground.brief && Array.isArray(ground.brief.items)
    ? ground.brief.items
        .filter((item) => item && item.inferred !== true)
        .flatMap((item) => [item.text, ...(Array.isArray(item.keywords) ? item.keywords : [])])
    : [];
  const parts = [
    ground.outline,
    ground.instruction,
    ground.workTitle,
    ground.workOutline,
    ground.synopsis,
    ground.previousChapter,
    ...(ground.characters || []).flatMap((row) => [
      row.name,
      row.aliases,
      row.identity,
      row.personality,
      row.speech,
      row.goal,
      row.arc,
      row.relations,
      row.notes,
      row.weakness,
      row.role,
    ]),
    ...(ground.settings || []).flatMap((row) => [row.name, row.category, row.content]),
    ...(ground.materials || []).flatMap((row) => [
      row.title,
      String(row.body || row.content || '').slice(0, 4000),
    ]),
    ...(ground.plotCards || []).flatMap((row) => [row.title, row.content]),
    ...briefItems,
  ];
  return normalizeEntity(parts.filter(Boolean).join('\n'));
}

function entityGrounded(entity, corpus) {
  const probe = normalizeEntity(entity);
  if (!probe) return true;
  if (GENERIC_ENTITIES.has(probe)) return true;
  return Boolean(corpus && corpus.includes(probe));
}

/**
 * 校验一拍的实体是否有出处。
 *
 * @param {Object} beat
 * @param {string} corpus
 * @returns {string[]} 没有出处的实体
 */
function ungroundedEntities(beat, corpus) {
  return (beat.entities || []).filter((entity) => !entityGrounded(entity, corpus));
}

const CARD_KIND_LABELS = Object.freeze({
  plot: '情节',
  character: '人物',
  setting: '设定',
  conflict: '冲突',
  foreshadow: '伏笔',
});
const CARD_STATUS_LABELS = Object.freeze({
  todo: '待写',
  doing: '进行中',
  done: '已完成',
});

/** 给规划提示词追加「可用实体」清单。 */
function buildGroundBlock(ground) {
  if (!ground) return '';
  const names = unique([
    ...(ground.characters || []).map((row) => row.name),
    ...(ground.settings || []).map((row) => row.name),
  ].filter(Boolean));
  const materials = unique((ground.materials || []).map((row) => row.title).filter(Boolean));
  const cards = (ground.plotCards || []).filter((card) => card && card.title);

  const lines = ['## 可用实体（人名 / 物名 / 关键道具只能从这里取）'];
  if (ground.outline) lines.push(`本章大纲：${ground.outline}`);
  lines.push(`人物与设定：${names.length ? names.join('、') : '（未登记，只能使用大纲里已有的名字）'}`);
  if (materials.length) lines.push(`素材：${materials.join('、')}`);
  if (cards.length) {
    lines.push(
      '本章情节卡（「待写/进行中」是本章要排进拍表的事件来源；「已完成」只承接、不重演）：'
    );
    for (const card of cards) {
      const kind = CARD_KIND_LABELS[card.kind] || '情节';
      const status = CARD_STATUS_LABELS[card.status] || '待写';
      const hint = card.status === 'done' ? '已完成：只承接，不重演' : `${status}：本章要写出`;
      const content = String(card.content || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      lines.push(
        `- [${kind}] ${String(card.title).slice(0, 60)}（${hint}）${content ? `：${content}` : ''}`
      );
    }
  }
  lines.push('清单、大纲与情节卡之外的人名、物名、关键道具一律不得出现。');
  return `\n\n---\n\n${lines.join('\n')}`;
}

/**
 * 具名人物与地点：规划层就把名字排出来。
 *
 * 线上实测专名密度 26.78 个/千字、去重 16 个，范文 39.63、去重 43；
 * 匿名特征指代已经压到 ≤0.9，缺的不是「不要用泛称」，而是「该泛称的地方
 * 本来就有名字可叫」。写手补不了这一层：他手上只有「父亲/同伴」这类角色描述，
 * 规划层不点名，正文就只能写「一个年轻吏员」「那座官署」。
 *
 * 硬边界不变：名字仍须在给定资料里有出处。配额不按字数反推，也不许为凑
 * 密度硬塞——没有身份或没有本章具体动作的人一律丢弃，宁可少一个名字。
 */
const MAX_NAMED_CAST = 5;
const MIN_NAMED_CAST = 2;
const MAX_NAMED_PLACES = 4;
const NAMED_ACTION_MIN_CHARS = 6;
const NAMED_PLACE_KINDS = ['place', 'office'];

/** 设定卡分类 → place / office；认不出的类别不进具名地点清单。 */
function settingPlaceKind(category) {
  const cat = text(category);
  if (/官署|官府|衙门|官职|组织|势力|机构|军队|朝廷/.test(cat)) return 'office';
  if (/地理|地点|场所|建筑|城池|区域|山川|街道/.test(cat)) return 'place';
  return '';
}

/** 拍号必须命中现有拍到，否则留空（不替模型猜一个拍）。 */
function namedBeatId(value, beatIds) {
  const id = text(value).toUpperCase();
  return beatIds.has(id) ? id : '';
}

/** 名字必须在给定资料里，且不能是「主角/我」这类代词。 */
function namedGrounded(name, corpus, ground) {
  const probe = normalizeEntity(name);
  if (!probe || GENERIC_ENTITIES.has(probe)) return false;
  if (!ground) return true;
  return Boolean(corpus && corpus.includes(probe));
}

/**
 * 归一化规划器给的人物清单。
 *
 * 只收「有名、有身份、有本章具体动作」三项齐全的人：只报名字的条目不进
 * 清单——那正是「密度上去了但人物没用」，比缺名字更差。
 */
function normalizeNamedCast(rows, beatIds, corpus, ground) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const name = text(row.name);
    const role = text(row.role);
    const action = text(row.action);
    const probe = normalizeEntity(name);
    if (!probe || seen.has(probe)) continue;
    if (!namedGrounded(name, corpus, ground)) continue;
    if (!role || action.length < NAMED_ACTION_MIN_CHARS) continue;
    seen.add(probe);
    out.push({ name, role, action, beat: namedBeatId(row.beat, beatIds) });
    if (out.length >= MAX_NAMED_CAST) break;
  }
  return out;
}

/** 归一化地点/官署清单。kind 只认 place / office，缺省 place。 */
function normalizeNamedPlaces(rows, beatIds, corpus, ground) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const name = text(row.name);
    const probe = normalizeEntity(name);
    if (!probe || seen.has(probe)) continue;
    if (!namedGrounded(name, corpus, ground)) continue;
    const rawKind = text(row.kind).toLowerCase();
    seen.add(probe);
    out.push({
      name,
      kind: NAMED_PLACE_KINDS.includes(rawKind) ? rawKind : 'place',
      beat: namedBeatId(row.beat, beatIds),
    });
    if (out.length >= MAX_NAMED_PLACES) break;
  }
  return out;
}

/** 大纲里点名某个人的那一句：作为「本章具体做什么」的出处。 */
function outlineClauseFor(name, outline) {
  const target = normalizeEntity(name);
  if (!target) return '';
  const clauses = String(outline || '')
    .split(/[。；;！？\n]/)
    .map((row) => row.trim())
    .filter(Boolean);
  const hit = clauses.find((row) => normalizeEntity(row).includes(target));
  return hit ? hit.slice(0, 60) : '';
}

/**
 * 模型没给人物清单时从人物卡兜底。
 *
 * 兜底守同一条线：只收本章大纲真的点名、卡上有身份的配角；动作取大纲里
 * 提到他的那一句，不替他编一件本章没安排的事。大纲没有点名的人不进清单。
 */
function deriveNamedCast(ground, corpus, existing = []) {
  if (!ground) return [];
  const seen = new Set(existing.map((row) => normalizeEntity(row.name)));
  const out = [];
  for (const row of ground.characters || []) {
    if (existing.length + out.length >= MAX_NAMED_CAST) break;
    const name = text(row.name);
    const probe = normalizeEntity(name);
    if (!probe || seen.has(probe)) continue;
    if (!namedGrounded(name, corpus, ground)) continue;
    const role = text(row.role) || text(row.identity).slice(0, 20);
    const action = outlineClauseFor(name, ground.outline);
    if (!role || action.length < NAMED_ACTION_MIN_CHARS) continue;
    seen.add(probe);
    out.push({ name, role, action, beat: '' });
  }
  return out;
}

/**
 * 模型没给地点清单时从设定卡兜底。
 *
 * 有大纲时只收大纲真的用到的地点/官署：整张设定表塞给写手等于让他自己挑，
 * 挑出来的往往和本章场景无关。
 */
function deriveNamedPlaces(ground, corpus, existing = []) {
  if (!ground) return [];
  const outline = normalizeEntity(ground.outline);
  const seen = new Set(existing.map((row) => normalizeEntity(row.name)));
  const out = [];
  for (const row of ground.settings || []) {
    if (existing.length + out.length >= MAX_NAMED_PLACES) break;
    const name = text(row.name);
    const probe = normalizeEntity(name);
    const kind = settingPlaceKind(row.category);
    if (!probe || !kind || seen.has(probe)) continue;
    if (!namedGrounded(name, corpus, ground)) continue;
    if (outline && !outline.includes(probe)) continue;
    seen.add(probe);
    out.push({ name, kind, beat: '' });
  }
  return out;
}

/**
 * 汇总一份拍表的具名安排。
 *
 * 模型给的就用模型的；不足下限时只从「本章大纲点名」的卡上人物补位，
 * 不按卡表顺序硬凑。任何情况下都不因这份清单判计划作废——它是写手的
 * 具名依据，不是结构门槛。
 */
function resolveNamedEntities(data, beats, corpus, ground) {
  const beatIds = new Set((beats || []).map((beat) => beat.id));
  let namedCast = normalizeNamedCast(data && data.namedCast, beatIds, corpus, ground);
  if (namedCast.length < MIN_NAMED_CAST) {
    namedCast = namedCast.concat(deriveNamedCast(ground, corpus, namedCast));
  }
  let namedPlaces = normalizeNamedPlaces(data && data.namedPlaces, beatIds, corpus, ground);
  if (!namedPlaces.length) {
    namedPlaces = deriveNamedPlaces(ground, corpus, namedPlaces);
  }
  return { namedCast, namedPlaces };
}

/**
 * 自检提示词。
 *
 * 每拍必须带证据：只说「覆盖了」不给原句，等于让模型自己给自己打分。
 * 证据限 30 字，够定位到正文里的那一句，又不会把正文再抄一遍。
 * 同时明确：段数多少不是判缺拍的标准——拍是否落地看事件与变化，不看篇幅。
 */
const COVERAGE_PROMPT = `你是节拍覆盖检查器。只输出一个 JSON 对象，不要解释、不要 markdown。
输入是《节拍表》和一段正文。逐个节拍判断它是否真正落到正文里：
- covered：该拍的 goal 或 obstacle 能在正文里找到对应的事件句，并且 delta.from→to 或 infoGain 至少有一项能找到对应句。
  如果该拍带有 requiredEvent（必须发生的事件），这条事件必须真正发生：不能只在对话里被提到、不能由人物转述、
  不能只有脚步声/通报或「有人来了」；要求某人到场、交信、传话时，必须写到本人到场并完成相应动作。
  如果事件写「只许某人进前门洞」，正文必须写到本人实际进入门洞；许可、下令、开门缝、隔门问答或只把文书递进来都不算。
  如果事件写「认出逾制」，正文必须明确认出或指出逾制，不能只用「不对劲」「不像寻常物件」代替。
  缺少 requiredEvent 的拍不能算 covered，应放进 missing，并在 reason 或 evidence 里说明缺的是哪件事。
  如果《节拍表》顶层还有 requiredEvents 总清单，也要逐条核对：即使某条没有挂进 requiredEvent，
  只要正文没有真正发生，就把最接近的拍放进 missing；不得因为 goal/infoGain 有其他对应句而判整章通过。
  每项写成 {"id":"B1","evidence":"正文里的原句或片段"}；evidence 不超过 30 个字，必须能在正文中逐字找到。
  没有 evidence 的拍不算 covered。
- weak：核心事件已经发生，但 goal/delta/infoGain 只落实了一部分，或规划里额外设计的一句反问、一个收尾动作没写；
  不要因为次要动作、台词或 endHook 缺失就把整拍放进 missing。
- missing：该拍的核心事件（有 requiredEvent 时以它为准；否则以 goal 和 turn 为准）完全没发生，或整拍被「总之/后来/从此」类总结句替代。
段数多少不是判断标准：某拍只写了两段，只要事件和变化都在，也照常算 covered。
- repeatViolations：逐条核对节拍表的 avoidRepeat（上一章已经写过、本章不得重演的旧事件）。
  正文若重演了其中某条，把重演的那句原文放进来；没有重演就输出空数组。
另需判断章末最后一段的收束质量（不要只判「有没有钩子」）：
- newInfo：最后一段是否带来前文没有的新信息（新事实、新代价、新发现）。
- unresolvedDecision：最后一段是否留下一个后果未定的决定或动作。
- repeatedImagery：最后一段是否重复前文已经出现过的意象或描写
  （同一比喻、同一种天气、同一件道具的同一细节）。
hookPresent 仅在（newInfo 或 unresolvedDecision）且 repeatedImagery=false 时为 true；
只重复前文意象、没有新信息，不算钩子。
chapterGoalMet：正文是否回答了 chapterGoal 的人物+动作+结果。
输出字段：covered（数组）、missing（数组）、weak（数组）、chapterGoalMet（布尔）、
ending（对象，三个布尔字段：newInfo / unresolvedDecision / repeatedImagery）、
repeatViolations（字符串数组）。
只使用节拍表里出现过的 id，不要编造。`;

function text(value) {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function unique(list) {
  return Array.from(new Set(list));
}

/**
 * 归一化关键抉择的选项。
 *
 * 只保留 label 与 consequence 都非空的项：缺后果的选项没法让作者判断，
 * 留着只会制造「选了也没什么变化」的错觉。id 缺失或重复时按序号补，
 * 保证作者点的那一项在恢复时能被准确认出来。
 */
function normalizeDecisionOptions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  raw.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const label = text(item.label);
    const consequence = text(item.consequence);
    if (!label || !consequence) return;
    let id = text(item.id) || `o${index + 1}`;
    if (seen.has(id)) id = `o${index + 1}`;
    if (seen.has(id)) return;
    seen.add(id);
    out.push({ id, label, consequence });
  });
  return out.slice(0, PAUSE_OPTION_MAX);
}

/**
 * 校验并归一化一份节拍表。
 *
 * 校验放在服务端，不交给模型自觉：一份缺代价、缺信息增量、或者四件事
 * 写不全的表，会让写手写成流水账，而作者只会怪「AI 写得不好」。
 *
 * 不再校验篇幅：段数、字数、份额、对白占比都不进门禁。写手不拿配额，
 * 写多写少由事件本身决定。
 *
 * @param {Object|string} candidate 模型输出（对象或 JSON 原文）
 * @param {Object} [options]
 * @param {'outline'|'reference'} [options.mode] outline=按本章大纲规划；reference=无大纲时由 AI 起草事件链
 * @param {Object} [options.ground] 实体接地资料（本章大纲/人物卡/设定/素材）
 * @param {string[]} [options.allowedTypes] 本作品允许的节拍类型；险露 只在模板启用时传入
 * @param {string} [options.previousMainType] 上一章 mainType，用于相邻章不得同为 险露
 * @returns {{ok: boolean, plan: Object|null, errors: string[]}}
 */
function validateBeatPlan(candidate, options = {}) {
  const data = typeof candidate === 'string' ? parseModelJson(candidate) : candidate;
  const errors = [];
  const outlineMode = options.mode === 'outline';
  const ground = options.ground || null;
  const corpus = groundCorpus(ground);
  const allowedTypes = Array.isArray(options.allowedTypes)
    ? options.allowedTypes.filter((type) => BEAT_TYPES.includes(type))
    : BEAT_TYPES;
  const allowedSet = new Set(allowedTypes);
  const previousMainType = text(options.previousMainType);

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, plan: null, errors: ['没有解析出 JSON 对象'] };
  }

  const chapterGoal = text(data.chapterGoal);
  const protagonistIntent = text(data.protagonistIntent);
  const obstacle = text(data.obstacle);
  const cost = text(data.cost);
  const hook = text(data.hook);
  const mainType = text(data.mainType);
  const avoidRepeat = Array.isArray(data.avoidRepeat)
    ? data.avoidRepeat.map((x) => text(x)).filter(Boolean)
    : [];

  for (const [key, value] of Object.entries({
    chapterGoal,
    protagonistIntent,
    obstacle,
    cost,
    hook,
  })) {
    if (!value) errors.push(`顶层字段 ${key} 不能为空`);
  }
  if (EMPTY_HOOKS.some((word) => hook.includes(word))) {
    errors.push('hook 不能是「且听下回分解」式空钩');
  }
  if (mainType && !allowedSet.has(mainType)) {
    errors.push(
      `mainType 必须是本作品允许的节拍类型之一（${allowedTypes.join('/')}），收到「${mainType}」`
    );
  }
  if (mainType === DANGER_TYPE && previousMainType === DANGER_TYPE) {
    errors.push('上一章 mainType 已是 险露，相邻两章不得同为 险露');
  }

  const rawBeats = Array.isArray(data.beats) ? data.beats : [];
  if (rawBeats.length < MIN_BEATS || rawBeats.length > MAX_BEATS) {
    errors.push(`节拍数必须在 ${MIN_BEATS}–${MAX_BEATS} 之间，收到 ${rawBeats.length}`);
  }

  const beats = [];

  rawBeats.forEach((beat, index) => {
    const where = `第 ${index + 1} 拍`;
    if (!beat || typeof beat !== 'object') {
      errors.push(`${where}不是对象`);
      return;
    }

    const id = text(beat.id) || `B${index + 1}`;
    const type = text(beat.type);
    // function 始终是自由标签：只做长度封顶，不要求属于任何固定类别。
    const beatFunction = text(beat.function).slice(0, MAX_FUNCTION_LABEL);
    const functionReason = text(beat.functionReason);
    const goal = text(beat.goal);
    const beatObstacle = text(beat.obstacle);
    const beatCost = text(beat.cost);
    const turn = text(beat.turn);
    const infoGain = text(beat.infoGain);
    const endHook = text(beat.endHook);
    const entities = Array.isArray(beat.entities)
      ? beat.entities.map((x) => text(x)).filter(Boolean)
      : null;
    const delta = beat.delta && typeof beat.delta === 'object' ? beat.delta : {};
    const variable = text(delta.variable);
    const from = text(delta.from);
    const to = text(delta.to);
    const event = {};
    for (const field of EVENT_FIELDS) {
      event[field.key] = text(beat[field.key]);
    }
    const rawScale = text(beat.scale).toLowerCase();
    const scale = rawScale || DEFAULT_SCALE;
    const pressure = text(beat.pressure);
    const rawCritical = beat.critical === true;
    const decisionOptions = normalizeDecisionOptions(beat.options);

    if (id !== `B${index + 1}`) errors.push(`${where}的 id 必须是 B${index + 1}，收到「${id}」`);
    if (!allowedSet.has(type)) {
      errors.push(
        `${where}的 type 不合法：${type || '空'}（本作品允许：${allowedTypes.join('/')}）`
      );
    }
    if (!SCALE_VALUES.includes(scale)) {
      errors.push(`${where}的 scale 必须是 small/medium/large，收到「${rawScale}」`);
    }
    if (pressure && !PRESSURE_VALUES.includes(pressure)) {
      errors.push(`${where}的 pressure 必须是 心理/对峙/误导/动作，收到「${pressure}」`);
    }
    // 关键抉择：只有「决定」拍能挂暂停点，且必须给 2–3 个带后果的选项。
    // 缺选项的 critical 拍会让作者点进一个空面板，比不暂停更糟。
    if (rawCritical) {
      if (type !== DECISION_TYPE) {
        errors.push(`${where}只有 type=决定 的拍可以设 critical，收到「${type || '空'}」`);
      } else if (
        decisionOptions.length < PAUSE_OPTION_MIN ||
        decisionOptions.length > PAUSE_OPTION_MAX
      ) {
        errors.push(
          `${where}标了 critical，必须给 ${PAUSE_OPTION_MIN}–${PAUSE_OPTION_MAX} 个带 label 与 consequence 的选项`
        );
      }
    }
    // 实体接地：有大纲时必须给 entities（可为空数组），且每一项都要有出处。
    // 没有大纲时只记警告，不拒绝——此时作者就是让模型从零构思。
    if (entities === null) {
      if (outlineMode) errors.push(`${where}缺少 entities 数组`);
    } else if (outlineMode && ground) {
      const invented = ungroundedEntities({ entities }, corpus);
      if (invented.length) {
        errors.push(
          `${where}的实体「${invented.join('、')}」在本章大纲/人物卡/设定/素材里找不到出处`
        );
      }
    }
    for (const [key, value] of Object.entries({ goal, obstacle: beatObstacle, cost: beatCost })) {
      if (!value) errors.push(`${where}的 ${key} 不能为空`);
    }
    if (!DELTA_VARIABLES.includes(variable)) {
      errors.push(`${where}的 delta.variable 必须是处境/关系/信息/决心之一`);
    }
    if (!from || !to) errors.push(`${where}的 delta.from / delta.to 不能为空`);
    if (from && to && from === to) errors.push(`${where}的 delta.from 与 to 不能相同`);
    if (infoGain.length < 8) errors.push(`${where}的 infoGain 至少 8 个字`);
    if (!endHook) errors.push(`${where}的 endHook 不能为空`);
    // 定事：四样缺一，这一拍就不成立。写手只拿「要写清的事」，不拿字数配额，
    // 所以这里必须把住关——没有选择、没有代价、读者读不读都一样的拍不能进本章。
    for (const field of EVENT_FIELDS) {
      if (!event[field.key]) errors.push(`${where}的 ${field.key}（${field.label}）不能为空`);
    }

    beats.push({
      id,
      planMode: outlineMode ? 'outline' : 'reference',
      function: beatFunction,
      functionReason,
      type,
      goal,
      obstacle: beatObstacle,
      turn,
      cost: beatCost,
      delta: { variable, from, to },
      infoGain,
      ...event,
      endHook,
      entities: entities || [],
      scale: SCALE_VALUES.includes(scale) ? scale : DEFAULT_SCALE,
      pressure: PRESSURE_VALUES.includes(pressure) ? pressure : '',
      critical:
        rawCritical &&
        type === DECISION_TYPE &&
        decisionOptions.length >= PAUSE_OPTION_MIN &&
        decisionOptions.length <= PAUSE_OPTION_MAX,
      options:
        rawCritical && type === DECISION_TYPE ? decisionOptions : [],
    });
  });

  // 险露与两个可选字段都是「全章配额」，单拍校验看不出来，必须按整份表再数一遍。
  const dangerBeats = beats.filter((beat) => beat.type === DANGER_TYPE);
  if (dangerBeats.length > 1) {
    errors.push(`每章至多 1 拍 险露，收到 ${dangerBeats.length} 拍（${dangerBeats.map((b) => b.id).join('、')}）`);
  }
  const largeBeats = beats.filter((beat) => beat.scale === 'large');
  if (largeBeats.length > 1) {
    errors.push(`一章 large 不得超过 1 拍，收到 ${largeBeats.length} 拍（${largeBeats.map((b) => b.id).join('、')}）`);
  }
  const actionPressureBeats = beats.filter((beat) => beat.pressure === '动作');
  if (actionPressureBeats.length > 1) {
    errors.push(`一章 pressure=动作 不得超过 1 拍，收到 ${actionPressureBeats.length} 拍（${actionPressureBeats.map((b) => b.id).join('、')}）`);
  }
  // 暂停点一次只能停在一个抉择上：两拍都 critical 时无法判断该等作者选哪一个。
  const criticalBeats = beats.filter((beat) => beat.critical);
  if (criticalBeats.length > 1) {
    errors.push(`每章至多 1 拍 critical（关键抉择），收到 ${criticalBeats.length} 拍（${criticalBeats.map((b) => b.id).join('、')}）`);
  }

  if (mainType && beats.length && !beats.some((b) => b.type === mainType)) {
    errors.push('mainType 必须与某一个节拍的 type 相同');
  }

  // 完整交付只能有一拍；两拍都写「把某人交给某人」就是重复交付。
  // 这是情节一致性，不是范文结构：两种规划模式都要查。
  const deliveryBeats = beats.filter((beat) => DELIVERY_FULL_RE.test(beatNarrative(beat)));
  if (deliveryBeats.length > 1) {
    errors.push(
      `${deliveryBeats.map((b) => b.id).join('、')} 两拍都写了完整交付；交付全章只写一次`
    );
  }

  if (errors.length) return { ok: false, plan: null, errors };

  // 无大纲的兜底模式不做实体硬校验（此时作者就是让模型从零构思），
  // 但把「资料里找不到出处」的实体记成警告，方便在 plan_degraded 里看见。
  const groundingWarnings = [];
  if (!outlineMode && ground) {
    for (const beat of beats) {
      const invented = ungroundedEntities(beat, corpus);
      if (invented.length) groundingWarnings.push(`${beat.id}:${invented.join('、')}`);
    }
  }

  // 具名人物/地点：写手的专名依据。名字不在资料里的条目已被过滤，
  // 这里不判计划作废，只把可用的名字交给写手。
  const { namedCast, namedPlaces } = resolveNamedEntities(data, beats, corpus, ground);

  return {
    ok: true,
    plan: {
      planMode: outlineMode ? 'outline' : 'reference',
      chapterGoal,
      protagonistIntent,
      obstacle,
      cost,
      hook,
      avoidRepeat,
      mainType,
      namedCast,
      namedPlaces,
      beats,
      // 新事件链没有「六类功能」概念；这几个字段保留空值，
      // 让旧版前端/旧诊断不会读到 undefined。
      shareMissing: [],
      functionCovered: [],
      functionMissing: [],
      functionReasonMissing: [],
      groundingWarnings,
      // 事件链来源：outline=按作者大纲拆；draft=AI 起草（作者尚未确认）。
      chainSource: outlineMode ? 'outline' : 'draft',
    },
    errors: [],
  };
}

/**
 * 「最接近合法」兜底：校验失败时不把整章丢给写手直写。
 *
 * 把可解析的节拍表按硬边界修复：类型非法就降级、缺失必填字段补占位、
 * 非法文不加猜测。修复后的表仍可能缺事件，但至少保留事件链，
 * 比「整章 85 段直写」更接近合格产物。
 *
 * @param {Object|string} candidate 模型最后一次输出
 * @param {Object} [options] 同 validateBeatPlan
 * @returns {Object|null}
 */
function salvageBeatPlan(candidate, options = {}) {
  const data = typeof candidate === 'string' ? parseModelJson(candidate) : candidate;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const outlineMode = options.mode === 'outline';
  const ground = options.ground || null;
  const corpus = groundCorpus(ground);
  const allowedTypes = Array.isArray(options.allowedTypes)
    ? options.allowedTypes.filter((type) => BEAT_TYPES.includes(type))
    : BEAT_TYPES;
  const allowedSet = new Set(allowedTypes);
  const previousMainType = text(options.previousMainType);
  const rawBeats = Array.isArray(data.beats) ? data.beats : [];
  if (!rawBeats.length) return null;

  let beats = rawBeats.slice(0, MAX_BEATS).map((raw) => {
    const beat = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const delta = beat.delta && typeof beat.delta === 'object' ? beat.delta : {};
    const entities = Array.isArray(beat.entities)
      ? beat.entities.map((x) => text(x)).filter(Boolean)
      : [];
    const rawType = text(beat.type);
    const rawScale = text(beat.scale).toLowerCase();
    const pressure = text(beat.pressure);
    const rawCritical = beat.critical === true;
    const decisionOptions = normalizeDecisionOptions(beat.options);
    const event = {};
    for (const field of EVENT_FIELDS) {
      event[field.key] = text(beat[field.key]) || `（原计划缺${field.label}，按本拍事件补写）`;
    }
    return {
      id: '',
      planMode: outlineMode ? 'outline' : 'reference',
      function: text(beat.function).slice(0, MAX_FUNCTION_LABEL),
      functionReason: text(beat.functionReason),
      type: allowedSet.has(rawType) ? rawType : '过渡',
      goal: text(beat.goal) || '（原计划缺目标，按章目标推进）',
      obstacle: text(beat.obstacle) || '（原计划缺阻碍，按现有情境补写）',
      turn: text(beat.turn),
      cost: text(beat.cost) || '（原计划缺代价，按事件结果补写）',
      delta: {
        variable: DELTA_VARIABLES.includes(text(delta.variable)) ? text(delta.variable) : '处境',
        from: text(delta.from) || '原状',
        to: text(delta.to) || '新的处境',
      },
      infoGain: text(beat.infoGain) || '（原计划缺少信息增量，按现有事件补写）',
      ...event,
      endHook: text(beat.endHook) || '（原计划缺钩子，按下一拍推进）',
      entities,
      scale: SCALE_VALUES.includes(rawScale) ? rawScale : DEFAULT_SCALE,
      pressure: PRESSURE_VALUES.includes(pressure) ? pressure : '',
      critical:
        rawCritical &&
        allowedSet.has(rawType) &&
        rawType === DECISION_TYPE &&
        decisionOptions.length >= PAUSE_OPTION_MIN,
      options: decisionOptions,
    };
  });

  // 有大纲时，含无出处实体的拍直接拒绝，不交给写手去圆。
  // 剩下的拍不足 4 个就放弃计划，宁可直写也不写一章新人物。
  if (outlineMode && ground) {
    beats = beats.filter((beat) => ungroundedEntities(beat, corpus).length === 0);
    if (beats.length < 4) return null;
  }
  // 单章配额：修复时保留第一拍，其余就地降级，不因为配额问题丢掉整份事件链。
  // 相邻章同为 险露 由 mainType 兜底处理，这里只保证「每章至多 1 拍」。
  let seenDanger = false;
  let seenLarge = false;
  let seenAction = false;
  for (const beat of beats) {
    if (beat.type === DANGER_TYPE) {
      if (seenDanger) beat.type = '转折';
      else seenDanger = true;
    }
    if (beat.scale === 'large') {
      if (seenLarge) beat.scale = 'small';
      else seenLarge = true;
    }
    if (beat.pressure === '动作') {
      if (seenAction) beat.pressure = '心理';
      else seenAction = true;
    }
  }
  // 关键抉择同样只保留第一拍：修复时不因为多标了一拍 critical 就整份作废，
  // 停不下来的抉择点等于没停——但事件链与其余字段必须原样保留。
  let seenCritical = false;
  for (const beat of beats) {
    if (!beat.critical) {
      beat.options = [];
      continue;
    }
    if (seenCritical) {
      beat.critical = false;
      beat.options = [];
    } else {
      seenCritical = true;
    }
  }
  beats.forEach((beat, index) => {
    beat.id = `B${index + 1}`;
  });

  // mainType 兜底：上一章已是 险露 时丢弃本章 mainType（保留节拍），
  // 与 P.8.1「重试一次仍非法则丢弃 mainType 但保留节拍」一致。
  let mainType = text(data.mainType);
  if (!allowedSet.has(mainType) || (mainType === DANGER_TYPE && previousMainType === DANGER_TYPE)) {
    const fallback = beats.find((beat) => beat.type !== DANGER_TYPE) || beats[0];
    mainType = fallback ? fallback.type : '过渡';
  }

  const { namedCast, namedPlaces } = resolveNamedEntities(data, beats, corpus, ground);

  return {
    planMode: outlineMode ? 'outline' : 'reference',
    chapterGoal: text(data.chapterGoal) || '（原计划缺章目标，按写作指令推进）',
    protagonistIntent: text(data.protagonistIntent) || '（原计划缺主角意图，按章目标推断）',
    obstacle: text(data.obstacle) || '（原计划缺主要阻碍）',
    cost: text(data.cost) || '（原计划缺代价）',
    hook: text(data.hook) || '（原计划缺钩子）',
    avoidRepeat: Array.isArray(data.avoidRepeat)
      ? data.avoidRepeat.map((x) => text(x)).filter(Boolean)
      : [],
    mainType,
    namedCast,
    namedPlaces,
    beats,
    shareMissing: [],
    functionCovered: [],
    functionMissing: [],
    functionReasonMissing: [],
    chainSource: outlineMode ? 'outline' : 'draft',
    salvaged: true,
  };
}

/**
 * 从章节大纲/作者指令里提取「必须依次发生的事件」原句。
 *
 * 考题与作者大纲常用「【必须依次发生的事件】\n1. …」这一段；
 * 规划器可能把这些事件概括进 goal，导致写手和覆盖自检都看不到原话。
 * 这里只做结构解析，不改写事件内容。
 */
function extractRequiredEvents(source) {
  const text = String(source || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return [];
  const match = text.match(
    /【\s*必须依次发生的事件\s*】([\s\S]*?)(?=\n\s*【[^】]+】|$)/
  );
  const block = match ? match[1] : text;
  const events = [];
  for (const line of block.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const numbered = trimmed.match(/^(?:\d+[.、)）]|[-*•])\s*(.+)$/);
    // 没有清单标题时，只收编号行，避免把整段大纲拆成几十条假事件。
    if (!numbered) {
      if (match && trimmed) events.push(trimmed);
      continue;
    }
    const event = numbered[1].trim();
    if (event) events.push(event);
  }
  return [...new Set(events)];
}

/**
 * 把必发事件挂到节拍上。
 *
 * 数量一致时按顺序一一对应；不一致时不硬猜哪条属于哪一拍，
 * 而是保留全量清单，由 formatBeatPlan 在表前统一列出。
 */
function attachRequiredEvents(plan, source) {
  if (!plan || !Array.isArray(plan.beats)) return plan;
  const events = extractRequiredEvents(source);
  if (!events.length) return plan;
  plan.requiredEvents = events;
  // 大纲可能已被作者删改：先清掉旧绑定，再按当前数量重新挂，
  // 否则拍数变化后，旧事件会留在已经不属于它的拍上。
  plan.beats.forEach((beat) => {
    if (beat) delete beat.requiredEvent;
  });
  if (events.length === plan.beats.length) {
    plan.beats.forEach((beat, index) => {
      if (beat) beat.requiredEvent = events[index];
    });
  }
  return plan;
}

/**
 * 把节拍表格式化成给写手看的硬约束块。
 *
 * 放在 system 末尾、技能清单之前（由 assembleContext 插入）。
 * 正文里不插任何节拍标记——对账交给自检，不让作者看到 B1/B2 的噪音。
 *
 * 写手看到的是「每一拍要写清哪几件事」，不是「每一拍要写多少字」：
 * 旧拍表里的段数、字数、份额、对白占比一律不进这块，也不进下面的 JSON——
 * 写手第一步就知道要交多少字，只会注水。
 *
 * @param {Object} plan validateBeatPlan 归一化后的 plan
 * @returns {string}
 */
function formatBeatPlan(plan) {
  if (!plan) return '';
  // 选项只在暂停面板里给作者看。写手拿到的是「已定」的那一项（由路由追加），
  // 这里若仍列出全部选项，模型会自己挑一个，作者的选择就白做了。
  // 旧拍表可能还带着篇幅字段（作者改过计划、或复用已落库的表）：一并剥掉。
  const beats = Array.isArray(plan.beats)
    ? plan.beats.map((beat) => {
        if (!beat || typeof beat !== 'object') return beat;
        const {
          options,
          paragraphs,
          wordShare,
          plannedShare,
          targetChars,
          targetParagraphs,
          ...rest
        } = beat;
        return rest;
      })
    : plan.beats;
  const namedCast = Array.isArray(plan.namedCast) ? plan.namedCast : [];
  const namedPlaces = Array.isArray(plan.namedPlaces) ? plan.namedPlaces : [];
  const namedLines = [];
  if (namedCast.length) {
    namedLines.push('## 本章具名人物（配角也要有名有姓，且要真的做事）');
    for (const row of namedCast) {
      namedLines.push(
        `- ${row.name}（${row.role || '身份未登记'}）${row.beat ? `在 ${row.beat} ` : ''}：${row.action}`
      );
    }
    namedLines.push('这些名字在本组写到其人时原样使用，不要改写成「一个年轻吏员」「同行的同伴」。');
  }
  if (namedPlaces.length) {
    namedLines.push('## 本章具名地点与官署（首次出现用全称）');
    for (const row of namedPlaces) {
      namedLines.push(`- ${row.name}（${row.kind === 'office' ? '官署' : '地点'}）${row.beat ? `：${row.beat}` : ''}`);
    }
    namedLines.push('地点与官署第一次出现要用上面这个全称，不要写「一座官署」「城里」「那边」。');
  }
  const eventLines = (Array.isArray(beats) ? beats : [])
    .filter((beat) => beat && beat.id)
    .map(
      (beat) =>
        `- ${beat.id}【${beat.type || '未标类型'}】` +
        EVENT_FIELDS.map((field) => `${field.label}：${beat[field.key] || '（未写）'}`).join('；')
    );
  return [
    '## 本章节拍表（硬约束，必须覆盖）',
    '按 B1→Bn 顺序推进；每拍至少改变一个变量；不得把两拍合并成一段总结；正文里不要写节拍编号。',
    ...(Array.isArray(plan.requiredEvents) && plan.requiredEvents.length
      ? [
          '## 必须真正发生的事件（只在对话里提到、转述或只写通报，不算发生）',
          ...plan.requiredEvents.map((event, index) => `${index + 1}. ${event}`),
          '数量与拍号一致时，这些事件已逐条写进对应拍的 requiredEvent；不一致时按顺序把它们落在最接近的拍，不得漏掉任何一条。',
        ]
      : []),
    '## 本章每一拍要写清的事（这四样写不清，这一拍就等于没写）',
    ...eventLines,
    '关键交锋要写成人物亲口说的直接引语，同一轮交流写进同一段，不要一句一引号；' +
      '背景、心理与判断用叙述、动作和停顿承载。',
    ...namedLines,
    JSON.stringify({ ...plan, beats }),
  ].join('\n');
}

/**
 * 证据核对前的归一化：只忽略空白。
 *
 * 模型抄原句时常把换行改成空格、多打一个空行；逐字比会把真证据判丢。
 * 除了空白之外不做任何宽松处理——标点、字词都要对得上。
 */
function normalizeEvidence(value) {
  return String(value || '').replace(/\s+/g, '');
}

/**
 * 章末最后一段是否在重复前文意象。
 *
 * 用二元组重合度判断：末段有 65% 以上的二元组已经在前文某段出现过，
 * 说明它主要在复述同一场景/比喻，而不是带来新信息。末段太短时不做机械判定，
 * 交给自检模型自己报 repeatedImagery。
 */
const ENDING_REPEAT_MIN_CHARS = 20;
const ENDING_REPEAT_SIMILARITY = 0.65;

function detectRepeatedEnding(body) {
  const paragraphs = String(body || '')
    .split(/\n+/)
    .map((row) => row.trim())
    .filter(Boolean);
  if (paragraphs.length < 2) return { repeated: false, index: -1 };
  const last = normalizeEvidence(paragraphs.pop());
  if (last.length < ENDING_REPEAT_MIN_CHARS) return { repeated: false, index: -1 };

  const bigrams = (value) => {
    const map = new Map();
    for (let i = 0; i < value.length - 1; i += 1) {
      const gram = value.slice(i, i + 2);
      map.set(gram, (map.get(gram) || 0) + 1);
    }
    return map;
  };
  const lastCounts = bigrams(last);
  for (let index = 0; index < paragraphs.length; index += 1) {
    const earlier = normalizeEvidence(paragraphs[index]);
    if (earlier.length < 8) continue;
    const earlierCounts = bigrams(earlier);
    let shared = 0;
    for (const [gram, count] of lastCounts) {
      const other = earlierCounts.get(gram) || 0;
      if (other) shared += Math.min(count, other);
    }
    if (shared / Math.max(1, last.length - 1) >= ENDING_REPEAT_SIMILARITY) {
      return { repeated: true, index };
    }
  }
  return { repeated: false, index: -1 };
}

/**
 * 校验自检结果。
 *
 * 以节拍表为准重新计算 missing：模型有时会给出自相矛盾的
 * covered / missing 列表，照抄会把已覆盖的拍报成缺拍，触发无意义重写。
 *
 * 证据必须真的出现在正文里（归一化空白后做包含判断）：
 * 只校验「evidence 非空」挡不住模型自己编一句原句——那样的 covered
 * 等于自评分，缺拍重写永远不会触发，作者看到的是全绿徽标和一篇没覆盖
 * 计划的稿子。正文拿不到时按未覆盖处理：宁可贵一点重写，不可放过。
 *
 * @param {Object|string} candidate 自检输出
 * @param {Object} plan 已校验的节拍表
 * @param {string} body 正文纯文本
 * @returns {Object|null} 合法返回覆盖报告，否则 null
 */
/**
 * 少数可以从正文客观核验的必发事件。
 * 模型容易把「允许进入」当成「已经进入」，或把「觉得不对」当成「认出逾制」。
 * 返回缺失原因；没有对应约束时返回空字符串。
 */
function requiredEventMissingReason(event, body) {
  const textEvent = String(event || '');
  const textBody = String(body || '');
  if (!textEvent) return '';
  if (/只许[^。；]*进前门洞/.test(textEvent)) {
    const entrySentences = textBody.split(/(?<=[。！？!?…\n])/);
    const entered = entrySentences.some((sentence) => {
      if (!/(?:走进|跨进|迈进|进入|挤进|踏入|进了|进门|进来|跨出门槛后又进|进门洞|跨进门洞)/.test(sentence)) {
        return false;
      }
      if (/(?:没有|没|并未|未曾|不曾|尚未|未|不许|不准|不得)[^。！？]{0,12}(?:走进|跨进|迈进|进入|挤进|踏入|进来|进门|进门洞)/.test(sentence)) {
        return false;
      }
      if (/(?:只许|允许|准许|许可)[^。！？]{0,8}(?:走进|跨进|迈进|进入|挤进|踏入|进来|进门|进门洞)/.test(sentence) &&
          !/(?:最终|终于|还是|随后|当即|直接|侧身|侧着身子|迈步|跨步)[^。！？]{0,8}(?:走进|跨进|迈进|进入|挤进|踏入|进来|进门)/.test(sentence)) {
        return false;
      }
      return /(?:门洞|门槛|门内|前门|侧门|门框)/.test(sentence) ||
        /(?:他|杜衡|那人|来人)(?:进门|进来)/.test(sentence) ||
        /(?:他|杜衡|那人|来人)[^。！？]{0,20}?(?:侧身|侧着身子|迈步|跨步|低头|弯腰|径直|缓缓|慢慢)[^。！？]{0,6}(?:进来|进门)/.test(sentence);
    });
    if (!entered) {
      return '只写了许可、开门缝或隔门问答，没有写到本人实际进入前门洞';
    }
  }
  if (/认出其中[「"]?逾制|认出[^。；]{0,12}逾制/.test(textEvent)) {
    const recognized = textBody.split(/(?<=[。！？!?…\n])/).some((sentence) => {
      const explicitOverdue = sentence.includes('逾制');
      const explicitWrongRank =
        /(?:用印|印式|印的位置|印压的位置|印在|形制|规制|边栏|边栏的宽窄|尺寸|样式)[^。！？]{0,28}(?:不在这处|不合|不对|不符|逾制|不是这个样子|非[^。！？]{0,10}该用|不是[^。！？]{0,10}该用|不是司空府[^。！？]{0,12}(?:发出来|常见|惯用)|与司空府[^。！？]{0,12}(?:旧传|旧样|常见样式)[^。！？]{0,8}(?:不同|不合)|宽出[^。！？]{0,8}一指)/.test(sentence) ||
        /他不是司空府的从事|不是司空府的从事|这个名目[^。！？]{0,16}(?:不该|不能|不敢)[^。！？]{0,6}称|官称[^。！？]{0,16}(?:不对|不合|有问题)/.test(sentence) ||
        /不是司空府[^。！？]{0,16}(?:该发出来|常见|惯用)[^。！？]{0,8}样式|不是司空府[^。！？]{0,12}的样式/.test(sentence) ||
        /(?:不是|并非)[^。！？]{0,16}(?:从事|小吏|这一等级)[^。！？]{0,12}(?:该用|能用|可用)/.test(sentence);
      if (!explicitOverdue && !explicitWrongRank) return false;
      if (/(?:没有|没|未|并未|不曾)[^。！？]{0,24}(?:指出|认出|看出|发现|认定|说出|点明|确认)[^。！？]{0,20}逾制|看不出[^。！？]{0,16}逾制|没有[^。！？]{0,8}逾制/.test(sentence)) {
        return false;
      }
      // “若在从事前头还压着别的官称，那就是逾制”只是提出假设，
      // 并未确认眼前实物确有该官称，不能算完成识别。
      if (/(?:^|[。！？；])[^。！？]{0,90}(?:若|若是|倘若|假使|假如|万一)[^。！？]{0,90}(?:就是|便是|则|那便是|那就是)?[^。！？]{0,12}(?:逾制|不合|不对)/.test(sentence) &&
          !/(?:眼前|这枚|这方|此传|他这|实物|的确|确实|分明|已然|已经)[^。！？]{0,36}(?:逾制|不合|不对|多了|压着|刻着|写着)/.test(sentence)) {
        return false;
      }
      // 「想说逾制又咽回去」「没有点破逾制」只是人物想到，并未完成识别。
      if (/(?:想说|本想说|没说|没有说|未说|不说|不敢说|不曾说|咽了回去|咽回去|没有点破|没有说破|未点破|未说破)/.test(sentence)) {
        return false;
      }
      return explicitWrongRank || /(?:就是|便是|属于|这是|那是|乃是|确是|认出|看出|指出|认定|逾制)/.test(sentence);
    });
    const rankEvidence = /从事[^。；]{0,30}二千石/.test(textBody);
    if (!recognized && !rankEvidence) {
      return '没有明确认出或指出符传印式逾制，只写了可疑或不像寻常物件';
    }
  }
  if (
    /言谈与验看符传中试探杜衡|验看符传[^。；]{0,20}试探/.test(textEvent) ||
    (/发现符传印色新、说辞有破绽/.test(textEvent) && /试探杜衡/.test(textEvent))
  ) {
    const paragraphs = textBody.split(/\n\s*\n/).map((row) => row.trim()).filter(Boolean);
    // 不再从第一次写簿子处截断：有些稿子先提一句「稍后记下」，现场验传仍在
    // 后文。只排除明确是写簿、念簿或向父亲复述的句子，避免拿事后记录冒充现场。
    const isRecordSentence = (sentence) =>
      /夜哨簿|哨簿|簿子|簿后/.test(sentence) &&
      /(?:写|记|录|添|念|读|复述|看过|翻到)/.test(sentence);
    const liveParagraphs = paragraphs.filter((paragraph) =>
      paragraph
        .split(/(?<=[。！？!?…])/)
        .filter((sentence) => !isRecordSentence(sentence))
        .join('')
        .trim()
    );
    const afterDuHeng = liveParagraphs.slice(
      Math.max(0, liveParagraphs.findIndex((paragraph) => /杜衡/.test(paragraph)))
    );
    const inspected = afterDuHeng.some((paragraph, index) =>
      /(?:司马朗|他)/.test(paragraph) &&
      /符传|木牍|帛卷|帛书|绢/.test(paragraph) &&
      /(?:接在手里|接过|接了|伸手接|拿过来|就着[^。；！？]{0,8}(?:灯|火光)|凑到[^。；！？]{0,8}(?:灯|光|眼前)|凑近[^。；！？]{0,8}(?:看|照)|翻看|翻开|翻到背面|翻过来看|仔细看|验看)/.test(paragraph) &&
      (/司马朗/.test(paragraph) || /司马朗/.test(afterDuHeng[index - 1] || ''))
    );
    const questioned = afterDuHeng.some((paragraph) =>
      /(?:司马朗[^。！？]{0,80}(?:问|道)|(?:又|再|追问|盘问|询问)[^。！？]{0,16}(?:获嘉|渡口|乡聚|县城|路程|几日|哪一日|守渡|井|桥)|“[^”」]*(?:获嘉|渡口|乡聚|县城|路程|几日|哪一日|守渡|井|桥)[^”」]*[？?]|[「][^」]*(?:获嘉|渡口|乡聚|县城|路程|几日|哪一日|守渡|井|桥)[^」]*[？?])/.test(
        paragraph
      ) &&
      /(?:获嘉|渡口|乡聚|县城|路程|几日|哪一日|守渡|井|桥)/.test(paragraph) &&
      (/[“「][^”」]{2,180}[”」]/.test(paragraph) ||
        /(?:追问|盘问|询问|又问|再问|问[^。！？]{0,12}(?:获嘉|渡口|乡聚|县城|路程|发传|哪一日|几日))/.test(paragraph))
    );
    const handledLive = inspected && questioned;
    if (!handledLive) {
      return '没有在现场接过并验看符传、通过言谈盘问发现说辞破绽；事后把“印色新”写进簿子或向父亲复述不能替代';
    }
  }
  if (/真正的司空府使者|真使者|无法置身事外的话/.test(textEvent)) {
    const paragraphs = String(body || '').split(/\n+/).map((row) => row.trim()).filter(Boolean);
    const arrivalIndex = paragraphs.findIndex((paragraph, index) => {
      const previous = paragraphs[index - 1] || '';
      const arrivalContext = `${previous}\n${paragraph}`;
      const hasEnvoy = /(?:真正的?司空府使者|司空府(?:的)?(?:使者|吏员|掾属|门下|遣我来)|使者|来使|吏员|郡城来人|奉钧命送书|乘传车[^。！？]{0,16}持节杖|持节杖|使君有言|司空府辟召|周谨|西曹掾|张固)/.test(paragraph) ||
        (/司空府令|奉司空府|司空府文书|司空传话/.test(arrivalContext) && /(?:那人|来人|骑|使者)/.test(arrivalContext));
      const hasArrival = /(?:到堡|到场|来到|到了|进了?堡|进了?侧门|进来|进门|下马|翻身下来|抵达|门外|堡外|门洞外|门槛前|走到门槛|栅外|底下是|垛口下|栅栏|车|坡道|三丈远|勒住马|勒住)/.test(arrivalContext);
      // 只有木刺、名刺、书信或文书被哨卒递进来，不等于使者本人到场。
      const onlyDocument = /(?:木刺|名刺|书信|文书|柬|简)[^。！？]{0,24}(?:递进来|送进来|呈进来|递到|呈上)/.test(paragraph) &&
        !/(?:使者|掾属|来使|吏员)[^。！？]{0,20}(?:下马|进门|到场|站在|立在|拱手|开口|说|问)/.test(paragraph);
      return hasEnvoy && hasArrival && !onlyDocument;
    });
    if (arrivalIndex < 0) {
      return '真正的司空府使者尚未到场，不能用杜衡或普通族人替代';
    }
    const tail = paragraphs.slice(arrivalIndex).join('\n');
    // “他说了一句话”“把话说完”只是叙述动作，没有具体信息，不能算完成事件。
    const concreteMessage =
      /(?:荐一人|举荐[^。！？]{0,16}(?:入府|出仕)|入府|请京兆出山|请[^。！？]{0,8}出山|出山|征辟|辟召|表态|追究|问罪|施粥|送水粟|吊下去的那瓢水|闭门|不开正门|调兵|随军听调|交出[^。！？]{0,12}(?:兵|部曲|坞堡)|坞堡的兵|从军|遣子|到郡城|往郡城|赴郡城|至郡城|到郡[^。！？]{0,12}(?:说明|说清|回话)|当面说清|质子|入朝|屯粮|屯兵|驻军|借道|粮草|出丁|助军|名姓上簿|以堡主名姓|征发丁口|征丁|供应大军|择一处堡|转输之所|选为[^。！？]{0,12}转输|军粮[^。！？]{0,12}转运|司空要的是|许都那边[^。！？]{0,16}知道|许都[^。！？]{0,12}已经知道|许都[^。！？]{0,20}等司马家[^。！？]{0,12}(?:回话|答复)|替谁守|站的哪一边|站在哪一边|给哪一边留门|哪一边留门|给朝廷一个准话|见了，还是没见|是见了，还是没见|择一头站|择一边站|输粮.{0,12}出兵|或输粮，或出兵|藏匿袁氏细作|藏匿[^。！？]{0,12}细作|以同罪论|即日赴许都|不得稽留|不能再坐在边上看|坐在边上看|只做个看客|不宜再闭门|不能再闭门|总要有个说法|据实录报|不好只做个看客|不能只做个看客|置身事外|站着看，还是选一边站|选一边站|闭门拒客|闭门不纳|打算报，还是不报|报，还是不报|报还是不报|对许都关上|门[^。！？]{0,12}关上)/.test(tail) &&
      !/(?:问司马氏一句话|带来一句[^。！？]{0,8}话|把话说完|说完便不再开口|说了一句[^。！？]{0,6}话)[^。！？]{0,40}(?:等待回话|等着回话)/.test(tail);
    if (!concreteMessage) {
      return '真使者虽到场，但没有写出让司马家无法置身事外的具体话语或要求，不能只用“说了一句话/把话说完”带过';
    }
  }
  return '';
}

function requiredEventAudit(plan, body, onlyIds = null) {
  const reasons = new Map();
  if (!plan || !Array.isArray(plan.beats)) return reasons;
  const topEvents = Array.isArray(plan.requiredEvents) ? plan.requiredEvents : [];
  // 最终审计面对改写和压缩后的整章。规划器可能把原题六拍拆成七拍，
  // 不能再按 plan.beats 的位置领取 topEvents，否则会把“进门洞”错配到
  // 第三拍，而真正的逾制、使者事件反而无人核验。原始必发事件逐条全查；
  // onlyIds 仅用于覆盖模型刚声明覆盖的拍，此时沿用下面的拍级映射。
  if ((!Array.isArray(onlyIds) || !onlyIds.length) && topEvents.length) {
    for (let index = 0; index < topEvents.length; index += 1) {
      const event = topEvents[index];
      const reason = requiredEventMissingReason(event, body);
      if (!reason) continue;
      const matchingBeat = plan.beats.find((beat) => {
        const text = [beat.requiredEvent, beat.goal, beat.function, beat.type].filter(Boolean).join('；');
        if (/只许他进前门洞/.test(event)) return /前门洞|只许.*进/.test(text);
        if (/言谈与验看符传中试探杜衡/.test(event)) return /验看符传|借着验看|验符|言谈.*试探|借验看|盘问/.test(text);
        if (/认出其中.*逾制/.test(event)) return /逾制/.test(text);
        if (/真正的司空府使者|让司马家无法置身事外/.test(event)) return /使者|随后而至|真使/.test(text);
        return false;
      });
      reasons.set(matchingBeat?.id || `E${index + 1}`, reason);
    }
    return reasons;
  }
  const claimedTopEvents = new Set();
  for (const beat of plan.beats) {
    if (Array.isArray(onlyIds) && !onlyIds.includes(beat.id)) continue;
    const beatText = [beat.requiredEvent, beat.goal, beat.function, beat.type].filter(Boolean).join('；');
    const needsLiveInspection = /验看符传|借着验看|验符|言谈.*试探/.test(beatText);
    // 最终审计面对的是改写后的整章：事件可能换拍或合并，只要全章真正发生，
    // 就不能因为不再位于原来的 beat 而误判缺失。
    const candidates = [];
    if (topEvents.length) {
      if (/前门洞|只许.*进/.test(beatText)) {
        candidates.push(...topEvents.filter((event) => /只许他进前门洞/.test(String(event))));
      }
      if (needsLiveInspection) {
        candidates.push(...topEvents.filter((event) => /言谈与验看符传中试探杜衡/.test(String(event))));
      }
      if (/逾制/.test(beatText)) {
        candidates.push(...topEvents.filter((event) => /认出其中.*逾制/.test(String(event))));
      }
    }
    if (beat.requiredEvent) candidates.push(beat.requiredEvent);
    if (!candidates.length && topEvents.length === plan.beats.length) {
      candidates.push(topEvents[plan.beats.indexOf(beat)]);
    }
    const event = candidates.find((candidate) => {
      if (!candidate) return false;
      if (topEvents.includes(candidate) && claimedTopEvents.has(candidate)) return false;
      return true;
    }) || '';
    if (event && topEvents.includes(event)) claimedTopEvents.add(event);
    const reason = event ? requiredEventMissingReason(event, body) : '';
    if (reason) reasons.set(beat.id, reason);
  }
  return reasons;
}

function validateCoverage(candidate, plan, body) {
  const data = typeof candidate === 'string' ? parseModelJson(candidate) : candidate;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!plan || !Array.isArray(plan.beats)) return null;

  const haystack = normalizeEvidence(body);
  const ids = plan.beats.map((b) => b.id);
  const toIds = (value, keyed) =>
    Array.isArray(value)
      ? value
          .map((x) => (keyed && x && typeof x === 'object' ? x.id : x))
          .map((x) => text(x))
          .filter((id) => ids.includes(id))
      : [];

  const weakIds = unique(toIds(data.weak, true));

  // covered 每项必须带 evidence：只有「覆盖了」三个字、没有原句，
  // 等于模型自己给自己打分，missing 会永远算不准。
  // 没有证据、或证据在正文里找不到的条目，一律按未覆盖处理，交给 missing 重算。
  const evidenceById = new Map();
  const claimed = [];
  for (const item of Array.isArray(data.covered) ? data.covered : []) {
    const id = text(item && typeof item === 'object' ? item.id : item);
    const evidence = text(item && typeof item === 'object' ? item.evidence : '');
    if (!ids.includes(id) || !evidence) continue;

    const probe = normalizeEvidence(evidence);
    if (!probe || !haystack.includes(probe)) continue;

    claimed.push(id);
    if (!evidenceById.has(id)) {
      evidenceById.set(id, Array.from(evidence).slice(0, MAX_EVIDENCE_CHARS).join(''));
    }
  }

  const covered = unique(claimed).filter((id) => !weakIds.includes(id));
  const evidence = covered.map((id) => ({ id, evidence: evidenceById.get(id) }));
  const deterministicMissing = requiredEventAudit(plan, body, covered);
  const finalCovered = covered.filter((id) => !deterministicMissing.has(id));
  const finalEvidence = evidence.filter((row) => finalCovered.includes(row.id));

  const modelMissing = unique(toIds(data.missing, false)).filter(
    (id) => !finalCovered.includes(id) && !weakIds.includes(id)
  );
  const missing = unique([
    ...ids.filter((id) => !finalCovered.includes(id) && !weakIds.includes(id)),
    ...modelMissing,
  ]);

  const weak = Array.isArray(data.weak)
    ? data.weak
        .filter((w) => w && ids.includes(text(w.id)))
        .map((w) => ({ id: text(w.id), reason: text(w.reason) }))
    : [];

  // 自检同时核对 avoidRepeat：规划器给出的「本章不要重演上一章的旧事件」
  // 不能只停在计划表里。违规片段随报告一起下发，作者能看到它被真的用上了。
  const repeatViolations = Array.isArray(data.repeatViolations)
    ? data.repeatViolations
        .map((x) => text(x))
        .filter(Boolean)
        .slice(0, 5)
    : [];
  const avoidRepeat = Array.isArray(plan.avoidRepeat) ? plan.avoidRepeat : [];
  // 章末自检：从「有没有钩子」改成「最后一段有没有新信息/未决决定，且不重复前文意象」。
  // 兼容旧自检输出：只给 hookPresent 时按 newInfo 处理。
  const endingRaw = data.ending && typeof data.ending === 'object' && !Array.isArray(data.ending)
    ? data.ending
    : null;
  const legacyHook = data.hookPresent === true;
  const newInfo = endingRaw ? endingRaw.newInfo === true : legacyHook;
  const unresolvedDecision = endingRaw ? endingRaw.unresolvedDecision === true : false;
  const repeated = detectRepeatedEnding(body);
  const repeatedImagery = (endingRaw ? endingRaw.repeatedImagery === true : false) || repeated.repeated;
  const endingPassed = (newInfo || unresolvedDecision) && !repeatedImagery;

  return {
    covered: finalCovered,
    missing,
    weak,
    evidence: finalEvidence,
    requiredEventMissingReasons: Object.fromEntries(deterministicMissing),
    hookPresent: endingPassed,
    ending: {
      newInfo,
      unresolvedDecision,
      repeatedImagery,
      repeatedWith: repeated.repeated ? repeated.index : -1,
      passed: endingPassed,
    },
    chapterGoalMet: data.chapterGoalMet === true,
    avoidRepeat,
    repeatViolations,
  };
}

/**
 * 生成缺拍重写指令。
 *
 * 明确列出缺哪几拍、每拍该写出什么变化，并要求重写全文——
 * 不让模型局部拼接，否则补丁段落和原稿的语气、人称一定对不上。
 *
 * @param {Object} plan
 * @param {{missing: string[], weak: Array}} coverage
 * @param {string[]} [mustReveal] 首次出场章仍缺的背景事实
 * @returns {string}
 */
function buildRewriteInstruction(plan, coverage, mustReveal = [], handover = {}) {
  const byId = new Map((plan && plan.beats ? plan.beats : []).map((b) => [b.id, b]));
  const lines = [
    `（覆盖自检结果：正文没有完整覆盖节拍表。缺失：${(coverage.missing || []).join('、') || '无'}。）`,
    '请重写全文，按 B1→Bn 顺序补足下面这些节拍，不要局部插入，不要解释：',
  ];

  // 重写是整组/全文重来，最容易把上一章写过的旧事件再讲一遍。
  const avoidRepeat = Array.isArray(plan && plan.avoidRepeat)
    ? plan.avoidRepeat.filter(Boolean)
    : [];
  if (avoidRepeat.length) {
    lines.push(
      `本章不要重演上一章已经写过的事件：${avoidRepeat.join('；')}。` +
        '这些事件只能一句话交代后果，不得换个说法再讲一遍。'
    );
  }

  const handoverBeat = handover && handover.handoverBeat ? `第 ${handover.handoverBeat} 拍` : '';
  const dupIds = (coverage && coverage.handoverDuplicated) || [];
  if (handoverBeat) {
    lines.push(
      `本章交付只发生一次，${handoverBeat} 完成；其余拍不要重复托付话或重复交割，` +
        '最多保留递、接、握住手这类预备动作。'
    );
  }
  if (dupIds.length) {
    lines.push(
      `以下拍已经重复交付，必须删掉完整形态，只保留预备动作：${dupIds.join('、')}。`
    );
  }
  const withholdIds = (handover && handover.mustWithholdIds) || [];
  for (const id of withholdIds) {
    lines.push(
      `- ${id}：本拍只写形制细节与人物反应，不写制度结论，不替读者解释；` +
        '删掉所有关于私辟/传诏/符传/逾制/该不该的判断句。'
    );
  }
  for (const conflict of (handover && handover.invariantConflicts) || []) {
    if (!conflict || !conflict.beatId) continue;
    lines.push(
      `- ${conflict.beatId}：${conflict.label}应写「${conflict.expected}」，正文写成了「${conflict.actual}」；` +
        '同一事实只保留一个数，改成 brief 不变项里的值。'
    );
  }

  for (const id of coverage.missing) {
    const beat = byId.get(id);
    if (!beat) continue;
    lines.push(
      `- ${id}：目标「${beat.goal}」，阻碍「${beat.obstacle}」，代价「${beat.cost}」，` +
        (beat.requiredEvent
          ? `其中【必须真正发生】「${beat.requiredEvent}」，不能只在对话里提到、由别人转述或只写通报；` +
            (coverage.requiredEventMissingReasons && coverage.requiredEventMissingReasons[id]
              ? `本次具体缺口：${coverage.requiredEventMissingReasons[id]}；`
              : '')
          : '') +
        `变量「${beat.delta.variable}」从「${beat.delta.from}」变为「${beat.delta.to}」，` +
        `结束时留下「${beat.endHook}」。`
    );
  }

  const weak = coverage.weak || [];
  for (const item of weak) {
    const beat = byId.get(item.id);
    if (!beat) continue;
    lines.push(
      `- ${item.id}（写了事件但没写出变化）：必须写出「${beat.delta.from}」到「${beat.delta.to}」的变化。`
    );
  }

  if (mustReveal.length) {
    lines.push(
      '同时必须交代以下背景事实（主角首次出场章，每项至少一句，写进对话或叙述，不得一句话带过）：'
    );
    for (const content of mustReveal) lines.push(`- ${content}`);
  }

  lines.push('保持已经合格的节拍，不要删掉它们。章末要留下 hook。');
  return lines.join('\n');
}

/**
 * 给作者看的编排徽标。没有问题时返回空串。
 *
 * @param {Object} params
 * @param {Object|null} params.coverage
 * @param {string} params.checkError
 * @param {boolean} params.rewrote
 * @param {boolean} params.rewriteFailed
 * @param {boolean} params.truncated
 * @returns {string}
 */
function beatBadge({ coverage, checkError, rewrote, rewriteFailed, truncated } = {}) {
  if (truncated) return '【编排自检：未自检（截断）】';
  if (checkError === 'time_budget') return '【编排自检：未自检（时间不足）】';
  // 重写本身成功了，但复核没跑成。此时手上的 missing 是重写前的旧报告，
  // 不能拿它冒充当前稿的结论，只能说复核未完成。
  if (checkError === 'recheck') return '【编排自检：已重写，复核未完成】';
  if (checkError || !coverage) return '【编排自检：未自检】';
  if (!coverage.missing.length) return '';
  if (rewriteFailed) {
    return `【编排自检：重写失败，保留第一版；缺 ${coverage.missing.join('、')}】`;
  }
  return rewrote
    ? `【编排自检：重写后仍缺 ${coverage.missing.join('、')}】`
    : `【编排自检：缺 ${coverage.missing.join('、')}】`;
}

/**
 * 给规划提示词追加类型可用性与单章配额。
 *
 * 险露 是阶段三扩展，只在历史悬疑模板启用时可用；非模板作品即使模型
 * 想「加一点紧张感」，也不能凭空多出一种类型。相邻章规则只带上一章
 * mainType，不额外查询上一章正文。
 */
function buildBeatTypeBlock({ allowedTypes = BEAT_TYPES, previousMainType = '' } = {}) {
  const lines = [
    '单拍可选字段：scale（small|medium|large，默认 small；一章 large 至多 1 拍）、' +
      'pressure（心理|对峙|误导|动作；一章 动作 至多 1 拍）。',
  ];
  if (allowedTypes.includes(DANGER_TYPE)) {
    lines.push(
      '本作品已启用历史悬疑模板：type 可用 险露（每章至多 1 拍）。' +
        '险露拍要让人物在险境中被迫暴露信息（被试探、说漏、错拿），不是单纯遇险。'
    );
  } else {
    lines.push(
      `本作品未启用历史悬疑模板：禁止使用 险露 类型，type 只能取 ${allowedTypes.join('|')}。`
    );
  }
  if (previousMainType === DANGER_TYPE) {
    lines.push('上一章 mainType=险露；相邻两章不得同为 险露，本章 mainType 不要再选 险露。');
  }
  return `\n\n${lines.join('\n')}`;
}

/**
 * 规划调用。
 *
 * 失败一律返回 plan=null，由路由降级直写——规划只是增强，
 * 不能因为它挂掉就让整轮起稿失败。
 *
 * @param {Object} params
 * @param {Object} params.provider
 * @param {string} params.systemPrompt 与写作共用的上下文快照
 * @param {string} params.instruction 作者本次的写作指令
 * @param {Object} [params.options] temperature/model/thinking/signal
 * @param {'outline'|'reference'} [params.planMode] 有本章大纲时按大纲拆拍；否则由 AI 起草事件链
 * @param {Object} [params.ground] 实体接地资料
 * @param {string[]} [params.allowedTypes] 本作品允许的节拍类型
 * @param {string} [params.previousMainType] 上一章 mainType
 * @returns {Promise<{plan: Object|null, raw: string, errors: string[], reason: string}>}
 */
async function generateBeatPlan({
  provider,
  systemPrompt,
  instruction,
  options = {},
  planMode = 'reference',
  ground = null,
  allowedTypes = BEAT_TYPES,
  previousMainType = '',
}) {
  const signal = options.signal || null;
  const outlineMode = planMode === 'outline';
  const prompt = outlineMode ? buildOutlinePlanPrompt() : buildPlanPrompt();
  const groundBlock = ground ? buildGroundBlock(ground) : '';
  const typeBlock = buildBeatTypeBlock({ allowedTypes, previousMainType });
  let lastRaw = '';
  let lastErrors = [];
  let lastUsage = null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal && signal.aborted) {
      return { plan: null, raw: lastRaw, errors: lastErrors, reason: 'timeout', usage: lastUsage };
    }

    const repairTail = outlineMode
      ? '按错误清单修正，必须保留本章大纲的事件与结果；只使用可用实体里的人名、物名、关键道具，' +
        '不得新增大纲没有的人物、证明、名额之类的东西；4–8 拍，每拍写清目标/阻碍/转折/代价与四件事。'
      : '请在保留可用节拍的前提下按错误清单修正：格式错误的拍就地改，' +
        '缺目标/阻碍/转折/代价或四件事的拍就地补齐；只输出完整的合格 JSON，不要解释，不要省略任何一拍。';

    const userContent = attempt === 0
      ? `请为这一章生成节拍表。选题：${instruction}`
      : `上一次输出不合格：${lastErrors.join('；')}。` +
        repairTail +
        (lastRaw ? `\n上一次输出：\n${lastRaw}` : '');

    try {
      const result = await provider.chat({
        messages: [
          { role: 'system', content: `${systemPrompt}\n\n---\n\n${prompt}${groundBlock}${typeBlock}` },
          { role: 'user', content: userContent },
        ],
        ...options,
        jsonOutput: true,
        // 实测：6 拍的完整节拍表约 1558 tokens；加上 functionReason、四件事、
        // 8 拍上限与具名人物/地点清单（6 人 + 4 地约 300–500），
        // 2600 会在末拍截断成非法 JSON（线上实测 completion 正好卡在 2600）。
        // 3600 曾在 7 拍、字段较完整时耗尽并留下未闭合 JSON；
        // 8 拍还带实体与选项，给完整结构留出余量。
        maxTokens: 5200,
      });

      lastRaw = String(result.content || '');
      lastUsage = result.usage || null;
      const check = validateBeatPlan(lastRaw, {
        mode: planMode,
        ground,
        allowedTypes,
        previousMainType,
      });
      if (check.ok) {
        return { plan: check.plan, raw: lastRaw, errors: [], reason: '', usage: lastUsage };
      }
      lastErrors = check.errors;
    } catch (err) {
      if (err.code === 'AI_TIMEOUT' || err.code === 'AI_ABORTED' || err.name === 'TimeoutError') {
        return {
          plan: null,
          raw: lastRaw,
          errors: lastErrors,
          reason: err.code === 'AI_ABORTED' ? 'aborted' : 'timeout',
          usage: lastUsage,
        };
      }
      return { plan: null, raw: lastRaw, errors: lastErrors, reason: 'error', usage: lastUsage };
    }
  }

  // R4：两次都不合格时按「最接近合法」的版本交付，不丢给写手直写。
  // 修复只夹边界与补占位，不猜剧情；缺功能拍/对手会在 plan_degraded 里写明。
  // 有大纲时，salvage 会再拒绝含无出处实体的拍，避免「父亲+证明」混进正文。
  const salvaged = salvageBeatPlan(lastRaw, {
    mode: planMode,
    ground,
    allowedTypes,
    previousMainType,
  });
  if (salvaged) {
    return { plan: salvaged, raw: lastRaw, errors: lastErrors, reason: 'salvaged', usage: lastUsage };
  }
  return { plan: null, raw: lastRaw, errors: lastErrors, reason: 'invalid', usage: lastUsage };
}

/**
 * 覆盖自检调用。失败返回 null，由路由按「未自检」交付。
 *
 * @param {Object} params
 * @param {Object} params.provider
 * @param {Object} params.plan
 * @param {string} params.body 正文纯文本
 * @param {Object} [params.options]
 * @returns {Promise<{coverage: Object|null, reason: string}>}
 */
async function checkBeatCoverage({ provider, plan, body, options = {} }) {
  if (!plan || !body || !body.trim()) return { coverage: null, reason: 'no_body' };

  try {
    const result = await provider.chat({
      messages: [
        { role: 'system', content: COVERAGE_PROMPT },
        {
          role: 'user',
          content: `《节拍表》\n${JSON.stringify(plan)}\n\n《正文》\n${body.slice(0, 20000)}`,
        },
      ],
      ...options,
      // 自检只需要判断，不需要发散。
      temperature: 0.2,
      jsonOutput: true,
      maxTokens: 800,
    });

    const coverage = validateCoverage(result.content, plan, body);
    return {
      coverage,
      reason: coverage ? '' : 'invalid',
      usage: result.usage || null,
    };
  } catch (err) {
    if (err.code === 'AI_TIMEOUT' || err.code === 'AI_ABORTED' || err.name === 'TimeoutError') {
      return { coverage: null, reason: 'timeout', usage: null };
    }
    return { coverage: null, reason: 'error', usage: null };
  }
}

/** 纯汉字计数：篇幅配比只看正文汉字，不含标点与空白。 */
function cjkCount(value) {
  return Array.from(String(value || '')).filter((ch) => /[\u4e00-\u9fff]/.test(ch)).length;
}

function shareParagraphRanges(beats, paragraphCount) {
  const weights = beats.map((beat) => Math.max(1, Number(beat.paragraphs) || 1));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const ranges = [];
  let from = 0;
  for (let i = 0; i < beats.length; i += 1) {
    const last = i === beats.length - 1;
    const to = last
      ? paragraphCount
      : Math.min(paragraphCount, Math.max(from, from + Math.round((weights[i] / totalWeight) * paragraphCount)));
    ranges.push([from, to]);
    from = to;
  }
  return ranges;
}

/**
 * 正文实际篇幅配比：逐拍量纯汉字，和目标 wordShare 比，超过 ±5pp 就记账。
 *
 * 只报告、不改写——配比是规划问题，重写逃不出一份本来就失衡的节拍表。
 *
 * @param {Object} plan 已校验节拍表
 * @param {string} body 正文
 * @param {number} [tolerance=5] 允许偏离的百分点
 * @returns {{applicable: boolean, total: number, beats: Array, outOfRange: string[],
 *           shareMissing: string[], reason?: string}}
 */
function checkWordShares(plan, body, tolerance = SHARE_TOLERANCE) {
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];
  const paragraphs = String(body || '')
    .split(/\n+/)
    .map((row) => row.trim())
    .filter(Boolean);
  if (!beats.length || !paragraphs.length) {
    return {
      applicable: false,
      total: 0,
      countTotal: 0,
      beats: [],
      // 旧版交付里有「按功能汇总」一栏；六类固定功能已删除，保留空数组，
      // 避免前端读到 undefined。
      roleShares: [],
      outOfRange: [],
      shareMissing: [],
    };
  }

  // 每拍的目标份额来自这份拍表自己（作者大纲或 AI 起草的事件链），
  // 不是范文的固定配比。两种规划模式都按同一口径记账：
  // 每拍字数与全章总字数是扩写判断的依据，不能因为没有六类功能就不算。
  const ranges = shareParagraphRanges(beats, paragraphs.length);
  const rows = [];
  const total = cjkCount(paragraphs.join(''));
  // 扩写闸门的「5000 字」是作者口径的 countWords（含标点），与 measure.py 一致；
  // total 是纯汉字，只用于拍份额。两者都返回，别混用。
  const countTotal = countWords(paragraphs.join('\n'));
  for (let i = 0; i < beats.length; i += 1) {
    const [from, to] = ranges[i];
    const chars = to > from ? cjkCount(paragraphs.slice(from, to).join('')) : 0;
    const share = total > 0 ? Math.round((chars / total) * 1000) / 10 : 0;
    const target = Number(beats[i].wordShare);
    const hasTarget = Number.isFinite(target);
    rows.push({
      id: beats[i].id,
      function: text(beats[i].function),
      label: text(beats[i].function),
      target: hasTarget ? target : null,
      range: hasTarget ? [Math.round((target - tolerance) * 10) / 10, Math.round((target + tolerance) * 10) / 10] : null,
      share,
      delta: hasTarget ? Math.round((share - target) * 10) / 10 : null,
      hit: hasTarget ? Math.abs(share - target) <= tolerance : false,
      chars,
    });
  }

  const outOfRange = rows
    .filter((row) => row.target !== null && Math.abs(row.delta) > tolerance)
    .map((row) => row.id);
  return {
    applicable: true,
    total,
    countTotal,
    beats: rows,
    roleShares: [],
    outOfRange,
    shareMissing: [],
  };
}

module.exports = {
  BEAT_TYPES,
  MAX_FUNCTION_LABEL,
  DELTA_VARIABLES,
  EVENT_FIELDS,
  DANGER_TYPE,
  DECISION_TYPE,
  PAUSE_OPTION_MIN,
  PAUSE_OPTION_MAX,
  SCALE_VALUES,
  PRESSURE_VALUES,
  SHARE_TOLERANCE,
  buildPlanPrompt,
  buildOutlinePlanPrompt,
  PLAN_PROMPT,
  OUTLINE_PLAN_PROMPT,
  COVERAGE_PROMPT,
  validateBeatPlan,
  salvageBeatPlan,
  checkWordShares,
  validateCoverage,
  requiredEventMissingReason,
  requiredEventAudit,
  extractRequiredEvents,
  attachRequiredEvents,
  formatBeatPlan,
  buildRewriteInstruction,
  beatBadge,
  generateBeatPlan,
  checkBeatCoverage,
  groundCorpus,
  namedGrounded,
};
