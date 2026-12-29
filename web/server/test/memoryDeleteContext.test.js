'use strict';

/**
 * 删除台账记忆后，写手的「记忆参考」不能再带上它。
 *
 * 背景（v1.4 线上反馈）：作者在记忆管理里删掉一条通用记忆和一条专用记忆，
 * 写手生成时的记忆参考里仍会出现同一句话。原因：台账（memories）与
 * 召回块（memory_chunks）是两套账，删除只写了墓碑、删了台账行，
 * 召回侧（conv_raw / conv_fact / conv_manual）照样能把同一份内容翻出来。
 *
 * 这里盯住：
 *   1. 删除后，三个入口（起稿 / 续写 / 侧栏对话）的 memory 事件、
 *      assembleContext 产出的 system、假模型实际收到的请求体都不含该条；
 *   2. 不误删：同一轮里保留下来的记忆仍然注入，章节召回不受影响；
 *   3. 已删除来源对应的专用记忆会失效，不再注入。
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeSidecar } = require('./fakeSidecar');

const env = setupTempEnv();

const app = require('../app');
const db = require('../database');
const { ready, all, get, run } = db;
const config = require('../config');
const aiConfig = require('../services/aiConfig');
const indexer = require('../services/memory/indexer');
const notes = require('../services/memory/notes');
const { assembleContext } = require('../services/context');

let server;
let fakeModel;
let fakeSidecar;
let originalConfig;
let originalBaseUrl;
let userId;

/** 假模型收到的请求体。断言「真正喂给模型的内容」。 */
const modelRequests = [];

// 通用记忆是跨作品共用的（work_id 为空），同一进程里多次造数据必须换文案，
// 否则第二次会被去重/墓碑挡住。每轮加一个短 token 解决。
function memoryTexts() {
  const token = crypto.randomUUID().slice(0, 8);
  return {
    deleted: `全书统一用冷峻白描，不要现代词（${token}）。`,
    kept: `林昭的左眼是义眼，不要写成普通眼睛（${token}）。`,
  };
}

/** 假 OpenAI 端点：只回一段固定 JSON，记录请求体。 */
function startFakeModel() {
  return new Promise((resolve) => {
    const sockets = new Set();
    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch (e) {
          body = {};
        }
        modelRequests.push(body);

        const content = JSON.stringify({
          action: 'comment',
          content: '好的。',
          reason: '',
          citations: [],
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content }, finish_reason: null }],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    srv.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    srv.listen(0, '127.0.0.1', () =>
      resolve({
        server: srv,
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => srv.close(done));
        },
      })
    );
  });
}

/**
 * 造一部作品：一章可召回正文 + 一章当前章 + 一轮对话。
 *
 * 对话消息里同时含「要删的」和「要留的」两句记忆；召回块是消息的原文层，
 * 两句都在里面。删除其中一条时，块要整块被挡（同一段原文不可能只抹一句），
 * 另一条靠台账注入仍然可见。
 *
 * @returns {Promise<{workId: string, chapterId: string, memoryChapterId: string, messageId: string}>}
 */
async function seedWork() {
  const texts = memoryTexts();
  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const memoryChapterId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, userId, '删除记忆回归', now, now]
  );
  const chapterBody = '林昭握着一枚青铜令牌，站在雨夜的巷口。';
  const currentBody = '林昭握着那枚青铜令牌，走向更深的雨夜。';
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      memoryChapterId,
      workId,
      '第一章',
      1,
      chapterBody,
      JSON.stringify([{ id: 'b1', type: 'paragraph', content: chapterBody }]),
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
      currentBody,
      JSON.stringify([{ id: 'b2', type: 'paragraph', content: currentBody }]),
      now,
      now,
    ]
  );
  for (const sid of [memoryChapterId, chapterId]) {
    await indexer.indexSource({ userId, workId, sourceType: 'chapter', sourceId: sid });
  }

  // 一轮对话：原文层同时含两句记忆，并且与查询词重合，确保能召回。
  const assistantText = `林昭接下来会怎么做，先让他握住令牌。${texts.deleted}保留这条：${texts.kept}`;
  await run(
    'INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [conversationId, userId, workId, '记忆删除回归', now, now]
  );
  await run(
    'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    [messageId, conversationId, 'assistant', assistantText, now]
  );
  await indexer.indexSource({
    userId,
    workId,
    sourceType: 'conv_raw',
    sourceId: messageId,
    conversationId,
    content: `作者：记住一些设定\nAI：${assistantText}`,
  });

  // 真实写入路径：抽取/手动记入 → 台账 + 来源记录。
  await notes.recordItems({
    userId,
    workId,
    chapterId,
    items: [
      { text: texts.deleted, scope: 'general' },
      { text: texts.kept, scope: 'general' },
    ],
    origin: 'manual',
    sourceMessageId: messageId,
  });

  return { workId, chapterId, memoryChapterId, messageId, texts };
}

/** 按文本取台账行 id。 */
async function memoryIdOf(text) {
  const row = await get('SELECT id FROM memories WHERE user_id = ? AND text = ?', [userId, text]);
  assert.ok(row, `台账里应当有这条记忆：${text}`);
  return row.id;
}

/** 发一条对话，收集 SSE 事件。 */
async function chat(body) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { roleKey: 'writer', scope: 'chapter', ...body },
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

/** 三个入口共用 /api/ai/chat，这里按真实请求形状区分。 */
const ENTRIES = [
  { label: '起稿', body: { message: '按任务书起稿本章', chapterMode: '' } },
  { label: '续写', body: { message: '接着最后一段往下写', chapterMode: 'continue' } },
  { label: '侧栏对话', body: { message: '林昭接下来会怎么做' } },
];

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

  fakeSidecar = await startFakeSidecar();
  originalBaseUrl = config.vikingBaseUrl;
  config.vikingBaseUrl = fakeSidecar.url;

  server = await startServer(app);
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '测试服务应当已注册默认用户');
  userId = user.id;
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (fakeSidecar) await fakeSidecar.close();
  if (originalConfig) aiConfig.updateConfig(originalConfig);
  if (originalBaseUrl) config.vikingBaseUrl = originalBaseUrl;
  env.cleanup();
});

test('三个入口：删除台账记忆后，记忆参考与模型请求都不再带上它', async () => {
  for (const entry of ENTRIES) {
    const { workId, chapterId, texts } = await seedWork();
    const deletedId = await memoryIdOf(texts.deleted);

    // 正控制：删除前必须真的召回这一块，否则「删除后没有」证明不了任何事。
    modelRequests.length = 0;
    const before = await chat({ ...entry.body, workId, chapterId });
    const beforeMemory = before.find((e) => e.type === 'memory');
    assert.ok(beforeMemory, `[${entry.label}] 应当下发 memory 事件`);
    assert.strictEqual(beforeMemory.degraded, false, `[${entry.label}] 不能是降级结果`);
    assert.ok(
      beforeMemory.refs.some((ref) => String(ref.preview).includes(texts.deleted)),
      `[${entry.label}] 删除前应当召回含该记忆的块`
    );

    const delRes = await server.request('/api/memories/delete', {
      method: 'POST',
      body: { ids: [deletedId] },
    });
    assert.strictEqual(delRes.status, 200, `[${entry.label}] 删除接口应当成功`);
    const delBody = await delRes.json();
    assert.strictEqual(delBody.removed, 1, `[${entry.label}] 应当删掉一条`);
    assert.ok(delBody.blocked >= 1, `[${entry.label}] 应当同步挡掉召回块`);

    // 删除后：memory 事件、装配出的 system、模型请求体都不含这条。
    modelRequests.length = 0;
    const after = await chat({ ...entry.body, workId, chapterId });
    const afterMemory = after.find((e) => e.type === 'memory');
    assert.ok(afterMemory, `[${entry.label}] 仍然要下发 memory 事件`);
    assert.strictEqual(afterMemory.degraded, false, `[${entry.label}] 不能靠降级让用例变绿`);
    assert.ok(
      !afterMemory.refs.some((ref) => String(ref.preview).includes(texts.deleted)),
      `[${entry.label}] 删除后 memory 事件不能含该条`
    );
    assert.ok(
      !afterMemory.refs.some((ref) => String(ref.preview).includes(texts.kept)),
      `[${entry.label}] 同一块原文被整块挡掉，另一条不该从这块里漏出来`
    );

    const context = await assembleContext({
      workId,
      chapterId,
      roleKey: 'writer',
      userId,
      memoryRefs: afterMemory.refs,
    });
    const systemText = String(context.messages[0].content || '');
    assert.ok(
      !systemText.includes(texts.deleted),
      `[${entry.label}] 写手 system 不能含已删除记忆`
    );

    assert.ok(modelRequests.length > 0, `[${entry.label}] 假模型应当收到请求`);
    const modelText = JSON.stringify(modelRequests);
    assert.ok(
      !modelText.includes(texts.deleted),
      `[${entry.label}] 模型实际收到的请求体不能含已删除记忆`
    );
    // 不误删：同一轮保留的那条仍要注入。它来自台账，不依赖被挡掉的召回块。
    assert.ok(
      modelText.includes(texts.kept),
      `[${entry.label}] 同一轮保留的记忆仍然要注入`
    );
  }
});

test('不误删：删除一条记忆不影响章节正文的召回', async () => {
  const { workId, chapterId, memoryChapterId, texts } = await seedWork();
  const deletedId = await memoryIdOf(texts.deleted);

  const before = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const beforeMemory = before.find((e) => e.type === 'memory');
  assert.ok(
    beforeMemory.refs.some((ref) => ref.sourceId === memoryChapterId),
    '删除前应当召回第一章正文'
  );

  await server.request('/api/memories/delete', { method: 'POST', body: { ids: [deletedId] } });

  const after = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const afterMemory = after.find((e) => e.type === 'memory');
  assert.ok(
    afterMemory.refs.some((ref) => ref.sourceId === memoryChapterId),
    '删除记忆不能连带挡掉章节正文的召回'
  );
  assert.ok(
    !afterMemory.refs.some((ref) => String(ref.preview).includes(texts.deleted)),
    '被删的那条仍然不能再出现'
  );
});

test('派生记忆失效：删除章节后，章节级专用记忆不再注入', async () => {
  const workId = crypto.randomUUID();
  const keptChapterId = crypto.randomUUID();
  const doomedChapterId = crypto.randomUUID();
  const now = new Date().toISOString();
  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, userId, '派生记忆失效', now, now]
  );
  for (const [id, seq, title] of [
    [doomedChapterId, 1, '要删的章'],
    [keptChapterId, 2, '保留的章'],
  ]) {
    await run(
      `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, workId, title, seq, '正文。', '[]', now, now]
    );
  }

  const derivedText = '这一章的约定只在第一章有效。';
  const created = await notes.createManual({
    userId,
    workId,
    scope: 'chapter',
    sourceType: 'chapter',
    sourceId: doomedChapterId,
    text: derivedText,
  });
  assert.deepStrictEqual(created, { ok: true });

  const before = await notes.loadForContext({ userId, workId, chapterId: doomedChapterId });
  assert.ok(
    before.some((note) => note.text === derivedText),
    '删除前，章节级专用记忆应当注入'
  );

  const delRes = await server.request(`/api/chapters/${doomedChapterId}`, { method: 'DELETE' });
  assert.strictEqual(delRes.status, 200);

  const after = await notes.loadForContext({ userId, workId, chapterId: keptChapterId });
  assert.ok(
    !after.some((note) => note.text === derivedText),
    '章节删除后，派生记忆不能再注入'
  );
  const rows = await all(
    'SELECT status FROM memories WHERE user_id = ? AND source_type = ? AND source_id = ?',
    [userId, 'chapter', doomedChapterId]
  );
  assert.ok(rows.length >= 1);
  assert.ok(
    rows.every((row) => row.status === 'invalid'),
    '派生记忆应当被标成失效，而不是悄悄留着'
  );
});
