'use strict';

/**
 * 左栏「AI 自动记忆（本作品）」的块列表。
 *
 * 作者投诉的 "conv_raw / conv_fact 明明删过却还在被引用"，靠台账列表解决不了——
 * 台账里根本没有这些块。所以这里直接列 memory_chunks：
 * 只列 status='indexed' 的块（没索引成功的块召回不到，列出来只会误导），
 * 按来源分组、50 条一页、preview 截 200 字。
 *
 * 与排除表左连：已剔除的块标 excluded 并给 exclusionId，
 * includeExcluded=false（默认）时直接过滤掉，所以「剔除」按钮点完列表里就没了。
 */

const { all, get } = require('../../database');
const retriever = require('./retriever');
const sources = require('./sources');

/** 一页多少条。 */
const PAGE_SIZE = 50;

/** limit 上限。 */
const MAX_LIMIT = 100;

/** 列表里每条预览的字数。 */
const PREVIEW_CHARS = 200;

/** 允许筛选的来源类型。 */
const SOURCE_TYPES = ['chapter', 'character', 'setting', 'conv_raw', 'conv_fact', 'conv_manual'];

/**
 * 解析 limit。非数字/非正数回落到默认值，超过上限按上限。
 *
 * @param {*} raw
 * @returns {number}
 */
function normalizeLimit(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return PAGE_SIZE;
  return Math.min(MAX_LIMIT, Math.floor(value));
}

/**
 * 解析 offset。
 *
 * @param {*} raw
 * @returns {number}
 */
function normalizeOffset(raw) {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * 某一块对应的排除行子查询。
 *
 * 来源粒度（scope='source'）挡住整个来源，块粒度按 content_hash 挡。
 * 两个 partial unique index 保证同一块最多命中一行。
 */
const EXCLUSION_MATCH = `e.user_id = c.user_id AND e.work_id = c.work_id
  AND e.source_type = c.source_type AND e.source_id = c.source_id
  AND (e.scope = 'source' OR (e.scope = 'chunk' AND e.content_hash = c.content_hash))`;

/**
 * 列某作品的召回块。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {number} [params.limit]
 * @param {number} [params.offset]
 * @param {string} [params.sourceType]
 * @param {boolean} [params.includeExcluded]
 * @returns {Promise<{total: number, limit: number, offset: number, items: Array}>}
 */
async function listChunks({
  userId,
  workId,
  limit,
  offset,
  sourceType = '',
  includeExcluded = false,
}) {
  const pageSize = normalizeLimit(limit);
  const pageOffset = normalizeOffset(offset);

  const conditions = ["c.user_id = ?", 'c.work_id = ?', "c.status = 'indexed'"];
  const params = [userId, workId];

  if (SOURCE_TYPES.includes(sourceType)) {
    conditions.push('c.source_type = ?');
    params.push(sourceType);
  }
  if (!includeExcluded) {
    conditions.push(
      `NOT EXISTS (SELECT 1 FROM memory_exclusions e WHERE ${EXCLUSION_MATCH})`
    );
  }
  const where = conditions.join(' AND ');

  const totalRow = await get(
    `SELECT COUNT(*) AS n FROM memory_chunks c WHERE ${where}`,
    params
  );

  const rows = await all(
    `SELECT c.*,
        (SELECT e.id FROM memory_exclusions e
         WHERE ${EXCLUSION_MATCH}
         ORDER BY CASE e.scope WHEN 'source' THEN 0 ELSE 1 END
         LIMIT 1) AS exclusion_id
     FROM memory_chunks c
     WHERE ${where}
     ORDER BY c.source_type, c.source_id, c.chunk_no
     LIMIT ? OFFSET ?`,
    [...params, pageSize, pageOffset]
  );

  // 标签复用召回侧的同一套口径：作者在右栏看到「第 3 章·雨夜」，
  // 左栏列表里必须是同一个名字，否则他没法确认自己删的是同一条。
  const refs = rows.map((row) => ({
    sourceType: row.source_type,
    sourceId: row.source_id,
    messageId: row.source_type.startsWith('conv_') ? row.source_id : null,
  }));
  const labeled = await retriever.labelRefs(userId, refs);

  const existing = await sources.existingSourceKeys({ userId, workId, refs });

  const items = rows.map((row, index) => {
    const key = `${row.source_type}:${row.source_id}`;
    return {
      kind: 'chunk',
      // 仅展示用，不是主键——前端不得解析它
      id: `${row.source_type}:${row.source_id}:${row.chunk_no}`,
      ref: {
        sourceType: row.source_type,
        sourceId: row.source_id,
        chunkNo: row.chunk_no,
        contentHash: row.content_hash,
      },
      label: (labeled[index] && labeled[index].label) || '',
      preview: String(row.content || '').slice(0, PREVIEW_CHARS),
      status: row.status,
      excluded: Boolean(row.exclusion_id),
      exclusionId: row.exclusion_id || '',
      orphan: !existing.has(key),
    };
  });

  return {
    total: totalRow ? totalRow.n : 0,
    limit: pageSize,
    offset: pageOffset,
    items,
  };
}

module.exports = {
  PAGE_SIZE,
  MAX_LIMIT,
  PREVIEW_CHARS,
  SOURCE_TYPES,
  normalizeLimit,
  normalizeOffset,
  listChunks,
};
