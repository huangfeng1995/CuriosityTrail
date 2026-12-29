'use strict';

/**
 * 批量删除台账：原子性、上限、missing。
 *
 * 盯住三件事：
 *   1. **失败不留半状态**：用 SQLite 触发器让其中一条删不掉，
 *      断言「两行都还在 + 墓碑一条都没多 + 接口 500 带 code」。
 *      这是实测过的旧缺陷：墓碑已经写了、行还没删。
 *   2. 上限 200：199 / 200 可以，201 直接 400。
 *   3. 删不存在的 id 不算失败，计入 missing。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, all, get, run } = require('../database');

let server;
let userId;

/**
 * 直接写一条通用记忆。
 *
 * @param {object} params
 * @param {string} params.text
 * @param {string} [params.updatedAt]
 * @returns {Promise<string>} 记忆 id
 */
async function seedMemory({ text, updatedAt }) {
  const id = crypto.randomUUID();
  const ts = updatedAt || new Date().toISOString();
  await run(
    `INSERT INTO memories
       (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
        status, invalid_reason, origin, created_at, updated_at)
     VALUES (?, ?, NULL, 'general', '', '', ?, ?, 'active', '', 'manual', ?, ?)`,
    [id, userId, text, crypto.createHash('sha1').update(text).digest('hex'), ts, ts]
  );
  return id;
}

async function tombstoneCount() {
  const row = await get('SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?', [userId]);
  return row.n;
}

test.before(async () => {
  await ready;
  server = await startServer(app);
  const session = await (await server.request('/api/auth/session')).json();
  userId = session.user.id;
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('批量删除失败：整批回滚，墓碑不增加', async () => {
  await run('DELETE FROM memories WHERE user_id = ?', [userId]);
  const first = await seedMemory({ text: '甲条记忆' });
  const second = await seedMemory({ text: '乙条记忆' });

  const tombstonesBefore = await tombstoneCount();

  // 故障注入：删到「乙条记忆」时抛错。确定性、不依赖 mock 框架。
  await run(
    `CREATE TRIGGER block_delete_probe
     BEFORE DELETE ON memories
     WHEN OLD.text = '乙条记忆'
     BEGIN
       SELECT RAISE(ABORT, 'probe');
     END`
  );

  let res;
  try {
    res = await server.request('/api/memories/delete', {
      method: 'POST',
      body: { ids: [first, second] },
    });
  } finally {
    await run('DROP TRIGGER IF EXISTS block_delete_probe');
  }

  assert.strictEqual(res.status, 500, '失败不能返回 200');
  const body = await res.json();
  assert.strictEqual(body.code, 'MEMORY_DELETE_FAILED');
  assert.ok(body.error, '要给出中文可读文案');

  const left = await all('SELECT id FROM memories WHERE user_id = ? AND id IN (?, ?)', [
    userId,
    first,
    second,
  ]);
  assert.strictEqual(left.length, 2, '失败后两行都必须还在');
  assert.strictEqual(await tombstoneCount(), tombstonesBefore, '失败不能留下墓碑');

  // 去掉故障后重试成功
  const retry = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: [first, second] },
  });
  assert.strictEqual(retry.status, 200);
  const retryBody = await retry.json();
  assert.strictEqual(retryBody.removed, 2);
  assert.strictEqual(retryBody.missing, 0);
  const after = await all('SELECT id FROM memories WHERE user_id = ? AND id IN (?, ?)', [
    userId,
    first,
    second,
  ]);
  assert.strictEqual(after.length, 0);
  assert.strictEqual(await tombstoneCount(), tombstonesBefore + 2, '成功后写两条墓碑');
});

test('批量删除上限：199 / 200 可以，201 拒绝', async () => {
  await run('DELETE FROM memories WHERE user_id = ?', [userId]);
  const ids = [];
  for (let i = 0; i < 210; i += 1) {
    ids.push(await seedMemory({ text: `批量记忆 ${i}` }));
  }

  const tooMany = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: ids.slice(0, 201) },
  });
  assert.strictEqual(tooMany.status, 400);
  assert.strictEqual((await tooMany.json()).code, 'MEMORY_DELETE_INVALID');

  const twoHundred = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: ids.slice(0, 200) },
  });
  assert.strictEqual(twoHundred.status, 200);
  assert.strictEqual((await twoHundred.json()).removed, 200);

  const nineteenNine = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: ids.slice(200) },
  });
  assert.strictEqual(nineteenNine.status, 200);
  assert.strictEqual((await nineteenNine.json()).removed, 10);

  const left = await get('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?', [userId]);
  assert.strictEqual(left.n, 0);
});

test('批量删除：missing 不算失败', async () => {
  await run('DELETE FROM memories WHERE user_id = ?', [userId]);
  const real = await seedMemory({ text: '真实存在的一条' });

  const res = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: [real, 'not-exist-id'] },
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.removed, 1);
  assert.strictEqual(body.missing, 1);

  const left = await get('SELECT COUNT(*) AS n FROM memories WHERE user_id = ?', [userId]);
  assert.strictEqual(left.n, 0, '删除结果已经提交，不因 missing 回滚');
});
