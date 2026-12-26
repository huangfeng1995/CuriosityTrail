'use strict';

/**
 * 审稿 / 编辑意见的「建议改法方向」（findings[].suggestion）。
 *
 * 契约：
 *   · 审稿人与编辑给意见时必须带 suggestion（一句话方向，不给成品替换句）；写手不改；
 *   · 服务端只做透传与最小清洗：trim、超过 60 字截断、缺失置空串；
 *     缺 suggestion 不能把整条意见丢掉，未知字段也不能漏进来；
 *   · 旧消息（payload 里没有这个字段）读回时照常显示，不报错。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const aiConfig = require('../services/aiConfig');
const criticRole = require('../services/roles/critic');
const editorRole = require('../services/roles/editor');
const writerRole = require('../services/roles/writer');

let server;
let fakeModel;
let originalConfig;

const SELECTION = '他把伞靠在门边，看着檐下的雨。';

/** 让模型返回一份带 findings 的意见。 */
function reviewJson(findings) {
  return JSON.stringify({
    action: 'comment',
    content: '问题清单如下。',
    reason: '开场信息太满',
    citations: [],
    findings,
  });
}

/** 发一次 critique 行内请求，返回响应体。 */
async function critique(findings) {
  fakeModel.setDefault({ content: reviewJson(findings), finishReason: 'stop' });
  const res = await server.request('/api/ai/inline', {
    method: 'POST',
    body: { action: 'critique', roleKey: 'critic', selection: SELECTION },
  });
  assert.strictEqual(res.status, 200);
  return res.json();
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
// 提示词与预算
// ---------------------------------------------------------------------------

test('审稿人提示词要求 suggestion：必填、60 字内、只给方向', () => {
  assert.match(criticRole.systemPrompt, /"suggestion"/, '输出结构里要有 suggestion 字段');
  assert.match(criticRole.systemPrompt, /60/, '要写明 60 字上限');
  assert.match(criticRole.systemPrompt, /不要给成品替换句/, '必须禁止给成品替换句');
  assert.match(criticRole.systemPrompt, /逐字来自正文/, '原有 quote 约束不能被删掉');
  assert.match(criticRole.systemPrompt, /hard/, 'hard/advice 分层不能被删掉');
  assert.match(criticRole.systemPrompt, /最多 5 条/, '条数上限不能被删掉');
  assert.strictEqual(criticRole.maxTokens, 8000, '思考计入 max_tokens，4096 不够写 findings');
});

test('编辑给评论时输出与审稿人同结构的 findings，改写行为不变', () => {
  assert.match(editorRole.systemPrompt, /"findings"/, '评论要给结构化 findings');
  assert.match(editorRole.systemPrompt, /"suggestion"/, '建议改法方向同样必填');
  assert.match(editorRole.systemPrompt, /"replace"/, '原来的直接改写动作要保留');
  assert.match(editorRole.systemPrompt, /只在 action=comment 时填/, '改写时不该塞 findings');
});

test('写手提示词不动：不要求 suggestion', () => {
  assert.doesNotMatch(writerRole.systemPrompt, /suggestion/);
});

test('审稿行内的输出预算按角色的 8000 下发', async () => {
  await critique([
    { id: 'f1', quote: '他把伞靠在门边', text: '动作太熟', severity: 'hard', suggestion: '补一句他为什么这么做' },
  ]);
  const sent = fakeModel.calls[fakeModel.calls.length - 1];
  assert.strictEqual(sent.max_tokens, 8000, 'critic 的 maxTokens 要显式下发');
});

// ---------------------------------------------------------------------------
// 服务端清洗
// ---------------------------------------------------------------------------

test('含 suggestion 正常解析：trim 后原样带走', async () => {
  const body = await critique([
    {
      id: 'f1',
      quote: '他把伞靠在门边',
      text: '动作太熟',
      severity: 'hard',
      suggestion: '  补一句他为什么这么做  ',
    },
  ]);

  assert.strictEqual(body.findings.length, 1);
  assert.strictEqual(body.findings[0].suggestion, '补一句他为什么这么做');
  assert.strictEqual(body.findings[0].severity, 'hard');
});

test('缺 suggestion 降级为空串，条目不能因此被丢掉', async () => {
  const body = await critique([
    { id: 'f1', quote: '他把伞靠在门边', text: '动作太熟' },
    { id: 'f2', quote: '看着檐下的雨', text: '视线没有落点', suggestion: null },
  ]);

  assert.deepStrictEqual(body.findings.map((f) => f.id), ['f1', 'f2']);
  assert.strictEqual(body.findings[0].suggestion, '', '缺失要置空串，而不是少一个字段');
  assert.strictEqual(body.findings[1].suggestion, '');
});

test('suggestion 超长截断到 60 字', async () => {
  const body = await critique([
    {
      id: 'f1',
      quote: '他把伞靠在门边',
      text: '动作太熟',
      suggestion: '方'.repeat(120),
    },
  ]);

  assert.strictEqual(body.findings[0].suggestion.length, 60);
  assert.strictEqual(body.findings[0].suggestion, '方'.repeat(60));
});

test('未知字段忽略，不跟着 payload 漏进来', async () => {
  const body = await critique([
    {
      id: 'f1',
      quote: '他把伞靠在门边',
      text: '动作太熟',
      suggestion: '补一句动机',
      replacement: '他推开门，屋里没有人。',
      confidence: 0.9,
    },
  ]);

  const finding = body.findings[0];
  assert.strictEqual(finding.replacement, undefined, '成品替换句不能进 payload');
  assert.strictEqual(finding.confidence, undefined);
  assert.deepStrictEqual(Object.keys(finding).sort(), ['id', 'quote', 'severity', 'suggestion', 'text']);
});

test('quote 不在正文里也不崩：照常返回，锚定交给客户端', async () => {
  const body = await critique([
    { id: 'f1', quote: '这句根本不在选中的正文里', text: '锚点对不上', suggestion: '重新定位' },
    { id: 'f2', quote: '他把伞靠在门边', text: '动作太熟', suggestion: '补一句动机' },
  ]);

  assert.deepStrictEqual(body.findings.map((f) => f.id), ['f1', 'f2'], '服务端不做正文匹配');
  assert.strictEqual(body.findings[0].suggestion, '重新定位');
});

test('旧消息没有 suggestion 字段：读回正常，其它字段不受影响', async () => {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const now = new Date().toISOString();

  await run(
    `INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
     VALUES (?, ?, NULL, '旧审稿', ?, ?)`,
    [conversationId, user.id, now, now]
  );
  await run(
    `INSERT INTO messages
       (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
     VALUES (?, ?, 'assistant', '旧审稿意见', 'critic', 'comment', ?, '[]', ?, 'complete')`,
    [
      messageId,
      conversationId,
      JSON.stringify({
        action: 'comment',
        findings: [{ id: 'f1', quote: '他把伞靠在门边', text: '动作太熟', severity: 'advice' }],
      }),
      now,
    ]
  );

  const res = await server.request(`/api/ai/conversations/${conversationId}/messages`);
  assert.strictEqual(res.status, 200);
  const detail = await res.json();
  const message = detail.messages.find((m) => m.id === messageId);
  assert.ok(message, '旧消息要能读回');
  const finding = message.findings[0];
  assert.strictEqual(finding.text, '动作太熟');
  assert.strictEqual(finding.severity, 'advice');
  assert.strictEqual(finding.suggestion, undefined, '旧数据没有这个字段就照旧显示');
});
