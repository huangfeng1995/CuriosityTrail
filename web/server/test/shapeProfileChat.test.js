'use strict';

/**
 * 形态阈值档案接入写作主链路的回归测试。
 *
 * 走完整的 /api/ai/chat 链路（真 express + 真 provider 代码路径），只把模型端点
 * 换成假服务，造一部作品并写 works.writing_config：
 *   - enforceShape=false：正文照常下发，不做形态驱动的重写/补对白/后台修补，
 *     交付里不出现形态徽标，模型调用次数就是「不做形态重写」的那几次；
 *   - 空串（从未配置）：行为与接入前一致——同一段正文仍会触发形态重写并挂徽标。
 *
 * 夹具正文故意一句对白都不写：默认 profile 下它必然判 dialogue_low，
 * 于是形态重写与对白兜底都会被触发；关掉形态检查后两者都必须消失。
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

// ---------------------------------------------------------------------------
// 夹具：40 段（4 拍 × 10 段）、合计约 5100 字、无对白、无比喻、无泛称。
// 这样默认 profile 下只判 dialogue_low，不会额外触发续写/扩写/段均拆合。
// ---------------------------------------------------------------------------

const CAST = ['杨平', '杨俊', '老周', '庙祝', '差役', '门房', '车夫', '司马防', '主簿', '驿卒'];
const PLACE = ['庙檐下', '长廊里', '院门口', '石阶前', '偏厅里', '巷口', '城门边', '案前', '灯下', '屋角'];
const ACTION = [
  '把手按在门环上，指腹能摸到一层薄冰',
  '低头理了理被雨打湿的袖口，没有说话',
  '抬眼看了看檐角压下来的天色',
  '把伞靠在墙边，抖了抖衣上的雪',
  '侧耳听了听门里头的动静',
  '将名帖递过去，又慢慢收了回来',
  '在门槛外停了停，才抬脚进去',
  '把火盆往近处挪了挪，伸手烤了烤',
  '伸手掸了掸案上的灰，又退回半步',
  '把灯芯挑亮了一寸',
];
const DETAIL = [
  '指腹上那道旧伤又被冷风逼得发疼',
  '檐角的滴水正一滴一滴落在石阶上',
  '墙根的雪早被踩成一滩黑水',
  '门里有人轻轻咳了一声，又没了动静',
  '廊柱的影子已经斜到台阶边上',
  '远处传来一两声闷闷的更鼓',
  '炭火的气味压过了屋里的霉味',
  '纸页被风翻得哗啦一响',
  '灯芯忽然爆了一下，屋里暗了暗',
  '窗纸上的影子晃了晃，很快定住',
];
const SECOND = [
  '他把要说的话在心里过了一遍，终究没有先开口',
  '廊下静得能听见雪落下来的声音',
  '这件事他已经在路上想了很久，还是没想明白',
  '没有人迎出来，也没有人应声',
  '他忽然想起动身那天也是这样的天气',
  '屋里的炭盆烧得正旺，却没有多少暖意',
  '外面的人声远远的，隔着一层布',
  '他把手收进袖子里，站定不动',
  '那一瞬间，他几乎要转身就走',
  '风从门缝里挤进来，吹得灯火一偏',
];
const THIRD = [
  '他把外袍的下摆提起来，免得沾上台阶上的雪水',
  '屋檐下的风把灯笼吹得来回晃，影子也跟着晃',
  '这一路走过来，脚底已经冻得有些发木',
  '他没急着说话，只把手里的东西换到另一只手上',
  '院子里静悄悄的，连鸡犬的声音都听不见',
  '门轴响了一声，随后又归于安静',
  '墙角的炭灰堆得很高，说明这里常有人来',
  '他把灯笼往下压了压，免得火光晃到别人脸上',
  '屋里的人也在等，谁都不肯先出声',
  '鞋底在砖地上蹭了两下，才稳住身子',
];
const FOURTH = [
  '他把脚步放轻，沿着廊下的砖缝一步一步往前挪',
  '檐上的雪被风卷下来，落在肩头，很快化成一片凉',
  '门内的灯火从帘缝里透出来，在地面上铺了一道细长的亮',
  '他没有回头看，只把背挺得更直了一些',
  '院墙上挂着的旧灯笼已经褪了色，边角被风撕开',
  '这一处宅子比他想的要深，走了许久还没到头',
  '案上的书册摊开着，不知被谁翻到了中间一页',
  '廊柱上的漆剥落了几块，露出底下发黑的木头',
  '他把手心里的汗在衣角上擦干，才伸手去推门',
  '屋角的铜盆里结了一层薄冰，映着窗外的天光',
];
const TAIL = [
  '廊下的灯还亮着，把半截台阶照得发白，雪水顺着石缝渗下去',
  '阶前的雪化了半截，露出底下青黑的砖，砖面留着旧年的刻痕',
  '檐角的铜铃没有响，风从旁边绕过去，卷起几片没扫的枯叶',
  '院门始终虚掩着，门缝里透出一点暖意，隐约听见里头翻纸声',
  '炭盆里的火压得很低，偶尔才爆出一声响，影子跟着跳了一下',
  '窗纸透出一点白光，映在廊柱的侧面，把漆皮的裂纹照得很清楚',
  '远处的更鼓停了，城里只剩下风声，屋脊上的雪被吹得往下落',
  '砖缝里积着薄雪，踩上去咯吱响了一声，惊起墙头上一只老鸦',
  '案上的茶早就凉了，杯沿结了一圈茶垢，旁边压着半张白纸',
  '风从廊柱间穿过去，带起地上的几片枯叶，在台阶上打两个转',
];

/** 一组 20 段正文；offset 让两组不撞成重复（连续性检测会抓整段重演）。 */
function groupRows(label, offset) {
  const rows = [];
  for (let i = 0; i < 20; i += 1) {
    const j = i + offset;
    const cycle = Math.floor(j / 10);
    const pick = (pool, step, bonus) => pool[(j * step + bonus * cycle) % 10];
    rows.push(
      `${label}第${i + 1}段：` +
        `${pick(CAST, 1, 1)}在${pick(PLACE, 3, 2)}，` +
        `${pick(ACTION, 7, 3)}，${pick(DETAIL, 9, 4)}。` +
        `${pick(SECOND, 3, 5)}。${pick(THIRD, 7, 6)}。` +
        `${pick(FOURTH, 9, 8)}。${pick(TAIL, 3, 7)}。`
    );
  }
  return rows;
}

function groupBody(label, offset) {
  return groupRows(label, offset).join('\n\n');
}

/** 一份合格的节拍表：四拍，每拍都写清四件事。 */
function validPlanJson() {
  const beat = (id, type, goal, infoGain, endHook) => ({
    id,
    type,
    goal,
    obstacle: `${goal}的阻力`,
    cost: `${goal}要付的代价`,
    delta: { variable: '处境', from: '起点', to: '终点' },
    infoGain,
    actor: '主角',
    choice: `选择${goal}`,
    givesUp: `${goal}要付的代价`,
    newInfo: infoGain,
    endHook,
  });
  return JSON.stringify({
    chapterGoal: '主角查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出随身信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    beats: [
      beat('B1', '行动', '进入城隍庙', '庙里供着的是一张旧照片', '照片上的人穿着知县的官服'),
      beat('B2', '冲突', '问出照片来历', '旧案发生在二十年前', '庙祝说漏了那年冬天'),
      beat('B3', '转折', '从旧档里找记录', '缺失的几页正是案发前后', '主簿当夜请了病假'),
      beat('B4', '揭示', '确认照片上的人是谁', '取走照片的人留下了印泥', '县衙后门抬出一口箱子'),
    ],
  });
}

/** 覆盖自检：四拍都覆盖，证据必须是正文里真实存在的原句。 */
function coverageReply() {
  const first = groupRows('第一组', 0);
  const second = groupRows('第二组', 25);
  return {
    content: JSON.stringify({
      covered: [
        { id: 'B1', evidence: first[0].slice(0, 24) },
        { id: 'B2', evidence: first[10].slice(0, 24) },
        { id: 'B3', evidence: second[0].slice(0, 24) },
        { id: 'B4', evidence: second[10].slice(0, 24) },
      ],
      missing: [],
      weak: [],
      hookPresent: true,
      chapterGoalMet: true,
    }),
    finishReason: 'stop',
  };
}

function writerReply(text) {
  return {
    content: JSON.stringify({ action: 'append', content: text, reason: '按节拍表写', citations: [] }),
    finishReason: 'stop',
  };
}

/** 重写回复：四拍原样交回同一批段落，形态（无对白）因此仍然不合规。 */
function rewriteReply() {
  const first = groupRows('第一组', 0);
  const second = groupRows('第二组', 25);
  return {
    content: JSON.stringify({
      action: 'rewrite',
      beats: [
        { id: 'B1', paragraphs: first.slice(0, 10) },
        { id: 'B2', paragraphs: first.slice(10, 20) },
        { id: 'B3', paragraphs: second.slice(0, 10) },
        { id: 'B4', paragraphs: second.slice(10, 20) },
      ],
      reason: '按形态要求重写',
      citations: [],
    }),
    finishReason: 'stop',
  };
}

/** 造一部属于默认测试用户的作品与章节，可指定 writing_config。 */
async function seedChapter(writingConfig) {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  seedSeq += 1;
  const workId = `work-shape-${seedSeq}`;
  const chapterId = `chapter-shape-${seedSeq}`;
  const now = new Date().toISOString();
  const stored = writingConfig === undefined ? '' : JSON.stringify(writingConfig);

  await run(
    `INSERT INTO works
       (id, user_id, title, genre, synopsis, outline, target_words, writing_config, quality_config, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?, ?, ?)`,
    // 这一组只测形态：关掉写后自审，免得它的判定调用混进调用次数断言。
    [workId, user.id, `形态配置作品${seedSeq}`, stored, '{"enabled":false}', now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [chapterId, workId, `第${seedSeq}章`, seedSeq, '主角进庙查旧案。', now, now]
  );

  return { workId, chapterId };
}

/** 发一条消息，收集整条 SSE 流里的事件。 */
async function chat(message, extra = {}) {
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body: { message, roleKey: 'writer', ...extra },
  });
  assert.strictEqual(res.status, 200, '形态配置不能把正常请求变成 5xx');

  const text = await res.text();
  return text
    .split('\n\n')
    .filter((chunk) => chunk.trim().startsWith('data:'))
    .map((chunk) => {
      const payload = chunk.slice(5).trim();
      return payload === '[DONE]' ? { type: 'done' } : JSON.parse(payload);
    });
}

/** 取本轮新增模型调用的最后一条 user 指令。 */
function instructionOf(call) {
  const messages = (call && call.messages) || [];
  return String((messages[messages.length - 1] || {}).content || '');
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

/** 一轮完整的「规划 → 两组起稿 → 覆盖自检」，之后按形态是否开启决定要不要重写。 */
function baseQueue() {
  return [
    { content: validPlanJson(), finishReason: 'stop' },
    writerReply(groupBody('第一组', 0)),
    writerReply(groupBody('第二组', 25)),
    coverageReply(),
  ];
}

// ---------------------------------------------------------------------------
// 1. enforceShape=false：正文照常下发，不做形态重写/补对白，不挂形态徽标
// ---------------------------------------------------------------------------

test('enforceShape=false：正文照常下发，不做形态重写，交付不带形态徽标', async () => {
  process.env.POLICY_MODE = 'legacy';
  const { workId, chapterId } = await seedChapter({ enforceShape: false });
  const before = fakeModel.calls.length;
  fakeModel.setQueue(baseQueue());
  // 队列之外的调用（不该发生）一律给覆盖自检，调用次数断言会抓到它。
  fakeModel.setDefault(coverageReply());

  const events = await chat('写这一章', { workId, chapterId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');
  assert.ok(action.content.includes('第一组第1段'), '第一组正文必须交付');
  assert.ok(action.content.includes('第二组第1段'), '第二组正文必须交付');

  const calls = fakeModel.calls.slice(before);
  assert.strictEqual(
    calls.length,
    4,
    `关掉形态检查后只应有 规划 + 两组起稿 + 覆盖自检 四次调用，实际 ${calls.length} 次`
  );
  for (const call of calls) {
    const instruction = instructionOf(call);
    assert.ok(
      !/本拍段落形态不合规/.test(instruction) && !/对白不足/.test(instruction),
      '关掉形态检查后不能再发形态/对白驱动的重写指令'
    );
  }

  assert.ok(
    !/段落自检/.test(action.reason || ''),
    `交付里不能出现形态徽标，实际 reason：${action.reason}`
  );
  assert.deepStrictEqual(
    action.beatCheck.shapeDelivery.blocking,
    [],
    '形态检查关掉后交付判定不应产生 blocking'
  );
  assert.strictEqual(action.shapeShortfall, undefined, '不再有形态缺口清单');
  assert.ok(
    !events.some((event) => /补对白|正在重写缺少节拍的组/.test(event.label || '')),
    '不应出现形态重写或补对白的进度信号'
  );
});

// ---------------------------------------------------------------------------
// 2. 空串（从未配置）：行为与接入前一致——正文照常下发，形态只作诊断
// ---------------------------------------------------------------------------

test('writing_config 为空串：行为与接入前一致，正文照常下发，不再做形态重写', async () => {
  const { workId, chapterId } = await seedChapter();
  const before = fakeModel.calls.length;
  fakeModel.setQueue(baseQueue());
  fakeModel.setDefault(coverageReply());

  const events = await chat('写这一章', { workId, chapterId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '正文应当照常下发');

  const calls = fakeModel.calls.slice(before);
  assert.ok(
    !calls.some((call) => /对白不足|本拍段落形态不合规/.test(instructionOf(call))),
    '形态与对白占比只是参考数值，不再驱动重写'
  );
  assert.ok(
    (action.beatCheck.shapeDelivery.blocking || []).length > 0,
    '默认 profile 下这段无对白正文仍会被检出，但检出不影响交付'
  );
});

// ---------------------------------------------------------------------------
// 3. 配置写坏：回落默认形态标准，整轮对话不能因此失败
// ---------------------------------------------------------------------------

test('writing_config 写坏（非合法 JSON）：回落默认标准，正文照常下发', async () => {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  seedSeq += 1;
  const workId = `work-shape-broken-${seedSeq}`;
  const chapterId = `chapter-shape-broken-${seedSeq}`;
  const now = new Date().toISOString();
  await run(
    `INSERT INTO works
       (id, user_id, title, genre, synopsis, outline, target_words, writing_config, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?, ?)`,
    [workId, user.id, `写坏配置的作品${seedSeq}`, '{ 这不是 JSON', now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [chapterId, workId, `第${seedSeq}章`, seedSeq, '主角进庙查旧案。', now, now]
  );

  const before = fakeModel.calls.length;
  fakeModel.setQueue(baseQueue());
  fakeModel.setDefault(coverageReply());

  const events = await chat('写这一章', { workId, chapterId });
  const action = events.find((event) => event.type === 'action');

  assert.ok(action, '配置写坏不能把整轮对话拖成失败');
  assert.ok(action.content.includes('第一组第1段'));
  // 回落到默认标准：与空串一样不触发形态重写，交付的形态判定按默认 profile 算。
  assert.ok(
    !fakeModel.calls.slice(before).some((call) => /对白不足|本拍段落形态不合规/.test(instructionOf(call))),
    '写坏的配置必须回落默认形态标准'
  );
  assert.ok(
    (action.beatCheck.shapeDelivery.blocking || []).length > 0,
    '写坏的配置必须回落默认形态标准'
  );
});

// ---------------------------------------------------------------------------
// 4. 文风卡与写法检查冲突：规划不再派对白占比，也不再逼写手补对白
// ---------------------------------------------------------------------------

test('文风卡要求对白不超过 10%：本轮不再触发补对白，规划也不再派对白占比', async () => {
  const { workId, chapterId } = await seedChapter();
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  const now = new Date().toISOString();
  await run(
    `INSERT INTO style_cards
       (id, user_id, work_id, kind, title, source, excerpt, rules, enabled, created_at, modified_at)
     VALUES (?, ?, ?, 'good', '克制的对白', 'paste', '', ?, 1, ?, ?)`,
    [
      `style-conflict-${workId}`,
      user.id,
      workId,
      JSON.stringify({ summary: '少写对白', metrics: { dialogueRatio: { min: 0, max: 10 } } }),
      now,
      now,
    ]
  );

  const before = fakeModel.calls.length;
  fakeModel.setQueue(baseQueue());
  fakeModel.setDefault(coverageReply());

  const events = await chat('写这一章', { workId, chapterId });
  const action = events.find((event) => event.type === 'action');
  assert.ok(action, '正文应当照常下发');

  const calls = fakeModel.calls.slice(before);
  const dialoguePush = calls.filter((call) => /对白不足（全章|次补对白/.test(instructionOf(call)));
  assert.strictEqual(
    dialoguePush.length,
    0,
    `文风卡明确要求低对白时，不能再按写法下限要求补对白。实际命中：${dialoguePush
      .map((call) => instructionOf(call).slice(0, 300))
      .join('\n---\n')}`
  );

  // 规划请求里不再有对白占比目标，只要求把四件事写清。
  const planCall = calls.find((call) =>
    String((call.messages || [])[0]?.content || '').includes('你是章节节拍规划器')
  );
  assert.ok(planCall, '应当先调节拍规划器');
  const planSystem = String(planCall.messages[0].content);
  assert.doesNotMatch(planSystem, /dialoguePercent/, '规划不再派对白占比');
  assert.match(planSystem, /actor（谁做出选择）/);
});

// ---------------------------------------------------------------------------
// 5. 无大纲：AI 起草事件链，明确标注草稿，不再走六类功能重排
// ---------------------------------------------------------------------------

test('无大纲写作：事件链标为 AI 起草，SSE 通知作者，且不要求六类功能拍', async () => {
  const { workId, chapterId } = await seedChapter({ enforceShape: false });
  const before = fakeModel.calls.length;
  fakeModel.setQueue(baseQueue());
  fakeModel.setDefault(coverageReply());

  const events = await chat('写这一章', { workId, chapterId });
  assert.ok(events.find((event) => event.type === 'action'), '正文应当照常下发');

  const planEvent = events.find((event) => event.type === 'story_plan');
  assert.ok(planEvent, '事件链落库后应通知编辑区');
  assert.strictEqual(planEvent.chapterId, chapterId);
  assert.strictEqual(planEvent.source, 'draft');

  const draftNotice = events.find(
    (event) => event.type === 'notice' && /事件链由 AI 起草/.test(event.content || '')
  );
  assert.ok(draftNotice, '无大纲时必须明确告诉作者这是 AI 拟的');
  assert.match(draftNotice.content, /本章事件链/);

  const row = await get('SELECT * FROM chapter_plans WHERE chapter_id = ?', [chapterId]);
  assert.ok(row, '事件链必须落库，作者稍后才能查看和修改');
  const stored = JSON.parse(row.plan);
  assert.strictEqual(stored.chainSource, 'draft');
  assert.deepStrictEqual(stored.functionMissing, []);
  assert.deepStrictEqual(stored.shareMissing, []);

  const calls = fakeModel.calls.slice(before);
  const planCalls = calls.filter((call) =>
    String((call.messages || [])[0]?.content || '').includes('你是章节节拍规划器')
  );
  assert.strictEqual(planCalls.length, 1, '不应再因「缺六类功能拍」发起第二次规划');
  const planSystem = String(planCalls[0].messages[0].content);
  assert.match(planSystem, /本章没有作者写好的大纲。事件链由你/);
  assert.doesNotMatch(planSystem, /六类必须各出现至少一次/);

  for (const call of calls) {
    const instruction = instructionOf(call);
    assert.ok(
      !/功能拍自检：节拍表的功能分类不完整/.test(instruction),
      '不能再发六类功能重排指令'
    );
  }
});
