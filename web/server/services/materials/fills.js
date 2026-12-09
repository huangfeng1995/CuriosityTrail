'use strict';

/**
 * 回填建议：agent 建议把内容写进作者自己的卡片（人物卡 / 设定 / 伏笔卡）。
 *
 * 三条底线：
 *   1. 不覆盖：只填空字段。目标字段已有内容时，建议直接作废，
 *      落库时再查一次，仍不为空就不写——作者写的字一个都不动。
 *   2. 不生效：未确认的建议不写卡片表，上下文装配拿不到它。
 *   3. 可丢弃：作者点丢弃就结束，不留痕迹。
 */

const crypto = require('crypto');
const { all, get, run } = require('../../database');
const memory = require('../memory/indexer');

/** 允许回填的目标与字段。字段为空表示「新建一条设定」。 */
const FIELDS_BY_KIND = {
  character: ['goal', 'identity'],
  setting: ['content'],
  foreshadow: ['content'],
};
const STATUS_VALUES = ['pending', 'confirmed', 'dismissed'];

const now = () => new Date().toISOString();

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 建议的对外形状。 */
function toFill(row) {
  return {
    id: row.id,
    workId: row.work_id,
    chapterId: row.chapter_id || '',
    targetKind: row.target_kind,
    targetId: row.target_id || '',
    field: row.field || '',
    title: row.title,
    value: row.value,
    category: row.category || '',
    confidence: row.confidence,
    provenance: row.provenance || '',
    sourceUrl: row.source_url || '',
    evidence: row.evidence || '',
    gap: row.gap || '',
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * 目标字段现在的状态。
 *
 * @returns {Promise<{title: string, current: string, exists: boolean}|null>}
 *   null 表示目标不存在（卡片被删了），不能提建议。
 */
async function targetState({ workId, targetKind, targetId, field }) {
  if (targetKind === 'character') {
    const row = await get(
      'SELECT id, name, goal, identity FROM characters WHERE id = ? AND work_id = ?',
      [targetId, workId]
    );
    if (!row) return null;
    return { title: text(row.name), current: text(row[field]), exists: true };
  }
  if (targetKind === 'foreshadow') {
    const row = await get(
      "SELECT id, title, content FROM plot_cards WHERE id = ? AND work_id = ? AND kind = 'foreshadow'",
      [targetId, workId]
    );
    if (!row) return null;
    return { title: text(row.title), current: text(row.content), exists: true };
  }
  if (targetKind === 'setting') {
    // 新建设定：没有目标卡片，字段视为空。
    if (!targetId) return { title: '', current: '', exists: true };
    const row = await get('SELECT id, name, content FROM settings WHERE id = ? AND work_id = ?', [
      targetId,
      workId,
    ]);
    if (!row) return null;
    return { title: text(row.name), current: text(row.content), exists: true };
  }
  return null;
}

/** 作品下待确认的建议：按「目标 + 字段」去重，避免同一个空字段堆一堆建议。 */
async function pendingFills({ userId, workId }) {
  const rows = await all(
    `SELECT * FROM card_fill_proposals
     WHERE user_id = ? AND work_id = ? AND status = 'pending'
     ORDER BY created_at ASC`,
    [userId, workId]
  );
  return rows;
}

/**
 * 落一批回填建议（全部待确认）。
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {string} [params.chapterId]
 * @param {Array} params.fills 已通过校验的建议
 * @returns {Promise<{created: Array, skipped: Array}>}
 */
async function createFillProposals({ userId, workId, chapterId = '', fills }) {
  const created = [];
  const skipped = [];
  if (!userId || !workId || !Array.isArray(fills) || !fills.length) {
    return { created, skipped };
  }

  const existing = await pendingFills({ userId, workId });
  const keys = new Set(
    existing.map((row) => `${row.target_kind}:${row.target_id}:${row.field}:${row.title}`)
  );

  for (const fill of fills) {
    const targetKind = text(fill.targetKind);
    const targetId = text(fill.targetId);
    const field = text(fill.field);
    const title = text(fill.title);
    const value = text(fill.value);

    if (!FIELDS_BY_KIND[targetKind]) {
      skipped.push({ title: title || '（空）', reason: '回填目标不合法' });
      continue;
    }
    if (field && !FIELDS_BY_KIND[targetKind].includes(field)) {
      skipped.push({ title: title || '（空）', reason: `不能回填「${field}」` });
      continue;
    }
    if (!title || !value) {
      skipped.push({ title: title || '（空）', reason: '缺少名称或内容' });
      continue;
    }
    if (targetKind !== 'setting' && !targetId) {
      skipped.push({ title, reason: '缺少目标卡片' });
      continue;
    }

    const key = `${targetKind}:${targetId}:${field}:${title}`;
    if (keys.has(key)) {
      skipped.push({ title, reason: '已经有一条待确认的建议' });
      continue;
    }

    const state = await targetState({ workId, targetKind, targetId, field });
    if (!state) {
      skipped.push({ title, reason: '目标卡片不存在' });
      continue;
    }
    if (state.current) {
      skipped.push({ title, reason: '这个字段已经有内容，不覆盖' });
      continue;
    }

    const id = crypto.randomUUID();
    const ts = now();
    await run(
      `INSERT INTO card_fill_proposals
         (id, user_id, work_id, chapter_id, target_kind, target_id, field, title, value,
          category, confidence, provenance, source_url, evidence, gap, status,
          created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [
        id,
        userId,
        workId,
        chapterId || null,
        targetKind,
        targetId,
        field,
        title,
        value,
        text(fill.category),
        text(fill.confidence) || 'inferable',
        text(fill.provenance),
        text(fill.sourceUrl),
        text(fill.evidence),
        text(fill.gap),
        ts,
        ts,
      ]
    );
    keys.add(key);
    created.push(
      toFill({
        id,
        work_id: workId,
        chapter_id: chapterId || null,
        target_kind: targetKind,
        target_id: targetId,
        field,
        title,
        value,
        category: text(fill.category),
        confidence: text(fill.confidence) || 'inferable',
        provenance: text(fill.provenance),
        source_url: text(fill.sourceUrl),
        evidence: text(fill.evidence),
        gap: text(fill.gap),
        status: 'pending',
        created_at: ts,
      })
    );
  }

  return { created, skipped };
}

/** 列出建议。 */
async function listFills({ userId, workId, status = 'pending' }) {
  if (!userId || !workId) return [];
  const rows = await all(
    `SELECT * FROM card_fill_proposals
     WHERE user_id = ? AND work_id = ? AND status = ?
     ORDER BY created_at ASC`,
    [userId, workId, status]
  );
  return rows.map(toFill);
}

/**
 * 确认一批建议：把内容写进空字段。
 *
 * 写入时再查一次字段是否仍为空：作者在确认之前自己填了，就不覆盖，
 * 这条建议按丢弃处理并如实报告。
 *
 * @returns {Promise<{confirmed: number, skipped: Array}>}
 */
async function confirmFills({ userId, ids }) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
  const skipped = [];
  if (!userId || !list.length) return { confirmed: 0, skipped };

  const placeholders = list.map(() => '?').join(',');
  const rows = await all(
    `SELECT * FROM card_fill_proposals WHERE id IN (${placeholders}) AND user_id = ?`,
    [...list, userId]
  );

  let confirmed = 0;
  for (const row of rows) {
    if (row.status !== 'pending') {
      skipped.push({ id: row.id, title: row.title, reason: '已经处理过' });
      continue;
    }

    const state = await targetState({
      workId: row.work_id,
      targetKind: row.target_kind,
      targetId: row.target_id,
      field: row.field,
    });
    const ts = now();
    let applied = false;
    let cardId = row.target_id || '';

    // 字段名要拼进 SQL，落库时虽然校验过，这里再挡一次，只认白名单里的字段。
    const fieldAllowed =
      row.target_kind === 'character' ? FIELDS_BY_KIND.character.includes(row.field) : true;

    if (!fieldAllowed) {
      skipped.push({ id: row.id, title: row.title, reason: '不能回填这个字段' });
    } else if (!state) {
      skipped.push({ id: row.id, title: row.title, reason: '目标卡片不存在' });
    } else if (state.current) {
      skipped.push({ id: row.id, title: row.title, reason: '这个字段已经有内容，不覆盖' });
    } else if (row.target_kind === 'character') {
      const result = await run(
        `UPDATE characters SET ${row.field} = ?, modified_at = ?
         WHERE id = ? AND work_id = ? AND (${row.field} IS NULL OR TRIM(${row.field}) = '')`,
        [row.value, ts, row.target_id, row.work_id]
      );
      applied = Boolean(result && result.changes);
    } else if (row.target_kind === 'foreshadow') {
      const result = await run(
        `UPDATE plot_cards SET content = ?, modified_at = ?
         WHERE id = ? AND work_id = ? AND kind = 'foreshadow'
           AND (content IS NULL OR TRIM(content) = '')`,
        [row.value, ts, row.target_id, row.work_id]
      );
      applied = Boolean(result && result.changes);
    } else if (row.target_id) {
      const result = await run(
        `UPDATE settings SET content = ?, modified_at = ?
         WHERE id = ? AND work_id = ? AND (content IS NULL OR TRIM(content) = '')`,
        [row.value, ts, row.target_id, row.work_id]
      );
      applied = Boolean(result && result.changes);
    } else {
      cardId = crypto.randomUUID();
      await run(
        `INSERT INTO settings
           (id, work_id, category, name, content, importance, created_at, modified_at)
         VALUES (?, ?, ?, ?, ?, 3, ?, ?)`,
        [cardId, row.work_id, row.category || '背景', row.title, row.value, ts, ts]
      );
      applied = true;
    }

    if (!applied) {
      if (!skipped.some((item) => item.id === row.id)) {
        skipped.push({ id: row.id, title: row.title, reason: '这次没写进去' });
      }
      await run("UPDATE card_fill_proposals SET status = 'dismissed', updated_at = ? WHERE id = ?", [
        ts,
        row.id,
      ]);
      continue;
    }

    await run(
      "UPDATE card_fill_proposals SET status = 'confirmed', updated_at = ? WHERE id = ?",
      [ts, row.id]
    );
    confirmed += 1;

    if (row.target_kind === 'character' || row.target_kind === 'setting') {
      memory.scheduleIndex({
        userId: row.user_id,
        workId: row.work_id,
        sourceType: row.target_kind,
        sourceId: cardId,
      });
    }
  }

  return { confirmed, skipped };
}

/** 丢弃一批建议。 */
async function dismissFills({ userId, ids }) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
  if (!userId || !list.length) return 0;
  const placeholders = list.map(() => '?').join(',');
  const result = await run(
    `UPDATE card_fill_proposals SET status = 'dismissed', updated_at = ?
     WHERE id IN (${placeholders}) AND user_id = ? AND status = 'pending'`,
    [now(), ...list, userId]
  );
  return (result && result.changes) || 0;
}

module.exports = {
  FIELDS_BY_KIND,
  STATUS_VALUES,
  toFill,
  targetState,
  pendingFills,
  createFillProposals,
  listFills,
  confirmFills,
  dismissFills,
};
