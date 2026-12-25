'use strict';

/**
 * 动笔前的计划评审。
 *
 * 覆盖六件事：
 *   1. 规则层能拦住本地可证伪的硬伤（没有阻碍 / 关键选择没有代价 / 章末空钩）；
 *   2. 模型层给的证据必须逐字命中计划，命中不了整条丢弃，拍号按证据重新定位；
 *   3. 上下文复用 assembleContext 的装配结果，只取人物卡/设定/前几章/上一章；
 *   4. 通过：正文照常交付，评审只花一次模型调用；
 *   5. 不通过 → 自动重排一次 → 通过：用重排后的计划开写；
 *   6. 两次都不通过：停下来（status=draft + plan_ready + plan_review_failed），
 *      不调用写手；作者明确放行后复用同一份计划开写。
 */

const test = require('node:test');
const assert = require('node:assert');

const planReview = require('../services/agent/planReview');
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

/** 一份能过规则层的计划：四拍都有阻碍与代价，最后一拍有具体钩子。 */
function reviewablePlan(overrides = {}) {
  return {
    chapterGoal: '主角当夜拿到旧案的第一份证据，并且知道自己被盯上了',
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
        goal: '夜里绕到县衙后墙，找能进库房的窗',
        obstacle: '后墙下有差役巡夜，来回走动',
        cost: '在雪里蹲了半个时辰，脚冻得没有知觉',
        delta: { variable: '处境', from: '被挡在衙门外', to: '摸到库房窗外' },
        infoGain: '库房的锁是新换的，说明里头的东西刚被动过',
        paragraphs: 10,
        endHook: '巡夜的差役忽然在他藏身的墙根停下',
        entities: [],
      },
      {
        id: 'B2',
        type: '转折',
        goal: '翻窗进库房，找到被抽走的那几卷旧档',
        obstacle: '主簿守库，不许任何人入内',
        cost: '惊动了守库的老吏，他记住了主角的脸',
        delta: { variable: '信息', from: '只知道档案被动过', to: '亲眼看到缺页的断口' },
        infoGain: '缺掉的几页正好是案发前后三个月',
        paragraphs: 10,
        endHook: '老吏的手已经按在门闩上',
        entities: [],
      },
      {
        id: 'B3',
        type: '冲突',
        goal: '在当场抄录与立刻退走之间做取舍',
        obstacle: '老吏堵在门口，外面还有巡夜的脚步声',
        cost: '为了抄完最后两行，放弃了从原路退走的机会',
        delta: { variable: '决心', from: '只想看一眼', to: '决定把证据带走' },
        infoGain: '缺页的抄本里夹着一张当票，户名是父亲',
        paragraphs: 10,
        endHook: '外头的脚步声停在库房门口，不再往前走',
        entities: [],
      },
      {
        id: 'B4',
        type: '决定',
        goal: '带着抄本从屋顶翻出去，把证据保住',
        obstacle: '屋顶的雪结了冰，稍一用力就打滑',
        cost: '摔断了一根手指，抄本被雪水洇湿一角',
        delta: { variable: '处境', from: '被困在库房', to: '带着证据脱身' },
        infoGain: '抄来的最后一页写着父亲的名字和一笔银数',
        paragraphs: 10,
        endHook: '抄到的最后一页写着父亲的名字',
        entities: [],
      },
    ],
    ...overrides,
  };
}

/** 只是换了目标的第二版：用于「评审未过 → 重排」路径，不改变评审证据。 */
function replannedPlan() {
  const plan = reviewablePlan();
  plan.chapterGoal = '主角当夜拿到旧案的第一份证据，并发现线索指向自己家';
  return plan;
}

const PASS_REVIEW = jsonResponse({
  findings: [
    'conflict',
    'cost',
    'motivation',
    'infoPacing',
    'hook',
    'premise',
    'lead',
    'objective',
    'escalation',
    'knockout',
  ].map((dimension) => ({
    dimension,
    verdict: 'pass',
  })),
});

/** 冲突维度 fail：证据逐字取自计划里第二拍的阻碍。 */
const FAIL_REVIEW = jsonResponse({
  findings: [
    {
      dimension: 'conflict',
      verdict: 'fail',
      beatId: 'B2',
      evidence: '主簿守库，不许任何人入内',
      detail: '第二拍只是换了个地方翻档，没有正面对抗。',
      suggestion: '让主簿当场拦下主角，把翻档变成一场对峙。',
    },
    { dimension: 'cost', verdict: 'pass' },
    { dimension: 'motivation', verdict: 'pass' },
    { dimension: 'infoPacing', verdict: 'pass' },
    { dimension: 'hook', verdict: 'pass' },
    // v1.1 新增维度：这一条只测冲突，其余显式判过，避免落进「未判定」。
    { dimension: 'premise', verdict: 'pass' },
    { dimension: 'lead', verdict: 'pass' },
    { dimension: 'objective', verdict: 'pass' },
    { dimension: 'escalation', verdict: 'pass' },
    { dimension: 'knockout', verdict: 'pass' },
  ],
});

/** 恢复轮次的正文：两组 + 覆盖自检。 */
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
      content: segmentBody('第二组', '主簿的手已经按在门闩上。'),
      reason: '按节拍表写第二组并收束',
      citations: [],
    }),
    jsonResponse({
      covered: [
        { id: 'B1', evidence: '庙门半掩，主角在门槛外停了停' },
        { id: 'B2', evidence: '他问庙祝照片上是谁' },
        { id: 'B3', evidence: '旧档中间缺了几页' },
        { id: 'B4', evidence: '主簿的手已经按在门闩上' },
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
    body: { message, roleKey: 'writer', workId, chapterId: extra.chapterId, ...extra },
  });
  assert.strictEqual(res.status, 200);
  return parseEvents(await res.text());
}

function parseEvents(text) {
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

function writerCalledCount() {
  return fakeModel.calls.filter((body) =>
    String(body?.messages?.[0]?.content || '').includes('## 本章节拍表')
  ).length;
}

async function planRowFor(chapterId) {
  return db.get(
    'SELECT * FROM chapter_plans WHERE chapter_id = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1',
    [chapterId]
  );
}

async function createChapter(id, outline, seq = 1) {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [id, workId, id, seq, outline, now, now]
  );
}

const OUTLINE = '主角夜里潜入县衙库房，核对被抽走的旧档，当场做出取舍。';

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
    body: { title: '计划评审作品', template: 'history_thriller' },
  });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) require('../services/aiConfig').updateConfig(originalConfig);
  env.cleanup();
});

// ---- 规则层：本地可证伪的硬伤 ----

test('规则层：全章没有阻碍判阻断，不通过', () => {
  const plan = reviewablePlan();
  for (const beat of plan.beats) beat.obstacle = '';
  const result = planReview.reviewDeterministic({ plan });
  assert.strictEqual(result.pass, false);
  const finding = result.findings.find((item) => item.id === 'conflict.noObstacle');
  assert.ok(finding, '必须报「全章没有阻碍」');
  assert.strictEqual(finding.severity, 'block');
});

test('规则层：关键选择没有代价判阻断，并通过拍号定位', () => {
  const plan = reviewablePlan();
  const decision = plan.beats.find((beat) => beat.type === '决定');
  decision.cost = '';
  const result = planReview.reviewDeterministic({ plan });
  assert.strictEqual(result.pass, false);
  const finding = result.findings.find((item) => item.id === 'cost.decision');
  assert.ok(finding);
  assert.strictEqual(finding.beatId, decision.id);
});

test('规则层：章末钩子为空或空钩话术都判阻断', () => {
  const empty = reviewablePlan();
  empty.beats[empty.beats.length - 1].endHook = '';
  assert.strictEqual(planReview.reviewDeterministic({ plan: empty }).pass, false);

  const cliche = reviewablePlan();
  cliche.beats[cliche.beats.length - 1].endHook = '欲知后事如何，且听下回分解';
  const result = planReview.reviewDeterministic({ plan: cliche });
  assert.strictEqual(result.pass, false);
  assert.ok(result.findings.some((item) => item.id === 'hook.cliche'));
});

test('规则层：待交代信息全挤在前两拍只提醒，不拦写作', () => {
  const brief = {
    items: [
      { kind: 'mustReveal', text: '主角十八岁', revealAt: 'B1' },
      { kind: 'mustReveal', text: '主角是获嘉人', revealAt: 'B2' },
    ],
  };
  const result = planReview.reviewDeterministic({ plan: reviewablePlan(), brief });
  assert.strictEqual(result.pass, true, '节奏问题不该单独拦下写作');
  assert.ok(result.findings.some((item) => item.id === 'infoPacing.frontLoaded'));
  assert.strictEqual(
    result.findings.find((item) => item.id === 'infoPacing.frontLoaded').severity,
    'warn'
  );
});

test('规则层：合格计划零阻断', () => {
  const result = planReview.reviewDeterministic({ plan: reviewablePlan() });
  assert.strictEqual(result.pass, true);
  assert.strictEqual(result.stats.blocks, 0);
  assert.strictEqual(result.stats.beats, 4);
});

test('规则层：缺主角意图或本章目标判阻断（Lead / Objective）', () => {
  const noLead = reviewablePlan({ protagonistIntent: '' });
  const leadResult = planReview.reviewDeterministic({ plan: noLead });
  assert.strictEqual(leadResult.pass, false);
  assert.ok(leadResult.findings.some((item) => item.id === 'lead.missing'));

  const noGoal = reviewablePlan({ chapterGoal: '' });
  const goalResult = planReview.reviewDeterministic({ plan: noGoal });
  assert.strictEqual(goalResult.pass, false);
  assert.ok(goalResult.findings.some((item) => item.id === 'objective.missing'));
});

test('规则层：阻碍只有一层时提醒，语义上的升级由模型判', () => {
  const flat = reviewablePlan();
  flat.beats = flat.beats.map((beat) => ({ ...beat, obstacle: '主簿守在门口' }));
  const result = planReview.reviewDeterministic({ plan: flat });
  const finding = result.findings.find((item) => item.id === 'escalation.layers');
  assert.ok(finding);
  assert.strictEqual(finding.severity, 'warn');
  assert.strictEqual(result.pass, true, '重复阻碍只提醒，不单独拦写作');

  const layered = planReview.reviewDeterministic({ plan: reviewablePlan() });
  assert.ok(!layered.findings.some((item) => item.id === 'escalation.layers'));
});

test('Knockout 判 fail 只提醒，不拦写作', () => {
  const normalized = planReview.normalizeModelReview(
    {
      findings: [
        {
          dimension: 'knockout',
          verdict: 'fail',
          evidence: '抄到的最后一页写着父亲的名字',
          detail: '结局没有分量',
        },
      ],
    },
    { plan: reviewablePlan() }
  );
  assert.strictEqual(normalized.findings.length, 1);
  assert.strictEqual(normalized.findings[0].severity, 'warn');
});

// ---- 模型层：证据纪律 ----

test('模型层：证据不在计划里就整条丢弃，不制造假阻断', () => {
  const normalized = planReview.normalizeModelReview(
    {
      findings: [
        {
          dimension: 'conflict',
          verdict: 'fail',
          beatId: 'B2',
          evidence: '这段原文根本不在计划里',
        },
      ],
    },
    { plan: reviewablePlan() }
  );
  assert.strictEqual(normalized.findings.length, 0);
  assert.strictEqual(normalized.dropped, 1);
  assert.ok(normalized.unassessed.includes('conflict'), '没判成等于没审过，要记下来');
});

test('模型层：拍号按证据重新定位，不信任模型自报的拍号', () => {
  const normalized = planReview.normalizeModelReview(
    {
      findings: [
        {
          dimension: 'cost',
          verdict: 'fail',
          beatId: 'B1',
          evidence: '摔断了一根手指，抄本被雪水洇湿一角',
          detail: '第四拍的选择没有代价',
        },
      ],
    },
    { plan: reviewablePlan() }
  );
  assert.strictEqual(normalized.findings.length, 1);
  assert.strictEqual(normalized.findings[0].beatId, 'B4');
  assert.strictEqual(normalized.findings[0].severity, 'block');
});

test('上下文装配复用现有段落：只取人物卡/设定/前章，不带写手提示词', () => {
  const system = [
    '你是写手，负责写正文。',
    '',
    '## 人物设定',
    '杨平：主角，十八岁',
    '',
    '## 世界观设定',
    '温县：河内属县',
    '',
    '## 上一章结尾（前情摘要）',
    '杨平在司马府门前停下。',
    '',
    '## 当前章节正文',
    '（不应进入评审上下文的正文）',
  ].join('\n');
  const picked = planReview.pickContext(system);
  assert.ok(picked.includes('杨平：主角，十八岁'));
  assert.ok(picked.includes('温县：河内属县'));
  assert.ok(picked.includes('杨平在司马府门前停下'));
  assert.ok(!picked.includes('你是写手'));
  assert.ok(!picked.includes('不应进入评审上下文的正文'));
});

// ---- 流水线：四条路径 ----

test('通过：评审只调一次，正文照常交付', async () => {
  const chapterId = 'review-pass-ch1';
  await createChapter(chapterId, OUTLINE);
  fakeModel.setReview(PASS_REVIEW);
  fakeModel.setQueue([jsonResponse(reviewablePlan()), ...writingQueue()]);

  const before = fakeModel.reviewCalls.length;
  const events = await chat('写这一章', { chapterId });

  assert.strictEqual(fakeModel.reviewCalls.length - before, 1, '一次评审');
  assert.ok(events.find((event) => event.type === 'action'), '通过后必须交付正文');
  assert.ok(!events.find((event) => event.type === 'plan_ready'), '通过时不该暂停');
  const reviewEvent = events.find((event) => event.type === 'plan_review');
  assert.ok(reviewEvent, '评审结论要进 SSE');
  assert.strictEqual(reviewEvent.pass, true);

  const row = await planRowFor(chapterId);
  assert.ok(row, '拍表要落库');
  const stored = JSON.parse(row.plan);
  assert.strictEqual(stored.planReview.pass, true, '评审结论随计划留档');
  assert.strictEqual(row.status, 'confirmed');
});

test('不通过 → 自动重排一次 → 通过：用重排后的计划开写', async () => {
  const chapterId = 'review-replan-ch1';
  await createChapter(chapterId, OUTLINE);
  fakeModel.setReviewQueue([FAIL_REVIEW, PASS_REVIEW]);
  fakeModel.setQueue([
    jsonResponse(reviewablePlan()),
    jsonResponse(replannedPlan()),
    ...writingQueue(),
  ]);

  const beforePlan = planningCallCount();
  const events = await chat('写这一章', { chapterId });

  assert.strictEqual(planningCallCount() - beforePlan, 2, '重排一次，共两次规划');
  assert.ok(events.find((event) => event.type === 'action'), '重排后通过必须开写');
  assert.ok(!events.find((event) => event.type === 'plan_ready'), '重排后通过不该暂停');

  const reviews = events.filter((event) => event.type === 'plan_review');
  assert.ok(reviews.length >= 1);
  assert.strictEqual(reviews[reviews.length - 1].pass, true);
  assert.ok(reviews[reviews.length - 1].replans >= 1, '要记下重排过一次');

  const row = await planRowFor(chapterId);
  assert.strictEqual(row.status, 'confirmed');
  assert.strictEqual(JSON.parse(row.plan).chapterGoal, replannedPlan().chapterGoal);
});

test('两次不通过：不调用写手，停下来等作者', async () => {
  const chapterId = 'review-blocked-ch1';
  await createChapter(chapterId, OUTLINE);
  fakeModel.setReviewQueue([FAIL_REVIEW, FAIL_REVIEW]);
  fakeModel.setQueue([jsonResponse(reviewablePlan()), jsonResponse(replannedPlan())]);

  const beforeWriters = writerCalledCount();
  const beforePlan = planningCallCount();
  const events = await chat('写这一章', { chapterId });

  assert.strictEqual(planningCallCount() - beforePlan, 2, '自动重排只给一次');
  assert.strictEqual(writerCalledCount(), beforeWriters, '评审没过不得调用写手');
  assert.ok(!events.find((event) => event.type === 'action'), '不得交付正文');

  const ready = events.find((event) => event.type === 'plan_ready');
  assert.ok(ready, '必须停下来让作者处理');
  assert.ok(ready.review, 'plan_ready 要带评审结论');
  assert.strictEqual(ready.review.pass, false);
  assert.ok(ready.review.findings.some((finding) => finding.severity === 'block'));
  assert.ok(ready.planId, '要带 planId，作者才能改事件链或放行');

  const done = events.filter((event) => event.type === 'done').pop();
  assert.strictEqual(done.stopReason, 'plan_review_failed');

  const row = await planRowFor(chapterId);
  assert.strictEqual(row.status, 'draft', '未过评审的计划只能是草稿');
  assert.strictEqual(JSON.parse(row.plan).planReview.pass, false);

  // 同一份计划不再复用：作者补充材料后必须重新规划（见下一条用例）。
  const beforeSecond = planningCallCount();
  fakeModel.setReview(PASS_REVIEW);
  fakeModel.setQueue([jsonResponse(reviewablePlan()), ...writingQueue()]);
  const again = await chat('补充：让主簿当场拦住他', { chapterId });
  assert.strictEqual(planningCallCount() - beforeSecond, 1, '评审未过的计划不得复用');
  assert.ok(again.find((event) => event.type === 'action'), '补充后重排通过就开写');
});

test('作者明确放行：复用未过的计划开写，不重复暂停', async () => {
  const chapterId = 'review-accept-ch1';
  await createChapter(chapterId, OUTLINE);
  fakeModel.setReviewQueue([FAIL_REVIEW, FAIL_REVIEW]);
  fakeModel.setQueue([jsonResponse(reviewablePlan()), jsonResponse(replannedPlan())]);
  const paused = await chat('写这一章', { chapterId });
  const ready = paused.find((event) => event.type === 'plan_ready');
  assert.ok(ready && ready.review && ready.review.pass === false);

  // 作者点「已知风险，仍按这版写」：不选选项，直接放行。
  const chosen = await server.request(
    `/api/chapters/${chapterId}/plans/${ready.planId}/choose`,
    { method: 'POST', body: {} }
  );
  assert.strictEqual(chosen.status, 200);
  const row = await planRowFor(chapterId);
  assert.strictEqual(row.status, 'confirmed');
  const stored = JSON.parse(row.plan);
  assert.strictEqual(stored.planReview.accepted, true, '放行要留痕');

  const beforePlan = planningCallCount();
  const beforeReview = fakeModel.reviewCalls.length;
  fakeModel.setQueue(writingQueue());
  const events = await chat('写这一章', { chapterId, resumePlanId: ready.planId });

  assert.strictEqual(planningCallCount(), beforePlan, '放行后复用同一份计划');
  assert.strictEqual(fakeModel.reviewCalls.length, beforeReview, '放行过的计划不再重复评审');
  assert.ok(events.find((event) => event.type === 'action'), '放行后必须开写');
});

test('评审上下文带人物卡、设定卡与上一章摘要（复用现有装配）', async () => {
  const now = new Date().toISOString();
  const prevId = 'review-ctx-prev';
  const chapterId = 'review-ctx-ch2';

  // 上一章有正文：跨章承接段才会出现「上一章结尾（前情摘要）」。
  await createChapter(prevId, '', 1);
  await db.run('UPDATE chapters SET content = ?, blocks = ? WHERE id = ?', [
    '雪落了一夜。杨平在司马府门槛外停了停，把弓往肩上挂回去。',
    JSON.stringify([
      {
        id: 'blk-1',
        type: 'paragraph',
        content: '雪落了一夜。杨平在司马府门槛外停了停，把弓往肩上挂回去。',
      },
    ]),
    prevId,
  ]);
  await createChapter(chapterId, OUTLINE, 2);

  await db.run(
    'INSERT INTO characters (id, work_id, name, role, identity, created_at, modified_at) VALUES (?,?,?,?,?,?,?)',
    ['review-ctx-char', workId, '杨平', '主角', '十八岁，河内获嘉人', now, now]
  );
  await db.run(
    'INSERT INTO settings (id, work_id, name, category, content, importance, created_at, modified_at) VALUES (?,?,?,?,?,?,?,?)',
    ['review-ctx-set', workId, '温县县衙', 'place', '库房在后堂西侧，夜里只有一名老吏守库', 5, now, now]
  );

  fakeModel.setReview(PASS_REVIEW);
  fakeModel.setQueue([jsonResponse(reviewablePlan()), ...writingQueue()]);
  const before = fakeModel.reviewCalls.length;
  await chat('按杨平的旧案写这一章', { chapterId });

  assert.strictEqual(fakeModel.reviewCalls.length - before, 1);
  const system = String(fakeModel.reviewCalls[fakeModel.reviewCalls.length - 1].messages[0].content || '');
  assert.ok(system.includes('章节计划评审员'), '这是评审请求');
  assert.ok(system.includes('杨平'), '人物卡必须进评审上下文');
  assert.ok(system.includes('十八岁，河内获嘉人'), '人物卡的背景要在');
  assert.ok(system.includes('温县县衙'), '设定卡必须进评审上下文');
  assert.ok(system.includes('上一章结尾'), '上一章摘要必须进评审上下文');
  assert.ok(system.includes('司马府门槛外'), '上一章原文落点要在');
  assert.ok(system.includes('待评审的节拍表'), '评审要看到计划本身');
});
