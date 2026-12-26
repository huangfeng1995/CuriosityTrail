'use strict';

/**
 * 召回块排除台账。
 *
 * 与 memory_tombstones 是两套语义，不能混用：
 *   - 墓碑：作者删掉**台账条目**，禁止下一次抽取把同一内容写回（跨作品、按内容 hash）；
 *   - 排除：作者剔除 **AI 召回块**，禁止再次召回（按作品、按块 hash 或整来源，可撤销）。
 *
 * 三条硬规则：
 *   1. 剔除**不写墓碑**、不删块、不删向量——原块留着，作者才能撤销；
 *   2. 块粒度的键是 `content_hash`（重切块后块号会漂移，hash 不会），
 *      chunk_no 只存下来做展示；
 *   3. 整批插入走一个 SAVEPOINT：失败整批回滚，不留半状态。
 */

const crypto = require('crypto');
const { all, get, run } = require('../../database');
const tx = require('./transaction');

/** 允许被剔除的来源类型（与 memory_chunks 的 CHECK 一致）。 */
const SOURCE_TYPES = ['chapter', 'character', 'setting', 'conv_raw', 'conv_fact', 'conv_manual'];

/** 剔除粒度。 */
const SCOPES = ['chunk', 'source'];

/**
 * 读某作品下的全部排除行，构建召回过滤用的两个集合。
 *
 * source 粒度记 `类型:来源id`；chunk 粒度记 `类型:来源id:contentHash`。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @returns {Promise<{sourceExcluded: Set<string>, chunkExcluded: Set<string>, count: number}>}
 */
async function loadForRetrieve({ userId, workId }) {
  const rows = await all(
    `SELECT scope, source_type, source_id, content_hash
     FROM memory_exclusions
     WHERE user_id = ? AND work_id = ?`,
    [userId, workId]
  );

  const sourceExcluded = new Set();
  const chunkExcluded = new Set();
  for (const row of rows) {
    const base = `${row.source_type}:${row.source_id}`;
    if (row.scope === 'source') sourceExcluded.add(base);
    else chunkExcluded.add(`${base}:${row.content_hash}`);
  }
  return { sourceExcluded, chunkExcluded, count: rows.length };
}

/**
 * 按 (来源, 块号) 回查台账，拿权威的 content_hash。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {string} params.sourceType
 * @param {string} params.sourceId
 * @param {number} params.chunkNo
 * @returns {Promise<string>} 查不到返回空串
 */
async function ledgerContentHash({ userId, workId, sourceType, sourceId, chunkNo }) {
  const row = await get(
    `SELECT content_hash FROM memory_chunks
     WHERE user_id = ? AND work_id = ? AND source_type = ? AND source_id = ? AND chunk_no = ?`,
    [userId, workId, sourceType, sourceId, chunkNo]
  );
  return row ? String(row.content_hash || '') : '';
}

/**
 * 回查已经存在的排除行 id（唯一键见 idx_mem_excl_chunk / idx_mem_excl_source）。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.scope
 * @param {string} params.sourceType
 * @param {string} params.sourceId
 * @param {string} params.contentHash
 * @returns {Promise<string>} 查不到返回空串
 */
async function existingId({ userId, scope, sourceType, sourceId, contentHash }) {
  const row =
    scope === 'chunk'
      ? await get(
          `SELECT id FROM memory_exclusions
           WHERE user_id = ? AND source_type = ? AND source_id = ? AND content_hash = ?
             AND scope = 'chunk'`,
          [userId, sourceType, sourceId, contentHash]
        )
      : await get(
          `SELECT id FROM memory_exclusions
           WHERE user_id = ? AND source_type = ? AND source_id = ? AND scope = 'source'`,
          [userId, sourceType, sourceId]
        );
  return row ? String(row.id || '') : '';
}

/**
 * 批量写入排除行。
 *
 * 幂等：同一 (用户, 来源, hash) 重复提交只留一行，重复部分计入 already。
 * 块查不到时不报错，计入 missing——作者看到的列表可能已经过期。
 *
 * `ids` 与提交项一一对应：新写入的、**以及其他已存在的**排除行 id 都在里面。
 * 契约补充（交付对齐）：以前只回新写入的 id，already > 0 时前端拿不到 id，
 * 撤销按钮就没了；重复提交同一块是正常操作（比如刷新后再点一次剔除），
 * 必须能撤销，所以已存在行的 id 也要返回。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {Array<{sourceType: string, sourceId: string, chunkNo?: number, contentHash?: string, scope?: string}>} params.items
 * @param {string} [params.reason]
 * @returns {Promise<{excluded: number, already: number, missing: number, ids: string[]}>}
 */
async function add({ userId, workId, items, reason = '' }) {
  const list = Array.isArray(items) ? items : [];
  const result = { excluded: 0, already: 0, missing: 0, ids: [] };
  if (!userId || !workId || !list.length) return result;

  await tx.inTransaction(async () => {
    for (const raw of list) {
      const sourceType = String((raw && raw.sourceType) || '');
      const sourceId = String((raw && raw.sourceId) || '');
      const scope = (raw && raw.scope) || 'chunk';
      if (!SOURCE_TYPES.includes(sourceType) || !sourceId || !SCOPES.includes(scope)) {
        result.missing += 1;
        continue;
      }

      let contentHash = '';
      let chunkNo = -1;

      if (scope === 'chunk') {
        const hasChunkNo = Number.isInteger(raw && raw.chunkNo) && raw.chunkNo >= 0;
        let ledgerHash = '';
        if (hasChunkNo) {
          chunkNo = raw.chunkNo;
          ledgerHash = await ledgerContentHash({
            userId,
            workId,
            sourceType,
            sourceId,
            chunkNo,
          });
        }
        // 台账有这一块就以台账的 hash 为准；台账没有但调用方给了 hash（重切块后
        // 块号漂移的情况），按给的 hash 记；两者都没有才算 missing。
        contentHash = ledgerHash || String(raw.contentHash || '');
        if (!contentHash) {
          result.missing += 1;
          continue;
        }
      }

      const id = crypto.randomUUID();
      const inserted = await run(
        `INSERT OR IGNORE INTO memory_exclusions
           (id, user_id, work_id, scope, source_type, source_id, chunk_no, content_hash,
            reason, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?)`,
        [
          id,
          userId,
          workId,
          scope,
          sourceType,
          sourceId,
          chunkNo,
          contentHash,
          String(reason || '').slice(0, 200),
          new Date().toISOString(),
        ]
      );
      if (inserted.changes) {
        result.excluded += 1;
        result.ids.push(id);
      } else {
        result.already += 1;
        const existing = await existingId({ userId, scope, sourceType, sourceId, contentHash });
        if (existing && !result.ids.includes(existing)) result.ids.push(existing);
      }
    }
  });

  return result;
}

/**
 * 撤销一条剔除。只允许删本人的行。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.id
 * @returns {Promise<boolean>} 是否真的删掉了一行
 */
async function remove({ userId, id }) {
  if (!userId || !id) return false;
  const result = await run('DELETE FROM memory_exclusions WHERE id = ? AND user_id = ?', [
    id,
    userId,
  ]);
  return Boolean(result.changes);
}

/**
 * 来源删除时清掉挂在它上面的排除行。
 *
 * 不清的话排除表会随着来源删改一直涨——那些行已经没有任何块可挡了。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.sourceType
 * @param {string} params.sourceId
 * @returns {Promise<number>} 清掉的行数
 */
async function clearBySource({ userId, sourceType, sourceId }) {
  if (!userId || !sourceType || !sourceId) return 0;
  const result = await run(
    'DELETE FROM memory_exclusions WHERE user_id = ? AND source_type = ? AND source_id = ?',
    [userId, sourceType, sourceId]
  );
  return result.changes || 0;
}

/**
 * 批量清掉若干来源的排除行（孤儿清理用）。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.sourceType
 * @param {string[]} params.sourceIds
 * @returns {Promise<number>}
 */
async function clearBySources({ userId, sourceType, sourceIds }) {
  const list = Array.isArray(sourceIds) ? sourceIds.filter(Boolean) : [];
  if (!userId || !sourceType || !list.length) return 0;
  const result = await run(
    `DELETE FROM memory_exclusions
     WHERE user_id = ? AND source_type = ?
       AND source_id IN (${list.map(() => '?').join(',')})`,
    [userId, sourceType, ...list]
  );
  return result.changes || 0;
}

module.exports = {
  SOURCE_TYPES,
  SCOPES,
  loadForRetrieve,
  ledgerContentHash,
  add,
  remove,
  clearBySource,
  clearBySources,
};
