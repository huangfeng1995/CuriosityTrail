'use strict';

/**
 * 整章起稿的中断进度。
 *
 * 只做一件事：把「这一章写到哪了」落到 SQLite，让刷新页面或断线之后
 * 还能接着写。数据本身是过程快照，不是作品数据：
 *   - 一章一行（chapter_id 主键），每写完一组覆盖一次；
 *   - 正常交付或作者丢弃时删行，库里不留垃圾；
 *   - 不启动任何后台任务，也不在服务重启后自动续跑——
 *     是否继续由作者在写作台点。
 *
 * 不调用模型、不认识 Express，方便单测。
 */

const { get, run } = require('../../database');

/** 状态取值：running 正在写，interrupted 停在半路。 */
const STATUS = { RUNNING: 'running', INTERRUPTED: 'interrupted' };

function nowIso() {
  return new Date().toISOString();
}

function parseBeats(value) {
  if (Array.isArray(value)) return value.map((item) => String(item)).filter(Boolean);
  try {
    const parsed = JSON.parse(String(value || '[]'));
    return Array.isArray(parsed) ? parsed.map((item) => String(item)).filter(Boolean) : [];
  } catch (e) {
    return [];
  }
}

function toRecord(row) {
  if (!row) return null;
  return {
    chapterId: row.chapter_id,
    workId: row.work_id,
    status: row.status === STATUS.INTERRUPTED ? STATUS.INTERRUPTED : STATUS.RUNNING,
    planId: row.plan_id || '',
    completedBeats: parseBeats(row.completed_beats),
    totalBeats: Number(row.total_beats) || 0,
    groupsDone: Number(row.groups_done) || 0,
    groupsTotal: Number(row.groups_total) || 0,
    partialText: row.partial_text || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  };
}

/**
 * 写入/更新一章的进度。
 *
 * @param {Object} params
 * @param {string} params.chapterId
 * @param {string} params.workId
 * @param {string} [params.status]
 * @param {string} [params.planId]
 * @param {Array<string>} [params.completedBeats]
 * @param {number} [params.totalBeats]
 * @param {number} [params.groupsDone]
 * @param {number} [params.groupsTotal]
 * @param {string} [params.partialText]
 * @returns {Promise<void>}
 */
async function save({
  chapterId,
  workId,
  status = STATUS.RUNNING,
  planId = '',
  completedBeats = [],
  totalBeats = 0,
  groupsDone = 0,
  groupsTotal = 0,
  partialText = '',
}) {
  if (!chapterId || !workId) return;
  const at = nowIso();
  await run(
    `INSERT INTO chapter_generation_progress
       (chapter_id, work_id, status, plan_id, completed_beats, total_beats,
        groups_done, groups_total, partial_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chapter_id) DO UPDATE SET
       work_id = excluded.work_id,
       status = excluded.status,
       plan_id = excluded.plan_id,
       completed_beats = excluded.completed_beats,
       total_beats = excluded.total_beats,
       groups_done = excluded.groups_done,
       groups_total = excluded.groups_total,
       partial_text = excluded.partial_text,
       updated_at = excluded.updated_at`,
    [
      chapterId,
      workId,
      status === STATUS.INTERRUPTED ? STATUS.INTERRUPTED : STATUS.RUNNING,
      planId || '',
      JSON.stringify(parseBeats(completedBeats)),
      Number(totalBeats) || 0,
      Number(groupsDone) || 0,
      Number(groupsTotal) || 0,
      String(partialText || ''),
      at,
      at,
    ]
  );
}

/** 读一章的进度；没有返回 null。 */
async function load(chapterId) {
  if (!chapterId) return null;
  const row = await get('SELECT * FROM chapter_generation_progress WHERE chapter_id = ?', [
    chapterId,
  ]);
  return toRecord(row);
}

/**
 * 标记为「中断」。
 *
 * 客户端断开时调用：只改状态，进度与半截正文原样保留，
 * 否则作者回来只看到「中断」却不知道写到了哪里。
 */
async function markInterrupted(chapterId) {
  if (!chapterId) return;
  await run(
    `UPDATE chapter_generation_progress
        SET status = ?, updated_at = ?
      WHERE chapter_id = ?`,
    [STATUS.INTERRUPTED, nowIso(), chapterId]
  );
}

/** 清掉一章的进度（交付完成 / 作者丢弃）。 */
async function clear(chapterId) {
  if (!chapterId) return;
  await run('DELETE FROM chapter_generation_progress WHERE chapter_id = ?', [chapterId]);
}

module.exports = { STATUS, save, load, markInterrupted, clear };
