'use strict';

/**
 * 记忆来源的正文装配。
 *
 * 一个"记忆来源"就是一类可以被召回的东西：章节正文、人物卡、设定卡、
 * 对话消息。它们的原始存储格式各不相同（JSON 块结构 / 散字段 / 纯文本），
 * 这里统一转成"一段可以直接切块的纯文本"。
 *
 * 人物卡与设定卡沿用 [context.js](../context.js) 的渲染函数——
 * 同一份档案在提示词里和在记忆库里必须是同一副样子，
 * 否则 AI 召回的"林昭"和它看到的"林昭"会对不上。
 */

const { all, get } = require('../../database');
const { formatCharacter, formatSetting, parseBlocks } = require('../context');

/** 对话类来源：校验要经会话回到作品。 */
const CONV_TYPES = new Set(['conv_raw', 'conv_fact', 'conv_manual']);

/**
 * 章节正文：优先用 blocks 拼（它是权威数据），缺失时退回 content。
 *
 * @param {object} chapter
 * @returns {string}
 */
function chapterText(chapter) {
  if (!chapter) return '';
  const blocks = parseBlocks(chapter.blocks);
  const full = blocks
    .filter((b) => b && b.content)
    .map((b) => b.content)
    .join('\n\n');
  return full || chapter.content || '';
}

/**
 * 章节的块结构（切块时要认 scene_break 与 dialogue）。
 *
 * @param {object} chapter
 * @returns {Array}
 */
function chapterBlocks(chapter) {
  if (!chapter) return [];
  const blocks = parseBlocks(chapter.blocks);
  return blocks.length ? blocks : [];
}

/**
 * 人物卡文本。
 *
 * @param {object} character
 * @returns {string}
 */
function characterText(character) {
  if (!character) return '';
  return formatCharacter(character);
}

/**
 * 设定卡文本。
 *
 * @param {object} setting
 * @returns {string}
 */
function settingText(setting) {
  if (!setting) return '';
  return formatSetting(setting);
}

/**
 * 对话消息文本（原始层）。
 *
 * 用户消息与 AI 回复拼在一起——AI 回复常常是在回应用户，
 * 拆开存会让语义断掉。
 *
 * @param {object} message
 * @returns {string}
 */
function messageText(message) {
  if (!message) return '';
  return message.content || '';
}

/**
 * 按来源类型取正文。
 *
 * @param {object} params
 * @param {string} params.sourceType
 * @param {object} params.row 对应的数据库行
 * @returns {string}
 */
function sourceText({ sourceType, row }) {
  switch (sourceType) {
    case 'chapter':
      return chapterText(row);
    case 'character':
      return characterText(row);
    case 'setting':
      return settingText(row);
    case 'conv_raw':
    case 'conv_fact':
    case 'conv_manual':
      return messageText(row);
    default:
      return '';
  }
}

/**
 * 取一条章节（含归属校验）。
 *
 * @param {string} chapterId
 * @param {string} userId
 * @returns {Promise<object|null>}
 */
function findChapter(chapterId, userId) {
  return get(
    `SELECT c.* FROM chapters c
     JOIN works w ON w.id = c.work_id
     WHERE c.id = ? AND w.user_id = ?`,
    [chapterId, userId]
  );
}

/**
 * 取一条人物卡（含归属校验）。
 */
function findCharacter(characterId, userId) {
  return get(
    `SELECT ch.* FROM characters ch
     JOIN works w ON w.id = ch.work_id
     WHERE ch.id = ? AND w.user_id = ?`,
    [characterId, userId]
  );
}

/**
 * 取一条设定卡（含归属校验）。
 */
function findSetting(settingId, userId) {
  return get(
    `SELECT s.* FROM settings s
     JOIN works w ON w.id = s.work_id
     WHERE s.id = ? AND w.user_id = ?`,
    [settingId, userId]
  );
}

/**
 * 取一条消息（含归属校验）。
 */
function findMessage(messageId, userId) {
  return get(
    `SELECT m.*, c.work_id AS work_id, c.user_id AS user_id
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE m.id = ? AND c.user_id = ?`,
    [messageId, userId]
  );
}

/**
 * 批量校验来源是否还活着。
 *
 * 召回侧要挡两件事：sidecar 里的孤儿向量（台账没有这块），
 * 以及台账里还在、但来源已经被删掉的块（历史孤儿）。
 * 候选最多几十条，逐条查会打出几十次查询，所以这里按来源类型分组，
 * 一组一次 IN 查询。体检脚本与孤儿清理复用同一套口径，
 * 避免「召回认为活着、清理认为死了」这种两处判断不一致。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} [params.workId] 传了就同时校验作品归属
 * @param {Array<{sourceType: string, sourceId: string}>} params.refs
 * @returns {Promise<Set<string>>} 存在的 `类型:来源id` 键
 */
async function existingSourceKeys({ userId, workId = '', refs = [] }) {
  const existing = new Set();
  if (!userId) return existing;

  const byType = new Map();
  for (const ref of refs) {
    const type = String((ref && ref.sourceType) || '');
    const id = String((ref && ref.sourceId) || '');
    if (!id) continue;
    if (!byType.has(type)) byType.set(type, new Set());
    byType.get(type).add(id);
  }
  if (!byType.size) return existing;

  const placeholders = (ids) => ids.map(() => '?').join(',');
  const workClause = workId ? ' AND work_id = ?' : '';
  const baseParams = workId ? [userId, workId] : [userId];

  const chapterIds = [...(byType.get('chapter') || [])];
  if (chapterIds.length) {
    const rows = await all(
      `SELECT c.id FROM chapters c
       JOIN works w ON w.id = c.work_id
       WHERE w.user_id = ?${workClause ? ' AND c.work_id = ?' : ''}
         AND COALESCE(TRIM(c.content), '') <> ''
         AND c.id IN (${placeholders(chapterIds)})`,
      [...baseParams, ...chapterIds]
    );
    for (const row of rows) existing.add(`chapter:${row.id}`);
  }

  const characterIds = [...(byType.get('character') || [])];
  if (characterIds.length) {
    const rows = await all(
      `SELECT ch.id FROM characters ch
       JOIN works w ON w.id = ch.work_id
       WHERE w.user_id = ?${workClause ? ' AND ch.work_id = ?' : ''}
         AND ch.id IN (${placeholders(characterIds)})`,
      [...baseParams, ...characterIds]
    );
    for (const row of rows) existing.add(`character:${row.id}`);
  }

  const settingIds = [...(byType.get('setting') || [])];
  if (settingIds.length) {
    const rows = await all(
      `SELECT s.id FROM settings s
       JOIN works w ON w.id = s.work_id
       WHERE w.user_id = ?${workClause ? ' AND s.work_id = ?' : ''}
         AND s.id IN (${placeholders(settingIds)})`,
      [...baseParams, ...settingIds]
    );
    for (const row of rows) existing.add(`setting:${row.id}`);
  }

  const messageIds = [];
  const convTypes = [];
  for (const type of byType.keys()) {
    if (!CONV_TYPES.has(type)) continue;
    convTypes.push(type);
    for (const id of byType.get(type)) messageIds.push(id);
  }
  if (messageIds.length) {
    const rows = await all(
      `SELECT m.id FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE c.user_id = ?${workId ? ' AND c.work_id = ?' : ''}
         AND m.id IN (${placeholders(messageIds)})`,
      [...baseParams, ...messageIds]
    );
    const alive = new Set(rows.map((row) => row.id));
    for (const type of convTypes) {
      for (const id of byType.get(type)) {
        if (alive.has(id)) existing.add(`${type}:${id}`);
      }
    }
  }

  return existing;
}

module.exports = {
  chapterText,
  chapterBlocks,
  characterText,
  settingText,
  messageText,
  sourceText,
  findChapter,
  findCharacter,
  findSetting,
  findMessage,
  existingSourceKeys,
};
