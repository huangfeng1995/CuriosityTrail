'use strict';

/**
 * 行内改写接口（POST /api/ai/inline）收紧后的行为。
 *
 * 这个接口是「改这一句」的唯一入口，失败了作者就停在半路，所以每条
 * 失败路径都必须给出可区分的错误码，而不是一个笼统的 500：
 *   · 被长度截断 / 四类空回复 → 502，各自带 code；
 *   · 结果缩水到选区六成以下 → 422（写回会吞稿）；
 *   · 上游超时 → 504；客户端断开 → 499；
 *   · 供应商报错 → 500 + AI_PROVIDER_ERROR。
 *
 * 另外盯住三件容易回退的事：
 *   1. blocks 传了但 blockId 对不上，必须 400，不能静默兜到最后一块；
 *   2. 客户端断开要真的把上游请求掐掉，不能白烧额度；
 *   3. 未显式传 useMemory 时不应该召回记忆（改一句话不需要翻旧账）。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

// 必须在 require 业务模块之前设好 DATA_DIR
const env = setupTempEnv();

const app = require('../app');
const { ready, run } = require('../database');
const aiConfig = require('../services/aiConfig');
const memoryRetriever = require('../services/memory/retriever');
const memoryIndexer = require('../services/memory/indexer');

let server;
let fakeModel;
let originalConfig;
let seedSeq = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一部属于当前登录用户的作品与章节。 */
async function seedChapter({ title = '第1章', body = '', outline = '' } = {}) {
  const { get } = require('../database');
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  seedSeq += 1;
  const workId = `work-inline-${seedSeq}`;
  const chapterId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, user.id, `行内测试作品${seedSeq}`, now, now]
  );
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', ?, ?, ?, 0, ?, ?)`,
    [
      chapterId,
      workId,
      title,
      seedSeq,
      body,
      JSON.stringify(body ? [{ id: 'b1', type: 'paragraph', content: body }] : []),
      outline,
      now,
      now,
    ]
  );

  return { workId, chapterId };
}

/** 发一次行内请求。 */
function inline(body) {
  return server.request('/api/ai/inline', { method: 'POST', body });
}

/** 模型返回一个合法的改写 JSON。 */
function replaceJson(text) {
  return JSON.stringify({ action: 'replace', content: text, reason: '' });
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
  delete process.env.INLINE_TIMEOUT_MS;
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) aiConfig.updateConfig(originalConfig);
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 失败路径：每一种都要有独立的 code
// ---------------------------------------------------------------------------

test('输出被长度上限截断：502 AI_TRUNCATED', async () => {
  fakeModel.setDefault({ content: '', reasoning: '反复斟酌，写了很多', finishReason: 'length' });

  const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
  assert.strictEqual(res.status, 502);
  const body = await res.json();
  assert.strictEqual(body.code, 'AI_TRUNCATED');
  assert.match(body.error, /截断/);
});

test('四类空回复分别报 502，code 不混用', async () => {
  const cases = [
    {
      name: '内容审核',
      behavior: { content: '', reasoning: '', finishReason: 'content_filter' },
      code: 'AI_CONTENT_FILTER',
    },
    {
      name: '只思考没正文',
      behavior: { content: '', reasoning: '想了很久', finishReason: 'stop' },
      code: 'AI_REASONING_ONLY',
    },
    {
      name: '真空响应',
      behavior: { content: '', reasoning: '', finishReason: 'stop' },
      code: 'AI_EMPTY_RESPONSE',
    },
  ];

  for (const item of cases) {
    // setDefault：空回复会自动重试一次，队列会被第一次吃掉，第二次就错位了
    fakeModel.setDefault(item.behavior);
    const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
    assert.strictEqual(res.status, 502, `${item.name} 应当报 502`);
    const body = await res.json();
    assert.strictEqual(body.code, item.code, `${item.name} 的 code 不对：${body.code}`);
    assert.ok(body.error, `${item.name} 要有可读文案`);
  }

  // 真空响应会先自动重试一次，文案里要说清楚
  const retried = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
  const retriedBody = await retried.json();
  assert.match(retriedBody.error, /已自动重试一次/);
});

test('结果缩水到六成以下：422 AI_SHRUNK；正好六成放行', async () => {
  const selection = '雨'.repeat(60);

  // 35/60 ≈ 58%：拒收
  fakeModel.setDefault({ content: replaceJson('雪'.repeat(35)), finishReason: 'stop' });
  const shrunk = await inline({ action: 'rewrite', selection });
  assert.strictEqual(shrunk.status, 422);
  const shrunkBody = await shrunk.json();
  assert.strictEqual(shrunkBody.code, 'AI_SHRUNK');
  assert.match(shrunkBody.error, /58%/);

  // 36/60 = 60%：边界上放行
  fakeModel.setDefault({ content: replaceJson('雪'.repeat(36)), finishReason: 'stop' });
  const edge = await inline({ action: 'rewrite', selection });
  assert.strictEqual(edge.status, 200, '正好六成不应被拒');
});

test('选区不足 30 字不设比例闸', async () => {
  fakeModel.setDefault({ content: replaceJson('雪夜。'), finishReason: 'stop' });
  const res = await inline({ action: 'rewrite', selection: '巷子里只剩下脚步声。' });
  assert.strictEqual(res.status, 200, '短选区本来就会大幅变化，不能按六成卡');
});

test('缩写动作允许变短，不受比例闸约束', async () => {
  fakeModel.setDefault({ content: replaceJson('雪夜无声。'), finishReason: 'stop' });
  const res = await inline({ action: 'shorten', selection: '雨'.repeat(60) });
  assert.strictEqual(res.status, 200);
});

test('上游超时：504 AI_TIMEOUT（INLINE_TIMEOUT_MS 可注入）', async () => {
  process.env.INLINE_TIMEOUT_MS = '80';
  fakeModel.setDefault({ delayMs: 600, content: replaceJson('雪'.repeat(60)), finishReason: 'stop' });

  try {
    const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
    assert.strictEqual(res.status, 504);
    const body = await res.json();
    assert.strictEqual(body.code, 'AI_TIMEOUT');
  } finally {
    delete process.env.INLINE_TIMEOUT_MS;
  }
});

test('客户端断开：服务端中止上游请求，并以 499 AI_ABORTED 收尾', async () => {
  // 客户端断开后读不到响应，所以直接盯 Express 的 res.status：
  // socket 已被对端关掉时 Node 不会再真的写响应头，但路由仍会先 setStatus，
  // 这一步一定发生，是唯一能验证「服务端按 499 收尾」的观察点。
  const codes = [];
  const originalStatus = app.response.status;
  app.response.status = function (code) {
    // 路由里看到的是 router 相对路径（/inline），要用 originalUrl 判断
    if (String(this.req && (this.req.originalUrl || this.req.url)).includes('/api/ai/inline')) {
      codes.push(code);
    }
    return originalStatus.call(this, code);
  };

  fakeModel.setDefault({ delayMs: 800, content: replaceJson('雪'.repeat(60)), finishReason: 'stop' });
  const abortedBefore = fakeModel.abortedResponses;

  const controller = new AbortController();
  const pending = server
    .request('/api/ai/inline', {
      method: 'POST',
      body: { action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' },
      signal: controller.signal,
    })
    .catch(() => null);

  try {
    await sleep(250);
    controller.abort();
    await pending;
    await sleep(900);

    assert.ok(codes.includes(499), `服务端应当以 499 收尾，实际状态码：${codes.join(',')}`);
    assert.ok(
      fakeModel.abortedResponses > abortedBefore,
      '客户端断开后，发往模型的上游请求必须被中止，不能让它继续算完'
    );
  } finally {
    app.response.status = originalStatus;
  }
});

test('供应商 4xx：500 AI_PROVIDER_ERROR', async () => {
  fakeModel.setDefault({ httpStatus: 400, errorMessage: '模型名不存在' });

  const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
  assert.strictEqual(res.status, 500);
  const body = await res.json();
  assert.strictEqual(body.code, 'AI_PROVIDER_ERROR');
});

// ---------------------------------------------------------------------------
// 成功与降级路径
// ---------------------------------------------------------------------------

test('正常改写：200 + action=comment 原样返回', async () => {
  fakeModel.setDefault({
    content: JSON.stringify({
      action: 'comment',
      content: '这句可以删掉，前文已经交代过。',
      reason: '与上一段重复',
      citations: [],
    }),
    finishReason: 'stop',
  });

  const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.action, 'comment');
  assert.strictEqual(body.content, '这句可以删掉，前文已经交代过。');
  assert.strictEqual(body.reason, '与上一段重复');
  assert.ok(!body.parseFailed, '正常解析不应带 parseFailed');
});

test('模型没按 JSON 返回：200 + append + parseFailed，原文不丢', async () => {
  fakeModel.setDefault({ content: '他抬头看了看天，没有说一句话。', finishReason: 'stop' });

  const res = await inline({ action: 'rewrite', selection: '雨夜的巷子里只剩下脚步声。' });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.action, 'append');
  assert.strictEqual(body.parseFailed, true);
  assert.strictEqual(body.content, '他抬头看了看天，没有说一句话。');
});

// ---------------------------------------------------------------------------
// 上下文：块锚定 / 跨用户隔离
// ---------------------------------------------------------------------------

test('blockId 不在提交的 blocks 里：400，不静默兜底到最后一块', async () => {
  fakeModel.setDefault({ content: replaceJson('雪夜。'), finishReason: 'stop' });
  const callsBefore = fakeModel.calls.length;

  const res = await inline({
    action: 'rewrite',
    selection: '雨夜的巷子里只剩下脚步声。',
    blocks: [
      { id: 'b1', type: 'paragraph', content: '第一段正文。' },
      { id: 'b2', type: 'paragraph', content: '第二段正文。' },
    ],
    blockId: 'b9',
  });

  assert.strictEqual(res.status, 400);
  const body = await res.json();
  assert.strictEqual(body.code, 'INLINE_BLOCK_NOT_FOUND');
  assert.strictEqual(fakeModel.calls.length, callsBefore, '参数不对不该白调一次模型');
});

test('draft:pN 合成块：前后文按块序取，不依赖已落库的块 id', async () => {
  fakeModel.setDefault({ content: replaceJson('雪夜。'), finishReason: 'stop' });

  const res = await inline({
    action: 'rewrite',
    selection: '中间那一段。',
    blocks: [
      { id: 'draft:p1', type: 'paragraph', content: '前文第一段。' },
      { id: 'draft:p2', type: 'paragraph', content: '中间那一段。' },
      { id: 'draft:p3', type: 'paragraph', content: '后文第三段。' },
    ],
    blockId: 'draft:p2',
  });
  assert.strictEqual(res.status, 200);

  const sent = fakeModel.calls[fakeModel.calls.length - 1];
  const dumped = JSON.stringify(sent.messages);
  assert.match(dumped, /【前文】[\s\S]*前文第一段。/, '前文要取到上一块');
  assert.match(dumped, /【后文】[\s\S]*后文第三段。/, '后文要取到下一块');
  assert.doesNotMatch(dumped, /后文第三段[\s\S]*后文第三段/, '同一块不能被当成前后文重复注入');
});

test('跨用户 chapterId：读不到别人的正文与大纲', async () => {
  const { chapterId } = await seedChapter({
    title: '别人的标题MAGIC',
    body: '别人的机密正文MAGIC',
    outline: '别人的机密大纲MAGIC',
  });

  const otherCookie = await server.loginAs('13900000021');
  fakeModel.setDefault({ content: replaceJson('雪夜。'), finishReason: 'stop' });

  const res = await server.requestAs(otherCookie, '/api/ai/inline', {
    method: 'POST',
    body: {
      action: 'rewrite',
      selection: '我自己的句子。',
      chapterId,
    },
  });
  assert.strictEqual(res.status, 200, '别人的章节 id 不能让请求失败，只是拿不到内容');

  const sent = fakeModel.calls[fakeModel.calls.length - 1];
  const dumped = JSON.stringify(sent.messages);
  assert.doesNotMatch(dumped, /别人的机密正文MAGIC/, '正文不能跨用户泄漏');
  assert.doesNotMatch(dumped, /别人的机密大纲MAGIC/, '大纲同样不能泄漏');
  assert.doesNotMatch(dumped, /别人的标题MAGIC/, '标题也不能泄漏');
});

test('未显式传 useMemory：不召回记忆；显式传 true 才召回', async () => {
  const { workId, chapterId } = await seedChapter({ body: '雨夜的巷子里只剩下脚步声。' });
  fakeModel.setDefault({ content: replaceJson('雪夜，巷子里只有脚步声。'), finishReason: 'stop' });

  const originalCheck = memoryIndexer.checkMetaConsistency;
  const originalRetrieve = memoryRetriever.retrieve;
  const retrieveCalls = [];

  memoryIndexer.checkMetaConsistency = async () => ({ ok: true, reason: '' });
  memoryRetriever.retrieve = async (params) => {
    retrieveCalls.push(params);
    return {
      refs: [{ sourceType: 'chapter', sourceId: 'x', text: '旧章节的回忆' }],
      degraded: false,
      reason: '',
      code: '',
    };
  };

  try {
    const withoutMemory = await inline({
      action: 'rewrite',
      selection: '雨夜的巷子里只剩下脚步声。',
      workId,
      chapterId,
    });
    assert.strictEqual(withoutMemory.status, 200);
    assert.strictEqual(retrieveCalls.length, 0, '改一句话默认不翻长期记忆');
    const plain = await withoutMemory.json();
    assert.deepStrictEqual(plain.memoryRefs, []);

    const withMemory = await inline({
      action: 'rewrite',
      selection: '雨夜的巷子里只剩下脚步声。',
      workId,
      chapterId,
      useMemory: true,
    });
    assert.strictEqual(withMemory.status, 200);
    assert.strictEqual(retrieveCalls.length, 1, '显式打开才召回');
    const recalled = await withMemory.json();
    assert.strictEqual(recalled.memoryRefs.length, 1, '召回结果要带回给前端');
  } finally {
    memoryIndexer.checkMetaConsistency = originalCheck;
    memoryRetriever.retrieve = originalRetrieve;
  }
});

// ---------------------------------------------------------------------------
// 限流：AI 接口的 429 要带稳定的 code
//
// 必须放在最后：这个用例会把本进程的 AI 限流额度打满（60 次/分钟）。
// ---------------------------------------------------------------------------

test('AI 限流 429：带 code=AI_RATE_LIMITED 与 retryAfter', async () => {
  let limited = null;
  for (let i = 0; i < 80 && !limited; i += 1) {
    const res = await server.request('/api/ai/roles');
    if (res.status === 429) limited = await res.json();
  }

  assert.ok(limited, '连打 80 次都没触发限流，限流中间件可能没挂上');
  assert.strictEqual(limited.code, 'AI_RATE_LIMITED');
  assert.strictEqual(typeof limited.retryAfter, 'number');
  assert.ok(limited.error);
});
