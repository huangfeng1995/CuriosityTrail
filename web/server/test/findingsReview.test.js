'use strict';

/**
 * 审稿意见「忽略 / 申诉」的回归测试。
 *
 * 意见本体在 messages.payload.findings 里，原先没有任何处理状态：
 * 忽略只是前端内存里的一次过滤，刷新就复活；申诉连落点都没有。
 * 这里验证 finding_reviews 的落库、幂等覆盖、归属校验，
 * 以及读消息时把状态贴回 findings（刷新后仍然生效）。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const app = require('../app');
const { ready, all, get, run } = require('../database');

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
    [messageId, conversationId, '审稿意见', JSON.stringify({ action: 'comment', findings }), now]
  );

  return { conversationId, messageId, userId: user.id };
}

function finding(id, quote, severity = 'advice') {
  return { id, quote, text: `关于 ${id} 的意见`, severity };
}

/** 读回消息，取出某条意见。 */
async function readFinding(conversationId, messageId, findingId) {
  const res = await server.request(`/api/ai/conversations/${conversationId}/messages`);
  assert.equal(res.status, 200);
  const detail = await res.json();
  const message = detail.messages.find((m) => m.id === messageId);
  assert.ok(message, '消息应当仍在历史里');
  return message.findings.find((item) => String(item.id) === findingId);
}

test('忽略必须写理由；未知处理方式直接拒绝', async () => {
  const { messageId } = await seedCriticMessage([finding('f1', '第一句原文')]);

  const noReason = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'ignored', reason: '   ' },
  });
  assert.equal(noReason.status, 400);
  assert.match((await noReason.json()).error, /为什么忽略/);

  const badVerdict = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'deleted', reason: '不想看' },
  });
  assert.equal(badVerdict.status, 400);
});

test('忽略落库：刷新后消息里仍是已忽略，并带着理由', async () => {
  const { conversationId, messageId } = await seedCriticMessage([
    finding('f1', '第一句原文', 'hard'),
    finding('f2', '第二句原文', 'advice'),
  ]);

  const res = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'ignored', reason: '这句是有意留白' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.review.verdict, 'ignored');

  const f1 = await readFinding(conversationId, messageId, 'f1');
  assert.equal(f1.review.verdict, 'ignored');
  assert.equal(f1.review.reason, '这句是有意留白');
  // 硬伤/建议分层随 payload 读回，不能被处理记录覆盖掉
  assert.equal(f1.severity, 'hard');

  const f2 = await readFinding(conversationId, messageId, 'f2');
  assert.equal(f2.review, undefined, '另一条意见不能被连带忽略');
});

test('重复处理只更新同一条记录，不会堆出第二条', async () => {
  const { conversationId, messageId, userId } = await seedCriticMessage([
    finding('f1', '第一句原文'),
  ]);

  await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'ignored', reason: '第一次理由' },
  });
  await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'ignored', reason: '改口后的理由' },
  });

  const rows = await get(
    'SELECT reason FROM finding_reviews WHERE user_id = ? AND message_id = ? AND finding_id = ?',
    [userId, messageId, 'f1']
  );
  assert.equal(rows.reason, '改口后的理由');

  const f1 = await readFinding(conversationId, messageId, 'f1');
  assert.equal(f1.review.reason, '改口后的理由');
});

test('申诉保留理由；没有可用模型时如实说明，回应可后补', async () => {
  const { conversationId, messageId, userId } = await seedCriticMessage([
    finding('f1', '第一句原文', 'hard'),
  ]);

  // 把模型指到一个没人监听的端口：模拟「没有可用模型」，
  // 不去碰本机可能正在跑的 Ollama。
  const aiConfig = require('../services/aiConfig');
  const originalConfig = aiConfig.getConfig;
  aiConfig.getConfig = () => ({
    provider: 'openaiCompat',
    deepseek: { apiKey: '' },
    openaiCompat: { apiKey: '', baseUrl: '' },
    ollama: { baseUrl: 'http://127.0.0.1:1', model: 'qwen2.5:7b' },
  });

  let res;
  try {
    res = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
      method: 'POST',
      body: { findingId: 'f1', verdict: 'appealed', reason: '这里不是漏洞，前文交代过' },
    });
  } finally {
    aiConfig.getConfig = originalConfig;
  }
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.review.verdict, 'appealed');
  // 测试环境没有配模型：理由必须留下，回应缺失要说清楚
  assert.ok(body.replyError, '没有模型时应当给出原因');

  const f1 = await readFinding(conversationId, messageId, 'f1');
  assert.equal(f1.review.verdict, 'appealed');
  assert.equal(f1.review.reason, '这里不是漏洞，前文交代过');

  // 有回应时（模拟模型已回）刷新后能看到原文
  await run(
    'UPDATE finding_reviews SET reply = ? WHERE user_id = ? AND message_id = ? AND finding_id = ?',
    ['前文确实交代过，这条我撤回。', userId, messageId, 'f1']
  );
  const refreshed = await readFinding(conversationId, messageId, 'f1');
  assert.equal(refreshed.review.reply, '前文确实交代过，这条我撤回。');
});

test('拒绝 / 已解决：不要求理由，落库后原样贴回', async () => {
  const { conversationId, messageId } = await seedCriticMessage([
    finding('f1', '第一句原文', 'hard'),
    finding('f2', '第二句原文'),
  ]);

  const rejected = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f1', verdict: 'rejected' },
  });
  assert.equal(rejected.status, 200, '拒绝是 quick click，不该逼作者写理由');
  assert.equal((await rejected.json()).review.verdict, 'rejected');

  const resolved = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'f2', verdict: 'resolved', reason: '已按这条改完' },
  });
  assert.equal(resolved.status, 200);

  const f1 = await readFinding(conversationId, messageId, 'f1');
  assert.equal(f1.review.verdict, 'rejected', '刷新后仍要读到 rejected');
  assert.equal(f1.review.reason, '');

  const f2 = await readFinding(conversationId, messageId, 'f2');
  assert.equal(f2.review.verdict, 'resolved', '刷新后仍要读到 resolved');
  assert.equal(f2.review.reason, '已按这条改完');
});

test('删作品：审稿意见处理记录一并清掉', async () => {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '待删除的作品', '', '', '', 0, ?, ?)`,
    [workId, user.id, now, now]
  );
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );
  await run(
    `INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
     VALUES (?, ?, ?, '审稿', ?, ?)`,
    [conversationId, user.id, workId, now, now]
  );
  await run(
    `INSERT INTO messages
       (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
     VALUES (?, ?, 'assistant', '审稿意见', 'critic', 'comment', ?, '[]', ?, 'complete')`,
    [messageId, conversationId, JSON.stringify({ action: 'comment', findings: [finding('f1', '第一句原文')] }), now]
  );
  await run(
    `INSERT INTO finding_reviews
       (id, user_id, work_id, chapter_id, message_id, finding_id,
        verdict, reason, reply, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'f1', 'rejected', '', '', ?, ?)`,
    [crypto.randomUUID(), user.id, workId, chapterId, messageId, now, now]
  );

  const res = await server.request(`/api/works/${workId}`, { method: 'DELETE' });
  assert.equal(res.status, 200);

  const reviews = await all('SELECT id FROM finding_reviews WHERE work_id = ?', [workId]);
  assert.equal(reviews.length, 0, '升级库上外键未开启，必须显式清理');
  const messages = await all('SELECT id FROM messages WHERE id = ?', [messageId]);
  assert.equal(messages.length, 0);
});

test('别人的消息与不存在的意见一律当作不存在', async () => {
  const { messageId } = await seedCriticMessage([finding('f1', '第一句原文')]);
  const otherCookie = await server.loginAs('13900000003');

  const res = await server.requestAs(
    otherCookie,
    `/api/ai/messages/${messageId}/findings/review`,
    { method: 'POST', body: { findingId: 'f1', verdict: 'ignored', reason: '不想看' } }
  );
  assert.equal(res.status, 404);

  const missing = await server.request(`/api/ai/messages/${messageId}/findings/review`, {
    method: 'POST',
    body: { findingId: 'nope', verdict: 'ignored', reason: '不想看' },
  });
  assert.equal(missing.status, 404);
});
