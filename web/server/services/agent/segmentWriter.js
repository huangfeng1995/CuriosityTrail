'use strict';

/**
 * 分段起稿。
 *
 * 一章不再一次写完：按节拍切成 2–4 拍一组，每组一次调用，写完拼进同一份正文。
 * 这样做的原因很实际——模型在单次调用里写到两三千字就会自己收尾，
 * 预算加到一万也推不动它；只有把「这一章」拆成几次「这一组」，
 * 每次都有明确的段数目标，才到得了 5000 字量级的基线。
 *
 * 这里只放纯编排：分组、指令、拼接、收尾检查、调用上限。
 * 真正发请求由 routes/ai.js 注入，测试可以拿假 runSegment 跑完整流程。
 */

const { countWords } = require('../wordCount');
const { briefWriterBlock } = require('./planBrief');
const { measureSentenceLength, measureDialogueRatio, measureImageryDensity } = require('../style/metrics');
// 形态阈值统一从 profile 取：没配置过的作品拿到的就是原来那套硬编码常量。
const { DEFAULT_PROFILE } = require('./shapeProfile');

/** 每组最多写的节拍数（设计上允许 2–4，取 3 让 8 拍的章也有 3 次推进） */
const MAX_BEATS_PER_GROUP = 3;

/**
 * 全章目标字数与每段目标。
 *
 * 单位必须分开，混用会系统性写长：
 *   - 范文实测（docs/superpowers/baseline/measure.py）：5047 个 countWords
 *     （含标点），其中纯汉字 4433 个。
 *   - 拍目标 targetChars 是「纯汉字」，所以用 4433；
 *   - 全章下限、扩写闸门按作者在编辑器里看到的字数，所以用 5047。
 *
 * 旧实现只有 5000 一个数，既当纯汉字目标又当 countWords 地板：
 * 交付稳定落在 5700 字上下（比范文长 13%），人名/对白/段落的密度分母
 * 也跟着变大，指标看起来处处偏低。这里按实测值拆成两个常量，不改任何
 * 验收阈值。
 */
const SAMPLE_CHAPTER_WORDS = 5047;
const SAMPLE_CHAPTER_CJK = 4433;
const TARGET_CHAPTER_CHARS = SAMPLE_CHAPTER_WORDS;
const TARGET_CHAPTER_CJK = SAMPLE_CHAPTER_CJK;

/** 安全上限：只防跑飞（7000 以上），正常写作不会触发截断。 */
const MAX_CHAPTER_CHARS = 7000;

/** 总调用上限：成本闸门，不随阶段需要临时抬高。 */
const MAX_SEGMENT_CALLS = 8;

/**
 * 显式调用预算表（四类之和 = MAX_SEGMENT_CALLS）。
 *
 * 旧的分配是「先到先得」：起稿每组最多两次（初稿 + 续写），3 组就用掉 6 次，
 * 剩下的 2 次被形态重写吃光，扩写一次都轮不到。线上实测正是这样交付的。
 *
 * 现在按类别切死配额：
 *   - draft 4：3 组初稿 + 最多 1 次续写。续写和扩写做的是同一件事（补字数），
 *     但扩写能按拍点名、能验 80–140 字，所以续写是四类里最低优先级。
 *   - rewrite 2：形态/禁写/缺拍按拍重写，只保最要紧的两组。
 *   - expand 2：内容量扩写，含同拍内部再收敛一次。
 *
 * 固定优先级：起稿初稿（必写）> 扩写（内容量）> 重写（合规）> 续写（补字数）。
 * 续写在起稿阶段就让位；扩写的 2 次在重写阶段被保留，不允许被重写借走。
 */
const SEGMENT_CALL_BUDGET = Object.freeze({
  draft: 4,
  rewrite: 2,
  expand: 2,
});

/** 一组写到目标的这个比例以下，就认为提前收尾。实测 70% 会放过 72% 的短组，提到 80%。 */
const MIN_TARGET_RATIO = 0.8;

/**
 * 阈值写进提示词时的数字格式：去掉多余的 .0，2.1 不能写成 2.10。
 * 只做展示，不参与判定——判定读的是 profile 里的原始数值。
 */
function trimNumber(value, digits = 1) {
  return String(Number(Number(value).toFixed(digits)));
}

/**
 * 段落形态要求（给模型看的那一段）。
 *
 * 基线范文 45 段 / 5047 字，段均 112 字：靠「小场景」成段，而不是把动作、
 * 对白各拆一段。这里给出可执行的硬约束：段数按拍、段长 80–140 字、
 * 禁止连续短段、对白与动作合并、引号统一。
 *
 * 数字全部从 profile 取：作者把「一段大概多长」「对白占比」调走之后，
 * 给模型的约束必须和检查正文的尺子是同一把——否则模型按旧标准写、
 * 代码按新标准判，两边永远打架。默认 profile 下生成的文本与原来的
 * 硬编码常量逐字符相等（由 shapeProfile.test.js 锁死）。
 */
function buildParagraphShapeRules(profile = DEFAULT_PROFILE) {
  const [under, short, main, long, over] = profile.buckets;
  // 范文 5047 字，交付稳定区间取 95%–111%（上沿偏宽：扩写会补字），按百字取整。
  const bandLow = Math.round((profile.chapterWords * 0.95) / 100) * 100;
  const bandHigh = Math.round((profile.chapterWords * 1.11) / 100) * 100;
  const tolerance = profile.beatTolerance;
  const mean = Math.round(profile.paragraphMean);
  const meanLow = Math.round(profile.meanMin);
  const meanHigh = Math.round(profile.meanMax);
  // 占比上限在提示词里说整数（38.9% → 39%），判定仍按 profile 的原始比例。
  const fragmentMax = Math.round(profile.fragmentRatioMax * 100);
  return [
    '## 全章形态（分布校验）',
    `- 全章按长章体量写，总量大致在 ${bandLow}–${bandHigh} 字（含标点）；不要为凑数拉长段落，也不要写到 ${profile.maxChapterChars} 字以上。`,
    `- 每拍段落数必须等于节拍表的段数（允许 ±${tolerance} 段）；不要把一拍压成提纲，也不要把一个动作、一句对白拆成好几段——拆出来的碎段会被代码合并回相邻段。`,
    `- 三条的优先级固定：先把本组字数写够 → 再把每拍段数收到计划 ±${tolerance} → 最后才是段长分布。三者冲突时让段长分布让路，不要为凑 ${profile.paragraphMin}–${profile.paragraphMax} 拆段或拉长段落。`,
    `- 段长按范文分布写，不逐段卡 ${profile.paragraphMin}–${profile.paragraphMax}：${under.label} 约 4%、${short.label} 约 29%、${main.label} 约 47%、${long.label} 约 9%、${over.label} 约 11%（全部含标点）。单段不得超过 ${profile.paragraphHardMax} 字。`,
    `- ${short.label} 字段不超过全章 ${fragmentMax}%；短段要有节奏作用，不能把一个小场景拆成几截。`,
    `- 连续 ${profile.shortRun} 段都 ${under.label} 字才算「碎」；短促反应、单句对白最多连续 ${profile.shortRun - 1} 段，且前后必须有动作或叙述句承接。`,
    `- 段均向范文 ${mean} 字看齐（${meanLow}–${meanHigh}）；不要为凑 ${profile.paragraphMin} 字把短段拉长，也不要为压 ${profile.paragraphHardMax} 字把长段砍成两段。`,
    '- 对白必须与动作/叙述合并在同一段，不得连续独立成段；只有两句以内、且前后有动作句时才允许单独成段。',
    '- 对白写成有主语、有动作、有停顿的整段：同一轮交流合进一段，不要一句一引号、不要一句话配一个反应短句；说话人的动作、神态、对方的反应与停顿都放在同一段里。',
    `- 字数质感按范文控制：≤${profile.shortSentenceMaxChars} 字短句不超过全章 ${Math.round(profile.shortSentenceRatioMax)}%（范文 12.3%）；引号片段不超过 ${Math.round(profile.quoteSpansPerKiloMax)} 处/千字（范文 8.1）；对白占比落在 ${trimNumber(profile.dialogueRatioMin)}%–${trimNumber(profile.dialogueRatioMax)}% 之间（范文 18%），低于下限要把关键交锋写成直接引语，高于上限改成叙述、心理与动作。`,
    `- 比喻不堆叠：全章不超过 ${trimNumber(profile.imageryPerKiloMax)} 处/千字（范文 1.39），同一段最多一个明喻；删掉重复的「像/仿佛/如同」，改用动作、感官与细节。`,
    `- 人物用具体称谓：首次出现给姓名与身份，之后用姓名或稳定称谓；不要用「姓X的/那瘦高的/其中一个」反复指代同一批人（匿名特征指代 ≤${trimNumber(profile.genericRefPerKiloMax)} 处/千字，范文 0）。节拍表「本章具名人物」列出的名字，写到其人时必须原样用姓名，不能改写成「一个年轻吏员」「同行的同伴」。`,
    '- 地点与官署首次出现用具体名称：节拍表「本章具名地点与官署」列出的名字，本组写到就用全称（如「司空府」「曲梁县衙」），不要用「那座官署」「城里」「那边」这类泛称；清单之外的场景沿用本章已有地名，不另造新地名。',
    '- 引号统一用全角 “”，禁止使用「」；关键交流必须写成直接引语：用人物原话，带说话人的动作、神态或对方的反应，不要用「他说他问我是否……」这类转述代替关键对话。',
    '- 每次对话都要推动一次变化：关系、立场、决定或信息，至少变一项；不写只为填充的寒暄。',
    '- 每一拍都要有变量变化、信息增量和代价；关键决定要写决定本身和它要付的代价。',
    '- 本组写到大致够用就停，余下内容留给后面的拍；章末只留一个钩子。',
  ].join('\n');
}

/** 默认 profile 下的形态要求；导出名保持不变，外部与测试都按它比对。 */
const PARAGRAPH_SHAPE_RULES = buildParagraphShapeRules(DEFAULT_PROFILE);

/** 下一组标志事件的最短匹配长度；太短的名词容易误伤。 */
const BOUNDARY_MIN_MARKER_LENGTH = 6;

/**
 * 开头契约：只对第 1 组生效。
 *
 * 实测 4 轮开头都是「天气/地形 → 走路 → 回忆 → 才做选择」，而范文是
 * 「主角拉满弓 → 射偏 → 同伴收箭」：第一句就把人放进必须马上做决定的动作里。
 * 这里不改全章指标，只约束开头的信息顺序：
 *   - 第一句必须是主角动作，环境只在对动作有影响时出现；
 *   - 先显示能力，再显示心软，避免一开场就写成被动犹豫；
 *   - 选择要早，且同伴/对手的反应要造成可见代价；
 *   - 个人背景最多一段、最多 80 字，且由当下动作或物件触发。
 */
const OPENING_CONTRACT = [
  '## 开头契约（只对第 1 组）',
  '- 第一段第一句必须是主角的具体动作，并且同段内让读者看见他此刻要拿下的具体目标（人、物或决定）和挡在前面的具体阻碍；不要用天气、地形、季节、时辰或背景介绍开头，也不要只写取弓、试弦、听风这类准备动作。',
  '- 前 5 段必须进入本章的核心选择，不能把开头写成赶路、追踪、勘察的流程；赶路或勘察最多占两段，第三段起必须有人做出选择。',
  '- 本章的核心选择拍必须落在第 1 组里写完；如果它在后面的拍，把它提前到前 5 段，不能只写准备和铺垫。',
  '- 先让主角显示一次能力（拉弓、瞄准、追踪判断、处置），再让他做出选择；不要一开场就写成犹豫、被动、被同伴带着走。',
  '- 前 5 段内要完成一次选择，并让同伴或对手的反应造成可见代价：失去或差点失去具体的东西（猎物、箭、面子、决定权），不能只是看一眼或说一句风凉话。',
  '- 前 8 段最多一段个人背景（寄养、年龄、乡籍、旧宅），必须由当下的动作或物件触发，不超过 80 字；其余背景留到第一场戏结束之后。',
  '- 第二个人物最迟第 3 段出场，出场时给姓名与身份；主角第一次出场用姓名。',
  '- 第一场戏结束时留一个具体的新问题或新压力，不要用总结、抒情或「他不知道……」收尾。',
].join('\n');

/**
 * 全章当面戏契约。
 *
 * 开头契约只管「前 5 段」的一次选择；实测整章仍可能写成内心独白，
 * 场上没有活着的对手。这条覆盖全章：至少一场当面戏，且戏结束时局面要变。
 */
const ONSTAGE_CONTRACT = [
  '## 全章当面戏（硬约束）',
  '- 全章至少一场戏是主角与在场对手同处一地、当面交锋：对手要说话、要拦、要逼，不能只活在主角的回忆或心里。',
  '- 这场戏结束时局面必须变化：谁占了上风、主角失去了什么、或两人的关系与信息格局变了；只把话说开、局面没变的，不算一场戏。',
  '- 如果本组包含这场戏，变化要落到具体动作或物件上（拿走一样东西、交出半页底稿、被记下名字），不要只用一句「他知道自己输了」。',
].join('\n');

/** 整段去重时只处理够长的段落，避免把「陈默没动。」这种有意重复也删掉。 */const MIN_DEDUPE_PARAGRAPH_CHARS = 12;

/**
 * 续写第一段与已有段落的重合阈值。
 *
 * 续写是从「上一段末尾」往下写的，第一段如果和已有某段高度相似，说明模型
 * 在复述而不是接续；这时整段续写直接丢弃，不再靠后续去重补救。
 */
const RESTATEMENT_SIMILARITY = 0.8;

/** 场景内合并的上限：合并后含标点不超过这个字数。 */
const MERGE_MAX_PARAGRAPH_CHARS = 120;

/** 含直接引语的段落一律不参与合并。 */
const DIRECT_QUOTE_RE = /[「」“”"]/;

/**
 * 段落形态口径，数值全部来自 docs/superpowers/baseline/sample.md 实测，
 * 不要手调，也不要别处另立一套：
 *   - 段长 = countWords，含标点；拍字数目标 = targetChars，纯汉字（不含标点）。
 *   - 交付判定用「分布校验」，不再逐段卡 80–140：范文 45 段里只有 21 段在
 *     80–140，15 段 40–79、9 段超 140（最长 314）。逐段硬拦会把范文判 24/45
 *     违规，模型只能收敛成均匀 112，反而丢掉短句/长段的节奏。
 *
 * 范文实测（含标点）：45 段 / 5047 字 / 段均 112.16 / 中位 105 / 最短 23 / 最长 314。
 * 五区间：<40 2 段 4.4%、40–79 13 段 28.9%、80–140 21 段 46.7%、
 * 141–200 4 段 8.9%、>200 5 段 11.1%。
 */
const SHAPE_PARAGRAPH_MIN = 80; // 仅作扩写内部目标，不再作为交付硬拦
const SHAPE_PARAGRAPH_MAX = 140; // 同上
const SHAPE_BEAT_TOLERANCE = 2;
const SHAPE_SHORT_RUN = 3;

/** 范文实测基线：分布校验的数值必须从这里取，不许手调。 */
const SAMPLE_TOTAL_PARAGRAPHS = 45;
const SAMPLE_MEAN_CHARS = 112.16;
const SAMPLE_MEDIAN_CHARS = 105;
const SAMPLE_MIN_CHARS = 23;
const SAMPLE_MAX_CHARS = 314;
const SAMPLE_BUCKET_COUNTS = Object.freeze({
  under40: 2,
  '40to79': 13,
  '80to140': 21,
  '141to200': 4,
  over200: 5,
});

/** 五区间：<40、40–79、80–140、141–200、>200。 */
const SHAPE_BUCKETS = Object.freeze([
  { key: 'under40', label: '<40', max: 40 },
  { key: '40to79', label: '40–79', max: 80 },
  { key: '80to140', label: '80–140', max: 141 },
  { key: '141to200', label: '141–200', max: 201 },
  { key: 'over200', label: '>200', max: Infinity },
]);

/** 硬拦只有一条：单段 >320（范文最长 314，留 6 字余量）。 */
const SHAPE_HARD_MAX = 320;
/**
 * 合并上限（含标点）：范文段均 112，单段超过 160 就已经离开主力区间。
 *
 * 起稿收段只能合到 160；再往上不允许靠「粘两段」凑计划段数，
 * 那是把 300 字的段落交付给作者。超出部分走拆段，而不是继续合。
 */
const SHAPE_MERGE_MAX = 160;
/** 段均允许偏离范文 ±15%。 */
const SHAPE_MEAN_TOLERANCE = 0.15;
/** 40–79 段占比允许比范文高 10pp。 */
const SHAPE_FRAGMENT_SLACK = 0.10;
/** 连续 3 段都 <40 才算「碎」。 */
const SHAPE_SHORT_FRAGMENT_MAX = 40;
const SAMPLE_40_79_RATIO = SAMPLE_BUCKET_COUNTS['40to79'] / SAMPLE_TOTAL_PARAGRAPHS;
const SHAPE_40_79_MAX_RATIO = SAMPLE_40_79_RATIO + SHAPE_FRAGMENT_SLACK;
const SHAPE_MEAN_MIN = SAMPLE_MEAN_CHARS * (1 - SHAPE_MEAN_TOLERANCE);
const SHAPE_MEAN_MAX = SAMPLE_MEAN_CHARS * (1 + SHAPE_MEAN_TOLERANCE);

/**
 * 文字质感阈值：全部由范文实测 ×1.5 得出，不手调。
 *
 * 线上实测第二章短句 35.45%、引号片段 108 个（范文 41）、对白占比 31.85%，
 * 三项都远超范文；只查段落长度发现不了「对白被切成一句一引号」。
 * 这里把三项纳入同一份形态自检：超限即点名拍、进入分组重写。
 *
 *   - 短句：范文 171 句、≤12 字占 12.28% → 上限 18.4%；
 *   - 引号片段：范文 41 个 / 5047 字 = 8.12 处/千字 → 上限 12.2；
 *   - 对白占比：范文 17.99% → 上限 27.0%。
 *
 * 只做检出与重写指令，不在正文上改标点或强行并句——那不是修文质。
 */
const SAMPLE_SHORT_SENTENCE_RATIO = 12.28;
const SHORT_SENTENCE_RATIO_LIMIT = Math.round(SAMPLE_SHORT_SENTENCE_RATIO * 1.5 * 10) / 10;
const SHORT_SENTENCE_MAX_CHARS = 12;
const SAMPLE_QUOTE_SPANS_PER_KILO = 8.12;
const QUOTE_SPAN_LIMIT = Math.round(SAMPLE_QUOTE_SPANS_PER_KILO * 1.5 * 10) / 10;
const SAMPLE_DIALOGUE_RATIO = 17.99;
const DIALOGUE_RATIO_LIMIT = Math.round(SAMPLE_DIALOGUE_RATIO * 1.5 * 10) / 10;
/**
 * 对白下限：范文 17.99% 允许 -20%，即 14.4%。
 *
 * 上限保留 +50%（27%）是因为原来的失分是「对白过多」；下限用 20%
 * 与段均 ±15% 同一量级，低于它说明把该由对话承载的交锋写成了概述。
 * 两轮实测 13.62%、7.17% 都低于下限，必须触发补对白重写。
 */
const DIALOGUE_RATIO_MIN = Math.round(SAMPLE_DIALOGUE_RATIO * 0.8 * 10) / 10;

/** 全角引号片段：只认 “…”；「」在别处作为违规单独处理。 */
const QUOTE_SPAN_RE = /“[^“”]*”/g;
/** 同一口径的非全局版本，供 test 使用（全局正则的 lastIndex 会串状态）。 */
const QUOTE_SPAN_TEST_RE = /“[^“”]*”/;

/**
 * 比喻与泛称的密度上限，同样来自范文实测。
 *
 *   - 比喻 1.39 处/千字（measure.py 标记词口径）→ 上限 2.1（×1.5）；
 *   - 匿名特征指代 0 处/千字（sample.md 实测）→ 上限 1.0。
 *     只统计「姓周的/那瘦高的」这类**拿匿名特征当固定人物称谓**的写法；
 *     「有人/对方/那人」是正常叙述，不进来，否则会把环境描写误判成泛称。
 *     线上实测 2.75（13 处，主要是姓周的/那瘦高的反复指代同一批人）。
 *
 * 比喻只压堆叠，不禁止使用；匿名指代要求换成具体人名，首次出现给姓名与身份。
 */
const SAMPLE_IMAGERY_PER_KILO = 1.39;
const IMAGERY_LIMIT = Math.round(SAMPLE_IMAGERY_PER_KILO * 1.5 * 10) / 10;
const SAMPLE_GENERIC_REF_PER_KILO = 0;
const GENERIC_REF_LIMIT = 1;
const GENERIC_REF_RE =
  /姓[^，。！？\s]{1,2}的|那(?:个)?(?:瘦高|穿|年轻|年长|灰袍|高个|矮个|中年|年老|站在)[^，。！？\s]{0,6}的|其中一个|另一个人/g;
const GENERIC_REF_TEST_RE =
  /姓[^，。！？\s]{1,2}的|那(?:个)?(?:瘦高|穿|年轻|年长|灰袍|高个|矮个|中年|年老|站在)[^，。！？\s]{0,6}的|其中一个|另一个人/;

/** 交付与日志里显式写出的口径，避免「目标」和「段长」以后又被混用。 */
const SHAPE_MEASURE = Object.freeze({
  paragraphLength: 'countWords（含标点）',
  shotTarget: '纯汉字（不含标点）',
  judge: '分布校验（非逐段 80–140）',
  quality: '短句≤12字/引号片段/对白占比（阈值=范文实测×1.5）',
  summary: '目标=纯汉字、段长=含标点、判定=分布+文字质感',
});

/** 只用于检出，不做替换：作者交稿后由写手改，不静默改作者文字。 */
const CORNER_QUOTE_RE = /[「」]/;
const DIALOGUE_ONLY_RE = /^[“"][^”"]*[”"][。！？!?…]?$/;

/**
 * 短句无损修补：按句边界合并，而不是整组重写。
 *
 * 整组重写一旦砍字超过 15%，就会被 85% 守卫回滚，缺口原样留下；
 * 短句过多属于「句子切得太碎」，同段内把两个相邻短句用逗号接起来即可，
 * 不改词、不改段、不删信息。合并后必须超过 12 字才算数（否则仍是短句）。
 *
 * @param {string} text
 * @param {number} [targetRatio] 目标短句占比，缺省取 profile 的短句上限（默认 18.4）
 * @param {number} [maxJoined] 合并后单句的长度上限，默认 40；后台修补可用更大值
 * @param {boolean} [allowQuotes] 是否允许合并「半个引语」碎片，默认 false
 * @param {object} [profile] 形态阈值档案
 * @returns {{text: string, merged: number}}
 */
function repairShortSentences(
  text,
  targetRatio,
  maxJoined = 40,
  allowQuotes = false,
  profile = DEFAULT_PROFILE
) {
  // 没显式给目标就跟着 profile 走：作者把短句上限调高之后，修补不该还按 18.4 收口。
  const ratio = Number.isFinite(targetRatio) ? targetRatio : profile.shortSentenceRatioMax;
  const shortMaxChars = profile.shortSentenceMaxChars;
  const source = String(text || '');
  const paragraphs = source.split(/\n+/);
  const before = measureSentenceLength(paragraphs.join('\n\n'));
  if (before.count < 20) return { text: source, merged: 0 };
  const shortRatioOf = (shape) => {
    if (!shape.count) return 0;
    const short = shape.sentences.filter((sentence) => sentence.words <= shortMaxChars).length;
    return (short / shape.count) * 100;
  };
  if (shortRatioOf(before) <= ratio) return { text: source, merged: 0 };

  let merged = 0;
  let stop = false;
  for (let p = 0; p < paragraphs.length && !stop; p += 1) {
    // 每段最多合并 40 次：一段塞 40 句短句已经不正常，超过就该走重写。
    for (let guard = 0; guard < 40; guard += 1) {
      const parts = paragraphs[p].match(/[^。！？!?…]+[。！？!?…]?/g) || [];
      let changed = false;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const left = parts[i];
        const right = parts[i + 1];
        // 起稿阶段不动含引号的句子：对白内部并句会改变说话节奏与说话人归属。
        // 后台修补允许合并「半个引语」碎片（左句以句号结尾且没有闭合引号），
        // 例如 “式样不合。 + ”掾吏说。 → “式样不合，”掾吏说。 只动句边界，不删字。
        if (!allowQuotes && (/[“”「」]/.test(left) || /[“”「」]/.test(right))) continue;
        // 含引号时只合并左句以句号直接收尾的「半个引语」；完整引语以 ” 收尾，不碰。
        if (allowQuotes && /[“”「」]/.test(left) && !/[。！？!?…]+$/.test(left)) continue;
        if (!/[。！？!?…]+$/.test(left)) continue;
        const leftWords = countWords(left);
        if (leftWords > shortMaxChars) continue;
        const joined = `${left.replace(/[。！？!?…]+$/, '，')}${right}`;
        const joinedWords = countWords(joined);
        // 合并后还是短句就没有意义；超过上限又会变成另一个极端。
        if (joinedWords <= shortMaxChars || joinedWords > maxJoined) continue;
        paragraphs[p] = paragraphs[p].replace(left + right, joined);
        merged += 1;
        changed = true;
        break;
      }
      if (!changed) break;
      const current = measureSentenceLength(paragraphs.join('\n\n'));
      if (shortRatioOf(current) <= ratio) {
        stop = true;
        break;
      }
    }
  }
  return { text: paragraphs.join('\n\n'), merged };
}

/**
 * 交付阻断用的形态缺口描述：逐项写清实际值、阈值与差多少。
 *
 * 只写「形态不合规」等于让作者猜；轮 A 的教训是短句 25.11% 被回滚后
 * 仍然原样交付，作者根本不知道差在哪。
 */
const SHAPE_SHORTFALL_LABELS = {
  count: '每拍段数',
  too_long: '单段超长',
  fragment_ratio: '40–79 字短段占比',
  short_run: '连续短段',
  avg: '段均字数',
  dialogue_stack: '对白连续独立成段',
  corner_quote: '角引号「」',
  short_sentence: '短句占比',
  quote_density: '引号片段密度',
  dialogue_ratio: '对白占比',
  dialogue_low: '对白占比',
  imagery_density: '比喻密度',
  generic_reference: '匿名特征指代',
};
function formatShapeShortfall(rows, profile = DEFAULT_PROFILE) {
  // 短段区间的名字跟着 profile 走：作者把段均调大之后，「40–79」就不再是短段。
  const shortBucketLabel = profile.buckets[1].label;
  return (rows || [])
    .map((row) => {
      const label = row.kind === 'fragment_ratio'
        ? `${shortBucketLabel} 字短段占比`
        : (SHAPE_SHORTFALL_LABELS[row.kind] || row.kind);
      if (row.kind === 'count') {
        return `${label} ${row.actual} 段（计划 ${row.expected}，允差 ±${row.tolerance}）`;
      }
      if (row.kind === 'too_long') {
        return `${label} ${row.chars} 字（上限 ${row.limit}，第 ${Number(row.index) + 1} 段）`;
      }
      if (row.kind === 'short_run') {
        return `${label} ${row.run} 段（第 ${Number(row.index) + 1} 段起，允许最多 ${profile.shortRun - 1} 段）`;
      }
      if (row.kind === 'dialogue_stack') {
        return `${label} ${row.run} 段（第 ${Number(row.index) + 1} 段起，允许最多 2 段）`;
      }
      if (row.kind === 'avg') {
        const range = Array.isArray(row.range) ? row.range : [];
        return `${label} ${row.mean} 字（应在 ${range[0]}–${range[1]}）`;
      }
      if (row.kind === 'corner_quote') {
        return `${label}（第 ${Number(row.index) + 1} 段，应改成全角 “”）`;
      }
      if (row.kind === 'fragment_ratio') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%）`;
      }
      if (row.kind === 'short_sentence') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%，多 ${Math.max(0, row.ratio - row.limit).toFixed(1)}pp）`;
      }
      if (row.kind === 'dialogue_ratio') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%，多 ${Math.max(0, row.ratio - row.limit).toFixed(1)}pp）`;
      }
      if (row.kind === 'dialogue_low') {
        return `${label} ${row.ratio}%（下限 ${row.limit}%，差 ${Math.max(
          0,
          row.limit - row.ratio
        ).toFixed(1)}pp，约 ${row.deficitChars || 0} 字引语）`;
      }
      if (row.kind === 'imagery_density' || row.kind === 'quote_density' || row.kind === 'generic_reference') {
        // 密度差值用两位小数：2.14 对 2.1 只多 0.04，保留一位会显示成「多 0.0」。
        return `${label} ${row.perKilo} 处/千字（上限 ${row.limit}，多 ${Math.max(
          0,
          row.perKilo - row.limit
        ).toFixed(2)}）`;
      }
      return label;
    })
    .join('；');
}

/**
 * 场景切换的保守识别：只认开头的时间/地点提示语。
 *
 * 认错方向的代价不对称——漏判最多少合并一处，误判会把两个场景粘在一起。
 * 所以这里只收明确的转场词，不做语义猜测。
 */
const SCENE_SHIFT_RE =
  /^(?:第二天|次日|翌日|隔天|当晚|当天晚上|当天夜里|夜里|半夜|凌晨|清晨|早晨|早上|上午|中午|午后|下午|傍晚|天黑|入夜|半小时后|一小时后|两小时后|几个小时后|几分钟后|过了一会儿|与此同时|同一时间|另一边|镜头一转|回到)/;

/** 中间组禁止的收尾语气。命中就当作提前收尾，续写一次并清掉尾句。 */
const CLOSING_RE = /就这样|从此以后|从此|这一天(?:就)?(?:结束|过去)|日子就这样|一切归于平静/;

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tailParagraphs(text, n = 3) {
  const paragraphs = splitParagraphs(text);
  return paragraphs.slice(-n).join('\n\n');
}

function normalizedParagraph(text) {
  return String(text || '').replace(/\s+/g, '').trim();
}

function bigramCounts(normalized) {
  const counts = new Map();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const gram = normalized.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

/**
 * 两段的字符重合度（按二元组、允许重复计数）。
 *
 * 用「重合二元组 / 较短一段的二元组总数」而不是整段是否相等，
 * 这样改几个字、换标点的复述也能被抓住。
 */
function paragraphSimilarity(a, b) {
  const left = normalizedParagraph(a);
  const right = normalizedParagraph(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;

  const leftCounts = bigramCounts(left);
  const rightCounts = bigramCounts(right);
  let shared = 0;
  for (const [gram, count] of leftCounts) {
    const other = rightCounts.get(gram) || 0;
    if (other) shared += Math.min(count, other);
  }
  return shared / Math.min(left.length - 1, right.length - 1);
}

/** 续写返回的第一段是不是在复述已有段落。 */
function isRestatement(addedText, existingText) {
  const first = splitParagraphs(addedText)[0] || '';
  if (normalizedParagraph(first).length < MIN_DEDUPE_PARAGRAPH_CHARS) return false;
  return splitParagraphs(existingText).some((paragraph) => {
    if (normalizedParagraph(paragraph).length < MIN_DEDUPE_PARAGRAPH_CHARS) return false;
    return paragraphSimilarity(first, paragraph) >= RESTATEMENT_SIMILARITY;
  });
}

/**
 * 续写锚点：只给最后一个完整场景的最后一段；这段太长时取最后两三句。
 *
 * 续写调用只看这一小段，不看整组正文，避免模型顺着已写内容重讲一遍。
 */
function continuationAnchor(text, profile = DEFAULT_PROFILE) {
  const last = splitParagraphs(text).pop() || '';
  if (!last) return '';
  if (countWords(last) <= profile.sceneMergeMax) return last;

  const sentences = last.split(/(?<=[。！？!?])/).filter(Boolean);
  return sentences.slice(-2).join('').trim() || last;
}

/**
 * 从节拍字段里提炼下一组的「标志事件」。
 *
 * 只取够长的完整短语，不做分词：短名词（「照片」「庙祝」）可能是本组也要用的，
 * 拿它们做边界会把正常内容误截掉。
 */
function beatMarkers(beat) {
  const markers = new Set();
  for (const field of ['endHook', 'infoGain', 'goal', 'obstacle', 'cost']) {
    const value = String(beat?.[field] || '').trim();
    if (!value) continue;
    if (value.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(value);
    for (const piece of value.split(/[，。；：、,.;:!?！？\s]+/)) {
      const trimmed = piece.trim();
      if (trimmed.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(trimmed);
    }
  }
  const to = String(beat?.delta?.to || '').trim();
  if (to.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(to);
  return [...markers];
}

/** 下一组标志事件在本组正文里第一次出现的位置。 */
function findBoundaryHit(content, group, next) {
  const ownMarkers = new Set(group.beats.flatMap(beatMarkers));
  let hit = null;
  for (const beat of next.beats) {
    for (const marker of beatMarkers(beat)) {
      if (ownMarkers.has(marker)) continue;
      const index = content.indexOf(marker);
      if (index >= 0 && (!hit || index < hit.index)) {
        hit = { index, marker, beatId: beat.id };
      }
    }
  }
  return hit;
}

function paragraphIndexAt(text, charIndex) {
  const paragraphs = splitParagraphs(text);
  let from = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    const start = text.indexOf(paragraphs[i], from);
    if (start < 0) continue;
    const end = start + paragraphs[i].length;
    if (charIndex >= start && charIndex < end) return i;
    from = end;
  }
  return -1;
}

/**
 * 组边界的代码侧硬约束：本组正文一旦写到下一组的标志事件，就在标志事件前截断。
 *
 * 提示词里也会写边界，但模型经常为了写顺把下一组的内容提前写掉；只靠提示词
 * 不可靠。这里按完整段落回退，截断后缺的拍交给覆盖自检去重写。
 */
function enforceGroupBoundary({ content, group, groups }) {
  const text = String(content || '').trim();
  const untouched = {
    content: text,
    boundaryTrimmed: false,
    boundaryConflict: false,
    boundaryMarker: '',
    boundaryBeatId: '',
    boundaryDroppedChars: 0,
  };
  if (!text) return untouched;

  const next = groups.find((g) => g.index === group.index + 1);
  if (!next) return untouched;

  const hit = findBoundaryHit(text, group, next);
  if (!hit) return untouched;

  const paragraphs = splitParagraphs(text);
  const index = paragraphIndexAt(text, hit.index);
  if (index > 0) {
    const kept = paragraphs.slice(0, index).join('\n\n');
    return {
      content: kept,
      boundaryTrimmed: true,
      boundaryConflict: false,
      boundaryMarker: hit.marker,
      boundaryBeatId: hit.beatId,
      boundaryDroppedChars: countWords(text) - countWords(kept),
    };
  }

  // 标志事件落在第一段：保留它前面已经写完整的句子；一句都不剩才算冲突。
  const before = text.slice(0, hit.index);
  const cut = Math.max(
    before.lastIndexOf('。'),
    before.lastIndexOf('！'),
    before.lastIndexOf('？'),
    before.lastIndexOf('”'),
    before.lastIndexOf('」')
  );
  const kept = cut >= 0 ? before.slice(0, cut + 1).trim() : '';
  if (kept) {
    return {
      content: kept,
      boundaryTrimmed: true,
      boundaryConflict: false,
      boundaryMarker: hit.marker,
      boundaryBeatId: hit.beatId,
      boundaryDroppedChars: countWords(text) - countWords(kept),
    };
  }

  return {
    ...untouched,
    boundaryConflict: true,
    boundaryMarker: hit.marker,
    boundaryBeatId: hit.beatId,
  };
}

/**
 * 按节拍分组。组数取 ceil(n/3)，余数分给前面的组，
 * 保证每组 2–4 拍（n≥4 时；n<4 时只有一组）。
 */
function planSegments(plan, profile = DEFAULT_PROFILE) {
  const beats = Array.isArray(plan?.beats) ? plan.beats : [];
  if (!beats.length) return [];

  const groupCount = Math.max(1, Math.ceil(beats.length / MAX_BEATS_PER_GROUP));
  const base = Math.floor(beats.length / groupCount);
  const remainder = beats.length % groupCount;

  const plannedParagraphs = beats.reduce(
    (sum, beat) => sum + (Number(beat.paragraphs) || 0),
    0
  );
  // 组目标只按"这一组占全章计划段数的比例"分预算，不再反推每段均值。
  // 用纯汉字目标（4433）分配，因为 targetChars 的口径是纯汉字。
  const charsPerPlannedParagraph = profile.chapterCjk / Math.max(1, plannedParagraphs);

  const groups = [];
  let cursor = 0;
  for (let i = 0; i < groupCount; i += 1) {
    const size = base + (i < remainder ? 1 : 0);
    const slice = beats.slice(cursor, cursor + size);
    cursor += size;
    const targetParagraphs = slice.reduce((sum, beat) => sum + (Number(beat.paragraphs) || 0), 0);
    groups.push({
      index: i,
      isLast: i === groupCount - 1,
      beats: slice,
      beatIds: slice.map((b) => b.id),
      targetParagraphs,
      targetChars: Math.round(targetParagraphs * charsPerPlannedParagraph),
      content: '',
      called: false,
      continued: false,
    });
  }
  return groups;
}

function beatSummary(beats) {
  return beats
    .map(
      (b) =>
        `${b.id}【${b.type}】目标：${b.goal}；阻碍：${b.obstacle}；代价：${b.cost}；` +
        `变量：${b.delta.variable}从「${b.delta.from}」到「${b.delta.to}」；` +
        `本拍写 ${b.paragraphs}±2 段、占全章约 ${b.wordShare ?? '未定'}%；` +
        `收在小钩子：${b.endHook}`
    )
    .join('\n');
}

/**
 * 篇幅未完成线：该拍纯汉字不足计划目标的 85%，视为写手没把分到的份额写足。
 *
 * 判定必须用「目标汉字数」，不能用 wordShare（那是份额百分比）：
 * B3 的 30 是 30%，不是 30 字；拿它乘 0.85 得到的 25.5 永远小于实际字数，
 * 扩写会一直判不触发。
 */
const SHOT_FILL_RATIO = 0.85;

/** 某拍的计划目标汉字数：优先取计划里的 targetChars，老计划按份额折算。 */
function beatTargetChars(beat, profile = DEFAULT_PROFILE) {
  const explicit = Number(beat && beat.targetChars);
  if (Number.isFinite(explicit) && explicit > 0) return Math.round(explicit);
  const share = Number(beat && beat.wordShare);
  if (Number.isFinite(share) && share > 0) {
    return Math.round((share / 100) * profile.chapterCjk);
  }
  return 0;
}

/**
 * 按拍对齐「实际纯汉字数 / 计划目标汉字数」。
 *
 * report 来自 beatPlan.checkWordShares，chars 已是纯汉字计数（不含标点），
 * 与 groupQuotaBlock 给写手的目标口径一致。
 *
 * @param {Object} plan 节拍表
 * @param {Object} report checkWordShares 的输出
 * @param {Object} [profile] 形态阈值档案（只用到全章纯汉字目标）
 * @returns {Array<{id: string, chars: number, target: number}>}
 */
function shotCharStats(plan, report, profile = DEFAULT_PROFILE) {
  const targets = new Map(
    (plan && Array.isArray(plan.beats) ? plan.beats : []).map((beat) => [
      beat.id,
      beatTargetChars(beat, profile),
    ])
  );
  return (report && Array.isArray(report.beats) ? report.beats : []).map((row) => ({
    id: row.id,
    chars: Number(row.chars) || 0,
    target: targets.get(row.id) || 0,
  }));
}

/** 不足目标 ratio（默认 85%）的拍，返回实际/目标汉字数，供扩写指令与自检共用。 */
function findShortShots(plan, report, ratio = SHOT_FILL_RATIO, profile = DEFAULT_PROFILE) {
  return shotCharStats(plan, report, profile).filter(
    (shot) => shot.target > 0 && shot.chars < Math.round(shot.target * ratio)
  );
}

/**
 * 全章字数低于 5000 时要扩写的拍。
 *
 * 旧逻辑只看单拍是否低于目标的 85%：全章 4735 字（94.7%）时每一拍都可能
 * 刚好达标，扩写一次都不会触发，最后靠一次起稿定输赢。这里补一层全章闸门：
 * 总字数不足 5000，就按「缺口 / 该拍剩余额度」挑出最该补的拍，交给同一套
 * 追加式扩写；各拍都已到目标（计划本身配额不足）时，挑字数最多的一拍
 * 把整段缺口记在它头上，仍然要真跑一次扩写。
 *
 * @returns {Array<{id: string, chars: number, target: number}>}
 */
function findChapterDeficitShots(plan, report, floor = TARGET_CHAPTER_CHARS, profile = DEFAULT_PROFILE) {
  const rows = shotCharStats(plan, report, profile);
  const cjkTotal = rows.reduce((sum, row) => sum + row.chars, 0);
  // 5000 是作者口径的 countWords（含标点）；拍目标 targetChars 是纯汉字。
  // 把 countWords 地板按本章自身的汉字比例折成汉字地板，避免用 5000 汉字
  // 去要求约 5500 字（含标点），把本来就够长的章再拉长一轮。
  const countTotal = Number(report && report.countTotal) || 0;
  const cjkFloor = countTotal > 0
    ? Math.ceil((floor * cjkTotal) / countTotal)
    : floor;
  if (cjkTotal >= cjkFloor) return [];
  let gap = cjkFloor - cjkTotal;

  const picked = [];
  const headroom = rows
    .map((row) => ({ ...row, room: Math.max(0, row.target - row.chars) }))
    .filter((row) => row.room > 0)
    .sort((a, b) => b.room - a.room);
  for (const row of headroom) {
    if (gap <= 0) break;
    picked.push({ id: row.id, chars: row.chars, target: row.target });
    gap -= row.room;
  }

  if (!picked.length && rows.length) {
    const biggest = [...rows].sort((a, b) => b.chars - a.chars)[0];
    picked.push({ id: biggest.id, chars: biggest.chars, target: biggest.chars + gap });
  }
  return picked;
}

/**
 * 交付时的篇幅自检。
 *
 * 扩写过的拍：低于目标 95% 才记（95%–100% 的尾差不再打扰作者）；
 * 没扩写（预算不够/未触发）的拍：低于 85% 才记。
 *
 * @param {Object} plan
 * @param {Object} report
 * @param {Array<string>} expandedIds 本次实际扩写过的拍号
 * @returns {Array<{beatId: string, chars: number, target: number, note: string}>}
 */
function underFilledShots(plan, report, expandedIds = [], profile = DEFAULT_PROFILE) {
  const expanded = new Set(expandedIds || []);
  return shotCharStats(plan, report, profile)
    .filter((shot) => {
      if (shot.target <= 0 || shot.chars >= shot.target) return false;
      const line = expanded.has(shot.id) ? SHOT_RECORD_RATIO : SHOT_FILL_RATIO;
      return shot.chars < Math.round(shot.target * line);
    })
    .map((shot) => ({
      beatId: shot.id,
      chars: shot.chars,
      target: shot.target,
      note: `【篇幅自检：第${shot.id}拍 ${shot.chars}/${shot.target}】`,
    }));
}

/**
 * 本组各拍的篇幅配额（纯汉字）。
 *
 * 组级总字数会被写手平均摊开：身世拍分到 30%，落到正文就变成 19%。
 * 这里把目标汉字数与段数区间逐拍写死，并给出 85% 的未完成线。
 *
 * @param {Array<Object>} beats
 * @param {Object} [profile] 形态阈值档案
 * @returns {string}
 */
function groupQuotaBlock(beats, profile = DEFAULT_PROFILE) {
  const shortLabel = profile.buckets[1].label;
  const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
  const rows = (beats || [])
    .filter((beat) => beat && beat.id)
    .map((beat) => {
      const share = Number(beat.wordShare);
      const target = Number(beat.targetChars) || (share ? Math.round((share / 100) * profile.chapterCjk) : 0);
      const paras = Number(beat.paragraphs) || 0;
      const low = target ? Math.round(target * 0.85) : 0;
      const range = paras ? `段数 ${Math.max(1, paras - 2)}–${paras + 2} 段` : '按计划段数';
      const floor = low ? `不足 ${low} 字视为未完成` : '写到目标就停';
      return (
        `- ${beat.id}（${beat.function || beat.type}）：目标 ${target || '未定'} 个汉字（纯汉字不含标点），` +
        `${range}，每段按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}，单段不超 ${profile.paragraphHardMax}），${floor}。`
      );
    });
  return rows.length ? `## 本组各拍目标（纯汉字，不含标点）\n${rows.join('\n')}` : '';
}

/**
 * 本组对白配额。
 *
 * 只给比例（14.4%–27%）时，模型仍会把整组写成叙述：轮 2 实测 7.85%，
 * 判定触发了重写却补不上。这里按本组目标字数把下限折成可执行的汉字数，
 * 让「补对白」有一个明确的数，而不是形容词。
 */
function groupDialogueQuota(group, profile = DEFAULT_PROFILE) {
  const target = Number(group && group.targetChars) || 0;
  if (!target) return '';
  const minChars = Math.ceil((target * profile.dialogueRatioMin) / 100);
  const rounds = Math.max(2, Math.round(minChars / 60));
  return [
    '## 本组对白配额（硬约束）',
    `本组至少要有 ${minChars} 个汉字写在直接引语里（全角 “…” 内；按全章下限 ${profile.dialogueRatioMin}% × 本组目标 ${target} 字折算），` +
      `约 ${rounds} 轮有来有回的交锋。每一轮都要带说话人的动作、神态或对方的反应，` +
      '关键交锋不得用「他说……」「问他是否……」转述代替；补对白不是加寒暄，也不把已有叙述整段改写成对白。',
  ].join('\n');
}

/** 把下一组的标志事件写进指令，明确本组只能写到哪里。 */
function buildBoundaryBlock({ group, groups }) {
  const next = groups.find((g) => g.index === group.index + 1);
  if (!next) return '';

  const lastBeat = group.beats[group.beats.length - 1];
  const firstBeat = next.beats[0];
  const forbidden = [firstBeat.endHook, firstBeat.infoGain]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  return [
    '## 本组硬边界',
    `- 本组最后一拍收在：${lastBeat.endHook}`,
    `- 下一组第一拍是：${firstBeat.goal}；它的标志事件是：${firstBeat.endHook}。`,
    forbidden.length
      ? `- 以下内容属于下一组，本组正文里不得出现：${forbidden.join('；')}。`
      : '',
    '- 写完本组最后一拍的收束动作就停，不要为了写顺把下一组的内容提前写掉。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 从上一个场景的最后一个动作接续，禁止复述已经写完的内容。 */
function buildHandoffRules({ from = '上一组' } = {}) {
  return [
    '## 接续硬要求',
    '- 不得复述已完成内容：不要重讲刚才的报告、对话或人物背景，不要用总结句回顾。',
    `- 开头第一句必须接着${from}最后一个完整场景的最后一个动作往下写；不要从「回忆」「找灵感」「重新交代」的角度重开。`,
  ].join('\n');
}

/**
 * 交稿前自检清单。
 *
 * 只核对编排与可读性，不再核对段均、段数、对白占比这类门槛——
 * 那些数字只作为事后诊断，写的时候不追指标。
 */
function buildSelfCheck(group, profile = DEFAULT_PROFILE) {
  const softMin = Math.round(group.targetChars * 0.9);
  const softMax = Math.round(group.targetChars * 1.1);
  const shortLabel = profile.buckets[1].label;
  const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
  return [
    '## 交稿前自检（对照这几条，不合格就改）',
    `- 本组总量大致在 ${softMin}–${softMax} 个汉字（纯汉字，不含标点）就够了，不要为凑字数拉长段落。`,
    '- 每一拍都要有变量变化、信息增量和代价；关键决定要写决定本身和它的代价。',
    `- 段数按本组各拍计划（±2 段）；段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}），不要连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字，单段不超 ${profile.paragraphHardMax} 字。`,
    '- 对白与动作/叙述合并在同一段，不得连续独立成段；引号统一用全角 “”，禁止使用「」。',
    '- 关键交流用带引号的直接引语，有说话人的动作或神态承接；不要转述成「他说他问我是否」。',
    '- 每次对话都要推动一次变化，不写只为填充的寒暄。',
    group.isLast
      ? '- 只在最后一段留一个章末钩子，不要展开后续情节。'
      : '- 不准出现收尾语气，不准埋章末钩子。',
  ].join('\n');
}

/**
 * 交付只发生一次的硬约束。
 *
 * 不写抽象句：直接给拍号。包含该拍的组负责交付一次，其他组只保留预备动作。
 */
function handoverOnceRule(brief, group) {
  const beat = brief && typeof brief.handoverBeat === 'string' ? brief.handoverBeat.trim() : '';
  if (!beat) return '';
  const contains = Boolean(group && (group.beatIds || []).includes(beat));
  if (contains) {
    return `本章交付只发生一次，就落在本组的 ${beat} 拍；本组其他拍和后面各组不得重复托付话或重复交割，最多保留递、接、握住手这类预备动作。`;
  }
  return `本章交付只发生一次，已在第 ${beat} 拍完成；本组不要重复托付或重复交割，最多保留递、接、握住手这类预备动作。`;
}

/**
 * 本章不要重复的旧事件。
 *
 * 规划器会列出上一章已经写过的事件（plan.avoidRepeat），但那是给规划器
 * 自己的备忘；写手不看到，就会把同样的场景再演一遍。这里把它变成写手
 * 能执行的硬约束：只许一句话交代后果，不许换说法重讲。
 */
function avoidRepeatBlock(plan) {
  const items = plan && Array.isArray(plan.avoidRepeat)
    ? plan.avoidRepeat.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!items.length) return '';
  return [
    '## 本章不要重复的旧事件（硬约束）',
    ...items.map((item) => `- ${item}`),
    '这些事件上一章已经写过；本章不得重演、不得换个说法再讲一遍，只能一句话交代后果。',
  ].join('\n');
}

/**
 * 前情账本（P2）。
 *
 * 尾三段只能记住「上一组最后写了什么」，记不住已经发生过的事件、用过的道具、
 * 说过的原话和当前时间地点。写手于是在下一组重演同一件事，或者把时间倒回去
 * 重新交代。这里在每组写完后从已写正文与节拍里提炼一份短账本，随下一组指令传入；
 * 尾三段照旧保留，但不再是唯一记忆。
 */
const LEDGER_MAX_EVENTS = 6;
const LEDGER_MAX_PROPS = 8;
const LEDGER_MAX_QUOTES = 3;
const LEDGER_MAX_PERSONS = 6;
const LEDGER_QUOTE_RE = /[“"]([^”"\n]{4,40})[”"]|「([^」\n]{4,40})」/g;

function normalizeEntityName(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

/** 最近一次明确的时间/地点转场提示语；找不到就返回空串。 */
function latestSceneShift(text) {
  const paragraphs = splitParagraphs(text);
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    if (SCENE_SHIFT_RE.test(paragraphs[i])) return paragraphs[i].slice(0, 24);
  }
  return '';
}

/** 已写正文里的关键原话：只留全角/半角引号内 4–40 字、去重后的最后三条。 */
function recentQuotes(text) {
  const quotes = [];
  const seen = new Set();
  LEDGER_QUOTE_RE.lastIndex = 0;
  let match;
  while ((match = LEDGER_QUOTE_RE.exec(String(text || '')))) {
    const quote = (match[1] || match[2] || '').trim();
    if (!quote || seen.has(quote)) continue;
    seen.add(quote);
    quotes.push(quote);
  }
  return quotes.slice(-LEDGER_MAX_QUOTES);
}

/**
 * 为下一组生成账本。没有已写组时返回 null（第一组不需要前情）。
 *
 * @param {Object} params
 * @param {Array} params.groups 分组快照（含已写 content）
 * @param {number} params.groupIndex 即将写的组序号
 * @param {string[]} [params.characters] 人物卡里的姓名/别名，用来区分人物与道具
 */
function buildGroupLedger({ groups, groupIndex, characters = [] }) {
  const done = (groups || []).filter((g) => g.index < groupIndex && String(g.content || '').trim());
  if (!done.length) return null;

  const events = done
    .flatMap((group) =>
      group.beats.map((beat) => `${beat.id}：${String(beat.goal || '').trim()}`)
    )
    .filter((line) => normalizedParagraph(line).length > 4)
    .slice(-LEDGER_MAX_EVENTS);

  const names = (characters || [])
    .map(normalizeEntityName)
    .filter((name) => name.length >= 2);
  const nameSet = new Set(names);
  const transcripts = done.map((group) => group.content).join('\n\n');

  // 道具/细节只记「确实在正文里出现过」的拍实体，避免把没写的计划当成已发生。
  const props = [];
  const propSeen = new Set();
  for (const group of done) {
    for (const beat of group.beats) {
      for (const entity of beat.entities || []) {
        const name = normalizeEntityName(entity);
        if (!name || name.length > 16 || nameSet.has(name) || propSeen.has(name)) continue;
        if (!transcripts.includes(name)) continue;
        propSeen.add(name);
        props.push(name);
      }
    }
  }

  const lastGroup = done[done.length - 1];
  const lastText = String(lastGroup.content || '');
  const present = names.filter((name) => lastText.includes(name)).slice(0, LEDGER_MAX_PERSONS);
  // 人物卡没收录、但最后一组确实在写的实体：只收够短的，避免把整句台词当人名。
  const extra = (lastGroup.beats || [])
    .flatMap((beat) => beat.entities || [])
    .map(normalizeEntityName)
    .filter(
      (name) =>
        name.length >= 2 &&
        name.length <= 4 &&
        !present.includes(name) &&
        !propSeen.has(name) &&
        lastText.includes(name)
    )
    .slice(0, Math.max(0, LEDGER_MAX_PERSONS - present.length));

  return {
    events,
    props: props.slice(-LEDGER_MAX_PROPS),
    quotes: recentQuotes(transcripts),
    timePlace: latestSceneShift(transcripts),
    present: [...present, ...extra],
  };
}

/** 账本转成指令块；没有账本就返回空串。 */
function ledgerBlock(ledger) {
  if (!ledger) return '';
  const lines = [
    '## 前情账本（已经发生，不得重演、不得倒回）',
    '- 已完成事件：',
    ...(ledger.events.length ? ledger.events.map((item) => `  - ${item}`) : ['  - （无）']),
    `- 已用过的道具与细节：${ledger.props.length ? ledger.props.join('、') : '（暂无新增）'}`,
  ];
  if (ledger.quotes.length) {
    lines.push('- 说过的关键原话：');
    lines.push(...ledger.quotes.map((quote) => `  - “${quote}”`));
  } else {
    lines.push('- 说过的关键原话：（暂无）');
  }
  lines.push(
    `- 当前时间地点：${ledger.timePlace || '沿用上文，未标注新的时间地点'}`,
    `- 在场人物：${ledger.present.length ? ledger.present.join('、') : '未标注'}`,
    '本组从账本最后的状态接着写；以上内容已经发生，不要重讲，也不要回到更早的时间点。'
  );
  return lines.join('\n');
}

/** 重复判定只认够长的整句：短句（「陈默没动。」）可能是有意重复。 */
const MIN_REPEAT_SENTENCE_CHARS = 16;
/** 与上一组尾段相似到这个比例，就算重演了已经写过的动作。 */
const REPEAT_SIMILARITY = 0.7;
/**
 * 后一组开头的倒叙/时间倒回标志。
 *
 * 只认明确的回溯说法；「第二天」「回到办公室」这类正常顺叙与地点转移不算。
 */
const TIME_REVERSAL_RE =
  /^(?:时间(?:回到|倒回)|闪回|倒叙|镜头(?:回到|倒回)|话说|多年(?:前|以前)|几年(?:前|以前)|几天前|前一天|昨天|昨晚|上周|上个月|去年|当年|那时|彼时|小时候|[一二三四五六七八九十百两几\d]+(?:小时|天|日|周|星期|个月|年)前|回到[一二三四五六七八九十百两几\d]+(?:小时|天|日|周|星期|个月|年)前)/;

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？!?…])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** 组内第 N 段属于哪一拍；映射不出来时退回本组第一拍。 */
function beatIdAtParagraph(group, paragraphIndex) {
  const paragraphs = splitParagraphs(group.content);
  const ranges = beatParagraphRanges(group.beats, paragraphs.length);
  const beatIndex = ranges.findIndex(([from, to]) => paragraphIndex >= from && paragraphIndex < to);
  const beat = beatIndex >= 0 ? group.beats[beatIndex] : group.beats[0];
  return beat ? beat.id : '';
}

/**
 * 拼接后检查两类连续性问题（P2）。
 *
 *   ① 后一组的前两段里，出现与前面任意一组尾段高度相似的整句——已完成的动作被重演。
 *   ② 后一组第一段以倒叙/时间倒回标志开头——回到了前一组之前的时间点。
 *
 * 只返回问题与受影响拍；重写交给现有的 rewriteMissingGroups，不在这里改正文。
 */
function detectContinuityIssues({ groups }) {
  const sorted = [...(groups || [])].sort((a, b) => a.index - b.index);
  const issues = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    const paragraphs = splitParagraphs(next.content);
    if (!paragraphs.length) continue;
    const head = paragraphs.slice(0, 2);
    const earlier = sorted.slice(0, i).map((group) => ({
      index: group.index,
      paragraphs: splitParagraphs(group.content),
    }));

    let repeat = null;
    for (let p = 0; p < head.length && !repeat; p += 1) {
      for (const sentence of splitSentences(head[p])) {
        if (normalizedParagraph(sentence).length < MIN_REPEAT_SENTENCE_CHARS) continue;
        const hit = earlier.find((group) => {
          const matches = group.paragraphs.filter(
            (paragraph) => paragraphSimilarity(sentence, paragraph) >= REPEAT_SIMILARITY
          );
          // 同一句在上一组里反复出现，是环境/套话式的重复描写，不是「动作被重演」；
          // 只认在上一组尾段里只说过一次的整句。
          return matches.length === 1 && group.paragraphs.slice(-3).includes(matches[0]);
        });
        if (hit) {
          repeat = {
            group: next.index,
            beatIds: [beatIdAtParagraph(next, p)].filter(Boolean),
            kind: 'repeat',
            evidence: sentence.slice(0, 60),
            against: hit.index,
          };
          break;
        }
      }
    }
    if (repeat) issues.push(repeat);

    const opening = head[0].trim();
    if (TIME_REVERSAL_RE.test(opening)) {
      issues.push({
        group: next.index,
        beatIds: [(next.beats[0] || {}).id].filter(Boolean),
        kind: 'timeline',
        evidence: opening.slice(0, 40),
        against: sorted[i - 1].index,
      });
    }
  }
  return issues;
}

/**
 * 全章连续性检测（HP14 修复二）。
 *
 * 组边界检查只能看到「下一组开头两段」，同一组内部整场戏重演、
 * 时间倒回去都报不出来（实测第 2 章把「登记 + 接风宴 + 席散」写了两遍，
 * 旧检查返回 0 条）。这里按整章扫描，四条信号：
 *   1. 同一句对白（≥5 字）在相隔 ≥3 段的两处逐字重复；
 *   2. 非相邻段落相似度 ≥0.55（换了措辞的整段重演）；
 *   3. 同一天的场景时间标记倒退 ≥2 档且没有回溯提示（席散 → 当夜）；
 *   4. 人物/地点/动作三元组高度重合（只作警告，不阻断）。
 *
 * 阻断项交给重写；重写后仍在的，由路由拒绝交付。
 */
const CHAPTER_REPEAT_DISTANCE = 3;
const CHAPTER_QUOTE_MIN_CHARS = 5;
const CHAPTER_PARAGRAPH_MIN_CHARS = 60;
const CHAPTER_REPEAT_SIMILARITY = 0.55;
const CHAPTER_TRIPLE_MIN_CHARS = 100;
// 场景时间档位：只比较同一天内的先后，「第二日/次日」视为新的一天。
const TIME_MARKERS = [
  { re: /(清晨|清早|一早|拂晓|天亮)/, rank: 1 },
  { re: /(上午|晌午前)/, rank: 2 },
  { re: /(中午|正午|晌午)/, rank: 3 },
  { re: /(下午|午后|日头偏西|日斜)/, rank: 4 },
  { re: /(傍晚|黄昏|擦黑|日暮|天色将晚)/, rank: 5 },
  { re: /(入夜|当夜|今夜|夜里|掌灯|上灯)/, rank: 6 },
  { re: /(深夜|三更|半夜|子时)/, rank: 7 },
  { re: /(席散|散席|宴散|曲终人散)/, rank: 8 },
];
const DAY_RESET_RE = /(第二日|次日|翌日|隔日|第二天)/;
// 「天亮之前」「拂晓前」说的是尚未到来的时刻，不是场景所在的时间点，不能当时间标记。
const TIME_AHEAD_RE = /(?:清晨|清早|一早|拂晓|天亮)(?:之前|以前|前)/g;
// 夜里的时间档位（入夜起）与跨夜之后最早的两档（清晨、上午）。
const NIGHT_RANK = 6;
const DAWN_MAX_RANK = 2;
const FLASHBACK_HINT_RE =
  /(回想|想起|记忆|原来|早先|此前|先前|数日之前|前一日|前一天|昨日|昨夜|当初|当年|那时|彼时)/;
const QUOTE_RE = /“([^“”]{2,120})”/g;
const PLACE_TOKENS = [
  '屋子', '厅', '廊下', '院子', '门口', '城门', '街上', '府里', '庙里',
  '堂上', '屋里', '案前', '席上', '楼上', '桥头', '林子', '山下', '船上', '马车',
];
const ACTION_TOKENS = [
  '问', '答', '说', '道', '喊', '走', '进', '出', '坐', '站', '看', '听',
  '写', '递', '接', '拿', '放', '推', '拉', '喝', '吃', '笑', '点头', '摇头',
];

function stripQuotes(text) {
  return String(text || '').replace(/“[^“”]*”/g, '');
}

/** 某段属于哪一拍：按拍权重把段落区间映射回拍号。 */
function beatAtParagraph(plan, ranges, index) {
  if (!plan || !Array.isArray(plan.beats) || !ranges) return '';
  const at = ranges.findIndex(([from, to]) => index >= from && index < to);
  return at >= 0 && plan.beats[at] ? plan.beats[at].id : '';
}

function detectChapterContinuityIssues({ plan, body, characters = [] } = {}) {
  const paragraphs = splitParagraphs(body || '');
  const issues = [];
  if (paragraphs.length >= 4) {
    const ranges =
      plan && Array.isArray(plan.beats)
        ? beatParagraphRanges(plan.beats, paragraphs.length)
        : [];
    const beatOf = (index) => beatAtParagraph(plan, ranges, index);

    // 1. 逐字重复的对白：换措辞的重演抓不到，复读同一句台词一定会露出。
    const quotes = new Map();
    paragraphs.forEach((paragraph, index) => {
      const seen = new Set();
      for (const match of paragraph.matchAll(QUOTE_RE)) {
        const quote = match[1].replace(/[\s，。！？、；：,.!?;:]/g, '');
        if (Array.from(quote).length < CHAPTER_QUOTE_MIN_CHARS || seen.has(quote)) continue;
        seen.add(quote);
        const rows = quotes.get(quote) || [];
        rows.push(index);
        quotes.set(quote, rows);
      }
    });
    for (const [quote, rows] of quotes) {
      if (rows.length < 2) continue;
      const first = rows[0];
      const later = rows.find((row) => row - first >= CHAPTER_REPEAT_DISTANCE);
      if (later === undefined) continue;
      issues.push({
        kind: 'repeat_quote',
        scope: 'chapter',
        beatIds: [beatOf(first), beatOf(later)].filter(Boolean),
        evidence: quote.slice(0, 30),
        against: first,
        paragraph: later,
        blocking: true,
      });
    }

    // 2. 换措辞的整段重演：段落相似度（跳过相邻段，相邻段有正常的承接关系）。
    for (let i = 0; i < paragraphs.length; i += 1) {
      if (normalizedParagraph(paragraphs[i]).length < CHAPTER_PARAGRAPH_MIN_CHARS) continue;
      for (let j = i + CHAPTER_REPEAT_DISTANCE; j < paragraphs.length; j += 1) {
        if (normalizedParagraph(paragraphs[j]).length < CHAPTER_PARAGRAPH_MIN_CHARS) continue;
        const similarity = paragraphSimilarity(paragraphs[i], paragraphs[j]);
        if (similarity < CHAPTER_REPEAT_SIMILARITY) continue;
        issues.push({
          kind: 'repeat_paragraph',
          scope: 'chapter',
          beatIds: [beatOf(i), beatOf(j)].filter(Boolean),
          evidence: paragraphs[j].slice(0, 30),
          against: i,
          paragraph: j,
          similarity: Math.round(similarity * 100) / 100,
          blocking: true,
        });
        break;
      }
    }

    // 3. 同一天内时间档位倒退：席散之后又回到「当夜」，且没有回溯提示。
    let lastRank = 0;
    let lastIndex = -1;
    paragraphs.forEach((paragraph, index) => {
      const narration = stripQuotes(paragraph).replace(TIME_AHEAD_RE, '');
      if (!narration) return;
      if (DAY_RESET_RE.test(narration)) {
        lastRank = 0;
        lastIndex = index;
        return;
      }
      const hit = TIME_MARKERS.filter((marker) => marker.re.test(narration)).sort(
        (a, b) => b.rank - a.rank
      )[0];
      if (!hit) return;
      const explicitFlashback =
        FLASHBACK_HINT_RE.test(narration) || TIME_REVERSAL_RE.test(paragraph.trim());
      // 夜里写到清晨/上午是这一夜自然结束、进入第二天，不是时间倒回；
      // 只有「席散之后又回到当夜」这类同一天内的倒退才算倒序。
      if (lastRank >= NIGHT_RANK && hit.rank <= DAWN_MAX_RANK) {
        lastRank = 0;
        lastIndex = index;
        return;
      }
      if (lastRank && hit.rank <= lastRank - 2 && !explicitFlashback) {
        issues.push({
          kind: 'timeline',
          scope: 'chapter',
          beatIds: [beatOf(lastIndex), beatOf(index)].filter(Boolean),
          evidence: narration.slice(0, 30),
          against: lastIndex,
          paragraph: index,
          blocking: true,
        });
      }
      if (hit.rank > lastRank) {
        lastRank = hit.rank;
        lastIndex = index;
      }
    });

    // 4. 人物/地点/动作三元组重合：只作警告，误报不阻断交付。
    const names = (characters || []).map((name) => String(name || '').trim()).filter(Boolean);
    if (names.length) {
      const fingerprint = (paragraph) => {
        const narration = stripQuotes(paragraph);
        const cast = names.filter((name) => narration.includes(name));
        const places = PLACE_TOKENS.filter((token) => narration.includes(token));
        const actions = ACTION_TOKENS.filter((token) => narration.includes(token));
        return { cast, places, actions };
      };
      for (let i = 0; i < paragraphs.length; i += 1) {
        if (countWords(paragraphs[i]) < CHAPTER_TRIPLE_MIN_CHARS) continue;
        const left = fingerprint(paragraphs[i]);
        if (left.cast.length < 2) continue;
        for (let j = i + 4; j < paragraphs.length; j += 1) {
          if (countWords(paragraphs[j]) < CHAPTER_TRIPLE_MIN_CHARS) continue;
          const right = fingerprint(paragraphs[j]);
          const cast = right.cast.filter((name) => left.cast.includes(name)).length;
          const places = right.places.filter((token) => left.places.includes(token)).length;
          const actions = right.actions.filter((token) => left.actions.includes(token)).length;
          if (cast < 2 || places < 1 || actions < 3) continue;
          issues.push({
            kind: 'repeat_triple',
            scope: 'chapter',
            beatIds: [beatOf(i), beatOf(j)].filter(Boolean),
            evidence: paragraphs[j].slice(0, 30),
            against: i,
            paragraph: j,
            blocking: false,
          });
          break;
        }
      }
    }
  }
  return {
    issues,
    blocking: issues.filter((issue) => issue.blocking),
    warnings: issues.filter((issue) => !issue.blocking),
  };
}

/**
 * 某一组的起稿指令。
 *
 * 完整节拍表已经在 system 里（每次调用都会带上），所以这里不再重贴 JSON，
 * 只标清楚「本组写哪几拍、哪些已写完、哪些还没到」。
 */
function buildSegmentInstruction({
  plan,
  group,
  groups,
  tail = '',
  brief = null,
  ledger = null,
  profile = DEFAULT_PROFILE,
}) {
  const completed = groups
    .filter((g) => g.index < group.index)
    .flatMap((g) => g.beatIds);
  const later = groups
    .filter((g) => g.index > group.index)
    .flatMap((g) => g.beatIds);
  const briefBlock = briefWriterBlock(brief);
  const avoidBlock = avoidRepeatBlock(plan);
  const ledgerText = ledgerBlock(ledger);
  const shortLabel = profile.buckets[1].label;
  const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
  const bandLow = Math.round((profile.chapterWords * 0.95) / 100) * 100;
  const bandHigh = Math.round((profile.chapterWords * 1.11) / 100) * 100;

  const lines = [
    `## 分段写作任务（第 ${group.index + 1}/${groups.length} 组）`,
    `完整节拍表见 system 中的「本章节拍表」，全章共 ${plan.beats.length} 拍。`,
    `本组只写这几拍：${group.beatIds.join('、')}（${group.beats.map((b) => b.type).join('、')}）。`,
    completed.length
      ? `已经写完：${completed.join('、')}。不要重复它们，也不要用一句话概括它们。`
      : '这是本章的第一组，还没有已写正文。',
    later.length ? `后面才写：${later.join('、')}。不要提前写，更不要把全章收束在这里。` : '',
    avoidBlock || null,
    '',
    group.index === 0 ? OPENING_CONTRACT : null,
    group.index === 0 ? '' : null,
    ONSTAGE_CONTRACT,
    '',
    buildBoundaryBlock({ group, groups }),
    '',
    completed.length ? buildHandoffRules({ from: '上一组' }) : '',
    '',
    '## 本组篇幅（硬约束）',
    `本组大致写 ${group.targetChars} 个汉字（纯汉字，不含标点），共 ${group.targetParagraphs} 段：本组 ${group.beats.length} 拍按各拍计划段数落段，每拍不得超过计划 +2 段。段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}），不要连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字，单段不超 ${profile.paragraphHardMax} 字。写到大致够用就停；全章大致 ${bandLow}–${bandHigh} 字（含标点）即可，${profile.maxChapterChars} 字以上会被截断。`,
    '',
    groupQuotaBlock(group.beats, profile),
    '',
    groupDialogueQuota(group, profile),
    '',
    buildParagraphShapeRules(profile),
    '',
    briefBlock,
    briefBlock ? '' : null,
    handoverOnceRule(brief, group),
    handoverOnceRule(brief, group) ? '' : null,
    '## 本组节拍',
    beatSummary(group.beats),
    '',
    ledgerText,
    ledgerText ? '' : null,
    '## 已写正文结尾（仅供衔接，不要重抄）',
    tail || '（暂无已写正文，这是本章开头）',
    '',
    '## 硬指令',
    '只写本组这几拍，不要提前收尾，不要总结，不要重复前文，不要埋全章钩子。',
  ];

  if (group.isLast) {
    lines.push(
      `这是最后一组：可以收束本章，并把唯一一个章末钩子放在全章最后一段（对应：${plan.hook}）。钩子只能出现在最后，不能提前。`
    );
  } else {
    lines.push(
      '本章尚未结束：禁止出现「就这样」「从此」「这一天结束了」等收尾语气；本组最后一拍结束在一个未解的动作或小问题上，让下一组接得住。'
    );
  }

  lines.push(
    '',
    buildSelfCheck(group, profile),
    '',
    '输出仍按写手契约的 JSON：action 固定为 "append"，content 只放本组正文，reason 用一句话说明本组写了什么。'
  );
  return lines.join('\n');
}

/** 续写上下文隔离：本次只给锚点，不给整组正文，避免模型顺着已写内容重讲。 */
function buildContinuationIsolation() {
  return [
    '## 续写上下文（只给这一段锚点）',
    '- 本次调用只提供下面这一段，作为上一个场景的最后一段；本组其他已写正文不提供。',
    '- 不要凭记忆复述、重讲或概括之前写过的报告、对话和场景，也不要重新交代人物和背景。',
    '- 第一句必须从锚点最后一个动作的下一步开始，直接往下推进。',
  ].join('\n');
}

/**
 * 续写指令。
 *
 * 只带最后一个完整场景的最后一段（太长则最后两三句），不带整组正文；
 * 「不能复述」也由调用后的相似度断言兜底，不指望模型自觉。
 */
function buildContinuationInstruction({
  plan,
  group,
  groups,
  tail,
  remainingChars,
  brief = null,
  profile = DEFAULT_PROFILE,
}) {
  const written = countWords(group.content);
  const briefBlock = briefWriterBlock(brief);
  const avoidBlock = avoidRepeatBlock(plan);
  const shortLabel = profile.buckets[1].label;
  const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
  const lines = [
    `## 续写本组（第 ${group.index + 1}/${groups.length} 组）`,
    '本组提前收尾了，但还没写够。接着写，不要重开。',
    `仍然只写 ${group.beatIds.join('、')} 这几拍，不要提前写后面的节拍。`,
    avoidBlock || null,
    '',
    buildContinuationIsolation(),
    '',
    buildHandoffRules({ from: '上一段的最后一个动作' }),
    '',
    buildBoundaryBlock({ group, groups }),
    '',
    '## 锚点：上一个场景的最后一段（只给这一段，其他正文不提供）',
    tail || '（暂无）',
    '',
    '## 还差多少',
    `本组目标约 ${group.targetChars} 个汉字（纯汉字，不含标点），已经写了 ${written} 字，再补约 ${remainingChars} 个汉字就够；按各拍计划段数（±2 段）落段，段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}），不要连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字，单段不超 ${profile.paragraphHardMax} 字。续写只在已有段落里往下接，不要新增段落（本组共 ${group.targetParagraphs} 段，现在 ${splitParagraphs(group.content).length} 段）。补到目标就停，不要为凑数拉长段落，也不要继续往下写。`,
    '',
    groupQuotaBlock(group.beats, profile),
    '',
    groupDialogueQuota(group, profile),
    '',
    buildParagraphShapeRules(profile),
    '',
    briefBlock,
    briefBlock ? '' : null,
    handoverOnceRule(brief, group),
    handoverOnceRule(brief, group) ? '' : null,
  ];

  if (group.isLast) {
    lines.push(
      `续写到能收束本章为止，并把唯一一个章末钩子放在续写末尾（对应：${plan.hook}）。`
    );
  } else {
    lines.push(
      '不要出现「就这样」「从此」「这一天结束了」这类收尾语气，也不要在续写末尾埋全章钩子。'
    );
  }

  lines.push('', buildSelfCheck(group, profile), '', '输出 JSON：action 固定为 "append"，content 只放续写的正文。');
  return lines.join('\n');
}

/**
 * 单拍重写指令：只把违规拍送回模型，其余拍由代码原样拼回。
 *
 * 整组重写会把同组的合格拍一起洗一遍——实测初稿 6,679 字，一次重写后只剩 4,128。
 * 这里只点名违规拍；同一拍同时有形态与禁写问题时合并成一份说明，避免重写两遍。
 */
function buildBeatRewriteInstruction({
  plan,
  group,
  groups,
  problemIds,
  weakIds = [],
  handoverDupIds = [],
  mustWithholdIds = [],
  invariantConflicts = [],
  shapeViolations = [],
  expandShots = [],
  continuityIssues = [],
  mustRevealIds = [],
  prematureReveal = [],
  tail,
  nextHead,
  brief = null,
  mustReveal = [],
  profile = DEFAULT_PROFILE,
}) {
  const wanted = new Set(problemIds || []);
  // 篇幅扩写：只补细节，不让模型推进情节。映射 beatId -> {chars,target}。
  const expand = new Map(
    (expandShots || [])
      .filter((shot) => shot && shot.id)
      .map((shot) => [shot.id, { chars: Number(shot.chars) || 0, target: Number(shot.target) || 0 }])
  );
  const weak = new Set(weakIds || []);
  const dup = new Set(handoverDupIds || []);
  const withhold = new Set(mustWithholdIds || []);
  const shape = new Map();
  for (const violation of shapeViolations || []) {
    if (!violation) continue;
    // 全章密度类违规（比喻/对白/短句）挂在所有含标记的拍上：
    // 只挂最差一拍时，重写那一拍拉不回全章密度（轮 2 比喻 3.44）。
    const ids = Array.isArray(violation.beatIds) && violation.beatIds.length
      ? violation.beatIds
      : [violation.beatId];
    for (const id of ids.filter(Boolean)) {
      const rows = shape.get(id) || [];
      rows.push(violation);
      shape.set(id, rows);
    }
  }
  const conflicts = new Map();
  for (const conflict of invariantConflicts || []) {
    if (!conflict || !conflict.beatId) continue;
    const rows = conflicts.get(conflict.beatId) || [];
    rows.push(`${conflict.label}应写「${conflict.expected}」，正文写成了「${conflict.actual}」`);
    conflicts.set(conflict.beatId, rows);
  }
  const handoverBeat = brief && typeof brief.handoverBeat === 'string' ? brief.handoverBeat.trim() : '';
  const continuity = new Map();
  for (const issue of continuityIssues || []) {
    for (const id of issue.beatIds || []) {
      const rows = continuity.get(id) || [];
      rows.push(issue);
      continuity.set(id, rows);
    }
  }
  const revealBeats = new Set((mustRevealIds || []).filter(Boolean));
  const premature = new Map();
  for (const item of prematureReveal || []) {
    const id = item && item.actualBeat;
    if (!id) continue;
    const rows = premature.get(id) || [];
    rows.push(item);
    premature.set(id, rows);
  }
  const briefBlock = briefWriterBlock(brief);
  const revealLines = (mustReveal || []).map((fact) => `- ${fact}`);
  const flagged = (beat) =>
    wanted.has(beat.id) ||
    weak.has(beat.id) ||
    dup.has(beat.id) ||
    withhold.has(beat.id) ||
    conflicts.has(beat.id) ||
    shape.has(beat.id) ||
    continuity.has(beat.id) ||
    revealBeats.has(beat.id) ||
    premature.has(beat.id) ||
    expand.has(beat.id);
  const beats = group.beats.filter(flagged);
  const ids = beats.map((beat) => beat.id);
  // 同一拍的所有问题合并成一行：形态 + 禁写 + 交付重复只发一次请求。
  const problems = beats.map((b) => {
    const clauses = [];
    if (conflicts.has(b.id)) {
      clauses.push(
        `本拍数值与全章不变项冲突（${conflicts.get(b.id).join('；')}）；` +
          '同一事实只保留一个数，改成 brief 不变项里的值，删掉其余矛盾表述。'
      );
    }
    if (withhold.has(b.id)) {
      clauses.push(
        '本拍只写形制细节与人物反应，不写制度结论，不替读者解释；' +
          '删掉所有关于私辟/传诏/符传/逾制/该不该的判断句。'
      );
    }
    if (dup.has(b.id)) {
      clauses.push(
        `本章交付只发生一次，已在第 ${handoverBeat || '指定'} 拍完成；` +
          '本拍删掉完整托付/交割和托付话，只保留递、接、握住手这类预备动作。'
      );
    }
    if (wanted.has(b.id) || weak.has(b.id)) {
      clauses.push(
        `必须写出目标「${b.goal}」、阻碍「${b.obstacle}」、代价「${b.cost}」，` +
          `以及「${b.delta.variable}」从「${b.delta.from}」到「${b.delta.to}」的变化，` +
          `收在「${b.endHook}」。` +
          (weak.has(b.id) ? '写到了事件但没写出变化，这一遍要把变化写实。' : '')
      );
    }
    if (continuity.has(b.id)) {
      const rows = continuity.get(b.id).map((issue) => {
        if (issue.kind === 'timeline') {
          return issue.scope === 'chapter'
            ? `本章把时间倒了回去（证据：「${issue.evidence}」，在第 ${Number(issue.against) + 1} 段之后又回到更早的时段）`
            : `本组开头把时间倒回了前文之前（证据：「${issue.evidence}」）`;
        }
        if (issue.scope === 'chapter') {
          const where = `与第 ${Number(issue.against) + 1} 段重复`;
          if (issue.kind === 'repeat_quote') {
            return `本章复读了前文同一句对白（证据：「${issue.evidence}」，${where}）`;
          }
          if (issue.kind === 'repeat_paragraph') {
            return `本章重演了前文整段（证据：「${issue.evidence}」，${where}，相似度 ${issue.similarity}）`;
          }
          return `本章与前文的人物/地点/动作高度重合（证据：「${issue.evidence}」，${where}）`;
        }
        return `重演了前文已经写过的动作（证据：「${issue.evidence}」，与第 ${Number(issue.against) + 1} 组重复）`;
      });
      const chapterScoped = continuity.get(b.id).some((issue) => issue.scope === 'chapter');
      clauses.push(
        `${rows.join('；')}；删掉重演/倒回的部分，` +
          (chapterScoped
            ? '从本章上一处的时间点顺叙推进，已经发生的事件只用一句话交代后果。'
            : '改成从上一组结束的时间点顺叙推进，已经发生的事件只用一句话交代后果。')
      );
    }
    if (revealBeats.has(b.id)) {
      clauses.push(
        '本拍按信息释放时间表交代指定背景信息（见「必须交代的背景事实」）；' +
          '只交代本拍对应的那一项，不把后面拍的底牌一起说完。'
      );
    }
    if (premature.has(b.id)) {
      const rows = premature.get(b.id).map(
        (item) => `「${item.content}」最早应在第 ${item.earliestBeat} 拍才允许说，本拍就提前解释了`
      );
      clauses.push(
        `${rows.join('；')}；删掉解释和结论，只保留触发它的动作或疑问，把这条信息留到指定拍。`
      );
    }
    if (shape.has(b.id)) {
      const planned = Number(b.paragraphs) || 3;
      const shapeRows = shape.get(b.id) || [];
      const needsDialogueFix = shapeRows.some((row) =>
        ['short_sentence', 'quote_density', 'dialogue_ratio'].includes(row.kind)
      );
      const needsDialogueAdd = shapeRows.some((row) => row.kind === 'dialogue_low');
      const needsStyleFix = shapeRows.some((row) =>
        ['imagery_density', 'generic_reference'].includes(row.kind)
      );
      // 对白缺口必须给成汉字数：比例式指令（「补到 14.4%」）不构成约束。
      const dialogueRow = shapeRows.find((row) => row.kind === 'dialogue_low') || null;
      const beatTarget = Number(b.targetChars) || 0;
      const dialogueQuota = dialogueRow && beatTarget
        ? Math.max(40, Math.round((beatTarget * SAMPLE_DIALOGUE_RATIO) / 100))
        : 0;
      const tolerance = profile.beatTolerance;
      const shortLabel = profile.buckets[1].label;
      const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
      clauses.push(
        `本拍段落形态不合规（${describeShapeViolations(shapeRows, profile)}）：` +
          `按 ${planned}±${tolerance} 段落段，段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}，单段不超 ${profile.paragraphHardMax}）；` +
          `${shortLabel} 的短段不要硬拉长，超过 ${profile.paragraphHardMax} 的长段才压缩（删冗余修饰、同段内拆句安排节奏），不得整段拆成两段；` +
          '对白与动作合并在同一段，引号统一用全角 “”、禁止「」。' +
          (needsDialogueFix
            ? '把微型对白合成有主语、有动作、有停顿的对白段：同一轮交流写在一段里，不要一句一引号、不要一句话配一个反应短句；' +
              '超出对白承载的背景、判断与情绪改成叙述、心理和动作，不许靠加标点或硬并句把短句撑长。'
            : '') +
          (needsDialogueAdd
            ? `对白不足（全章 ${dialogueRow.ratio}%，下限 ${profile.dialogueRatioMin}%，还差约 ${dialogueRow.deficitChars || 0} 个汉字）：` +
              (dialogueQuota ? `本拍至少写 ${dialogueQuota} 个汉字在直接引语里，` : '') +
              '凑成 4–8 轮有来有回的交锋，让每一轮对话推动关系、立场、决定或信息；' +
              '关键交锋不要用「他说……」「问他是否……」转述，也不要用寒暄凑数；' +
              '补对白不是把整段叙述机械改写成引语，动作、神态与停顿仍要留在段内。'
            : '') +
          (needsStyleFix
            ? '比喻不堆叠：同一段最多一个明喻，删掉重复的「像/仿佛/如同」，改用动作、感官与细节；' +
              '泛称换成具体人名：人物首次出现给姓名与身份，场内固定人物用姓名或稳定称谓，' +
              '不要用「姓X的/那瘦高的/其中一个」反复指代。'
            : '') +
          ` 先保本拍纯汉字目标，再调形状；重写后本拍段数优先落在 ${Math.max(1, planned - tolerance)}–${planned + tolerance} 段。`
      );
    }
    const shot = expand.get(b.id);
    if (shot) {
      clauses.push(
        `当前 ${shot.chars} 个汉字 → 目标 ${shot.target} 个汉字；` +
          '本次只补细节、环境、动作、对话与人物心理，不推进情节、不新增事件、不提前揭示。'
      );
    }
    return `- ${b.id}：${clauses.join(' ')}`;
  });

  const hasCoverageGap = wanted.size || weak.size || dup.size || withhold.size || conflicts.size || shape.size;
  const avoidBlock = avoidRepeatBlock(plan);
  const tolerance = profile.beatTolerance;
  const shortLabel = profile.buckets[1].label;
  const longLabel = `${profile.buckets[2].max}–${profile.paragraphHardMax}`;
  return [
    `## 重写第 ${group.index + 1}/${groups.length} 组中的 ${ids.join('、')}（其他拍原样保留）`,
    hasCoverageGap
      ? '覆盖自检发现这些拍没有落地。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
      : continuity.size
        ? '这些拍与前文重复、或把时间倒回了前文之前（同组内部或全章范围内都算）。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
        : (revealBeats.size || premature.size)
          ? '这些拍涉及背景信息的释放时机。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
          : '这些拍节拍齐全，只是篇幅不足。只补指定拍的细节，其他拍与其他组保持原样。',
    `完整节拍表见 system 中的「本章节拍表」，全章共 ${plan.beats.length} 拍。`,
    avoidBlock || null,
    '',
    group.index === 0 ? OPENING_CONTRACT : null,
    group.index === 0 ? '' : null,
    ONSTAGE_CONTRACT,
    '',
    expand.size ? '## 扩写（只补不推进）' : null,
    expand.size
      ? Array.from(expand.entries())
          .map(
            ([id, shot]) =>
              `- ${id}：当前 ${shot.chars} 个汉字 → 目标 ${shot.target} 个汉字；` +
              '只补细节、环境、动作、对话与人物心理，不推进情节、不新增事件、不提前揭示。'
          )
          .join('\n')
      : null,
    expand.size ? '' : null,
    '## 必须补足',
    problems.length ? problems.join('\n') : '把点名的拍写完整。',
    '',
    revealLines.length
      ? `## 必须交代的背景事实（按拍释放：到指定拍才说，之前禁止解释；每拍最多一项）\n${revealLines.join('\n')}`
      : '',
    revealLines.length ? '' : null,
    briefBlock,
    briefBlock ? '' : null,
    handoverOnceRule(brief, group),
    handoverOnceRule(brief, group) ? '' : null,
    '## 上一组结尾（仅供衔接，不要重抄）',
    tail || '（本章从这里开始）',
    '',
    buildHandoffRules({ from: '上一组' }),
    '',
    '## 下一组开头（仅供衔接，不要续写、不要重抄）',
    nextHead || '（本章到此结束）',
    '',
    buildBoundaryBlock({ group, groups }),
    '',
    '## 篇幅（硬约束）',
    `本组大致写 ${group.targetChars} 个汉字（纯汉字，不含标点）：按各拍计划段数（±2 段）落段，段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}），不要连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字，单段不超 ${profile.paragraphHardMax} 字。` +
      `段数优先落在 ${Math.max(1, group.targetParagraphs - 2)}–${group.targetParagraphs + 2} 段；若为压掉超长段而多出一段，允许超出计划 ±2，只记数、不判失败。` +
      '重写先保本组纯汉字目标，再调形状；重写后本组不得低于原稿 85%，低于就整组作废。' +
      '修形态不许删内容：只许调段落切分与句间顺序，删除整句须同时补等量叙述。' +
      '扩写也不许用加空段、拆句、加标点凑字数。',
    '',
    '## 每拍硬约束',
    beats
      .map(
        (b) =>
          `- ${b.id}：本拍 ${Number(b.paragraphs) || 0} 段（容差 ±${tolerance}），` +
          `段长按范文分布（多数 ${profile.paragraphMin}–${profile.paragraphMax}，允许 ${shortLabel} 与 ${longLabel}，单段不超 ${profile.paragraphHardMax}），每段至少 2 句。`
      )
      .join('\n'),
    '',
    groupQuotaBlock(group.beats, profile),
    '',
    groupDialogueQuota(group, profile),
    '',
    buildParagraphShapeRules(profile),
    '',
    group.isLast
      ? '这是最后一组：可以收束本章，并把唯一一个章末钩子放在最后。'
      : '本章尚未结束：不要收尾，不要埋全章钩子。',
    '',
    buildSelfCheck(group, profile),
    '',
    '输出 JSON：{"action":"rewrite","beats":[{"id":"B4","paragraphs":["第一段","第二段"]}]}。',
    'beats 只放上面点名的拍，按拍号顺序；paragraphs 只放这一拍的正文，其余拍一个字都不要返回。',
  ].join('\n');
}

/**
 * 去掉中间组末尾的收尾语气。
 *
 * 不整段删除，只处理最后一段：末段整句就是「就这样……」且很短就丢掉，
 * 否则把命中收尾词的那一句删掉。这样能保证中间组不以收尾语气结束。
 */
function stripClosingTail(text) {
  const paragraphs = splitParagraphs(text);
  if (!paragraphs.length) return '';

  const last = paragraphs[paragraphs.length - 1];
  if (!CLOSING_RE.test(last)) return paragraphs.join('\n\n');

  const cleaned = last
    .replace(/[^。！？!?]*?(?:就这样|从此以后|从此|这一天(?:就)?(?:结束|过去)|日子就这样|一切归于平静)[^。！？!?]*[。！？!?]?/g, '')
    .trim();

  if (cleaned) paragraphs[paragraphs.length - 1] = cleaned;
  else paragraphs.pop();

  return paragraphs.join('\n\n');
}

function hasClosingTone(text) {
  return CLOSING_RE.test(String(text || ''));
}

/**
 * 拼接两段正文，去掉新段开头对旧段结尾的重复。
 *
 * 模型被要求「衔接上一段」时经常把上一段最后一段原样重抄一遍，
 * 不处理的话最终稿会出现相邻的重复段落。按段落做最多 3 段的重叠检测。
 */
function appendFresh(existing, next) {
  const prev = String(existing || '').trim();
  const incoming = String(next || '').trim();
  if (!incoming) return prev;
  if (!prev) return incoming;

  const prevParagraphs = splitParagraphs(prev);
  const nextParagraphs = splitParagraphs(incoming);
  let overlap = 0;
  const max = Math.min(3, prevParagraphs.length, nextParagraphs.length);
  for (let k = max; k > 0; k -= 1) {
    if (prevParagraphs.slice(-k).join('\n') === nextParagraphs.slice(0, k).join('\n')) {
      overlap = k;
      break;
    }
  }

  // 按拍收段会把「衔接句」并进两边的边界段，整段相等就比不出来了：
  // 这里按「上一组尾段的后缀 == 本组首段的前缀」取最长匹配，剥掉重复部分。
  if (!overlap && nextParagraphs.length) {
    const head = nextParagraphs[0];
    const tail = prevParagraphs[prevParagraphs.length - 1] || '';
    const limit = Math.min(head.length, tail.length);
    for (let n = limit; n >= 4; n -= 1) {
      const prefix = head.slice(0, n);
      // 只认完整句尾，避免把半句当重复剥掉。
      if (/[。！？!?…]$/.test(prefix) && tail.endsWith(prefix)) {
        nextParagraphs[0] = head.slice(n).trim();
        break;
      }
    }
  }

  // 除了接缝处的重复，还要挡“续写从中间整段复述”的情况：
  // 已出现过的完整段落不再拼进来；短句（「陈默没动。」）不参与，避免误删有意重复。
  const seen = new Set(
    prevParagraphs
      .map(normalizedParagraph)
      .filter((p) => p.length >= MIN_DEDUPE_PARAGRAPH_CHARS)
  );
  const fresh = [];
  for (const paragraph of nextParagraphs.slice(overlap)) {
    if (!paragraph) continue; // 剥完重复前缀可能把整段剥空
    const normalized = normalizedParagraph(paragraph);
    if (normalized.length >= MIN_DEDUPE_PARAGRAPH_CHARS) {
      if (seen.has(normalized)) continue;
      seen.add(normalized);
    }
    fresh.push(paragraph);
  }
  if (!fresh.length) return prev;
  return `${prev}\n\n${fresh.join('\n\n')}`;
}

function stitchGroups(groups, existingBody = '') {
  return groups.reduce(
    (text, group) => (group.content ? appendFresh(text, group.content) : text),
    String(existingBody || '').trim()
  );
}

function canMergeParagraphs(previous, next, maxChars) {
  if (!previous || !next) return false;
  if (!/[。！？!?…]$/.test(previous)) return false;
  if (DIRECT_QUOTE_RE.test(previous) || DIRECT_QUOTE_RE.test(next)) return false;
  if (SCENE_SHIFT_RE.test(next)) return false;
  return countWords(previous) + countWords(next) <= maxChars;
}

/**
 * 受控的段落合并：把同一场景里相邻的无对白短段压成一个小场景。
 *
 * 只做三件事：同一场景内、相邻两段都不含直接引语、合并后不超过 maxChars。
 * 含对白的段落一律不动，场景转场一律不动；不做语义合并，也不为凑段数改阈值。
 *
 * @param {string|string[]} paragraphs
 * @param {{maxChars?: number, enabled?: boolean}} [options]
 * @returns {string[]}
 */
function mergeSceneParagraphs(paragraphs, options = {}) {
  const { maxChars = DEFAULT_PROFILE.sceneMergeMax, enabled = true } = options;
  const rows = (Array.isArray(paragraphs) ? paragraphs : splitParagraphs(paragraphs))
    .map((paragraph) => String(paragraph || '').trim())
    .filter(Boolean);
  if (!enabled) return rows;

  const merged = [];
  for (const row of rows) {
    const previous = merged[merged.length - 1];
    if (previous && canMergeParagraphs(previous, row, maxChars)) {
      merged[merged.length - 1] = `${previous}${row}`;
      continue;
    }
    merged.push(row);
  }
  return merged;
}

/**
 * 按各拍计划段数的权重，把正文段落切成等比例的拍区间。
 *
 * 正文经过合并后段数会少于计划；这里只用于定位「这一段属于哪一拍」，
 * 不反过来修正计划段数。
 */
function beatParagraphRanges(beats, count) {
  const rows = Array.isArray(beats) ? beats : [];
  if (!rows.length || count <= 0) return [];
  const weights = rows.map((beat) => Math.max(1, Number(beat.paragraphs) || 0));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const ranges = [];
  let from = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const to =
      i === rows.length - 1
        ? count
        : Math.min(count, Math.max(from, from + Math.round((weights[i] / totalWeight) * count)));
    ranges.push([from, to]);
    from = to;
  }
  return ranges;
}

function sentenceCount(paragraph) {
  return String(paragraph || '')
    .split(/[。！？!?；;…]/)
    .map((row) => row.trim())
    .filter(Boolean).length;
}

function paragraphSample(paragraph, max = 24) {
  const value = normalizedParagraph(paragraph);
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function shapeBucketOf(chars, buckets = DEFAULT_PROFILE.buckets) {
  for (const bucket of buckets) {
    if (chars < bucket.max) return bucket.key;
  }
  return buckets[buckets.length - 1].key;
}

function shapePercent(count, total) {
  return total ? Math.round((count / total) * 1000) / 10 : 0;
}

function shapeMedian(sorted) {
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : Math.round(((sorted[n / 2 - 1] + sorted[n / 2]) / 2) * 10) / 10;
}

/** 分布违规是章级指标，挂到贡献最大的那一拍，重写才有明确落点。 */
function worstBeatFor(indices, ranges, beats) {
  const counts = new Map();
  for (const index of indices) {
    const hit = ranges.findIndex(([from, to]) => index >= from && index < to);
    const id = hit >= 0 ? beats[hit].id : beats[beats.length - 1].id;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  let best = beats[0] ? beats[0].id : '';
  let max = -1;
  for (const beat of beats) {
    const count = counts.get(beat.id) || 0;
    if (count > max) {
      max = count;
      best = beat.id;
    }
  }
  return best;
}

/**
 * 写手执行层的段落形态自检。
 *
 * 判定改成分布校验，数值全部来自范文实测（见文件头 SHAPE_* 常量）：
 *   1. 硬拦只有一条：单段 >320 字；
 *   2. 40–79 段占比 ≤ 范文 28.9% + 10pp（38.9%）；
 *   3. 连续 3 段都 <40 才判「碎」；
 *   4. 段均落在范文 112.16 ±15%（95.3–129.0）；
 *   5. 每拍段数在计划 ±2；
 *   6. 对白连续独立成段、引号使用「」（保留原有质量规则）。
 *
 * 不再逐段卡 80–140：范文自己就有一半段落在这个区间外。
 * 返回的 beatId 直接用于分组重写；没有节拍表时不做判定。
 */
function checkParagraphShape(plan, body, profile = DEFAULT_PROFILE) {
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];
  const paragraphs = splitParagraphs(body);
  if (!beats.length || !paragraphs.length) {
    return {
      applicable: false,
      totalParagraphs: 0,
      avgChars: 0,
      beatIds: [],
      violations: [],
      summary: summarizeShapeViolations([]),
      buckets: {},
      stats: null,
      quality: null,
      distribution: null,
    };
  }

  const profileBuckets = profile.buckets;
  const shortBucketMax = profileBuckets[1].max;
  const underBucketMax = profileBuckets[0].max;
  const ranges = beatParagraphRanges(beats, paragraphs.length);
  const lengths = paragraphs.map((paragraph) => countWords(paragraph));
  const beatIdAt = (index) => {
    const hit = ranges.findIndex(([from, to]) => index >= from && index < to);
    return hit >= 0 ? beats[hit].id : beats[beats.length - 1].id;
  };
  /** 一组段落下标 → 去重后的拍号。全章密度类违规要挂到所有含标记的拍。 */
  const beatIdsOf = (indices) => [
    ...new Set((indices || []).filter((index) => index >= 0).map(beatIdAt)),
  ];
  const violations = [];

  // 0. 五区间分布与基础统计：全部按含标点口径。
  const buckets = {};
  for (const bucket of profileBuckets) {
    buckets[bucket.key] = { label: bucket.label, count: 0, ratio: 0 };
  }
  for (const chars of lengths) buckets[shapeBucketOf(chars, profileBuckets)].count += 1;
  for (const key of Object.keys(buckets)) {
    buckets[key].ratio = shapePercent(buckets[key].count, lengths.length);
  }
  const sorted = [...lengths].sort((a, b) => a - b);
  const mean = Math.round((lengths.reduce((sum, chars) => sum + chars, 0) / lengths.length) * 100) / 100;
  const totalChars = lengths.reduce((sum, chars) => sum + chars, 0);
  const stats = {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median: shapeMedian(sorted),
    mean,
    meanRange: [Math.round(profile.meanMin * 10) / 10, Math.round(profile.meanMax * 10) / 10],
  };

  // 0.1 文字质感：短句比例、引号片段密度、对白占比。
  // 三项都用范文同一口径（measure.py / style/metrics），阈值 = 范文 ×1.5。
  const text = String(body || '');
  const sentenceShape = measureSentenceLength(text);
  const sentenceTotal = sentenceShape.sentences.length;
  const shortSentenceCount = sentenceShape.sentences.filter(
    (sentence) => sentence.words <= profile.shortSentenceMaxChars
  ).length;
  const shortSentenceRatio = sentenceTotal
    ? Math.round((shortSentenceCount / sentenceTotal) * 1000) / 10
    : 0;
  const quoteSpans = (text.match(QUOTE_SPAN_RE) || []).length;
  const quotePerKilo = totalChars ? Math.round((quoteSpans / totalChars) * 1000 * 10) / 10 : 0;
  const dialogueRatio = measureDialogueRatio(text);
  const imageryPerKilo = measureImageryDensity(text);
  const genericRefs = (text.match(GENERIC_REF_RE) || []).length;
  const genericPerKilo = totalChars
    ? Math.round((genericRefs / totalChars) * 1000 * 10) / 10
    : 0;
  const qualityStats = {
    shortSentenceRatio,
    shortSentenceCount,
    sentenceTotal,
    quoteSpans,
    quotePerKilo,
    dialogueRatio,
    imageryPerKilo,
    genericRefs,
    genericPerKilo,
    limits: {
      shortSentenceRatio: profile.shortSentenceRatioMax,
      quotePerKilo: profile.quoteSpansPerKiloMax,
      dialogueRatio: profile.dialogueRatioMax,
      dialogueRatioMin: profile.dialogueRatioMin,
      imageryPerKilo: profile.imageryPerKiloMax,
      genericPerKilo: profile.genericRefPerKiloMax,
    },
  };
  if (sentenceTotal >= 20 && shortSentenceRatio > profile.shortSentenceRatioMax) {
    const shortParagraphs = paragraphs
      .map((paragraph, index) =>
        measureSentenceLength(paragraph).sentences.some(
          (sentence) => sentence.words <= profile.shortSentenceMaxChars
        )
          ? index
          : -1
      )
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(shortParagraphs, ranges, beats),
      beatIds: beatIdsOf(shortParagraphs),
      kind: 'short_sentence',
      ratio: shortSentenceRatio,
      limit: profile.shortSentenceRatioMax,
      count: shortSentenceCount,
      total: sentenceTotal,
      sample: paragraphSample(paragraphs[shortParagraphs[0] || 0]),
    });
  }
  if (quotePerKilo > profile.quoteSpansPerKiloMax) {
    const quoteParagraphs = paragraphs
      .map((paragraph, index) => ((paragraph.match(QUOTE_SPAN_RE) || []).length ? index : -1))
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(quoteParagraphs, ranges, beats),
      beatIds: beatIdsOf(quoteParagraphs),
      kind: 'quote_density',
      spans: quoteSpans,
      perKilo: quotePerKilo,
      limit: profile.quoteSpansPerKiloMax,
      sample: paragraphSample(paragraphs[quoteParagraphs[0] || 0]),
    });
  }
  if (dialogueRatio > profile.dialogueRatioMax) {
    const dialogueParagraphs = paragraphs
      .map((paragraph, index) => (QUOTE_SPAN_TEST_RE.test(paragraph) ? index : -1))
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(dialogueParagraphs, ranges, beats),
      beatIds: beatIdsOf(dialogueParagraphs),
      kind: 'dialogue_ratio',
      ratio: dialogueRatio,
      limit: profile.dialogueRatioMax,
    });
  }
  if (totalChars >= 600 && dialogueRatio < profile.dialogueRatioMin) {
    // 缺口折成汉字数：比例式的「补到 14.4%」对写手不构成约束，
    // 轮 2 实测 7.85% 就是重写收到比例后仍然写成整段叙述。
    const dialogueChars = Math.round((dialogueRatio / 100) * totalChars);
    const minDialogueChars = Math.ceil((profile.dialogueRatioMin / 100) * totalChars);
    // 全章一句一句找：每个低于下限的拍都要进清单，只挂最差一拍补不齐。
    const lowBeatIds = beats
      .filter((beat, index) => {
        const [from, to] = ranges[index] || [0, 0];
        const beatText = paragraphs.slice(from, to).join('\n\n');
        return countWords(beatText) > 0 && measureDialogueRatio(beatText) < profile.dialogueRatioMin;
      })
      .map((beat) => beat.id);
    violations.push({
      beatId: worstBeatFor(
        paragraphs
          .map((paragraph, index) => (QUOTE_SPAN_TEST_RE.test(paragraph) ? index : -1))
          .filter((index) => index >= 0),
        ranges,
        beats
      ),
      beatIds: lowBeatIds,
      kind: 'dialogue_low',
      ratio: dialogueRatio,
      limit: profile.dialogueRatioMin,
      totalChars,
      dialogueChars,
      deficitChars: Math.max(0, minDialogueChars - dialogueChars),
    });
  }
  if (imageryPerKilo > profile.imageryPerKiloMax) {
    const imageryParagraphs = paragraphs
      .map((paragraph, index) =>
        /像|如同|仿佛|宛如|好似|犹如/.test(paragraph) ? index : -1
      )
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(imageryParagraphs, ranges, beats),
      // 全章密度不是一个拍造成的：所有含比喻的拍都进清单，
      // 只重写最差一拍拉不回全章密度（轮 2 只剩最差一拍达标，全章仍 3.44）。
      beatIds: beatIdsOf(imageryParagraphs),
      kind: 'imagery_density',
      perKilo: imageryPerKilo,
      limit: profile.imageryPerKiloMax,
      sample: paragraphSample(
        paragraphs.find((paragraph) => /像|如同|仿佛|宛如|好似|犹如/.test(paragraph)) || ''
      ),
    });
  }
  if (genericPerKilo > profile.genericRefPerKiloMax) {
    const genericParagraphs = paragraphs
      .map((paragraph, index) => (GENERIC_REF_TEST_RE.test(paragraph) ? index : -1))
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(genericParagraphs, ranges, beats),
      beatIds: beatIdsOf(genericParagraphs),
      kind: 'generic_reference',
      refs: genericRefs,
      perKilo: genericPerKilo,
      limit: profile.genericRefPerKiloMax,
      sample: paragraphSample(
        paragraphs.find((paragraph) => GENERIC_REF_TEST_RE.test(paragraph)) || ''
      ),
    });
  }

  // 1. 每拍段数 N±2
  beats.forEach((beat, i) => {
    const [from, to] = ranges[i] || [0, 0];
    const actual = to - from;
    const expected = Number(beat.paragraphs) || 0;
    if (expected && Math.abs(actual - expected) > profile.beatTolerance) {
      violations.push({
        beatId: beat.id,
        kind: 'count',
        expected,
        actual,
        tolerance: profile.beatTolerance,
      });
    }
  });

  // 2. 硬拦只有一条：单段 >320。
  lengths.forEach((chars, index) => {
    if (chars <= profile.paragraphHardMax) return;
    violations.push({
      beatId: beatIdAt(index),
      kind: 'too_long',
      index,
      chars,
      limit: profile.paragraphHardMax,
      sample: paragraphSample(paragraphs[index]),
    });
  });

  // 3. 40–79 段占比不得超过范文 28.9% + 10pp。
  const midShortIndices = lengths
    .map((chars, index) => (chars >= underBucketMax && chars < shortBucketMax ? index : -1))
    .filter((index) => index >= 0);
  if (buckets['40to79'].ratio > Math.round(profile.fragmentRatioMax * 1000) / 10) {
    violations.push({
      beatId: worstBeatFor(midShortIndices, ranges, beats),
      kind: 'fragment_ratio',
      ratio: buckets['40to79'].ratio,
      limit: Math.round(profile.fragmentRatioMax * 1000) / 10,
      count: buckets['40to79'].count,
      total: lengths.length,
    });
  }

  // 4. 连续 3 段都 <40 才判「碎」。
  let shortStart = 0;
  let shortRun = 0;
  const flushShortRun = () => {
    if (shortRun < profile.shortRun) return;
    const ids = new Set();
    for (let i = shortStart; i < shortStart + shortRun; i += 1) ids.add(beatIdAt(i));
    for (const beatId of ids) {
      violations.push({
        beatId,
        kind: 'short_run',
        index: shortStart,
        run: shortRun,
        chars: lengths.slice(shortStart, shortStart + shortRun),
        sample: paragraphSample(paragraphs[shortStart]),
      });
    }
  };
  for (let i = 0; i <= lengths.length; i += 1) {
    if (i < lengths.length && lengths[i] < profile.shortFragmentMax) {
      if (!shortRun) shortStart = i;
      shortRun += 1;
      continue;
    }
    flushShortRun();
    shortRun = 0;
  }

  // 5. 段均偏离范文 ±15%。
  if (mean < profile.meanMin || mean > profile.meanMax) {
    const side = mean < profile.meanMin ? 'low' : 'high';
    const indices = lengths
      .map((chars, index) => {
        if (side === 'low' ? chars < profile.paragraphMin : chars > profile.paragraphMax) return index;
        return -1;
      })
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(indices, ranges, beats),
      kind: 'avg',
      mean,
      range: stats.meanRange,
      side,
    });
  }

  // 4. 对白连续独立成段
  const dialogueOnly = paragraphs.map((paragraph) =>
    DIALOGUE_ONLY_RE.test(normalizedParagraph(paragraph))
  );
  const pushTalkViolation = (start, length) => {
    const ids = new Set();
    for (let i = start; i < start + length; i += 1) ids.add(beatIdAt(i));
    for (const beatId of ids) {
      violations.push({
        beatId,
        kind: 'dialogue_stack',
        index: start,
        run: length,
        sample: paragraphSample(paragraphs[start]),
      });
    }
  };
  let talkStart = 0;
  let talkRun = 0;
  const flushTalkRun = (endIndex) => {
    if (talkRun >= 3) {
      pushTalkViolation(talkStart, talkRun);
    } else if (talkRun === 2) {
      const shortEnough = paragraphs
        .slice(talkStart, talkStart + 2)
        .every((paragraph) => sentenceCount(paragraph) <= 2);
      const hasActionAround =
        talkStart > 0 &&
        !dialogueOnly[talkStart - 1] &&
        endIndex < paragraphs.length &&
        !dialogueOnly[endIndex];
      if (!shortEnough || !hasActionAround) pushTalkViolation(talkStart, 2);
    }
  };
  for (let i = 0; i <= dialogueOnly.length; i += 1) {
    if (i < dialogueOnly.length && dialogueOnly[i]) {
      if (!talkRun) talkStart = i;
      talkRun += 1;
      continue;
    }
    flushTalkRun(i);
    talkRun = 0;
  }

  // 5. 引号统一为全角 “”，禁止「」
  paragraphs.forEach((paragraph, index) => {
    if (!CORNER_QUOTE_RE.test(paragraph)) return;
    violations.push({
      beatId: beatIdAt(index),
      kind: 'corner_quote',
      index,
      sample: paragraphSample(paragraph),
    });
  });

  return {
    applicable: true,
    totalParagraphs: paragraphs.length,
    avgChars: Math.round((totalChars / paragraphs.length) * 10) / 10,
    beatIds: [
      ...new Set(
        violations.flatMap((row) =>
          Array.isArray(row.beatIds) && row.beatIds.length ? row.beatIds : [row.beatId]
        ).filter(Boolean)
      ),
    ],
    violations,
    summary: summarizeShapeViolations(violations, profile),
    buckets,
    stats,
    quality: qualityStats,
    distribution: {
      hardMax: profile.paragraphHardMax,
      fragmentRatio: buckets['40to79'].ratio,
      fragmentLimit: Math.round(profile.fragmentRatioMax * 1000) / 10,
      mean,
      meanRange: stats.meanRange,
      countWithinPlan: !violations.some((row) => row.kind === 'count'),
      passed: violations.length === 0,
    },
  };
}

/** 违规按类型计数：分布校验下只保留这十二类。 */
const SHAPE_KINDS = [
  'count',
  'too_long',
  'fragment_ratio',
  'short_run',
  'avg',
  'dialogue_stack',
  'corner_quote',
  'short_sentence',
  'quote_density',
  'dialogue_ratio',
  'dialogue_low',
  'imagery_density',
  'generic_reference',
];

/**
 * 违规按类型计数。
 *
 * profile 只为与其它形态函数保持同一套调用签名（调用方统一把 profile 传进来），
 * 这里按类型计数，不读任何阈值。
 */
function summarizeShapeViolations(violations, profile = DEFAULT_PROFILE) {
  const summary = { total: 0 };
  for (const kind of SHAPE_KINDS) summary[kind] = 0;
  for (const row of violations || []) {
    const kind = String(row && row.kind ? row.kind : '');
    if (!kind) continue;
    summary[kind] = (summary[kind] || 0) + 1;
    summary.total += 1;
  }
  return summary;
}

/**
 * 交付判定：分布校验。
 *
 * 与 checkParagraphShape 同一口径，不再有「逐段 80–140」的土办法：
 *   - hardBlocked：单段 >320；
 *   - distributionOk：40–79 占比、段均、每拍段数、连续短段都在范文范围内；
 *   - styleOk：对白堆叠、直角引号；
 *   - passed：以上全部通过。
 *
 * profile.enabled=false（作者关掉形态检查）时整层放行：不产生 blocking，
 * 调用方据此不会发起形态重写、补对白、后台修补，也不会挂形态徽标。
 *
 * @param {Object} shape checkParagraphShape 的返回值
 * @param {Object} [profile] 形态阈值档案
 */
function evaluateShapeDelivery(shape, profile = DEFAULT_PROFILE) {
  const summary = shape && shape.summary
    ? shape.summary
    : summarizeShapeViolations(shape && shape.violations, profile);
  const blocking = shape && Array.isArray(shape.violations) ? shape.violations : [];
  if (!profile.enabled) {
    return {
      hardBlocked: false,
      distributionOk: true,
      styleOk: true,
      passed: Boolean(shape && shape.applicable),
      blocking: [],
      summary,
      quality: (shape && shape.quality) || null,
      buckets: (shape && shape.buckets) || {},
      stats: (shape && shape.stats) || null,
      distribution: (shape && shape.distribution) || null,
    };
  }
  const hardBlocked = blocking.some((row) => row.kind === 'too_long');
  // 分布判定的优先级写死：字数 > 每拍段数 > 段长分布。
  // 段均偏低是碎段，仍算失败；段均偏高只是这一章内容多——按拍收段之后
  // 段数被压到计划、字数没减，段均必然偏高，此时让段长分布让路，只记数。
  const distributionOk = !blocking.some((row) => {
    if (
      [
        'count',
        'fragment_ratio',
        'short_run',
        'short_sentence',
        'quote_density',
        'dialogue_ratio',
        'dialogue_low',
        'imagery_density',
        'generic_reference',
      ].includes(row.kind)
    ) {
      return true;
    }
    return row.kind === 'avg' && row.side === 'low';
  });
  const styleOk = !blocking.some((row) =>
    ['dialogue_stack', 'corner_quote'].includes(row.kind)
  );
  return {
    hardBlocked,
    distributionOk,
    styleOk,
    passed: shape && shape.applicable && blocking.length === 0,
    blocking,
    summary,
    // 验收要用同一份阈值（比喻 2.1、对白下限 14.4）。缺了这一层，
    // shapeAcceptProblems 的 limitOf 全部取到 0：对白下限分支直接不执行，
    // 比喻/泛称也会把「上限 0」当成结论，线上就出现「下限形同虚设」。
    quality: (shape && shape.quality) || null,
    buckets: (shape && shape.buckets) || {},
    stats: (shape && shape.stats) || null,
    distribution: (shape && shape.distribution) || null,
  };
}

/**
 * 扩写与重写共用的验收口径。
 *
 * 尺子与交付完全一致（同一个 evaluateShapeDelivery）：40–79 字段本身不算
 * 问题，只有单段 >320、连续 3 段 <40、40–79 占比超 38.9% 才拦。
 *
 * 与交付唯一的差别是比法：交付判「全章现状」，这里判「这次改动新造出来的
 * 违规」。全章本来就有 40–79 超额时，不能因此把一次有效的扩写整组拒掉——
 * 那正是线上扩写一次都不生效的原因（模型给出 41–85 字段就被判不合格）。
 *
 * @param {Object} before 改动前的交付判定
 * @param {Object} after 改动后的交付判定
 * @param {string[]} ownedBeatIds 本次改动涉及的拍
 * @returns {string[]} 新造出来的违规（空数组表示通过）
 */
function shapeAcceptProblems(before, after, ownedBeatIds, profile = DEFAULT_PROFILE) {
  const problems = [];
  const owned = new Set(ownedBeatIds || []);
  const beforeBlocking = (before && before.blocking) || [];
  const afterBlocking = (after && after.blocking) || [];

  const countKind = (rows, kind) => rows.filter((row) => row.kind === kind).length;

  const longBefore = countKind(beforeBlocking, 'too_long');
  const longAfter = countKind(afterBlocking, 'too_long');
  if (longAfter > longBefore) {
    problems.push(`新增 ${longAfter - longBefore} 段超过 ${profile.paragraphHardMax} 字`);
  }

  const runBefore = countKind(beforeBlocking, 'short_run');
  const runAfter = countKind(afterBlocking, 'short_run');
  if (runAfter > runBefore) {
    problems.push(
      `新增 ${runAfter - runBefore} 处连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字`
    );
  }

  // 段数按拍 ±2 是排布约束，在新增段验收（filterAppendParagraphs）与重写指令里判，
  // 这里不重复：整章区间是按权重反推的，同一次改动会让别的拍跟着漂。

  const limit = (after && after.distribution && after.distribution.fragmentLimit) || 0;
  const ratioBefore = (before && before.distribution && before.distribution.fragmentRatio) || 0;
  const ratioAfter = (after && after.distribution && after.distribution.fragmentRatio) || 0;
  if (ratioBefore <= limit && ratioAfter > limit) {
    problems.push(`${profile.buckets[1].label} 字段占比 ${ratioAfter}%（上限 ${limit}%）`);
  }

  // 文字质感三项：只拦「这次改动新造出来的超限」，原本就超的只要没变差就放行，
  // 否则一次有效的重写会因为整章底子差被整组回滚。
  const metricOf = (rows, kind, field) => {
    const row = (rows || []).find((item) => item.kind === kind);
    return row ? Number(row[field]) || 0 : 0;
  };
  const limitOf = (field) =>
    (after && after.quality && after.quality.limits && after.quality.limits[field]) ||
    (before && before.quality && before.quality.limits && before.quality.limits[field]) ||
    0;
  for (const [kind, field, limitField, label, unit] of [
    ['short_sentence', 'ratio', 'shortSentenceRatio', '≤12 字短句占比', '%'],
    ['quote_density', 'perKilo', 'quotePerKilo', '引号片段密度', ' 处/千字'],
    ['dialogue_ratio', 'ratio', 'dialogueRatio', '对白占比', '%'],
    ['imagery_density', 'perKilo', 'imageryPerKilo', '比喻密度', ' 处/千字'],
    ['generic_reference', 'perKilo', 'genericPerKilo', '泛称指代密度', ' 处/千字'],
  ]) {
    const beforeValue = metricOf(beforeBlocking, kind, field);
    const afterValue = metricOf(afterBlocking, kind, field);
    const cap = limitOf(limitField);
    if (beforeValue <= cap ? afterValue > cap : afterValue > beforeValue) {
      problems.push(`${label} ${afterValue}${unit}（上限 ${cap}${unit}）`);
    }
  }

  // 对白下限是反向指标：低于下限要补，越补越低才是变差。
  const dialogueMin = limitOf('dialogueRatioMin');
  const lowBefore = metricOf(beforeBlocking, 'dialogue_low', 'ratio');
  const lowAfter = metricOf(afterBlocking, 'dialogue_low', 'ratio');
  if (dialogueMin > 0) {
    const beforeUnder = lowBefore > 0 ? lowBefore : dialogueMin;
    const afterUnder = lowAfter > 0 ? lowAfter : dialogueMin;
    if (beforeUnder >= dialogueMin ? afterUnder < dialogueMin : afterUnder < beforeUnder) {
      problems.push(`对白占比 ${afterUnder}%（下限 ${dialogueMin}%）`);
    }
  }

  return problems;
}

/**
 * 把一组形态违规压缩成给写手看的一句话，同类只报数量，不逐段罗列。
 */
function describeShapeViolations(rows, profile = DEFAULT_PROFILE) {
  const list = Array.isArray(rows) ? rows : [];
  const count = list.find((row) => row.kind === 'count');
  const parts = [];
  if (count) parts.push(`实际 ${count.actual} 段，目标是 ${count.expected}±${count.tolerance} 段`);
  const ratio = list.find((row) => row.kind === 'fragment_ratio');
  if (ratio) parts.push(`${profile.buckets[1].label} 字段占 ${ratio.ratio}%（上限 ${ratio.limit}%）`);
  const avg = list.find((row) => row.kind === 'avg');
  if (avg) parts.push(`段均 ${avg.mean}，范文区间 ${avg.range[0]}–${avg.range[1]}`);
  const shortSentences = list.find((row) => row.kind === 'short_sentence');
  if (shortSentences) {
    parts.push(
      `≤${profile.shortSentenceMaxChars} 字短句 ${shortSentences.ratio}%（上限 ${shortSentences.limit}%，范文 ${SAMPLE_SHORT_SENTENCE_RATIO}%）`
    );
  }
  const quoteDensity = list.find((row) => row.kind === 'quote_density');
  if (quoteDensity) {
    parts.push(
      `引号片段 ${quoteDensity.perKilo} 处/千字（上限 ${quoteDensity.limit}，范文 ${SAMPLE_QUOTE_SPANS_PER_KILO}）`
    );
  }
  const dialogueRatio = list.find((row) => row.kind === 'dialogue_ratio');
  if (dialogueRatio) {
    parts.push(
      `对白占比 ${dialogueRatio.ratio}%（上限 ${dialogueRatio.limit}%，范文 ${SAMPLE_DIALOGUE_RATIO}%）`
    );
  }
  const dialogueLow = list.find((row) => row.kind === 'dialogue_low');
  if (dialogueLow) {
    parts.push(
      `对白占比 ${dialogueLow.ratio}%（下限 ${dialogueLow.limit}%，范文 ${SAMPLE_DIALOGUE_RATIO}%）`
    );
  }
  const imagery = list.find((row) => row.kind === 'imagery_density');
  if (imagery) {
    parts.push(
      `比喻 ${imagery.perKilo} 处/千字（上限 ${imagery.limit}，范文 ${SAMPLE_IMAGERY_PER_KILO}）`
    );
  }
  const generic = list.find((row) => row.kind === 'generic_reference');
  if (generic) {
    parts.push(
      `泛称指代 ${generic.perKilo} 处/千字（上限 ${generic.limit}，范文 ${SAMPLE_GENERIC_REF_PER_KILO}）`
    );
  }
  const tooLong = list.filter((row) => row.kind === 'too_long').length;
  if (tooLong) parts.push(`有 ${tooLong} 段超过 ${profile.paragraphHardMax} 字`);
  const shortRun = list.find((row) => row.kind === 'short_run');
  if (shortRun) parts.push(`有连续 ${shortRun.run} 段不足 ${profile.shortFragmentMax} 字`);
  const talks = list.filter((row) => row.kind === 'dialogue_stack').length;
  if (talks) parts.push('对白连续独立成段');
  const quotes = list.filter((row) => row.kind === 'corner_quote').length;
  if (quotes) parts.push(`有 ${quotes} 段使用「」`);
  return parts.join('；');
}

/**
 * 拼出全章正文，并按组应用段落合并（不跨组，组边界天然算场景边界）。
 *
 * 返回合并前后的两份正文，方便直接对比同一份稿子的两种形态。
 */
function composeChapterContent({ groups, existingBody = '', mergeScenes = true, profile = DEFAULT_PROFILE }) {
  const stitched = stitchGroups(groups, existingBody);
  if (!mergeScenes) {
    return { content: stitched, contentBeforeMerge: stitched, mergedParagraphs: 0 };
  }

  let mergedParagraphs = 0;
  const body = groups.reduce((text, group) => {
    if (!group.content) return text;
    const rows = splitParagraphs(group.content);
    const mergedRows = mergeSceneParagraphs(rows, { maxChars: profile.sceneMergeMax });
    mergedParagraphs += rows.length - mergedRows.length;
    return appendFresh(text, mergedRows.join('\n\n'));
  }, String(existingBody || '').trim());

  return { content: body, contentBeforeMerge: stitched, mergedParagraphs };
}

/**
 * 压到不超过 maxChars，且**永不删除最后一个自然段**。
 *
 * 旧实现从末尾往前 pop，超限时会把章末钩子一起删掉（实测第 4 篇就是这样
 * 变成平铺收尾）。现在把末段单独保护起来，只从它前面的正文尾部往前删：
 * 保住开头与章末钩子，删掉的是靠近结尾的铺陈段。
 *
 * 极端情况下只剩末段仍超限，也保留末段并标记 trimmed——宁可超出上限，
 * 也不交付一个没有结尾的章节。
 *
 * @returns {{text: string, trimmed: boolean, removedParagraphs: number, keptLast: boolean}}
 */
function trimToChars(text, maxChars) {
  const paragraphs = splitParagraphs(text);
  if (!paragraphs.length) {
    return { text: '', trimmed: false, removedParagraphs: 0, keptLast: false };
  }

  const join = (body, last) => (last ? [...body, last] : body).join('\n\n');
  const firstPass = join(paragraphs.slice(0, -1), paragraphs[paragraphs.length - 1]);
  if (countWords(firstPass) <= maxChars) {
    return { text: firstPass, trimmed: false, removedParagraphs: 0, keptLast: true };
  }

  const last = paragraphs[paragraphs.length - 1];
  const body = paragraphs.slice(0, -1);
  let removed = 0;
  while (body.length && countWords(join(body, last)) > maxChars) {
    body.pop();
    removed += 1;
  }

  return {
    text: join(body, last),
    trimmed: true,
    removedParagraphs: removed,
    keptLast: true,
  };
}

/**
 * 交付前的段落节奏校正：只拆/合，不改一个字。
 *
 * 规划段数已按范文段均 112 字反推，但模型仍可能写超（实测一章 6328 字）。
 * 这时不许把 200–300 字的长段直接交给作者：
 *   1. 段均 > 129：挑最长的多句段对半拆，直到回到 ±15% 区间；
 *   2. 段均 < 95.3：在不超过 160 字的前提下合并最短的相邻段；
 *   3. 拆到只剩单句段仍超标时停手，交给形态自检如实报告。
 *
 * 拆分点在句子边界，正文一个字不增删；与「静默改写作者文字」是两回事。
 */
function rebalanceParagraphShape(text, profile = DEFAULT_PROFILE) {
  const paragraphs = splitParagraphs(text);
  const meanOf = (rows) =>
    rows.length
      ? Math.round((rows.reduce((sum, row) => sum + countWords(row), 0) / rows.length) * 100) / 100
      : 0;
  const meanBefore = meanOf(paragraphs);
  let split = 0;
  let merged = 0;
  let guard = 0;

  // 先拆：段均超标时，挑最长的多句段对半拆。
  while (guard < 400) {
    if (meanOf(paragraphs) <= profile.meanMax) break;
    let bestIndex = -1;
    let bestChars = 0;
    paragraphs.forEach((paragraph, index) => {
      const chars = countWords(paragraph);
      if (sentenceCount(paragraph) < 2 || chars < profile.paragraphMax) return;
      if (chars > bestChars) {
        bestChars = chars;
        bestIndex = index;
      }
    });
    if (bestIndex < 0) break;
    const sentences = splitSentences(paragraphs[bestIndex]);
    if (sentences.length < 2) break;
    const half = bestChars / 2;
    let acc = 0;
    let cut = 1;
    for (let i = 0; i < sentences.length - 1; i += 1) {
      acc += countWords(sentences[i]);
      if (acc >= half) {
        cut = i + 1;
        break;
      }
    }
    const left = sentences.slice(0, cut).join('');
    const right = sentences.slice(cut).join('');
    if (!left || !right) break;
    // 拆完若段均反而掉到下限以下，说明这一段本来就不该拆（例如 150 字拆成 75+75）。
    // 宁可留着 150 字让自检如实报「偏高」，也不制造一堆 75 字的碎段。
    const next = paragraphs.slice();
    next.splice(bestIndex, 1, left, right);
    if (meanOf(next) < profile.meanMin) break;
    paragraphs.splice(bestIndex, 1, left, right);
    split += 1;
    guard += 1;
  }

  // 再合：只有段均偏低时才合，且合完不超过段均上限 129。
  // 用 129 而不是 160，避免「合到 150 → 又超均 → 再拆」来回震荡。
  while (guard < 400 && paragraphs.length > 1) {
    if (meanOf(paragraphs) >= profile.meanMin) break;
    let best = null;
    for (let i = 0; i < paragraphs.length - 1; i += 1) {
      const combined = countWords(paragraphs[i]) + countWords(paragraphs[i + 1]);
      if (combined > profile.meanMax) continue;
      if (!best || combined < best.combined) best = { i, combined };
    }
    if (!best) break;
    paragraphs.splice(best.i, 2, `${paragraphs[best.i]}${paragraphs[best.i + 1]}`);
    merged += 1;
    guard += 1;
  }

  return {
    content: paragraphs.join('\n\n'),
    split,
    merged,
    meanBefore,
    meanAfter: meanOf(paragraphs),
  };
}

/** 交付形态 = 跑飞兜底截断 + 段落节奏校正；截断与拆合都写进 stats。 */
function finalizeChapterShape(text, profile = DEFAULT_PROFILE) {
  const normalized = normalizeChapterShape(text, profile);
  const rebalanced = rebalanceParagraphShape(normalized.content, profile);
  return {
    content: rebalanced.content,
    truncated: normalized.truncated,
    removedParagraphs: normalized.removedParagraphs,
    keptLast: normalized.keptLast,
    originalChars: normalized.originalChars,
    chars: countWords(rebalanced.content),
    rebalance: {
      split: rebalanced.split,
      merged: rebalanced.merged,
      meanBefore: rebalanced.meanBefore,
      meanAfter: rebalanced.meanAfter,
    },
  };
}

/**
 * 写作链路中途的安全兜底：只挡「跑飞」，不按验收上限删稿。
 *
 * 这里用 profile.runawayMaxChars（默认仍是 7000，按作品目标比例缩放），
 * 而不是严格交付上限 maxChapterChars（默认 6056）。原因：起稿、重写、扩写
 * 每个阶段结束都会走到这里，如果中途就按 6056 硬删，后面的定点压缩根本
 * 没有机会执行，被删掉的段落也回不来。严格上限在整轮写作结束、交付之前
 * 统一处理（先压缩、后硬删）。
 *
 * 截断时最后一段始终保留，见 trimToChars。
 *
 * @param {string} text
 * @param {object} [profile]
 * @returns {{content: string, truncated: boolean, removedParagraphs: number, keptLast: boolean, originalChars: number, chars: number}}
 */
function normalizeChapterShape(text, profile = DEFAULT_PROFILE) {
  const original = String(text || '').trim();
  const originalChars = countWords(original);
  const runawayMax = Number(profile.runawayMaxChars) > 0
    ? profile.runawayMaxChars
    : MAX_CHAPTER_CHARS;
  const capped = trimToChars(original, runawayMax);

  return {
    content: capped.text,
    truncated: capped.trimmed,
    removedParagraphs: capped.removedParagraphs,
    keptLast: capped.keptLast,
    originalChars,
    chars: countWords(capped.text),
  };
}

/**
 * 选出值得压缩的长段，并生成「只压这些段」的定点指令。
 *
 * 只在整章超过严格上限时调用一次。选择规则：
 *   - 最后一段永不入选（章末钩子不能动）；
 *   - 优先挑最长的段落，最多 6 段；
 *   - 估算每段能压掉约 45%，按超出量决定选几段，避免把整章都洗一遍。
 *
 * 返回 null 表示没有可压缩对象（例如正文只有一段），调用方直接回落硬删。
 *
 * @param {string} text
 * @param {object} profile
 * @returns {{targets: Array<{index:number, chars:number}>, excess:number, instruction:string}|null}
 */
function buildLengthCompressionInstruction(text, profile = DEFAULT_PROFILE) {
  const paragraphs = splitParagraphs(text);
  const totalChars = countWords(paragraphs.join('\n\n'));
  const maxChars = Number(profile.maxChapterChars) > 0
    ? profile.maxChapterChars
    : MAX_CHAPTER_CHARS;
  const excess = totalChars - maxChars;
  if (excess <= 0 || paragraphs.length < 2) return null;

  const candidates = paragraphs
    .slice(0, -1)
    .map((paragraph, index) => ({ index, chars: countWords(paragraph) }))
    .filter((row) => row.chars >= 60)
    .sort((a, b) => b.chars - a.chars);

  if (!candidates.length) return null;

  const targets = [];
  let estimatedSaving = 0;
  for (const candidate of candidates) {
    if (targets.length >= 6) break;
    targets.push(candidate);
    // 与提示词里「压到原文 50%–65%」对应，取中值估算。
    estimatedSaving += candidate.chars * 0.4;
    if (estimatedSaving >= excess) break;
  }
  targets.sort((a, b) => a.index - b.index);

  const blocks = targets.map(({ index }) => [
    `【第 ${index} 段】`,
    '原文：',
    paragraphs[index],
  ].join('\n')).join('\n\n');

  const instruction = [
    '你是一名长篇小说修稿员。下面这一章超过了字数上限，需要做一次定点压缩。',
    `当前约 ${totalChars} 字，必须压到 ${maxChars} 字以内（含标点）。`,
    '',
    '硬性约束：',
    '1. 只允许修改下面列出的段落，其他段落（尤其最后一段）必须原样保留。',
    '2. 不得增删段落，不得拆分或合并段落；revisions 的段落序号只能来自列出的序号。',
    '3. 每段压到原文的 50%–65%：删掉重复的动作、神态、环境渲染、解释和同义反复。',
    '4. 必须保留：发生的事件、新信息、人物选择与动机、关系变化、关键道具的归属、数量与日期、伏笔。',
    '5. 不得新增原文没有的人名、地名、道具、数字或事实，不得改变任何事实与立场。',
    '6. 不要输出解释或 markdown，只输出一个 JSON 对象。',
    '',
    '输出格式：',
    '{"revisions":[{"paragraphIndex":0,"text":"压缩后的整段","reason":"一句话"}]}',
    '',
    '需要压缩的段落：',
    blocks,
  ].join('\n');

  return { targets, excess, totalChars, maxChars, instruction };
}

/**
 * 这一组是否明显没写够。
 *
 * 只看字数，不看段数：段落已经交给叙事节奏，强行按计划段数续写会把刚合好的
 * 小场景重新拆碎。末组允许收束，所以不看收尾词。
 */
function needsContinuation(group, force = false) {
  if (group.continued || !group.content) return false;
  const shortText = countWords(group.content) < group.targetChars * MIN_TARGET_RATIO;
  if (force) return true;
  if (group.isLast) return shortText;
  return shortText || hasClosingTone(group.content);
}

function usageSum(calls) {
  let prompt = 0;
  let completion = 0;
  let total = 0;
  let seen = false;
  for (const call of calls) {
    const usage = call.usage;
    if (!usage) continue;
    seen = true;
    prompt += Number(usage.promptTokens ?? usage.prompt_tokens ?? 0) || 0;
    completion += Number(usage.completionTokens ?? usage.completion_tokens ?? 0) || 0;
    total += Number(usage.totalTokens ?? usage.total_tokens ?? 0) || 0;
  }
  if (!seen) return null;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total || prompt + completion,
  };
}

/**
 * 依次写完所有组。
 *
 * @param {Object} params
 * @param {Object} params.plan 已校验的节拍表
 * @param {string} [params.existingBody] 章节现有正文（拼接时只取尾部避免重复）
 * @param {Function} params.runSegment 真正执行一次模型调用
 * @param {number} [params.maxCalls] 总调用上限
 * @param {Function} [params.log] 每次调用的结构化日志
 * @param {Function} [params.progress] 给前端的进度事件
 */
async function draftInSegments({
  plan,
  existingBody = '',
  runSegment,
  maxCalls = MAX_SEGMENT_CALLS,
  mergeScenes = true,
  brief = null,
  characters = [],
  profile = DEFAULT_PROFILE,
  log = () => {},
  progress = () => {},
  // 一组写完（含续写）后回调：中断续跑要靠它把「写到第几组、已经写了什么」落库。
  onGroupDone = () => {},
}) {
  const groups = planSegments(plan, profile);
  const calls = [];
  let callCount = 0;
  let degraded = '';
  let budgetExhaustedBy = '';
  let continuationSkipped = 0;
  let finishReason = 'stop';
  let boundaryTrimmed = 0;
  let boundaryConflicts = 0;
  let continuationDropped = 0;
  // 前情账本注入次数：第 2 组起每次起稿都带一份。
  let ledgerGroups = 0;
  // 起稿当场收段：合并次数与合不动的拍（后者留给交付自检兜底，不整组回滚）。
  let draftTrimmed = 0;
  const draftOverflow = [];

  /**
   * 起稿收段：把每拍收到「计划段数」——比容差更紧，把 ±2 留给扩写追加。
   *
   * 只合并不删字，pickPair 保证合并后不超 320、不造连续 3 段 <40。
   * 不做拆段：字数不够交给续写与扩写，拆段只会把段均拉下来。
   */
  const trimDraft = (target) => {
    const trim = trimBeatParagraphs(target, plan, target.beatIds, { profile });
    draftTrimmed += trim.merged;
    if (trim.overflow > 0) {
      draftOverflow.push({
        group: target.index,
        beatIds: target.beatIds,
        overflow: trim.overflow,
        beats: trim.overflowBeats,
      });
    }
    return trim;
  };

  const invoke = async ({ instruction, group, kind }) => {
    callCount += 1;
    const startedAt = Date.now();
    const out = await runSegment({ instruction, group, kind, callIndex: callCount });
    const durationMs = Date.now() - startedAt;
    const content = String(out?.content || '').trim();
    const entry = {
      call: callCount,
      kind,
      group: group.index,
      beatIds: group.beatIds,
      durationMs,
      finishReason: out?.finishReason || '',
      chars: countWords(content),
      usage: out?.usage || null,
    };
    calls.push(entry);
    log(entry);
    if (out?.finishReason) finishReason = out.finishReason;
    return { ...out, content };
  };

  for (const group of groups) {
    if (degraded) break;
    if (callCount >= maxCalls) {
      degraded = 'call_limit';
      budgetExhaustedBy = 'draft';
      break;
    }

    progress({ phase: 'segment', index: group.index, total: groups.length, beatIds: group.beatIds });
    const tail = tailParagraphs(stitchGroups(groups, existingBody), 3);
    // 每组写完后把已发生的事实整理成账本，随下一组指令传入。
    // 尾三段仍然保留，但只负责衔接语气，不再是唯一记忆。
    const ledger = buildGroupLedger({ groups, groupIndex: group.index, characters });
    if (ledger) ledgerGroups += 1;
    const instruction = buildSegmentInstruction({ plan, group, groups, tail, brief, ledger, profile });

    let out;
    try {
      out = await invoke({ instruction, group, kind: 'initial' });
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
      degraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
      break;
    }

    if (!out.content) {
      degraded = 'empty';
      break;
    }

    group.called = true;
    // 先记下「原本有没有收尾语气」，再去掉尾句。去掉之后再判断，
    // 中间的收尾信号就丢了，续写永远不会触发。
    const closingHit = !group.isLast && hasClosingTone(out.content);
    const initialContent = group.isLast ? out.content : stripClosingTail(out.content);
    const bounded = enforceGroupBoundary({ content: initialContent, group, groups });
    if (bounded.boundaryTrimmed) boundaryTrimmed += 1;
    if (bounded.boundaryConflict) boundaryConflicts += 1;
    group.content = bounded.content;
    // 写回前就把段数收到计划：模型常把一拍拆成十几段，等到交付自检才发现，
    // 扩写已经因为「段数到顶」没有名额了。
    trimDraft(group);

    // 续写只补到本组目标的字数；到量即停，不再用段数或 105% 硬线二次裁剪。
    //
    // 续写是四类调用里最低优先级：必须给后面尚未起稿的组留出初稿调用。
    // 旧逻辑只看 callCount < maxCalls，3 组时前两组各续写一次就把 8 次预算
    // 吃掉了 6 次，轮到形态重写只剩 2 次，扩写直接为 0。
    const remainingInitials = groups.length - 1 - groups.indexOf(group);
    const needsMore =
      needsContinuation(group, closingHit) && countWords(group.content) < group.targetChars;
    const canContinue = callCount + 1 + remainingInitials <= maxCalls;
    if (needsMore && !canContinue) {
      continuationSkipped += 1;
    }
    if (needsMore && canContinue) {
      progress({ phase: 'continue', index: group.index, total: groups.length });
      const remainingChars = Math.max(120, group.targetChars - countWords(group.content));
      const contInstruction = buildContinuationInstruction({
        plan,
        group,
        groups,
        tail: continuationAnchor(group.content, profile),
        remainingChars,
        brief,
        profile,
      });

      try {
        const cont = await invoke({ instruction: contInstruction, group, kind: 'continuation' });
        if (cont.content) {
          const cleaned = group.isLast ? cont.content : stripClosingTail(cont.content);
          const contBounded = enforceGroupBoundary({ content: cleaned, group, groups });
          if (contBounded.boundaryTrimmed) boundaryTrimmed += 1;
          if (contBounded.boundaryConflict) boundaryConflicts += 1;
          if (contBounded.content) {
            // 续写第一段如果在复述已有内容，整段续写直接丢弃；
            // 不把复述拼进来再靠去重补救——那样已经写偏的续写只会污染正文。
            if (isRestatement(contBounded.content, group.content)) {
              continuationDropped += 1;
            } else {
              group.content = appendFresh(group.content, contBounded.content);
              group.continued = true;
              // 续写很容易再添几段，写完同样按拍收一次，避免边补字数边涨段数。
              trimDraft(group);
            }
          }
        }
      } catch (err) {
        if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
        // 续写失败不推翻已写部分；继续下一组，最终由覆盖自检决定要不要重写。
      }
    }

    // 这一组定稿了（初稿 + 续写 + 收段都已落定）：把快照交给调用方，
    // 中断时它就是「已经写出来的部分」，不必重跑这一组。
    onGroupDone({
      index: group.index,
      total: groups.length,
      beatIds: group.beatIds.slice(),
      content: group.content,
      // 已完成的组（按顺序）拼成的正文，调用方直接落库即可。
      text: groups
        .filter((item) => item.content)
        .map((item) => item.content)
        .join('\n\n'),
    });
  }

  const composed = composeChapterContent({ groups, existingBody, mergeScenes, profile });
  // 作者明确关掉场景合并（mergeScenes=false）时，也不做交付前的拆合：
  // 那等于绕过开关改了正文段落。形态不合只会如实报在自检里。
  const normalized =
    mergeScenes === false
      ? normalizeChapterShape(composed.content, profile)
      : finalizeChapterShape(composed.content, profile);
  const beforeNormalized = normalizeChapterShape(composed.contentBeforeMerge, profile);
  // 拼接后立刻检查：重复描写与时间倒序只记问题，重写交给 rewriteMissingGroups。
  const continuityIssues = detectContinuityIssues({ groups });
  return {
    groups,
    content: normalized.content,
    // 同一份稿子的合并前形态，用来对比段落呼吸；默认合并开启。
    contentBeforeMerge: beforeNormalized.content,
    mergeScenes,
    mergedParagraphs: composed.mergedParagraphs,
    action: 'append',
    calls,
    callCount,
    degraded,
    budgetExhaustedBy,
    continuationSkipped,
    continuations: groups.filter((g) => g.continued).length,
    continuationDropped,
    // 前情账本注入次数与拼接后检出的连续性问题。
    ledgerGroups,
    continuityIssues,
    // 起稿收段：draftTrimmed 是合并次数；draftOverflow 是合不动、仍超计划 ±2 的拍。
    draftTrimmed,
    draftOverflow,
    boundaryTrimmed,
    boundaryConflicts,
    shapeRebalance: normalized.rebalance,
    truncated: normalized.truncated,
    originalChars: normalized.originalChars,
    chars: normalized.chars,
    charsBeforeMerge: beforeNormalized.chars,
    finishReason,
    usage: usageSum(calls),
  };
}

/** 覆盖报告里的节拍 id 落在哪些组。 */
function groupsForIds(groups, ids) {
  const wanted = new Set((ids || []).filter(Boolean));
  return groups.filter((g) => g.beatIds.some((id) => wanted.has(id)));
}

/**
 * 重写后本组字数低于原稿的这个比例，就整组回滚。
 *
 * 取舍写死在这里：内容不缩水优先于段落形态。宁可有几段超长，
 * 也不许一次「修形状」把本组砍掉 15% 以上——实测重写能把全章从 4,608 压到 2,823。
 */
const REWRITE_SHRINK_RATIO = 0.85;

/**
 * 只重写缺拍/写得弱/违规的拍。
 *
 * 其他拍与其他组按快照原样拼回——整组重写会把合格部分一起洗一遍，
 * 实测一次能把全章从 6,679 字压到 4,128；调用次数也会直接顶到上限。
 */
async function rewriteMissingGroups({
  plan,
  groups,
  coverage,
  existingBody = '',
  runSegment,
  maxCalls = MAX_SEGMENT_CALLS,
  callCount = 0,
  mergeScenes = true,
  brief = null,
  mustReveal = [],
  mustWithholdIds = [],
  invariantConflicts = [],
  shapeViolations = [],
  // 形态类问题（比喻/短句/对白/引号）的拍号：配额不够时不能被覆盖类问题一直压住。
  priorityIds = [],
  expandShots = [],
  continuityIssues = [],
  mustRevealIds = [],
  prematureReveal = [],
  profile = DEFAULT_PROFILE,
  log = () => {},
  progress = () => {},
}) {
  const calls = [];
  let count = callCount;
  let degraded = '';
  let budgetExhaustedBy = '';
  const skippedGroups = [];
  let finishReason = 'stop';
  let rewroteGroups = 0;
  let boundaryTrimmed = 0;
  const failedGroups = [];
  // 按组记账：重写后本组低于原稿 85% 就回滚，逐组留痕（组/拍/前后/差值/原因）。
  const groupDeltas = [];
  const rewriteReverted = [];

  const weakIds = (coverage?.weak || []).map((w) => w.id);
  const dupIds = coverage?.handoverDuplicated || [];
  const conflictIds = (invariantConflicts || []).map((conflict) => conflict.beatId);
  // 全章密度类违规会带 row.beatIds（所有含标记的拍）；局部形态问题只有 beatId。
  const shapeIds = [
    ...new Set(
      (shapeViolations || []).flatMap((row) => {
        if (!row) return [];
        const ids = Array.isArray(row.beatIds) && row.beatIds.length ? row.beatIds : [row.beatId];
        return ids.filter(Boolean);
      })
    ),
  ];
  // 连续性问题只点名受影响的拍：重演/倒回所在的组重写，其他组原样保留。
  const continuityIds = [
    ...new Set((continuityIssues || []).flatMap((issue) => issue.beatIds || []).filter(Boolean)),
  ];
  // 信息释放时间表：该在哪一拍说（缺）、以及已经提前说漏的拍（删）。
  const revealIds = [...new Set((mustRevealIds || []).filter(Boolean))];
  const prematureIds = [
    ...new Set((prematureReveal || []).map((item) => item && item.actualBeat).filter(Boolean)),
  ];
  const missingIds = [
    ...(coverage?.missing || []),
    ...weakIds,
    ...dupIds,
    ...(mustWithholdIds || []),
    ...conflictIds,
    ...shapeIds,
    ...continuityIds,
    ...revealIds,
    ...prematureIds,
    ...(expandShots || []).map((shot) => shot && shot.id).filter(Boolean),
  ];
  const wanted = new Set(missingIds);
  const factsOnly = !groupsForIds(groups, missingIds).length && (mustReveal || []).length > 0;
  let affected = factsOnly ? groups.slice(0, 1) : groupsForIds(groups, missingIds);

  // 配额不够时按类别分配，而不是按组号先到先得。
  //
  // 旧行为：affected 按组顺序处理，预算一满就跳过后面的组。线上实测缺拍与揭示
  // 组总在前面，比喻/短句所在的后组一次都轮不到——轮 1 比喻 2.37（上限 2.1）
  // 到交付都没被重写。这里在进入循环前就把配额切好：
  //   - 覆盖类（缺拍/禁写/揭示/连续性）最多占 room-1 组；
  //   - 形态类至少保 1 组，选中的组仍按原顺序处理，保证改写顺序不乱。
  // 分配结果与被挤掉的组都记账，不能静默。
  let allocation = null;
  const room = Math.max(0, maxCalls - count);
  const prioritySet = new Set((priorityIds || []).filter(Boolean));
  const hasPriorityBeat = (group) => group.beatIds.some((id) => prioritySet.has(id));
  const priorityGroups = prioritySet.size ? affected.filter(hasPriorityBeat) : [];
  if (!factsOnly && priorityGroups.length && affected.length > room && room > 0) {
    const coverageGroups = affected.filter((group) => !hasPriorityBeat(group));
    // 全章密度类问题可能铺满所有组，配额不够时先挑标记最密的组：
    // 同样一次重写，改含 4 个违规拍的组比改含 1 个的更可能把密度拉回来。
    const priorityWeight = (group) =>
      group.beatIds.filter((id) => prioritySet.has(id)).length;
    const orderedPriority = [...priorityGroups].sort(
      (a, b) => priorityWeight(b) - priorityWeight(a) || a.index - b.index
    );
    const picked = new Set();
    const keepCoverage = Math.max(0, room - 1);
    for (const group of coverageGroups) {
      if (picked.size >= keepCoverage) break;
      picked.add(group.index);
    }
    for (const group of orderedPriority) {
      if (picked.size >= room) break;
      picked.add(group.index);
    }
    for (const group of affected) {
      if (picked.size >= room) break;
      picked.add(group.index);
    }
    const dropped = affected.filter((group) => !picked.has(group.index));
    affected = affected.filter((group) => picked.has(group.index));
    allocation = {
      room,
      priorityBeatIds: [...prioritySet],
      priorityGroups: affected.filter(hasPriorityBeat).map((group) => group.index),
      keptGroups: affected.map((group) => group.index),
      droppedGroups: dropped.map((group) => group.index),
    };
    if (dropped.length) {
      degraded = 'call_limit';
      budgetExhaustedBy = 'rewrite';
      for (const group of dropped) skippedGroups.push(group.index);
    }
  }

  for (const group of affected) {
    const beats = factsOnly ? group.beats : group.beats.filter((beat) => wanted.has(beat.id));
    if (!beats.length) continue;

    // 预算表切死的重写配额：到顶只交付已改的组，剩余组必须记名，
    // 不能只写一句「到上限」——线上就是这样把「重写吃光预算」藏起来的。
    if (count >= maxCalls) {
      degraded = 'call_limit';
      budgetExhaustedBy = 'rewrite';
      skippedGroups.push(group.index);
      continue;
    }

    progress({ phase: 'rewrite', index: group.index, total: groups.length, beatIds: beats.map((b) => b.id) });
    const before = groups
      .filter((g) => g.index < group.index)
      .map((g) => g.content)
      .filter(Boolean)
      .join('\n\n');
    const afterGroup = groups.find((g) => g.index === group.index + 1);
    const nextHead = afterGroup ? splitParagraphs(afterGroup.content).slice(0, 2).join('\n\n') : '';

    // 替换前的本组原稿：回滚时原样放回。
    const snapshot = group.content;

    const instruction = buildBeatRewriteInstruction({
      plan,
      group,
      groups,
      // 只为补背景事实强制重写时，把本组原有节拍一并列出来，避免补一句身世却丢掉本组动作。
      problemIds: factsOnly ? group.beatIds : (coverage?.missing || []),
      weakIds: factsOnly ? [] : weakIds,
      handoverDupIds: factsOnly ? [] : (coverage?.handoverDuplicated || []),
      mustWithholdIds: factsOnly ? [] : (mustWithholdIds || []),
      invariantConflicts: factsOnly ? [] : (invariantConflicts || []),
      shapeViolations: factsOnly ? [] : (shapeViolations || []),
      expandShots: factsOnly ? [] : (expandShots || []),
      continuityIssues: factsOnly ? [] : (continuityIssues || []),
      mustRevealIds: factsOnly ? [] : revealIds,
      prematureReveal: factsOnly ? [] : (prematureReveal || []),
      tail: tailParagraphs(before || existingBody, 3),
      nextHead,
      brief,
      mustReveal,
      profile,
    });

    count += 1;
    const startedAt = Date.now();
    let out;
    try {
      out = await runSegment({ instruction, group, kind: 'rewrite', callIndex: count });
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
      degraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
      failedGroups.push(group.index);
      break;
    }

    const durationMs = Date.now() - startedAt;
    const content = String(out?.content || '').trim();
    // 重写按原因记账：形态 / 缺拍（含弱拍、重复、补事实）/ 禁写。
    // 同一组同时有多类问题时仍只发一次请求，所以这里记的是「这次请求覆盖了哪些原因」。
    const shapeSet = new Set(shapeIds);
    const reasons = [];
    if (beats.some((beat) => shapeSet.has(beat.id))) reasons.push('shape');
    if (!factsOnly && beats.some((beat) => (coverage?.missing || []).includes(beat.id) || weakIds.includes(beat.id) || dupIds.includes(beat.id))) reasons.push('missing');
    if (!factsOnly && beats.some((beat) => (mustWithholdIds || []).includes(beat.id) || conflictIds.includes(beat.id))) reasons.push('forbidden');
    if (!factsOnly && beats.some((beat) => continuityIds.includes(beat.id))) reasons.push('continuity');
    if (!factsOnly && beats.some((beat) => revealIds.includes(beat.id) || prematureIds.includes(beat.id))) reasons.push('reveal');
    const entry = {
      call: count,
      kind: 'rewrite',
      group: group.index,
      beatIds: beats.map((beat) => beat.id),
      reasons,
      durationMs,
      finishReason: out?.finishReason || '',
      chars: countWords(content),
      usage: out?.usage || null,
    };
    calls.push(entry);
    log(entry);
    if (out?.finishReason) finishReason = out.finishReason;

    const rows = expandedBeatsFrom(out, beats.map((beat) => ({ id: beat.id })));
    if (!rows.length) {
      failedGroups.push(group.index);
      continue;
    }

    // 只清洗点名拍的正文；同组其他拍连一个字都不碰。
    const cleaned = rows
      .map((row) => {
        const joined = row.paragraphs.join('\n\n');
        const safe = group.isLast ? joined : stripClosingTail(joined);
        const bounded = enforceGroupBoundary({ content: safe, group, groups });
        if (bounded.boundaryTrimmed) boundaryTrimmed += 1;
        return { id: row.id, paragraphs: splitParagraphs(bounded.content) };
      })
      .filter((row) => row.paragraphs.length);

    // 写回前的全章交付判定：作为「这次重写新造了哪些违规」的对照基线。
    const beforeDelivery = evaluateShapeDelivery(
      checkParagraphShape(plan, composeChapterContent({ groups, existingBody, mergeScenes, profile }).content, profile),
      profile
    );
    group.content = snapshot;
    if (!cleaned.length) {
      failedGroups.push(group.index);
      continue;
    }
    // 先按真实拍边界切出各拍段落，再把点名拍换成模型新写的段。
    // 用真实边界而不是拼接后按权重反推：反推会把段数摊到没重写的拍上，
    // 瘦身看起来达标、扩写按真实拍算名额时依然没有位置。
    const baseParagraphs = splitParagraphs(snapshot);
    const baseRanges = beatParagraphRanges(group.beats, baseParagraphs.length);
    const byId = new Map(cleaned.map((row) => [row.id, row.paragraphs]));
    const chunks = group.beats.map((beat, index) => {
      const next = byId.get(beat.id);
      if (next && next.length) return next.slice();
      const [from, to] = baseRanges[index] || [0, 0];
      return baseParagraphs.slice(from, to);
    });
    // 先按拍瘦身，再判净增：把重写拆碎的段合回去，别让「段数超」白触发整组回滚。
    // 合并只减不删，形态改好的部分保住；合不动才在下面按段数回滚。
    // 瘦身收到「计划段数」而不是「计划 +2」：那 ±2 正是扩写要用的追加名额。
    const trim = trimBeatParagraphs(group, plan, beats.map((beat) => beat.id), { chunks, profile });

    const afterDelivery = evaluateShapeDelivery(
      checkParagraphShape(plan, composeChapterContent({ groups, existingBody, mergeScenes, profile }).content, profile),
      profile
    );
    // 形态验收与交付同一把尺子：只拦这次重写新造出来的 >320、连续 3 段 <40、
    // 40–79 超配额。全章本来就有的问题不该由一次重写背锅。
    const shapeProblems = shapeAcceptProblems(
      beforeDelivery,
      afterDelivery,
      beats.map((beat) => beat.id),
      profile
    );
    // 内容不缩水优先于段落形态：本组被砍掉 15% 以上就整组回滚。
    // 形态/禁写问题保留原状，由交付自检如实报出——不因为回滚就把违规报成通过。
    const groupBeforeChars = countWords(snapshot);
    const groupAfterChars = countWords(group.content);
    const groupRatio = groupBeforeChars
      ? Math.round((groupAfterChars / groupBeforeChars) * 1000) / 1000
      : 1;
    const groupDelta = groupAfterChars - groupBeforeChars;
    const beatIdsOfGroup = beats.map((beat) => beat.id);
    const shrinkReason = groupRatio < REWRITE_SHRINK_RATIO
      ? `重写后 ${groupAfterChars}/${groupBeforeChars} 字（${Math.round(groupRatio * 100)}%），低于原稿 85%`
      : '';
    // 瘦身之后仍超容差：说明同拍里找不到能合的一对（每对合并都会超 140 字），
    // 这时才回滚，并在原因里写明是段数问题而不是缩水。
    const countReason = trim.overflow > 0
      ? `重写后段数仍超出计划 ±${profile.beatTolerance}（多 ${trim.overflow} 段，无法再合并）`
      : '';
    // 缩水只在「没把形态改好」时才算问题：一次重写如果确实修好了本轮点名的
    // 形态问题，就该保留，不能因为比原稿短就回滚成那份明知不合格的长稿。
    // 段数超出计划也不算回滚理由：合并上限 160 之后，合不动是设计使然，
    // 把稿子退回长段版本只会更差；超出如实记在 draftOverflow / countReason 里。
    // 缩水只在「本轮就是冲着形态去、并且确实改好了」时才放过：
    // 缺拍/揭示类重写把 1160 字砍到 590，形态违规当然会跟着消失，
    // 那不是改好，是删掉了内容，仍按 85% 地板回滚。
    const targetedShape = beats.some((beat) => shapeIds.includes(beat.id));
    const shapeImproved =
      targetedShape && afterDelivery.blocking.length < beforeDelivery.blocking.length;
    if (groupBeforeChars > 0 && (shapeProblems.length || (shrinkReason && !shapeImproved))) {
      group.content = snapshot;
      rewriteReverted.push({
        group: group.index,
        beatIds: beatIdsOfGroup,
        before: groupBeforeChars,
        after: groupAfterChars,
        delta: groupDelta,
        ratio: groupRatio,
        reason: [shrinkReason, countReason, ...shapeProblems].filter(Boolean).join('；'),
        shapeProblems,
        trimmed: trim.merged,
        overflow: trim.overflow,
      });
      groupDeltas.push({
        group: group.index,
        beatIds: beatIdsOfGroup,
        before: groupBeforeChars,
        after: groupAfterChars,
        delta: groupDelta,
        ratio: groupRatio,
        trimmed: trim.merged,
        reverted: true,
      });
      continue;
    }
    groupDeltas.push({
      group: group.index,
      beatIds: beatIdsOfGroup,
      before: groupBeforeChars,
      after: groupAfterChars,
      delta: groupDelta,
      ratio: groupRatio,
      trimmed: trim.merged,
      overflow: trim.overflow,
      reverted: false,
    });
    rewroteGroups += 1;
  }

  const composed = composeChapterContent({ groups, existingBody, mergeScenes, profile });
  // 作者明确关掉场景合并（mergeScenes=false）时，也不做交付前的拆合：
  // 那等于绕过开关改了正文段落。形态不合只会如实报在自检里。
  const normalized =
    mergeScenes === false
      ? normalizeChapterShape(composed.content, profile)
      : finalizeChapterShape(composed.content, profile);
  const beforeNormalized = normalizeChapterShape(composed.contentBeforeMerge, profile);
  return {
    groups,
    content: normalized.content,
    contentBeforeMerge: beforeNormalized.content,
    mergeScenes,
    mergedParagraphs: composed.mergedParagraphs,
    calls,
    callCount: count,
    degraded,
    budgetExhaustedBy,
    skippedGroups,
    rewriteAllocation: allocation,
    rewroteGroups,
    failedGroups,
    boundaryTrimmed,
    groupDeltas,
    rewriteReverted,
    shapeRebalance: normalized.rebalance,
    truncated: normalized.truncated,
    originalChars: normalized.originalChars,
    chars: normalized.chars,
    charsBeforeMerge: beforeNormalized.chars,
    finishReason,
    usage: usageSum(calls),
  };
}


/** 扩写过的拍：交付时低于目标 95% 才记 underFilledShots（95%–100% 不打扰作者）。 */
const SHOT_RECORD_RATIO = 0.95;

/**
 * 扩写有效性的最低净增比例。
 *
 * 目标缺口 700 字、模型只补了 100 字，这种「换了个说法」的扩写既没把拍写长，
 * 又占掉一次调用预算——判为无效，不写回、不计入已扩写。
 */
const EXPAND_MIN_NET_RATIO = 0.5;

/**
 * 扩写指令：只点名不足的拍，只让它返回新增段落。
 *
 * 扩写不能走整拍重写——模型一旦「重写」就会顺手删句子，实测两次扩写
 * 分别少了 148 与 228 字。这里把任务改成「只追加」，拼接交给代码，
 * 并写清本次最多还能加几段（计划 ±2）。
 */
function buildExpandInstruction({ group, groups, beats, shots, feedback = '', profile = DEFAULT_PROFILE }) {
  const shotById = new Map((shots || []).map((shot) => [shot.id, shot]));
  // 每拍现有段数：段数上限按计划 ±2，超了先丢新增段，不丢原稿。
  const paragraphs = splitParagraphs(group.content);
  const ranges = beatParagraphRanges(group.beats, paragraphs.length);
  const haveById = new Map();
  group.beats.forEach((beat, index) => {
    const [from, to] = ranges[index] || [0, 0];
    haveById.set(beat.id, Math.max(0, to - from));
  });
  const rows = (beats || []).map((beat) => {
    const shot = shotById.get(beat.id);
    const planned = Number(beat.paragraphs) || 0;
    const have = haveById.get(beat.id) || 0;
    const room = planned ? Math.max(0, planned + profile.beatTolerance - have) : planned;
    const target = Number(shot && shot.target) || 0;
    const current = Number(shot && shot.chars) || 0;
    const gap = Math.max(0, target - current);
    return (
      `- ${beat.id}：目标 ${target || '?'} 字，现在 ${shot ? current : '?'} 字，还差 ${gap} 字；` +
      `本拍现有 ${have} 段、计划 ${planned} 段，本次最多再加 ${room} 段。`
    );
  });
  return [
    `## 只给第 ${group.index + 1}/${groups.length} 组的 ${(beats || []).map((b) => b.id).join('、')} 追加正文`,
    '',
    '## 只追加，不重写',
    '你只返回**新增的段落**，不要返回这一拍已有的段落，也不要改写已有段落。',
    '系统会把新增段落按顺序接在该拍末尾；原有正文一个字都不会被替换。',
    '',
    '## 本次目标',
    '按上面的差额补足，补到目标即可，不要超目标 10% 以上。',
    '',
    '## 写法',
    `1. 每段 ${profile.paragraphMin}–${profile.paragraphMax} 字（含标点），只写环境、动作、器物、人物心理、对白往复。`,
    '2. 本次最多再加的段数写在上面；宁可按上限少给，也不要超出。',
    '3. 不要重复已有段落里写过的话，不要写总结句，不要用空段、拆句或加标点凑字数。',
    '4. 只补细节，不推进情节、不新增事件、不提前揭示本章悬念。',
    '',
    '## 每拍余量',
    ...rows,
    feedback ? `\n## 上一次的问题（必须改掉）\n${feedback}` : null,
    '',
    '输出 JSON：{"action":"append","beats":[{"id":"B3","paragraphs":["新增段一","新增段二"]}]}',
    'beats 只放上面点名的拍；paragraphs 只放这一次新增的段落，不要复制该拍原有正文。',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/**
 * 新增段落逐段验收：不合格的只丢那一段，其余照常拼接。
 *
 * 只做两件与交付一致的检查：单段含标点不超过 140 字；不制造连续 3 段 <40 字。
 * 段数按计划 ±2 收口——超了就丢新增段，绝不回头删原稿。
 *
 * @param {Object} opts
 * @param {string[]} opts.tail 该拍已有段落（只看末尾两段就够判断连续短段）
 * @param {string[]} opts.additions 模型返回的新增段落
 * @param {number} opts.capacity 本次最多还能加几段
 */
function filterAppendParagraphs({ tail = [], additions = [], capacity = Infinity, profile = DEFAULT_PROFILE }) {
  const kept = [];
  const dropped = [];
  const shortChars = () => {
    const history = [...tail.map((p) => countWords(p)), ...kept.map((p) => countWords(p))];
    let run = 0;
    for (let i = history.length - 1; i >= 0 && history[i] < profile.shortFragmentMax; i -= 1) {
      run += 1;
    }
    return run;
  };

  (additions || []).forEach((paragraph, index) => {
    const text = String(paragraph || '').trim();
    const chars = countWords(text);
    if (!chars) {
      dropped.push({ index, chars, reason: '是空段' });
      return;
    }
    if (chars > profile.paragraphMax) {
      dropped.push({ index, chars, reason: `${chars} 字超过 ${profile.paragraphMax}` });
      return;
    }
    if (kept.length >= capacity) {
      dropped.push({ index, chars, reason: '超出本拍段数上限' });
      return;
    }
    if (chars < profile.shortFragmentMax && shortChars() + 1 >= profile.shortRun) {
      dropped.push({ index, chars, reason: `会形成连续 ${profile.shortRun} 段不足 ${profile.shortFragmentMax} 字` });
      return;
    }
    kept.push(text);
  });

  return { kept, dropped };
}

/** 从模型返回里取出逐拍正文；没按 JSON 返回时，单拍整段正文就是该拍。 */
function expandedBeatsFrom(out, shots) {
  const rows = out && out.parsed && Array.isArray(out.parsed.beats) ? out.parsed.beats : [];
  const parsed = rows
    .map((row) => {
      const id = String((row && row.id) || '').trim();
      const paragraphs = Array.isArray(row && row.paragraphs)
        ? row.paragraphs.map((p) => String(p || '').trim()).filter(Boolean)
        : splitParagraphs(String((row && row.content) || ''));
      return { id, paragraphs };
    })
    .filter((row) => row.id && row.paragraphs.length);
  if (parsed.length) return parsed;
  if ((shots || []).length === 1) {
    return [{ id: shots[0].id, paragraphs: splitParagraphs(String((out && out.content) || '')) }];
  }
  return [];
}

/** 扩写段落只差 1–4 字到 80 时，就地补一句，不整次回滚。 */
const MICRO_PATCH_MAX_SHORTFALL = 4;

function microPatchNearMiss(paragraphs, profile = DEFAULT_PROFILE) {
  const patches = [];
  paragraphs.forEach((paragraph, index) => {
    const before = countWords(paragraph);
    const shortfall = profile.paragraphMin - before;
    if (shortfall < 1 || shortfall > MICRO_PATCH_MAX_SHORTFALL) return;
    const sentence = paragraph.includes('雪')
      ? '雪还在下。'
      : /[”"]\s*$/.test(paragraph)
        ? '他没有再问。'
        : '屋里静了一瞬。';
    paragraphs[index] = `${paragraph}${sentence}`;
    patches.push({ index, before, after: countWords(paragraphs[index]), patch: sentence });
  });
  return patches;
}

/**
 * 把新增段落接到对应拍末尾，其他拍一字不动。
 *
 * 扩写只走这一条路：模型给的是「新增」，代码负责拼，结构上不可能比原稿短。
 */
function appendExpandedBeats(group, additions) {
  const paragraphs = splitParagraphs(group.content);
  const ranges = beatParagraphRanges(group.beats, paragraphs.length);
  const chunks = ranges.map(([from, to]) => paragraphs.slice(from, to));
  const byId = new Map((additions || []).map((row) => [row.id, row.paragraphs]));
  let appended = 0;
  group.beats.forEach((beat, index) => {
    const extra = byId.get(beat.id);
    if (!extra || !extra.length) return;
    chunks[index] = [...chunks[index], ...extra];
    appended += extra.length;
  });
  if (!appended) return false;
  group.content = chunks.flat().join('\n\n');
  return true;
}

/**
 * 重写后段数超计划 ±2 时，按拍瘦身。
 *
 * 重写常把一段拆成两三段"匀"出来，段数一超，扩写那边就没有追加名额了
 * （扩写规则：段数到顶只丢新增段）。整组回滚又会把已经改好的形态一起丢掉，
 * 所以这里只做合并不做删除：把同拍内相邻的短段、或明显是从一句拆出来的
 * 碎段并回上一段。
 *
 * 三条硬约束：
 *   - 合并不删字，只调段落切分（一个字都不改）。
 *   - 合并只发生在同一拍内部，不跨拍合并（跨拍会串掉节拍边界）。
 *   - 合并后不超过 320 字（交付唯一硬拦），且不低于 40 字（不新造碎段）。
 *
 * 收口目标是「计划段数」而不是「计划 +2」：±2 那点余量正是扩写阶段要用的
 * 追加名额，瘦身停在 +2 等于把名额又吃光，扩写照样被堵死。
 * 段数本来就少于计划的拍不动（不拆段）。
 *
 * 为什么按拍收而不是按整组总数收：整组总数达标时，某一拍仍可能超容差，
 * 而扩写的名额是按**组内拍区间**算的——组内看着够、扩写照样没名额，
 * 这正是「扩写被堵死」的真正来源。
 *
 * @param {Object} options
 * @param {string[][]} [options.chunks] 每拍的真实段落（重写拍是模型新给的，
 *        其余拍是原稿切出来的）。不给就按拍区间反推。
 * @returns {{merged: number, mergedByBeat: Object, overflow: number, overflowBeats: Array}}
 *          merged 是合并次数；overflow 是瘦身后仍超出容差的段数（>0 说明
 *          合不回来了，这组只能回滚）；overflowBeats 记是哪几拍合不动。
 */
function trimBeatParagraphs(group, plan, rewrittenBeatIds, options = {}) {
  const profile = options.profile || DEFAULT_PROFILE;
  const beats = Array.isArray(group.beats) ? group.beats : [];
  const planBeats = Array.isArray(plan?.beats) ? plan.beats : [];
  const plannedById = new Map(planBeats.map((beat) => [beat.id, Number(beat.paragraphs) || 0]));
  const rewritten = new Set(rewrittenBeatIds || []);
  const plannedOf = (beat) => plannedById.get(beat.id) || Number(beat.paragraphs) || 0;

  // 每拍的真实段落：重写拍是模型新给的，其余拍按原稿拍区间切出来。
  let chunks;
  if (Array.isArray(options.chunks) && options.chunks.length === beats.length) {
    chunks = options.chunks.map((chunk) => [...chunk]);
  } else {
    const paragraphs = splitParagraphs(group.content);
    const ranges = beatParagraphRanges(beats, paragraphs.length);
    chunks = beats.map((beat, index) => {
      const [from, to] = ranges[index] || [0, 0];
      return paragraphs.slice(from, to);
    });
  }

  /** 在本拍里挑一对最该合的相邻段。 */
  const pickPair = (paragraphs) => {
    let best = null;
    for (let i = 0; i < paragraphs.length - 1; i += 1) {
      const left = countWords(paragraphs[i]);
      const right = countWords(paragraphs[i + 1]);
      const combined = left + right;
      // 合完不能超合并上限（160）：超了就不许再合，交给拆段处理。
      // 也不能还是碎段（<40 字）。
      if (combined > profile.mergeMax || combined < profile.shortFragmentMax) continue;
      // 优先合出 80–140 字的段（范文主力区间），其次合短的。
      const score = [combined > profile.paragraphMax ? 1 : 0, combined];
      if (
        !best ||
        score[0] < best.score[0] ||
        (score[0] === best.score[0] && score[1] < best.score[1])
      ) {
        best = { i, score };
      }
    }
    return best;
  };

  let merged = 0;
  const mergedByBeat = {};
  beats.forEach((beat, index) => {
    // 只动被重写的拍：没重写的拍一个字都不碰。
    if (!rewritten.has(beat.id)) return;
    const planned = plannedOf(beat);
    const paragraphs = chunks[index];
    if (!planned || !paragraphs.length || paragraphs.length <= planned) return;
    let guard = 0;
    while (paragraphs.length > planned && guard < 200) {
      const pair = pickPair(paragraphs);
      if (!pair) break;
      paragraphs.splice(pair.i, 2, `${paragraphs[pair.i]}${paragraphs[pair.i + 1]}`);
      merged += 1;
      guard += 1;
      mergedByBeat[beat.id] = (mergedByBeat[beat.id] || 0) + 1;
    }
  });

  group.content = chunks.flat().join('\n\n');

  // 瘦身后仍超容差（计划 +2）：这一组合不回来了，交给回滚判断。
  const overflowBeats = beats
    .map((beat, index) => {
      if (!rewritten.has(beat.id)) return null;
      const planned = plannedOf(beat);
      if (!planned) return null;
      const count = chunks[index].length;
      const limit = planned + profile.beatTolerance;
      if (count <= limit) return null;
      return { beatId: beat.id, count, limit, excess: count - limit };
    })
    .filter(Boolean);
  const overflow = overflowBeats.reduce((sum, row) => sum + row.excess, 0);
  return { merged, mergedByBeat, overflow, overflowBeats };
}

/**
 * 篇幅扩写：只对判定不足的拍发起，其他拍原样保留。
 *
 * 模型只返回**新增段落**，代码按拍接在原稿末尾——不再让它重写整拍，
 * 所以结构上不会出现「扩写后反而更短」。新增段逐段验收：单段 >140 字、
 * 会凑成连续 3 段 <40 字、或超出计划段数 ±2 的，只丢那几段，保留合格部分。
 *
 * 拼接后仍按净增判据验收：不足缺口一半就整拍不写回，记 expandIneffective
 * 并退回调用名额（这次调用没产出可用内容，不该占预算）。
 *
 * 追加会改变全章的拍区间：第一遍跑完必须用 measureShots 重算每拍字数，
 * 把新掉到 85% 以下的拍补进第二遍（同一轮只补一次，不无限循环）。
 */
async function expandMissingBeats({
  plan,
  groups,
  expandShots = [],
  // 续跑时前面那段是上次已写的正文：扩写只补本次的组，拼接要带上它，
  // 否则「扩写」这一步会把已有正文从成品里丢掉。
  existingBody = '',
  runSegment,
  maxCalls = MAX_SEGMENT_CALLS,
  callCount = 0,
  mergeScenes = true,
  measureShots = null,
  profile = DEFAULT_PROFILE,
  log = () => {},
  progress = () => {},
}) {
  const shots = (expandShots || []).filter((shot) => shot && shot.id);
  const allShots = shots.map((shot) => ({ ...shot }));
  const calls = [];
  let count = callCount;
  let degraded = '';
  let budgetExhaustedBy = '';
  const skippedGroups = [];
  let finishReason = 'stop';
  const expanded = [];
  const unconverged = [];
  const expandRejected = [];
  const expandIneffective = [];
  let refundedCalls = 0;
  const supplemented = [];
  const microPatched = [];

  let passShots = shots;
  const acceptedBeatIds = new Set();
  const feedbackHistory = new Map();

  for (let pass = 0; passShots.length && pass < 2; pass += 1) {
    const affected = groupsForIds(groups, passShots.map((shot) => shot.id));

    // 每轮先给每个待补的组各一次机会（广度优先），预算不够时不会让第一组
    // 把两次额度吃光、后面的组一次都轮不到。第二次尝试放在下一轮。
    for (const group of affected) {
      const groupShots = passShots.filter((shot) => group.beatIds.includes(shot.id));
      const beats = group.beats.filter((beat) => groupShots.some((shot) => shot.id === beat.id));
      if (!beats.length) continue;

      const snapshot = group.content;
      let feedback = feedbackHistory.get(group.index) || '';
      let accepted = false;
      let lastProblems = [];
      let ineffectiveOnly = false;

      // 先算名额，再决定要不要发请求。
      //
      // 名额 = 计划段数 ±2 − 现有段数；已经到顶的拍再发请求，模型只会被告知
      // 「最多再加 0 段」，回来多半是空回复——那会被误记成「新增段不合格」，
      // 看不出真正的堵点是「重写把这一拍撑满了、没留位置」。
      const snapshotParagraphs = splitParagraphs(snapshot);
      const snapshotRanges = beatParagraphRanges(group.beats, snapshotParagraphs.length);
      const haveById = new Map();
      group.beats.forEach((beat, index) => {
        const [from, to] = snapshotRanges[index] || [0, 0];
        haveById.set(beat.id, Math.max(0, to - from));
      });
      const capacityOf = (beat) => {
        const planned = Number(beat.paragraphs) || 0;
        const have = haveById.get(beat.id) || 0;
        return planned ? Math.max(0, planned + profile.beatTolerance - have) : Infinity;
      };
      const blockedBeats = beats.filter((beat) => capacityOf(beat) === 0);
      if (blockedBeats.length) {
        const detail = blockedBeats
          .map((beat) => {
            const planned = Number(beat.paragraphs) || 0;
            return `${beat.id}: 本拍已有 ${haveById.get(beat.id) || 0} 段，已到计划 ${planned} ±${profile.beatTolerance} 的上限，没有追加名额`;
          })
          .join('\n');
        for (const beat of blockedBeats) {
          const planned = Number(beat.paragraphs) || 0;
          const have = haveById.get(beat.id) || 0;
          expandRejected.push({
            group: group.index,
            beatId: beat.id,
            attempt: pass + 1,
            call: count,
            paragraphCount: 0,
            paragraphLengths: [],
            capacity: 0,
            blocked: 'no_capacity',
            dropped: [],
            problems: [`本拍已有 ${have} 段，已到计划 ${planned} ±${profile.beatTolerance} 的上限，没有追加名额`],
          });
        }
        lastProblems = detail.split('\n');
        feedbackHistory.set(group.index, detail);
      }
      const openBeats = beats.filter((beat) => capacityOf(beat) !== 0);
      // 这一组一个可追加的拍都没有：不发请求，也不占调用名额。
      if (!openBeats.length) continue;

      if (count >= maxCalls) {
        degraded = 'call_limit';
        budgetExhaustedBy = 'expand';
        skippedGroups.push(group.index);
        break;
      }
      progress({ phase: 'expand', index: group.index, total: groups.length, beatIds: openBeats.map((b) => b.id) });
      const instruction = buildExpandInstruction({ group, groups, beats: openBeats, shots: groupShots, feedback, profile });
      count += 1;
      const startedAt = Date.now();
      let out;
      try {
        out = await runSegment({ instruction, group, kind: 'expand', callIndex: count });
      } catch (err) {
        if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
        degraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
        break;
      }

      const entry = {
        call: count,
        kind: 'expand',
        group: group.index,
        beatIds: openBeats.map((b) => b.id),
        durationMs: Date.now() - startedAt,
        finishReason: out?.finishReason || '',
        chars: countWords(String(out?.content || '')),
        attempt: pass + 1,
        usage: out?.usage || null,
      };
      calls.push(entry);
      log(entry);
      if (out?.finishReason) finishReason = out.finishReason;

      const rows = expandedBeatsFrom(out, groupShots);

      // Y3：新增段只差 1–4 字到 80 时就地补一句，再验收。
      const patches = [];
      for (const row of rows) {
        for (const patch of microPatchNearMiss(row.paragraphs, profile)) {
          patches.push({ beatId: row.id, ...patch });
          microPatched.push({ group: group.index, beatId: row.id, call: count, ...patch });
        }
      }
      if (patches.length) entry.microPatched = patches;

      /**
       * 追加式扩写：模型只给新增段落，代码按拍接在原稿末尾。
       *
       * 这样结构上不可能出现「比原稿短」——旧实现是让模型重写整拍，
       * 实测两次扩写分别少 148 与 228 字，整次白跑又把名额占掉。
       * 新增段逐段验收，不合格的只丢那几段，保留合格部分。
       */
      const beforeParagraphs = splitParagraphs(snapshot);
      const beforeRanges = beatParagraphRanges(group.beats, beforeParagraphs.length);
      const beforeChars = new Map();
      const beforeSlices = new Map();
      group.beats.forEach((beat, index) => {
        const [from, to] = beforeRanges[index] || [0, 0];
        const slice = beforeParagraphs.slice(from, to);
        beforeChars.set(beat.id, countWords(slice.join('')));
        beforeSlices.set(beat.id, slice);
      });
      const shotTargets = new Map((shots || []).map((shot) => [shot.id, Number(shot.target) || 0]));

      const problems = [];
      const additions = [];
      const ineffective = [];
      for (const beat of openBeats) {
        const row = rows.find((item) => item.id === beat.id);
        if (!row) {
          problems.push(`${beat.id}: 没有返回新增段落`);
          expandRejected.push({
            group: group.index,
            beatId: beat.id,
            attempt: pass + 1,
            call: count,
            paragraphCount: 0,
            paragraphLengths: [],
            blocked: 'invalid',
            dropped: [],
            problems: ['没有返回新增段落'],
          });
          continue;
        }
        // 名额在调用前就算好了：能进这个循环的拍至少还有 1 段位置。
        const capacity = capacityOf(beat) === Infinity ? row.paragraphs.length : capacityOf(beat);
        const verdict = filterAppendParagraphs({
          tail: beforeSlices.get(beat.id) || [],
          additions: row.paragraphs,
          capacity,
          profile,
        });
        if (verdict.dropped.length) {
          const detail = verdict.dropped.map((item) => `第 ${item.index + 1} 段${item.reason}`);
          problems.push(...detail.map((text) => `${beat.id}: ${text}`));
          expandRejected.push({
            group: group.index,
            beatId: beat.id,
            attempt: pass + 1,
            call: count,
            paragraphCount: row.paragraphs.length,
            paragraphLengths: row.paragraphs.map((paragraph) => countWords(paragraph)),
            capacity,
            // 名额本来有、只是被不合格段吃光 → 算「新增段不合格」；
            // 段落本身没问题只是名额不够 → 算段数上限。
            blocked: verdict.dropped.every((item) => /段数上限/.test(item.reason))
              ? 'capacity_exhausted'
              : 'invalid',
            dropped: verdict.dropped,
            problems: detail,
          });
        }
        if (!verdict.kept.length) continue;

        const before = beforeChars.get(beat.id) || 0;
        const net = countWords(verdict.kept.join(''));
        const target = shotTargets.get(beat.id) || 0;
        const gap = Math.max(0, target - before);
        if (gap > 0 && net < gap * EXPAND_MIN_NET_RATIO) {
          ineffective.push({ beatId: beat.id, before, after: before + net, net, gap, target });
        } else {
          additions.push({ id: beat.id, paragraphs: verdict.kept });
        }
      }

      if (problems.length) {
        lastProblems = problems;
        feedback = problems.join('\n');
        feedbackHistory.set(group.index, feedback);
      }

      if (ineffective.length) {
        expandIneffective.push({
          group: group.index,
          call: count,
          attempt: pass + 1,
          beats: ineffective,
          net: ineffective.reduce((sum, item) => sum + item.net, 0),
          gap: ineffective.reduce((sum, item) => sum + item.gap, 0),
        });
        feedback = ineffective
          .map(
            (item) =>
              `${item.beatId}: 净增 ${item.net} 字，缺口 ${item.gap} 字，至少要补 ${Math.ceil(item.gap * EXPAND_MIN_NET_RATIO)} 字`
          )
          .join('\n');
        feedbackHistory.set(group.index, feedback);
        lastProblems = feedback.split('\n');
        if (pass === 1) {
          unconverged.push({
            group: group.index,
            beatIds: ineffective.map((item) => item.beatId),
            problems: lastProblems,
          });
        }
        // 没有一段写够：这次调用不算数，把预算名额退回去，
        // 让还没轮到的组拿到机会（否则第一组能把预算吃光）。
        if (!additions.length) {
          count -= 1;
          refundedCalls += 1;
          ineffectiveOnly = true;
        }
      }

      if (additions.length) {
        appendExpandedBeats(group, additions);
        accepted = true;
        expanded.push({
          group: group.index,
          beatIds: additions.map((row) => row.id),
          attempt: pass + 1,
        });
        for (const row of additions) acceptedBeatIds.add(row.id);
      }

      if (!accepted && !ineffectiveOnly && !lastProblems.length) {
        group.content = snapshot;
        for (const beat of openBeats) {
          expandRejected.push({
            group: group.index,
            beatId: beat.id,
            attempt: pass + 1,
            call: count,
            paragraphCount: 0,
            paragraphLengths: [],
            blocked: 'invalid',
            dropped: [],
            problems: ['没有可用的新增段落'],
          });
        }
      }
      if (degraded) break;
    }

    if (degraded || pass === 1) break;

    // 第二轮：先保留仍被拒的拍（补一次），再加上扩写后重算发现的新欠额拍。
    // 同一轮内允许补一次，不无限循环。
    const stillShots = passShots.filter((shot) => !acceptedBeatIds.has(shot.id));
    let nextShots = stillShots;
    if (typeof measureShots === 'function') {
      const report = measureShots(
        composeChapterContent({ groups, existingBody, mergeScenes, profile }).content
      );
      if (report && report.applicable !== false) {
        const newly = findShortShots(plan, report, SHOT_FILL_RATIO, profile).filter(
          (shot) => !allShots.some((item) => item.id === shot.id)
        );
        if (newly.length) {
          allShots.push(...newly);
          supplemented.push(...newly);
        }
        const byId = new Map();
        for (const shot of [...stillShots, ...newly]) byId.set(shot.id, shot);
        nextShots = [...byId.values()];
      }
    }
    if (!nextShots.length) break;
    passShots = nextShots;
  }

  const composed = composeChapterContent({ groups, existingBody, mergeScenes, profile });
  const normalized = finalizeChapterShape(composed.content, profile);
  return {
    groups,
    content: normalized.content,
    contentBeforeMerge: composed.contentBeforeMerge,
    mergeScenes,
    mergedParagraphs: composed.mergedParagraphs,
    calls,
    callCount: count,
    degraded,
    budgetExhaustedBy,
    skippedGroups,
    finishReason,
    expanded,
    supplement: supplemented,
    unconverged,
    expandRejected,
    expandIneffective,
    refundedCalls,
    microPatched,
    shapeRebalance: normalized.rebalance,
    truncated: normalized.truncated,
    originalChars: normalized.originalChars,
    chars: normalized.chars,
    usage: usageSum(calls),
  };
}

/**
 * 调用预算记账：按调用类别统计实际消耗，并把「哪一类把预算用掉」带出来。
 *
 * 交付时写进 beatCheck.callBudget。只写「达到上限」不够——线上那次
 * 看到的是 6 次起稿调用，真正把剩余预算用光的是形态重写，扩写一次没跑。
 */
function summarizeCallBudget(calls, options = {}) {
  const limit = Number(options.limit) || MAX_SEGMENT_CALLS;
  const byKind = { initial: 0, continuation: 0, rewrite: 0, expand: 0 };
  const rewriteReasons = {};
  for (const call of calls || []) {
    const kind = String(call && call.kind ? call.kind : 'unknown');
    byKind[kind] = (byKind[kind] || 0) + 1;
    if (kind === 'rewrite' && Array.isArray(call.reasons)) {
      for (const reason of call.reasons) {
        rewriteReasons[reason] = (rewriteReasons[reason] || 0) + 1;
      }
    }
  }
  return {
    limit,
    used: (calls || []).length,
    remaining: Math.max(0, limit - (calls || []).length),
    quotas: { ...SEGMENT_CALL_BUDGET },
    byKind,
    rewriteReasons,
    exhaustedBy: options.exhaustedBy || '',
    skippedGroups: options.skippedGroups || [],
    continuationSkipped: Number(options.continuationSkipped) || 0,
    priority: ['initial', 'expand', 'rewrite', 'continuation'],
  };
}

/** 分段起稿降级时给作者看的徽标。 */
function segmentBadge(degraded, exhaustedBy = '') {
  if (!degraded) return '';
  if (degraded === 'call_limit') {
    const stage = { draft: '起稿', rewrite: '重写', expand: '扩写' }[exhaustedBy] || '';
    return stage
      ? `【分段起稿：${stage}的调用预算用尽，已交付已写部分】`
      : '【分段起稿：调用次数达到上限，已交付已写部分】';
  }
  if (degraded === 'timeout') return '【分段起稿：有分组超时，已交付已写部分】';
  if (degraded === 'empty') return '【分段起稿：有分组没有返回正文，已交付已写部分】';
  return '【分段起稿：有分组失败，已交付已写部分】';
}

module.exports = {
  MAX_BEATS_PER_GROUP,
  TARGET_CHAPTER_CHARS,
  TARGET_CHAPTER_CJK,
  MAX_CHAPTER_CHARS,
  MAX_SEGMENT_CALLS,
  SEGMENT_CALL_BUDGET,
  summarizeCallBudget,
  MIN_TARGET_RATIO,
  SHOT_FILL_RATIO,
  SHOT_RECORD_RATIO,
  beatTargetChars,
  shotCharStats,
  findShortShots,
  findChapterDeficitShots,
  underFilledShots,
  buildExpandInstruction,
  expandedBeatsFrom,
  filterAppendParagraphs,
  appendExpandedBeats,
  trimBeatParagraphs,
  expandMissingBeats,
  RESTATEMENT_SIMILARITY,
  MERGE_MAX_PARAGRAPH_CHARS,
  SCENE_SHIFT_RE,
  PARAGRAPH_SHAPE_RULES,
  buildParagraphShapeRules,
  SHAPE_PARAGRAPH_MIN,
  SHAPE_PARAGRAPH_MAX,
  SHAPE_BEAT_TOLERANCE,
  SHAPE_SHORT_RUN,
  SHAPE_SHORT_FRAGMENT_MAX,
  SHAPE_BUCKETS,
  SHAPE_HARD_MAX,
  SHAPE_40_79_MAX_RATIO,
  SHAPE_MEAN_MIN,
  SHAPE_MEAN_MAX,
  SAMPLE_SHORT_SENTENCE_RATIO,
  SHORT_SENTENCE_RATIO_LIMIT,
  SHORT_SENTENCE_MAX_CHARS,
  SAMPLE_QUOTE_SPANS_PER_KILO,
  QUOTE_SPAN_LIMIT,
  SAMPLE_DIALOGUE_RATIO,
  DIALOGUE_RATIO_LIMIT,
  DIALOGUE_RATIO_MIN,
  SAMPLE_IMAGERY_PER_KILO,
  IMAGERY_LIMIT,
  SAMPLE_GENERIC_REF_PER_KILO,
  GENERIC_REF_LIMIT,
  SAMPLE_TOTAL_PARAGRAPHS,
  SAMPLE_MEAN_CHARS,
  SAMPLE_MEDIAN_CHARS,
  SAMPLE_MIN_CHARS,
  SAMPLE_MAX_CHARS,
  SAMPLE_BUCKET_COUNTS,
  MICRO_PATCH_MAX_SHORTFALL,
  microPatchNearMiss,
  SHAPE_MEASURE,
  SHAPE_KINDS,
  CLOSING_RE,
  splitParagraphs,
  tailParagraphs,
  paragraphSimilarity,
  isRestatement,
  continuationAnchor,
  mergeSceneParagraphs,
  beatParagraphRanges,
  checkParagraphShape,
  summarizeShapeViolations,
  evaluateShapeDelivery,
  shapeAcceptProblems,
  repairShortSentences,
  formatShapeShortfall,
  describeShapeViolations,
  composeChapterContent,
  beatMarkers,
  enforceGroupBoundary,
  buildBoundaryBlock,
  buildHandoffRules,
  planSegments,
  buildSegmentInstruction,
  buildGroupLedger,
  ledgerBlock,
  detectContinuityIssues,
  detectChapterContinuityIssues,
  buildContinuationInstruction,
  buildBeatRewriteInstruction,
  stripClosingTail,
  hasClosingTone,
  appendFresh,
  stitchGroups,
  trimToChars,
  normalizeChapterShape,
  buildLengthCompressionInstruction,
  rebalanceParagraphShape,
  SHAPE_MERGE_MAX,
  needsContinuation,
  usageSum,
  draftInSegments,
  groupsForIds,
  rewriteMissingGroups,
  segmentBadge,
};
