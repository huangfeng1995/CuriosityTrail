'use strict';

/**
 * 按作品的质量自审配置。
 *
 * 只负责「存下来的配置长什么样、怎么宽松归一化」：
 * 判定逻辑与写作链路不在这里，也不读这份配置。
 *
 * works.quality_config 空串表示从未配置，读取时一律回落 DEFAULT_CONFIG。
 *
 * 默认开启：事实与连续性是长篇最常见的硬伤，作者不该先知道有这个开关才享受得到。
 * 会改变结果的旋钮（轮数、严格度、逐条规则、是否改作者文字、没改干净是否交付）
 * 全部按作品可调，作者随时可以关掉。
 */

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  maxRounds: 2,
  strictness: 'standard',
  rules: Object.freeze({
    singleEvent: true,
    beatDelta: true,
    infoEscalation: true,
    evidenceCarry: true,
    emotionAction: true,
    dialogueDelta: true,
    concreteness: true,
    chapterHook: true,
    setupPayoff: true,
    factContinuity: true,
    quantityDate: true,
    factAnchor: true,
    // v1.1：主线、OOC、时间线是硬伤；可删段、读起来卡、展示变讲述、
    // 对白无潜台词只进建议。默认全开，作者仍可按作品关掉。
    mainline: true,
    ooc: true,
    timeline: true,
    deletable: true,
    readability: true,
    showNotTell: true,
    dialogueSubtext: true,
    // 质量专项第一批：重复只看含义、因果缺口、人物首现无脸、缺当面戏、戏不改变局面。
    // 全部进建议，不改变「硬伤仅设定/OOC/时间线/主线」的口径。
    repetitionMeaning: true,
    causalChain: true,
    characterIntro: true,
    onstageOpponent: true,
    sceneDelta: true,
  }),
  allowEditUserText: false,
  deliverOnFail: true,
  // 数量/日期矛盾默认只提示：判不出两个数字是不是同一件事，误改会毁掉作者的数字。
  quantityDateMustFix: false,
});

const RULE_LABELS = Object.freeze({
  singleEvent: '一章只讲一件被打断的事',
  beatDelta: '每场戏改变一个变量',
  infoEscalation: '信息逐级放大',
  evidenceCarry: '关键信息用物证或他人反应承载',
  emotionAction: '情绪由动作和物件承担',
  dialogueDelta: '对话每轮换变量',
  concreteness: '具体性承担世界感',
  chapterHook: '章末钩子是具体未解问题',
  setupPayoff: '伏笔埋下即用',
  factContinuity: '同一物件与人物状态前后一致',
  quantityDate: '数量与日期前后对得上',
  factAnchor: '与已确认的史实设定不冲突',
  mainline: '没有偏离主线',
  ooc: '人物没有 OOC',
  timeline: '时间线没有冲突',
  deletable: '没有可整段删掉的段落',
  readability: '读起来不卡',
  showNotTell: '没有把展示写成讲述',
  dialogueSubtext: '对白有潜台词',
  repetitionMeaning: '重复有新的含义',
  causalChain: '关键动作有触发与前置',
  characterIntro: '人物首现有可感知形象',
  onstageOpponent: '场上有活着的对手',
  sceneDelta: '当面戏结束时局面改变',
});

const RULE_IDS = Object.keys(RULE_LABELS);
const STRICTNESS_VALUES = ['loose', 'standard', 'strict'];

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

function normalizeMaxRounds(value) {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return DEFAULT_CONFIG.maxRounds;
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_CONFIG.maxRounds;
  return Math.min(3, Math.max(1, Math.round(num)));
}

function normalizeStrictness(value) {
  return STRICTNESS_VALUES.includes(value) ? value : DEFAULT_CONFIG.strictness;
}

function normalizeRules(value) {
  const source = isPlainObject(value) ? value : {};
  const rules = {};
  for (const id of RULE_IDS) {
    rules[id] = normalizeBoolean(source[id], DEFAULT_CONFIG.rules[id]);
  }
  return rules;
}

/**
 * 宽松归一化。
 *
 * 接受对象或 JSON 字符串；空串、null、非法 JSON 一律回落默认。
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
  return {
    enabled: normalizeBoolean(source.enabled, DEFAULT_CONFIG.enabled),
    maxRounds: normalizeMaxRounds(source.maxRounds),
    strictness: normalizeStrictness(source.strictness),
    rules: normalizeRules(source.rules),
    allowEditUserText: normalizeBoolean(
      source.allowEditUserText,
      DEFAULT_CONFIG.allowEditUserText
    ),
    deliverOnFail: normalizeBoolean(source.deliverOnFail, DEFAULT_CONFIG.deliverOnFail),
    quantityDateMustFix: normalizeBoolean(
      source.quantityDateMustFix,
      DEFAULT_CONFIG.quantityDateMustFix
    ),
  };
}

/**
 * 把 works.quality_config 字段值转成 { config, customized }。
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
 * 设置页需要的完整载荷：当前值、是否自定义过、默认值与规则中文名。
 * @param {string|null|undefined} value
 */
function settingsPayload(value) {
  const { config, customized } = parseWorkConfig(value);
  return {
    config,
    customized,
    defaults: DEFAULT_CONFIG,
    ruleLabels: RULE_LABELS,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  RULE_LABELS,
  normalizeConfig,
  parseWorkConfig,
  serializeConfig,
  settingsPayload,
};
