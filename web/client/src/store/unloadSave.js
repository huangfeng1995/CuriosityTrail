/**
 * 页面关闭 / 刷新前的最后一次保存。
 *
 * 浏览器卸载时不保证普通请求能发完，常见做法是 sendBeacon；但它只能发 POST，
 * 而章节保存接口只认 PUT（POST /api/chapters/:id → 404）。
 * 于是这条兜底从 v1.4 起一直是空转：打完字 800ms 内刷新，最后一句会丢。
 *
 * 这里改用 fetch(..., { keepalive: true })：沿用同一套 PUT 语义与 Cookie 鉴权，
 * 页面卸载后浏览器仍会把请求发完。保持纯函数，便于单测锁住「必须是 PUT」。
 *
 * @param {string} chapterId 章节 id
 * @param {Array} blocks 要落库的整章块
 * @param {Function} [fetcher] 注入的 fetch（单测用）
 * @returns {Promise|null} 请求的 Promise；参数不合法或没有 fetch 时返回 null
 */
export function putKeepalive(chapterId, blocks, fetcher) {
  if (!chapterId || !Array.isArray(blocks)) return null;
  const send = fetcher || (typeof fetch === 'function' ? fetch : null);
  if (!send) return null;
  try {
    return send(`/api/chapters/${chapterId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({ blocks }),
      keepalive: true,
    });
  } catch (e) {
    return null;
  }
}

/**
 * 卸载兜底专用：发完就忘，不关心结果。
 *
 * 卸载过程中失败没有地方提示，也不能让它变成未处理的 rejection。
 *
 * @returns {boolean} 是否真的发出了请求
 */
export function putOnUnload(chapterId, blocks, fetcher) {
  const pending = putKeepalive(chapterId, blocks, fetcher);
  if (!pending) return false;
  if (typeof pending.catch === 'function') pending.catch(() => {});
  return true;
}
