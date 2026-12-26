'use strict';

/**
 * 记忆剔除（召回块排除台账）。
 *
 * 盯住这几件事：
 *   1. 剔除按 `content_hash` 生效，重建索引后依然生效（块号会漂，hash 不会）；
 *   2. 整来源剔除与块粒度剔除是两种东西；
 *   3. 剔除**不写墓碑、不删块、不删向量**，并且可以撤销；
 *   4. 排除表读不出来时 fail-closed（refs=[] + degraded + 稳定 code），
 *      绝不「过滤失效照常召回」；
 *   5. 跨用户不可见、不可撤销；
 *   6. 左栏块列表分页 / includeExcluded / 孤儿标记。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer, createUser } = require('./helpers');
const { startFakeSidecar } = require('./fakeSidecar');

const env = setupTempEnv();

const app = require('../app');
const { ready, all, get, run } = require('../database');
const config = require('../config');
const indexer = require('../services/memory/indexer');
const retriever = require('../services/memory/retriever');

let server;
let fakeSidecar;
let originalBaseUrl;
let userId;

const RECALL_QUERY = '林昭握着一枚青铜令牌，站在雨夜的巷口';

/**
 * 造一部作品 + 两章（当前章 + 可召回章），并立刻建好索引。
 *
 * 两章是必须的：召回会排除当前章，只种一章就一条都召回不到。
 *
 * @param {string} body 可召回章的正文
 * @returns {Promise<{workId: string, chapterId: string, memoryChapterId: string}>}
 */
async function seedIndexedWork(body) {
  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const memoryChapterId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, userId, '剔除测试', now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      memoryChapterId,
      workId,
      '第一章',
      1,
      body,
      JSON.stringify([{ id: 'b1', type: 'paragraph', content: body }]),
      now,
      now,
    ]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      chapterId,
      workId,
      '第二章',
      2,
      '林昭握着那枚青铜令牌，走向更深的雨夜。',
      JSON.stringify([
        { id: 'b2', type: 'paragraph', content: '林昭握着那枚青铜令牌，走向更深的雨夜。' },
      ]),
      now,
      now,
    ]
  );

  for (const sourceId of [memoryChapterId, chapterId]) {
    await indexer.indexSource({ userId, workId, sourceType: 'chapter', sourceId });
  }

  return { workId, chapterId, memoryChapterId };
}

/**
 * 召回一次。
 * @param {string} workId
 * @param {string} chapterId
 * @param {object} [extra]
 */
function recall(workId, chapterId, extra = {}) {
  return retriever.retrieve({
    userId,
    workId,
    query: RECALL_QUERY,
    excludeChapterId: chapterId,
    ...extra,
  });
}

/**
 * 直接往台账塞块，用来测分页边界。
 * @param {number} count
 */
async function seedChunkWork(count) {
  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const now = new Date().toISOString();
  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, userId, `分页${count}`, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [chapterId, workId, '第一章', 1, '用于分页测试的正文。', '[]', now, now]
  );
  for (let i = 0; i < count; i += 1) {
    await run(
      `INSERT INTO memory_chunks
         (id, user_id, work_id, source_type, source_id, chunk_no, content, content_hash,
          viking_uri, status, attempts, indexed_at, created_at, updated_at)
       VALUES (?, ?, ?, 'chapter', ?, ?, ?, ?, ?, 'indexed', 0, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        userId,
        workId,
        chapterId,
        i,
        `片段 ${i}`,
        `hash-${i}`,
        `viking://resources/u/${userId}/w/${workId}/chapter/${chapterId}/${i}`,
        now,
        now,
        now,
      ]
    );
  }
  return { workId, chapterId };
}

/** 数墓碑。 */
async function tombstoneCount() {
  const row = await get('SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?', [userId]);
  return row.n;
}

test.before(async () => {
  await ready;
  fakeSidecar = await startFakeSidecar();
  originalBaseUrl = config.vikingBaseUrl;
  config.vikingBaseUrl = fakeSidecar.url;

  server = await startServer(app);
  const session = await (await server.request('/api/auth/session')).json();
  userId = session.user.id;
});

test.after(async () => {
  if (server) await server.close();
  if (fakeSidecar) await fakeSidecar.close();
  if (originalBaseUrl) config.vikingBaseUrl = originalBaseUrl;
  env.cleanup();
});

test('剔除块：按 contentHash 生效，重建索引后依然不召回', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');

  // 正控制
  const first = await recall(workId, chapterId);
  assert.strictEqual(first.degraded, false);
  assert.ok(first.refs.length >= 1, '第一轮应当召回至少一条');
  const target = first.refs[0];
  assert.strictEqual(typeof target.chunkNo, 'number');
  assert.ok(target.contentHash, '召回结果必须带 contentHash');

  const res = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      reason: '测试剔除',
      items: [
        {
          sourceType: target.sourceType,
          sourceId: target.sourceId,
          chunkNo: target.chunkNo,
          contentHash: target.contentHash,
        },
      ],
    },
  });
  assert.strictEqual(res.status, 200);
  const payload = await res.json();
  assert.strictEqual(payload.excluded, 1);
  assert.strictEqual(payload.already, 0);
  assert.strictEqual(payload.missing, 0);
  assert.strictEqual(payload.ids.length, 1);

  const second = await recall(workId, chapterId);
  assert.strictEqual(second.degraded, false);
  assert.ok(!second.refs.some((ref) => ref.id === target.id), '剔除后不该再召回');

  // AC-01①：重建索引（force）后依然不召回
  await indexer.rebuild({ userId, workId });
  await indexer.whenIdle();
  const third = await recall(workId, chapterId);
  assert.strictEqual(third.degraded, false);
  assert.ok(!third.refs.some((ref) => ref.id === target.id), '重建索引后也不该再召回');
});

test('剔除幂等：重复提交只记 already', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId);
  const target = first.refs[0];

  const body = {
    workId,
    items: [
      {
        sourceType: target.sourceType,
        sourceId: target.sourceId,
        chunkNo: target.chunkNo,
        contentHash: target.contentHash,
      },
    ],
  };

  const res1 = await server.request('/api/memories/exclusions', { method: 'POST', body });
  const first1 = await res1.json();
  assert.strictEqual(first1.excluded, 1);
  assert.strictEqual(first1.ids.length, 1, '新写入的行要回 id');

  const res2 = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: { ...body, items: body.items.map((item) => ({ ...item, scope: 'chunk' })) },
  });
  const second = await res2.json();
  assert.strictEqual(second.excluded, 0);
  assert.strictEqual(second.already, 1);
  // 契约补充：already > 0 时也要回已存在行的 id，否则前端撤销按钮没有目标
  assert.deepStrictEqual(second.ids, first1.ids, 'already 时 ids 必须指向同一条排除行');
  assert.ok(second.ids[0]);

  // 用 already 分支拿到的 id 撤销，必须真的生效
  const undo = await server.request(`/api/memories/exclusions/${second.ids[0]}`, {
    method: 'DELETE',
  });
  assert.strictEqual(undo.status, 200);
  const after = await recall(workId, chapterId);
  assert.ok(after.refs.some((ref) => ref.id === target.id), '撤销后该块要重新可召回');
});

test('整来源重复剔除：already 分支同样回该来源排除行的 id', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const target = (await recall(workId, chapterId)).refs[0];
  const body = {
    workId,
    items: [
      { sourceType: target.sourceType, sourceId: target.sourceId, scope: 'source' },
    ],
  };

  const first = await (await server.request('/api/memories/exclusions', { method: 'POST', body })).json();
  assert.strictEqual(first.excluded, 1);

  const second = await (
    await server.request('/api/memories/exclusions', {
      method: 'POST',
      body: { ...body, items: [{ ...body.items[0] }] },
    })
  ).json();
  assert.strictEqual(second.already, 1);
  assert.deepStrictEqual(second.ids, first.ids, 'source 粒度也要回已存在行 id');
});

test('缺 contentHash 时按来源 + 块号回查台账补齐', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId);
  const target = first.refs[0];

  const res = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      items: [{ sourceType: target.sourceType, sourceId: target.sourceId, chunkNo: target.chunkNo }],
    },
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).excluded, 1);

  const row = await get(
    `SELECT content_hash FROM memory_exclusions
     WHERE user_id = ? AND work_id = ? AND source_type = ? AND source_id = ? AND scope = 'chunk'`,
    [userId, workId, target.sourceType, target.sourceId]
  );
  assert.ok(row, '排除行应当写进库');
  assert.strictEqual(row.content_hash, target.contentHash, '台账的 hash 才是权威值');

  const after = await recall(workId, chapterId);
  assert.ok(!after.refs.some((ref) => ref.id === target.id));
});

test('整来源剔除：同一来源下的其他块也一起挡掉', async () => {
  // 正文长一些，切成多块，才能看出「整来源」与「单块」的区别
  const body = Array.from(
    { length: 120 },
    () => '林昭握着一枚青铜令牌站在雨夜的巷口，灯火摇晃。'
  ).join('\n\n');
  const { workId, chapterId, memoryChapterId } = await seedIndexedWork(body);

  const chunks = await all(
    `SELECT chunk_no FROM memory_chunks
     WHERE user_id = ? AND work_id = ? AND source_type = 'chapter' AND source_id = ?
     ORDER BY chunk_no`,
    [userId, workId, memoryChapterId]
  );
  assert.ok(chunks.length >= 2, '长正文应当切成多块');

  const res = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: { workId, items: [{ sourceType: 'chapter', sourceId: memoryChapterId, scope: 'source' }] },
  });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).excluded, 1);

  const after = await recall(workId, chapterId);
  assert.strictEqual(after.degraded, false);
  assert.ok(
    !after.refs.some((ref) => ref.sourceId === memoryChapterId),
    '整来源剔除后该来源的块一条都不能回来'
  );
});

test('撤销剔除：删除排除行后重新可召回；不存在/非本人 404', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId);
  const target = first.refs[0];

  const created = await (
    await server.request('/api/memories/exclusions', {
      method: 'POST',
      body: {
        workId,
        items: [
          {
            sourceType: target.sourceType,
            sourceId: target.sourceId,
            chunkNo: target.chunkNo,
            contentHash: target.contentHash,
          },
        ],
      },
    })
  ).json();
  assert.strictEqual(created.excluded, 1);

  const revoked = await server.request(`/api/memories/exclusions/${created.ids[0]}`, {
    method: 'DELETE',
  });
  assert.strictEqual(revoked.status, 200);
  assert.deepStrictEqual(await revoked.json(), { ok: true });

  const again = await recall(workId, chapterId);
  assert.ok(again.refs.some((ref) => ref.id === target.id), '撤销后应当重新召回');

  const missing = await server.request('/api/memories/exclusions/not-exist', { method: 'DELETE' });
  assert.strictEqual(missing.status, 404);
  assert.strictEqual((await missing.json()).code, 'MEMORY_EXCLUDE_NOT_FOUND');
});

test('跨用户隔离：B 看不到 A 的块，也不能撤销 A 的剔除', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId);
  const target = first.refs[0];

  const created = await (
    await server.request('/api/memories/exclusions', {
      method: 'POST',
      body: {
        workId,
        items: [
          {
            sourceType: target.sourceType,
            sourceId: target.sourceId,
            chunkNo: target.chunkNo,
            contentHash: target.contentHash,
          },
        ],
      },
    })
  ).json();

  await createUser({ phone: '13900000002' });
  const cookieB = await server.loginAs('13900000002');

  const chunksB = await server.requestAs(cookieB, `/api/memories/chunks?workId=${workId}`);
  assert.strictEqual(chunksB.status, 404, '别人的作品必须 404');

  const revokeB = await server.requestAs(cookieB, `/api/memories/exclusions/${created.ids[0]}`, {
    method: 'DELETE',
  });
  assert.strictEqual(revokeB.status, 404, '不能撤销别人的剔除');

  const stillThere = await get('SELECT COUNT(*) AS n FROM memory_exclusions WHERE id = ?', [
    created.ids[0],
  ]);
  assert.strictEqual(stillThere.n, 1);
});

test('fail-closed：排除表读不出来时不召回，也不抛异常', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');

  await run('ALTER TABLE memory_exclusions RENAME TO memory_exclusions_bak');
  let result;
  try {
    result = await recall(workId, chapterId);
  } finally {
    await run('ALTER TABLE memory_exclusions_bak RENAME TO memory_exclusions');
  }

  assert.deepStrictEqual(result.refs, []);
  assert.strictEqual(result.degraded, true);
  assert.strictEqual(result.code, 'MEMORY_EXCLUDE_UNAVAILABLE');
  assert.strictEqual(result.reason, '排除或台账校验失败');

  // 恢复表名后正常
  const ok = await recall(workId, chapterId);
  assert.strictEqual(ok.degraded, false);
  assert.ok(ok.refs.length >= 1);
});

test('inline 续写同样受剔除影响', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId, { scope: 'inline' });
  assert.strictEqual(first.degraded, false);
  assert.ok(first.refs.length >= 1, 'inline 正控制');
  const target = first.refs[0];

  const res = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      items: [
        {
          sourceType: target.sourceType,
          sourceId: target.sourceId,
          chunkNo: target.chunkNo,
          contentHash: target.contentHash,
        },
      ],
    },
  });
  assert.strictEqual(res.status, 200);

  const second = await recall(workId, chapterId, { scope: 'inline' });
  assert.strictEqual(second.degraded, false);
  assert.ok(!second.refs.some((ref) => ref.id === target.id), 'inline 也不该召回被剔除的块');
});

test('剔除不写墓碑、不删块、不删向量', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const first = await recall(workId, chapterId);
  const target = first.refs[0];

  const tombstonesBefore = await tombstoneCount();
  const chunksBefore = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND work_id = ?',
    [userId, workId]
  );

  const res = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      items: [
        {
          sourceType: target.sourceType,
          sourceId: target.sourceId,
          chunkNo: target.chunkNo,
          contentHash: target.contentHash,
        },
      ],
    },
  });
  assert.strictEqual(res.status, 200);

  assert.strictEqual(await tombstoneCount(), tombstonesBefore, '剔除不能写墓碑');
  const chunksAfter = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND work_id = ?',
    [userId, workId]
  );
  assert.strictEqual(chunksAfter.n, chunksBefore.n, '剔除不能删块');
  assert.ok(fakeSidecar.store.has(target.uri), '剔除不能删向量（作者可能撤销）');
});

test('GET /chunks：分页 0/1/50/51，includeExcluded 前后差异', async () => {
  for (const count of [0, 1, 50, 51]) {
    const { workId } = await seedChunkWork(count);
    const res = await server.request(`/api/memories/chunks?workId=${workId}`);
    assert.strictEqual(res.status, 200);
    const payload = await res.json();
    assert.strictEqual(payload.total, count, `total 应当是 ${count}`);
    assert.strictEqual(payload.items.length, Math.min(count, 50), `一页最多 50 条（${count}）`);
    assert.strictEqual(payload.limit, 50);
    assert.strictEqual(payload.offset, 0);
  }

  const { workId: manyWork } = await seedChunkWork(51);
  const page2 = await (
    await server.request(`/api/memories/chunks?workId=${manyWork}&offset=50`)
  ).json();
  assert.strictEqual(page2.items.length, 1, '第二页只剩 1 条');

  const capped = await (
    await server.request(`/api/memories/chunks?workId=${manyWork}&limit=500`)
  ).json();
  assert.strictEqual(capped.limit, 100, 'limit 上限 100');

  // includeExcluded：剔除一条后默认列表少一条，带 includeExcluded 仍在
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const recallResult = await recall(workId, chapterId);
  const target = recallResult.refs[0];
  const created = await (
    await server.request('/api/memories/exclusions', {
      method: 'POST',
      body: {
        workId,
        items: [
          {
            sourceType: target.sourceType,
            sourceId: target.sourceId,
            chunkNo: target.chunkNo,
            contentHash: target.contentHash,
          },
        ],
      },
    })
  ).json();

  const defaultList = await (
    await server.request(`/api/memories/chunks?workId=${workId}`)
  ).json();
  assert.ok(!defaultList.items.some((item) => item.exclusionId), '默认列表不含已剔除项');

  const withExcluded = await (
    await server.request(`/api/memories/chunks?workId=${workId}&includeExcluded=true`)
  ).json();
  const hit = withExcluded.items.find((item) => item.exclusionId === created.ids[0]);
  assert.ok(hit, 'includeExcluded=true 应当能看到已剔除项');
  assert.strictEqual(hit.excluded, true);
  assert.strictEqual(hit.ref.sourceId, target.sourceId);
  assert.strictEqual(hit.ref.contentHash, target.contentHash);
  assert.ok(hit.label.includes('第一章'), '标签复用召回侧口径');
  assert.strictEqual(hit.orphan, false);
});

test('批量剔除校验：空数组 / 超 200 / 非法来源 → 400 MEMORY_EXCLUDE_INVALID', async () => {
  const { workId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');

  const empty = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: { workId, items: [] },
  });
  assert.strictEqual(empty.status, 400);
  assert.strictEqual((await empty.json()).code, 'MEMORY_EXCLUDE_INVALID');

  const tooMany = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      items: Array.from({ length: 201 }, (_, i) => ({
        sourceType: 'chapter',
        sourceId: 'c',
        chunkNo: i,
        contentHash: `h${i}`,
      })),
    },
  });
  assert.strictEqual(tooMany.status, 400);
  assert.strictEqual((await tooMany.json()).code, 'MEMORY_EXCLUDE_INVALID');

  const badType = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: { workId, items: [{ sourceType: 'unknown', sourceId: 'x' }] },
  });
  assert.strictEqual(badType.status, 400);
  assert.strictEqual((await badType.json()).code, 'MEMORY_EXCLUDE_INVALID');
});

test('建议清理：只读、保护名单不出现在建议里', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const now = new Date();
  const recent = now.toISOString();
  const old = new Date(now.getTime() - 8 * 24 * 3600 * 1000).toISOString();

  const mk = (options) => ({
    id: crypto.randomUUID(),
    user_id: userId,
    work_id: workId,
    scope: 'chapter',
    source_type: 'chapter',
    source_id: chapterId,
    text: '占位',
    content_hash: crypto.randomUUID(),
    status: 'active',
    invalid_reason: '',
    origin: 'extract',
    created_at: old,
    updated_at: old,
    ...options,
  });

  const protectedManual = mk({ scope: 'general', source_type: '', source_id: '', origin: 'manual', updated_at: recent });
  const protectedGeneral = mk({ scope: 'general', source_type: '', source_id: '', origin: 'extract' });
  const protectedRecent = mk({ text: '刚写下的东西', updated_at: recent });
  const protectedChapter = mk({ text: '当前章的记忆', source_id: chapterId });
  const goneSource = mk({ source_id: 'chapter-deleted', text: '来源已经删掉' });
  const dupA = mk({ scope: 'character', source_type: 'character', source_id: 'char-1', text: '重复的一条' });
  const dupB = mk({ scope: 'character', source_type: 'character', source_id: 'char-2', text: '重复的一条' });

  for (const row of [
    protectedManual,
    protectedGeneral,
    protectedRecent,
    protectedChapter,
    goneSource,
    dupA,
    dupB,
  ]) {
    await run(
      `INSERT INTO memories
         (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
          status, invalid_reason, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.user_id,
        row.work_id,
        row.scope,
        row.source_type,
        row.source_id,
        row.text,
        row.content_hash,
        row.status,
        row.invalid_reason,
        row.origin,
        row.created_at,
        row.updated_at,
      ]
    );
  }
  // dupB 与 dupA 内容完全相同（同 hash）
  await run('UPDATE memories SET content_hash = ? WHERE id = ?', [dupA.content_hash, dupB.id]);

  const countsBefore = await Promise.all(
    ['memories', 'memory_chunks', 'memory_exclusions', 'memory_tombstones'].map((table) =>
      get(`SELECT COUNT(*) AS n FROM ${table}`)
    )
  );

  const res = await server.request('/api/memories/suggest-cleanup', {
    method: 'POST',
    body: { workId, chapterId },
  });
  assert.strictEqual(res.status, 200);
  const suggestions = await res.json();
  assert.ok(Array.isArray(suggestions));

  const ids = suggestions.filter((item) => item.kind === 'note').map((item) => item.id);
  assert.ok(ids.includes(goneSource.id), '来源已删的记忆应当被建议清理');
  assert.ok(ids.includes(dupB.id), '同内容重复的记忆应当被建议清理');
  for (const protectedRow of [protectedManual, protectedGeneral, protectedRecent, protectedChapter]) {
    assert.ok(!ids.includes(protectedRow.id), '保护名单不能进建议');
  }

  const countsAfter = await Promise.all(
    ['memories', 'memory_chunks', 'memory_exclusions', 'memory_tombstones'].map((table) =>
      get(`SELECT COUNT(*) AS n FROM ${table}`)
    )
  );
  assert.deepStrictEqual(
    countsAfter.map((row) => row.n),
    countsBefore.map((row) => row.n),
    '建议接口必须只读'
  );
});

test('建议清理的块级项带块定位字段，可直接回灌剔除接口', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  const orphanUri = `viking://resources/u/${userId}/w/${workId}/chapter/gone-chapter-3/0`;

  // 8 天前建、来源已删的孤儿块：不在保护期、也不在保护名单里
  await run(
    `INSERT INTO memory_chunks
       (id, user_id, work_id, source_type, source_id, chunk_no, content, content_hash,
        viking_uri, status, attempts, indexed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'chapter', 'gone-chapter-3', 2, '雨夜的巷子里没有灯。', 'orphan-hash-3',
             ?, 'indexed', 0, ?, ?, ?)`,
    [crypto.randomUUID(), userId, workId, orphanUri, old, old, old]
  );

  const res = await server.request('/api/memories/suggest-cleanup', {
    method: 'POST',
    body: { workId, chapterId },
  });
  assert.strictEqual(res.status, 200);
  const suggestions = await res.json();
  const chunkItem = suggestions.find((item) => item.kind === 'chunk' && item.sourceId === 'gone-chapter-3');
  assert.ok(chunkItem, '孤儿块应当出现在建议里');

  // 与 SSE memory 事件同名的平铺字段 + 兼容的 ref 形状
  assert.strictEqual(chunkItem.sourceType, 'chapter');
  assert.strictEqual(chunkItem.sourceId, 'gone-chapter-3');
  assert.strictEqual(chunkItem.chunkNo, 2);
  assert.strictEqual(chunkItem.contentHash, 'orphan-hash-3');
  assert.deepStrictEqual(chunkItem.ref, {
    sourceType: 'chapter',
    sourceId: 'gone-chapter-3',
    chunkNo: 2,
    contentHash: 'orphan-hash-3',
  });

  // 前端就是原样拼 items 提交（见 MemoryManagePanel.confirmSuggestions）
  const excluded = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      items: [
        {
          sourceType: chunkItem.sourceType,
          sourceId: chunkItem.sourceId,
          chunkNo: chunkItem.chunkNo,
          contentHash: chunkItem.contentHash,
          scope: 'chunk',
        },
      ],
    },
  });
  const payload = await excluded.json();
  assert.strictEqual(payload.excluded, 1);

  const row = await get(
    `SELECT content_hash FROM memory_exclusions
     WHERE user_id = ? AND work_id = ? AND source_type = 'chapter' AND source_id = 'gone-chapter-3'`,
    [userId, workId]
  );
  assert.ok(row, '建议项里的定位字段要能直接落成排除行');
  assert.strictEqual(row.content_hash, 'orphan-hash-3');
});

test('历史孤儿：台账有块、来源已删 → 召回侧挡住', async () => {
  const { workId, chapterId } = await seedIndexedWork('林昭握着一枚青铜令牌，站在雨夜的巷口。');
  const now = new Date().toISOString();
  const orphanUri = `viking://resources/u/${userId}/w/${workId}/chapter/gone-chapter/0`;

  // 台账有行、sidecar 有向量，但章节已经被删了（v1.4 之前漏清理的那种）
  await run(
    `INSERT INTO memory_chunks
       (id, user_id, work_id, source_type, source_id, chunk_no, content, content_hash,
        viking_uri, status, attempts, indexed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'chapter', 'gone-chapter', 0, ?, 'orphan-hash', ?, 'indexed', 0, ?, ?, ?)`,
    [
      crypto.randomUUID(),
      userId,
      workId,
      '林昭握着一枚青铜令牌，站在雨夜的巷口。',
      orphanUri,
      now,
      now,
      now,
    ]
  );
  fakeSidecar.store.set(orphanUri, '林昭握着一枚青铜令牌，站在雨夜的巷口。');

  const result = await recall(workId, chapterId);
  assert.strictEqual(result.degraded, false);
  assert.ok(
    !result.refs.some((ref) => ref.sourceId === 'gone-chapter'),
    '来源已删的孤儿块不能被召回'
  );
  assert.ok(
    fakeSidecar.store.has(orphanUri),
    '召回侧只是挡住，不替作者删数据（清理走显式接口）'
  );
});

test('显式孤儿清理：只清来源已删的块，正常块不动', async () => {
  const { workId, chapterId, memoryChapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const now = new Date().toISOString();
  const orphanUri = `viking://resources/u/${userId}/w/${workId}/chapter/gone-chapter-2/0`;
  await run(
    `INSERT INTO memory_chunks
       (id, user_id, work_id, source_type, source_id, chunk_no, content, content_hash,
        viking_uri, status, attempts, indexed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'chapter', 'gone-chapter-2', 0, '孤儿块正文', 'orphan-hash', ?, 'indexed', 0, ?, ?, ?)`,
    [crypto.randomUUID(), userId, workId, orphanUri, now, now, now]
  );
  fakeSidecar.store.set(orphanUri, '孤儿块正文');

  const before = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND work_id = ?',
    [userId, workId]
  );

  const res = await server.request('/api/memories/cleanup-orphans', {
    method: 'POST',
    body: { workId },
  });
  assert.strictEqual(res.status, 200);
  const payload = await res.json();
  assert.strictEqual(payload.removed, 1);
  assert.ok(!fakeSidecar.store.has(orphanUri), 'sidecar 向量也要删掉');

  const after = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND work_id = ?',
    [userId, workId]
  );
  assert.strictEqual(after.n, before.n - 1);

  const normal = await all(
    'SELECT id FROM memory_chunks WHERE user_id = ? AND source_id IN (?, ?)',
    [userId, chapterId, memoryChapterId]
  );
  assert.ok(normal.length >= 2, '正常块不能被误删');
});
