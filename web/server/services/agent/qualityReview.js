'use strict';

/**
 * 写后自审自改：判定层与改写指令层。
 *
 * 这一层不接写作链路、不发事件、不调模型：
 * - evaluateDeterministic 只做本地可证伪的检查；
 * - buildJudgePrompt / normalizeModelFindings 负责把模型判断收成统一结构；
 * - mergeFindings / buildRevisionInstruction / applyRevisions 决定怎么定点改；
 * - summarize 给出前端需要的规则状态。
 *
 * 判定必须附原文证据：模型给的 evidence 不逐字出现在正文里就整条丢弃，
 * 不信任模型自己报的段落下标，一律按证据在正文中的位置重新解析。
 */

const segmentWriter = require('./segmentWriter');
const metrics = require('../style/metrics');
const { countWords } = require('../wordCount');
const { checkAnchors } = require('../pipeline/anchorCheck');

const { splitParagraphs } = segmentWriter;
const { splitSentences, measureDialogueRatio } = metrics;

/** 十二条规则，顺序即前端展示与合并排序。 */
const RULE_DEFS = [
  {
    id: 'singleEvent',
    name: '一章只讲一件被打断的事',
    mode: 'model',
    description: '本章是否只围绕一件被中断的事推进；若出现两条以上互不为因果的独立事件线，判 fail。',
  },
  {
    id: 'beatDelta',
    name: '每场戏改变一个变量，且由人物选择造成',
    mode: 'model',
    description: '每场戏是否改变关系、处境、信息或目标中的至少一项，且改变由人物的选择与代价造成；只靠巧合或旁白交代的判 fail。',
  },
  {
    id: 'infoEscalation',
    name: '信息逐级放大',
    mode: 'model',
    description: '后一段是否比前一段多给出一个新事实，或把旧事实逼近代价与后果；原地重复信息或提前泄底的判 fail。',
  },
  {
    id: 'evidenceCarry',
    name: '关键信息用物证或他人反应承载',
    mode: 'model',
    description: '关键信息是否由可验的物证（伤口、文书、器物）或他人的可见反应承载；由叙述者直接下结论的判 fail。',
  },
  {
    id: 'emotionAction',
    name: '情绪由动作和物件承担',
    mode: 'hybrid',
    description: '叙述句里直接出现的情绪词（如悲痛欲绝、心如刀绞、欣喜若狂、百感交集）必须换成动作、神态或物件；对话里的情绪表达不算违规。',
  },
  {
    id: 'dialogueDelta',
    name: '对话每轮换变量',
    mode: 'hybrid',
    description: '每轮对话是否改变立场、筹码、关系或信息量；连续两轮只是重复情绪或寒暄的判 fail。',
  },
  {
    id: 'concreteness',
    name: '具体性承担世界感',
    mode: 'hybrid',
    description: '是否用专名、数量、可触碰的物件和身体细节让场景落地；整段只有抽象形容与泛称的判 fail。',
  },
  {
    id: 'chapterHook',
    name: '章末钩子是具体未解问题',
    mode: 'model',
    description: '章末是否留下一个具体、未解决的问题或未完成的动作；用感慨、总结或空泛悬念收尾的判 fail。',
  },
  {
    id: 'setupPayoff',
    name: '伏笔埋下即用',
    mode: 'hybrid',
    description: '本章埋下的伏笔是否在可感知范围内被使用或推进；埋下后没有任何回收迹象的判 fail。',
  },
  {
    id: 'factContinuity',
    name: '同一物件、人物位置与在场状态前后一致',
    mode: 'model',
    description:
      '同一件道具、同一个人物的归属、持有、已交出或未交出、完好或已毁等状态，以及人物所在位置、上下场与进出顺序，在本章内不得无解释地跳变；后文与前文给出相反说法（例如前文没有封泥、后文却描写封泥纹样，或人物刚在门楼垛口、下一段无过渡就站到门楼下）的判 fail。',
  },
  {
    id: 'quantityDate',
    name: '数量与日期前后对得上',
    mode: 'model',
    description:
      '同一对象的人数、马匹、距离或日期在本章内出现两个互斥数值，或由本章日期推算出的时间自相矛盾的判 fail；不同对象之间的数字差异不算违规。',
  },
  {
    id: 'factAnchor',
    name: '与已确认的史实设定不冲突',
    mode: 'hybrid',
    description:
      '正文与下面列出的「不可改的史实与设定」直接冲突的判 fail；无法判断是否冲突时填 uncertain，不得凭记忆补充史实。',
  },
];

/**
 * 规则级严重度上限。
 *
 * 数量与日期类只提示、不改写正文：本地与模型都判不出「这两个数字说的是不是同一件事」，
 * 误报会直接把作者的数字改掉。有出处的史实冲突与状态矛盾照常必须改。
 */
const RULE_SEVERITY_CAP = Object.freeze({
  quantityDate: 'warn',
});

/** 叙述句里直写情绪的常见词。命中的句子要求改成动作、神态或物件。 */
const EMOTION_WORDS = [
  '悲痛欲绝',
  '悲恸欲绝',
  '伤心欲绝',
  '痛不欲生',
  '心如刀绞',
  '欣喜若狂',
  '百感交集',
  '怒不可遏',
  '怒火中烧',
  '心花怒放',
  '兴高采烈',
  '喜出望外',
  '怅然若失',
  '忧心忡忡',
  '心惊胆战',
  '忐忑不安',
  '心潮澎湃',
  '心如死灰',
  '满心欢喜',
  '惶恐不安',
  '闷闷不乐',
  '无比激动',
  '十分悲伤',
  '无比悲痛',
  '非常愤怒',
  '极度恐惧',
  '震惊不已',
  '悲伤',
  '悲痛',
  '愤怒',
  '喜悦',
  '恐惧',
  '绝望',
  '兴奋',
  '伤心',
  '难过',
  '开心',
  '高兴',
  '痛苦',
  '惊讶',
  '震惊',
  '焦虑',
  '忧愁',
  '欣慰',
];

/** 引号对。只用于估算对白占比与剥离对白内容。 */
const QUOTE_PAIRS = [
  ['“', '”'],
  ['「', '」'],
  ['『', '』'],
];

/** 段内对白占比达到这个值就不再当作叙述段扫描情绪词。 */
const DIALOGUE_PARAGRAPH_RATIO = 50;

/** 章末弱悬念信号。 */
const HOOK_MARKERS = ['不知', '还未', '正要', '忽然', '突然'];

/** 专名式标记：2–4 个汉字后接地名/官职/时间等后缀。 */
const PROPER_NOUN_RE = /[\u4e00-\u9fa5]{2,4}(?:府|县|城|郡|州|都|将军|太守|司空|年|岁)/g;

/** 数字 + 量词。中文数字与阿拉伯数字都算。 */
const NUMBER_MEASURE_RE =
  /(?:[0-9]+|[一二三四五六七八九十百千万零两几半]+)(?:个|名|处|年|岁|里|丈|尺|匹|骑|人|日|天|月|柄|张|把|口|只|头|两|艘|辆|座|间|件|场|次|层)/g;

const DEFAULT_CONCRETENESS_FLOOR = 6;

function clampText(text, max = 60) {
  const str = String(text || '');
  return str.length <= max ? str : str.slice(0, max);
}

/** 取出 quote 以外的文字，用于判断一段是不是纯对白。 */
function stripQuoted(text) {
  let out = String(text || '');
  for (const [open, close] of QUOTE_PAIRS) {
    for (;;) {
      const start = out.indexOf(open);
      if (start < 0) break;
      const end = out.indexOf(close, start + open.length);
      if (end < 0) break;
      out = out.slice(0, start) + out.slice(end + close.length);
    }
  }
  return out;
}

/** 去掉空白与标点后还剩什么。空串说明这段只有对白。 */
function outsideQuoteResidue(text) {
  return stripQuoted(text).replace(/[\s，。、！？；：,.!?;:“”‘’「」『』【】《》…—\-（）()]/g, '');
}

/**
 * 定位正文里的段落（非空行）。
 * 返回的 start/end 是原文偏移，用于重解析证据位置和替换段落。
 */
function paragraphSpans(text) {
  const str = String(text || '');
  const spans = [];
  const re = /[^\n]+/g;
  let match = re.exec(str);
  while (match) {
    if (match[0].trim()) {
      spans.push({
        index: spans.length,
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
      });
    }
    match = re.exec(str);
  }
  return spans;
}

function spanIndexAt(spans, position) {
  for (const span of spans) {
    if (position >= span.start && position < span.end) return span.index;
  }
  return spans.length ? spans.length - 1 : 0;
}

function findEmotionWord(sentence) {
  let best = null;
  for (const word of EMOTION_WORDS) {
    const index = sentence.indexOf(word);
    if (index < 0) continue;
    if (!best || index < best.index || (index === best.index && word.length > best.word.length)) {
      best = { word, index };
    }
  }
  return best;
}

/** 取包含命中词的整句；超长时截取包含该词的窗口，仍是原文子串。 */
function sentenceEvidence(sentence, word) {
  const str = String(sentence || '');
  if (str.length <= 60) return str;
  const index = Math.max(0, str.indexOf(word));
  let start = Math.max(0, index - 15);
  if (start + 60 > str.length) start = Math.max(0, str.length - 60);
  return str.slice(start, start + 60);
}

function countConcreteness(text) {
  const str = String(text || '');
  const proper = str.match(PROPER_NOUN_RE) || [];
  const quantities = str.match(NUMBER_MEASURE_RE) || [];
  return proper.length + quantities.length;
}

/**
 * 本地确定性判定。
 *
 * @param {{text?: string, context?: Object}} params
 * @returns {{findings: Array, stats: Object}}
 */
function evaluateDeterministic({ text = '', context = {} } = {}) {
  const source = String(text || '');
  const paragraphs = splitParagraphs(source);
  const findings = [];

  // 1. emotionAction：只扫叙述段；对白段的情绪表达不算违规。
  paragraphs.forEach((paragraph, paragraphIndex) => {
    if (measureDialogueRatio(paragraph) >= DIALOGUE_PARAGRAPH_RATIO) return;
    const sentences = splitSentences(paragraph);
    for (const sentence of sentences) {
      if (measureDialogueRatio(sentence.text) >= DIALOGUE_PARAGRAPH_RATIO) continue;
      const hit = findEmotionWord(sentence.text);
      if (!hit) continue;
      findings.push({
        ruleId: 'emotionAction',
        paragraphIndex,
        evidence: sentenceEvidence(sentence.text, hit.word),
        detail: `叙述句直写情绪「${hit.word}」，没有让动作、神态或物件承担。`,
        suggestion: `把「${hit.word}」换成角色此刻可观察的动作、神态或身边的物件。`,
        severity: 'block',
      });
      break; // 一段只报一处，避免同一段重复刷屏
    }
  });

  // 2. concreteness：专名与数量密度。
  const chars = countWords(source);
  const concretenessHits = countConcreteness(source);
  const floor = Number.isFinite(context.concretenessFloor)
    ? context.concretenessFloor
    : DEFAULT_CONCRETENESS_FLOOR;
  const concretenessPerKilo = chars ? Math.round((concretenessHits / chars) * 1000 * 100) / 100 : 0;
  if (chars > 0 && concretenessPerKilo < floor) {
    findings.push({
      ruleId: 'concreteness',
      paragraphIndex: 0,
      evidence: `专名密度 ${concretenessPerKilo} 处/千字，低于阈值 ${floor} 处/千字`,
      detail: `全章专名与数量表达共 ${concretenessHits} 处，每千字 ${concretenessPerKilo} 处。`,
      suggestion: '补入具体地名、官职、器物、数量或身体细节，让场景可触摸。',
      severity: 'warn',
    });
  }

  // 3. chapterHook：末段是否有具体未解信号，且是否过短。
  if (paragraphs.length) {
    const lastIndex = paragraphs.length - 1;
    const last = paragraphs[lastIndex];
    const hasSignal =
      /[？?…]\s*$/.test(last) || HOOK_MARKERS.some((marker) => last.includes(marker));
    const words = countWords(last);
    if (!hasSignal && words < 20) {
      findings.push({
        ruleId: 'chapterHook',
        paragraphIndex: lastIndex,
        evidence: clampText(last),
        detail: `末段 ${words} 字，既没有问句/悬念信号，也没有具体未完成的动作。`,
        suggestion: '用一个具体未解的问题、未完成的动作或物证收尾，不要用感慨和总结。',
        severity: 'warn',
      });
    }
  }

  // 4. dialogueDelta：只做统计，找出连续纯对白段。
  const dialogueTurns = paragraphs.filter(
    (paragraph) => measureDialogueRatio(paragraph) >= DIALOGUE_PARAGRAPH_RATIO
  ).length;
  const pureRuns = [];
  let currentRun = [];
  paragraphs.forEach((paragraph, index) => {
    const isPure =
      measureDialogueRatio(paragraph) >= DIALOGUE_PARAGRAPH_RATIO &&
      outsideQuoteResidue(paragraph) === '';
    if (isPure) {
      currentRun.push(index);
    } else {
      if (currentRun.length >= 2) pureRuns.push([currentRun[0], currentRun[currentRun.length - 1]]);
      currentRun = [];
    }
  });
  if (currentRun.length >= 2) pureRuns.push([currentRun[0], currentRun[currentRun.length - 1]]);

  if (pureRuns.length) {
    const positions = pureRuns.map(([start, end]) => `${start}-${end}`).join('、');
    findings.push({
      ruleId: 'dialogueDelta',
      paragraphIndex: pureRuns[0][0],
      evidence: `连续纯对白段 ${pureRuns.length} 处`,
      detail: `连续纯对白段位置（0 起）：${positions}。`,
      suggestion: '在纯对白之间加入动作、神态或叙述夹带，并让每轮对话改变一个变量。',
      severity: 'warn',
    });
  }

  // 5. setupPayoff：伏笔术语未在正文出现。
  const terms = Array.isArray(context.foreshadowTerms) ? context.foreshadowTerms : [];
  for (const term of terms) {
    if (typeof term !== 'string' || !term) continue;
    if (source.includes(term)) continue;
    findings.push({
      ruleId: 'setupPayoff',
      paragraphIndex: 0,
      evidence: term,
      detail: `伏笔术语「${term}」未在正文出现。`,
      suggestion: `在本章内埋下或推进「${term}」，让它有可感知的回收。`,
      severity: 'warn',
    });
  }

  return {
    findings,
    stats: {
      paragraphs: paragraphs.length,
      chars,
      dialogueRatio: measureDialogueRatio(source),
      concretenessPerKilo,
      dialogueTurns,
      pureDialogueRuns: pureRuns.length,
    },
  };
}

function outlineToText(outline) {
  if (outline === undefined || outline === null || outline === '') return '（未提供）';
  if (typeof outline === 'string') return outline;
  try {
    return JSON.stringify(outline, null, 2);
  } catch (err) {
    return String(outline);
  }
}

/**
 * 已生效锚点 → 判定提示词里的一段清单。
 *
 * 只列作者已确认的（status='active'）；待确认的一律不进来，
 * 否则资料员还没核实的草稿会反过来约束写作。
 */
function anchorsToText(anchors) {
  const list = Array.isArray(anchors) ? anchors : [];
  const rows = list
    .filter((anchor) => anchor && (anchor.claim || anchor.subject))
    .map((anchor, index) => {
      const subject = String(anchor.subject || '').trim();
      const claim = String(anchor.claim || '').trim();
      const source = String(anchor.source_title || '').trim();
      const head = subject ? `${subject}：${claim}` : claim;
      return `${index + 1}. ${head}${source ? `（出处：${source}）` : ''}`;
    });
  return rows.length ? rows.join('\n') : '（本章没有已确认的史实设定）';
}

/**
 * 本地锚点断言命中 → factAnchor 意见。
 *
 * 不花模型调用：锚点上的规则本来就是可执行的断言，命中即冲突。
 * 同一段命中多条时合成一条，证据取最严重的那一句，冲突内容全部写进 detail，
 * 避免同一段刷出多条几乎一样的意见。
 *
 * @param {{text?: string, anchors?: Array, chapterSeq?: number|null}} params
 * @returns {Array} findings
 */
function evaluateAnchors({ text = '', anchors = [], chapterSeq = null } = {}) {
  const source = String(text || '');
  const list = Array.isArray(anchors) ? anchors : [];
  if (!source.trim() || !list.length) return [];

  const hits = checkAnchors(list, chapterSeq, [{ id: '', content: source }]);
  if (!hits.length) return [];

  const byId = new Map(list.map((anchor) => [String(anchor && anchor.id), anchor || {}]));
  const spans = paragraphSpans(source);
  const byParagraph = new Map();

  for (const hit of hits) {
    const quote = String(hit.quote || '');
    if (!quote || !source.includes(quote)) continue;
    const anchor = byId.get(String(hit.anchorId)) || {};
    const position = Number.isInteger(hit.offset) ? hit.offset : source.indexOf(quote);
    const paragraphIndex = spanIndexAt(spans, position);
    // 与 anchor_violations 同一口径：有出处且不可改的才必须改。
    const severity =
      anchor.confidence === 'sourced' && Number(anchor.immutable) === 1 ? 'block' : 'warn';
    const claim = String(anchor.claim || anchor.subject || '').trim();

    const existing = byParagraph.get(paragraphIndex);
    if (!existing) {
      byParagraph.set(paragraphIndex, {
        ruleId: 'factAnchor',
        paragraphIndex,
        evidence: quote,
        detail: `与已确认的史实设定冲突：${claim || '（无内容）'}`,
        suggestion: '按已确认的史实设定改写这一句；设定本身不能在这里改。',
        severity,
      });
      continue;
    }
    if (claim && !existing.detail.includes(claim)) {
      existing.detail += `；${claim}`;
    }
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[existing.severity]) {
      existing.severity = severity;
      existing.evidence = quote;
    }
  }

  return [...byParagraph.values()].sort((a, b) => a.paragraphIndex - b.paragraphIndex);
}

/**
 * 构造逐条判定提示词。
 *
 * @param {{text?: string, rules?: string[], context?: Object}} params
 * @returns {string}
 */
function buildJudgePrompt({ text = '', rules, context = {} } = {}) {
  const ids = Array.isArray(rules) ? rules : RULE_DEFS.map((rule) => rule.id);
  const defs = ids.map((id) => RULE_DEFS.find((rule) => rule.id === id)).filter(Boolean);
  const ruleLines = defs
    .map(
      (rule, index) =>
        `${index + 1}. [${rule.id}] ${rule.name}（${rule.mode}）：${rule.description}`
    )
    .join('\n');

  return [
    '你是长篇小说写后审查员。请只根据下面给出的规则，对本章正文逐条判定。',
    '',
    `本章目标：${context.chapterGoal || '（未提供）'}`,
    '本章大纲：',
    outlineToText(context.outline),
    '',
    '不可改的史实与设定（作者已确认）：',
    anchorsToText(context.anchors),
    '',
    '需要判定的规则：',
    ruleLines,
    '',
    '判定要求：',
    '- 每条规则都要给出一个 verdict，取值只能是 pass、fail、uncertain。',
    '- 只有 fail 必须附 evidence；evidence 必须是正文中一字不差的连续片段，不得改写、补字或跨段拼接。',
    '- 找不到能支撑 fail 的原文连续片段时，verdict 填 uncertain，不要编造证据。',
    '- factAnchor 只在正文与上面列出的史实设定直接冲突时判 fail；拿不准就填 uncertain，不要凭记忆补充史实。',
    '- factContinuity / quantityDate 只判同一对象、同一件事；不同的人、不同的东西数字不一样不算违规。',
    '- factContinuity 必须逐项追踪：同一道具/文书/信物在谁手里、是否已交出或收回；同一人物是否已经到场，若后文再次被通知到场或重新赶到，中间必须有明确离场、场景切换或时间过渡；同一人物的伤势、衣着、位置与已知信息也不能无解释重置。',
    '- 对符传、文书、印信、信物等关键道具，要按正文顺序追踪「谁拿出、谁接过、谁收好」：一旦已经递还、被对方收好或收入怀中，后文没有再次递接、归还或取出的交代，就不能又出现在另一人手里，也不能被重新展开翻看。',
    '- factContinuity 的位置检查重点：同一人物是否在门楼/门洞/门外/墙根、楼上/楼下、墙顶/墙根、院内/院外之间无过渡跳变；是否已经离场或下楼，下一段又无交代地回到原处；是否人在门外却直接参与门内对话或拿取门内物件。只有位置发生实质变化、且两侧原句都能指明变化前后的位置，而中间没有可见移动/上下楼/进出/转场时才判 fail；同一处之内的转身、抬手、走两步、走到旁边不算跳变，不同人物在不同地点也不算矛盾。',
    '- quantityDate 必须核对同一行程或同一事件的天数、人数、时辰等口径；同一人的同一回答不能前文三日、后文四天。',
    '- factContinuity / quantityDate 必须先用 conflictScope 标明冲突在 same_paragraph（同一段内）还是 cross_paragraph（跨段）。若为跨段冲突，必须同时给出另一侧的 otherEvidence 与 otherParagraphIndex；otherEvidence 也必须是正文逐字连续片段，且与 evidence 指向不同段落。找不到另一侧原句就填 uncertain，不得只凭单侧线索判 fail。',
    '- paragraphIndex / otherParagraphIndex 都从 0 开始，按空行分段；不确定段号时仍须给出逐字证据，由代码重新定位。',
    '- suggestion 用一句话说明保留哪一侧、把另一侧改成什么；不要只写“统一设定”。',
    '- 只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释。',
    '',
    '输出格式：',
    '{"findings":[{"ruleId":"...","verdict":"pass|fail|uncertain","conflictScope":"same_paragraph|cross_paragraph","paragraphIndex":0,"evidence":"原文逐字片段","otherParagraphIndex":1,"otherEvidence":"跨段冲突另一侧的原文逐字片段","suggestion":"保留哪一侧、另一侧怎么改"}]}',
    '',
    '正文：',
    '"""',
    String(text || ''),
    '"""',
  ].join('\n');
}

function parseModelOutput(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  let str = raw.trim();
  if (!str) return null;
  str = str.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(str);
  } catch (err) {
    const start = str.indexOf('{');
    const end = str.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(str.slice(start, end + 1));
      } catch (inner) {
        return null;
      }
    }
    return null;
  }
}

/**
 * 清洗模型判定：未知规则、非 fail、证据不在原文的条目全部丢弃。
 *
 * @param {*} raw 模型输出（对象或字符串）
 * @param {{text?: string, rules?: string[]}} params
 * @returns {{findings: Array, dropped: number}}
 */
function normalizeModelFindings(raw, { text = '', rules = [] } = {}) {
  const source = String(text || '');
  const allowed = new Set(Array.isArray(rules) ? rules : []);
  const parsed = parseModelOutput(raw);
  const items = parsed && Array.isArray(parsed.findings) ? parsed.findings : [];
  const spans = paragraphSpans(source);

  const findings = [];
  let dropped = 0;

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (!allowed.has(item.ruleId)) continue;
    if (item.verdict !== 'fail') continue;

    const evidence = typeof item.evidence === 'string' ? item.evidence.trim() : '';
    if (!evidence || !source.includes(evidence)) {
      dropped += 1;
      continue;
    }

    const position = source.indexOf(evidence);
    const paragraphIndex = spanIndexAt(spans, position);
    const severity = RULE_SEVERITY_CAP[item.ruleId] || (evidence.length < 4 ? 'warn' : 'block');

    // 跨段事实/数量矛盾必须有双侧证据。只给单侧时，修稿器不知道要和
    // 哪一段统一，过去常常两轮都改同一段、unresolved 始终不消。
    let otherEvidence = '';
    let otherParagraphIndex = null;
    let conflictScope = '';
    if (item.ruleId === 'factContinuity' || item.ruleId === 'quantityDate') {
      otherEvidence = typeof item.otherEvidence === 'string' ? item.otherEvidence.trim() : '';
      const otherPosition = otherEvidence ? source.indexOf(otherEvidence) : -1;
      const otherIndex = otherPosition >= 0 ? spanIndexAt(spans, otherPosition) : null;
      // 只有模型明确标为同段才按单段问题处理；把同一句复制到 otherEvidence
      // 不能冒充另一侧证据，仍按跨段证据缺失丢弃。
      const sameParagraph = item.conflictScope === 'same_paragraph';
      conflictScope = sameParagraph ? 'same_paragraph' : 'cross_paragraph';

      if (!sameParagraph) {
        if (
          !otherEvidence ||
          otherPosition < 0 ||
          // 两侧必须落在不同段落，不能把同一句拆成两个 evidence 冒充跨段冲突。
          otherIndex === paragraphIndex
        ) {
          dropped += 1;
          continue;
        }
        otherParagraphIndex = otherIndex;
      } else {
        // 同段冲突不需要第二个可改块；即使模型附了同段摘句也不开放重复索引。
        otherEvidence = '';
        otherParagraphIndex = null;
      }
    }

    findings.push({
      ruleId: item.ruleId,
      paragraphIndex,
      evidence,
      conflictScope,
      otherParagraphIndex,
      otherEvidence,
      detail: '模型判定为 fail。',
      suggestion: typeof item.suggestion === 'string' ? item.suggestion.trim() : '',
      severity,
    });
  }

  return { findings, dropped };
}

const SEVERITY_RANK = { warn: 1, block: 2 };

function ruleOrder(ruleId) {
  const index = RULE_DEFS.findIndex((rule) => rule.id === ruleId);
  return index < 0 ? RULE_DEFS.length : index;
}

/**
 * 一条意见的稳定指纹。
 *
 * 只用于「同一条意见别再重复打扰」与反馈关联，不参与判定。
 * 摘句先去掉空白，避免模型每次输出的换行差异让同一条意见变成新的。
 */
function findingKeyOf(finding) {
  if (!finding) return '';
  const evidence = String(finding.evidence || '').replace(/\s+/g, '').slice(0, 80);
  return `${finding.ruleId || ''}::${Number.isInteger(finding.paragraphIndex) ? finding.paragraphIndex : ''}::${evidence}`;
}

/**
 * 合并确定性判定与模型判定：同规则同段只留一条。
 *
 * @param {Array} detFindings
 * @param {Array} modelFindings
 * @returns {Array}
 */
function mergeFindings(detFindings, modelFindings) {
  const merged = new Map();
  for (const finding of [...(detFindings || []), ...(modelFindings || [])]) {
    if (!finding || !finding.ruleId) continue;
    const key = `${finding.ruleId}::${finding.paragraphIndex}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, finding);
      continue;
    }
    const base =
      (SEVERITY_RANK[finding.severity] || 0) > (SEVERITY_RANK[existing.severity] || 0)
        ? finding
        : existing;
    const evidence =
      String(finding.evidence || '').length > String(existing.evidence || '').length
        ? finding.evidence
        : existing.evidence;
    // 双侧证据不能在合并时丢掉，但只有同一个冲突另一侧才能一起保留；
    // 不同 otherParagraphIndex 的两条意见不能拼成一对不存在的矛盾。
    const sameOtherSide =
      finding.otherParagraphIndex === existing.otherParagraphIndex ||
      !Number.isInteger(finding.otherParagraphIndex) ||
      !Number.isInteger(existing.otherParagraphIndex);
    const preferFinding =
      String(finding.otherEvidence || '').length > String(existing.otherEvidence || '').length;
    const otherEvidence = sameOtherSide
      ? preferFinding
        ? finding.otherEvidence || ''
        : existing.otherEvidence || ''
      : base.otherEvidence || '';
    const otherParagraphIndex = sameOtherSide
      ? [finding.otherParagraphIndex, existing.otherParagraphIndex].find((value) =>
          Number.isInteger(value)
        ) ?? null
      : base.otherParagraphIndex ?? null;
    const conflictScope = [finding.conflictScope, existing.conflictScope].find(Boolean) || '';
    merged.set(key, { ...base, evidence, conflictScope, otherEvidence, otherParagraphIndex });
  }

  return [...merged.values()].sort(
    (a, b) =>
      ruleOrder(a.ruleId) - ruleOrder(b.ruleId) ||
      (a.paragraphIndex || 0) - (b.paragraphIndex || 0)
  );
}

/**
 * 生成定点改写指令。同一段的多条问题合并成一条任务。
 *
 * @param {{findings?: Array, text?: string, round?: number, rules?: string[]}} params
 * @returns {string}
 */
function buildRevisionInstruction({ findings = [], text = '', round = 1, rules } = {}) {
  const paragraphs = splitParagraphs(text);
  const allowedRules = Array.isArray(rules) ? new Set(rules) : null;

  const byParagraph = new Map();
  // 冲突另一侧即使没有独立 finding，也必须开放修改权限，否则模型只能
  // 在矛盾的一端反复换措辞，永远无法把两段统一。
  const linkedBy = new Map();
  const addParagraph = (index, finding, linkedFrom = null) => {
    if (!Number.isInteger(index) || index < 0 || index >= paragraphs.length) return;
    if (!byParagraph.has(index)) byParagraph.set(index, []);
    if (finding) byParagraph.get(index).push(finding);
    if (linkedFrom !== null) {
      if (!linkedBy.has(index)) linkedBy.set(index, new Set());
      linkedBy.get(index).add(linkedFrom);
    }
  };

  for (const finding of findings || []) {
    if (!finding || !Number.isInteger(finding.paragraphIndex)) continue;
    if (allowedRules && !allowedRules.has(finding.ruleId)) continue;
    addParagraph(finding.paragraphIndex, finding);
    if (
      Number.isInteger(finding.otherParagraphIndex) &&
      finding.otherParagraphIndex !== finding.paragraphIndex
    ) {
      addParagraph(finding.otherParagraphIndex, null, finding.paragraphIndex);
    }
  }

  const indexes = [...byParagraph.keys()].sort((a, b) => a - b);
  const blocks = indexes.map((index) => {
    const items = byParagraph.get(index) || [];
    const linkedFrom = [...(linkedBy.get(index) || [])].sort((a, b) => a - b);
    const original = paragraphs[index] === undefined ? '（该段不存在）' : paragraphs[index];
    const hasBlock = items.some((item) => item.severity === 'block');
    const isLinked = linkedFrom.length > 0;
    // 被关联的另一侧通常没有独立 finding，不能因此只给 ±20%；
    // 它承担统一事实的职责，与主问题段使用同样的修改空间。
    const delta = hasBlock || isLinked ? '±30%' : '±20%';
    const problemLines = items.length
      ? items
          .map(
            (item) =>
              `- [${item.ruleId}] ${item.detail}${item.suggestion ? ` 改法：${item.suggestion}` : ''}` +
              (Number.isInteger(item.otherParagraphIndex)
                ? `\n  冲突另一侧：第 ${item.otherParagraphIndex} 段，原文为「${item.otherEvidence}」`
                : '')
          )
          .join('\n')
      : '- 本段是下列跨段矛盾的另一侧，需要与对方统一事实，而不是另起一种说法。';
    const linkedLines = linkedFrom.length
      ? `关联问题段：${linkedFrom.map((value) => `第 ${value} 段`).join('、')}；可在必要时同时修改本段与关联段，优先保留有前文依据的一侧。`
      : '';
    return [
      `【第 ${index} 段】（字数允许 ${delta}）`,
      '原文：',
      original,
      '问题：',
      problemLines,
      linkedLines,
    ]
      .filter(Boolean)
      .join('\n');
  });

  return [
    `你是一名长篇小说修稿员，现在是第 ${round} 轮定点修改。`,
    '请只修改下面列出的段落，逐段给出改后的整段文本。',
    '',
    '硬性约束：',
    '1. 只能修改下面列出的段落，不得改动未列出的段落。',
    '2. 不得增删段落；返回的 revisions 段落序号只能来自下面列出的序号。',
    '3. 不得新增原文没有的人名、地名、道具。',
    '4. 改后每段字数必须控制在原文 ±20% 内；标注为 block 或跨段矛盾另一侧的段落可放宽到 ±30%。',
    '5. 跨段矛盾要对照两侧原文判断：保留有前文依据的一侧，把另一侧的物件、数量、时间或状态改成一致；必要时同时返回两侧 revisions，不能只改一侧的措辞而保留冲突。人物位置或上下场矛盾，优先在换位置的那一侧补一句可见的移动、上下楼、进出或场景转换，也可以把误写的地点改回原处；不要靠删掉地点词或让人物直接瞬移来糊弄。',
    '6. 不要输出解释、说明或 markdown，只输出一个 JSON 对象。',
    '',
    '输出格式：',
    '{"revisions":[{"paragraphIndex":0,"text":"改后的整段","reason":"一句话"}],"unaddressed":["无法完成的 ruleId"]}',
    '如果某条规则在不违反上述约束的前提下无法处理，把它的 ruleId 放进 unaddressed。',
    '',
    '需要修改的段落：',
    blocks.length ? blocks.join('\n\n') : '（本轮没有需要修改的段落）',
  ].join('\n');
}

/**
 * 应用定点改写。只替换指定段落，保留段落之间的空行结构。
 *
 * @param {string} text
 * @param {Array} revisions
 * @param {{maxDelta?: number}} [options]
 * @returns {{text: string, applied: number, rejected: Array}}
 */
function applyRevisions(
  text,
  revisions,
  { maxDelta = 0.2, allowedIndexes = null, requireChange = false } = {}
) {
  const source = String(text || '');
  const spans = paragraphSpans(source);
  const allowed = allowedIndexes ? new Set(allowedIndexes) : null;
  const accepted = new Map();
  const rejected = [];

  for (const revision of Array.isArray(revisions) ? revisions : []) {
    const paragraphIndex = revision && revision.paragraphIndex;
    if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex >= spans.length) {
      rejected.push({ paragraphIndex, reason: '段落下标越界' });
      continue;
    }
    if (allowed && !allowed.has(paragraphIndex)) {
      rejected.push({ paragraphIndex, reason: '段落不在本轮问题清单内' });
      continue;
    }
    if (accepted.has(paragraphIndex)) {
      rejected.push({ paragraphIndex, reason: '同一段落重复改写' });
      continue;
    }
    const next = revision && typeof revision.text === 'string' ? revision.text : '';
    if (!next.trim()) {
      rejected.push({ paragraphIndex, reason: '改写正文为空' });
      continue;
    }
    if (/[\r\n]/.test(next)) {
      rejected.push({ paragraphIndex, reason: '改写正文不能包含换行' });
      continue;
    }

    const original = spans[paragraphIndex].text;
    if (requireChange && next === original) {
      rejected.push({ paragraphIndex, reason: '改写与原段完全相同，不算已修复' });
      continue;
    }
    const originalWords = countWords(original);
    const nextWords = countWords(next);
    if (originalWords > 0) {
      const delta = Math.abs(nextWords - originalWords) / originalWords;
      if (delta > maxDelta + 1e-9) {
        rejected.push({
          paragraphIndex,
          reason: `字数变化 ${Math.round(delta * 100)}% 超出 ±${Math.round(maxDelta * 100)}%`,
        });
        continue;
      }
    }

    accepted.set(paragraphIndex, next);
  }

  let output = '';
  let cursor = 0;
  for (const span of spans) {
    output += source.slice(cursor, span.start);
    output += accepted.has(span.index) ? accepted.get(span.index) : source.slice(span.start, span.end);
    cursor = span.end;
  }
  output += source.slice(cursor);

  return { text: output, applied: accepted.size, rejected };
}

/**
 * 交付前连续性修复：先删可安全删除的重复段，再做一轮双侧定点改写。
 *
 * 与写作中途的整组重写不同，这里已经没有下一轮预算，目标是用最小改动
 * 把「还差一点就能读」的稿子救回来。仍有 blocking 时由调用方决定拦截，
 * 本函数不丢稿、不自行宣称通过。
 *
 * @param {object} params
 * @param {string} params.body 当前正文
 * @param {object} [params.plan] 节拍表，用于把问题映射到拍
 * @param {string[]} [params.characters] 人物名
 * @param {string} [params.protectedText] 写作前正文，命中的段落不删不改
 * @param {boolean} [params.editProtected] 是否允许改写受保护段落
 * @param {Function} [params.revise] 异步回调，入参 {instruction,indexes,round}，返回 revisions 数组
 * @param {number} [params.maxRounds] 模型修复轮数，默认 1
 */
async function repairChapterContinuity({
  body,
  plan,
  characters = [],
  protectedText = '',
  editProtected = false,
  revise,
  maxRounds = 1,
} = {}) {
  const initialReport = segmentWriter.detectChapterContinuityIssues({
    plan,
    body,
    characters,
  });
  const removed = [];
  let text = String(body || '');
  let report = initialReport;

  if (initialReport.blocking.some((issue) => issue.kind === 'repeat_paragraph')) {
    const cleaned = segmentWriter.removeRepeatedParagraphs({
      plan,
      body: text,
      characters,
      protectedText,
    });
    text = cleaned.text;
    report = cleaned.report;
    removed.push(...cleaned.removed);
  }

  const roundsLimit = Math.max(0, Math.min(2, Number(maxRounds) || 0));
  let rounds = 0;
  let applied = 0;
  const rejected = [];

  while (report.blocking.length && rounds < roundsLimit && typeof revise === 'function') {
    rounds += 1;
    const beforeText = text;
    const beforeReport = report;
    const planOut = segmentWriter.buildContinuityRevisionInstruction({
      body: text,
      issues: report.blocking,
      round: rounds,
    });
    if (!planOut.indexes.length) break;

    let revisions = [];
    try {
      revisions = await revise({
        instruction: planOut.instruction,
        indexes: planOut.indexes,
        round: rounds,
      });
    } catch (err) {
      rejected.push({ reason: 'revise_failed', message: err && err.message ? err.message : String(err) });
      break;
    }
    if (!Array.isArray(revisions) || !revisions.length) break;

    const allowed = new Set(planOut.indexes);
    const paragraphs = segmentWriter.splitParagraphs(text);
    const usable = [];
    for (const revision of revisions) {
      const index = revision && revision.paragraphIndex;
      if (!Number.isInteger(index) || !allowed.has(index)) {
        rejected.push({ paragraphIndex: index, reason: 'paragraph_not_allowed' });
        continue;
      }
      if (
        !editProtected &&
        protectedText &&
        paragraphs[index] &&
        protectedText.includes(paragraphs[index])
      ) {
        rejected.push({ paragraphIndex: index, reason: 'user_text' });
        continue;
      }
      usable.push(revision);
    }

    const appliedOut = applyRevisions(text, usable, { maxDelta: 0.3 });
    applied += appliedOut.applied;
    rejected.push(...appliedOut.rejected);
    if (!appliedOut.applied) break;

    const nextReport = segmentWriter.detectChapterContinuityIssues({
      plan,
      body: appliedOut.text,
      characters,
    });
    const introduced = segmentWriter.diffContinuityIssues(
      beforeReport.blocking,
      nextReport.blocking
    );

    // 不接受「修掉一处、又在别处制造新阻断」的版本。原有问题即使还在，
    // 也保留阻断更少的一版；若新增问题，则整轮回滚，交给最终拦截。
    if (introduced.length) {
      rejected.push({ reason: 'new_continuity_issue', introduced: introduced.length });
      text = beforeText;
      report = beforeReport;
      break;
    }

    text = appliedOut.text;
    report = nextReport;
    if (!report.blocking.length) break;
  }

  return {
    text,
    report,
    removed,
    rounds,
    applied,
    rejected,
    initialBlocking: initialReport.blocking.length,
    finalBlocking: report.blocking.length,
    repaired: text !== body,
  };
}

const CONTINUITY_REVIEW_SYSTEM = `你是小说连续性校对。机器先用关键词筛出「疑似前后矛盾」，误报很多：人物在台词里提到门外、在簿册或对话里追记先前发生的事、另一个人取出同类的另一件物品、回忆或倒叙，都不是矛盾。

你的任务不是评价文笔，而是逐对核对给出的两段原文，只判断一件事：按正文明写的事实，同一人物的位置、同一物品的持有、时间先后或已发生事件，是否真的无法同时成立。

输出 JSON：{"verdicts":[{"index":0,"contradiction":true,"reason":"简短依据"}]}
规则：
- 只有两段无法同时成立时才写 true；
- 能同时成立，或正文已有退出、递还、另取一件、新旧对比、追记、回忆、倒叙等交代，一律写 false；
- 读不出两段在指同一人、同一物或同一时刻的，按 false；
- 每个 index 都要给结论，不要漏。
只输出 JSON，不要解释。`;

/**
 * 把机器拦下的疑似矛盾整理成逐对复核清单。
 * 段号对模型只作定位用，结论必须建立在给出的原文上。
 */
function buildContinuityReviewPrompt({ body, issues = [] } = {}) {
  const paragraphs = splitParagraphs(String(body || ''));
  const pairs = issues.slice(0, 8).map((issue, index) => {
    const earlierIndex = Number.isInteger(issue.against) ? issue.against : -1;
    const laterIndex = Number.isInteger(issue.paragraph) ? issue.paragraph : -1;
    const earlier = earlierIndex >= 0 ? paragraphs[earlierIndex] || '' : '';
    const later = laterIndex >= 0 ? paragraphs[laterIndex] || '' : '';
    return {
      index,
      kind: issue.kind,
      earlierParagraph: earlierIndex + 1,
      laterParagraph: laterIndex + 1,
      earlier: earlier.slice(0, 800),
      later: later.slice(0, 800),
    };
  });
  return {
    system: CONTINUITY_REVIEW_SYSTEM,
    user: `下面是机器筛出的 ${pairs.length} 对疑似矛盾。逐对判断是否真的无法同时成立。\n\n${pairs
      .map(
        (pair) =>
          `## index ${pair.index}（类型 ${pair.kind}；第 ${pair.earlierParagraph} 段 → 第 ${pair.laterParagraph} 段）\n` +
          `【前文】${pair.earlier || '（无对应段落）'}\n` +
          `【后文】${pair.later || '（无对应段落）'}`
      )
      .join('\n\n')}`,
    pairs,
  };
}

/**
 * 用模型复核机器阻断项。
 *
 * 只有模型明确判 false 的才降级为警告；true、漏答、解析失败、超出清单的
 * 一律继续阻断（fail-closed），避免把没看清的问题静默放行。
 *
 * @param {Object} params
 * @param {string} params.body 最终正文
 * @param {Object} params.report detectChapterContinuityIssues 的结果
 * @param {Function} params.review async ({system,user}) => 解析后的对象
 */
async function reviewContinuityBlocking({ body, report, review } = {}) {
  const blocking = (report && report.blocking) || [];
  if (!blocking.length || typeof review !== 'function') {
    return { report, confirmed: [], dismissed: [], unresolved: [], reviewed: 0 };
  }

  const limited = blocking.slice(0, 8);
  const rest = blocking.slice(8);
  const prompt = buildContinuityReviewPrompt({ body, issues: limited });
  const parsed = await review({ system: prompt.system, user: prompt.user });
  const rows = parsed && Array.isArray(parsed.verdicts) ? parsed.verdicts : [];
  const verdictByIndex = new Map();
  for (const row of rows) {
    const index = row && row.index;
    if (!Number.isInteger(index) || index < 0 || index >= limited.length) continue;
    if (typeof row.contradiction !== 'boolean') continue;
    verdictByIndex.set(index, row);
  }

  const dismissed = [];
  const dismissedRefs = new Map();
  const confirmed = [];
  const unresolved = [];
  limited.forEach((issue, index) => {
    const verdict = verdictByIndex.get(index);
    if (!verdict) {
      unresolved.push({ index, kind: issue.kind, reason: 'missing_verdict' });
      confirmed.push(issue);
      return;
    }
    if (verdict.contradiction === false) {
      const reason = String(verdict.reason || '').slice(0, 200);
      dismissed.push({
        index,
        kind: issue.kind,
        paragraph: Number(issue.paragraph) + 1,
        reason,
      });
      dismissedRefs.set(issue, reason);
      return;
    }
    confirmed.push(issue);
  });
  confirmed.push(...rest);

  const issues = (report.issues || []).map((issue) => {
    if (!dismissedRefs.has(issue)) return issue;
    return {
      ...issue,
      blocking: false,
      dismissedByReview: true,
      reviewReason: dismissedRefs.get(issue),
    };
  });

  return {
    report: {
      issues,
      blocking: confirmed,
      warnings: issues.filter((issue) => !issue.blocking),
    },
    confirmed,
    dismissed,
    unresolved,
    reviewed: limited.length,
  };
}

/**
 * 汇总成前端结构。status 推导：
 * 未参与本轮 → skipped；无问题 → pass；问题全部修复 → fixed；仍有未解决 → fail。
 *
 * @param {{findings?: Array, rounds?: number, maxRounds?: number, rules?: string[], applied?: Array}} params
 * @returns {Object}
 */
function summarize({
  findings = [],
  rounds = 0,
  maxRounds = 0,
  rules,
  applied = [],
  unresolved = [],
} = {}) {
  const activeIds = Array.isArray(rules) ? rules : RULE_DEFS.map((rule) => rule.id);
  const active = new Set(activeIds);
  const list = Array.isArray(findings) ? findings : [];

  // 调用方在「复查失败/未执行」时显式传入仍未解决的稳定 key。
  // 这种情况下，即使该规则曾有改写被接受，也不能显示 fixed。
  const unresolvedKeys = new Set(
    (Array.isArray(unresolved) ? unresolved : []).map(findingKeyOf).filter(Boolean)
  );

  const fixedRuleIds = new Set();
  const fixedKeys = new Set();
  for (const entry of Array.isArray(applied) ? applied : []) {
    if (typeof entry === 'string') {
      fixedRuleIds.add(entry);
      continue;
    }
    if (entry && typeof entry === 'object' && entry.ruleId) {
      fixedRuleIds.add(entry.ruleId);
      if (Number.isInteger(entry.paragraphIndex)) {
        fixedKeys.add(`${entry.ruleId}::${entry.paragraphIndex}`);
      }
    }
  }
  const isFixed = (finding) =>
    !unresolvedKeys.has(findingKeyOf(finding)) &&
    (fixedRuleIds.has(finding.ruleId) ||
      fixedKeys.has(`${finding.ruleId}::${finding.paragraphIndex}`));

  const ruleStatuses = RULE_DEFS.map((rule) => {
    if (!active.has(rule.id)) return { id: rule.id, name: rule.name, status: 'skipped' };
    const ruleFindings = list.filter((finding) => finding.ruleId === rule.id);
    if (!ruleFindings.length) return { id: rule.id, name: rule.name, status: 'pass' };
    const unresolved = ruleFindings.filter((finding) => !isFixed(finding));
    return {
      id: rule.id,
      name: rule.name,
      status: unresolved.length ? 'fail' : 'fixed',
    };
  });

  const outFindings = list
    .filter((finding) => finding && finding.ruleId)
    .map((finding) => {
      const def = RULE_DEFS.find((rule) => rule.id === finding.ruleId);
      return {
        // 稳定身份：作者反馈按这个 key 记住「同一条意见」。
        // 规则 + 段号 + 原文摘句：改了一个字就视为新问题，不硬套旧反馈。
        key: findingKeyOf(finding),
        ruleId: finding.ruleId,
        ruleName: def ? def.name : finding.ruleId,
        paragraphIndex: finding.paragraphIndex,
        evidence: finding.evidence,
        suggestion: finding.suggestion,
        severity: finding.severity,
        status: isFixed(finding) ? 'fixed' : 'open',
      };
    })
    .sort(
      (a, b) =>
        ruleOrder(a.ruleId) - ruleOrder(b.ruleId) ||
        (a.paragraphIndex || 0) - (b.paragraphIndex || 0)
    );

  const blockFindings = list.filter((finding) => finding.severity === 'block').length;
  const warnFindings = list.filter((finding) => finding.severity === 'warn').length;
  const fixedFindings = list.filter((finding) => isFixed(finding)).length;

  return {
    enabled: true,
    rounds,
    maxRounds,
    rules: ruleStatuses,
    findings: outFindings,
    passed: ruleStatuses.every((rule) => rule.status !== 'fail'),
    stats: {
      totalFindings: list.length,
      blockFindings,
      warnFindings,
      fixedFindings,
      unresolvedFindings: list.length - fixedFindings,
    },
  };
}

module.exports = {
  RULE_DEFS,
  RULE_SEVERITY_CAP,
  evaluateDeterministic,
  evaluateAnchors,
  buildJudgePrompt,
  normalizeModelFindings,
  mergeFindings,
  buildRevisionInstruction,
  applyRevisions,
  repairChapterContinuity,
  buildContinuityReviewPrompt,
  reviewContinuityBlocking,
  CONTINUITY_REVIEW_SYSTEM,
  summarize,
  findingKeyOf,
};
