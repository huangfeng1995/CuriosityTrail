/**
 * 左栏记忆面板的纯函数口径。
 *
 * 删除/剔除确认框要写清「删几条、长什么样」，失败提示要中文可读——
 * 这些文案规则以前散在组件里，没法单独验证，抽出来用 node --test 钉住。
 */

const PREVIEW_LEN = 20;
const PREVIEW_MAX = 3;

function textOf(item) {
  if (!item || typeof item !== 'object') return '';
  return String(item.text ?? item.preview ?? item.label ?? '').trim();
}

/**
 * 确认框摘要：条数 + 前 3 条各取前 20 字，多出的显示「等 N 条」。
 *
 * @param {Array} items 记忆条目或记忆块
 * @returns {{count: number, previews: string[], more: number, text: string}}
 */
export function summarizeDelete(items) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  const count = list.length;
  if (!count) return { count: 0, previews: [], more: 0, text: '' };

  const previews = list
    .slice(0, PREVIEW_MAX)
    .map((item) => textOf(item).slice(0, PREVIEW_LEN))
    .filter(Boolean);
  const more = Math.max(0, count - PREVIEW_MAX);

  return {
    count,
    previews,
    more,
    text: previews.join('；') + (more ? `；等 ${more} 条` : ''),
  };
}

/**
 * 统一错误文案。
 *
 * 新接口的错误体是 { error, code }，取中文 error；
 * 网络错误、老接口只有英文 message 时一律用兜底中文，不把 axios 的英文抛给作者。
 *
 * @param {unknown} err
 * @param {string} fallback
 * @returns {string}
 */
export function mapError(err, fallback = '操作失败，请稍后重试') {
  const message = err && err.response && err.response.data && err.response.data.error;
  if (typeof message === 'string' && message.trim()) return message.trim();
  return fallback;
}

/**
 * 可展示为「可删」的 AI 建议项。
 *
 * 保护名单由后端排除；前端再做一层确定性过滤：
 * 必须有 id 与文本、显式标了保护/不可删的不展示、同一 id 只出现一次。
 *
 * @param {Array} items
 * @returns {Array}
 */
export function filterSuggestible(items) {
  const seen = new Set();
  return (Array.isArray(items) ? items : []).filter((item) => {
    if (!item || !item.id) return false;
    if (item.protected || item.deletable === false) return false;
    if (!textOf(item)) return false;
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

/**
 * AI 建议弹窗的默认勾选。
 *
 * 删除必须经作者确认，默认一条都不勾；每次调用都返回新数组，
 * 避免上一次弹窗的选择残留到下一次。
 *
 * @returns {Array}
 */
export function defaultCheckedSuggestions() {
  return [];
}
