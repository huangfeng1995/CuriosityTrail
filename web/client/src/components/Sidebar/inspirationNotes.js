/**
 * 灵感便签的分组与排序（纯函数）。
 *
 * 左栏「灵感」只放已保存的便签：按章归档，置顶的排在每组最前。
 * 没有章节的便签归到「未分章」——它只属于这部作品，不属于任何一章。
 */

/** 置顶优先，其次按创建时间倒序。 */
export function sortNotes(notes) {
  return [...(notes || [])].sort((a, b) => {
    const pinned = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
    if (pinned) return pinned;
    return String(b.created_at || '').localeCompare(String(a.created_at || ''));
  });
}

/**
 * @param {Array} items 灵感列表（GET /api/inspirations 的返回）
 * @param {Array} chapters 作品章节（按 seq 排序）
 * @returns {Array<{key: string, title: string, notes: Array}>}
 */
export function groupNotes(items, chapters = []) {
  const list = Array.isArray(items) ? items : [];
  const chapterIds = new Set((chapters || []).map((chapter) => chapter.id));

  const byChapter = new Map();
  const loose = [];
  for (const item of list) {
    if (!item) continue;
    if (item.chapter_id && chapterIds.has(item.chapter_id)) {
      const bucket = byChapter.get(item.chapter_id) || [];
      bucket.push(item);
      byChapter.set(item.chapter_id, bucket);
    } else if (!item.chapter_id) {
      loose.push(item);
    }
    // 章节已被删除的便签不再显示：它属于已经不存在的章，不能串到别的章里。
  }

  const groups = [];
  for (const chapter of chapters || []) {
    const notes = byChapter.get(chapter.id);
    if (!notes || !notes.length) continue;
    groups.push({
      key: chapter.id,
      title: `第 ${chapter.seq} 章·${chapter.title}`,
      notes: sortNotes(notes),
    });
  }
  if (loose.length) {
    groups.push({ key: '__work__', title: '未分章', notes: sortNotes(loose) });
  }
  return groups;
}
