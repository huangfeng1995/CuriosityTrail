'use strict';

/**
 * 正文批注造数契约 + 「接受这一处」真路径的后端回归。
 *
 * 背景：E2E 需要在临时库里有一条「含 findings 的 assistant 消息」，
 * 而这条消息是 sqlite3 直写的，不经过 critic 链路。直写最容易出的问题是
 * 形状与真实产出不一致（少 suggestion、blockId 写成 draft:pN…），
 * 前端于是静默把批注丢掉，E2E 却「绿」了——测了个假页面。
 *
 * 这里把这条风险变成确定性检查：
 *   ① seed 的 finding 字段集合/类型，必须与真 critic 链路落库的形状完全一致；
 *   ② 直写的消息经公开消息接口读回，findings 必须逐字段原样返回；
 *   ③ 假模型 + 真实 POST /api/ai/inline：只把锚定句交给模型，返回的也只是这一句。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');
const {
  SEED_BLOCKS,
  SEED_ANCHOR_QUOTE,
  SEED_REPLACEMENT,
  SEED_FINDINGS,
  SEED_MESSAGE,
  buildSeedPayload,
} = require('./fixtures/inlineNotesSeed');

// 必须在 require 业务模块之前设好 DATA_DIR
const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const aiConfig = require('../services/aiConfig');

let server;
let fakeModel;
let originalConfig;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一部属于当前登录用户的作品与章节（正文用 seed 块）。 */
async function seedChapter() {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  const workId = `work-notes-${crypto.randomUUID()}`;
  const chapterId = crypto.randomUUID();
  const now = new Date().toISOString();
  const body = SEED_BLOCKS.map((block) => block.content).join('\n');

  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '批注造数作品', '', '', '', 0, ?, ?)`,
    [workId, user.id, now, now]
  );
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章 雨夜（批注造数）', 1, '', 'draft', ?, ?, '', 0, ?, ?)`,
    [chapterId, workId, body, JSON.stringify(SEED_BLOCKS), now, now]
  );

  return { workId, chapterId, userId: user.id };
}

/** 发一条消息，收集整条 SSE 流里的事件（与 aiChat.test 同口径）。 */
async function chat(message, extra = {}) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message, roleKey: 'critic', ...extra },
  });
  assert.strictEqual(res.status, 200);

  const text = await res.text();
  return text
    .split('\n\n')
    .filter((chunk) => chunk.trim().startsWith('data:'))
    .map((chunk) => {
      const payload = chunk.slice(5).trim();
      return payload === '[DONE]' ? { type: 'done' } : JSON.parse(payload);
    });
}

test.before(async () => {
  await ready;
  fakeModel = await startFakeModel();
  const { port } = fakeModel.server.address();

  originalConfig = JSON.parse(JSON.stringify(aiConfig.getConfig()));
  aiConfig.updateConfig({
    provider: 'deepseek',
    deepseek: {
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'deepseek-flash',
      thinking: false,
    },
  });

  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) aiConfig.updateConfig(originalConfig);
  env.cleanup();
});

// ---------------------------------------------------------------------------
// ① seed 形状 == 真 critic 链路产出形状
// ---------------------------------------------------------------------------

test('seed 的 finding 形状与真 critic 链路落库的形状一致', async () => {
  fakeModel.setDefault({
    content: JSON.stringify({
      action: 'comment',
      content: '问题清单：\n1. 开场信息太满。',
      reason: '开场信息太满',
      citations: [],
      findings: [
        {
          id: 'f1',
          blockId: 'blk-rain-2',
          quote: SEED_ANCHOR_QUOTE,
          text: '「砸出」太重，雨声应当是轻的。',
          suggestion: '换成「溅起」，收一点力度',
          severity: 'advice',
        },
      ],
    }),
  });

  // 等后台任务（记忆索引 / 事实抽取）把模型调用排空，免得抢走这一次响应。
  await sleep(50);
  const events = await chat('审一下这一章');
  const done = events.find((event) => event.type === 'done' && event.conversationId);
  assert.ok(done, '正常审稿要带回 conversationId，才能读回落库消息');

  const res = await server.request(`/api/ai/conversations/${done.conversationId}/messages`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  const assistant = body.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant, '应当能读回审稿人的消息');
  assert.strictEqual(assistant.roleKey, SEED_MESSAGE.roleKey);
  assert.strictEqual(assistant.action, SEED_MESSAGE.action);

  const realFinding = assistant.findings[0];
  assert.ok(realFinding, '真链路必须落出一条 finding');
  const seedFinding = SEED_FINDINGS[0];

  // 字段集合必须完全相同：多一个字段（seed 少写）或少一个字段（seed 多写）
  // 都说明两边已经走样，E2E 造的就不是真实形状了。
  assert.deepStrictEqual(
    Object.keys(seedFinding).sort(),
    Object.keys(realFinding).sort(),
    'seed finding 的字段集合必须与真 critic 链路一致'
  );
  for (const key of Object.keys(seedFinding)) {
    assert.strictEqual(
      typeof seedFinding[key],
      typeof realFinding[key],
      `字段 ${key} 的类型要与真链路一致`
    );
  }
  // 逐字引用原文是批注能锚定到正文的前提，seed 不能写成概括句。
  assert.strictEqual(seedFinding.quote, realFinding.quote);
  assert.ok(SEED_BLOCKS.some((block) => block.id === seedFinding.blockId), 'seed 的 blockId 必须是真实正文块');
});

// ---------------------------------------------------------------------------
// ② 直写临时库的 seed，经公开消息接口读回仍原样
// ---------------------------------------------------------------------------

test('直写的 seed 消息经公开消息接口往返后 findings 原样', async () => {
  const { userId } = await seedChapter();
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const now = new Date().toISOString();
  const payload = buildSeedPayload();

  await run(
    `INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
     VALUES (?, ?, NULL, '批注造数', ?, ?)`,
    [conversationId, userId, now, now]
  );
  await run(
    `INSERT INTO messages
       (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
     VALUES (?, ?, 'assistant', ?, 'critic', 'comment', ?, '[]', ?, 'complete')`,
    [messageId, conversationId, SEED_MESSAGE.content, JSON.stringify(payload), now]
  );

  const res = await server.request(`/api/ai/conversations/${conversationId}/messages`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  const assistant = body.messages.find((m) => m.id === messageId);
  assert.ok(assistant, '直写的消息必须能通过公开接口读回');
  assert.strictEqual(assistant.roleKey, 'critic');
  assert.strictEqual(assistant.action, 'comment');
  assert.deepStrictEqual(assistant.findings, SEED_FINDINGS, 'findings 要逐字段原样返回');
});

// ---------------------------------------------------------------------------
// ③ 假模型 + 真实 /api/ai/inline：只把锚定句交给模型
// ---------------------------------------------------------------------------

test('接受这一处：selection 只含锚定句，返回的也只是改好的这一句', async () => {
  const { workId, chapterId } = await seedChapter();
  fakeModel.setDefault({
    content: JSON.stringify({ action: 'replace', content: SEED_REPLACEMENT, reason: '' }),
    finishReason: 'stop',
  });

  const res = await server.request('/api/ai/inline', {
    method: 'POST',
    body: {
      action: 'rewrite',
      instruction: '批注：「砸出」太重，雨声应当是轻的。\n只输出替换这一句的正文。',
      selection: SEED_ANCHOR_QUOTE,
      blockId: 'blk-rain-2',
      blocks: SEED_BLOCKS,
      workId,
      chapterId,
      roleKey: 'editor',
      useMemory: false,
    },
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.action, 'replace');
  assert.strictEqual(body.content, SEED_REPLACEMENT);
  // 句级改写只该拿到那一句；把整段塞进去会让模型复述上下文。
  assert.ok(!body.content.includes('陈默把伞收了'), '返回内容不能带锚定句之外的正文');
  assert.ok(!body.content.includes('\n'), '句级改写不能返回多行');

  const sent = fakeModel.calls[fakeModel.calls.length - 1];
  const lastUser = sent.messages[sent.messages.length - 1];
  assert.strictEqual(lastUser.content, SEED_ANCHOR_QUOTE, '发给模型的用户消息必须逐字等于锚定句');
  const sentText = JSON.stringify(sent.messages);
  assert.ok(!sentText.includes('draft:'), '请求体里绝不能出现待定稿合成 id');
});
