'use strict';

/**
 * 记忆召回在对话链路里的集成测试。
 *
 * 盯住三件事：
 *  1. **memory 事件在第一个 token 之前到达** —— 作者要先看到"参考了什么"，
 *     再看到答案。迟了就成了事后补注。
 *  2. **作者能控制**：useMemory=false 就一条都不召回；
 *     excludeRefIds 命中的条目不参与这次生成。
 *  3. **重生成不污染历史**：剔除记忆后重新生成，
 *     旧的问答要真的从历史里消失，而不是叠在上面。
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

let server;
let fakeModel;
let fakeSidecar;
let originalConfig;
let originalBaseUrl;

/**
 * 登录测试服务用的那个用户的 id。
 *
 * 必须用真正登录的那个用户：作品的归属、URI 前缀、召回过滤
 * 全都按 user_id 走。拿一个数据库里有、但没登录的用户造数据，
 * 召回会理所当然地一条都捞不到。
 */
let testUserId = '';

/** 当前这轮伪造的模型回复 */
let behavior = null;

/**
 * 假模型收到的请求体。
 *
 * 验收 AC-02 要证明「被剔除的块正文没有进模型请求」——
 * 只断言 memory 事件还不够：事件是给作者看的，真正喂给模型的是请求体。
 */
const modelRequests = [];

/** 当前使用的会话 id。同一作品内的多次对话共用一个会话。 */
let conversationId = '';

/**
 * 假的 OpenAI 兼容端点。跟 aiChat.test.js 一样，但更简单：
 * 只回一段固定的 JSON 正文。
 */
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

        const b = behavior || { content: '' };

        if (!body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: b.content || '' }, finish_reason: 'stop' }],
            })
          );
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        if (b.content) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: b.content }, finish_reason: null }],
            })}\n\n`
          );
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: 'stop' }],
          })}\n\n`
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
 * 发一条消息，收集整条 SSE 流里的事件。
 *
 * 会话 id 自动接续：连续几轮对话必须落在同一个 conversation 里，
 * 否则"重新生成时替换旧问答"根本无从谈起——服务端找不到上一版。
 *
 * @param {object} body
 * @returns {Promise<Array>} 事件列表
 */
async function chat(body) {
  const payload = { roleKey: 'writer', ...body };
  if (conversationId) payload.conversationId = conversationId;

  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: payload,
  });
  assert.strictEqual(res.status, 200);

  const text = await res.text();
  const events = text
    .split('\n\n')
    .filter((chunk) => chunk.trim().startsWith('data:'))
    .map((chunk) => {
      const payloadText = chunk.slice(5).trim();
      return payloadText === '[DONE]' ? { type: 'done' } : JSON.parse(payloadText);
    });

  const done = events.find((e) => e.type === 'done');
  if (done && done.conversationId) {
    conversationId = done.conversationId;
  }
  return events;
}

/**
 * 造一部作品 + 两章正文，并立刻建好索引。
 *
 * 作品挂在登录用户名下——归属不对的话召回会按 user_id 过滤掉。
 *
 * **两章是必须的**：召回时会排除「当前章」（正文已经全量注进上下文了，
 * 召回它没有意义）。只种一章的话，那唯一一章就是当前章，
 * 结果一条都召不回来，测的就不是召回而是"排除"了。
 *
 * @param {string} body 旧章正文（这一章才是召回得出来的）
 * @param {object} [options]
 * @param {number} [options.memorySeq] 可召回那一章的序号。默认 1（当前章的前一章）；
 *   需要排除「上一章原文注入」这条干扰路径时，把它放到当前章之后（如 5）。
 * @returns {Promise<{workId: string, chapterId: string, memoryChapterId: string}>}
 *   `chapterId` 是当前章，`memoryChapterId` 是可召回的旧章
 */
async function seedIndexedWork(body, { memorySeq = 1 } = {}) {
  const workId = crypto.randomUUID();
  const chapterId = crypto.randomUUID();
  const memoryChapterId = crypto.randomUUID();
  const now = new Date().toISOString();

  // 新作品 = 新会话。不同作品混在一个会话里，历史会串味。
  conversationId = '';

  await run(
    'INSERT INTO works (id, user_id, title, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    [workId, testUserId, '雾港', now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, content, blocks, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      memoryChapterId,
      workId,
      '第一章',
      memorySeq,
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
    await indexer.indexSource({
      userId: testUserId,
      workId,
      sourceType: 'chapter',
      sourceId,
    });
  }

  return { workId, chapterId, memoryChapterId };
}

/**
 * 当前会话里的消息。
 * @returns {Promise<Array>}
 */
function conversationMessages() {
  return all(
    'SELECT id, role, content FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid',
    [conversationId]
  );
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

  fakeSidecar = await startFakeSidecar();
  originalBaseUrl = config.vikingBaseUrl;
  config.vikingBaseUrl = fakeSidecar.url;

  server = await startServer(app);

  // 拿真正登录的那个用户的 id
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '测试服务应当已注册默认用户');
  testUserId = user.id;
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (fakeSidecar) await fakeSidecar.close();
  if (originalConfig) aiConfig.updateConfig(originalConfig);
  if (originalBaseUrl) config.vikingBaseUrl = originalBaseUrl;
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 记忆事件
// ---------------------------------------------------------------------------

test('召回：对话时会下发 memory 事件并带上来源标签', async () => {
  behavior = {
    content: JSON.stringify({
      action: 'comment',
      content: '林昭把令牌攥紧了些。',
      reason: '接上文',
      citations: [],
    }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const events = await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
  });

  const memory = events.find((e) => e.type === 'memory');
  assert.ok(memory, '应当下发 memory 事件');
  assert.strictEqual(memory.degraded, false);
  assert.strictEqual(memory.refs.length, 1);
  assert.strictEqual(memory.refs[0].sourceType, 'chapter');
  assert.ok(memory.refs[0].label.includes('第一章'));
  assert.ok(memory.refs[0].preview.includes('青铜令牌'));
});

test('顺序：memory 事件在第一个 token 之前到达', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '好的。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const events = await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
  });

  const memoryIndex = events.findIndex((e) => e.type === 'memory');
  const tokenIndex = events.findIndex((e) => e.type === 'token');

  assert.ok(memoryIndex >= 0, '应当有 memory 事件');
  assert.ok(tokenIndex >= 0, '应当有 token 事件');
  assert.ok(memoryIndex < tokenIndex, 'memory 事件必须早于第一个 token');
});

test('降级静默：记忆超时时界面零提示、日志带 MEMORY_TIMEOUT、正文照常返回', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '林昭把令牌收进袖中。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const originalTimeout = config.vikingQueryTimeoutMs;
  const originalCallTimeout = config.vikingTimeoutMs;
  config.vikingQueryTimeoutMs = 300;
  config.vikingTimeoutMs = 300;

  fakeSidecar.setFault('timeout');
  const warns = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warns.push(args);

  try {
    const events = await chat({
      message: '林昭接下来会怎么做',
      workId,
      chapterId,
    });

    // 界面上不能出现任何记忆故障提示
    const memoryNotices = events.filter(
      (e) => e.type === 'notice' && /记忆|MEMORY/i.test(String(e.content || ''))
    );
    assert.strictEqual(memoryNotices.length, 0, '不应下发记忆故障提示');

    const memory = events.find((e) => e.type === 'memory');
    assert.ok(memory, '仍然要下发 memory 事件（空结果）');
    assert.strictEqual(memory.degraded, true);
    assert.strictEqual(memory.reason, undefined, '不应把人类可读原因发给前端');
    assert.strictEqual(memory.code, 'MEMORY_TIMEOUT');

    // 正文照常流出来：记忆失败不能阻塞回答
    const text = events
      .filter((e) => e.type === 'token')
      .map((e) => e.content)
      .join('');
    assert.ok(text.includes('林昭'), '正文应正常返回');

    // 服务端日志必须带 code
    assert.ok(
      warns.some(
        (args) =>
          args[0] === '[memory] recall degraded code=%s scope=%s' &&
          args[1] === 'MEMORY_TIMEOUT'
      ),
      '服务端日志应有带 code 的记录'
    );
  } finally {
    console.warn = originalWarn;
    fakeSidecar.setFault(null);
    config.vikingQueryTimeoutMs = originalTimeout;
    config.vikingTimeoutMs = originalCallTimeout;
  }
});

test('控制：useMemory=false 时一条都不召回', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '好的。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const events = await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
    useMemory: false,
  });

  const memory = events.find((e) => e.type === 'memory');
  assert.ok(memory, '仍然要下发 memory 事件');
  assert.strictEqual(memory.refs.length, 0);
  assert.strictEqual(memory.degraded, false);
});

test('控制：excludeRefIds 命中的条目不参与这次生成', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '好的。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  // 正控制：第一轮必须真的召回一条。第一轮就是空的，第二轮「没有」证明不了任何事。
  const first = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const memory = first.find((e) => e.type === 'memory');
  assert.strictEqual(memory.degraded, false, '第一轮不能是降级结果');
  assert.ok(memory.refs.length >= 1, '第一轮应当召回至少一条');
  const target = memory.refs[0];

  const done = first.find((e) => e.type === 'done');
  assert.ok(done && done.messageId, 'done 事件要带助手消息 id');

  // 第二轮带 replaceMessageId：这一轮是「重新生成」，
  // 上一版回答的对话三层会被整条排掉——不这么做，新抽出来的 conv_raw
  // 会随机器快慢决定有没有进候选池，用例就会飘。
  const second = await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
    replaceMessageId: done.messageId,
    excludeRefIds: [target.id],
  });

  const secondMemory = second.find((e) => e.type === 'memory');
  assert.strictEqual(secondMemory.degraded, false, '不能用降级来伪装「剔除生效」');
  assert.ok(
    !secondMemory.refs.some((ref) => ref.id === target.id),
    '被剔除的条目不该再出现'
  );
});

test('验收 AC-02：剔除后下一轮 memory 事件与模型请求体都不含该块正文', async () => {
  const marker = `UNIQUE-CH-${crypto.randomUUID()}`;
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '好的。', reason: '', citations: [] }),
  };

  // 可召回的章放在当前章之后（seq=5）：它不是「上一章」，
  // 前情注入那条路不会把它的正文带进来，剩下的唯一路径就是记忆召回。
  const { workId, chapterId, memoryChapterId } = await seedIndexedWork(
    `${marker} 林昭握着一枚青铜令牌，站在雨夜的巷口。`,
    { memorySeq: 5 }
  );

  const first = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const firstMemory = first.find((e) => e.type === 'memory');
  assert.strictEqual(firstMemory.degraded, false);
  const ref = firstMemory.refs.find((item) => item.sourceId === memoryChapterId);
  assert.ok(ref, '正控制：第一轮必须召回这一块');
  assert.ok(ref.preview.includes(marker), '召回的应当是这一块的正文');
  assert.strictEqual(typeof ref.chunkNo, 'number', 'memory 事件必须带 chunkNo');
  assert.ok(ref.contentHash, 'memory 事件必须带 contentHash');

  // 契约往返：事件里的 ref 原样 POST（字段名不改就能用）
  const excludedRes = await server.request('/api/memories/exclusions', {
    method: 'POST',
    body: {
      workId,
      reason: '验收剔除',
      items: [
        {
          sourceType: ref.sourceType,
          sourceId: ref.sourceId,
          chunkNo: ref.chunkNo,
          contentHash: ref.contentHash,
        },
      ],
    },
  });
  assert.strictEqual(excludedRes.status, 200);
  assert.strictEqual((await excludedRes.json()).excluded, 1);

  const done = first.find((e) => e.type === 'done');
  modelRequests.length = 0;

  const second = await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
    replaceMessageId: done.messageId,
  });

  const secondMemory = second.find((e) => e.type === 'memory');
  assert.strictEqual(secondMemory.degraded, false, '不能靠降级让用例变绿');
  assert.ok(
    !secondMemory.refs.some((item) => item.id === ref.id),
    'memory 事件不能含被剔除的 ref'
  );

  const markerHead = marker.slice(0, 40);
  assert.ok(modelRequests.length > 0, '假模型应当收到请求');
  const last = modelRequests[modelRequests.length - 1];
  assert.ok(
    !JSON.stringify(last.messages || []).includes(markerHead),
    'assembleContext 产出的 messages 不能含被剔除的块正文'
  );
  assert.ok(
    !JSON.stringify(last).includes(markerHead),
    '假模型实际收到的请求体不能含被剔除的块正文'
  );
});

test('降级：sidecar 挂了对话照常进行，memory 事件标记 degraded', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '照常回答。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  fakeSidecar.setFault('error');

  const events = await chat({ message: '林昭接下来会怎么做', workId, chapterId });

  fakeSidecar.setFault(null);

  const memory = events.find((e) => e.type === 'memory');
  assert.ok(memory);
  assert.strictEqual(memory.degraded, true);
  assert.strictEqual(memory.refs.length, 0);
  // 原因只写服务端日志，发给前端的只有诊断码
  assert.strictEqual(memory.code, 'MEMORY_HTTP_ERROR');
  assert.strictEqual(memory.reason, undefined);

  // 对话本身必须照常走完
  const action = events.find((e) => e.type === 'action');
  assert.ok(action, '记忆挂了不影响 AI 回答');
  assert.match(action.content, /照常回答/);
});

// ---------------------------------------------------------------------------
// 重生成
// ---------------------------------------------------------------------------

test('重生成：旧问答被替换掉，历史里不会叠两遍', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '第一次的回答。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const first = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const done = first.find((e) => e.type === 'done');
  assert.ok(done.messageId, 'done 事件要带助手消息 id');

  const before = await conversationMessages();
  assert.strictEqual(before.filter((m) => m.role === 'user').length, 1);
  assert.strictEqual(before.filter((m) => m.role === 'assistant').length, 1);

  behavior = {
    content: JSON.stringify({ action: 'comment', content: '第二次的回答。', reason: '', citations: [] }),
  };

  await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
    replaceMessageId: done.messageId,
  });

  const after = await conversationMessages();
  assert.strictEqual(after.filter((m) => m.role === 'user').length, 1, '用户消息不该多出一条');
  assert.strictEqual(after.filter((m) => m.role === 'assistant').length, 1, '助手消息不该多出一条');
  assert.ok(
    after.some((m) => m.content.includes('第二次的回答')),
    '新回答应当写进历史'
  );
  assert.ok(
    !after.some((m) => m.content.includes('第一次的回答')),
    '旧回答应当从历史里消失'
  );
});

test('重生成失败：旧回答回到历史里，不让作者白白丢掉上一个答案', async () => {
  behavior = {
    content: JSON.stringify({ action: 'comment', content: '第一次的回答。', reason: '', citations: [] }),
  };

  const { workId, chapterId } = await seedIndexedWork(
    '林昭握着一枚青铜令牌，站在雨夜的巷口。'
  );

  const first = await chat({ message: '林昭接下来会怎么做', workId, chapterId });
  const done = first.find((e) => e.type === 'done');

  // 这一次模型什么都不给
  behavior = { content: '' };

  await chat({
    message: '林昭接下来会怎么做',
    workId,
    chapterId,
    replaceMessageId: done.messageId,
  });

  const after = await conversationMessages();
  assert.ok(
    after.some((m) => m.content.includes('第一次的回答')),
    '重生成失败后旧回答应当回到历史'
  );
  assert.strictEqual(
    after.filter((m) => m.role === 'user').length,
    1,
    '重生成失败后不该多出一条提问'
  );
  assert.strictEqual(
    after.filter((m) => m.role === 'assistant').length,
    1,
    '重生成失败后不该多出一条回答'
  );
});

test('清理临时目录', async () => {
  await db.ready;
  env.cleanup();
});
