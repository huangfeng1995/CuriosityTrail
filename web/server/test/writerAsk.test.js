'use strict';

/**
 * 写手提问（信息不足时停下来问作者）。
 *
 * 验收：
 *   1. 写手返回 action="ask" 时不写正文，SSE 发 writer_ask（带选项），
 *      计划行落成 awaiting_choice，plan JSON 里存着问题；
 *   2. 没答就重进：把问题面板再推一次，不替他编答案，也不重新规划；
 *   3. 回答不完整 / 选项不存在都被拒绝，计划保持 awaiting_choice；
 *   4. 答完恢复：复用拍表（0 次规划），答案作为「作者补充事实」进写手 system，
 *      写手指令里改成「不得提问」，正文照常交付。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');
const { segmentBody } = require('./segmentBodyFixture');

const env = setupTempEnv();

let db;
let server;
let fakeModel;
let originalConfig;
let workId;
let chapterId;

const QUESTION = '章末那位使者此行要司马朗做什么？缺了它这一拍写不实。';
const OPTIONS = ['征辟入司空府', '随军出征', '到郡城说明情况'];

function jsonResponse(payload) {
  return { content: JSON.stringify(payload), finishReason: 'stop' };
}

/** 四拍、没有关键抉择：规划完直接进分段起稿。 */
function plainPlanJson() {
  return JSON.stringify({
    chapterGoal: '主角查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出随身信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    beats: [
      {
        id: 'B1',
        type: '行动',
        goal: '进入城隍庙',
        obstacle: '庙祝拦着不让进',
        cost: '押上唯一的信物',
        delta: { variable: '处境', from: '被挡在庙外', to: '进入内殿' },
        infoGain: '庙里供着的不是城隍像，而是一张旧照片',
        paragraphs: 10,
        endHook: '照片上的人穿着现任知县的官服',
        entities: [],
      },
      {
        id: 'B2',
        type: '冲突',
        goal: '问出照片上的人是谁',
        obstacle: '庙祝不肯开口',
        cost: '暴露自己在查旧案',
        delta: { variable: '信息', from: '只有一张照片', to: '知道有人认得字迹' },
        infoGain: '庙祝认得照片背面的字迹',
        paragraphs: 10,
        endHook: '庙门外传来马蹄声',
        entities: [],
      },
      {
        id: 'B3',
        type: '转折',
        goal: '从旧档里找出那年冬天的记录',
        obstacle: '档案被抽走了关键几页',
        cost: '惊动管档的主簿',
        delta: { variable: '信息', from: '以为只是一桩旧案', to: '发现有人一直在抹掉它' },
        infoGain: '缺失的几页正好是案发前后三个月',
        paragraphs: 10,
        endHook: '主簿当夜就请了病假',
        entities: [],
      },
      {
        id: 'B4',
        type: '揭示',
        goal: '确认照片上的人是谁',
        obstacle: '照片已被人提前取走',
        cost: '失去当面指认的机会',
        delta: { variable: '决心', from: '只想查清线索', to: '决定把这桩旧案翻到底' },
        infoGain: '取走照片的人留下了与知县相同的印泥',
        paragraphs: 10,
        endHook: '县衙后门当晚抬出一口箱子',
        entities: [],
      },
    ],
  });
}

const ASK_JSON = jsonResponse({
  action: 'ask',
  content: '',
  questions: [
    {
      question: QUESTION,
      options: OPTIONS,
    },
  ],
});

/** 恢复轮次：两组正文 + 覆盖自检，没有规划。 */
function writingQueue() {
  return [
    jsonResponse({
      action: 'append',
      content: segmentBody('第一组'),
      reason: '按节拍表写第一组',
      citations: [],
    }),
    jsonResponse({
      action: 'append',
      content: segmentBody('第二组', '县衙后门当晚抬出一口箱子。'),
      reason: '按节拍表写第二组并收束',
      citations: [],
    }),
    jsonResponse({
      covered: [
        { id: 'B1', evidence: '庙门半掩，主角在门槛外停了停' },
        { id: 'B2', evidence: '他问庙祝照片上是谁' },
        { id: 'B3', evidence: '旧档中间缺了几页' },
        { id: 'B4', evidence: '县衙后门当晚抬出一口箱子' },
      ],
      missing: [],
      weak: [],
      hookPresent: true,
      chapterGoalMet: true,
    }),
  ];
}

async function chat(message, extra = {}) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message, roleKey: 'writer', workId, chapterId, ...extra },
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

function planningCallCount() {
  return fakeModel.calls.filter((body) =>
    String(body?.messages?.[0]?.content || '').includes('你是章节节拍规划器')
  ).length;
}

function segmentCalls() {
  return fakeModel.calls.filter((body) => {
    const messages = body?.messages || [];
    const last = String(messages[messages.length - 1]?.content || '');
    return last.includes('## 分段写作任务') || last.includes('## 续写本组');
  });
}

async function planRow() {
  return db.get(
    'SELECT * FROM chapter_plans WHERE chapter_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
    [chapterId]
  );
}

async function answer(planId, answers) {
  return server.request(`/api/chapters/${chapterId}/plans/${planId}/choose`, {
    method: 'POST',
    body: { answers },
  });
}

test.before(async () => {
  db = require('../database');
  await db.ready;
  const app = require('../app');

  fakeModel = await startFakeModel();
  const { port } = fakeModel.server.address();
  const aiConfig = require('../services/aiConfig');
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
  fakeModel.setDefault({ content: '', reasoning: '', finishReason: 'stop' });

  server = await startServer(app);
  const created = await server.request('/api/works', {
    method: 'POST',
    body: { title: '写手提问作品', template: 'history_thriller' },
  });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;

  chapterId = 'writer-ask-ch1';
  const now = new Date().toISOString();
  // 大纲超过 40 字：走 outline 模式，暂停与规划次数的断言才干净。
  const outline = '主角进庙查到一张旧照片，知县当夜派人来取，他必须在交出与藏起之间当场决定。';
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [chapterId, workId, outline, now, now]
  );
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) require('../services/aiConfig').updateConfig(originalConfig);
  env.cleanup();
});

test('写手提问：不写正文、发 writer_ask、问题随计划行落库', async () => {
  const beforeCalls = fakeModel.calls.length;
  // 规划返回拍表；只有分段起稿那次调用才回提问，其他调用走默认空回复。
  fakeModel.setResponder((body) => {
    const system = String(body?.messages?.[0]?.content || '');
    const messages = body?.messages || [];
    const last = String(messages[messages.length - 1]?.content || '');
    if (system.includes('你是章节节拍规划器')) {
      return { content: plainPlanJson(), finishReason: 'stop' };
    }
    if (last.includes('## 分段写作任务')) return ASK_JSON;
    return null;
  });

  const events = await chat('写这一章');

  assert.ok(!events.find((event) => event.type === 'action'), '提问轮次不交付正文');
  const ask = events.find((event) => event.type === 'writer_ask');
  assert.ok(ask, '必须发 writer_ask');
  assert.strictEqual(ask.questions.length, 1);
  assert.strictEqual(ask.questions[0].question, QUESTION);
  assert.deepStrictEqual(
    ask.questions[0].options.map((option) => option.label),
    OPTIONS,
    '选项要一起给作者'
  );

  const done = events.filter((event) => event.type === 'done').pop();
  assert.strictEqual(done.stopReason, 'need_info');

  const row = await planRow();
  assert.strictEqual(row.status, 'awaiting_choice');
  const plan = JSON.parse(row.plan);
  assert.strictEqual(plan.writerAsk.questions.length, 1);
  assert.strictEqual(plan.writerAsk.answers, null);

  // 提问之后不再往下写：分段调用只发生了一次。
  assert.strictEqual(segmentCalls().length, 1, '问完就停');
  assert.ok(fakeModel.calls.length - beforeCalls >= 2, '规划 + 一次分段调用');
});

test('没答就重进：把问题再推一次，不编答案、不重新规划', async () => {
  const beforePlan = planningCallCount();
  const beforeCalls = fakeModel.calls.length;

  const events = await chat('继续写这一章');

  assert.strictEqual(fakeModel.calls.length - beforeCalls, 0, '没答之前不调用模型');
  assert.strictEqual(planningCallCount(), beforePlan, '未过期计划不重新规划');
  const ask = events.find((event) => event.type === 'writer_ask');
  assert.ok(ask, '仍停在提问，必须把面板再给一次');
  assert.strictEqual(ask.questions[0].question, QUESTION);
  assert.ok(!events.find((event) => event.type === 'action'), '没答不得开写');
});

test('回答不完整或选项不存在都被拒绝，计划保持 awaiting_choice', async () => {
  const row = await planRow();

  const incomplete = await answer(row.id, [{ id: 'Q2', answer: '答非所问' }]);
  assert.strictEqual(incomplete.status, 422);
  assert.deepStrictEqual((await incomplete.json()).missing, ['Q1']);

  const badOption = await answer(row.id, [{ id: 'Q1', optionId: 'Z', answer: '' }]);
  assert.strictEqual(badOption.status, 422);

  const after = await planRow();
  assert.strictEqual(after.status, 'awaiting_choice');
});

test('答完恢复：复用拍表、注入作者补充事实、禁止再提问', async () => {
  const row = await planRow();
  const freeText = '使者要司马朗三日内到郡城说明旧案';

  const res = await answer(row.id, [{ id: 'Q1', optionId: 'C', text: freeText }]);
  assert.strictEqual(res.status, 200);
  const payload = await res.json();
  assert.strictEqual(payload.status, 'confirmed');
  assert.strictEqual(payload.answers.length, 1);
  assert.ok(payload.answers[0].answer.includes(OPTIONS[2]), '选中的选项要写进答案');
  assert.ok(payload.answers[0].answer.includes(freeText), '自由输入要写进答案');

  const afterAnswer = await planRow();
  assert.strictEqual(afterAnswer.status, 'confirmed');

  const beforePlan = planningCallCount();
  const beforeCalls = fakeModel.calls.length;
  fakeModel.setResponder(null);
  fakeModel.setQueue(writingQueue());
  const events = await chat('写这一章', { resumePlanId: row.id });

  assert.ok(events.find((event) => event.type === 'action'), '答完必须继续写作');
  assert.strictEqual(planningCallCount(), beforePlan, '恢复不得重新规划');

  const roundCalls = fakeModel.calls.slice(beforeCalls);
  const systems = roundCalls
    .map((body) => String(body?.messages?.[0]?.content || ''))
    .filter((system) => system.includes('## 本章节拍表'));
  const withAnswers = systems.find((system) => system.includes('## 作者补充事实'));
  assert.ok(withAnswers, '答案要作为硬约束进写手 system');
  assert.ok(withAnswers.includes(QUESTION));
  assert.ok(withAnswers.includes(freeText));

  const calls = roundCalls.filter((body) => {
    const messages = body?.messages || [];
    const last = String(messages[messages.length - 1]?.content || '');
    return last.includes('## 分段写作任务') || last.includes('## 续写本组');
  });
  assert.ok(calls.length > 0, '写手必须被调用');
  const lastInstruction = String(
    calls[0].messages[calls[0].messages.length - 1].content || ''
  );
  assert.match(lastInstruction, /不得提问/, '已答过就不得再问');
  assert.ok(
    !/信息不足时可以提问/.test(lastInstruction),
    '已答过不再给提问入口'
  );
});
