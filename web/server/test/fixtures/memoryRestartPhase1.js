'use strict';

/**
 * 重启模拟 · 阶段 1：造数据、建索引、写一条剔除，然后**真的退出进程**。
 *
 * 由 `test/memoryRestart.test.js` 用 spawn 拉起，DATA_DIR 与阶段 2 相同，
 * VIKING_BASE_URL 指向父进程里的假 sidecar。
 *
 * 为什么要真的起子进程：`delete require.cache` 再 require 一次不算重启——
 * 连接、模块状态都还在内存里。作者遇到的是「服务重启后旧记忆又回来了」，
 * 只有让进程真的退出、连接真的关掉，才验得到。
 *
 * 输出：最后一行 JSON，形如
 *   {"phase":1,"workId":...,"memoryChapterId":...,"refId":"chapter:...:0","excluded":1}
 */

const { ready, get, run, close } = require('../../database');
const indexer = require('../../services/memory/indexer');
const retriever = require('../../services/memory/retriever');
const exclusions = require('../../services/memory/exclusions');

const USER_ID = 'restart-user';
const WORK_ID = 'restart-work';
const CURRENT_CHAPTER_ID = 'restart-chapter-current';
const MEMORY_CHAPTER_ID = 'restart-chapter-memory';
const QUERY = '林昭握着一枚青铜令牌，站在雨夜的巷口';

async function main() {
  await ready;
  const now = new Date().toISOString();

  await run(
    `INSERT OR REPLACE INTO users (id, phone, nickname, role, created_at, last_login_at)
     VALUES (?, ?, '重启测试', 'user', ?, ?)`,
    [USER_ID, '13900000099', now, now]
  );
  await run(
    `INSERT OR REPLACE INTO works (id, user_id, title, created_at, modified_at)
     VALUES (?, ?, '重启测试', ?, ?)`,
    [WORK_ID, USER_ID, now, now]
  );
  await run(
    `INSERT OR REPLACE INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, ?, ?, ?, ?)`,
    [
      MEMORY_CHAPTER_ID,
      WORK_ID,
      '林昭握着一枚青铜令牌，站在雨夜的巷口。',
      JSON.stringify([{ id: 'b1', type: 'paragraph', content: '林昭握着一枚青铜令牌，站在雨夜的巷口。' }]),
      now,
      now,
    ]
  );
  await run(
    `INSERT OR REPLACE INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, ?, ?, ?, ?)`,
    [
      CURRENT_CHAPTER_ID,
      WORK_ID,
      '林昭握着那枚青铜令牌，走向更深的雨夜。',
      JSON.stringify([{ id: 'b2', type: 'paragraph', content: '林昭握着那枚青铜令牌，走向更深的雨夜。' }]),
      now,
      now,
    ]
  );

  await indexer.indexSource({
    userId: USER_ID,
    workId: WORK_ID,
    sourceType: 'chapter',
    sourceId: MEMORY_CHAPTER_ID,
  });
  await indexer.indexSource({
    userId: USER_ID,
    workId: WORK_ID,
    sourceType: 'chapter',
    sourceId: CURRENT_CHAPTER_ID,
  });

  // 正控制：写剔除之前必须能召回，否则阶段 2 的「没有」说明不了问题
  const before = await retriever.retrieve({
    userId: USER_ID,
    workId: WORK_ID,
    query: QUERY,
    excludeChapterId: CURRENT_CHAPTER_ID,
  });

  const row = await get(
    `SELECT chunk_no, content_hash FROM memory_chunks
     WHERE user_id = ? AND work_id = ? AND source_type = 'chapter' AND source_id = ?
     ORDER BY chunk_no LIMIT 1`,
    [USER_ID, WORK_ID, MEMORY_CHAPTER_ID]
  );
  if (!row) throw new Error('索引没有产出块');

  const added = await exclusions.add({
    userId: USER_ID,
    workId: WORK_ID,
    items: [
      {
        sourceType: 'chapter',
        sourceId: MEMORY_CHAPTER_ID,
        chunkNo: row.chunk_no,
        contentHash: row.content_hash,
      },
    ],
    reason: '重启模拟',
  });

  console.log(
    JSON.stringify({
      phase: 1,
      workId: WORK_ID,
      currentChapterId: CURRENT_CHAPTER_ID,
      memoryChapterId: MEMORY_CHAPTER_ID,
      refId: `chapter:${MEMORY_CHAPTER_ID}:${row.chunk_no}`,
      beforeRefs: before.refs.map((ref) => ref.id),
      excluded: added.excluded,
    })
  );

  await close();
  // 不调用 process.exit：stdout 是管道时 process.exit 会把还没冲刷出去的行截掉，
  // 父进程就看不到这行 JSON。连接关掉之后进程会自然退出。
}

main().catch(async (err) => {
  console.error(err && err.stack ? err.stack : err);
  try {
    await close();
  } catch (e) {
    // ignore
  }
  process.exitCode = 1;
});
