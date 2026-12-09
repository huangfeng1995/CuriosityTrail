'use strict';

/**
 * 形态阈值档案（shapeProfile）的单测。
 *
 * 盯三件事：
 *   1. DEFAULT_PROFILE 就是 segmentWriter 里那套硬编码常量，逐项相等；
 *   2. 没配置过的作品（空串 / 写坏的 JSON）拿到的就是 DEFAULT_PROFILE，
 *      形态检查与提示词的输出因此与改动前逐字节一致；
 *   3. 非默认配置确实生效：段均放大后边界跟着缩放、硬上限被抬到段均×1.5、
 *      关掉 enforceShape 后交付判定不再产生 blocking。
 */

const test = require('node:test');
const assert = require('node:assert');

const segmentWriter = require('../services/agent/segmentWriter');
const { DEFAULT_PROFILE, resolveShapeProfile } = require('../services/agent/shapeProfile');
const { DEFAULT_CONFIG } = require('../services/agent/writingConfig');

const TYPES = ['行动', '冲突', '转折', '揭示'];

function makePlan(beatCount, paragraphs = 3) {
  return {
    chapterGoal: '查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    beats: Array.from({ length: beatCount }, (_, i) => ({
      id: `B${i + 1}`,
      type: TYPES[i % TYPES.length],
      goal: `本拍目标${i + 1}`,
      obstacle: `本拍阻碍${i + 1}`,
      cost: `本拍代价${i + 1}`,
      delta: { variable: '处境', from: `起点${i + 1}`, to: `终点${i + 1}` },
      infoGain: `信息增量${i + 1}`,
      paragraphs,
      endHook: `小钩子${i + 1}`,
    })),
  };
}

/** 明显超标的正文：连续 3 段 <40、一段 321 字、40–79 占比过半。 */
const OVER_LIMIT_TEXT = [
  '短'.repeat(30),
  '短'.repeat(30),
  '短'.repeat(30),
  '中'.repeat(60),
  '中'.repeat(60),
  '中'.repeat(60),
  '中'.repeat(60),
  '长'.repeat(321),
].join('\n\n');

/** 一段全是 ≤12 字短句的正文：短句占比 100%，远超 18.4%。 */
const SHORT_SENTENCE_TEXT = Array.from({ length: 30 }, () => '他走了一步。').join('\n\n');

/** 一段完全合规的正文：8 段 × 约 100 字，无对白、无比喻。 */
const CLEAN_TEXT = Array.from(
  { length: 8 },
  (_, i) =>
    `第${i + 1}段：` +
    '风雪压着庙檐，他把手按在门环上，指腹能摸到一层薄冰，门里有人轻轻咳了一声。'.repeat(3)
).join('\n\n');

test('DEFAULT_PROFILE 与 segmentWriter 现有导出常量逐项相等', () => {
  const pairs = [
    ['paragraphMean', segmentWriter.SAMPLE_MEAN_CHARS],
    ['meanMin', segmentWriter.SHAPE_MEAN_MIN],
    ['meanMax', segmentWriter.SHAPE_MEAN_MAX],
    ['paragraphHardMax', segmentWriter.SHAPE_HARD_MAX],
    ['paragraphMin', segmentWriter.SHAPE_PARAGRAPH_MIN],
    ['paragraphMax', segmentWriter.SHAPE_PARAGRAPH_MAX],
    ['mergeMax', segmentWriter.SHAPE_MERGE_MAX],
    ['sceneMergeMax', segmentWriter.MERGE_MAX_PARAGRAPH_CHARS],
    ['shortFragmentMax', segmentWriter.SHAPE_SHORT_FRAGMENT_MAX],
    ['fragmentRatioMax', segmentWriter.SHAPE_40_79_MAX_RATIO],
    ['shortRun', segmentWriter.SHAPE_SHORT_RUN],
    ['beatTolerance', segmentWriter.SHAPE_BEAT_TOLERANCE],
    ['dialogueRatioMin', segmentWriter.DIALOGUE_RATIO_MIN],
    ['dialogueRatioMax', segmentWriter.DIALOGUE_RATIO_LIMIT],
    ['shortSentenceMaxChars', segmentWriter.SHORT_SENTENCE_MAX_CHARS],
    ['shortSentenceRatioMax', segmentWriter.SHORT_SENTENCE_RATIO_LIMIT],
    ['quoteSpansPerKiloMax', segmentWriter.QUOTE_SPAN_LIMIT],
    ['imageryPerKiloMax', segmentWriter.IMAGERY_LIMIT],
    ['genericRefPerKiloMax', segmentWriter.GENERIC_REF_LIMIT],
    ['chapterWords', segmentWriter.TARGET_CHAPTER_CHARS],
    ['chapterCjk', segmentWriter.TARGET_CHAPTER_CJK],
    ['runawayMaxChars', segmentWriter.MAX_CHAPTER_CHARS],
  ];
  for (const [key, expected] of pairs) {
    assert.strictEqual(
      DEFAULT_PROFILE[key],
      expected,
      `DEFAULT_PROFILE.${key} 必须等于 segmentWriter 的旧常量`
    );
  }
  // 严格交付上限单独与验收口径对齐，不再等于 7000 跑飞兜底。
  assert.strictEqual(DEFAULT_PROFILE.maxChapterChars, 6056);
  assert.strictEqual(DEFAULT_PROFILE.strictLengthCap, true);
  assert.strictEqual(DEFAULT_PROFILE.enabled, true);
  assert.deepStrictEqual(DEFAULT_PROFILE.buckets, segmentWriter.SHAPE_BUCKETS);
  assert.deepStrictEqual(
    DEFAULT_PROFILE.buckets.map((bucket) => bucket.max),
    [40, 80, 141, 201, Infinity]
  );
});

test('DEFAULT_PROFILE 是冻结的，外部改不动', () => {
  assert.ok(Object.isFrozen(DEFAULT_PROFILE));
  assert.ok(Object.isFrozen(DEFAULT_PROFILE.buckets));
  assert.ok(Object.isFrozen(DEFAULT_PROFILE.buckets[0]));
});

test('空串 / 非法 JSON / 非对象一律回落 DEFAULT_PROFILE', () => {
  assert.deepStrictEqual(resolveShapeProfile(''), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile(null), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile(undefined), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile('   '), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile('{ 这不是 JSON'), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile('[1,2,3]'), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile('null'), DEFAULT_PROFILE);
  assert.deepStrictEqual(resolveShapeProfile({}), DEFAULT_PROFILE);
});

test('默认值下形态检查输出逐字节不变', () => {
  const profile = resolveShapeProfile('');
  const plan = makePlan(2, 4);
  for (const text of [OVER_LIMIT_TEXT, SHORT_SENTENCE_TEXT, CLEAN_TEXT, '']) {
    assert.deepStrictEqual(
      segmentWriter.checkParagraphShape(plan, text),
      segmentWriter.checkParagraphShape(plan, text, profile),
      `checkParagraphShape 默认 profile 下必须与旧行为一致（正文长度 ${text.length}）`
    );
    const shape = segmentWriter.checkParagraphShape(plan, text);
    assert.deepStrictEqual(
      segmentWriter.evaluateShapeDelivery(shape),
      segmentWriter.evaluateShapeDelivery(shape, profile)
    );
  }
});

test('默认值下形态提示词与 PARAGRAPH_SHAPE_RULES 逐字符相等', () => {
  assert.strictEqual(
    segmentWriter.buildParagraphShapeRules(DEFAULT_PROFILE),
    segmentWriter.PARAGRAPH_SHAPE_RULES
  );
  assert.strictEqual(
    segmentWriter.buildParagraphShapeRules(),
    segmentWriter.PARAGRAPH_SHAPE_RULES
  );
  assert.strictEqual(
    segmentWriter.buildParagraphShapeRules(resolveShapeProfile('')),
    segmentWriter.PARAGRAPH_SHAPE_RULES
  );
});

test('非默认配置下提示词数字跟着变，且不出现 undefined / NaN', () => {
  const profile = resolveShapeProfile({
    enforceShape: true,
    paragraphMean: 224.32,
    paragraphHardMax: 800,
    dialogueRatioMin: 20,
    dialogueRatioMax: 40,
    shortSentenceRatioMax: 30,
    quoteSpansPerKiloMax: 20,
    imageryPerKiloMax: 5,
    genericRefPerKiloMax: 3,
  });
  const text = segmentWriter.buildParagraphShapeRules(profile);
  assert.notStrictEqual(text, segmentWriter.PARAGRAPH_SHAPE_RULES);
  assert.ok(!/undefined|NaN|null/.test(text), '不能出现 undefined / NaN / null');
  assert.match(text, /单段不得超过 800 字/);
  assert.match(text, /段均向范文 224 字看齐/);
  assert.match(text, /对白占比落在 20%–40% 之间/);
  assert.match(text, /≤12 字短句不超过全章 30%/);
  assert.match(text, /引号片段不超过 20 处\/千字/);
  assert.match(text, /全章不超过 5 处\/千字/);
  assert.match(text, /匿名特征指代 ≤3 处\/千字/);
  // 五区间标签跟着段均缩放：<80、80–159、160–281、282–401、>401
  // （边界是开区间上界：141 的上一档是 140，282 的上一档就是 281）
  assert.match(text, /<80 约 4%、80–159 约 29%、160–281 约 47%、282–401 约 9%、>401 约 11%/);
  // 句子结构没变：仍是同一批条目
  assert.strictEqual(
    text.split('\n').length,
    segmentWriter.PARAGRAPH_SHAPE_RULES.split('\n').length
  );
});

test('非默认配置下篇幅区间与截断上限跟着 chapterWords 走', () => {
  const profile = resolveShapeProfile({ chapterWords: 8000 });
  assert.strictEqual(profile.chapterWords, 8000);
  // 纯汉字目标按 4433/5047 派生；严格上限按验收同一容忍度 ±20% 推导；
  // 7000 跑飞兜底仍按范文比例缩放。
  assert.strictEqual(profile.chapterCjk, Math.round((8000 * 4433) / 5047));
  assert.strictEqual(profile.maxChapterChars, Math.round(8000 * 1.2));
  assert.strictEqual(profile.runawayMaxChars, Math.round((8000 * 7000) / 5047));
  const text = segmentWriter.buildParagraphShapeRules(profile);
  assert.match(text, /总量大致在 7600–8900 字（含标点）/);
  assert.match(text, new RegExp(`不要写到 ${profile.maxChapterChars} 字以上`));

  const loose = resolveShapeProfile({ chapterWords: 8000, strictLengthCap: false });
  assert.strictEqual(loose.maxChapterChars, loose.runawayMaxChars);
});

test('非默认配置确实生效：默认判违规的正文，调大段均后不再判', () => {
  // 8 段 × 约 140 字：默认段均上限 129，必须判「段均偏高」；
  // 把「一段大概多长」调到 160（区间 136–184）后同一段正文就该合格。
  const plan = makePlan(2, 4);
  const text = Array.from(
    { length: 8 },
    (_, i) => `第${i + 1}段：` + '风雪压着庙檐，他把手按在门环上，指腹能摸到一层薄冰，门里有人轻轻咳了一声。'.repeat(4)
  ).join('\n\n');

  const defaultShape = segmentWriter.checkParagraphShape(plan, text);
  const defaultAvg = defaultShape.violations.find((row) => row.kind === 'avg');
  assert.ok(defaultAvg, '默认 profile 下段均约 140 字，超过上限 129，必须判违规');
  assert.strictEqual(defaultAvg.side, 'high');
  assert.strictEqual(defaultAvg.range[0], 95.3);
  assert.strictEqual(defaultAvg.range[1], 129);

  const loose = resolveShapeProfile({ paragraphMean: 160 });
  const looseShape = segmentWriter.checkParagraphShape(plan, text, loose);
  assert.ok(
    !looseShape.violations.some((row) => row.kind === 'avg'),
    '段均调到 160 之后，同一段正文不再判段均违规'
  );
  const [looseMin, looseMax] = looseAvgRange(loose);
  assert.ok(
    looseShape.stats.mean >= looseMin && looseShape.stats.mean <= looseMax,
    `段均 ${looseShape.stats.mean} 必须落在新区间 ${looseMin}–${looseMax} 内`
  );

  // 反方向：段均调小到 70（区间 59.5–80.5），140 字必须判偏高。
  const strict = resolveShapeProfile({ paragraphMean: 70 });
  const strictShape = segmentWriter.checkParagraphShape(plan, text, strict);
  const strictAvg = strictShape.violations.find((row) => row.kind === 'avg');
  assert.ok(strictAvg, '段均调到 70 之后，140 字必须判段均偏高');
  assert.strictEqual(strictAvg.side, 'high');
  assert.strictEqual(strictAvg.range[0], 59.5);
  assert.strictEqual(strictAvg.range[1], 80.5);
});

function looseAvgRange(profile) {
  return [Math.round(profile.meanMin * 10) / 10, Math.round(profile.meanMax * 10) / 10];
}

test('单段最长不得小于段均×1.5：过小的配置被抬到 round(段均×1.5)', () => {
  const lifted = resolveShapeProfile({ paragraphMean: 112.16, paragraphHardMax: 120 });
  assert.strictEqual(lifted.paragraphHardMax, Math.round(112.16 * 1.5));
  assert.strictEqual(lifted.paragraphHardMax, 168);

  const liftedBig = resolveShapeProfile({ paragraphMean: 300, paragraphHardMax: 120 });
  assert.strictEqual(liftedBig.paragraphHardMax, 450);

  // 默认值下 320 > 168，结果仍是 320。
  assert.strictEqual(resolveShapeProfile('').paragraphHardMax, 320);

  // 合并上限不得超过单段硬上限。
  const tiny = resolveShapeProfile({ paragraphMean: 40, paragraphHardMax: 120 });
  assert.ok(tiny.mergeMax <= tiny.paragraphHardMax, 'mergeMax 不得越过 paragraphHardMax');
});

test('paragraphHardMax 抬升后正文里 400 字段不再判超长', () => {
  const plan = makePlan(1, 1);
  const text = '长'.repeat(400);
  const strict = segmentWriter.checkParagraphShape(plan, text, resolveShapeProfile(''));
  assert.strictEqual(strict.summary.too_long, 1, '默认硬上限 320：400 字必须判超长');

  const loose = resolveShapeProfile({ paragraphHardMax: 800 });
  const looseShape = segmentWriter.checkParagraphShape(plan, text, loose);
  assert.strictEqual(looseShape.summary.too_long, 0, '硬上限调到 800 之后不再判超长');
});

test('enforceShape=false 时交付判定不产生 blocking', () => {
  const plan = makePlan(2, 4);
  const off = resolveShapeProfile({ enforceShape: false });
  assert.strictEqual(off.enabled, false);

  const shape = segmentWriter.checkParagraphShape(plan, OVER_LIMIT_TEXT, off);
  // 检查本身照常算（诊断数据），但交付判定整层放行。
  assert.ok(shape.violations.length > 0, 'checkParagraphShape 仍然如实记录违规');
  const delivery = segmentWriter.evaluateShapeDelivery(shape, off);
  assert.deepStrictEqual(delivery.blocking, []);
  assert.strictEqual(delivery.hardBlocked, false);
  assert.strictEqual(delivery.distributionOk, true);
  assert.strictEqual(delivery.styleOk, true);

  // 开着的时候同一份 shape 必须拦下。
  const on = segmentWriter.evaluateShapeDelivery(shape, resolveShapeProfile(''));
  assert.ok(on.blocking.length > 0);
  assert.strictEqual(on.hardBlocked, true);
});

test('profile 缩放：段均 224.32（k=2）时边界正好是默认值的两倍', () => {
  const doubled = resolveShapeProfile({ paragraphMean: 224.32 });
  // writingConfig 的段落均值落在 0.1 的格子上：224.32 会被吸附成 224.3，
  // k 因此是 1.9998 而不是整 2。边界按字数取整，结果仍是干净的整两倍。
  assert.strictEqual(doubled.paragraphMean, 224.3);
  assert.deepStrictEqual(
    doubled.buckets.map((bucket) => bucket.max),
    DEFAULT_PROFILE.buckets.map((bucket) => bucket.max).map((max) =>
      Number.isFinite(max) ? max * 2 : max
    )
  );
  assert.deepStrictEqual(
    doubled.buckets.map((bucket) => bucket.max),
    [80, 160, 282, 402, Infinity]
  );
  assert.strictEqual(doubled.paragraphMin, DEFAULT_PROFILE.paragraphMin * 2);
  assert.strictEqual(doubled.paragraphMax, DEFAULT_PROFILE.paragraphMax * 2);
  assert.strictEqual(doubled.mergeMax, DEFAULT_PROFILE.mergeMax * 2);
  assert.strictEqual(doubled.sceneMergeMax, DEFAULT_PROFILE.sceneMergeMax * 2);
  assert.strictEqual(doubled.shortFragmentMax, DEFAULT_PROFILE.shortFragmentMax * 2);
  // 比例类不缩放。
  assert.strictEqual(doubled.fragmentRatioMax, DEFAULT_PROFILE.fragmentRatioMax);
  assert.strictEqual(doubled.dialogueRatioMin, DEFAULT_PROFILE.dialogueRatioMin);
  assert.strictEqual(doubled.dialogueRatioMax, DEFAULT_PROFILE.dialogueRatioMax);
  assert.strictEqual(doubled.shortSentenceMaxChars, DEFAULT_PROFILE.shortSentenceMaxChars);
  assert.strictEqual(doubled.shortSentenceRatioMax, DEFAULT_PROFILE.shortSentenceRatioMax);
  // 段均区间跟着段均走。
  assert.strictEqual(doubled.meanMin, 224.3 * (1 - 0.15));
  assert.strictEqual(doubled.meanMax, 224.3 * (1 + 0.15));
});

test('resolveShapeProfile 走的是 writingConfig 的归一化与派生目标', () => {
  const profile = resolveShapeProfile(JSON.stringify(DEFAULT_CONFIG));
  assert.deepStrictEqual(profile, DEFAULT_PROFILE);

  // JSON 串与对象等价。
  const raw = { enforceShape: false, paragraphMean: 150 };
  assert.deepStrictEqual(
    resolveShapeProfile(JSON.stringify(raw)),
    resolveShapeProfile(raw)
  );

  // 越界值被 writingConfig 夹回区间内（段均 40–300、硬上限 120–800）。
  const clamped = resolveShapeProfile({ paragraphMean: 5000, paragraphHardMax: 99999 });
  assert.strictEqual(clamped.paragraphMean, 300);
  assert.strictEqual(clamped.paragraphHardMax, 800);
});

/**
 * 改动前 segmentWriter 里那段写死数字的提示词原文。
 *
 * 上面那条「与 PARAGRAPH_SHAPE_RULES 逐字符相等」是生成函数跟自己生成的常量比，
 * 只能防调用姿势不对，防不住有人顺手改了生成函数——两边会一起变，测试照样过。
 * 这里把原文钉住：默认 profile 生成的提示词必须和它一字不差，
 * 否则没配置过的作品会被悄悄换一套写手约束。
 */
const LEGACY_PARAGRAPH_SHAPE_RULES = [
  '## 全章形态（分布校验）',
  '- 全章按长章体量写，总量大致在 4800–5600 字（含标点）；不要为凑数拉长段落，也不要写到 6056 字以上。',
  '- 每拍段落数必须等于节拍表的段数（允许 ±2 段）；不要把一拍压成提纲，也不要把一个动作、一句对白拆成好几段——拆出来的碎段会被代码合并回相邻段。',
  '- 三条的优先级固定：先把本组字数写够 → 再把每拍段数收到计划 ±2 → 最后才是段长分布。三者冲突时让段长分布让路，不要为凑 80–140 拆段或拉长段落。',
  '- 段长按范文分布写，不逐段卡 80–140：<40 约 4%、40–79 约 29%、80–140 约 47%、141–200 约 9%、>200 约 11%（全部含标点）。单段不得超过 320 字。',
  '- 40–79 字段不超过全章 39%；短段要有节奏作用，不能把一个小场景拆成几截。',
  '- 连续 3 段都 <40 字才算「碎」；短促反应、单句对白最多连续 2 段，且前后必须有动作或叙述句承接。',
  '- 段均向范文 112 字看齐（95–129）；不要为凑 80 字把短段拉长，也不要为压 320 字把长段砍成两段。',
  '- 对白必须与动作/叙述合并在同一段，不得连续独立成段；只有两句以内、且前后有动作句时才允许单独成段。',
  '- 对白写成有主语、有动作、有停顿的整段：同一轮交流合进一段，不要一句一引号、不要一句话配一个反应短句；说话人的动作、神态、对方的反应与停顿都放在同一段里。',
  '- 字数质感按范文控制：≤12 字短句不超过全章 18%（范文 12.3%）；引号片段不超过 12 处/千字（范文 8.1）；对白占比落在 14.4%–27% 之间（范文 18%），低于下限要把关键交锋写成直接引语，高于上限改成叙述、心理与动作。',
  '- 比喻不堆叠：全章不超过 2.1 处/千字（范文 1.39），同一段最多一个明喻；删掉重复的「像/仿佛/如同」，改用动作、感官与细节。',
  '- 人物用具体称谓：首次出现给姓名与身份，之后用姓名或稳定称谓；不要用「姓X的/那瘦高的/其中一个」反复指代同一批人（匿名特征指代 ≤1 处/千字，范文 0）。节拍表「本章具名人物」列出的名字，写到其人时必须原样用姓名，不能改写成「一个年轻吏员」「同行的同伴」。',
  '- 地点与官署首次出现用具体名称：节拍表「本章具名地点与官署」列出的名字，本组写到就用全称（如「司空府」「曲梁县衙」），不要用「那座官署」「城里」「那边」这类泛称；清单之外的场景沿用本章已有地名，不另造新地名。',
  '- 引号统一用全角 “”，禁止使用「」；关键交流必须写成直接引语：用人物原话，带说话人的动作、神态或对方的反应，不要用「他说他问我是否……」这类转述代替关键对话。',
  '- 每次对话都要推动一次变化：关系、立场、决定或信息，至少变一项；不写只为填充的寒暄。',
  '- 每一拍都要有变量变化、信息增量和代价；关键决定要写决定本身和它要付的代价。',
  '- 本组写到大致够用就停，余下内容留给后面的拍；章末只留一个钩子。',
].join('\n');

test('默认 profile 生成的形态提示词与改动前原文一字不差', () => {
  assert.strictEqual(
    segmentWriter.PARAGRAPH_SHAPE_RULES,
    LEGACY_PARAGRAPH_SHAPE_RULES,
    '默认提示词被改动了：没配置过的作品会被换一套写手约束'
  );
  assert.strictEqual(
    segmentWriter.buildParagraphShapeRules(resolveShapeProfile('')),
    LEGACY_PARAGRAPH_SHAPE_RULES
  );
});
