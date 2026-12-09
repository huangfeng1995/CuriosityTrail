'use strict';

/**
 * 史实查证接入写作主链路的回归测试。
 *
 * 走完整的 /api/ai/chat（真 express + 假模型端点），只断言三件事：
 *   - 历史类作品动笔前会查证，并落成「待确认」锚点；
 *   - 待确认的锚点不进本轮写作（库里的 status 仍是 pending）；
 *   - 普通作品整段不查证：不落库、不发查证过程条。
 *
 * 假模型对所有非 brief 调用都回同一份查证 JSON：这样无论这一轮规划是否
 * 降级，查证那一次调用拿到的都是合法结果，不依赖调用次序。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, all, run } = require('../database');
const aiConfig = require('../services/aiConfig');

let server;
let fakeModel;
let originalConfig;
let seedSeq = 0;

function verifyReply() {
  return {
    content: JSON.stringify({
      claims: [
        { kind: 'place', subject: '获嘉', claim: '获嘉在温县以北，去获嘉不需要渡河' },
        { kind: 'time', subject: '建安五年春', claim: '建安五年春袁绍尚未攻破获嘉' },
      ],
    }),
    finishReason: 'stop',
  };
}

async function seedWork(genre) {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  seedSeq += 1;
  const workId = `work-verify-chat-${seedSeq}`;
  const chapterId = `chapter-verify-chat-${seedSeq}`;
  const now = new Date().toISOString();

  await run(
    `INSERT INTO works
       (id, user_id, title, genre, synopsis, outline, target_words, quality_config, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', '', 0, '{"enabled":false}', ?, ?)`,
    [workId, user.id, `查证作品${seedSeq}`, genre, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, status, content, outline, created_at, modified_at)
     VALUES (?, ?, '第5章', 5, 'draft', '', '', ?, ?)`,
    [chapterId, workId, now, now]
  );

  return { workId, chapterId };
}

async function chat(message, extra = {}) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message, roleKey: 'writer', ...extra },
  });
  assert.strictEqual(res.status, 200, '查证不能把正常请求变成 5xx');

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

test('历史类作品：动笔前查证，落成待确认锚点，且不影响本轮写作', async () => {
  const { workId, chapterId } = await seedWork('历史悬疑');
  fakeModel.setDefault(verifyReply());

  const events = await chat('写这一章', { workId, chapterId });
  const entry = events.find(
    (event) => event.type === 'tool_done' && event.tool === 'history_verify'
  );

  assert.ok(entry, '应出现史实查证过程条');
  assert.ok(entry.summary.includes('无出处'), '默认不联网，过程条要如实说明没有出处');

  const rows = await all('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(rows.length, 2);
  for (const row of rows) {
    assert.strictEqual(row.status, 'pending', '没确认之前不能生效');
    assert.strictEqual(row.confidence, 'inferable');
    assert.strictEqual(row.immutable, 0);
  }
  assert.deepStrictEqual(
    rows.map((row) => row.subject).sort(),
    ['建安五年春', '获嘉'].sort()
  );
});

test('同一作品再写一轮：同样的说法不重复落库', async () => {
  const { workId, chapterId } = await seedWork('历史悬疑');
  fakeModel.setDefault(verifyReply());

  await chat('写这一章', { workId, chapterId });
  await chat('再写一遍这一章', { workId, chapterId });

  const rows = await all('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(rows.length, 2, '重复说法不重复入库');
});

test('普通作品：不查证、不落库、不发查证过程条', async () => {
  const { workId, chapterId } = await seedWork('都市情感');
  fakeModel.setDefault(verifyReply());

  const events = await chat('写这一章', { workId, chapterId });

  assert.equal(
    events.some((event) => event.tool === 'history_verify'),
    false,
    '普通作品不应出现史实查证'
  );
  const rows = await all('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(rows.length, 0);
});

test('普通作品但作者明确要求核实：这一轮才查', async () => {
  const { workId, chapterId } = await seedWork('都市情感');
  fakeModel.setDefault(verifyReply());

  const events = await chat('写之前先帮我核实一下里面的史实', { workId, chapterId });

  assert.ok(
    events.some((event) => event.type === 'tool_done' && event.tool === 'history_verify'),
    '作者明确要求时应当查证'
  );
  const rows = await all('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(rows.length, 2);
});
