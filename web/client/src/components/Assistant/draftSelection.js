/**
 * 本章待定稿的挑选规则（纯函数）。
 *
 * 与组件分开：中间编辑器、右栏操作条、左栏标注面板都要回答同一个问题——
 * 「当前这一章该看哪一份待定稿」。规则只写一次，避免三处各挑一份。
 */

/** 这条消息的待定稿是否属于某一章。没有 chapterId 的旧消息按当前章处理。 */
export function draftBelongsTo(msg, chapterId) {
  if (!msg || !msg.staged) return false;
  if (!chapterId || !msg.chapterId) return true;
  return msg.chapterId === chapterId;
}

/**
 * 当前章该显示哪一份待定稿。
 *
 * 取最后一条带待定稿的消息：重新生成后作者要看的是新的一版，
 * 而不是上一轮已经处理过的那份。
 */
export function pickDraftMessage(messages, chapterId) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!msg || !msg.staged) continue;
    const paragraphs = msg.staged.paragraphs;
    if (!Array.isArray(paragraphs) || !paragraphs.length) continue;
    if (!draftBelongsTo(msg, chapterId)) continue;
    return msg;
  }
  return null;
}
