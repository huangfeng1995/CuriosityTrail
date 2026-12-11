'use strict';

/**
 * 质量自审的守门策略。
 *
 * 作者不再调「改几轮 / 多严 / 哪些规则 / 数量日期改不改」。
 * 守门 agent 按这一章的篇幅做一次固定判断，写进决策记录；
 * POLICY_MODE=legacy 时完全退回作者的旧配置。
 */

const { DEFAULT_CONFIG } = require('./qualityConfig');

const ALL_RULES = Object.freeze(
  Object.fromEntries(Object.keys(DEFAULT_CONFIG.rules).map((id) => [id, true]))
);

/**
 * @param {{config?: object, contentWords?: number, legacy?: boolean}} params
 * @returns {{config: object, source: 'legacy'|'gatekeeper', reason: string}}
 */
function decide({ config, contentWords = 0, legacy = false } = {}) {
  if (legacy) {
    return {
      config: config || DEFAULT_CONFIG,
      source: 'legacy',
      reason: '沿用作者原来的质量设置（legacy）',
    };
  }

  const words = Number(contentWords) > 0 ? Number(contentWords) : 0;
  const maxRounds = words > 9000 ? 3 : 2;
  const strictness = words > 9000 ? 'strict' : 'standard';

  return {
    config: {
      ...DEFAULT_CONFIG,
      enabled: true,
      maxRounds,
      strictness,
      rules: ALL_RULES,
      allowEditUserText: false,
      deliverOnFail: true,
      quantityDateMustFix: true,
    },
    source: 'gatekeeper',
    reason:
      `这一章约 ${words} 字，守门按 ${maxRounds} 轮自审、${strictness === 'strict' ? '严格' : '标准'}标准处理；` +
      '数量和日期冲突按硬伤处理，改不干净也照常交付。',
  };
}

module.exports = { decide, ALL_RULES };
