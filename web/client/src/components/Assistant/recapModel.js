/**
 * 跨章前情：界面用的纯函数。
 *
 * 计数口径只有一份：结构化前情（摘要/未解/人物）+ 作者改的那一句。
 * 编辑区与右栏「这次会参考 N 条」都从这里取，避免两处数字对不上。
 */

/** 「这次会参考 N 条」。 */
export function recapCount(recap) {
  if (!recap) return 0;
  const items = Array.isArray(recap.items) ? recap.items : [];
  return items.length + (String(recap.note || '').trim() ? 1 : 0);
}

/** 展开后的完整清单：结构化三条 + 作者改的那一句。 */
export function recapReferenceItems(recap) {
  if (!recap) return [];
  const items = Array.isArray(recap.items) ? recap.items.slice() : [];
  const note = String(recap.note || '').trim();
  if (note) items.push({ key: 'note', label: '你改的那句', text: note });
  return items;
}

/** 编辑框占位：有上一章摘要时给个可照着改的样子。 */
export function recapPlaceholder(recap) {
  const first = recap && Array.isArray(recap.items) ? recap.items[0] : null;
  if (first && first.text) return `例：${String(first.text).slice(0, 24)}…`;
  return '可补一句前情，开写时会随请求带上';
}

/** 来源行：来自第几章。 */
export function recapSourceLabel(recap) {
  const previous = recap && recap.previous;
  if (!previous) return '';
  return `来自第 ${previous.seq} 章${previous.title ? `《${previous.title}》` : ''}`;
}
