'use strict';

/**
 * 第 3 项：事件链对作者可见、可改。
 *
 * 覆盖三条产品行为：
 *   1. 没有拟过事件链时 GET 返回 plan:null，不报错；
 *   2. 能读到最近一版，且 AI 草稿会明确标 source=draft；
 *   3. 作者保存修改后：事件内容生效、状态转 confirmed、指纹刷新，
 *      下一轮写作会直接复用作者版本；缺目标的拍会被拒绝。
 *
 * 另含 planStore 单测：大纲/正文改动后仍可查看，但 reusable=false。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const planStore = require('../services/agent/planStore');

let server;
let workId;
let chapterId;
let otherChapterId;

function makePlan() {
  return {
    chapterGoal: '查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出信物',
    hook: '照片背面写着主角的名字',
    mainType: '揭示',
    dialoguePercent: 18,
    beats: Array.from({ length: 4 }, (_, i) => ({
      id: `B${i + 1}`,
      type: i === 3 ? '揭示' : '行动',
      function: `第${i + 1}段`,
      goal: `第${i + 1}拍要达成的具体目标`,
      obstacle: `第${i + 1}拍的阻碍`,
      cost: `第${i + 1}拍的代价`,
      infoGain: `第${i + 1}拍得到的新信息`,
      endHook: `第${i + 1}拍结束时的悬念`,
      paragraphs: 10,
      wordShare: 25,
      targetChars: 1108,
      entities: [],
    })),
    chainSource: 'draft',
    functionMissing: ['opening'],
    shareMissing: ['identity'],
  };
}

async function api(path, options = {}) {
  return server.request(path, options);
}

test.before(async () => {
  await ready;
  server = await startServer(app);

  const created = await api('/api/works', {
    method: 'POST',
    body: { title: '事件链测试作品' },
  });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;

  const now = new Date().toISOString();
  chapterId = 'chain-ch1';
  otherChapterId = 'chain-ch2';
  for (const [id, title, seq] of [
    [chapterId, '第一章', 1],
    [otherChapterId, '第二章', 2],
  ]) {
    await run(
      `INSERT INTO chapters
         (id, work_id, title, seq, volume, status, content, blocks, outline,
          word_count, created_at, modified_at)
       VALUES (?, ?, ?, ?, '', 'draft', '', '[]', '', 0, ?, ?)`,
      [id, workId, title, seq, now, now]
    );
  }
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('GET 没有事件链的章节：plan 为 null，返回 200', async () => {
  const res = await api(`/api/chapters/${chapterId}/plan`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.plan, null);
  assert.strictEqual(body.reusable, false);
});

test('GET 能读到 AI 草稿并标明来源；别人的章节读不到', async () => {
  const plan = makePlan();
  const planId = await planStore.saveChapterPlan({
    workId,
    chapterId,
    plan,
    status: 'awaiting_choice',
    options: [],
  });

  const res = await api(`/api/chapters/${chapterId}/plan`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.planId, planId);
  assert.strictEqual(body.source, 'draft');
  assert.strictEqual(body.status, 'awaiting_choice');
  assert.strictEqual(body.plan.beats.length, 4);
  assert.strictEqual(body.reusable, true, '大纲与正文都没变，应当可复用');

  // 跨章不能读到这一章的计划。
  const other = await api(`/api/chapters/${otherChapterId}/plan`);
  const otherBody = await other.json();
  assert.strictEqual(otherBody.plan, null);
});

test('PUT 保存作者修改：目标/阻碍/代价生效，状态转 confirmed，旧缺口标记清掉', async () => {
  const before = await get('SELECT * FROM chapter_plans WHERE chapter_id = ?', [chapterId]);
  const plan = makePlan();
  const edited = JSON.parse(JSON.stringify(plan));
  edited.beats[0].goal = '作者改过：先从后门进庙';
  edited.beats[0].obstacle = '后门有守夜人';
  edited.beats[0].cost = '惊动庙祝的风险';
  edited.beats[1].endHook = '作者新加的悬念：佛像背后有呼吸声';

  const res = await api(`/api/chapters/${chapterId}/plan/${before.id}`, {
    method: 'PUT',
    body: { plan: edited },
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.status, 'confirmed');
  assert.strictEqual(body.plan.beats[0].goal, '作者改过：先从后门进庙');
  assert.strictEqual(body.plan.beats[0].obstacle, '后门有守夜人');
  assert.strictEqual(body.plan.beats[1].endHook, '作者新加的悬念：佛像背后有呼吸声');
  assert.strictEqual(body.plan.chainSource, 'confirmed');
  assert.strictEqual(body.plan.revisedByAuthor, true);
  assert.deepStrictEqual(body.plan.functionMissing, undefined);
  assert.deepStrictEqual(body.plan.shareMissing, undefined);

  const row = await get('SELECT * FROM chapter_plans WHERE id = ?', [before.id]);
  assert.strictEqual(row.status, 'confirmed');
  assert.strictEqual(row.chosen, null);

  // 保存后立刻可复用：不会在下一轮被重新规划覆盖。
  const reused = await planStore.loadReusablePlan({ workId, chapterId });
  assert.strictEqual(reused.reason, 'reused');
  assert.strictEqual(reused.plan.beats[0].goal, '作者改过：先从后门进庙');
});

test('PUT 拒绝空目标与不在 4–8 拍范围内的事件链', async () => {
  const row = await get('SELECT * FROM chapter_plans WHERE chapter_id = ?', [chapterId]);
  const plan = makePlan();
  plan.beats[2].goal = '   ';
  const emptyGoal = await api(`/api/chapters/${chapterId}/plan/${row.id}`, {
    method: 'PUT',
    body: { plan },
  });
  assert.strictEqual(emptyGoal.status, 422);

  const tooFew = makePlan();
  tooFew.beats = tooFew.beats.slice(0, 2);
  const fewRes = await api(`/api/chapters/${chapterId}/plan/${row.id}`, {
    method: 'PUT',
    body: { plan: tooFew },
  });
  assert.strictEqual(fewRes.status, 422);

  // 被拒绝后库里的内容不变。
  const after = await planStore.getChapterPlan({ workId, chapterId });
  assert.strictEqual(after.plan.beats[0].goal, '作者改过：先从后门进庙');
});

test('大纲或正文改动后仍能查看事件链，但标记为不可直接复用', async () => {
  await run("UPDATE chapters SET outline = '作者刚改了大纲，新增一场夜戏' WHERE id = ?", [
    chapterId,
  ]);

  const result = await planStore.getChapterPlan({ workId, chapterId });
  assert.ok(result.plan, '过期计划也要能展示给作者');
  assert.strictEqual(result.reusable, false);

  const res = await api(`/api/chapters/${chapterId}/plan`);
  const body = await res.json();
  assert.strictEqual(body.reusable, false);
});

test('PUT 增删拍后重新分摊篇幅；调整顺序按新顺序保存', async () => {
  const row = await get('SELECT * FROM chapter_plans WHERE chapter_id = ?', [chapterId]);
  const current = await planStore.getChapterPlan({ workId, chapterId });
  const edited = JSON.parse(JSON.stringify(current.plan));

  // 删掉一拍：4 拍 → 允许删到 4 为止，所以先加一拍再删。
  const fifth = {
    ...edited.beats[3],
    id: 'B5',
    goal: '新增的第五拍：主角在门外听到关键对话',
    wordShare: 0,
    paragraphs: 10,
  };
  edited.beats.push(fifth);
  // 前两拍对调，验证顺序以提交数组为准。
  [edited.beats[0], edited.beats[1]] = [edited.beats[1], edited.beats[0]];

  const added = await api(`/api/chapters/${chapterId}/plan/${row.id}`, {
    method: 'PUT',
    body: { plan: edited },
  });
  assert.strictEqual(added.status, 200);
  const addedBody = await added.json();
  assert.deepStrictEqual(
    addedBody.plan.beats.map((b) => b.id),
    ['B2', 'B1', 'B3', 'B4', 'B5']
  );
  const totalShare = addedBody.plan.beats.reduce((sum, b) => sum + b.wordShare, 0);
  assert.ok(Math.abs(totalShare - 100) < 0.2, `总份额应接近 100，实际 ${totalShare}`);
  assert.ok(addedBody.plan.beats.every((b) => b.wordShare > 0), '新拍不能分到 0 份额');

  // 删除回 4 拍也能保存，且仍保持 100%。
  const removed = await api(`/api/chapters/${chapterId}/plan/${row.id}`, {
    method: 'PUT',
    body: { plan: { ...addedBody.plan, beats: addedBody.plan.beats.slice(0, 4) } },
  });
  assert.strictEqual(removed.status, 200);
  const removedBody = await removed.json();
  assert.strictEqual(removedBody.plan.beats.length, 4);
  const removedShare = removedBody.plan.beats.reduce((sum, b) => sum + b.wordShare, 0);
  assert.ok(Math.abs(removedShare - 100) < 0.2);
});

test('PUT 不存在的 planId 返回 404；跨作品/跨章不能改', async () => {
  const missing = await api(`/api/chapters/${chapterId}/plan/not-exist`, {
    method: 'PUT',
    body: { plan: makePlan() },
  });
  assert.strictEqual(missing.status, 404);

  const row = await get('SELECT * FROM chapter_plans WHERE chapter_id = ?', [chapterId]);
  const cross = await api(`/api/chapters/${otherChapterId}/plan/${row.id}`, {
    method: 'PUT',
    body: { plan: makePlan() },
  });
  assert.strictEqual(cross.status, 404);
});
