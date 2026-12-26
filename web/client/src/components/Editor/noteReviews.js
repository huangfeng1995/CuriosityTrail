/**
 * 「拒绝 / 已解决 / 恢复为未处理」的本地处理记录。
 *
 * 服务端 finding_reviews 目前只认 ignored / appealed（见 web/server/routes/ai.js
 * 的 FINDING_VERDICTS），拒绝与已解决只能先在本地落一份；等后端补上 verdict
 * 之后，这里写的状态与服务端回放的 review 走同一套合并优先级，不用改界面。
 *
 * 键用「服务端消息 id（没有时用本地 id） + 意见 id」：
 * 刷新后消息的本地 id 会换成服务端 id，用 noteId 当键会把记录全丢掉。
 */

const STORAGE_KEY = 'ct:note-reviews';

/** 本地处理状态；open 表示作者把已处理的条目恢复成未处理。 */
export const LOCAL_REVIEW_STATUS = {
  OPEN: 'open',
  REJECTED: 'rejected',
  RESOLVED: 'resolved',
  IGNORED: 'ignored',
};

function storage() {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  return window.localStorage;
}

/** 一条批注的稳定键：刷新前后不变。 */
export function reviewKeyOf({ serverMessageId, messageId, id } = {}) {
  const message = String(serverMessageId || messageId || '');
  const finding = String(id || '');
  if (!message || !finding) return '';
  return `${message}:${finding}`;
}

function readStore() {
  const box = storage();
  if (!box) return {};
  try {
    const raw = JSON.parse(box.getItem(STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    return {};
  }
}

function writeStore(store) {
  const box = storage();
  if (!box) return;
  try {
    box.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    /* 存不下只丢「刷新后还在」，不影响本次会话 */
  }
}

function notify(chapterId) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new CustomEvent('ct:note-reviews-changed', { detail: { chapterId } }));
}

/** 某一章的本地处理记录：{ [稳定键]: { status, reason, at } }。 */
export function readChapterReviews(chapterId) {
  if (!chapterId) return {};
  const store = readStore();
  const map = store[String(chapterId)];
  return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
}

/** 记一条处理结果（拒绝 / 已解决 / 已忽略 / 恢复未处理）。 */
export function writeChapterReview(chapterId, key, patch = {}) {
  if (!chapterId || !key) return {};
  const store = readStore();
  const map = { ...readChapterReviews(chapterId) };
  map[key] = { ...(map[key] || {}), ...patch, at: Date.now() };
  store[String(chapterId)] = map;
  writeStore(store);
  notify(chapterId);
  return map;
}

/** 去掉一条本地记录（连恢复状态也清掉，彻底回到服务端口径）。 */
export function clearChapterReview(chapterId, key) {
  if (!chapterId || !key) return {};
  const store = readStore();
  const map = { ...readChapterReviews(chapterId) };
  if (!Object.prototype.hasOwnProperty.call(map, key)) return map;
  delete map[key];
  store[String(chapterId)] = map;
  writeStore(store);
  notify(chapterId);
  return map;
}

/**
 * 恢复为未处理。
 *
 * 服务端没有「取消忽略」的接口，所以显式写一个 open：它排在
 * payload.handled / review.verdict 之前，刷新后也不会又变成已处理。
 */
export function restoreChapterReview(chapterId, key) {
  return writeChapterReview(chapterId, key, {
    status: LOCAL_REVIEW_STATUS.OPEN,
    reason: '',
    error: '',
    // 恢复成未处理时，连同「已替换」的定位信息一起清掉：
    // 留着旧 afterText 会让正文以为这一处还处在已改状态。
    beforeText: '',
    afterText: '',
    blockId: '',
    paragraphId: '',
  });
}
