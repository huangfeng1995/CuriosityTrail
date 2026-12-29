/**
 * 待定稿落位规则（纯函数）。
 *
 * 正文预览、写入正文、以及「接受一处批注」时重建合并视图，必须用同一套
 * 落位规则；各算一份就会出现「气泡说在第 3 段、真正落笔却在末尾」。
 *
 * 三条规则从 applyDraftToBlocks 抽出：
 *   ① 空占位清理：整章只有一个空正文段时，不把占位段留在正文里；
 *   ② target 解析：先按块 id，再按 content.includes，最后退到末尾；
 *   ③ overwrite：作者选过整章覆盖时，旧块整批让位给新段落。
 */

function text(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

/** 空正文占位段：新建章节时自动补的那一段。 */
export function isBlankParagraphBlock(block) {
  return !!block && block.type === 'paragraph' && !text(block.content);
}

/** 整章只有空正文占位段（作者还没写东西）。 */
export function isPlaceholderChapter(blocks) {
  const list = Array.isArray(blocks) ? blocks : [];
  return list.length > 0 && list.every((block) => isBlankParagraphBlock(block));
}

/**
 * 计算出待定稿要接在哪些块后面。
 *
 * @returns {{base: Array, overwrite: boolean, placeholderOnly: boolean}}
 *   base 为落笔时保留的旧块；overwrite / placeholderOnly 时为空。
 */
export function resolveDraftBase(blocks, chapterMode = '') {
  const list = Array.isArray(blocks) ? blocks : [];
  const overwrite = chapterMode === 'overwrite';
  const placeholderOnly = isPlaceholderChapter(list);
  return {
    base: overwrite || placeholderOnly ? [] : list,
    overwrite,
    placeholderOnly,
  };
}

/**
 * target 解析：模型给的落点可能是块 id、块内一段文字，或为空。
 *
 * 找不到就退到末尾，不抛错——生成正文不该因为一个坏 target 整章不落。
 */
export function resolveDraftInsertIndex(base, action, target) {
  const list = Array.isArray(base) ? base : [];
  if (action !== 'insert') return list.length;
  const raw = text(target);
  if (!raw) return list.length;
  const byId = list.findIndex((block) => block && block.id === raw);
  if (byId >= 0) return byId + 1;
  const byText = list.findIndex((block) => block && text(block.content).includes(raw));
  return byText >= 0 ? byText + 1 : list.length;
}

/**
 * 待定稿在合并视图里的位置。
 *
 * insertAt 是相对 base 的下标；overwrite 时 base 为空、新段落从 0 开始。
 */
export function planDraftPlacement(blocks, action, target, chapterMode = '') {
  const { base, overwrite, placeholderOnly } = resolveDraftBase(blocks, chapterMode);
  return {
    base,
    overwrite,
    placeholderOnly,
    insertAt: resolveDraftInsertIndex(base, action, target),
    action: action || '',
    target: text(target),
  };
}
