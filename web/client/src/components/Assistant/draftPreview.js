/**
 * 待定稿全屏预览：展示口径。
 *
 * 全屏预览要读得完一整章，底部按钮得写清「写入几段」，
 * 右侧还要交代「取消了几段」。这些数字必须和落块规则用同一份数据算，
 * 否则会出现「勾了 5 段、按钮写 4 段、正文落了 3 段」这种对不上的情况。
 *
 * 纯函数，不碰 React、不碰 store。
 */

import { draftStats } from './draftParagraphs.js';

/**
 * 全屏预览的统计口径。
 *
 * @param {Object} draft 待定稿
 * @returns {{total:number, accepted:number, rejected:number, chars:number}}
 */
export function previewSummary(draft) {
  const stats = draftStats(draft);
  return {
    total: stats.total,
    accepted: stats.accepted,
    rejected: stats.total - stats.accepted,
    chars: stats.chars,
  };
}

/**
 * 底部主按钮文案。
 *
 * 一段都没勾时不能显示「写入 0 段」：按钮要说明为什么按不了。
 */
export function writeLabel(summary) {
  const accepted = summary && Number(summary.accepted) ? summary.accepted : 0;
  return accepted ? `写入 ${accepted} 段` : '至少勾选一段';
}
