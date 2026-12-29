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
    special: `本章只写雨夜这一夜，不要切到白天（${token}）。`,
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

  // 手动记入的另一层：块正文就是这条消息本身。
  await indexer.indexSource({
    userId,
    workId,
    sourceType: 'conv_manual',
    sourceId: messageId,
    conversationId,
    content: assistantText,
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

  // 一条专用记忆（章节作用域），确认它同样会从写手上下文里消失。
  const special = await notes.createManual({
    userId,
    workId,
    scope: 'chapter',
    sourceType: 'chapter',
    sourceId: chapterId,
    text: texts.special,
  });
  assert.deepStrictEqual(special, { ok: true });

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

/**
 * 删「一条通用 + 一条专用」后，走一个入口，检查记忆事件 / system / 模型请求。
 *
 * @param {{label: string, body: object}} entry
 */
async function runEntry(entry) {
  const { workId, chapterId, texts } = await seedWork();
  const deletedId = await memoryIdOf(texts.deleted);
  const specialId = await memoryIdOf(texts.special);

  // 正控制：删除前通用记忆要真的被召回，专用记忆要真的注入。
  modelRequests.length = 0;
  const before = await chat({ ...entry.body, workId, chapterId });
  const beforeMemory = before.find((e) => e.type === 'memory');
  assert.ok(beforeMemory, `[${entry.label}] 应当下发 memory 事件`);
  assert.strictEqual(beforeMemory.degraded, false, `[${entry.label}] 不能是降级结果`);
  assert.ok(
    beforeMemory.refs.some((ref) => String(ref.preview).includes(texts.deleted)),
    `[${entry.label}] 删除前应当召回含通用记忆的块`
  );
  const beforeModel = JSON.stringify(modelRequests);
  assert.ok(beforeModel.includes(texts.deleted), `[${entry.label}] 删除前模型应看到通用记忆`);
  assert.ok(beforeModel.includes(texts.special), `[${entry.label}] 删除前模型应看到专用记忆`);

  // 真实删除流程：一次请求同时删掉一条通用 + 一条专用。
  const delRes = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: [deletedId, specialId] },
  });
  assert.strictEqual(delRes.status, 200, `[${entry.label}] 删除接口应当成功`);
  const delBody = await delRes.json();
  assert.strictEqual(delBody.removed, 2, `[${entry.label}] 应当删掉两条`);
  assert.ok(delBody.blocked >= 1, `[${entry.label}] 通用记忆应同步挡掉召回块`);

  // 删除后：memory 事件、装配出的 system、模型请求体都不含这两条。
  modelRequests.length = 0;
  const after = await chat({ ...entry.body, workId, chapterId });
  const afterMemory = after.find((e) => e.type === 'memory');
  assert.ok(afterMemory, `[${entry.label}] 仍然要下发 memory 事件`);
  assert.strictEqual(afterMemory.degraded, false, `[${entry.label}] 不能靠降级让用例变绿`);
  assert.ok(
    !afterMemory.refs.some((ref) => String(ref.preview).includes(texts.deleted)),
    `[${entry.label}] 删除后 memory 事件不能含通用记忆`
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
  assert.ok(!systemText.includes(texts.deleted), `[${entry.label}] 写手 system 不能含通用记忆`);
  assert.ok(!systemText.includes(texts.special), `[${entry.label}] 写手 system 不能含专用记忆`);

  assert.ok(modelRequests.length > 0, `[${entry.label}] 假模型应当收到请求`);
  const modelText = JSON.stringify(modelRequests);
  assert.ok(!modelText.includes(texts.deleted), `[${entry.label}] 模型请求不能含通用记忆`);
  assert.ok(!modelText.includes(texts.special), `[${entry.label}] 模型请求不能含专用记忆`);
  // 不误删：同一轮保留的那条仍要注入。它来自台账，不依赖被挡掉的召回块。
  assert.ok(modelText.includes(texts.kept), `[${entry.label}] 同一轮保留的记忆仍然要注入`);
}

for (const entry of ENTRIES) {
  test(`入口「${entry.label}」：删一条通用 + 一条专用后，写手上下文都不再带上`, async () => {
    await runEntry(entry);
  });
}

test('历史删除（只剩墓碑 hash、没有排除行）：写手记忆参考也不再带出', async () => {
  const token = crypto.randomUUID().slice(0, 8);
  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const memoryChapterId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const now = new Date().toISOString();
  const text = `升级前删掉的通用偏好：林昭的令牌要冷峻处理（${token}）。`;

  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, userId, '历史删除回归', now, now]
  );
  for (const [id, seq, title, body] of [
    [memoryChapterId, 1, '第一章', '林昭握着一枚青铜令牌，站在雨夜的巷口。'],
    [chapterId, 2, '第二章', '林昭握着那枚青铜令牌，走向更深的雨夜。'],
  ]) {
    await run(
      `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, workId, title, seq, body, JSON.stringify([{ id: `b${seq}`, type: 'paragraph', content: body }]), now, now]
    );
  }
  await run(
    'INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [conversationId, userId, workId, '历史删除回归', now, now]
  );
  await run(
    'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    [messageId, conversationId, 'assistant', text, now]
  );
  // 手动记入的真实形态：块正文就是这条消息本身。
  for (const sourceType of ['conv_raw', 'conv_manual']) {
    await indexer.indexSource({
      userId,
      workId,
      sourceType,
      sourceId: messageId,
      conversationId,
      content: sourceType === 'conv_raw' ? `作者：记住这句\nAI：${text}` : text,
    });
  }
  await notes.recordItems({
    userId,
    workId,
    chapterId,
    items: [{ text, scope: 'general' }],
    origin: 'manual',
    sourceMessageId: messageId,
  });
  const memoryId = await memoryIdOf(text);

  // 正控制：删除前能召回。
  const before = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const beforeMemory = before.find((e) => e.type === 'memory');
  assert.ok(
    beforeMemory.refs.some((ref) => String(ref.preview).includes(text)),
    '历史删除前应当能召回这条'
  );

  // 模拟升级前的删除：只写墓碑、删行，没有 memory_exclusions。
  await run('DELETE FROM memory_provenance WHERE user_id = ? AND memory_id = ?', [userId, memoryId]);
  await run('DELETE FROM memories WHERE user_id = ? AND id = ?', [userId, memoryId]);
  await run(
    'INSERT OR IGNORE INTO memory_tombstones (user_id, content_hash, created_at) VALUES (?, ?, ?)',
    [userId, notes.hashText(text), new Date().toISOString()]
  );
  const exclusions = await all(
    `SELECT id FROM memory_exclusions WHERE user_id = ? AND source_id = ?`,
    [userId, messageId]
  );
  assert.strictEqual(exclusions.length, 0, '历史删除路径不应有排除行');

  modelRequests.length = 0;
  const after = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const afterMemory = after.find((e) => e.type === 'memory');
  assert.ok(afterMemory, '仍然要下发 memory 事件');
  assert.strictEqual(afterMemory.degraded, false, '不能靠降级让用例变绿');
  assert.ok(
    !afterMemory.refs.some((ref) => String(ref.preview).includes(text)),
    '只剩 hash 的历史条目也不能再进入记忆参考'
  );
  assert.ok(
    !JSON.stringify(modelRequests).includes(text),
    '只剩 hash 的历史条目也不能进模型请求'
  );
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

test('删除失败：级联写入抛错时整批回滚，接口报错且没有半删除', async () => {
  const { messageId, texts } = await seedWork();
  const deletedId = await memoryIdOf(texts.deleted);
  const specialId = await memoryIdOf(texts.special);
  const ids = [deletedId, specialId];

  const countMemories = async () =>
    (await all('SELECT id FROM memories WHERE user_id = ? AND id IN (?, ?)', [userId, ...ids]))
      .length;
  const countProvenance = async () =>
    (
      await get(
        'SELECT COUNT(*) AS n FROM memory_provenance WHERE user_id = ? AND memory_id IN (?, ?)',
        [userId, ...ids]
      )
    ).n;
  const countTombstones = async () =>
    (await get('SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?', [userId])).n;
  const countExclusions = async () =>
    (
      await get('SELECT COUNT(*) AS n FROM memory_exclusions WHERE user_id = ? AND source_id = ?', [
        userId,
        messageId,
      ])
    ).n;

  assert.strictEqual(await countMemories(), 2, '删除前应当有两条记忆');
  const beforeProv = await countProvenance();
  const beforeTomb = await countTombstones();
  assert.strictEqual(await countExclusions(), 0, '删除前不应有级联排除行');

  // 让级联写排除行时真的抛错：把表临时改名，命中 addTombstone 之后的写块步骤。
  await run('ALTER TABLE memory_exclusions RENAME TO memory_exclusions_fail_inject');
  try {
    const res = await server.request('/api/memories/delete', {
      method: 'POST',
      body: { ids },
    });
    const body = await res.json();
    assert.strictEqual(res.status, 500, '级联失败必须返回 500，不能假装成功');
    assert.strictEqual(body.code, 'MEMORY_DELETE_FAILED');
    assert.match(String(body.error || ''), /删除失败/, '错误体要能直接展示给作者');
  } finally {
    await run('ALTER TABLE memory_exclusions_fail_inject RENAME TO memory_exclusions');
  }

  // 整批回滚：不能出现「墓碑写了、行删了、排除没写」的半状态。
  assert.strictEqual(await countMemories(), 2, '失败后不能有任何一条被删掉');
  assert.strictEqual(await countProvenance(), beforeProv, '来源记录必须一起回滚');
  assert.strictEqual(await countTombstones(), beforeTomb, '墓碑必须一起回滚');
  assert.strictEqual(await countExclusions(), 0, '排除行也不能留下半截');

  // 故障排除后重试应当一次成功，证明失败没有把连接或事务搞坏。
  const retry = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids },
  });
  assert.strictEqual(retry.status, 200, '恢复后重试应当成功');
  const retryBody = await retry.json();
  assert.strictEqual(retryBody.removed, 2, '重试应当删掉两条');
  assert.ok(retryBody.blocked >= 1, '重试时级联排除要真正写进去');
  assert.strictEqual(await countMemories(), 0, '重试后两条都应删除');
  assert.ok((await countExclusions()) >= 1, '重试后应当有级联排除行');
});
