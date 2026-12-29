'use strict';

/**
 * 本章任务书：归一化、提示词、以及「随请求进规划与写手」。
 *
 * 前端填的表单必须真的进到 brief / 规划器 / 写手的提示词里，
 * 否则「目标字数」「禁止」这些字段就只是界面上的装饰。
 */

const test = require('node:test');
const assert = require('node:assert');

const { normalizeTask, formatTaskBlock } = require('../services/agent/chapterTask');
const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');
const { segmentBody } = require('./segmentBodyFixture');

const env = setupTempEnv();

let db;
let app;
let server;
let fakeModel;
let originalConfig;
let workId;

function jsonResponse(payload) {
  return { content: JSON.stringify(payload), finishReason: 'stop' };
}

function planJson() {
  return {
    chapterGoal: '主角在县衙当夜拿到旧案的第一份证据',
    protagonistIntent: '把被抽走的旧档抄回来',
    obstacle: '主簿守库，不许任何人入内',
    cost: '抄录被发现就以盗卷论',
    hook: '抄到的最后一页写着父亲的名字',
    avoidRepeat: [],
    mainType: '转折',
    beats: [
      {
        id: 'B1',
        type: '行动',
        goal: '夜里绕到县衙后墙',
        obstacle: '后墙下有差役巡夜',
        cost: '在雪里蹲了半个时辰',
        delta: { variable: '处境', from: '被挡在衙门外', to: '摸到库房窗外' },
        infoGain: '库房的锁是新换的',
        paragraphs: 6,
        endHook: '巡夜的差役忽然停下',
        entities: [],
      },
      {
        id: 'B2',
        type: '转折',
        goal: '翻窗进库房找旧档',
        obstacle: '主簿守库，不许任何人入内',
        cost: '惊动了守库的老吏',
        delta: { variable: '信息', from: '只知道档案被动过', to: '看到缺页的断口' },
        infoGain: '缺掉的几页是案发前后三个月',
        paragraphs: 6,
        endHook: '老吏的手已经按在门闩上',
        entities: [],
      },
      {
        id: 'B3',
        type: '冲突',
        goal: '在抄录与退走之间取舍',
        obstacle: '老吏堵在门口',
        cost: '放弃从原路退走',
        delta: { variable: '决心', from: '只想看一眼', to: '决定把证据带走' },
        infoGain: '抄本里夹着一张当票',
        paragraphs: 6,
        endHook: '外头的脚步声停在门口',
        entities: [],
      },
      {
        id: 'B4',
        type: '决定',
        goal: '带着抄本翻屋顶脱身',
        obstacle: '屋顶的雪结了冰',
        cost: '摔断了一根手指',
        delta: { variable: '处境', from: '被困库房', to: '带着证据脱身' },
        infoGain: '最后一页写着父亲的名字',
        paragraphs: 6,
        endHook: '抄到的最后一页写着父亲的名字',
        entities: [],
      },
    ],
  };
}

function writingQueue() {
  return [
    jsonResponse({ action: 'append', content: segmentBody('第一组'), reason: '按节拍写', citations: [] }),
    jsonResponse({
      action: 'append',
      content: segmentBody('第二组', '老吏的手已经按在门闩上。'),
      reason: '收束',
      citations: [],
    }),
    jsonResponse({
      covered: [
        { id: 'B1', evidence: '庙门半掩，主角在门槛外停了停' },
        { id: 'B2', evidence: '他问庙祝照片上是谁' },
        { id: 'B3', evidence: '旧档中间缺了几页' },
        { id: 'B4', evidence: '老吏的手已经按在门闩上' },
      ],
      missing: [],
      weak: [],
      hookPresent: true,
      chapterGoalMet: true,
    }),
  ];
}

test.before(async () => {
  db = require('../database');
  await db.ready;
  app = require('../app');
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
    body: { title: '任务书作品', template: 'history_thriller' },
  });
  workId = (await created.json()).id;

  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    ['task-ch1', workId, '任务书章', '主角夜里潜入县衙库房，核对被抽走的旧档。', now, now]
  );
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) require('../services/aiConfig').updateConfig(originalConfig);
  env.cleanup();
});

test('归一化：只留白名单字段，字数夹在合理区间', () => {
  const task = normalizeTask({
    what: '杨平随父赴许都',
    cast: '杨平、杨俊',
    targetWords: 99,
    foo: '不该留下',
  });
  assert.strictEqual(task.foo, undefined);
  assert.strictEqual(task.what, '杨平随父赴许都');
  assert.strictEqual(task.targetWords, 800, '低于下限夹到 800');

  const big = normalizeTask({ what: 'x', targetWords: 99999 });
  assert.strictEqual(big.targetWords, 12000, '高于上限夹到 12000');
});

test('归一化：空任务书返回 null，长文本截断', () => {
  assert.strictEqual(normalizeTask(null), null);
  assert.strictEqual(normalizeTask({}), null);
  assert.strictEqual(normalizeTask({ what: '   ' }), null);
  assert.strictEqual(normalizeTask('字符串不是任务书'), null);
  assert.strictEqual(normalizeTask({ what: '字'.repeat(999) }).what.length, 400);
});

test('提示词：空任务书不产生任何文本，有内容时逐项列出', () => {
  assert.strictEqual(formatTaskBlock(null), '');
  const block = formatTaskBlock({
    what: '杨平随父赴许都',
    cast: '杨平、杨俊，第三人称限知',
    targetWords: 3200,
    whenWhere: '',
    mustKeep: '犀角弓',
    mustAvoid: '不要雨雪',
    tone: '',
    sample: '',
  });
  assert.ok(block.includes('本章任务书'));
  assert.ok(block.includes('要发生什么：杨平随父赴许都'));
  assert.ok(block.includes('谁在场 / 视角：杨平、杨俊'));
  assert.ok(block.includes('必须保留：犀角弓'));
  assert.ok(block.includes('禁止：不要雨雪'));
  assert.ok(block.includes('目标字数：约 3200 字'));
  assert.ok(!block.includes('时间地点'), '空字段不占一行');
});

test('随请求提交：任务书进规划器与写手的提示词', async () => {
  fakeModel.setQueue([jsonResponse(planJson()), ...writingQueue()]);
  const before = fakeModel.calls.length;
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: {
      message: '按本章任务书写这一章',
      roleKey: 'writer',
      workId,
      chapterId: 'task-ch1',
      chapterTask: {
        what: '杨平随父亲赴许都，途中第一次看见传车',
        cast: '杨平、杨俊；第三人称限知',
        targetWords: 3200,
        mustAvoid: '不要雨雪',
      },
    },
  });
  assert.strictEqual(res.status, 200);
  await res.text();

  const calls = fakeModel.calls.slice(before);
  const planner = calls.find((body) =>
    String(body?.messages?.[0]?.content || '').includes('你是章节节拍规划器')
  );
  const writer = calls.find((body) =>
    String(body?.messages?.[0]?.content || '').includes('## 本章节拍表')
  );

  assert.ok(
    String(planner.messages[0].content).includes('本章任务书（作者填写，硬约束）'),
    '规划器的 system 里要有任务书'
  );
  assert.ok(String(planner.messages[0].content).includes('途中第一次看见传车'));

  assert.ok(writer, '写手必须收到任务书');
  assert.ok(String(writer.messages[0].content).includes('不要雨雪'));
  assert.ok(String(writer.messages[0].content).includes('目标字数：约 3200 字'));
});

test('意图透传：message 与 what 同文时，规划器与写手的 system 都带上作者原话', async () => {
  // 空章首屏把作者原话同时写进 message 与 chapterTask.what：
  // 两处都必须真的到模型手里，否则「按我说的写」就只是界面上的一个输入框。
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, 3, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    ['task-ch3', workId, '意图透传章', '主角在驿亭等到天亮。', now, now]
  );

  const text = '根据我现在设定的人物以及人物小传，帮我写第一章';
  fakeModel.setQueue([jsonResponse(planJson()), ...writingQueue()]);
  const before = fakeModel.calls.length;
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: {
      message: text,
      roleKey: 'writer',
      workId,
      chapterId: 'task-ch3',
      chapterTask: { what: text },
    },
  });
  assert.strictEqual(res.status, 200);
  await res.text();

  const calls = fakeModel.calls.slice(before);
  const planner = calls.find((body) =>
    String(body?.messages?.[0]?.content || '').includes('你是章节节拍规划器')
  );
  const writer = calls.find((body) =>
    String(body?.messages?.[0]?.content || '').includes('## 本章节拍表')
  );

  assert.ok(planner, '规划器必须被调用');
  assert.ok(writer, '写手必须收到任务书');
  assert.ok(
    String(planner.messages[0].content).includes(text),
    '规划器 system 必须含作者原话'
  );
  assert.ok(String(writer.messages[0].content).includes(text), '写手 system 必须含作者原话');
});

test('没有任务书时链路完全不变：提示词里不出现任务书段', async () => {
  // 换一章，避免复用上一轮已落库的拍表（复用轮次不会再调规划器）。
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, 2, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    ['task-ch2', workId, '无任务书章', '主角在城外驿亭等父亲。', now, now]
  );

  fakeModel.setQueue([jsonResponse(planJson()), ...writingQueue()]);
  const before = fakeModel.calls.length;
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message: '写这一章', roleKey: 'writer', workId, chapterId: 'task-ch2' },
  });
  assert.strictEqual(res.status, 200);
  await res.text();

  const calls = fakeModel.calls.slice(before);
  console.log(
    'DEBUG CALLS',
    calls.map((c) => ({
      role0: c?.messages?.[0]?.role,
      tail: String(c?.messages?.[c.messages.length - 1]?.content || '').slice(-160),
      brief: Boolean(String(c?.messages?.[0]?.content || '').includes('章节分场 brief 规划器')),
    }))
  );
  const planner = calls.find((body) =>
    String(body?.messages?.[0]?.content || '').includes('你是章节节拍规划器')
  );
  assert.ok(planner, '没有任务书也要正常规划');
  assert.ok(!String(planner.messages[0].content).includes('本章任务书'));
});
