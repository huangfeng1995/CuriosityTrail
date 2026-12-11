'use strict';

/**
 * 写法标准的编排策略。
 *
 * 作者不再菜单章字数、段均、对白比例。编排 agent 从
 * 「目标字数 → 单章字数 → 题材」推出一套可执行的口径，
 * 写进决策记录，再交给写作链路。legacy 时沿用作者旧配置。
 */

const { DEFAULT_CONFIG, normalizeConfig } = require('./writingConfig');

const GENRE_RULES = [
  { pattern: /言情|爱情|都市|校园|青春|婚恋/, min: 18, max: 32, label: '情感/都市' },
  { pattern: /历史|武侠|悬疑|推理|刑侦|军事|科幻/, min: 10, max: 22, label: '历史/悬疑' },
];

function dialogueBand(genre) {
  const text = String(genre || '');
  const hit = GENRE_RULES.find((rule) => rule.pattern.test(text));
  return hit || { min: DEFAULT_CONFIG.dialogueRatioMin, max: DEFAULT_CONFIG.dialogueRatioMax, label: '通用' };
}

/**
 * @param {{config?: object, plan?: object|null, genre?: string, legacy?: boolean}} params
 * @returns {{config: object, sceneTarget: number, reason: string, source: string}}
 */
function decide({ config, plan = null, genre = '', legacy = false } = {}) {
  if (legacy) {
    const normalized = normalizeConfig(config);
    return {
      config: normalized,
      sceneTarget: 0,
      reason: '沿用作者原来的写法设置（legacy）',
      source: 'legacy',
    };
  }

  const base = normalizeConfig(config);
  const chapterWords = plan && plan.chapterWords ? plan.chapterWords : base.chapterWords;
  const band = dialogueBand(genre);
  // 段均跟着单章字数走：4500–6000 字保持范文的 112 左右，短章略短、长章略长。
  const paragraphMean = Math.min(160, Math.max(80, Math.round((chapterWords / 45) * 100) / 100));
  const sceneTarget = chapterWords <= 6000 ? 4 : chapterWords <= 9000 ? 5 : 6;

  return {
    config: normalizeConfig({
      ...base,
      enforceShape: true,
      strictLengthCap: true,
      chapterWords,
      paragraphMean,
      dialogueRatioMin: band.min,
      dialogueRatioMax: band.max,
    }),
    sceneTarget,
    reason:
      `按${band.label}题材，单章 ${chapterWords} 字、段均约 ${paragraphMean} 字，` +
      `对白 ${band.min}%–${band.max}%，约 ${sceneTarget} 场；由编排 agent 直接定，不再问作者。`,
    source: 'planner',
  };
}

module.exports = { decide, dialogueBand };
