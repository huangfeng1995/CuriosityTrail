'use strict';

/**
 * 写后质量自审接入写作主链路的回归测试。
 *
 * 这里走完整的 /api/ai/chat 链路（真实 express + 真 provider 代码路径），
 * 只把模型端点换成假服务：
 *   - 配置关闭时不能多调一次模型，也不能在 action 事件里冒出 qualityReview；
 *   - 配置开启时判定/改写各调几次、正文有没有被替换、pass/fail 怎么算；
 *   - 判定调用自己报错时不能把整轮对话拖成 500。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

// 必须在 require 业务模块之前设好 DATA_DIR
const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const aiConfig = require('../services/aiConfig');

let server;
let fakeModel;
let originalConfig;
let seedSeq = 0;

/** 八段中性叙述：没有直写情绪的叙述句，确定性判定应当全过。 */
function calmParagraphs() {
  return [
    '清晨的雾还没有散，杨平沿着河岸慢慢走，鞋底沾了一层湿泥。',
    '他在石桥边停下，从袖中摸出一张折了两折的旧纸，纸上写着三个地名。',
    '桥下的水不急，几只木船靠在岸边，船头晾着刚洗过的麻布。',
    '远处城门开了半扇，守门的差役把长枪挪到另一侧肩上，让出一人宽的道。',
    '杨平把旧纸收回袖中，抬脚进城，在第一条巷口买了一碗热汤。',
    '汤铺的老板认得他，问了一句从哪里回来，他答说从北边。',
    '巷子尽头有一家书铺，门楣上挂着褪色的木牌，牌上是四个楷字。',
    '他推门进去，柜台后的人抬起头，把手里正在算的账本合上。',
  ];
}

function calmText() {
  return calmParagraphs().join('\n\n');
}

/** 第 4 段直写「悲痛欲绝」，确定性判定会给出 block。 */
function failingParagraphs() {
  const paragraphs = calmParagraphs();
  paragraphs[3] = '他站在门槛外，悲痛欲绝地看着院里那盏还亮着的灯。';
  return paragraphs;
}

function failingText() {
  return failingParagraphs().join('\n\n');
}

function writerResponse(text) {
  return {
    content: JSON.stringify({ action: 'replace', content: text, reason: '起稿', citations: [] }),
    finishReason: 'stop',
  };
}

function judgePass() {
  return { content: JSON.stringify({ findings: [] }), finishReason: 'stop' };
}

/**
 * 判定层报一条 OOC 硬伤。
 *
 * v1.1 起「展示变讲述」只算建议，不再自动改写；这里改用硬伤级的 OOC，
 * 继续覆盖「判定不合格 → 定点改写 → 复查」这条链路。
 */
function judgeOocFail() {
  return {
    content: JSON.stringify({
      findings: [
        {
          ruleId: 'ooc',
          verdict: 'fail',
          paragraphIndex: 3,
          evidence: '悲痛欲绝地看着院里那盏还亮着的灯',
          suggestion: '按人物卡改掉这句反应',
        },
      ],
    }),
    finishReason: 'stop',
  };
}

function revisionFor(text) {
  return {
    content: JSON.stringify({
      revisions: [
        {
          paragraphIndex: 3,
          text,
          reason: '去掉叙述句里直写的情绪',
        },
      ],
      unaddressed: [],
    }),
    finishReason: 'stop',
  };
}

/** 造一部属于默认测试用户的作品，可指定 quality_config。 */
async function seedWork(qualityConfig) {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  seedSeq += 1;
  const workId = `work-quality-${seedSeq}`;
  const now = new Date().toISOString();
  const stored = qualityConfig === undefined ? '' : JSON.stringify(qualityConfig);

  await run(
    `INSERT INTO works
       (id, user_id, title, genre, synopsis, outline, target_words, quality_config, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?, ?)`,
    [workId, user.id, `质量自审作品${seedSeq}`, stored, now, now]
  );

  return workId;
}

/** 加一条史实锚点，默认是作者已确认、有出处、不可改的。 */
async function seedAnchor(workId, { status = 'active', immutable = 1, confidence = 'sourced' } = {}) {
  const now = new Date().toISOString();
  await run(
    `INSERT INTO work_anchors
       (id, work_id, kind, subject, claim, confidence, source_title, source_locator,
        rules, immutable, status, created_at, modified_at)
     VALUES (?, ?, 'place', '获嘉', '去获嘉不需要渡河', ?, '《后汉书》', '卷七十四',
        ?, ?, ?, ?, ?)`,
    [
      `anchor-quality-${workId}`,
      workId,
      confidence,
      JSON.stringify([{ rule_type: 'term_forbidden', params: { terms: ['渡河'] } }]),
      immutable,
      status,
      now,
      now,
    ]
  );
}

/** 发一条消息，收集整条 SSE 流里的事件。 */
async function chat(message, extra = {}) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message, roleKey: 'writer', ...extra },
  });
  assert.strictEqual(res.status, 200, '质量自审不能把正常请求变成 5xx');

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

test.afterEach(() => {
  delete process.env.POLICY_MODE;
});

// ---------------------------------------------------------------------------
// 1. 配置关闭：不触发，不多调模型，事件里不出现字段
// ---------------------------------------------------------------------------

test('配置关闭时不运行质量自审，action 事件不带 qualityReview', async () => {
  process.env.POLICY_MODE = 'legacy';
  const workId = await seedWork({ enabled: false });
  const before = fakeModel.calls.length;
  fakeModel.setQueue([writerResponse(calmText())]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(action, 'qualityReview'),
    false,
    '未触发时 action 事件不应出现 qualityReview 字段'
  );
  assert.strictEqual(fakeModel.calls.length - before, 1, '关闭时只应有起稿这一次模型调用');
});

// ---------------------------------------------------------------------------
// 1b. 从未配置过（空串）：默认开启，判定照跑
// ---------------------------------------------------------------------------

test('从未配置过的作品默认也自审：多一次判定调用，带 qualityReview', async () => {
  const workId = await seedWork();
  const body = calmText();
  const before = fakeModel.calls.length;
  fakeModel.setQueue([writerResponse(body), judgePass()]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.strictEqual(action.content, body, '合格时正文不应被改动');
  assert.ok(action.qualityReview, '默认开启时 action 事件应带质量自审结果');
  assert.strictEqual(action.qualityReview.passed, true);
  assert.strictEqual(fakeModel.calls.length - before, 2, '起稿 1 次 + 判定 1 次');
});

// ---------------------------------------------------------------------------
// 1c. 已确认的史实锚点冲突：本地命中即报 factAnchor，并触发改写
// ---------------------------------------------------------------------------

test('正文与已确认锚点冲突：报 factAnchor 并定点改写', async () => {
  const workId = await seedWork();
  await seedAnchor(workId);

  const paragraphs = calmParagraphs();
  paragraphs[2] = '他连夜渡河，船靠岸时天还没亮。';
  const body = paragraphs.join('\n\n');
  const fixed = '他连夜走旱路，赶到城外时天还没亮。';
  const before = fakeModel.calls.length;
  fakeModel.setQueue([
    writerResponse(body),
    judgePass(),
    {
      content: JSON.stringify({
        revisions: [{ paragraphIndex: 2, text: fixed, reason: '与已确认的史实设定冲突' }],
        unaddressed: [],
      }),
      finishReason: 'stop',
    },
    judgePass(),
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  const finding = action.qualityReview.findings.find((item) => item.ruleId === 'factAnchor');
  assert.ok(finding, '应报出 factAnchor');
  assert.strictEqual(finding.paragraphIndex, 2);
  assert.ok(action.content.includes(fixed), '冲突段落应被改写');
  assert.strictEqual(fakeModel.calls.length - before, 4, '起稿 + 首判 + 改写 + 复判');
});

test('待确认的锚点不约束写作：不报 factAnchor', async () => {
  const workId = await seedWork();
  await seedAnchor(workId, { status: 'pending' });

  const paragraphs = calmParagraphs();
  paragraphs[2] = '他连夜渡河，船靠岸时天还没亮。';
  const body = paragraphs.join('\n\n');
  fakeModel.setQueue([writerResponse(body), judgePass()]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.strictEqual(action.content, body, '待确认锚点不能改写正文');
  assert.equal(
    action.qualityReview.findings.some((item) => item.ruleId === 'factAnchor'),
    false,
    '待确认锚点不应产出意见'
  );
});

// ---------------------------------------------------------------------------
// 2. 开启且首轮合格：判定一次，passed=true，不做改写
// ---------------------------------------------------------------------------

test('首轮判定合格：只调判定一次，交付 passed=true', async () => {
  const workId = await seedWork({ enabled: true });
  const body = calmText();
  const before = fakeModel.calls.length;
  fakeModel.setQueue([writerResponse(body), judgePass()]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.strictEqual(action.content, body, '合格时正文不应被改动');
  assert.ok(action.qualityReview, 'action 事件应带质量自审结果');
  assert.strictEqual(action.qualityReview.passed, true);
  assert.strictEqual(action.qualityReview.rounds, 0, '没有改写时 rounds 应为 0');
  assert.strictEqual(fakeModel.calls.length - before, 2, '起稿 1 次 + 判定 1 次');

  // 自审结果要留档：刷新后设置页仍能看到趋势，反馈也能挂到这次记录上。
  assert.ok(action.qualityReview.runId, '应带回本次自审记录 id');
  const saved = await get('SELECT * FROM quality_runs WHERE id = ?', [
    action.qualityReview.runId,
  ]);
  assert.ok(saved, 'quality_runs 应有这一次记录');
  assert.strictEqual(saved.work_id, workId);
  assert.strictEqual(saved.passed, 1);
  assert.ok(saved.message_id, '应关联到助手消息');
});

// ---------------------------------------------------------------------------
// 3. 判定不合格 → 改写一次后合格
// ---------------------------------------------------------------------------

test('改写一次后合格：正文被替换，rounds=1，有修复项', async () => {
  const workId = await seedWork({ enabled: true });
  const fixedParagraph = '他站在门槛外，盯着院里那盏还亮着的灯，手指在袖口里收紧了半分。';
  const before = fakeModel.calls.length;
  fakeModel.setQueue([
    writerResponse(failingText()),
    judgeOocFail(),
    revisionFor(fixedParagraph),
    judgePass(),
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.ok(!action.content.includes('悲痛欲绝'), '被判 OOC 的句子应被改写掉');
  assert.ok(action.content.includes('手指在袖口里收紧了半分'), '应使用改写后的段落');
  assert.ok(action.qualityReview, 'action 事件应带质量自审结果');
  assert.strictEqual(action.qualityReview.passed, true);
  assert.strictEqual(action.qualityReview.rounds, 1);
  assert.ok(action.qualityReview.stats.fixedFindings >= 1, '应统计到已修复项');
  assert.strictEqual(fakeModel.calls.length - before, 4, '起稿 + 首判 + 改写 + 复判');

  // P0：改写完成后给一句话说明，不再让作者从结构化字段里自己猜。
  assert.ok(action.qualityReview.decision, '应带 agent 决策说明');
  // 同一段上既有硬伤（OOC）又有建议（直写情绪），改写会把两处一起处理。
  assert.match(action.qualityReview.decision.line, /第 1 轮改了 2 处，复查通过/);

  const savedDecision = await get(
    'SELECT * FROM work_decisions WHERE work_id = ? AND stage = ? ORDER BY created_at DESC LIMIT 1',
    [workId, 'quality']
  );
  assert.ok(savedDecision, '决策应落库，便于事后核对');
  assert.strictEqual(savedDecision.actor, 'gatekeeper');
  assert.strictEqual(savedDecision.step, 'self_review');
  const decisionJson = JSON.parse(savedDecision.decision_json);
  assert.strictEqual(decisionJson.passed, true);
  assert.ok(decisionJson.actions.includes('rewrite_round'));

  const listRes = await server.request(`/api/decisions?workId=${encodeURIComponent(workId)}`);
  assert.strictEqual(listRes.status, 200);
  const listBody = await listRes.json();
  assert.ok(
    listBody.decisions.some((item) => item.stage === 'quality'),
    'GET /api/decisions 应能查到这次自审决策'
  );
});

test('第一轮没改完：说明这轮判断需要再改一次，第二轮通过后收口', async () => {
  const workId = await seedWork({ enabled: true, maxRounds: 2 });
  const stillFailing = '他站在门槛外，仍然悲痛欲绝地看着院里那盏还亮着的灯。';
  const fixed = '他站在门槛外，盯着院里那盏还亮着的灯，手指在袖口里收紧了半分。';
  const before = fakeModel.calls.length;
  fakeModel.setQueue([
    writerResponse(failingText()),
    judgeOocFail(),
    revisionFor(stillFailing),
    judgeOocFail(),
    revisionFor(fixed),
    judgePass(),
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.strictEqual(action.qualityReview.rounds, 2);
  assert.strictEqual(action.qualityReview.passed, true);
  assert.ok(action.qualityReview.decision, '两轮改写应带决策说明');
  assert.match(
    action.qualityReview.decision.line,
    /这轮判断需要再改一次/,
    '第一轮没改完时必须明说还要再改一次'
  );
  assert.match(action.qualityReview.decision.line, /复查通过/);
  assert.strictEqual(fakeModel.calls.length - before, 6, '起稿 + 两次判定 + 两次改写 + 复判');
});

test('模型事实矛盾改写后复查响应无法解析：保留未解决，不能标记已修复', async () => {
  const workId = await seedWork({
    enabled: true,
    maxRounds: 1,
    deliverOnFail: true,
    rules: { factContinuity: true },
  });
  const initialConflict = {
    content: JSON.stringify({
      findings: [
        {
          ruleId: 'factContinuity',
          verdict: 'fail',
          conflictScope: 'cross_paragraph',
          paragraphIndex: 3,
          evidence: '远处城门开了半扇',
          otherParagraphIndex: 4,
          otherEvidence: '杨平把旧纸收回袖中',
          suggestion: '统一两处状态',
        },
      ],
    }),
    finishReason: 'stop',
  };
  fakeModel.setQueue([
    writerResponse(calmText()),
    initialConflict,
    (() => {
      const original = calmParagraphs()[3];
      const replacement = original.replace('开了半扇', '只开一道窄缝');
      return {
        content: JSON.stringify({
          revisions: [{ paragraphIndex: 3, text: replacement, reason: '统一城门状态' }],
        }),
        finishReason: 'stop',
      };
    })(),
    // 不是 {findings:[...]}：不能把坏响应当成“复查全部通过”。
    { content: '复查模型返回了一段无法解析的话', finishReason: 'stop' },
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');
  assert.ok(action, 'deliverOnFail=true 时仍交付修改后的正文');
  assert.strictEqual(action.qualityReview.passed, false);
  const finding = action.qualityReview.findings.find((item) => item.ruleId === 'factContinuity');
  assert.strictEqual(finding.status, 'open');
  assert.strictEqual(action.qualityReview.stats.fixedFindings, 0);
  assert.ok(action.qualityReview.stats.unresolvedFindings >= 1);
});

// ---------------------------------------------------------------------------
// 3b. 复查调用直接报错：同样按「未知」处理，保留未解决项
// ---------------------------------------------------------------------------

test('复查调用报错：保留未解决，不标记已修复', async () => {
  const workId = await seedWork({
    enabled: true,
    maxRounds: 1,
    deliverOnFail: true,
    rules: { factContinuity: true },
  });
  const initialConflict = {
    content: JSON.stringify({
      findings: [
        {
          ruleId: 'factContinuity',
          verdict: 'fail',
          conflictScope: 'cross_paragraph',
          paragraphIndex: 3,
          evidence: '远处城门开了半扇',
          otherParagraphIndex: 4,
          otherEvidence: '杨平把旧纸收回袖中',
          suggestion: '统一两处状态',
        },
      ],
    }),
    finishReason: 'stop',
  };
  fakeModel.setQueue([
    writerResponse(calmText()),
    initialConflict,
    (() => {
      const original = calmParagraphs()[3];
      const replacement = original.replace('开了半扇', '只开一道窄缝');
      return {
        content: JSON.stringify({
          revisions: [{ paragraphIndex: 3, text: replacement, reason: '统一城门状态' }],
        }),
        finishReason: 'stop',
      };
    })(),
    // 复查这一步供应商直接报错：拿不到结论，不能当成通过。
    { httpStatus: 500, errorMessage: '复查接口挂了' },
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');
  assert.ok(action, 'deliverOnFail=true 时仍交付修改后的正文');
  assert.strictEqual(action.qualityReview.passed, false);
  const finding = action.qualityReview.findings.find((item) => item.ruleId === 'factContinuity');
  assert.strictEqual(finding.status, 'open');
  assert.strictEqual(action.qualityReview.stats.fixedFindings, 0);
  assert.ok(action.qualityReview.stats.unresolvedFindings >= 1);
});

// ---------------------------------------------------------------------------
// 4. 改写始终不合格 + deliverOnFail=true：照常交付，passed=false
// ---------------------------------------------------------------------------

test('始终不合格且允许交付：passed=false，findings 带证据与建议', async () => {
  const workId = await seedWork({ enabled: true, maxRounds: 1, deliverOnFail: true });
  fakeModel.setQueue([
    writerResponse(failingText()),
    judgeOocFail(),
    revisionFor('他站在门槛外，仍然悲痛欲绝地看着院里那盏还亮着的灯。'),
    judgeOocFail(),
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, 'deliverOnFail=true 时正文应当照常下发');
  assert.ok(action.qualityReview, 'action 事件应带质量自审结果');
  assert.strictEqual(action.qualityReview.passed, false);
  assert.strictEqual(action.qualityReview.rounds, 2);
  assert.ok(action.qualityReview.decision, '未通过时也必须说明为什么照常交付');
  assert.match(
    action.qualityReview.decision.line,
    /改满 2 轮仍有 1 处未解决；已照常交付/
  );

  const finding = action.qualityReview.findings.find((item) => item.ruleId === 'ooc');
  assert.ok(finding, '应报出 ooc');
  assert.strictEqual(typeof finding.ruleName, 'string');
  assert.strictEqual(finding.paragraphIndex, 3);
  assert.ok(finding.evidence && finding.evidence.includes('悲痛欲绝'), '证据应是原文片段');
  assert.ok(finding.suggestion, '应给出怎么改');
});

// ---------------------------------------------------------------------------
// 5. 改写始终不合格 + deliverOnFail=false：拦下，只发 error
// ---------------------------------------------------------------------------

test('始终不合格且不允许交付：收到 error 事件，没有 action 事件', async () => {
  process.env.POLICY_MODE = 'legacy';
  const workId = await seedWork({ enabled: true, maxRounds: 1, deliverOnFail: false });
  fakeModel.setQueue([
    writerResponse(failingText()),
    judgeOocFail(),
    revisionFor('他站在门槛外，仍然悲痛欲绝地看着院里那盏还亮着的灯。'),
    judgeOocFail(),
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const error = events.find((event) => event.type === 'error');
  const action = events.find((event) => event.type === 'action');

  assert.ok(error, '应下发 error 事件');
  assert.match(error.content || '', /没过质量自检/, '错误文案应说明被拦下的原因');
  assert.ok(!action, '拦下时不能再下发正文');
});

// ---------------------------------------------------------------------------
// 6. 判定调用抛错：不影响交付，正文原样
// ---------------------------------------------------------------------------

test('判定调用抛错：正文原样交付，不返回 500', async () => {
  const workId = await seedWork({ enabled: true });
  const body = calmText();
  fakeModel.setQueue([
    writerResponse(body),
    { httpStatus: 400, errorMessage: 'judge unavailable' },
  ]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  const events = await chat('写这一章', { workId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '判定失败不应挡住正文');
  assert.strictEqual(action.content, body, '判定失败时正文必须保持原样');
  assert.ok(action.qualityReview, '确定性判定通过时仍应给出自审结果');
  assert.strictEqual(action.qualityReview.passed, true);
});

test('工作记录可查，作者能标记「这条判断不对」', async () => {
  const workId = await seedWork({ enabled: true });
  fakeModel.setQueue([writerResponse(calmText()), judgePass()]);
  fakeModel.setDefault({ content: '', finishReason: 'stop' });

  await chat('写这一章', { workId });

  const listed = await server.request(`/api/decisions?workId=${workId}`);
  assert.strictEqual(listed.status, 200);
  const body = await listed.json();
  assert.ok(body.decisions.length > 0, '自审后应有决策记录');
  const policy = body.decisions.find((row) => row.step === 'review_policy');
  assert.ok(policy, '应记录守门自审策略');
  assert.strictEqual(policy.disputedAt, '');

  const feedback = await server.request(`/api/decisions/${policy.id}/dispute`, {
    method: 'POST',
    body: { note: '这章不需要两轮' },
  });
  assert.strictEqual(feedback.status, 200);
  const updated = await feedback.json();
  assert.ok(updated.decision.disputedAt);
  assert.strictEqual(updated.decision.disputeNote, '这章不需要两轮');

  const again = await server.request(`/api/decisions?workId=${workId}`);
  const rows = (await again.json()).decisions;
  assert.ok(rows.find((row) => row.id === policy.id).disputedAt);
});
