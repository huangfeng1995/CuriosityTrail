'use strict';

/**
 * Agent 决策记录。
 *
 * P0 阶段的用途只有一个：把「谁、在哪一步、依据什么、做了什么决定」
 * 留在库里，方便事后核对与调试。它不参与写作判断，也不改变任何行为。
 *
 * 写入必须永远不抛错：自审、规划这些主链路不能因为一条日志写失败而
 * 变成 5xx 或跳过正文交付。
 */

const crypto = require('crypto');
const { all, get, run } = require('../../database');

function safeJson(value) {
  try {
    return JSON.stringify(value === undefined ? null : value);
  } catch (err) {
    return JSON.stringify({ serializationError: String(err && err.message) });
  }
}

function parseJson(value, fallback) {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch (err) {
    return fallback;
  }
}

/**
 * 写一条决策记录。
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} [params.workId]
 * @param {string} [params.chapterId]
 * @param {string} params.stage      plan | quality | materials | inspiration | skeleton
 * @param {string} params.actor      gatekeeper | planner | ...
 * @param {string} params.step       具体步骤，如 self_review / chapter_words_plan
 * @param {Object} [params.basis]    依据：看到的事实、配置、计数
 * @param {Object} [params.decision] 决定：动作、轮次、结果
 * @param {string} [params.reason]   给作者/调试看的一句话
 * @param {string} [params.model]
 * @param {string} [params.thinking]
 * @param {number} [params.tokensIn]
 * @param {number} [params.tokensOut]
 * @param {number} [params.latencyMs]
 * @param {string} [params.dedupeKey] 稳定 key：同一工作/章节/步骤/决定只留一条
 * @returns {Promise<string>} 记录 id；写入失败时返回空串
 */
async function record({
  userId,
  workId = '',
  chapterId = '',
  stage,
  actor,
  step,
  basis = null,
  decision = null,
  reason = '',
  model = '',
  thinking = '',
  tokensIn = 0,
  tokensOut = 0,
  latencyMs = 0,
  dedupeKey = '',
} = {}) {
  if (!userId || !stage || !actor || !step) return '';
  const id = `dec_${crypto.randomUUID()}`;
  const now = new Date().toISOString();

  try {
    await run(
      `INSERT OR IGNORE INTO work_decisions
         (id, user_id, work_id, chapter_id, stage, actor, step,
          basis_json, decision_json, reason, model, thinking,
          tokens_in, tokens_out, latency_ms, dedupe_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        userId,
        workId,
        chapterId,
        stage,
        actor,
        step,
        safeJson(basis),
        safeJson(decision),
        String(reason || '').slice(0, 500),
        model || '',
        thinking || '',
        Number.isFinite(Number(tokensIn)) ? Number(tokensIn) : 0,
        Number.isFinite(Number(tokensOut)) ? Number(tokensOut) : 0,
        Number.isFinite(Number(latencyMs)) ? Number(latencyMs) : 0,
        dedupeKey || '',
        now,
      ]
    );
    return id;
  } catch (err) {
    // 日志失败不能影响主链路。只打一行到 stderr，方便排查。
    console.error('[decisions] 写决策记录失败（已忽略）:', err.message);
    return '';
  }
}

/**
 * 查询决策记录，按时间倒序。
 *
 * @param {{userId: string, workId?: string, chapterId?: string, stage?: string, limit?: number}} params
 * @returns {Promise<Array<Object>>}
 */
async function list({ userId, workId = '', chapterId = '', stage = '', limit = 50 } = {}) {
  if (!userId) return [];
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
  const where = ['user_id = ?'];
  const args = [userId];
  if (workId) {
    where.push('work_id = ?');
    args.push(workId);
  }
  if (chapterId) {
    where.push('chapter_id = ?');
    args.push(chapterId);
  }
  if (stage) {
    where.push('stage = ?');
    args.push(stage);
  }

  const rows = await all(
    `SELECT * FROM work_decisions
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ?`,
    [...args, safeLimit]
  );

  return rows.map((row) => ({
    id: row.id,
    workId: row.work_id,
    chapterId: row.chapter_id,
    stage: row.stage,
    actor: row.actor,
    step: row.step,
    basis: parseJson(row.basis_json, null),
    decision: parseJson(row.decision_json, null),
    reason: row.reason,
    model: row.model,
    thinking: row.thinking,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    latencyMs: row.latency_ms,
    disputedAt: row.disputed_at || '',
    disputeNote: row.dispute_note || '',
    createdAt: row.created_at,
  }));
}

/** 单条查询，主要给测试与调试接口用。 */
async function getById({ userId, id }) {
  if (!userId || !id) return null;
  const row = await get('SELECT * FROM work_decisions WHERE id = ? AND user_id = ?', [id, userId]);
  if (!row) return null;
  return (await list({ userId, workId: row.work_id, limit: 200 })).find(
    (item) => item.id === id
  ) || null;
}

/**
 * 作者标记「这条判断不对」。
 *
 * 只改这一条记录，不回溯改历史判断；同一作品后续同类判断由 agent
 * 在读取工作记录时自行参考，不在这一步静默改行为。
 */
async function dispute({ userId, id, note = '' } = {}) {
  if (!userId || !id) return null;
  const now = new Date().toISOString();
  const result = await run(
    `UPDATE work_decisions
        SET disputed_at = ?, dispute_note = ?
      WHERE id = ? AND user_id = ? AND disputed_at = ''`,
    [now, String(note || '').slice(0, 300), id, userId]
  );
  if (!result.changes) {
    const existing = await get('SELECT id FROM work_decisions WHERE id = ? AND user_id = ?', [
      id,
      userId,
    ]);
    if (!existing) return null;
  }
  return getById({ userId, id });
}

module.exports = {
  record,
  list,
  getById,
  dispute,
};
