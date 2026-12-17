'use strict';

/**
 * 形态检查的阈值档案。
 *
 * 写作引擎原本把「从一篇范文实测出来的数字」写死在 segmentWriter 里
 * （段均 112.16、单段最长 320、对白占比 14.4%–27%……），作者自己的文风要求
 * 只能和这套硬标准打架。这里把同一套数字收成一份 profile：
 *   - DEFAULT_PROFILE 是那套常量的快照，逐项相等；
 *   - resolveShapeProfile 从 works.writing_config 推导出完整 profile，
 *     没配置过的作品（空串）拿到的就是 DEFAULT_PROFILE。
 *
 * 为什么要有这一层：形态检查、给模型的提示词、分组重写、扩写验收读的是
 * 同一套数，分散在 segmentWriter 的十几个函数里。集中成一份 profile 之后，
 * 换作品配置只需要换一个对象，不必在每个函数里各改一遍。
 *
 * 缩放规则只有一条：**段落相关的长度量按 k = paragraphMean / 112.16 等比缩放**。
 * 理由是这些量描述的都是「一段大概多长」这件事——段均调大到两倍，
 * 「短段」「主力区间」「合并上限」「连续碎段」这些以字数为单位的分界
 * 当然要跟着放大，否则作者把段均调到 224 却仍被 40 字的碎段判违规。
 * 比例类（对白占比、短句占比、各类密度、40–79 占比上限）是相对量，不缩放。
 * 默认值下 k 恰好为 1，所以 DEFAULT_PROFILE 与旧常量完全相等。
 */

const { normalizeConfig, deriveTargets } = require('./writingConfig');

/** 范文实测段均（docs/superpowers/baseline/sample.md）：所有段落长度量的缩放基准。 */
const SAMPLE_MEAN_CHARS = 112.16;

/** 段均允许偏离范文 ±15%。 */
const MEAN_TOLERANCE = 0.15;

/** 范文 45 段里 40–79 字段占 13 段（28.9%），允许再高 10pp。 */
const SAMPLE_TOTAL_PARAGRAPHS = 45;
const SAMPLE_40_79_COUNT = 13;
const FRAGMENT_SLACK = 0.1;

/** 五区间的原始边界（不含标点之外的换算）：<40、40–79、80–140、141–200、>200。 */
const BASE_BUCKET_BOUNDS = Object.freeze([40, 80, 141, 201, Infinity]);
const BUCKET_KEYS = Object.freeze(['under40', '40to79', '80to140', '141to200', 'over200']);

/**
 * 扩写内部目标段长区间（不再是交付硬拦，见 segmentWriter 的分布校验说明）。
 */
const BASE_PARAGRAPH_MIN = 80;
const BASE_PARAGRAPH_MAX = 140;
/** 合并上限：范文段均 112，单段超过 160 就已经离开主力区间。 */
const BASE_MERGE_MAX = 160;
/** 场景内合并的上限：合并后含标点不超过这个字数。 */
const BASE_SCENE_MERGE_MAX = 120;
/** 连续 3 段都 <40 才算「碎」。 */
const BASE_SHORT_FRAGMENT_MAX = 40;

/** 短句口径固定 12 字：它描述的是「一句话写没写完整」，不随段长变化。 */
const SHORT_SENTENCE_MAX_CHARS = 12;

/**
 * 默认 profile：segmentWriter 里那套常量的快照，逐项相等。
 *
 * 任何一项都不能顺手取整——112.16 不是 112，12.2 也不是 12；
 * 改掉一项，没配置过的作品就会悄悄换一套标准。
 */
const DEFAULT_PROFILE = Object.freeze({
  // 总开关：关掉后不做形态驱动的重写/补对白/后台修补，也不挂形态徽标。
  enabled: true,
  // 篇幅：拍目标用纯汉字，全章下限与扩写闸门用作者看到的字数。
  chapterWords: 5047,
  chapterCjk: 4433,
  // 交付上限默认与验收一致：5047 × 1.2 = 6056。
  maxChapterChars: 6056,
  // 旧的 7000 只作为「跑飞兜底」保留；作者关掉严格上限时用它。
  runawayMaxChars: 7000,
  strictLengthCap: true,
  // 段落节奏
  paragraphMean: SAMPLE_MEAN_CHARS,
  meanMin: SAMPLE_MEAN_CHARS * (1 - MEAN_TOLERANCE),
  meanMax: SAMPLE_MEAN_CHARS * (1 + MEAN_TOLERANCE),
  paragraphHardMax: 320,
  paragraphMin: BASE_PARAGRAPH_MIN,
  paragraphMax: BASE_PARAGRAPH_MAX,
  mergeMax: BASE_MERGE_MAX,
  sceneMergeMax: BASE_SCENE_MERGE_MAX,
  shortFragmentMax: BASE_SHORT_FRAGMENT_MAX,
  buckets: Object.freeze([
    Object.freeze({ key: 'under40', label: '<40', max: 40 }),
    Object.freeze({ key: '40to79', label: '40–79', max: 80 }),
    Object.freeze({ key: '80to140', label: '80–140', max: 141 }),
    Object.freeze({ key: '141to200', label: '141–200', max: 201 }),
    Object.freeze({ key: 'over200', label: '>200', max: Infinity }),
  ]),
  // 比例类（不缩放）
  fragmentRatioMax: SAMPLE_40_79_COUNT / SAMPLE_TOTAL_PARAGRAPHS + FRAGMENT_SLACK,
  shortRun: 3,
  beatTolerance: 2,
  dialogueRatioMin: 14.4,
  dialogueRatioMax: 27,
  shortSentenceMaxChars: SHORT_SENTENCE_MAX_CHARS,
  shortSentenceRatioMax: 18.4,
  sentenceMaxChars: 95,
  quoteSpansPerKiloMax: 12.2,
  imageryPerKiloMax: 2.1,
  genericRefPerKiloMax: 1,
});

/**
 * 按 k 缩放一个段落长度量。
 *
 * 取整是必须的：边界是字数（整数），而且只有取整才能让「段均翻倍」得到
 * 干净的整数边界。Infinity 不是字数，原样返回。
 */
function scaleBy(value, k) {
  return Number.isFinite(value) ? Math.round(value * k) : value;
}

/**
 * 从 works.writing_config 的原始值解析出完整 profile。
 *
 * 空串、null、非法 JSON、数组一律回落默认（normalizeConfig 已经兜住）；
 * 读库失败由调用方兜，这里不做 IO。
 *
 * @param {object|string|null|undefined} rawWritingConfig
 * @returns {object} 完整 profile（冻结）
 */
function resolveShapeProfile(rawWritingConfig) {
  const config = normalizeConfig(rawWritingConfig);
  const {
    chapterWords,
    chapterCjk,
    maxChapterChars,
    runawayMaxChars,
  } = deriveTargets(config);

  const paragraphMean = config.paragraphMean;
  const k = paragraphMean / SAMPLE_MEAN_CHARS;

  // 单段最长不能比「一段大概多长」的 1.5 倍还小：
  // 否则作者把段均调到 200、硬上限却留着 120，交付时每一段都算超长，
  // 整章永远判不合规。默认值下 320 > 168，结果仍是 320。
  const paragraphHardMax = Math.max(
    config.paragraphHardMax,
    Math.round(paragraphMean * 1.5)
  );

  const bounds = BASE_BUCKET_BOUNDS.map((bound) => scaleBy(bound, k));
  const buckets = BUCKET_KEYS.map((key, index) => {
    const max = bounds[index];
    let label;
    if (index === 0) {
      label = `<${max}`;
    } else if (index === BUCKET_KEYS.length - 1) {
      label = `>${bounds[index - 1] - 1}`;
    } else {
      label = `${bounds[index - 1]}–${max - 1}`;
    }
    return Object.freeze({ key, label, max });
  });

  return Object.freeze({
    enabled: config.enforceShape,
    chapterWords,
    chapterCjk,
    maxChapterChars,
    runawayMaxChars,
    strictLengthCap: config.strictLengthCap,
    paragraphMean,
    meanMin: paragraphMean * (1 - MEAN_TOLERANCE),
    meanMax: paragraphMean * (1 + MEAN_TOLERANCE),
    paragraphHardMax,
    paragraphMin: scaleBy(BASE_PARAGRAPH_MIN, k),
    paragraphMax: scaleBy(BASE_PARAGRAPH_MAX, k),
    // 合并上限不得超过单段硬上限：否则「合并」这一步会直接造出必被拦的长段。
    mergeMax: Math.min(scaleBy(BASE_MERGE_MAX, k), paragraphHardMax),
    sceneMergeMax: scaleBy(BASE_SCENE_MERGE_MAX, k),
    shortFragmentMax: scaleBy(BASE_SHORT_FRAGMENT_MAX, k),
    buckets: Object.freeze(buckets),
    fragmentRatioMax: SAMPLE_40_79_COUNT / SAMPLE_TOTAL_PARAGRAPHS + FRAGMENT_SLACK,
    shortRun: 3,
    beatTolerance: 2,
    dialogueRatioMin: config.dialogueRatioMin,
    dialogueRatioMax: config.dialogueRatioMax,
    shortSentenceMaxChars: SHORT_SENTENCE_MAX_CHARS,
    shortSentenceRatioMax: config.shortSentenceRatioMax,
    sentenceMaxChars: config.sentenceMaxChars || 95,
    quoteSpansPerKiloMax: config.quoteSpansPerKiloMax,
    imageryPerKiloMax: config.imageryPerKiloMax,
    genericRefPerKiloMax: config.genericRefPerKiloMax,
  });
}

module.exports = {
  DEFAULT_PROFILE,
  resolveShapeProfile,
};
