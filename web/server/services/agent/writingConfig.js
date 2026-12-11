'use strict';

/**
 * 按作品的写法配置。
 *
 * 只负责「存下来的配置长什么样、怎么宽松归一化、怎么换算成写作链路要的数」：
 * 形态判定与写作链路不在这里，目前也还没有任何写作代码读这份配置。
 *
 * works.writing_config 空串表示从未配置，读取时一律回落 DEFAULT_CONFIG。
 *
 * 默认值必须与写作链路里现有的硬编码常量逐字节相等：没配置过的作品，
 * 行为要和接入前完全一致，不能因为多了一层配置就悄悄换了一套标准。
 * 这里的数值都是范文实测值（docs/superpowers/baseline/sample.md），
 * 所以**不许顺手取整**——112.16 不是 112，12.2 也不是 12。
 */

/** 范文实测基线换算比例：5047 个 countWords（含标点）/ 4433 个纯汉字 / 7000 安全上限。 */
const SAMPLE_CHAPTER_WORDS = 5047;
const SAMPLE_CHAPTER_CJK = 4433;
const SAMPLE_MAX_CHAPTER_CHARS = 7000;

/**
 * 量类容忍度：总字数这类「量」的指标允许偏离目标 ±20%。
 *
 * 验收（services/baseline/judge.js）与写作链路共用这一处：两边用同一把尺子，
 * 才不会出现「链路交付了、验收判不合格」。要调松紧只改这里。
 */
const QUANTITY_TOLERANCE = 0.2;

/**
 * 一章字数的合格区间（按作品目标字数推导）。
 *
 * 默认作品即 4038–6056（范文 5047 ±20%）。验收门禁与写作链路的交付上限
 * 都从这里取，所以改目标字数时两边会一起动。
 *
 * @param {number} chapterWords 作品目标全章字数；非法值回落范文值
 * @returns {{min: number, max: number}}
 */
function chapterWordsBand(chapterWords) {
  const num = Number(chapterWords);
  const words = Number.isFinite(num) && num > 0 ? num : SAMPLE_CHAPTER_WORDS;
  return {
    min: Math.round(words * (1 - QUANTITY_TOLERANCE)),
    max: Math.round(words * (1 + QUANTITY_TOLERANCE)),
  };
}

const DEFAULT_CONFIG = Object.freeze({
  enforceShape: true,
  strictLengthCap: true,
  chapterWords: 5047,
  paragraphMean: 112.16,
  paragraphHardMax: 320,
  dialogueRatioMin: 14.4,
  dialogueRatioMax: 27,
  shortSentenceRatioMax: 18.4,
  quoteSpansPerKiloMax: 12.2,
  imageryPerKiloMax: 2.1,
  genericRefPerKiloMax: 1,
});

/**
 * 从大纲里数出作者已经写明的章节数。
 *
 * 只认行首的「第 N 章 / 1、」这类标记，避免把正文里提到的「第三章」
 * 当成章节规划。行首数不出 2 章以上时，再退一步数全文里的唯一章节标记，
 * 最多只作为估算依据，不反过来修改大纲。
 *
 * @param {string} outline
 * @returns {number}
 */
function countOutlineChapters(outline) {
  const text = String(outline || '');
  if (!text.trim()) return 0;

  let lineCount = 0;
  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    // 允许列表符号与 Markdown 标题：- 第一章、### 第 1 章、1、开篇
    if (
      /^(?:[-*•]\s*)?(?:#{1,6}\s*)?(?:第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回]|[0-9]+\s*[、.．:：])/.test(
        value
      )
    ) {
      lineCount += 1;
    }
  }
  if (lineCount >= 2) return lineCount;

  const markers = text.match(/第\s*[0-9零一二三四五六七八九十百千两]+\s*[章节回]/g) || [];
  return new Set(markers.map((marker) => marker.replace(/\s+/g, ''))).size;
}

/**
 * 用全书目标字数推导「分几章、单章多少字」。
 *
 * 优先级：
 *   1. 大纲已写明章节数（≥2）→ 按大纲分章；
 *   2. 否则按范文单章 5047 字的量级估章数，再反推单章字数。
 *
 * 结果只用于写作链路，不改 works.target_words，也不改进度统计：
 * 进度仍然只认作者填的总目标，分章只是把总目标摊到每一章。
 *
 * @param {{targetWords?: number, outline?: string, defaultChapterWords?: number}} params
 * @returns {{targetWords: number, plannedChapters: number, chapterWords: number,
 *            outlineChapters: number, defaultChapterWords: number,
 *            source: 'outline'|'target'} | null}
 */
function planChaptersFromTargetWords({
  targetWords,
  outline = '',
  defaultChapterWords = SAMPLE_CHAPTER_WORDS,
} = {}) {
  const target = Number(targetWords);
  if (!Number.isFinite(target) || target <= 0) return null;

  const preferred =
    Number.isFinite(Number(defaultChapterWords)) && Number(defaultChapterWords) > 0
      ? Number(defaultChapterWords)
      : SAMPLE_CHAPTER_WORDS;
  const outlineChapters = countOutlineChapters(outline);

  let plannedChapters;
  let source;
  if (outlineChapters >= 2) {
    plannedChapters = outlineChapters;
    source = 'outline';
  } else {
    plannedChapters = Math.round(target / preferred);
    source = 'target';
  }
  // 300 章上限只防脏数据；正常长篇不会撞到。
  plannedChapters = Math.min(300, Math.max(1, plannedChapters));

  const chapterWords = Math.min(
    12000,
    Math.max(1500, Math.round(target / plannedChapters))
  );

  return {
    targetWords: target,
    plannedChapters,
    chapterWords,
    outlineChapters,
    defaultChapterWords: preferred,
    source,
  };
}

/**
 * 把 target_words 摊进写法配置。
 *
 * 只在「作者从未保存过写法配置」时生效：一旦 writing_config 非空，
 * 说明作者明确选过单章字数，任何自动推导都不能覆盖它。
 * 返回值里的 plan 是给决策记录用的，不写回数据库。
 *
 * @param {string|null|undefined} value works.writing_config
 * @param {{targetWords?: number, outline?: string}} params
 * @returns {{config: object, customized: boolean, plan: (Object & {changed: boolean}) | null}}
 */
function applyTargetWordsToConfig(value, { targetWords, outline = '' } = {}) {
  const parsed = parseWorkConfig(value);
  if (parsed.customized) {
    return { config: parsed.config, customized: true, plan: null };
  }

  const plan = planChaptersFromTargetWords({
    targetWords,
    outline,
    defaultChapterWords: parsed.config.chapterWords,
  });
  if (!plan) {
    return { config: parsed.config, customized: false, plan: null };
  }

  if (plan.chapterWords === parsed.config.chapterWords) {
    return {
      config: parsed.config,
      customized: false,
      plan: { ...plan, changed: false },
    };
  }

  return {
    config: normalizeConfig({ ...parsed.config, chapterWords: plan.chapterWords }),
    customized: false,
    plan: { ...plan, changed: true },
  };
}

/**
 * 字段元数据，给设置页用。
 *
 * label / hint 是写给小说作者看的，所以只说「一段大概多长」这种话，
 * 不搬「阈值」「口径」「countWords」这类实现词。
 *
 * min / max / step 只对数字字段有意义：enforceShape 是开关，
 * 没有取值范围，用 null 明确表示「不要拿去夹取和取整」。
 *
 * group 是分组 id，前端据此把一堆输入框分几块展示：
 * general 总开关、length 篇幅、paragraph 段落节奏、dialogue 对白、texture 文字质感。
 */
const FIELD_SPECS = Object.freeze([
  Object.freeze({
    id: 'enforceShape',
    label: '按这些写法标准检查正文',
    unit: '',
    min: null,
    max: null,
    step: null,
    group: 'general',
    hint: '关掉之后不再按下面的篇幅、段落、对白和文字质感标准挑毛病，不达标也不会要求重写。',
  }),
  Object.freeze({
    id: 'strictLengthCap',
    label: '章节字数上限按验收标准卡',
    unit: '',
    min: null,
    max: null,
    step: null,
    group: 'general',
    hint: '打开时，全章超过目标字数两成就会先让写手把最长的几段压短，压不动才删掉结尾前的段落，最后一段（章末钩子）永远保留。关掉后沿用原来的宽松上限，只防写飞。',
  }),
  Object.freeze({
    id: 'chapterWords',
    label: '全章大概写多少字',
    unit: '字',
    min: 1500,
    max: 12000,
    step: 1,
    group: 'length',
    hint: '标点也算字数。写手按这个总量给每一拍分配篇幅，全章写不够会被要求补写。',
  }),
  Object.freeze({
    id: 'paragraphMean',
    label: '一段大概多长',
    unit: '字',
    min: 40,
    max: 300,
    step: 0.1,
    group: 'paragraph',
    hint: '标点也算字数。段落长短围绕这个平均值分布，偏短或偏长都会被指出来。',
  }),
  Object.freeze({
    id: 'paragraphHardMax',
    label: '单段最长多少字',
    unit: '字',
    min: 120,
    max: 800,
    step: 1,
    group: 'paragraph',
    hint: '标点也算字数。超过这个长度的段落会被要求拆开。',
  }),
  Object.freeze({
    id: 'dialogueRatioMin',
    label: '对白至少占多少',
    unit: '%',
    min: 0,
    max: 100,
    step: 0.1,
    group: 'dialogue',
    hint: '全章直接引语（“…”里的内容）占全章字数的比例。低于它会被要求把关键交锋写成对话。',
  }),
  Object.freeze({
    id: 'dialogueRatioMax',
    label: '对白最多占多少',
    unit: '%',
    min: 0,
    max: 100,
    step: 0.1,
    group: 'dialogue',
    hint: '高于它会被要求把一部分对话改成叙述、心理和动作。',
  }),
  Object.freeze({
    id: 'shortSentenceRatioMax',
    label: '短句最多占多少',
    unit: '%',
    min: 0,
    max: 100,
    step: 0.1,
    group: 'texture',
    hint: '十二个字以内的句子占全章句数的比例。超过它会被要求把句子写完整。',
  }),
  Object.freeze({
    id: 'quoteSpansPerKiloMax',
    label: '引号片段最多每千字几处',
    unit: '处/千字',
    min: 0,
    max: 50,
    step: 0.1,
    group: 'texture',
    hint: '每一千字里最多出现几段 “…” 这样的引号片段。超过它会被要求少写「一句一引号」。',
  }),
  Object.freeze({
    id: 'imageryPerKiloMax',
    label: '比喻最多每千字几处',
    unit: '处/千字',
    min: 0,
    max: 50,
    step: 0.1,
    group: 'texture',
    hint: '每一千字里最多用几个比喻。比喻可以用，只是不要堆叠。',
  }),
  Object.freeze({
    id: 'genericRefPerKiloMax',
    label: '不给名字的称呼最多每千字几处',
    unit: '处/千字',
    min: 0,
    max: 50,
    step: 0.1,
    group: 'texture',
    hint: '每一千字里最多出现几处「姓周的」「那瘦高的」这类拿特征当固定称呼的写法。超过它会被要求换成具体人名。',
  }),
]);

const SPEC_BY_ID = Object.freeze(
  FIELD_SPECS.reduce((acc, spec) => {
    acc[spec.id] = spec;
    return acc;
  }, {})
);

/** 有取值范围的数字字段：只有这些字段参与夹取与按步长取整。 */
const NUMERIC_IDS = Object.freeze(
  FIELD_SPECS.filter((spec) => typeof spec.step === 'number').map((spec) => spec.id)
);

/** 开关字段：只认布尔，非布尔一律回落默认。 */
const BOOLEAN_IDS = Object.freeze(
  FIELD_SPECS.filter((spec) => typeof DEFAULT_CONFIG[spec.id] === 'boolean').map((spec) => spec.id)
);

/** 只认普通对象；数组、null 都按未配置处理。 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 把字符串解析成对象；空串、非法 JSON 返回 null。 */
function parseMaybeJson(raw) {
  if (typeof raw !== 'string') return raw;
  const text = raw.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** step 有几位小数，结果就保留几位：0.1 的网格上 12.2 不能变成 12.200000000000001。 */
function stepDecimals(step) {
  const text = String(step);
  const dot = text.indexOf('.');
  return dot === -1 ? 0 : text.length - dot - 1;
}

/** 夹到 [min, max] 后落到 step 网格上。 */
function snapToStep(value, spec) {
  const clamped = Math.min(spec.max, Math.max(spec.min, value));
  const steps = Math.round((clamped - spec.min) / spec.step);
  return Number((spec.min + steps * spec.step).toFixed(stepDecimals(spec.step)));
}

function normalizeNumber(id, value) {
  const fallback = DEFAULT_CONFIG[id];
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  // 表单里清空输入框会传来空串：那是「没填」，不是「要最小值」。
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  // 默认值必须原样保留：112.16 这类实测小数不在 0.1 的网格上，
  // 按步长取整会把「没配置过」的作品悄悄换成另一套标准。
  if (num === fallback) return fallback;
  return snapToStep(num, SPEC_BY_ID[id]);
}

/**
 * 宽松归一化。
 *
 * 接受对象或 JSON 字符串；空串、null、非法 JSON、数组一律回落默认。
 * 未知字段直接丢弃，类型不对的字段也回落默认——接口层不需要因为
 * 客户端多传或传错一个字段就报错。
 *
 * @param {object|string|null|undefined} raw
 * @returns {object} 永远返回完整配置
 */
function normalizeConfig(raw) {
  const source = parseMaybeJson(raw);
  if (!isPlainObject(source)) {
    return normalizeConfig(DEFAULT_CONFIG);
  }
  const config = {};
  for (const id of BOOLEAN_IDS) {
    config[id] = normalizeBoolean(source[id], DEFAULT_CONFIG[id]);
  }
  for (const id of NUMERIC_IDS) {
    config[id] = normalizeNumber(id, source[id]);
  }
  return config;
}

/**
 * 从配置推导出写作链路要用的数。
 *
 * 两个换算比例来自范文实测（docs/superpowers/baseline/measure.py）：
 * 范文 5047 个 countWords（含标点），其中纯汉字 4433 个。
 * 拍目标 targetChars 是纯汉字，所以要按 4433/5047 折算；
 * 全章下限与扩写闸门按作者在编辑器里看到的字数，所以用 chapterWords 本身。
 *
 * maxChapterChars 有两档：
 *   - strictLengthCap=true（默认）：与验收门禁同一把尺子，目标 ×1.2，
 *     默认作品即 6056。超限时先定点压缩，压不动才从中段删段，末段保留。
 *   - false：旧的 7000 跑飞兜底，按目标比例缩放，只防写飞。
 *
 * 默认值下 chapterWords / chapterCjk 必须与 segmentWriter 现有常量相等：
 * 5047 / 4433。
 *
 * @param {object|string|null|undefined} config
 * @returns {{chapterWords: number, chapterCjk: number, maxChapterChars: number, runawayMaxChars: number}}
 */
function deriveTargets(config) {
  // 先归一化：调用方可能直接传库里的原始字符串，不能让 NaN 流进写作链路。
  const normalized = normalizeConfig(config);
  const { chapterWords, strictLengthCap } = normalized;
  const runawayMaxChars = Math.round(
    (chapterWords * SAMPLE_MAX_CHAPTER_CHARS) / SAMPLE_CHAPTER_WORDS
  );
  const { max } = chapterWordsBand(chapterWords);
  return {
    chapterWords,
    chapterCjk: Math.round((chapterWords * SAMPLE_CHAPTER_CJK) / SAMPLE_CHAPTER_WORDS),
    maxChapterChars: strictLengthCap ? max : runawayMaxChars,
    runawayMaxChars,
  };
}

/**
 * 把 works.writing_config 字段值转成 { config, customized }。
 *
 * customized 只表示库里存过非空内容；空串是「从未配置」，
 * 读取结果与默认配置完全相同。
 *
 * @param {string|null|undefined} value
 * @returns {{config: object, customized: boolean}}
 */
function parseWorkConfig(value) {
  // 只有解析出合法对象才算「作者配置过」；非法 JSON 与空串一样视为未配置。
  const customized = isPlainObject(parseMaybeJson(value));
  return { config: normalizeConfig(value), customized };
}

/** 归一化后存库，保证写进去的永远是完整且合法的配置。 */
function serializeConfig(config) {
  return JSON.stringify(normalizeConfig(config));
}

/**
 * 设置页需要的完整载荷：当前值、是否自定义过、默认值与字段元数据。
 * @param {string|null|undefined} value
 */
function settingsPayload(value) {
  const { config, customized } = parseWorkConfig(value);
  return {
    config,
    customized,
    defaults: DEFAULT_CONFIG,
    fieldSpecs: FIELD_SPECS,
  };
}

/**
 * 写法标准与作者文风卡之间的冲突提示。
 *
 * 两套要求都在约束同一批指标：文风卡说「对白占 35–45%」，写法检查说
 * 「对白最多 27%」，模型无论听谁的都会在另一头被判不合格。这里只做
 * 检测与解释，不自动改作者的任何设置，也不在写作时偷偷让某一方生效。
 *
 * 规则：
 *   - 文风卡的「好」区间与写法区间没有交集 → 冲突；
 *   - 文风卡的「要避开」上限比写法允许的上限还严 → 不是冲突，
 *     作者只是想更克制，按更严的来即可；
 *   - 比喻密度同理（文风卡 good 区间 vs 写法上限，bad 上限更严不算冲突）。
 *
 * @param {object} config 当前写法配置（原始值或归一化后均可）
 * @param {{good?: {rules?: object}, bad?: {rules?: object}}} effectiveStyle
 *   resolveEffectiveStyle 的返回值
 * @returns {Array<{field:string,label:string,message:string}>}
 */
function findStyleConflicts(config, effectiveStyle) {
  const normalized = normalizeConfig(config);
  const goodMetrics = effectiveStyle && effectiveStyle.good && effectiveStyle.good.rules
    ? effectiveStyle.good.rules.metrics || {}
    : {};
  const conflicts = [];

  const push = (field, label, message) => conflicts.push({ field, label, message });

  const dialogue = goodMetrics.dialogueRatio;
  if (dialogue && (dialogue.min !== undefined || dialogue.max !== undefined)) {
    const styleMin = Number.isFinite(dialogue.min) ? dialogue.min : 0;
    const styleMax = Number.isFinite(dialogue.max) ? dialogue.max : Infinity;
    if (styleMax < normalized.dialogueRatioMin) {
      push(
        'dialogueRatio',
        '对白占比',
        `你的文风卡要求对白不超过 ${styleMax}%，但写法检查要求至少 ${normalized.dialogueRatioMin}%。` +
          '两边无法同时满足，建议放宽其中一处。'
      );
    } else if (styleMin > normalized.dialogueRatioMax) {
      push(
        'dialogueRatio',
        '对白占比',
        `你的文风卡要求对白至少 ${styleMin}%，但写法检查最多允许 ${normalized.dialogueRatioMax}%。` +
          '两边无法同时满足，建议放宽其中一处。'
      );
    }
  }

  const imagery = goodMetrics.imageryDensity;
  if (imagery && imagery.min !== undefined && Number.isFinite(imagery.min)) {
    if (imagery.min > normalized.imageryPerKiloMax) {
      push(
        'imageryPerKiloMax',
        '比喻密度',
        `你的文风卡要求每千字至少 ${imagery.min} 处比喻，但写法检查最多允许 ${normalized.imageryPerKiloMax} 处。` +
          '两边无法同时满足，建议放宽其中一处。'
      );
    }
  }

  return conflicts;
}

/**
 * 按文风卡的硬性区间放宽写法配置（「冲突时形态让路」）。
 *
 * 只处理 findStyleConflicts 能确定的两类死结：
 *   - 文风卡整体低于写法下限（如要求对白 ≤10%，写法要求 ≥14.4%）→ 下限降到 0；
 *   - 文风卡整体高于写法上限（如要求对白 ≥35%，写法最多 27%）→ 上限抬到 100；
 *   - 比喻密度的「好」下限高于写法上限 → 上限抬到该下限。
 *
 * 返回新的完整配置，不修改入参。没有冲突时返回原对象（同一引用），
 * 调用方可以据此判断有没有发生让路。
 *
 * dialogueTarget 是给规划器的对白目标：默认 18% 落不进文风卡区间时，
 * 取文风卡区间里离 18% 最近的边界（如卡要求 ≤10% 就取 10，≥35% 就取 35）。
 * 这样规划器分派的目标与写手收到的文风要求方向一致，不只是少了一道拦截。
 *
 * 注意：这里放宽的是**检查与重写阈值**，不是把文风卡指标变成新的硬目标；
 * 文风要求仍按原样注入给写手。
 *
 * @param {object} config
 * @param {object} effectiveStyle
 * @returns {{config: object, waived: string[], dialogueTarget: number|null}}
 */
function relaxConfigForStyle(config, effectiveStyle) {
  const normalized = normalizeConfig(config);
  const conflicts = findStyleConflicts(normalized, effectiveStyle);
  if (!conflicts.length) return { config: normalized, waived: [], dialogueTarget: null };

  const relaxed = { ...normalized };
  const waived = [];
  let dialogueTarget = null;
  const goodMetrics = effectiveStyle?.good?.rules?.metrics || {};

  for (const conflict of conflicts) {
    if (conflict.field === 'dialogueRatio') {
      const dialogue = goodMetrics.dialogueRatio || {};
      const styleMin = Number.isFinite(dialogue.min) ? dialogue.min : 0;
      const styleMax = Number.isFinite(dialogue.max) ? dialogue.max : Infinity;
      if (styleMax < normalized.dialogueRatioMin) {
        relaxed.dialogueRatioMin = 0;
        waived.push('dialogue_low');
      }
      if (styleMin > normalized.dialogueRatioMax) {
        // 100 是该字段允许的最大值；对白占比不可能超过 100%。
        relaxed.dialogueRatioMax = 100;
        waived.push('dialogue_ratio');
      }
      const preferred = 18;
      if (Number.isFinite(styleMin) || Number.isFinite(styleMax)) {
        const lower = Number.isFinite(styleMin) ? styleMin : 0;
        const upper = Number.isFinite(styleMax) ? styleMax : 100;
        if (upper >= lower) {
          dialogueTarget = Math.round(Math.min(upper, Math.max(lower, preferred)));
        }
      }
    }
    if (conflict.field === 'imageryPerKiloMax') {
      const min = Number(goodMetrics.imageryDensity?.min);
      if (Number.isFinite(min) && min > relaxed.imageryPerKiloMax) {
        // 字段上限 50；文风卡给的下限若更高，只能放到允许的最大值。
        const spec = SPEC_BY_ID.imageryPerKiloMax;
        relaxed.imageryPerKiloMax = Math.min(spec.max, Math.max(relaxed.imageryPerKiloMax, min));
        waived.push('imagery_density');
      }
    }
  }

  return { config: normalizeConfig(relaxed), waived, dialogueTarget };
}

module.exports = {
  DEFAULT_CONFIG,
  FIELD_SPECS,
  QUANTITY_TOLERANCE,
  chapterWordsBand,
  countOutlineChapters,
  planChaptersFromTargetWords,
  applyTargetWordsToConfig,
  normalizeConfig,
  deriveTargets,
  parseWorkConfig,
  serializeConfig,
  settingsPayload,
  findStyleConflicts,
  relaxConfigForStyle,
};
