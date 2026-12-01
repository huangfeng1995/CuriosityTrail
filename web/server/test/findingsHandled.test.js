'use strict';

/**
 * 审稿意见「已处理」标记的回归测试。
 *
 * 曾经的缺陷：采纳并让写手改完正文后，前端因为找不到原文把意见算成失效，
 * 而「已采纳」只存在内存里，刷新就丢，审稿意见、失效标记与对账行会一直挂着。
 * 服务端原本没有给 findings 任何生命周期字段，这里补上 handled 的落库与
 * 归属校验，保证刷新/换设备后仍能收起。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const app = require('../app');
const { ready, get, run } = require('../database');

let server;

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

/** 给默认测试用户造一条带审稿意见的助手消息。 */
async function seedCriticMessage(findings) {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    `INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, ?)`,
    [conversationId, user.id, '审稿', now, now]
  );
  await run(
    `INSERT INTO messages
       (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
     VALUES (?, ?, 'assistant', ?, 'critic', 'comment', ?, '[]', ?, 'complete')`,
    [
      messageId,
      conversationId,
      '审稿意见',
      JSON.stringify({ action: 'comment', findings }),
      now,
    ]
  );

  return { conversationId, messageId };
}

function finding(id, quote) {
  return { id, quote, text: `关于 ${id} 的意见` };
}

test('标记已处理后，消息接口原样带回 handled', async () => {
  const { conversationId, messageId } = await seedCriticMessage([
    finding('f1', '第一句原文'),
    finding('f2', '第二句原文'),
  ]);

  const res = await server.request(`/api/ai/messages/${messageId}/findings/handled`, {
    method: 'POST',
    body: { ids: ['f1'] },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.handled, 1);

  const detailRes = await server.request(`/api/ai/conversations/${conversationId}/messages`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  const message = detail.messages.find((m) => m.id === messageId);
  assert.ok(message, '消息应当仍在历史里');
  assert.equal(message.findings[0].handled, true, 'f1 应标记为已处理');
  assert.notEqual(message.findings[1].handled, true, 'f2 不能连带被标记');
});

test('重复标记是幂等的，不会重复计数', async () => {
  const { messageId } = await seedCriticMessage([finding('f1', '第一句原文')]);

  const first = await server.request(`/api/ai/messages/${messageId}/findings/handled`, {
    method: 'POST',
    body: { ids: ['f1'] },
  });
  assert.equal((await first.json()).handled, 1);

  const second = await server.request(`/api/ai/messages/${messageId}/findings/handled`, {
    method: 'POST',
    body: { ids: ['f1'] },
  });
  assert.equal((await second.json()).handled, 0);
});

test('别人的消息不能标记：一律当作不存在', async () => {
  const { messageId } = await seedCriticMessage([finding('f1', '第一句原文')]);
  const otherCookie = await server.loginAs('13900000002');

  const res = await server.requestAs(
    otherCookie,
    `/api/ai/messages/${messageId}/findings/handled`,
    { method: 'POST', body: { ids: ['f1'] } }
  );
  assert.equal(res.status, 404);
});

test('参数不合法或消息不存在时给出 400/404', async () => {
  const empty = await server.request('/api/ai/messages/whatever/findings/handled', {
    method: 'POST',
    body: { ids: [] },
  });
  assert.equal(empty.status, 400);

  const missing = await server.request('/api/ai/messages/not-exist/findings/handled', {
    method: 'POST',
    body: { ids: ['f1'] },
  });
  assert.equal(missing.status, 404);
});

test('不存在的意见 id 不改动任何条目', async () => {
  const { messageId } = await seedCriticMessage([finding('f1', '第一句原文')]);

  const res = await server.request(`/api/ai/messages/${messageId}/findings/handled`, {
    method: 'POST',
    body: { ids: ['nope'] },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).handled, 0);
});
