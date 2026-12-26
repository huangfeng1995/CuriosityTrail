#!/usr/bin/env node
'use strict';

/**
 * 记忆体检（只读）。
 *
 * 历史脏数据不自动迁移（见需求决策 D7）：台账的 hash 与块的 hash 不是同一个域，
 * 反推不出「哪块是已删内容的残留」；自动清理有误删风险。所以这里只做体检：
 *
 *   - 孤儿块：台账里还在、但来源（章/人物/设定/消息）已经不存在的块；
 *   - 失效台账：status='active' 但来源已经不存在的记忆条数；
 *   - 每作品的块数分布。
 *
 * 三条约束：
 *   1. **只读**：以 SQLite readonly 模式打开，一个字节都不写；
 *   2. **只输出计数**：不打印任何正文，避免把作者内容带进终端与日志；
 *   3. 支持 `--work-id=...`，默认全部作品。
 *
 * 用法：
 *   node scripts/memory-health.js
 *   node scripts/memory-health.js --work-id=<id>
 */

const sqlite3 = require('sqlite3');

const config = require('../config');

/**
 * 取命令行参数。
 * @param {string} name
 * @returns {string}
 */
function arg(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : '';
}

/**
 * 以只读方式打开库。
 * @returns {Promise<sqlite3.Database>}
 */
function openReadonly() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(
      config.dbPath,
      sqlite3.OPEN_READONLY,
      (err) => (err ? reject(err) : resolve(db))
    );
  });
}

function all(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

function get(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}

/** 来源已不存在的判定（块粒度）。与召回侧 sources.existingSourceKeys 同口径。 */
const ORPHAN_CHUNK_SQL = `
  SELECT COUNT(*) AS n FROM memory_chunks c
  WHERE 1 = 1
    AND (
      (c.source_type = 'chapter' AND NOT EXISTS (
         SELECT 1 FROM chapters ch
         WHERE ch.id = c.source_id AND ch.work_id = c.work_id
           AND COALESCE(TRIM(ch.content), '') <> ''
      ))
      OR (c.source_type = 'character' AND NOT EXISTS (
         SELECT 1 FROM characters x
         WHERE x.id = c.source_id AND x.work_id = c.work_id
      ))
      OR (c.source_type = 'setting' AND NOT EXISTS (
         SELECT 1 FROM settings x
         WHERE x.id = c.source_id AND x.work_id = c.work_id
      ))
      OR (c.source_type IN ('conv_raw', 'conv_fact', 'conv_manual') AND NOT EXISTS (
         SELECT 1 FROM messages m
         JOIN conversations cv ON cv.id = m.conversation_id
         WHERE m.id = c.source_id AND cv.work_id = c.work_id
      ))
    )
`;

/** 来源已不存在的判定（台账粒度）。 */
const STALE_MEMORY_SQL = `
  SELECT COUNT(*) AS n FROM memories m
  WHERE m.status = 'active'
    AND (
      (m.source_type = 'work' AND NOT EXISTS (
         SELECT 1 FROM works w WHERE w.id = m.source_id AND w.id = m.work_id
      ))
      OR (m.source_type = 'chapter' AND NOT EXISTS (
         SELECT 1 FROM chapters c WHERE c.id = m.source_id AND c.work_id = m.work_id
      ))
      OR (m.source_type = 'character' AND NOT EXISTS (
         SELECT 1 FROM characters c WHERE c.id = m.source_id AND c.work_id = m.work_id
      ))
      OR (m.source_type = 'plot' AND NOT EXISTS (
         SELECT 1 FROM plot_cards p WHERE p.id = m.source_id AND p.work_id = m.work_id
      ))
    )
`;

async function main() {
  const workId = arg('work-id');
  const db = await openReadonly();

  try {
    const chunkWhere = workId ? ' AND c.work_id = ?' : '';
    const chunkParams = workId ? [workId] : [];
    const orphanChunks = await get(db, `${ORPHAN_CHUNK_SQL}${chunkWhere}`, chunkParams);

    const memoryWhere = workId ? ' AND m.work_id = ?' : '';
    const memoryParams = workId ? [workId] : [];
    const staleMemories = await get(db, `${STALE_MEMORY_SQL}${memoryWhere}`, memoryParams);

    const perWorkRows = await all(
      db,
      `SELECT c.work_id AS work_id, COUNT(*) AS chunks,
              SUM(CASE WHEN c.status = 'indexed' THEN 1 ELSE 0 END) AS indexed
       FROM memory_chunks c
       WHERE 1 = 1${workId ? ' AND c.work_id = ?' : ''}
       GROUP BY c.work_id
       ORDER BY chunks DESC`,
      workId ? [workId] : []
    );

    const exclusionRow = await get(
      db,
      `SELECT COUNT(*) AS n FROM memory_exclusions WHERE 1 = 1${workId ? ' AND work_id = ?' : ''}`,
      workId ? [workId] : []
    );

    // 只输出计数，不输出任何正文
    console.log(
      JSON.stringify(
        {
          scope: workId || 'all',
          orphanChunks: orphanChunks ? orphanChunks.n : 0,
          staleActiveMemories: staleMemories ? staleMemories.n : 0,
          exclusions: exclusionRow ? exclusionRow.n : 0,
          works: perWorkRows.map((row) => ({
            workId: row.work_id,
            chunks: row.chunks,
            indexed: row.indexed || 0,
          })),
        },
        null,
        2
      )
    );
  } finally {
    await new Promise((resolve) => db.close(resolve));
  }
}

main().catch((err) => {
  console.error(`记忆体检失败：${err.message || err}`);
  process.exit(1);
});
