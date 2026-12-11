'use strict';

/**
 * 渐进收编的回滚开关。
 *
 * 默认走新逻辑；部署时设 `POLICY_MODE=legacy` 即可退回收编前的行为：
 *   - 不按 target_words 推导单章字数；
 *   - 不在审稿意见里追加 agent 决策说明。
 *
 * 读环境变量而不是读数据库，是为了让回滚不依赖一次重启之外的任何操作。
 * 每次调用都重新读，测试可以直接改 process.env。
 */

function mode() {
  return String(process.env.POLICY_MODE || '').trim().toLowerCase() === 'legacy'
    ? 'legacy'
    : 'new';
}

function isLegacy() {
  return mode() === 'legacy';
}

module.exports = {
  mode,
  isLegacy,
};
