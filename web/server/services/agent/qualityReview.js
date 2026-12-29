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
    name: '同一物件与人物状态前后一致',
    mode: 'model',
    description:
      '同一件道具、同一个人物的归属、持有、已交出或未交出、完好或已毁等状态，在本章内不得自相矛盾；后文与前文对同一事实给出相反说法（例如前文没有封泥、后文却描写封泥纹样）的判 fail。',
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
  {
    id: 'mainline',
    name: '没有偏离主线',
    mode: 'model',
    description:
      '本章是否仍在推进全书主线（主角的核心目标与核心阻碍）；整章跑题到支线、或主线在本章没有任何推进的判 fail。',
  },
  {
    id: 'ooc',
    name: '人物没有 OOC',
    mode: 'model',
    description:
      '只看「正当」：人物的选择、说话方式与反应，能不能由人物卡的三组变量解释——' +
      '生理（年龄、外貌、习惯动作）、社会（出身、职业、阶层、关系）、心理（最想要、最怕、坚信什么）。' +
      '正文给出了由这三组变量推得出来的动机或处境理由，就判 pass；' +
      '行为与三组变量直接相反、且正文没有给出任何可解释的理由，才判 fail。' +
      '人物出场比重、戏份分配、是否该在这一章出现这类「相关/比例」问题属编辑建议，不在本条判 fail。',
  },
  {
    id: 'timeline',
    name: '时间线没有冲突',
    mode: 'model',
    description:
      '本章内部与前后章的时间顺序是否自洽（先后、间隔、白天黑夜、季节）；出现同一段时间被两次占用、或与前章落点倒挂的判 fail。',
  },
  {
    id: 'deletable',
    name: '没有可整段删掉的段落',
    mode: 'model',
    description:
      '是否存在删掉后不影响情节、人物或信息的整段；只起凑字数、重复已知信息或空转氛围的段落判 fail。',
  },
  {
    id: 'readability',
    name: '读起来不卡',
    mode: 'model',
    description:
      '句子是否顺、指代是否清楚、段与段之间的承接是否自然；需要回头重读才能明白谁在说话、发生了什么的地方判 fail。',
  },
  {
    id: 'showNotTell',
    name: '没有把展示写成讲述',
    mode: 'model',
    description:
      '情绪、关系与判断是否由动作、对白、物件承载；整段由叙述者直接下结论（他很痛苦、两人关系紧张）的判 fail。',
  },
  {
    id: 'dialogueSubtext',
    name: '对白有潜台词',
    mode: 'model',
    description:
      '对白是否表面说一件事、底下说另一件事；人物只是把心里话说出口、或对白只用来交代信息的判 fail。',
  },
  {
    id: 'repetitionMeaning',
    name: '重复有新的含义',
    mode: 'model',
    description:
      '同一动作、同一句话或同一信息反复出现时，逐次问「这次重复和上一次的含义一样吗」：' +
      '一样才判 fail；不一样（第一次锁扣不严是掩饰，第三次不严是他知道自己在掩饰）必须保留，' +
      '不得因为次数多就判重复。判断对象是含义，不是次数。',
  },
  {
    id: 'causalChain',
    name: '关键动作有触发与前置',
    mode: 'hybrid',
    description:
      '每个关键动作是否有触发或前置：他为什么此刻动手、手上这样东西怎么来的、火是什么时候点的。' +
      '动作凭空发生、后文才补一句解释、或只用「突然/于是」跳过的判 fail。',
  },
  {
    id: 'characterIntro',
    name: '人物首现有可感知形象',
    mode: 'hybrid',
    description:
      '人物第一次出场是否给了一个可感知的具体形象或习惯（外貌细节、随身物件、重复的小动作）；' +
      '只有姓名、年龄、身份或数字、读者无法在脑子里看见这个人的判 fail。',
  },
  {
    id: 'onstageOpponent',
    name: '场上有活着的对手',
    mode: 'model',
    description:
      '全章是否至少有一场主角与在场对手同处一地、当面交锋的戏：对手要说话、要拦、要逼。' +
      '整章只有内心独白、回忆、转述，或对手只存在于主角心里的判 fail。',
  },
  {
    id: 'sceneDelta',
    name: '当面戏结束时局面改变',
    mode: 'model',
    description:
      '当面戏收尾时局面是否发生变化：谁占了上风、主角失去了什么、关系或信息格局怎么变了。' +
      '只是把话说开、双方立场和处境都没变的判 fail。',
  },
];

/**
 * 规则级严重度上限。
 *
 * 产品约定（v1.1）：硬伤只留设定冲突、OOC、时间线与主线偏离；
 * 其余规则一律进建议，不拦交付。
 */
const HARD_RULES = new Set(['factContinuity', 'factAnchor', 'ooc', 'timeline', 'mainline']);
const RULE_SEVERITY_CAP = Object.freeze(
  Object.fromEntries(RULE_DEFS.map((rule) => [rule.id, HARD_RULES.has(rule.id) ? 'block' : 'warn']))
);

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
 * 动作类候选词：这些动作一旦发生，读者会追问「为什么是此刻」。
 * 只用来找候选，不直接判 fail——真正的因果判断交给模型。
 */
const CAUSAL_ACTION_RE =
  /(点[着燃]|点火|烧纸|烧着|烧了|焚|点香|上香|划着|点燃|拔刀|出手|动手|砸|掀开|扯开|推开门|跪下|夺过)/;

/** 触发/前置信号：句子本身或上一句出现这些词，就认为动作有来处。 */
const CAUSAL_TRIGGER_RE =
  /因为|由于|看见|见|听见|听|闻|察觉|发现|想起|等到|之后|以后|便|才|于是|被|让|叫|吩咐|逼|怕|担心|为了|忍不住|只好/;

/** 可感知形象/习惯的落地信号：外貌、衣着、身体、动作细节。 */
const CHARACTER_DETAIL_RE =
  /穿|戴|披|袖|袍|衫|靴|鞋|帽|巾|须|鬓|眉|眼|手|指|背|肩|脸|额|皱|疤|瘢|瘸|跛|瘦|胖|高|矮|嘶|嗓|咳|笑|点头|摇头|摸|捏|搓|敲|抖/;

const MAX_CANDIDATES = 6;

/** 从人物卡里取本名与别名；没有人物卡时不猜人名。 */
function characterNamesOf(context) {
  const list = Array.isArray(context && context.characters) ? context.characters : [];
  const names = [];
  for (const character of list) {
    if (!character) continue;
    const raw = [character.name, ...String(character.aliases || '').split(/[,，、;；|/\s]+/)];
    for (const name of raw) {
      const value = String(name || '').trim();
      if (value.length >= 2 && !names.includes(value)) names.push(value);
    }
  }
  return names.sort((a, b) => b.length - a.length);
}

/**
 * 确定性候选：只提示「这里值得核对」，不是结论、不计 fail。
 *
 * - causalChain：动作句在它自己和上一句里都找不到触发/前置；
 * - characterIntro：人物第一次出现的段落没有可感知细节，或短到只剩身份数字。
 *
 * @param {{text?: string, context?: Object, rules?: string[]}} params
 * @returns {Array<Object>}
 */
function detectCandidates({ text = '', context = {}, rules } = {}) {
  const source = String(text || '');
  if (!source.trim()) return [];
  const allowed = Array.isArray(rules) ? new Set(rules) : null;
  const spans = paragraphSpans(source);
  const candidates = [];

  if (!allowed || allowed.has('causalChain')) {
    let previousSentence = '';
    for (const span of spans) {
      for (const sentence of splitSentences(span.text)) {
        const hit = CAUSAL_ACTION_RE.exec(sentence.text);
        const window = `${previousSentence}\n${sentence.text}`;
        if (hit && !CAUSAL_TRIGGER_RE.test(window)) {
          candidates.push({
            ruleId: 'causalChain',
            paragraphIndex: span.index,
            evidence: sentenceEvidence(sentence.text, hit[1]),
            detail: `动作「${hit[1]}」在这一句和上一句里都找不到触发或前置。`,
            suggestion: '补一句他为什么此刻动手、手上这样东西怎么来的，或在动作前给一个可见的触发。',
            severity: 'warn',
            candidate: true,
          });
        }
        previousSentence = sentence.text;
        if (candidates.filter((item) => item.ruleId === 'causalChain').length >= 3) break;
      }
      if (candidates.filter((item) => item.ruleId === 'causalChain').length >= 3) break;
    }
  }

  if (!allowed || allowed.has('characterIntro')) {
    const seenParagraphs = new Set();
    for (const name of characterNamesOf(context)) {
      const span = spans.find((item) => item.text.includes(name));
      if (!span || seenParagraphs.has(span.index)) continue;
      seenParagraphs.add(span.index);
      const intro = splitSentences(span.text).find((item) => item.text.includes(name));
      const hasDetail = CHARACTER_DETAIL_RE.test(span.text);
      if (hasDetail && countWords(span.text) >= 40) continue;
      candidates.push({
        ruleId: 'characterIntro',
        paragraphIndex: span.index,
        evidence: intro ? sentenceEvidence(intro.text, name) : clampText(span.text),
        detail: `人物「${name}」首次出场只有姓名/身份，缺少可感知的形象或习惯。`,
        suggestion: '给一个外貌细节、随身物件或反复的小动作，让读者先看见这个人。',
        severity: 'warn',
        candidate: true,
      });
      if (candidates.filter((item) => item.ruleId === 'characterIntro').length >= 3) break;
    }
  }

  return candidates.slice(0, MAX_CANDIDATES);
}

/** 候选 → 判定提示词里的一段清单。 */
function candidatesToText(candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (!list.length) return '（本地没有发现需要额外核对的候选）';
  return list
    .map(
      (item) =>
        `- [${item.ruleId}] 第 ${item.paragraphIndex} 段：「${clampText(item.evidence, 40)}」` +
        ` —— ${item.detail}`
    )
    .join('\n');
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
  // 候选提示与 findings 分开：它只帮模型核对，不参与 pass/fail。
  const candidates = detectCandidates({ text: source, context });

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
        // v1.1 分层：展示变讲述属建议，不再算硬伤。
        severity: 'warn',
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
    candidates,
    stats: {
      paragraphs: paragraphs.length,
      chars,
      dialogueRatio: measureDialogueRatio(source),
      concretenessPerKilo,
      dialogueTurns,
      pureDialogueRuns: pureRuns.length,
      candidateCount: candidates.length,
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
 * 人物卡 → 判定提示词里的一段清单（只给 OOC 用）。
 *
 * 只列正文里出现过的角色（本名或别名命中）：整部作品的人物卡可能几十张，
 * 全塞进来既费预算又稀释判定焦点。一个都没命中时如实说明，
 * 让模型知道「没有人物卡可依据」，而不是把缺卡当成没写。
 */
function charactersToText(characters, text) {
  const list = Array.isArray(characters) ? characters : [];
  const body = String(text || '');
  if (!list.length) return '（未提供人物卡）';

  const namesOf = (character) =>
    [character.name, ...String(character.aliases || '').split(/[,，、;；|/\s]+/)]
      .map((name) => String(name || '').trim())
      .filter(Boolean);

  const matched = list.filter((character) => namesOf(character).some((name) => body.includes(name)));
  if (!matched.length) return '（本章正文没有出现人物卡中的角色）';

  const clip = (value) => clampText(String(value || '').replace(/\s+/g, ' ').trim(), 60);
  const rows = matched.map((character) => {
    const lines = [`【${character.name}】`];
    if (character.role) lines.push(`身份：${clip(character.role)}`);
    if (character.social_job) lines.push(`职业：${clip(character.social_job)}`);
    const groups = [
      ['生理', [['年龄', character.physio_age], ['外貌', character.physio_looks], ['习惯动作', character.physio_habit]]],
      ['社会', [['出身', character.social_origin], ['阶层', character.social_class], ['关系', character.social_relations]]],
      ['心理', [['最想要', character.psych_want], ['最怕', character.psych_fear], ['坚信', character.psych_belief]]],
    ];
    for (const [label, items] of groups) {
      const parts = items
        .map(([name, value]) => [name, clip(value)])
        .filter((pair) => pair[1])
        .map((pair) => `${pair[0]} ${pair[1]}`);
      if (parts.length) lines.push(`${label}：${parts.join('；')}`);
    }
    if (character.goal) lines.push(`核心目标：${clip(character.goal)}`);
    return lines.join('\n');
  });
  return rows.join('\n\n');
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
    '人物卡（判定 OOC 用，只列正文里出现的角色）：',
    charactersToText(context.characters, text),
    '',
    '确定性候选（本地规则只负责指出可疑位置，不代表结论；核对后该保留就保留）：',
    candidatesToText(detectCandidates({ text, context, rules: ids })),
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
    '- repetitionMeaning 不按次数判：逐次比较「这次和上一次的含义一样吗」，只有含义一样才判 fail；' +
      '含义变了（掩饰→自知掩饰）的重复必须判 pass。',
    '- causalChain / characterIntro 的候选只是提示：核对后动作确有触发、人物确有形象就判 pass，不要照抄候选。',
    '- onstageOpponent 看场上有没有活着的对手当面交锋；sceneDelta 看这场戏结束时局面有没有变。',
    '- ooc 只看「正当」：行为能由人物卡的三组变量（生理/社会/心理）解释就判 pass；' +
      '出场比重、戏份分配这类「相关/比例」问题属编辑建议，不要判 fail。',
    '- paragraphIndex 从 0 开始，按空行分段。',
    '- suggestion 用一句话说明怎么改。',
    '- 只输出一个 JSON 对象，不要 markdown 代码块，不要任何解释。',
    '',
    '输出格式：',
    '{"findings":[{"ruleId":"...","verdict":"pass|fail|uncertain","paragraphIndex":0,"evidence":"原文逐字片段","suggestion":"怎么改，一句话"}]}',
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

    findings.push({
      ruleId: item.ruleId,
      paragraphIndex,
      evidence,
      detail: '模型判定为 fail。',
      suggestion: typeof item.suggestion === 'string' ? item.suggestion.trim() : '',
      severity,
    });
  }

  return {
    findings,
    dropped,
    // 模型输出能不能被解析成 {"findings":[...]}。
    // 解析不了不等于「没有问题」——调用方必须把这种情况当成「未知」，
    // 不能据此把上一轮未解决的条目判成已修复。
    parsed: Boolean(parsed && Array.isArray(parsed.findings)),
  };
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
    merged.set(key, { ...base, evidence });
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
  for (const finding of findings || []) {
    if (!finding || !Number.isInteger(finding.paragraphIndex)) continue;
    if (allowedRules && !allowedRules.has(finding.ruleId)) continue;
    if (!byParagraph.has(finding.paragraphIndex)) {
      byParagraph.set(finding.paragraphIndex, []);
    }
    byParagraph.get(finding.paragraphIndex).push(finding);
  }

  const indexes = [...byParagraph.keys()].sort((a, b) => a - b);
  const blocks = indexes.map((index) => {
    const items = byParagraph.get(index);
    const original = paragraphs[index] === undefined ? '（该段不存在）' : paragraphs[index];
    const hasBlock = items.some((item) => item.severity === 'block');
    const delta = hasBlock ? '±30%' : '±20%';
    const problemLines = items
      .map((item) => `- [${item.ruleId}] ${item.detail}${item.suggestion ? ` 改法：${item.suggestion}` : ''}`)
      .join('\n');
    return [
      `【第 ${index} 段】（字数允许 ${delta}）`,
      '原文：',
      original,
      '问题：',
      problemLines,
    ].join('\n');
  });

  return [
    `你是一名长篇小说修稿员，现在是第 ${round} 轮定点修改。`,
    '请只修改下面列出的段落，逐段给出改后的整段文本。',
    '',
    '硬性约束：',
    '1. 只能修改下面列出的段落，不得改动未列出的段落。',
    '2. 不得增删段落；返回的 revisions 段落序号只能来自下面列出的序号。',
    '3. 不得新增原文没有的人名、地名、道具。',
    '4. 改后每段字数必须控制在原文 ±20% 内；标注为 block 的段落可放宽到 ±30%。',
    '5. 不要输出解释、说明或 markdown，只输出一个 JSON 对象。',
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
function applyRevisions(text, revisions, { maxDelta = 0.2 } = {}) {
  const source = String(text || '');
  const spans = paragraphSpans(source);
  const accepted = new Map();
  const rejected = [];

  for (const revision of Array.isArray(revisions) ? revisions : []) {
    const paragraphIndex = revision && revision.paragraphIndex;
    if (!Number.isInteger(paragraphIndex) || paragraphIndex < 0 || paragraphIndex >= spans.length) {
      rejected.push({ paragraphIndex, reason: '段落下标越界' });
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
 * 汇总成前端结构。status 推导：
 * 未参与本轮 → skipped；无问题 → pass；问题全部修复 → fixed；仍有未解决 → fail。
 *
 * @param {{findings?: Array, rounds?: number, maxRounds?: number, rules?: string[], applied?: Array}} params
 * @returns {Object}
 */
function summarize({ findings = [], rounds = 0, maxRounds = 0, rules, applied = [] } = {}) {
  const activeIds = Array.isArray(rules) ? rules : RULE_DEFS.map((rule) => rule.id);
  const active = new Set(activeIds);
  const list = Array.isArray(findings) ? findings : [];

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
    fixedRuleIds.has(finding.ruleId) || fixedKeys.has(`${finding.ruleId}::${finding.paragraphIndex}`);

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
  detectCandidates,
  evaluateAnchors,
  buildJudgePrompt,
  charactersToText,
  normalizeModelFindings,
  mergeFindings,
  buildRevisionInstruction,
  applyRevisions,
  summarize,
  findingKeyOf,
};
