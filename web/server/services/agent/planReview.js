'use strict';

/**
 * 动笔前的计划评审。
 *
 * 位置在「分场 brief + 节拍表」之后、「分段起稿」之前：
 * 正文还没写，改计划是改几句目标；写完再改是推翻几千字。
 *
 * 回答五个问题（与写后自审的判据同源，见 qualityReview.RULE_DEFS）：
 *   1. conflict   这一章有没有真正的冲突；
 *   2. cost       选择有没有代价；
 *   3. motivation 人物动机成不成立；
 *   4. infoPacing 信息释放有没有节奏；
 *   5. hook       章末钩子是否具体。
 *
 * 分工：
 *   - 能在本地证伪的（有没有写阻碍/代价、章末钩子是否为空、待交代信息是否
 *     全挤在前两拍）走规则，不花模型调用；
 *   - 语义判断走模型，提示词独立于写手提示词，只读计划不读正文；
 *   - 模型给的证据必须能在计划里逐字命中，否则整条丢弃——与写后自审同一条
 *     纪律：不信任模型自己报的拍号，按证据在计划里的位置重新定位。
 *
 * 本模块不碰数据库、不认识 Express；路由负责装配上下文、发事件与暂停。
 */

const { parseModelJson } = require('./parse');
const { RULE_DEFS } = require('./qualityReview');

/**
 * 评审维度。
 *
 * 前五项沿用原来的冲突/代价/动机/信息节奏/钩子；
 * 后四项是 v1.1 加的结构硬检查（主旨 / Lead / Objective / Conflict 升级），
 * Knockout 只作提醒，不参与能否开写的判定。
 * rule 指向写后自审里的同源判据，提示词直接复用它的描述。
 */
const DIMENSIONS = [
  {
    id: 'conflict',
    name: '这一章有没有真正的冲突',
    rule: 'beatDelta',
    ask: '每一拍是否都有具体的阻碍（谁/什么在拦），并且冲突由人物之间的对抗推动，而不是只有心情与环境描写。',
  },
  {
    id: 'cost',
    name: '选择有没有代价',
    rule: 'beatDelta',
    ask: '人物每做一次选择（尤其是「决定」拍），是否付出可指认的代价（失去物、失去关系、失去退路），而不是两头都占。',
  },
  {
    id: 'motivation',
    name: '人物动机成不成立',
    rule: '',
    ask: '人物的行动是否能由人物卡的三组变量（生理/社会/心理）与当前处境推出来；是否出现「作者需要他这么做」而不是「他只能这么做」。',
  },
  {
    id: 'infoPacing',
    name: '信息释放有没有节奏',
    rule: 'infoEscalation',
    ask: '必须交代的信息是否分散到不同拍、逐级放大；是否把底牌集中在前两拍一次说完，或把该隐瞒的事提前解释掉。',
  },
  {
    id: 'hook',
    name: '章末钩子是否具体',
    rule: 'chapterHook',
    ask: '最后一拍结束时是否留下一个具体、未解决的问题或未完成的动作，读者能说出「接下来要看什么」。',
  },
  {
    id: 'premise',
    name: '主旨能否一句话说清且有张力',
    rule: 'singleEvent',
    ask: '能否用一句话说出这一章的主旨（谁想要什么、被什么挡住、结果如何），并且这句话本身有张力；只能说出「发生了很多事」或主旨平淡无对抗的判 fail。',
  },
  {
    id: 'lead',
    name: 'Lead 是否有缺失',
    rule: 'motivation',
    ask: '主角是否明确（是谁、处在什么处境），主角的意图是否具体到能写成动作；缺主角或缺意图的判 fail。',
  },
  {
    id: 'objective',
    name: 'Objective 是否明确',
    rule: 'beatDelta',
    ask: '这一章的目标是否明确、可判定成败（拿到什么、阻止什么、救下谁）；目标含糊到无法判断这一章有没有完成的判 fail。',
  },
  {
    id: 'escalation',
    name: 'Conflict 是否至少三层升级',
    rule: 'infoEscalation',
    ask: '阻碍是否逐层升级（至少三层，后一层比前一层更难、更近或代价更大）；只有一层阻碍反复出现，或升级顺序倒挂的判 fail。',
  },
  {
    id: 'knockout',
    name: 'Knockout 是否有分量（只提醒）',
    rule: '',
    ask: '章末的结局或最坏结果是否有分量（失去什么、留下什么）；这一项只作提醒，不参与能否开写的判定。',
  },
];

/**
 * 维度级严重度上限。
 *
 * Knockout 按产品约定只提醒：它影响回味，不影响这一章能不能写。
 */
const DIMENSION_SEVERITY_CAP = Object.freeze({
  knockout: 'warn',
});

/** 空钩子话术：出现即判计划不合格（与 beatPlan 同一份黑名单口径）。 */
const EMPTY_HOOKS = ['且听下回分解', '欲知后事', '下回分解'];

/**
 * 规划器补位用的占位文案。
 *
 * 拍表结构校验失败时会按「最接近合法」的版本补上这些句子（R4）。
 * 它们不是作者或模型真的写了阻碍/代价，判定时要按「缺」处理，
 * 但不能因此判 block——那是一份已知降级的计划，路由已经记了 plan_salvaged。
 */
const PLACEHOLDER_RE = /原计划缺|按现有情境补写|按事件结果补写|按现有事件补写|按下一拍推进|按原文补写/;

/** 有对抗意味的拍类型：全章一拍都没有，说明这一章只是交代。 */
const CONFLICT_TYPES = new Set(['冲突', '转折', '决定']);

/** 单条发现的 id 规则：规则层与模型层分开，前端据此区分来源。 */
const SOURCE_RULE = 'rule';
const SOURCE_MODEL = 'model';

function text(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/** 有效内容：非空、且不是规划器补位的占位句。 */
function meaningful(value) {
  const str = text(value);
  if (!str) return '';
  if (PLACEHOLDER_RE.test(str)) return '';
  return str;
}

function dimensionOf(id) {
  return DIMENSIONS.find((item) => item.id === id) || null;
}

/**
 * 单拍的文本块：模型给证据时按块定位拍号。
 *
 * 一行一拍，字段顺序固定；模型摘句时通常就摘这里的原话。
 */
function beatBlock(beat) {
  const delta = beat && beat.delta && typeof beat.delta === 'object' ? beat.delta : {};
  const parts = [
    `[${text(beat && beat.type) || '未标类型'}]`,
    `目标：${text(beat && beat.goal)}`,
    `阻碍：${text(beat && beat.obstacle)}`,
    `代价：${text(beat && beat.cost)}`,
    `改变：${text(delta.variable)} ${text(delta.from)}→${text(delta.to)}`,
    `信息增量：${text(beat && beat.infoGain)}`,
    `钩子：${text(beat && beat.endHook)}`,
  ];
  return `${text(beat && beat.id)} ${parts.join(' / ')}`;
}

/**
 * 评审提示词里的计划全文。
 *
 * 只给计划本身（目标/阻碍/代价/改变/信息增量/钩子），不给正文：
 * 正文还没写，评审要看的是「这一章打算怎么发生」。
 *
 * @param {Object} plan 节拍表
 * @returns {string}
 */
function formatPlanForReview(plan) {
  if (!plan || !Array.isArray(plan.beats)) return '（没有可评审的计划）';
  const head = [
    `本章目标：${text(plan.chapterGoal) || '（未写）'}`,
    `主角意图：${text(plan.protagonistIntent) || '（未写）'}`,
    `主要阻碍：${text(plan.obstacle) || '（未写）'}`,
    `代价：${text(plan.cost) || '（未写）'}`,
    `章末钩子：${text(plan.hook) || '（未写）'}`,
  ];
  const beats = plan.beats.map((beat, index) => {
    const id = text(beat && beat.id) || `B${index + 1}`;
    return beatBlock({ ...(beat || {}), id });
  });
  return [...head, '', '节拍：', ...beats].join('\n');
}

/** 分场 brief 里与评审相关的硬项：必须发生/必须隐瞒/必须交代。 */
function formatBriefForReview(brief) {
  const items = brief && Array.isArray(brief.items) ? brief.items : [];
  if (!items.length) return '（本章没有分场清单）';
  const KINDS = {
    loss: '必须失去/交出',
    mustPresent: '必须到场',
    mustWithhold: '必须隐瞒',
    mustReveal: '必须交代',
    evidence: '物证',
    opponent: '外部对手',
    onstage: '当面戏',
  };
  const lines = items.map((item) => {
    const kind = KINDS[item.kind] || item.kind || '条目';
    const where = item.revealAt ? `（最早 ${item.revealAt} 交代）` : '';
    return `- [${kind}]${where} ${text(item.text)}`;
  });
  const invariants = Array.isArray(brief && brief.invariants) ? brief.invariants : [];
  if (invariants.length) {
    lines.push('全章不变项：');
    for (const item of invariants) {
      lines.push(`- ${text(item.key)}：${text(item.value)}`);
    }
  }
  return lines.join('\n');
}

/**
 * 从已装配好的上下文里取评审要用的几段。
 *
 * 不另起一套查询：assembleContext 已经把人物卡、设定卡、前几章摘要与
 * 上一章落点拼进了 system，这里只按标题切出来，避免把写手提示词、
 * 文风基线与正文一起塞进评审请求。
 *
 * @param {string} systemText assembleContext 的 messages[0].content
 * @param {number} [maxChars] 总长度上限，超出按段截断
 * @returns {string}
 */
/**
 * 要取出来的上下文段。
 *
 * 用整段标题或明确的标题前缀匹配，不能拿 `## 当前章节` 去 startsWith —
 * 那会把 `## 当前章节正文` 一起带进来，正文就混进了「只审计划」的评审。
 */
const CONTEXT_HEADINGS = [
  /^## 作品信息$/,
  /^## 当前章节$/,
  /^## 人物设定$/,
  /^## 世界观设定$/,
  /^## 前几章摘要/,
  /^## 上一章结尾/,
];

function pickContext(systemText, maxChars = 5000) {
  const source = String(systemText || '');
  if (!source.trim()) return '（没有可用的作品上下文）';

  const kept = [];
  let current = null;
  for (const line of source.split('\n')) {
    if (line.startsWith('## ')) {
      current = CONTEXT_HEADINGS.some((pattern) => pattern.test(line))
        ? { heading: line, lines: [] }
        : null;
      if (current) kept.push(current);
      continue;
    }
    if (current) current.lines.push(line);
  }

  const textOut = kept
    .map((section) => [section.heading, ...section.lines].join('\n').trim())
    .filter(Boolean)
    .join('\n\n');

  if (!textOut) return '（没有可用的作品上下文）';
  if (textOut.length <= maxChars) return textOut;

  // 超长时保留每一段的开头：人物卡/设定的前几行是身份与关系，
  // 上一章结尾的开头是落点，都比末尾的注释重要。
  const perSection = Math.max(300, Math.floor(maxChars / Math.max(1, kept.length)));
  return kept
    .map((section) => {
      const block = [section.heading, ...section.lines].join('\n').trim();
      if (block.length <= perSection) return block;
      return `${block.slice(0, perSection)}\n（以下省略）`;
    })
    .join('\n\n')
    .slice(0, maxChars + 200);
}

/**
 * 规则层：只判本地可证伪的硬伤。
 *
 * 这里刻意不判「冲突够不够强」「动机合不合理」——那是语义判断，
 * 规则判不准只会制造误报。规则只负责三件事：
 *   1. 整份计划有没有写阻碍、有没有写代价（全都没有就是硬伤）；
 *   2. 章末钩子是否为空 / 空钩话术；
 *   3. 必须交代的信息有没有标注释放位置、是否全挤在前两拍。
 *
 * @param {{plan?: Object, brief?: Object}} params
 * @returns {Array} findings
 */
function evaluateDeterministic({ plan, brief } = {}) {
  const findings = [];
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];

  const push = (finding) => findings.push(finding);

  if (!beats.length) {
    push({
      id: 'conflict.empty',
      dimension: 'conflict',
      severity: 'block',
      beatId: '',
      detail: '这份计划没有任何一拍，写手无从下笔。',
      evidence: '',
      suggestion: '重新规划出 4–8 拍，逐拍写清目标、阻碍与代价。',
      source: SOURCE_RULE,
    });
    return findings;
  }

  // ---- 结构硬检查：Lead / Objective ----
  // 主角意图与章目标都是计划里的显式字段；缺了就是计划本身没有主心骨，
  // 不是「模型判不准」的语义问题，规则层直接拦。
  if (!meaningful(plan && plan.protagonistIntent)) {
    push({
      id: 'lead.missing',
      dimension: 'lead',
      severity: 'block',
      beatId: '',
      detail: '计划没有写主角的意图（Lead）：这一章是谁、他此刻要做什么，读者无从跟起。',
      evidence: '',
      suggestion: '补一句「谁、在什么处境下、要做什么」，让每一拍都能挂在这个意图上。',
      source: SOURCE_RULE,
    });
  }
  if (!meaningful(plan && plan.chapterGoal)) {
    push({
      id: 'objective.missing',
      dimension: 'objective',
      severity: 'block',
      beatId: '',
      detail: '计划没有写本章目标（Objective）：这一章要拿到什么、阻止什么，无法判断写完没有。',
      evidence: '',
      suggestion: '把本章目标写成一件可判定成败的事（拿到某物、救下某人、挡住某一步）。',
      source: SOURCE_RULE,
    });
  }

  // ---- 冲突：全章一拍阻碍都没有 ----
  const withObstacle = beats.filter((beat) => meaningful(beat && beat.obstacle));
  if (!withObstacle.length) {
    push({
      id: 'conflict.noObstacle',
      dimension: 'conflict',
      severity: 'block',
      beatId: '',
      detail: '全章没有任何一拍写了阻碍，人物只是在推进事情，没有对抗。',
      evidence: beats.map((beat) => text(beat && beat.id)).filter(Boolean).join('、'),
      suggestion: '至少给开场与转折两拍写清「谁/什么在拦，用什么方式拦」。',
      source: SOURCE_RULE,
    });
  } else if (!beats.some((beat) => CONFLICT_TYPES.has(text(beat && beat.type)))) {
    push({
      id: 'conflict.noTurn',
      dimension: 'conflict',
      severity: 'warn',
      beatId: '',
      detail: '有阻碍，但没有一拍是冲突/转折/决定：这一章更像交代而不是事件。',
      evidence: beats.map((beat) => text(beat && beat.type)).filter(Boolean).join('、'),
      suggestion: '把最关键的对抗写成「转折」或「决定」拍，让处境真的变一次。',
      source: SOURCE_RULE,
    });
  }

  // ---- 冲突升级：至少三层不同的阻碍 ----
  // 同一句阻碍反复出现说明这一章的对抗是平的；但「是不是升级」终究要读语义，
  // 本地只给提醒，真正的硬判定交给模型（escalation 维度判 fail 才阻断）。
  const obstacles = [
    ...new Set(withObstacle.map((beat) => meaningful(beat && beat.obstacle)).filter(Boolean)),
  ];
  if (obstacles.length && obstacles.length < 3) {
    push({
      id: 'escalation.layers',
      dimension: 'escalation',
      severity: 'warn',
      beatId: '',
      detail: `全章只有 ${obstacles.length} 层不同的阻碍，冲突可能没有逐层升级。`,
      evidence: obstacles.join('；'),
      suggestion: '把阻碍写成至少三层：第一层挡住、第二层逼近、第三层逼出代价更大的选择。',
      source: SOURCE_RULE,
    });
  }

  // ---- 代价：全章一拍代价都没有 ----
  const withCost = beats.filter((beat) => meaningful(beat && beat.cost));
  if (!withCost.length) {
    push({
      id: 'cost.none',
      dimension: 'cost',
      severity: 'block',
      beatId: '',
      detail: '全章每一拍都没写代价：人物不需要放弃任何东西，选择就不成立。',
      evidence: beats.map((beat) => text(beat && beat.id)).filter(Boolean).join('、'),
      suggestion: '每一拍至少写一项具体损失（丢物、失关系、断退路），决定拍必须写清代价。',
      source: SOURCE_RULE,
    });
  } else {
    const decisionBeats = beats.filter(
      (beat) => text(beat && beat.type) === '决定' || beat.critical === true
    );
    const bare = decisionBeats.filter((beat) => !meaningful(beat && beat.cost));
    if (bare.length) {
      push({
        id: 'cost.decision',
        dimension: 'cost',
        severity: 'block',
        beatId: text(bare[0].id),
        detail: `第 ${text(bare[0].id)} 拍是关键选择，但没有写代价。`,
        evidence: text(bare[0].goal),
        suggestion: '把这一选择要放弃的东西写进计划：失去什么、得罪谁、断了哪条退路。',
        source: SOURCE_RULE,
      });
    }
    if (withCost.length * 2 < beats.length) {
      push({
        id: 'cost.most',
        dimension: 'cost',
        severity: 'warn',
        beatId: '',
        detail: `过半拍（${beats.length - withCost.length}/${beats.length}）没有写代价。`,
        evidence: '',
        suggestion: '给每拍补一句「人物为此失去了什么」，空着的那几拍最容易写成流水账。',
        source: SOURCE_RULE,
      });
    }
  }

  // ---- 章末钩子 ----
  const last = beats[beats.length - 1] || {};
  const hook = text(last.endHook);
  if (!hook) {
    push({
      id: 'hook.empty',
      dimension: 'hook',
      severity: 'block',
      beatId: text(last.id),
      detail: '最后一拍没有写结束时留下的钩子，这一章会自然收尾，读者没有理由往下翻。',
      evidence: text(last.goal),
      suggestion: '在最后一拍结尾留一个具体未解决的动作或问题（谁还没回答、什么东西刚出现）。',
      source: SOURCE_RULE,
    });
  } else if (EMPTY_HOOKS.some((word) => hook.includes(word))) {
    push({
      id: 'hook.cliche',
      dimension: 'hook',
      severity: 'block',
      beatId: text(last.id),
      detail: '章末钩子是「且听下回分解」这类空话，没有具体问题。',
      evidence: hook,
      suggestion: '把空话换成具体动作或未答的问题。',
      source: SOURCE_RULE,
    });
  } else if (hook.length < 8) {
    push({
      id: 'hook.short',
      dimension: 'hook',
      severity: 'warn',
      beatId: text(last.id),
      detail: '章末钩子过短，信息量不足以让人接着看。',
      evidence: hook,
      suggestion: '补上一件具体的物、一个动作或一句没答完的话。',
      source: SOURCE_RULE,
    });
  }

  // ---- 信息释放节奏：只对分场清单里的 mustReveal 判 ----
  const revealItems =
    brief && Array.isArray(brief.items)
      ? brief.items.filter((item) => item && item.kind === 'mustReveal')
      : [];
  if (revealItems.length) {
    const unplaced = revealItems.filter((item) => !text(item.revealAt));
    if (unplaced.length) {
      push({
        id: 'infoPacing.unplaced',
        dimension: 'infoPacing',
        severity: 'warn',
        beatId: '',
        detail: `有 ${unplaced.length} 条待交代信息没有标注最早交代的拍号，无法核对释放节奏。`,
        evidence: unplaced.map((item) => text(item.text)).slice(0, 3).join('；'),
        suggestion: '给每条 mustReveal 写 revealAt（如 B3），底牌不要都放在前两拍。',
        source: SOURCE_RULE,
      });
    }
    const early = revealItems.filter((item) => {
      const match = /B(\d+)/i.exec(text(item.revealAt));
      return match && Number(match[1]) <= 2;
    });
    if (early.length >= 2 && early.length === revealItems.length) {
      push({
        id: 'infoPacing.frontLoaded',
        dimension: 'infoPacing',
        severity: 'warn',
        beatId: '',
        detail: `本轮要交代的 ${early.length} 条信息全部安排在前两拍，后面没有新的信息可以放大。`,
        evidence: early.map((item) => text(item.text)).slice(0, 3).join('；'),
        suggestion: '把其中一两条推到中后段，让信息逐级放大而不是一次说完。',
        source: SOURCE_RULE,
      });
    }
  }

  return findings;
}

/** 评审提示词：独立于写手提示词，只读计划。 */
const PLAN_REVIEW_PROMPT = `你是长篇小说「动笔前」的章节计划评审员。正文还没写，你评审的是这一章的节拍表。

只做一件事：判断这份计划能不能支撑一章好小说。不要写正文，不要改写计划，不要评价文笔。

九个维度（前八项决定能不能开写，第九项只提醒）：
1. conflict「这一章有没有真正的冲突」：每一拍是否都有具体的阻碍（谁/什么在拦）；
   只有环境描写、心情描写、议论而没有对抗的，判 fail。全章至少一拍必须是有在场对手的当面戏，
   且这一拍的 delta.from→to 要写出局面变化；只有内心独白或转述的判 fail。
2. cost「选择有没有代价」：人物每做一次选择，尤其是「决定」拍，是否付出可指认的代价
   （失去物、失去关系、失去退路）；两头都占、没有损失的，判 fail。
3. motivation「人物动机成不成立」：人物的行动能否从人物卡的身份、关系与当前处境推出来；
   出现「作者需要他这么做」而不是「他只能这么做」时判 fail。
4. infoPacing「信息释放有没有节奏」：必须交代的信息是否分散到不同拍、逐级放大；
   底牌全挤在前两拍，或计划里就写明要提前解释悬念的，判 fail。
5. hook「章末钩子是否具体」：最后一拍结束时是否留下具体、未解决的问题或未完成的动作；
   只有感慨、总结、空泛悬念的，判 fail。
6. premise「主旨能否一句话说清且有张力」：能否用一句话说出这一章的主旨（谁想要什么、
   被什么挡住、结果如何），并且这句话本身有张力；只能说出「发生了很多事」、
   或主旨平淡没有对抗的，判 fail。
7. lead「Lead 是否有缺失」：主角是否明确（是谁、什么处境），主角的意图是否具体到能写成动作；
   缺主角或缺意图的判 fail。
8. objective「Objective 是否明确」：这一章的目标是否明确、可判定成败
   （拿到什么、阻止什么、救下谁）；目标含糊到无法判断写完没有的判 fail。
9. escalation「Conflict 是否至少三层升级」：阻碍是否逐层升级（至少三层，后一层比前一层
   更难、更近或代价更大）；只有一层阻碍反复出现，或升级顺序倒挂的判 fail。
10. knockout「Knockout 是否有分量」：章末的结局或最坏结果是否有分量（失去什么、留下什么）。
    这一项只作提醒，即使判 fail 也不会拦住写作。

输入包括：作品与本章上下文（作品信息、本章大纲、人物卡、设定卡、前几章摘要、上一章结尾）、
分场清单（必须发生/必须隐瞒/必须交代）、节拍表。只根据这些输入判断，不要补充记忆里的史实。

判定要求：
- 每个维度都要给一条 verdict，取值只能是 pass、fail、uncertain。
- 只有 fail 必须给 beatId 与 evidence；beatId 是要改的那一拍（如 B3），
  evidence 必须是计划里一字不差的连续片段（摘「目标/阻碍/代价/信息增量/钩子」里的原话）。
- 找不到能支撑 fail 的计划原文时填 uncertain，不要编造证据。
- premise / lead / objective 是整章层面的判断，beatId 可以留空，但 evidence 仍要给计划原文。
- detail 用一句话说清问题，suggestion 用一句话说清怎么改。
- 只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释。

输出格式：
{"findings":[{"dimension":"conflict|cost|motivation|infoPacing|hook|premise|lead|objective|escalation|knockout","verdict":"pass|fail|uncertain","beatId":"B3","evidence":"计划里的逐字片段","detail":"问题是什么","suggestion":"怎么改"}]}`;

function buildReviewPrompt({ plan, brief, context } = {}) {
  return [
    PLAN_REVIEW_PROMPT,
    '',
    '---',
    '',
    '## 作品与本章上下文（人物卡、设定卡、上一章摘要）',
    String(context || '（没有可用的作品上下文）'),
    '',
    '## 分场清单（本章必须出现的动作与必须隐瞒的信息）',
    formatBriefForReview(brief),
    '',
    '## 待评审的节拍表',
    formatPlanForReview(plan),
  ].join('\n');
}

/**
 * 把模型判定收成统一结构。
 *
 * 与写后自审同一条纪律：证据必须逐字出现在计划里，否则整条丢弃；
 * 拍号不由模型说了算，按证据落在哪一拍重新定位。
 *
 * @param {*} raw 模型原文
 * @param {{plan?: Object}} params
 * @returns {{findings: Array, dropped: number, unassessed: Array<string>}}
 */
function normalizeModelReview(raw, { plan } = {}) {
  const parsed = typeof raw === 'string' ? parseModelJson(raw) : raw;
  const items = parsed && Array.isArray(parsed.findings) ? parsed.findings : [];
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];
  const blocks = beats.map((beat, index) => {
    const id = text(beat && beat.id) || `B${index + 1}`;
    return { id, text: beatBlock({ ...(beat || {}), id }) };
  });
  const wholePlan = formatPlanForReview(plan);

  const findings = [];
  // 两个集合分开记：assessed 记「哪些维度模型给了判定」，dedupe 记「哪条意见已经收过」。
  const assessed = new Set();
  const dedupe = new Set();
  let dropped = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const dimension = dimensionOf(text(item.dimension));
    if (!dimension) continue;
    const verdict = text(item.verdict);
    if (verdict === 'pass') {
      assessed.add(dimension.id);
      continue;
    }
    if (verdict !== 'fail' && verdict !== 'uncertain') continue;

    const evidence = text(item.evidence);
    const declaredId = text(item.beatId);
    const hasDeclared = blocks.some((block) => block.id === declaredId);
    // 证据必须能在计划里逐字命中：命中不了就不认，宁可少报也不报假。
    const verified = Boolean(evidence) && wholePlan.includes(evidence);
    if (verdict === 'fail' && !verified) {
      dropped += 1;
      continue;
    }
    // 拍号按证据定位：模型给的拍号只在证据对不上时才拿来兜底。
    const hit = verified ? blocks.find((block) => block.text.includes(evidence)) : null;
    const beatId = hit ? hit.id : hasDeclared ? declaredId : '';

    assessed.add(dimension.id);
    const key = `${dimension.id}::${beatId}::${evidence}`;
    if (dedupe.has(key)) continue;
    dedupe.add(key);

    findings.push({
      id: `${dimension.id}.model`,
      dimension: dimension.id,
      severity:
        verdict === 'fail'
          ? DIMENSION_SEVERITY_CAP[dimension.id] || 'block'
          : 'warn',
      beatId,
      detail: text(item.detail) || (verdict === 'fail' ? '模型判定这一项不成立。' : '模型无法确定这一项。'),
      evidence: verdict === 'fail' ? evidence : '',
      suggestion: text(item.suggestion),
      source: SOURCE_MODEL,
    });
  }

  // 没给 verdict 的维度要显式记下来：不能把「模型没判」读成「判过了」。
  const unassessed = DIMENSIONS.filter((dimension) => !assessed.has(dimension.id)).map(
    (dimension) => dimension.id
  );

  return { findings, dropped, unassessed };
}

const SEVERITY_RANK = { warn: 1, block: 2 };
const DIMENSION_ORDER = new Map(DIMENSIONS.map((item, index) => [item.id, index]));

function sortFindings(list) {
  return [...list].sort(
    (a, b) =>
      (SEVERITY_RANK[b.severity] || 0) - (SEVERITY_RANK[a.severity] || 0) ||
      (DIMENSION_ORDER.get(a.dimension) || 0) - (DIMENSION_ORDER.get(b.dimension) || 0) ||
      String(a.beatId || '').localeCompare(String(b.beatId || ''))
  );
}

/**
 * 汇总成路由与前端共用的结果。
 *
 * pass 只看有没有 block：提醒（warn）不拦写作，但必须带在结果里给作者看。
 */
function buildResult({ findings = [], plan, model, unassessed = [] } = {}) {
  const list = sortFindings(findings);
  const blocks = list.filter((finding) => finding.severity === 'block');
  const warns = list.filter((finding) => finding.severity === 'warn');
  const beats = plan && Array.isArray(plan.beats) ? plan.beats.length : 0;

  const summary = blocks.length
    ? `计划评审未通过：${blocks.length} 个阻断问题（${blocks
        .slice(0, 3)
        .map((finding) => `${dimensionOf(finding.dimension)?.name || finding.dimension}${finding.beatId ? `@${finding.beatId}` : ''}`)
        .join('；')}）`
    : `计划评审通过：${beats} 拍，无阻断问题${warns.length ? `，${warns.length} 条提醒` : ''}`;

  return {
    pass: blocks.length === 0,
    findings: list,
    stats: {
      beats,
      blocks: blocks.length,
      warns: warns.length,
      model: model || 'skipped',
      unassessed,
    },
    summary,
  };
}

/**
 * 只跑规则层的评审（离线校验、无模型环境）。
 *
 * @param {{plan?: Object, brief?: Object}} params
 * @returns {Object} buildResult 的结果
 */
function reviewDeterministic({ plan, brief } = {}) {
  return buildResult({
    findings: evaluateDeterministic({ plan, brief }),
    plan,
    model: 'disabled',
  });
}

/**
 * 完整评审：规则层 + 模型层。
 *
 * 模型层失败（超时、供应商报错、输出不合格）不算通过也不算不通过：
 * 结果里带 model='failed' 与一条 warn，路由据此外显「只做了确定性检查」，
 * 不能静默当作语义评审已通过。
 *
 * @param {Object} params
 * @param {Object} params.provider
 * @param {Object} params.plan
 * @param {Object} [params.brief]
 * @param {string} [params.context] pickContext 的结果
 * @param {Object} [params.options] 透传给 provider.chat
 * @param {boolean} [params.judge] false 时只跑规则层
 * @returns {Promise<Object>}
 */
async function reviewPlan({ provider, plan, brief = null, context = '', options = {}, judge = true } = {}) {
  const ruleFindings = evaluateDeterministic({ plan, brief });

  if (!judge || !provider || typeof provider.chat !== 'function') {
    return buildResult({ findings: ruleFindings, plan, model: judge ? 'failed' : 'disabled' });
  }

  let parsed = null;
  let reason = '';
  try {
    const result = await provider.chat({
      messages: [
        { role: 'system', content: buildReviewPrompt({ plan, brief, context }) },
        { role: 'user', content: '请评审这份计划，只输出 JSON。' },
      ],
      ...options,
      jsonOutput: true,
      maxTokens: 1200,
    });
    parsed = parseModelJson(String(result && result.content ? result.content : ''));
    if (!parsed) reason = 'unparsable';
  } catch (err) {
    reason = err && (err.code === 'AI_TIMEOUT' || err.name === 'TimeoutError')
      ? 'timeout'
      : err && err.code === 'AI_ABORTED'
        ? 'aborted'
        : 'error';
  }

  if (!parsed) {
    const fallback = ruleFindings.concat([
      {
        id: 'review.unavailable',
        dimension: 'conflict',
        severity: 'warn',
        beatId: '',
        detail: `计划评审的语义层没有跑成（${reason || 'unknown'}），这一版只做了确定性检查。`,
        evidence: '',
        suggestion: '可直接按这版写，也可以稍后重试评审再看一遍冲突与动机。',
        source: SOURCE_MODEL,
      },
    ]);
    return buildResult({ findings: fallback, plan, model: 'failed' });
  }

  const normalized = normalizeModelReview(parsed, { plan });
  const extra = [];
  if (normalized.unassessed.length) {
    extra.push({
      id: 'review.unassessed',
      dimension: normalized.unassessed[0],
      severity: 'warn',
      beatId: '',
      detail: `模型没有给出这些维度的判定：${normalized.unassessed
        .map((id) => dimensionOf(id)?.name || id)
        .join('；')}。`,
      evidence: '',
      suggestion: '按这版写也可以，但未判定的维度没有被真正审过。',
      source: SOURCE_MODEL,
    });
  }

  return buildResult({
    findings: ruleFindings.concat(normalized.findings, extra),
    plan,
    model: 'ok',
    unassessed: normalized.unassessed,
  });
}

/**
 * 从评审结果构造「按问题重排一次」的指令。
 *
 * 只列阻断项：提醒项不推翻一份本来能写的计划。
 * 明确要求保留 brief 硬项与已合格的情节，避免重排把好的部分一起推翻。
 */
function buildReplanInstruction(review) {
  const blocks = ((review && review.findings) || []).filter(
    (finding) => finding.severity === 'block'
  );
  const lines = blocks.map((finding, index) => {
    const name = dimensionOf(finding.dimension)?.name || finding.dimension;
    const where = finding.beatId ? `（${finding.beatId}）` : '';
    const evidence = finding.evidence ? `；证据：「${finding.evidence}」` : '';
    const fix = finding.suggestion ? `；改法：${finding.suggestion}` : '';
    return `${index + 1}. [${name}]${where} ${finding.detail}${evidence}${fix}`;
  });

  return [
    '计划评审未通过，请按下面的问题重排这一章的事件链。',
    '要求：逐条修正下列问题；分场清单里的硬项（必须失去/到场/隐瞒/交代）与已经合格的情节保持不变；',
    '不得新增未登记的人物或器物；输出完整的新拍表，不是补丁。',
    '',
    ...lines,
  ].join('\n');
}

module.exports = {
  DIMENSIONS,
  PLAN_REVIEW_PROMPT,
  evaluateDeterministic,
  buildReviewPrompt,
  normalizeModelReview,
  buildResult,
  reviewDeterministic,
  reviewPlan,
  buildReplanInstruction,
  pickContext,
  formatPlanForReview,
  formatBriefForReview,
};
