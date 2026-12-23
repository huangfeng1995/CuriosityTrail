'use strict';

/**
 * 跨章前情。
 *
 * 新章开写前，把上一章留下的东西摊到作者眼前：
 *   · 上一章摘要（推进了什么）
 *   · 未解线索（还没有收的悬念）
 *   · 在场人物
 *
 * 这三项来自上一章已经落库的 summary，不额外调模型。
 * 作者可以再补一句「改一句」，这句话落进 chapters.recap_note，
 * 生成请求装配上下文时作为硬前情带上——不是只显示不生效。
 */

const { get, run } = require('../../database');

/** 作者补的那一句上限：前情要短，不能变成第二份大纲。 */
const MAX_NOTE_CHARS = 300;

function text(value, max = 300) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function parseSummary(raw) {
  if (!raw) return null;
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

/**
 * 把上一章摘要拆成三条前情。
 *
 * 只输出有内容的条目：摘要缺字段时少给一条，不拿空串凑数，
 * 也不推测没写的东西。
 */
function recapItems(summary) {
  const items = [];
  if (!summary) return items;

  const progress = text(summary.progress, 200);
  if (progress) items.push({ key: 'summary', label: '上一章摘要', text: progress });

  const threads = text(summary.open_threads, 160);
  if (threads) items.push({ key: 'threads', label: '未解线索', text: threads });

  const characters = Array.isArray(summary.characters)
    ? summary.characters.map((name) => text(name, 20)).filter(Boolean)
    : [];
  if (characters.length) {
    items.push({ key: 'characters', label: '在场人物', text: characters.join('、') });
  }
  return items;
}

/** 当前这一章 + 归属校验。 */
async function loadChapter(userId, chapterId) {
  if (!userId || !chapterId) return null;
  return get(
    `SELECT c.id, c.work_id, c.seq, c.title, c.recap_note
       FROM chapters c
       JOIN works w ON w.id = c.work_id
      WHERE c.id = ? AND w.user_id = ?`,
    [chapterId, userId]
  );
}

/**
 * 读取一章的前情。
 *
 * @param {{userId: string, chapterId: string}} params
 * @returns {Promise<Object|null>} 章节不属于该用户时返回 null
 */
async function loadRecap({ userId, chapterId }) {
  const chapter = await loadChapter(userId, chapterId);
  if (!chapter) return null;

  const previous = await get(
    `SELECT id, seq, title, summary
       FROM chapters
      WHERE work_id = ? AND seq < ? AND summary IS NOT NULL AND summary != ''
      ORDER BY seq DESC
      LIMIT 1`,
    [chapter.work_id, chapter.seq]
  );

  const summary = previous ? parseSummary(previous.summary) : null;
  const items = recapItems(summary);
  const note = text(chapter.recap_note, MAX_NOTE_CHARS);

  return {
    chapterId: chapter.id,
    workId: chapter.work_id,
    previous: previous
      ? { id: previous.id, seq: previous.seq, title: previous.title }
      : null,
    hasSummary: Boolean(summary),
    items,
    note,
    // 「这次会参考 N 条」：三条结构化前情 + 作者补的那一句
    count: items.length + (note ? 1 : 0),
  };
}

/**
 * 保存作者改的那一句。
 *
 * 空串等于恢复原文摘要（不删摘要本身，只清掉这句覆盖）。
 *
 * @param {{userId: string, chapterId: string, note: string}} params
 * @returns {Promise<Object|null>} 章节不存在时返回 null
 */
async function saveNote({ userId, chapterId, note }) {
  const chapter = await loadChapter(userId, chapterId);
  if (!chapter) return null;

  await run('UPDATE chapters SET recap_note = ?, modified_at = ? WHERE id = ?', [
    text(note, MAX_NOTE_CHARS),
    new Date().toISOString(),
    chapterId,
  ]);
  return loadRecap({ userId, chapterId });
}

module.exports = {
  MAX_NOTE_CHARS,
  recapItems,
  loadRecap,
  saveNote,
};
