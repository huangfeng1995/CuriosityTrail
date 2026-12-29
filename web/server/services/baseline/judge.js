'use strict';

/**
 * 范文验收判分。
 *
 * 只做两件事：
 *   1. 能用脚本算的（字数、段数、句长、对白、比喻、专名、黑名单）自动判；
 *   2. 脚本算不出的（空转段、节拍覆盖、动机可推断、史实自洽……）列成清单，
 *      等人（或模型）逐条填，填完才给最终结论。
 *
 * 刻意不做的事：不给「像不像范文」「好不好看」打分。验收只看可测的编排指标，
 * 感觉类的判断不进入结论。
 *
 * 两层结论：
 *   - **编排层**（默认决定是否达标）：空转段、节拍、信息增量与因果、动机、
 *     关系、自洽、时空、章末钩子。字数与黑名单是「有没有交够一章、有没有违反
 *     写手硬纪律」的入场检查，也计入门禁。
 *   - **行文代理层**（句长、对白、比喻、专名、段数/段均）：只做对照，不单独
 *     否决。它们受题材和清单覆盖影响很大，而且用户明确要求差距看整体编排，
 *     不看句子像不像。需要严格按设计文档 H.2 的 A1–A5 + C1–C3 全量卡时，
 *     传 strictH2=true（评分脚本的 --h2）。
 *
 * 阈值尽量复用线上已经在用的同一套数（shapeProfile 里那套从范文实测出来的
 * 形态阈值），不另立标准——否则同一份正文在写作链路里判合格、在验收里判不合格。
 */

const { BASELINE, measureText } = require('./profile');
const { DEFAULT_PROFILE } = require('../agent/shapeProfile');
const { QUANTITY_TOLERANCE, chapterWordsBand } = require('../agent/writingConfig');

/** 容忍度集中放在这里：要调验收松紧只改这一处。 */
const TOLERANCE = Object.freeze({
  /**
   * 量类（总字数、段落数、句长均值）允许偏离目标 ±20%。
   * 与写作链路共用 writingConfig.QUANTITY_TOLERANCE，避免两边各算一套。
   */
  quantity: QUANTITY_TOLERANCE,
  /** 专名密度允许偏离范文 ±30%：清单命中数受清单覆盖度影响，比字数更松。 */
  properNoun: 0.3,
  /** 短句占比不低于范文的八成：低于这个数说明句子普遍写得太满。 */
  shortSentenceFloor: 0.8,
  /** 最长句不超过范文的 1.2 倍。 */
  sentenceMax: 1.2,
});

/** 脚本算不出、必须人工判定项（编号沿用设计文档 H.2）。 */
const MANUAL_ITEMS = Object.freeze([
  Object.freeze({
    id: 'A1',
    name: '空转段比例',
    threshold: '≤10%',
    how: '逐段标主功能，统计既不推进也不铺垫的段落占比',
  }),
  Object.freeze({
    id: 'A2',
    name: '段落功能分布',
    threshold: '推进 ≥40%；纯环境+纯信息 ≤25%；不得连续 3 段同功能',
    how: '逐段标 1 个主功能后统计',
  }),
  Object.freeze({
    id: 'A3',
    name: '节拍完整度',
    threshold: '覆盖 ≥5/6 且顺序合理',
    how: '与考题给定的节拍逐项对照',
  }),
  Object.freeze({
    id: 'A6',
    name: '信息增量与因果',
    threshold: '六拍都有可见的新信息；关键转折有前文铺垫；相邻拍之间有因果触发，没有断掉的「突然」',
    how: '逐拍写一句「读者新知道了什么」，再标出每个关键决定是被哪件事逼出来的',
  }),
  Object.freeze({
    id: 'B1',
    name: '人物动机可推断',
    threshold: '100%（主角与对手各至少 1 条，且文中能找到依据句）',
    how: '双人独立判定，缺一即不合格',
  }),
  Object.freeze({
    id: 'B2',
    name: '人物关系可推断',
    threshold: '≥3 组',
    how: '文中明确写出的关系，不靠读者猜',
  }),
  Object.freeze({
    id: 'B3',
    name: '史实/设定自洽',
    threshold: '冲突数 = 0',
    how: '与考题的史实锚点逐条比对',
  }),
  Object.freeze({
    id: 'B4',
    name: '跨章一致性',
    threshold: '冲突数 = 0',
    how: '与人物卡、设定卡比对',
  }),
  Object.freeze({
    id: 'B5',
    name: '时空可追踪',
    threshold: '违规 = 0',
    how: '时间线不倒退、场景跳转有交代',
  }),
  Object.freeze({
    id: 'B6',
    name: '章末钩子',
    threshold: '≥1 个能用一句话概括的未解悬念',
    how: '空泛抒情、「且听下回分解」式不算',
  }),
]);

/**
 * 加分项：不参与「合格/不合格」，只记录这一章在「戏是否成立」上多走了几步。
 *
 * 质量专项第一批新增：减分项之外，读者要能一句话说出他在赌什么、
 * 场上有活着的对手、这场戏结束时局面变了。三条全中才是这一章真正立起来。
 */
const BONUS_ITEMS = Object.freeze([
  Object.freeze({
    id: 'C1',
    name: '读者能一句话说出他在赌什么',
    threshold: '能说出赌注，且文中找得到对应的代价动作',
    how: '合上正文，用一句话写「他在赌什么」；再去文中找那个代价动作（交出去的物、让掉的底稿）。找不到就记 fail。',
  }),
  Object.freeze({
    id: 'C2',
    name: '场上有活着的对手',
    threshold: '至少一场当面戏里有具体对手在场，能说话、能拦、能逼',
    how: '指认那场戏的对手是谁、他当面做了什么；只有回忆、转述或主角内心里的对手记 fail。',
  }),
  Object.freeze({
    id: 'C3',
    name: '这场戏结束时局面变了',
    threshold: '谁占上风/失去什么/关系怎么变，至少一项可指认',
    how: '对比这场戏开头与结尾的处境；局面没变的记 fail。',
  }),
]);

/**
 * 数值区间项。
 *
 * @param {Object} params
 * @returns {Object}
 */
function rangeItem({ id, name, value, baseline, min, max, unit = '', note = '' }) {
  let status = 'pass';
  if (value === null || value === undefined) status = 'skip';
  else if (value < min || value > max) status = 'fail';
  return { id, name, value, baseline, min, max, unit, status, note };
}

/**
 * 逐项判自动项。
 *
 * @param {Object} measured measureText 的结果
 * @param {Object} [options]
 * @param {number} [options.chapterWords] 作品目标字数；不给时用范文实测值，
 *   此时字数区间仍是 4038–6056。传入作品配置后按同一容忍度重新推导。
 * @returns {Array<Object>}
 */
function judgeAuto(measured, options = {}) {
  const quantity = TOLERANCE.quantity;
  const band = (value) => ({
    min: Math.round(value * (1 - quantity) * 100) / 100,
    max: Math.round(value * (1 + quantity) * 100) / 100,
  });

  const items = [];

  const targetWords = Number(options.chapterWords) > 0
    ? Number(options.chapterWords)
    : BASELINE.words;
  const words = chapterWordsBand(targetWords);
  items.push(
    rangeItem({
      id: 'words',
      name: '总字数',
      value: measured.words,
      baseline: targetWords,
      ...words,
      unit: '字',
      note: targetWords === BASELINE.words
        ? ''
        : `按作品目标 ${targetWords} 字 ±${Math.round(quantity * 100)}% 推导`,
    })
  );

  const paragraphs = band(BASELINE.paragraphs);
  items.push(
    rangeItem({
      id: 'paragraphs',
      name: '段落数',
      value: measured.paragraphs,
      baseline: BASELINE.paragraphs,
      min: Math.round(paragraphs.min),
      max: Math.round(paragraphs.max),
      unit: '段',
    })
  );

  items.push(
    rangeItem({
      id: 'paragraphMean',
      name: '段均长',
      value: measured.paragraphMean,
      baseline: BASELINE.paragraphMean,
      min: Math.round(DEFAULT_PROFILE.meanMin * 100) / 100,
      max: Math.round(DEFAULT_PROFILE.meanMax * 100) / 100,
      unit: '字/段',
      note: '与写作链路里的形态阈值同一套（范文 ±15%）',
    })
  );

  const sentence = band(BASELINE.sentenceAvg);
  items.push(
    rangeItem({
      id: 'sentenceAvg',
      name: '句长均值',
      value: measured.sentenceAvg,
      baseline: BASELINE.sentenceAvg,
      ...sentence,
      unit: '字/句',
    })
  );

  items.push(
    rangeItem({
      id: 'sentenceMax',
      name: '最长句',
      value: measured.sentenceMax,
      baseline: BASELINE.sentenceMax,
      min: 0,
      max: Math.round(BASELINE.sentenceMax * TOLERANCE.sentenceMax * 10) / 10,
      unit: '字',
    })
  );

  items.push(
    rangeItem({
      id: 'shortSentenceRatio',
      name: '短句占比',
      value: measured.shortSentenceRatio,
      baseline: BASELINE.shortSentenceRatio,
      min: Math.round(BASELINE.shortSentenceRatio * TOLERANCE.shortSentenceFloor * 10) / 10,
      max: DEFAULT_PROFILE.shortSentenceRatioMax,
      unit: '%',
      note: '短句 = 12 字以内；低于范文八成说明句子普遍写满，没有呼吸',
    })
  );

  items.push(
    rangeItem({
      id: 'dialogueRatio',
      name: '对白占比',
      value: measured.dialogueRatio,
      baseline: BASELINE.dialogueRatio,
      min: DEFAULT_PROFILE.dialogueRatioMin,
      max: DEFAULT_PROFILE.dialogueRatioMax,
      unit: '%',
      note: '区间取自写作链路里那套范文实测阈值',
    })
  );

  items.push(
    rangeItem({
      id: 'imageryPerKilo',
      name: '比喻密度',
      value: measured.imageryPerKilo,
      baseline: BASELINE.imageryPerKilo,
      min: 0,
      max: DEFAULT_PROFILE.imageryPerKiloMax,
      unit: '处/千字',
      note: '标记词近似口径，「像」作动词时会被算进去',
    })
  );

  items.push(
    rangeItem({
      id: 'properNounPerKilo',
      name: '专名密度',
      value: measured.properNounPerKilo,
      baseline: BASELINE.properNounPerKilo,
      min: Math.round(BASELINE.properNounPerKilo * (1 - TOLERANCE.properNoun) * 100) / 100,
      max: Math.round(BASELINE.properNounPerKilo * (1 + TOLERANCE.properNoun) * 100) / 100,
      unit: '个/千字',
      note: measured.properNounPerKilo === null
        ? '没给专名清单，这一项跳过；清单外的专名不会被统计'
        : `按考题给的专名清单统计，清单外的专名会漏计；本篇命中 ${measured.properNounDistinct} 个不同专名（${measured.properNounDistinctPerKilo} 个/千字）`,
    })
  );

  const blacklistCount = measured.blacklistHits.reduce((sum, hit) => sum + hit.count, 0);
  items.push({
    id: 'blacklist',
    name: '黑名单词',
    value: blacklistCount,
    baseline: 0,
    min: 0,
    max: 0,
    unit: '处',
    status: blacklistCount === 0 ? 'pass' : 'fail',
    note: blacklistCount
      ? measured.blacklistHits.map((hit) => `${hit.word}×${hit.count}（${hit.group}）`).join('、')
      : '',
  });

  return items;
}

/** 入场项：没写够一章、踩了写手硬黑名单，直接不合格。 */
const GATE_AUTO_IDS = Object.freeze(['words', 'blacklist']);

/** 行文代理项：默认只对照；strictH2 时全部转为门禁。 */
const REFERENCE_AUTO_IDS = Object.freeze([
  'paragraphs',
  'paragraphMean',
  'sentenceAvg',
  'sentenceMax',
  'shortSentenceRatio',
  'dialogueRatio',
  'imageryPerKilo',
  'properNounPerKilo',
]);

/**
 * 判一份正文。
 *
 * @param {string} text 正文
 * @param {Object} [options]
 * @param {Object} [options.properNouns] 专名清单（一般是考题自带的）
 * @param {Object<string, 'pass'|'fail'|{status: string, note?: string}>} [options.manual] 人工项结论
 * @param {boolean} [options.strictH2=false] 严格按设计文档 H.2：行文代理项也计入门禁
 * @param {number} [options.chapterWords] 作品目标字数；不传按范文 5047
 * @returns {Object}
 */
function judge(text, options = {}) {
  const strictH2 = options.strictH2 === true;
  const measured = measureText(text, { properNouns: options.properNouns });
  const auto = judgeAuto(measured, { chapterWords: options.chapterWords }).map((item) => ({
    ...item,
    group: GATE_AUTO_IDS.includes(item.id)
      ? 'gate'
      : REFERENCE_AUTO_IDS.includes(item.id) ? 'reference' : 'unknown',
    // 非严格模式下，行文代理项的失败只展示、不否决。
    blocking: strictH2 || GATE_AUTO_IDS.includes(item.id),
  }));
  const answers = options.manual || {};

  const manual = MANUAL_ITEMS.map((item) => {
    const answer = answers[item.id];
    const verdict = typeof answer === 'string' ? answer : answer && answer.status;
    const note = answer && typeof answer === 'object' && typeof answer.note === 'string'
      ? answer.note.trim()
      : '';
    const status = verdict === 'pass' || verdict === 'fail' ? verdict : 'pending';
    return { ...item, status, note };
  });

  // 加分项单独计：只影响 bonus 记录，不参与 overall 的合格判定。
  const bonusAnswers = options.bonus || {};
  const bonus = BONUS_ITEMS.map((item) => {
    const answer = bonusAnswers[item.id];
    const verdict = typeof answer === 'string' ? answer : answer && answer.status;
    const note = answer && typeof answer === 'object' && typeof answer.note === 'string'
      ? answer.note.trim()
      : '';
    const status = verdict === 'pass' || verdict === 'fail' ? verdict : 'pending';
    return { ...item, status, note };
  });
  const bonusPassedIds = bonus.filter((item) => item.status === 'pass').map((item) => item.id);
  const bonusFailedIds = bonus.filter((item) => item.status === 'fail').map((item) => item.id);
  const bonusPendingIds = bonus.filter((item) => item.status === 'pending').map((item) => item.id);

  const failedAutoIds = auto.filter((item) => item.status === 'fail').map((item) => item.id);
  const skippedAutoIds = auto.filter((item) => item.status === 'skip').map((item) => item.id);
  const blockingFailedAutoIds = auto
    .filter((item) => item.status === 'fail' && item.blocking)
    .map((item) => item.id);
  const referenceFailedIds = auto
    .filter((item) => item.status === 'fail' && !item.blocking)
    .map((item) => item.id);
  const blockingSkippedAutoIds = auto
    .filter((item) => item.status === 'skip' && item.blocking)
    .map((item) => item.id);
  const manualFailedIds = manual.filter((item) => item.status === 'fail').map((item) => item.id);
  const manualPendingIds = manual.filter((item) => item.status === 'pending').map((item) => item.id);

  let overall = 'pass';
  if (blockingFailedAutoIds.length || manualFailedIds.length) overall = 'fail';
  else if (manualPendingIds.length || blockingSkippedAutoIds.length) overall = 'pending';

  const referenceNote = referenceFailedIds.length
    ? `另有 ${referenceFailedIds.length} 项行文代理指标偏离范文（${referenceFailedIds.join('、')}），默认只记录、不单独否决；加 --h2 会按 H.2 全量卡。`
    : '';

  return {
    strictH2,
    measured,
    auto,
    manual,
    bonus,
    autoPassed: failedAutoIds.length === 0,
    gatePassed: blockingFailedAutoIds.length === 0,
    failedAutoIds,
    skippedAutoIds,
    blockingFailedAutoIds,
    blockingSkippedAutoIds,
    referenceFailedIds,
    manualFailedIds,
    manualPendingIds,
    bonusPassedIds,
    bonusFailedIds,
    bonusPendingIds,
    bonusScore: bonusPassedIds.length,
    bonusTotal: BONUS_ITEMS.length,
    overall,
    note:
      overall === 'pass'
        ? `入场检查与编排人工项全部达标，视为达到本轮验收。${referenceNote}`
        : overall === 'fail'
          ? `有 blocking 项不达标（${[...blockingFailedAutoIds, ...manualFailedIds].join('、') || '见明细'}），整体不合格（不取平均分）。${referenceNote}`
          : `还有人工项没填完${blockingSkippedAutoIds.length ? `，或必需指标缺失（${blockingSkippedAutoIds.join('、')}）` : ''}，暂不能宣布达标。${referenceNote}`,
  };
}

/**
 * 判分结果转成人能读的逐行报告。
 *
 * @param {Object} result judge() 的返回值
 * @returns {string[]}
 */
function formatReport(result) {
  const mark = { pass: '达标', fail: '不达标', skip: '跳过', pending: '待填' };
  const lines = [];

  lines.push(result.strictH2 ? '【自动指标·严格 H.2：全部计入门禁】' : '【自动指标·入场项门禁 + 行文项对照】');
  for (const item of result.auto) {
    const range = item.max === item.min ? `= ${item.min}` : `${item.min}–${item.max}`;
    const role = item.blocking ? '门禁' : '对照';
    const verdict = item.status === 'fail' && !item.blocking ? '偏离' : mark[item.status];
    lines.push(
      `  ${verdict}　[${role}] ${item.name}：${item.value}${item.unit}（范文 ${item.baseline}${item.unit}，要求 ${range}${item.unit}）`
    );
    if (item.note) lines.push(`        ${item.note}`);
  }

  lines.push('【人工项】');
  for (const item of result.manual) {
    lines.push(`  ${mark[item.status]}　${item.id} ${item.name}：${item.threshold}`);
    if (item.note) lines.push(`        记录：${item.note}`);
    if (item.status === 'pending') lines.push(`        怎么判：${item.how}`);
  }

  if (Array.isArray(result.bonus) && result.bonus.length) {
    lines.push(`【加分项】${result.bonusScore || 0}/${result.bonusTotal || result.bonus.length}（只记录，不影响合格判定）`);
    for (const item of result.bonus) {
      lines.push(`  ${mark[item.status]}　${item.id} ${item.name}：${item.threshold}`);
      if (item.note) lines.push(`        记录：${item.note}`);
      if (item.status === 'pending') lines.push(`        怎么判：${item.how}`);
    }
  }

  const overallText = { pass: '达到基线', fail: '不合格', pending: '待人工项填完' };
  lines.push(`【结论】${overallText[result.overall]}——${result.note}`);

  return lines;
}

module.exports = {
  TOLERANCE,
  MANUAL_ITEMS,
  BONUS_ITEMS,
  judgeAuto,
  judge,
  formatReport,
};
