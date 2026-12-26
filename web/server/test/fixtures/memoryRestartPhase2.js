'use strict';

/**
 * 重启模拟 · 阶段 2：进程重新起来，只 require database + retriever，召一次。
 *
 * 与阶段 1 串行执行，共用同一个 DATA_DIR —— 不并发写同一个 SQLite，
 * 符合仓库的单实例约束。
 *
 * 输出：最后一行 JSON
 *   {"phase":2,"refs":[...],"degraded":false,"code":""}
 */

const { ready, close } = require('../../database');
const retriever = require('../../services/memory/retriever');

const USER_ID = 'restart-user';
const WORK_ID = 'restart-work';
const CURRENT_CHAPTER_ID = 'restart-chapter-current';
const QUERY = '林昭握着一枚青铜令牌，站在雨夜的巷口';

async function main() {
  await ready;

  const result = await retriever.retrieve({
    userId: USER_ID,
    workId: WORK_ID,
    query: QUERY,
    excludeChapterId: CURRENT_CHAPTER_ID,
  });

  console.log(
    JSON.stringify({
      phase: 2,
      refs: result.refs.map((ref) => ({
        id: ref.id,
        sourceId: ref.sourceId,
        chunkNo: ref.chunkNo,
        contentHash: ref.contentHash,
      })),
      degraded: result.degraded,
      code: result.code || '',
    })
  );

  await close();
  // 与阶段 1 同理：不用 process.exit，避免截断 stdout 里的那行 JSON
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
