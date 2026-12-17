'use strict';

/**
 * target_words 进入写作链路（P0）。
 *
 * 盯住三件事：
 *   1. 作者填了 20 万字，规划提示词里的单章目标不能再是范文的 5047；
 *   2. 分章决策要落进 work_decisions，事后能查为什么这样分；
 *   3. POLICY_MODE=legacy 时退回原行为，不写新决策。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const aiConfig = require('../services/aiConfig');

let server;
let fakeModel;
let originalConfig;
let seq = 0;

function planJson() {
  const beat = (id, type, extra = {}) => ({
    id,
    type,
    goal: '推进调查',
    obstacle: '有人阻拦',
    cost: '暴露自己',
    delta: { variable: '处境', from: '被动', to: '主动' },
    infoGain: '得到一条新线索', actor: '林砚', choice: '把这件事查到底', givesUp: '安稳的余地', newInfo: '得到一条新线索', 
    paragraphs: 10,
    endHook: '门外传来脚步声',
    ...extra,
  });
  return JSON.stringify({
    chapterGoal: '查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出随身信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    beats: [
      beat('B1', '行动'),
      beat('B2', '冲突'),
      beat('B3', '转折'),
      beat('B4', '揭示'),
    ],
  });
}

function writerResponse(text) {
  return {
    content: JSON.stringify({ action: 'replace', content: text, reason: '起稿', citations: [] }),
    finishReason: 'stop',
  };
}

function chapterText() {
  return [
    '清晨的雾还没有散，杨平沿着河岸慢慢走，鞋底沾了一层湿泥。',
    '他在石桥边停下，从袖中摸出一张折了两折的旧纸，纸上写着三个地名。',
    '桥下的水不急，几只木船靠在岸边，船头晾着刚洗过的麻布。',
    '远处城门开了半扇，守门的差役把长枪挪到另一侧肩上，让出一人宽的道。',
    '杨平把旧纸收回袖中，抬脚进城，在第一条巷口买了一碗热汤。',
    '汤铺的老板认得他，问了一句从哪里回来，他答说从北边。',
    '巷子尽头有一家书铺，门楣上挂着褪色的木牌，牌上是四个楷字。',
    '他推门进去，柜台后的人抬起头，把手里正在算的账本合上。',
  ].join('\n\n');
}

async function seedWorkWithChapter(targetWords) {
  seq += 1;
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  const workId = `work-target-${seq}`;
  const chapterId = `chapter-target-${seq}`;
  const now = new Date().toISOString();
  const workOutline = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 章 线索`).join('\n');

  await run(
    `INSERT INTO works
       (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '历史悬疑', '', ?, ?, ?, ?)`,
    [workId, user.id, `目标字数作品${seq}`, workOutline, targetWords, now, now]
  );
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [
      chapterId,
      workId,
      '杨平进城查旧案，在庙里看到一张旧照片，庙祝拦着不让他带走。',
      now,
      now,
    ]
  );
  return { workId, chapterId };
}

async function chat({ workId, chapterId }) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message: '写这一章', roleKey: 'writer', workId, chapterId },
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

/** 按调用类型返回，避免史实查证/取材把队列里的规划响应吃掉。 */
function installResponder() {
  fakeModel.setResponder((body) => {
    const system = String(body && body.messages && body.messages[0] && body.messages[0].content);
    if (system.includes('章节节拍规划器')) {
      return { content: planJson(), finishReason: 'stop' };
    }
    if (system.includes('史实查证员')) {
      return { content: JSON.stringify({ claims: [] }), finishReason: 'stop' };
    }
    if (system.includes('写作者')) {
      return writerResponse(chapterText());
    }
    return null;
  });
  fakeModel.setQueue([]);
  fakeModel.setDefault({ content: '{}', finishReason: 'stop' });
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
  delete process.env.POLICY_MODE;
  env.cleanup();
});

test('20 万字目标：按 5000 字分章并落库，规划提示词不再带单章字数目标', async () => {
  const { workId, chapterId } = await seedWorkWithChapter(200000);
  installResponder();
  const before = fakeModel.calls.length;

  const events = await chat({ workId, chapterId });
  assert.ok(events.find((event) => event.type === 'action'), '应正常交付正文');

  const planCall = fakeModel.calls
    .slice(before)
    .find((call) => JSON.stringify(call).includes('章节节拍规划器'));
  assert.ok(planCall, '应发生一次规划调用');
  // 规划不再派篇幅：单章字数只作为写手的软提示，不进规划提示词。
  assert.doesNotMatch(JSON.stringify(planCall), /单章按 \d+ /);

  const row = await get(
    `SELECT * FROM work_decisions
      WHERE work_id = ? AND stage = ? AND step = 'chapter_words_plan'
      ORDER BY created_at DESC LIMIT 1`,
    [workId, 'plan']
  );
  assert.ok(row, '分章决策应落库');
  const decision = JSON.parse(row.decision_json);
  assert.strictEqual(decision.chapterWords, 5000);
  assert.strictEqual(decision.plannedChapters, 40);
  assert.match(row.reason, /40 章/);
});

test('POLICY_MODE=legacy：退回 5047，且不写分章决策', async () => {
  const { workId, chapterId } = await seedWorkWithChapter(200000);
  process.env.POLICY_MODE = 'legacy';

  try {
    installResponder();
    const before = fakeModel.calls.length;
    const events = await chat({ workId, chapterId });
    assert.ok(events.find((event) => event.type === 'action'), 'legacy 下仍应正常交付');

    const planCall = fakeModel.calls
      .slice(before)
      .find((call) => JSON.stringify(call).includes('章节节拍规划器'));
    assert.ok(planCall, '应发生一次规划调用');
    assert.doesNotMatch(
      JSON.stringify(planCall),
      /单章按 5000 /,
      'legacy 下不能出现按 target_words 推导的 5000 字'
    );

    const row = await get(
      'SELECT * FROM work_decisions WHERE work_id = ? AND stage = ? LIMIT 1',
      [workId, 'plan']
    );
    assert.strictEqual(row, undefined, 'legacy 下不应写分章决策');
  } finally {
    delete process.env.POLICY_MODE;
  }
});
