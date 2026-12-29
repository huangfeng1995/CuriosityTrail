'use strict';

/**
 * 「帮我找出明显没用的记忆」——只读建议。
 *
 * 两条硬规则：
 *   1. **只读**：这个接口一行都不写库。作者看到建议、自己勾选、再走删除/剔除接口。
 *   2. **候选只由规则产出**：模型即使接入，也只能对候选排序与润色理由，
 *      不能凭空新增一条要删的记忆。模型不可用时纯规则照常返回。
 *
 * 保护名单（永不进入建议，见需求 §4.2 / 决策 D3）：
 *   - origin='manual' 或存在 manual 来源；
 *   - updated_at 在 7 天内（刚写过的东西不能建议删）；
 *   - source_id === 当前章（正在用的章）；
 *   - scope='general' 且 status='active'（常驻偏好不碰）。
 *
 * 候选规则：
 *   note：status='invalid'；来源已不存在；同作品内容完全重复；
 *   chunk：来源已不存在的孤儿块；同一来源下内容完全重复的块。
 */

const { all } = require('../../database');
const notes = require('./notes');
const sources = require('./sources');

/** 保护期：7 天。 */
const PROTECT_DAYS = 7;

const SEVEN_DAYS_MS = PROTECT_DAYS * 24 * 60 * 60 * 1000;

/**
 * 是否在保护期内。
 *
 * 时间都是 ISO 字符串（UTC），可以直接按字典序比较。
 *
 * @param {string} timestamp
 * @param {string} since
 * @returns {boolean}
 */
function withinProtectWindow(timestamp, since) {
  return String(timestamp || '') >= since;
}

/**
 * 块级建议的定位字段。
 *
 * 契约补充（交付对齐）：块级建议必须带块定位，前端才能直接按块剔除。
 *   - 平铺的 sourceType/sourceId/chunkNo/contentHash 与 SSE `memory` 事件的
 *     引用字段同名同义，作者在右栏剔除、在建议弹窗剔除走同一套参数；
 *   - 同时保留 `ref` 包一层：左栏面板已按 `item.ref` 取值，两条形状并存，
 *     不改现有前端代码。
 *
 * @param {{source_type: string, source_id: string, chunk_no: number, content_hash: string}} row
 * @returns {{sourceType: string, sourceId: string, chunkNo: number, contentHash: string, ref: object}}
 */
function locator(row) {
  const sourceType = row.source_type;
  const sourceId = row.source_id;
  const chunkNo = row.chunk_no;
  const contentHash = String(row.content_hash || '');
  return {
    sourceType,
    sourceId,
    chunkNo,
    contentHash,
    ref: { sourceType, sourceId, chunkNo, contentHash },
  };
}

/**
 * 生成建议。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {string} [params.chapterId] 当前章——它上面的记忆不参与建议
 * @param {number} [params.now] 当前时间戳（测试可注入）
 * @returns {Promise<Array<{kind: string, id: string, text: string, scope: string, reason: string, confidence: string, ref?: object}>>}
 */
async function suggestCleanup({ userId, workId, chapterId = '', now = Date.now() }) {
  const since = new Date(now - SEVEN_DAYS_MS).toISOString();
  const result = [];

  // ---- 台账 ----
  const manualProv = new Set(
    (
      await all(
        `SELECT DISTINCT memory_id FROM memory_provenance
         WHERE user_id = ? AND origin = 'manual'`,
        [userId]
      )
    ).map((row) => row.memory_id)
  );

  const memoryRows = await all(
    `SELECT * FROM memories WHERE user_id = ? AND work_id = ? ORDER BY created_at, id`,
    [userId, workId]
  );

  const seenHash = new Set();
  for (const row of memoryRows) {
    if (row.origin === 'manual') continue;
    if (manualProv.has(row.id)) continue;
    if (withinProtectWindow(row.updated_at, since)) continue;
    if (chapterId && row.source_id === chapterId) continue;
    if (row.scope === 'general' && row.status === 'active') continue;

    const duplicated = seenHash.has(row.content_hash);
    seenHash.add(row.content_hash);

    if (row.status === 'invalid') {
      result.push({
        kind: 'note',
        id: row.id,
        text: String(row.text || '').slice(0, 200),
        scope: row.scope,
        reason: '来源已失效，已不再参与生成',
        confidence: 'high',
      });
      continue;
    }

    if (row.source_type) {
      const alive = await notes.sourceExists({
        userId,
        workId,
        sourceType: row.source_type,
        sourceId: row.source_id,
      });
      if (!alive) {
        result.push({
          kind: 'note',
          id: row.id,
          text: String(row.text || '').slice(0, 200),
          scope: row.scope,
          reason: '来源已经不存在',
          confidence: 'high',
        });
        continue;
      }
    }

    if (duplicated) {
      result.push({
        kind: 'note',
        id: row.id,
        text: String(row.text || '').slice(0, 200),
        scope: row.scope,
        reason: '与另一条记忆内容完全相同',
        confidence: 'medium',
      });
    }
  }

  // ---- 召回块 ----
  const chunkRows = await all(
    `SELECT id, source_type, source_id, chunk_no, content_hash, content, updated_at
     FROM memory_chunks
     WHERE user_id = ? AND work_id = ? AND status = 'indexed'
     ORDER BY source_type, source_id, chunk_no`,
    [userId, workId]
  );
  if (chunkRows.length) {
    const existing = await sources.existingSourceKeys({
      userId,
      workId,
      refs: chunkRows.map((row) => ({ sourceType: row.source_type, sourceId: row.source_id })),
    });

    const seenChunk = new Set();
    for (const row of chunkRows) {
      if (chapterId && row.source_type === 'chapter' && row.source_id === chapterId) continue;
      if (withinProtectWindow(row.updated_at, since)) continue;

      const sourceKey = `${row.source_type}:${row.source_id}`;
      if (!existing.has(sourceKey)) {
        result.push({
          kind: 'chunk',
          id: `${row.source_type}:${row.source_id}:${row.chunk_no}`,
          text: String(row.content || '').slice(0, 200),
          scope: row.source_type,
          reason: '来源已经不存在（孤儿块）',
          confidence: 'high',
          ...locator(row),
        });
        continue;
      }

      const dupKey = `${sourceKey}:${row.content_hash}`;
      if (seenChunk.has(dupKey)) {
        result.push({
          kind: 'chunk',
          id: `${row.source_type}:${row.source_id}:${row.chunk_no}`,
          text: String(row.content || '').slice(0, 200),
          scope: row.source_type,
          reason: '同一来源下内容完全重复的块',
          confidence: 'medium',
          ...locator(row),
        });
      } else {
        seenChunk.add(dupKey);
      }
    }
  }

  return result;
}

module.exports = {
  PROTECT_DAYS,
  withinProtectWindow,
  suggestCleanup,
};
