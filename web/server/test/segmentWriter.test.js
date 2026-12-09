'use strict';

/**
 * 分段起稿的编排测试。
 *
 * 不发真实请求，用假的 runSegment 驱动完整流程，专盯用户点名的六件事：
 * 拼接不重复、中间组不收尾、最后一组才收束、续写只一次、
 * 调用超限能降级、缺拍只重写对应组。
 */

const test = require('node:test');
const assert = require('node:assert');

const segmentWriter = require('../services/agent/segmentWriter');
const { countWords } = require('../services/wordCount');

const TYPES = ['行动', '冲突', '转折', '揭示'];

function makePlan(beatCount, paragraphs = 3) {
  return {
    chapterGoal: '查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    beats: Array.from({ length: beatCount }, (_, i) => ({
      id: `B${i + 1}`,
      type: TYPES[i % TYPES.length],
      goal: `本拍目标${i + 1}`,
      obstacle: `本拍阻碍${i + 1}`,
      cost: `本拍代价${i + 1}`,
      delta: { variable: '处境', from: `起点${i + 1}`, to: `终点${i + 1}` },
      infoGain: `信息增量${i + 1}`,
      paragraphs,
      endHook: `小钩子${i + 1}`,
    })),
  };
}

/** 生成约 100 字 × count 段的假正文。 */
function body(label, count = 8, lastParagraph = '') {
  const sentence = '风雪压着庙檐，他把手按在门环上，指腹能摸到一层薄冰，门里有人轻轻咳了一声。';
  const rows = Array.from(
    { length: count },
    (_, i) => `${label}第${i + 1}段：${sentence}${sentence}${sentence}`
  );
  if (lastParagraph) rows.push(lastParagraph);
  return rows.join('\n\n');
}

/** 按顺序吐出预设回复，并记录每次调用的指令。 */
function makeRunner(replies) {
  const seen = [];
  let index = 0;
  const run = async (meta) => {
    seen.push(meta);
    const reply = replies[index] ?? replies[replies.length - 1];
    index += 1;
    const content = typeof reply === 'function' ? reply(meta) : reply;
    return { content, finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 } };
  };
  run.seen = seen;
  return run;
}

test('8 拍按 3 拍一组切成 3 组，每组 2–4 拍', () => {
  const groups = segmentWriter.planSegments(makePlan(8));
  assert.deepStrictEqual(groups.map((g) => g.beatIds), [
    ['B1', 'B2', 'B3'],
    ['B4', 'B5', 'B6'],
    ['B7', 'B8'],
  ]);
  for (const group of groups) {
    assert.ok(group.beats.length >= 2 && group.beats.length <= 4, '每组 2–4 拍');
  }
  assert.strictEqual(groups.filter((g) => g.isLast).length, 1, '只有一组是最后一组');
});

test('每组指令都带完整节拍表引用、已写尾部与目标篇幅', () => {
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  const middle = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[1],
    groups,
    tail: '上一组最后一段原文。',
  });

  assert.match(middle, /完整节拍表见 system/, '每次调用都要带完整节拍表');
  assert.match(middle, /本组只写这几拍：B4、B5、B6/);
  assert.match(middle, /已经写完：B1、B2、B3/);
  assert.match(middle, /后面才写：B7、B8/);
  assert.match(middle, /上一组最后一段原文。/, '要带已写正文最后 2–3 段');
  assert.match(middle, /本组大致写 \d+ 个汉字（纯汉字，不含标点）/);
  assert.match(middle, /不要提前收尾，不要总结，不要重复前文，不要埋全章钩子/);
  assert.match(middle, /禁止出现「就这样」「从此」/, '中间组要明确禁收尾');

  const last = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[2],
    groups,
    tail: '上一组最后一段原文。',
  });
  assert.match(last, /可以收束本章/);
  assert.match(last, /章末钩子/);
});

test('交付只写一次：组指令给具体拍号，重复拍在重写里被点名', () => {
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  const brief = { items: [], handoverBeat: 'B6' };

  const inGroup = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups.find((g) => g.beatIds.includes('B6')),
    groups,
    tail: '上一组最后一段原文。',
    brief,
  });
  assert.match(inGroup, /本章交付只发生一次，就落在本组的 B6 拍/);

  const other = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups.find((g) => !g.beatIds.includes('B6')),
    groups,
    tail: '上一组最后一段原文。',
    brief,
  });
  assert.match(other, /本章交付只发生一次，已在第 B6 拍完成/);

  const dupGroup = groups.find((g) => g.beatIds.includes('B4'));
  const rewrite = segmentWriter.buildBeatRewriteInstruction({
    plan,
    group: dupGroup,
    groups,
    problemIds: ['B4'],
    handoverDupIds: ['B4'],
    brief,
    tail: '上一组最后一段原文。',
    nextHead: '',
  });
  assert.match(rewrite, /B4：本章交付只发生一次，已在第 B6 拍完成/);
  assert.match(rewrite, /只保留递、接、握住手这类预备动作/);
});

test('编排与可读性要求写进起稿、续写与重写指令，不再有数字门槛', () => {
  const plan = makePlan(4);
  const groups = segmentWriter.planSegments(plan);

  const middle = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[0],
    groups,
    tail: '上一组最后一段原文。',
  });
  const last = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[1],
    groups,
    tail: '上一组最后一段原文。',
  });
  const continuation = segmentWriter.buildContinuationInstruction({
    plan,
    group: groups[0],
    groups,
    tail: '上一组最后一段原文。',
    remainingParagraphs: 4,
    remainingChars: 400,
  });
  const rewrite = segmentWriter.buildBeatRewriteInstruction({
    plan,
    group: groups[1],
    groups,
    problemIds: ['B3'],
    tail: '上一组最后一段原文。',
    nextHead: '',
  });

  for (const instruction of [middle, last, continuation, rewrite]) {
    assert.match(instruction, /全章按长章体量写/);
    assert.match(instruction, /4800–5600 字/);
    assert.match(instruction, /每拍段落数必须等于节拍表的段数（允许 ±2 段）/, '段数按拍，允许 ±2');
    assert.match(instruction, /拆出来的碎段会被代码合并回相邻段/, '要写明超段会被代码收');
    assert.match(instruction, /先把本组字数写够 → 再把每拍段数收到计划 ±2 → 最后才是段长分布/, '三口径优先级要写死');
    assert.match(instruction, /段长按范文分布写，不逐段卡 80–140/, '段长改成分布校验');
    assert.match(instruction, /单段不得超过 320 字/, '唯一硬拦是 320 字');
    assert.match(instruction, /40–79 字段不超过全章 39%/, '40–79 占比按范文实测 +10pp');
    assert.match(instruction, /连续 3 段都 <40 字才算「碎」/, '连续短段阈值来自实测');
    assert.match(instruction, /段均向范文 112 字看齐/, '段均按范文中心值');
    assert.match(instruction, /不要为凑 80 字把短段拉长/, '不能把短段硬拉长');
    assert.match(instruction, /对白必须与动作\/叙述合并在同一段/, '对白不得连续独立成段');
    assert.match(instruction, /引号统一用全角 “”，禁止使用「」/);
    assert.match(instruction, /关键交流必须写成直接引语/, '关键对话必须用人物原话');
    assert.match(instruction, /不要用「他说他问我是否……」这类转述代替关键对话/);
    assert.match(instruction, /每次对话都要推动一次变化/);
    assert.match(instruction, /每一拍都要有变量变化、信息增量和代价/);
    assert.match(instruction, /交稿前自检/);
    assert.match(instruction, /含标点/, '字数口径必须写明含标点');
    assert.match(instruction, /段数按本组各拍计划（±2 段）/, '自检也要核对段数');

    assert.doesNotMatch(instruction, /14%–22%/, '对白占比已降级为诊断指标，不能再当门槛');
    assert.doesNotMatch(instruction, /不少于 25 字/, '段落下限已降级为诊断指标');
    assert.doesNotMatch(instruction, /段均以/, '不能给段落均长锚点');
    assert.doesNotMatch(instruction, /目标的 105%/, '续写不再设 105% 硬线');
  }

  for (const instruction of [last, continuation, rewrite]) {
    assert.match(instruction, /不得复述已完成内容/);
    assert.match(instruction, /开头第一句必须接着.*最后一个动作/, '接续必须从最后一个动作往下写');
    assert.match(
      instruction,
      /不要从「回忆」「找灵感」「重新交代」的角度重开/,
      '续写不能从找灵感的角度重讲'
    );
  }
  assert.match(continuation, /按各拍计划段数（±2 段）落段/, '续写也要按拍段落数收口');
  // X1 长度优先于段数：段数只定优先区间，为压掉超长段多出的段不判失败。
  assert.match(rewrite, /段数优先落在 \d+–\d+ 段/);
  assert.match(rewrite, /允许超出计划 ±2，只记数、不判失败/);
  assert.match(rewrite, /不要为凑数拉长段落/);
});

test('S2 篇幅配额：组指令带每拍目标汉字数与 85% 未完成线，扩写只补不推进', () => {
  const plan = makePlan(6, 5);
  const functions = ['opening', 'discussion', 'identity', 'father', 'farewell', 'departure'];
  const shares = [9, 14, 30, 15.5, 25, 6.5];
  plan.beats = plan.beats.map((beat, index) => ({
    ...beat,
    function: functions[index],
    wordShare: shares[index],
    targetChars: Math.round(shares[index] * 50),
  }));
  const groups = segmentWriter.planSegments(plan);
  const group = groups.find((item) => item.beatIds.includes('B3'));

  const draft = segmentWriter.buildSegmentInstruction({
    plan,
    group,
    groups,
    tail: '上一组最后一段原文。',
  });
  assert.match(draft, /## 本组各拍目标（纯汉字，不含标点）/);
  assert.match(draft, /B3（identity）：目标 1500 个汉字（纯汉字不含标点），段数 3–7 段/);
  assert.match(draft, /不足 1275 字视为未完成/);

  const continuation = segmentWriter.buildContinuationInstruction({
    plan,
    group,
    groups,
    tail: '上一组最后一段原文。',
    remainingParagraphs: 3,
    remainingChars: 500,
  });
  assert.match(continuation, /B3（identity）：目标 1500 个汉字/);

  const rewrite = segmentWriter.buildBeatRewriteInstruction({
    plan,
    group,
    groups,
    problemIds: [],
    expandShots: [{ id: 'B3', chars: 597, target: 1500 }],
    tail: '上一组最后一段原文。',
    nextHead: '',
  });
  assert.match(rewrite, /## 扩写（只补不推进）/);
  assert.match(rewrite, /B3：当前 597 个汉字 → 目标 1500 个汉字/);
  assert.match(rewrite, /只补细节、环境、动作、对话与人物心理，不推进情节、不新增事件、不提前揭示/);
  assert.match(rewrite, /这些拍节拍齐全，只是篇幅不足/);
  assert.match(rewrite, /不许用加空段、拆句、加标点凑字数/);
  assert.match(rewrite, /段长按范文分布（多数 80–140/);
  assert.match(rewrite, /只记数、不判失败/);
});

/** 六拍计划，B3（identity）目标 1500 汉字 = 30% × 5000。 */
function shotQuotaPlan() {
  const plan = makePlan(6, 5);
  const functions = ['opening', 'discussion', 'identity', 'father', 'farewell', 'departure'];
  const shares = [9, 14, 30, 15.5, 25, 6.5];
  plan.beats = plan.beats.map((beat, index) => ({
    ...beat,
    function: functions[index],
    wordShare: shares[index],
    targetChars: Math.round(shares[index] * 50),
  }));
  return plan;
}

/** checkWordShares 的最小形状：篇幅判定只需要 id 与纯汉字数。 */
function shotReport(charsById) {
  return {
    applicable: true,
    beats: Object.entries(charsById).map(([id, chars]) => ({ id, chars, target: 0 })),
  };
}

test('S2 扩写触发：B3 目标 1500 实际 600 → 判不足并进入扩写', () => {
  const plan = shotQuotaPlan();
  const report = shotReport({ B1: 450, B2: 700, B3: 600, B4: 775, B5: 1250, B6: 325 });

  assert.deepStrictEqual(
    segmentWriter.findShortShots(plan, report),
    [{ id: 'B3', chars: 600, target: 1500 }],
    '只有 B3 低于 1275（1500 × 85%），必须触发扩写'
  );

  const under = segmentWriter.underFilledShots(plan, report);
  assert.deepStrictEqual(under, [
    { beatId: 'B3', chars: 600, target: 1500, note: '【篇幅自检：第B3拍 600/1500】' },
  ]);
});

test('S2 扩写不触发：B3 目标 1500 实际 1400（93%）→ 不扩写', () => {
  const plan = shotQuotaPlan();
  const report = shotReport({ B1: 450, B2: 700, B3: 1400, B4: 775, B5: 1250, B6: 325 });

  assert.deepStrictEqual(
    segmentWriter.findShortShots(plan, report),
    [],
    '1400 已过 85% 线（1275），不该再占一次扩写调用'
  );
});

test('S2 扩写一次后仍不足：1300 → 不再重试，但记 underFilledShots', () => {
  const plan = shotQuotaPlan();
  const report = shotReport({ B3: 1300 });

  assert.deepStrictEqual(
    segmentWriter.findShortShots(plan, report),
    [],
    '1300 已过 85%，扩写只允许一次，不能再触发'
  );
  assert.deepStrictEqual(
    segmentWriter.underFilledShots(plan, report, ['B3']),
    [{ beatId: 'B3', chars: 1300, target: 1500, note: '【篇幅自检：第B3拍 1300/1500】' }],
    '扩写过的拍没到目标，交付时必须显式记录'
  );
});

test('U2 记录口径：扩写过的拍 1450/1500（96.7%）不再记，1400（93.3%）仍记', () => {
  const plan = shotQuotaPlan();

  assert.deepStrictEqual(
    segmentWriter.underFilledShots(plan, shotReport({ B3: 1450 }), ['B3']),
    [],
    '95%–100% 的尾差不打扰作者'
  );
  assert.deepStrictEqual(
    segmentWriter.underFilledShots(plan, shotReport({ B3: 1400 }), ['B3']),
    [{ beatId: 'B3', chars: 1400, target: 1500, note: '【篇幅自检：第B3拍 1400/1500】' }],
    '低于 95% 仍要如实记录'
  );
});

test('U1 扩写指令只点名不足的拍，写死计划段数与 80–140，禁止合并凑字数', () => {
  const group = {
    index: 0,
    beatIds: ['B3'],
    beats: [{ id: 'B3', paragraphs: 12 }],
    content: Array.from({ length: 10 }, () => '原'.repeat(70)).join('\n\n'),
  };
  const instruction = segmentWriter.buildExpandInstruction({
    group,
    groups: [{}, {}],
    beats: group.beats,
    shots: [{ id: 'B3', chars: 709, target: 1500 }],
  });

  assert.match(instruction, /只给第 1\/2 组的 B3 追加正文/);
  assert.match(instruction, /B3：目标 1500 字，现在 709 字，还差 791 字/);
  assert.match(instruction, /本拍现有 10 段、计划 12 段，本次最多再加 4 段/);
  assert.match(instruction, /只追加，不重写/);
  assert.ok(!/B4/.test(instruction), '不得点名其他拍');
});

test('U1 只替换点名拍的段落，同组其他拍原样保留', () => {
  const group = {
    index: 0,
    beatIds: ['B1', 'B2'],
    beats: [{ id: 'B1', paragraphs: 2 }, { id: 'B2', paragraphs: 2 }],
    content: ['甲'.repeat(90), '乙'.repeat(90), '丙'.repeat(90), '丁'.repeat(90)].join('\n\n'),
  };
  const plan = { beats: [{ id: 'B1', paragraphs: 2 }, { id: 'B2', paragraphs: 2 }] };

  // 重写只给了 B2 的新段；B1 的段落由调用方按原稿切出后原样传进来。
  const trim = segmentWriter.trimBeatParagraphs(group, plan, ['B2'], {
    chunks: [['甲'.repeat(90), '乙'.repeat(90)], ['戊'.repeat(100), '己'.repeat(100)]],
  });

  assert.strictEqual(trim.merged, 0, '段数正好等于计划，不该合并');
  const rows = group.content.split('\n\n');
  assert.strictEqual(rows.length, 4);
  assert.match(rows[0], /^甲/);
  assert.match(rows[1], /^乙/);
  assert.match(rows[2], /^戊/);
  assert.match(rows[3], /^己/);
});

/** 两拍、每拍 5 段、每段 90 字，形态与计划完全对齐。 */
function expandablePlan() {
  return {
    beats: [
      { id: 'B1', paragraphs: 5, targetChars: 700 },
      { id: 'B2', paragraphs: 5, targetChars: 700 },
    ],
  };
}

function expandableGroup() {
  return {
    index: 0,
    beatIds: ['B1', 'B2'],
    beats: [
      { id: 'B1', paragraphs: 5 },
      { id: 'B2', paragraphs: 5 },
    ],
    content: Array.from({ length: 10 }, () => '原'.repeat(90)).join('\n\n'),
  };
}

test('U1 扩写不收敛时内部再扩一次，段数补齐后接受', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  let attempts = 0;
  const runSegment = async () => {
    attempts += 1;
    const paragraphs = attempts === 1
      ? ['短'.repeat(30)]
      : Array.from({ length: 5 }, () => '补'.repeat(120));
    return { content: '', parsed: { beats: [{ id: 'B2', paragraphs }] }, finishReason: 'stop' };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 700 }],
    runSegment,
  });

  assert.strictEqual(out.callCount, 1, '第一次写得太少退了名额，只剩一次真正计数的调用');
  assert.strictEqual(out.refundedCalls, 1);
  assert.deepStrictEqual(out.unconverged, []);
  assert.strictEqual(out.expanded.length, 1);
  assert.strictEqual(out.expanded[0].attempt, 2);
  assert.strictEqual(out.calls.filter((call) => call.kind === 'expand').length, 2);
});

test('U1 两次都不合规：保留原稿并记 unconverged', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  const before = groups[0].content;
  const runSegment = async () => ({
    content: '',
    parsed: { beats: [{ id: 'B2', paragraphs: ['短'.repeat(30), '短'.repeat(30)] }] },
    finishReason: 'stop',
  });

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 700 }],
    runSegment,
  });

  assert.strictEqual(groups[0].content, before, '不合规的正文不能写回');
  assert.strictEqual(out.unconverged.length, 1);
  assert.strictEqual(out.unconverged[0].beatIds[0], 'B2');
  assert.ok(out.unconverged[0].problems.length > 0);
});

/** 两拍共用一组、每拍 5 段的完整计划与正文，重写测试用。 */
function rewriteFixture() {
  const plan = makePlan(2, 5);
  const groups = segmentWriter.planSegments(plan);
  groups[0].content = body('原', 10);
  return { plan, groups };
}

/** 返回结构化拍 JSON 的假回复（模拟 segmentRun 解析后的 parsed）。 */
function parsedRunner(replies) {
  const seen = [];
  let index = 0;
  const run = async (meta) => {
    seen.push(meta);
    const payload = replies[index] ?? replies[replies.length - 1];
    index += 1;
    return { content: '', parsed: payload, finishReason: 'stop', usage: {} };
  };
  run.seen = seen;
  return run;
}

function beatReply(id, paragraphs) {
  return { action: 'rewrite', beats: [{ id, paragraphs }] };
}

test('D1 扩写只补 100 字（缺口 700）判无效：不写回、记录净增、退回调用名额', async () => {
  const plan = { beats: [{ id: 'B2', paragraphs: 5, targetChars: 1000 }] };
  const groups = [{
    index: 0,
    beatIds: ['B2'],
    beats: [{ id: 'B2', paragraphs: 5 }],
    content: Array.from({ length: 5 }, () => '原'.repeat(60)).join('\n\n'),
  }];
  const before = groups[0].content;
  let attempts = 0;
  const runSegment = async () => {
    attempts += 1;
    // 第一次只追加 100 字（缺口 700）；第二次故意超 140 字被逐段丢掉，
    // 让本轮只留下一条「写得太少」的无效记录。
    const paragraphs = attempts === 1
      ? ['补'.repeat(50), '补'.repeat(50)]
      : ['长'.repeat(150)];
    return { content: '', parsed: { beats: [{ id: 'B2', paragraphs }] }, finishReason: 'stop' };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 1000 }],
    runSegment,
  });

  assert.strictEqual(out.expandIneffective.length, 1, '净增不足缺口一半必须记无效');
  const record = out.expandIneffective[0];
  assert.strictEqual(record.beats[0].beatId, 'B2');
  assert.strictEqual(record.beats[0].net, 100);
  assert.strictEqual(record.beats[0].gap, 700);
  assert.strictEqual(groups[0].content, before, '无效扩写不能写回');
  assert.strictEqual(out.expanded.length, 0, '无效扩写不计入已扩写');
  assert.strictEqual(out.refundedCalls, 1, '无效那次必须退回名额');
  assert.strictEqual(out.callCount, 1, '退回后只剩一次重试调用');
});

test('D2 扩写按交付口径验收：40–79 字段不被拒，超出段数上限只丢新增段', async () => {
  // 每拍计划 8 段，B2 现有 8 段 ×75 字 = 600 字，目标 900（缺口 300，至少补 150）。
  const plan = { beats: [{ id: 'B1', paragraphs: 5, targetChars: 900 }, { id: 'B2', paragraphs: 8, targetChars: 900 }] };
  const groups = [{
    index: 0,
    beatIds: ['B1', 'B2'],
    beats: [
      { id: 'B1', paragraphs: 5 },
      { id: 'B2', paragraphs: 8 },
    ],
    content: [
      ...Array.from({ length: 5 }, () => '甲'.repeat(120)),
      ...Array.from({ length: 8 }, () => '乙'.repeat(75)),
    ].join('\n\n'),
  }];
  const runSegment = async () => ({
    content: '',
    // 3 段 × 75 字：全在 40–79 区间，按旧的「每段 80–140」会被整组拒绝。
    parsed: { beats: [{ id: 'B2', paragraphs: Array.from({ length: 3 }, () => '补'.repeat(75)) }] },
    finishReason: 'stop',
  });

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 600, target: 900 }],
    runSegment,
  });

  assert.strictEqual(out.expanded.length, 1, '40–79 的新增段应被接受，净增 150 达到缺口一半');
  assert.strictEqual(out.expandIneffective.length, 0);
  assert.ok(groups[0].content.includes('补'.repeat(75)), '有效的扩写正文要写回');

  // 段数上限 = 计划 8 + 容差 2 = 10，现有 8 段 → 只能加 2 段，第 3 段丢新增。
  assert.strictEqual(out.expandRejected.length, 1);
  assert.strictEqual(out.expandRejected[0].dropped.length, 1);
  assert.match(out.expandRejected[0].dropped[0].reason, /段数上限/);
  const kept = groups[0].content.split('\n\n').filter((p) => p.startsWith('补'));
  assert.strictEqual(kept.length, 2, '超出上限时丢新增段，原稿一段不动');
});

test('D1 扩写补足 395 字（缺口 700）通过：写回并计入已扩写', async () => {
  const plan = { beats: [{ id: 'B2', paragraphs: 10, targetChars: 1000 }] };
  const groups = [{
    index: 0,
    beatIds: ['B2'],
    beats: [{ id: 'B2', paragraphs: 10 }],
    content: Array.from({ length: 5 }, () => '原'.repeat(60)).join('\n\n'),
  }];
  const runSegment = async () => ({
    content: '',
    parsed: { beats: [{ id: 'B2', paragraphs: Array.from({ length: 5 }, () => '补'.repeat(139)) }] },
    finishReason: 'stop',
  });

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 1000 }],
    runSegment,
  });

  assert.deepStrictEqual(out.expandIneffective, []);
  assert.strictEqual(out.expanded.length, 1);
  assert.ok(groups[0].content.includes('补'.repeat(139)), '有效扩写必须写回');
  assert.strictEqual(out.callCount, 1);
});

test('V1 单拍违规只替换该拍，同组其他拍字节级不变', async () => {
  const { plan, groups } = rewriteFixture();
  const before = segmentWriter.splitParagraphs(groups[0].content);
  const ranges = segmentWriter.beatParagraphRanges(groups[0].beats, before.length);
  const b1Before = before.slice(ranges[0][0], ranges[0][1]);

  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 5 }, () => '改'.repeat(100))),
  ]);
  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B2'], weak: [] },
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(runner.seen.length, 1, '只重写一组一次');
  assert.match(runner.seen[0].instruction, /只重写这一组里的指定拍/);
  const after = segmentWriter.splitParagraphs(out.groups[0].content);
  assert.deepStrictEqual(
    after.slice(0, b1Before.length),
    b1Before,
    'B1 的段落必须与重写前逐字相同'
  );
  assert.ok(
    after.slice(b1Before.length).every((paragraph) => paragraph.startsWith('改')),
    '只替换被点名的 B2'
  );
});

test('V1 同拍同时有形态与禁写问题：合并成一次请求，不重写两遍', async () => {
  const { plan, groups } = rewriteFixture();
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 5 }, () => '改'.repeat(100))),
  ]);

  await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: [], weak: [] },
    mustWithholdIds: ['B2'],
    shapeViolations: [{ beatId: 'B2', kind: 'count', expected: 5, actual: 9, tolerance: 2 }],
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(runner.seen.length, 1, '同一拍的双重违规只能发一次请求');
  const instruction = runner.seen[0].instruction;
  assert.match(instruction, /B2：本拍只写形制细节/, '禁写要求必须带上');
  assert.match(instruction, /B2：.*段落形态不合规/, '形态要求必须合并在同一行');
});

test('V1 重写后本组低于原稿 85%：整组回滚，正文等于原稿并记 rewriteReverted', async () => {
  const { plan, groups } = rewriteFixture();
  const original = groups[0].content;
  const originalChars = countWords(original);
  const runner = parsedRunner([beatReply('B2', ['短'.repeat(10)])]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B2'], weak: [] },
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(out.rewriteReverted.length, 1, '低于原稿 85% 必须回滚并留痕');
  const row = out.rewriteReverted[0];
  assert.strictEqual(row.group, 0);
  assert.deepStrictEqual(row.beatIds, ['B2'], '要标出这次重写涉及的拍');
  assert.strictEqual(row.before, originalChars, '要记回滚前本组字数');
  assert.ok(row.after < row.before * 0.85, 'after 必须低于 before 的 85%');
  assert.ok(row.delta < 0, '要给出差值');
  assert.match(row.reason, /低于原稿 85%/, '原因要写清楚是缩水回滚');
  assert.strictEqual(out.groups[0].content, original, '回滚后正文必须与原稿逐字相同');
  assert.strictEqual(out.rewroteGroups, 0, '回滚的组不算重写成功');
});

test('Y3.3 重写段数超计划：合并不越过 160，超出如实记溢出不回滚', async () => {
  const { plan, groups } = rewriteFixture();
  const beforeCount = segmentWriter.splitParagraphs(groups[0].content).length;
  // B2 被拆成 20 段（每段 90 字）：90+90=180，超过 160 的合并上限，
  // 宁可记溢出也不把两段粘成 180 字的长段，更不整组回滚。
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 20 }, () => '改'.repeat(90))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B2'], weak: [] },
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(out.rewriteReverted.length, 0, '段数超出不再作为回滚理由');
  assert.strictEqual(out.rewroteGroups, 1);
  assert.strictEqual(out.groupDeltas[0].trimmed, 0, '90+90 超过合并上限，不许合');
  assert.ok(out.groupDeltas[0].overflow > 0, '合不动的段数要记在 overflow 里');
  const paragraphs = segmentWriter.splitParagraphs(groups[0].content);
  assert.strictEqual(paragraphs.length, beforeCount + 15, '保留重写结果，不退回长段版本');
});

test('Y3.4 段数瘦不动：不再按段数回滚，超出记 overflow', async () => {
  const { plan, groups } = rewriteFixture();
  // 20 段 × 200 字：任意两段合并都超过 160 的合并上限，合不回容差。
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 20 }, () => '长'.repeat(200))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B2'], weak: [] },
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(out.rewriteReverted.length, 0, '段数不再触发回滚');
  assert.strictEqual(out.rewroteGroups, 1);
  assert.strictEqual(out.groupDeltas[0].trimmed, 0, '一段都合不动');
  assert.ok(out.groupDeltas[0].overflow > 0);
});

test('Y3.5 expandRejected 区分「本拍没名额」与「新增段不合格」', async () => {
  const plan = {
    beats: [
      { id: 'B1', paragraphs: 5, targetChars: 900 },
      { id: 'B3', paragraphs: 5, targetChars: 900 },
    ],
  };
  const groups = [
    {
      // B1 已有 7 段 = 计划 5 + 2，名额正好为 0。
      index: 0,
      beatIds: ['B1'],
      beats: [{ id: 'B1', paragraphs: 5 }],
      content: Array.from({ length: 7 }, () => '甲'.repeat(90)).join('\n\n'),
    },
    {
      // B3 只有 5 段，还有 2 段名额，但模型给的段超了 140 字。
      index: 1,
      beatIds: ['B3'],
      beats: [{ id: 'B3', paragraphs: 5 }],
      content: Array.from({ length: 5 }, () => '乙'.repeat(90)).join('\n\n'),
    },
  ];
  const calledBeats = [];
  const runSegment = async (meta) => {
    calledBeats.push(meta.group.beats.map((beat) => beat.id).join(','));
    return {
      content: '',
      parsed: {
        beats: meta.group.beats.map((beat) => ({
          id: beat.id,
          paragraphs: [beat.id === 'B1' ? '补'.repeat(90) : '长'.repeat(150)],
        })),
      },
      finishReason: 'stop',
    };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [
      { id: 'B1', chars: 630, target: 900 },
      { id: 'B3', chars: 450, target: 900 },
    ],
    runSegment,
  });

  const byBeat = new Map(out.expandRejected.map((row) => [row.beatId, row]));
  assert.deepStrictEqual(
    calledBeats.filter((ids) => ids.includes('B1')),
    [],
    'B1 名额为 0，连请求都不该发'
  );
  assert.strictEqual(byBeat.get('B1').blocked, 'no_capacity', 'B1 是本拍没名额');
  assert.strictEqual(byBeat.get('B1').capacity, 0);
  assert.match(byBeat.get('B1').problems.join(' '), /没有追加名额/);
  assert.strictEqual(byBeat.get('B3').blocked, 'invalid', 'B3 是新增段超 140 字');
  assert.ok(byBeat.get('B3').capacity > 0);
});

test('V2 扩写后重算：新掉到 85% 以下的拍补进第二遍', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  let calls = 0;
  const runSegment = async () => {
    calls += 1;
    const id = calls === 1 ? 'B1' : 'B2';
    return {
      content: '',
      parsed: { beats: [{ id, paragraphs: Array.from({ length: 5 }, () => '补'.repeat(120)) }] },
      finishReason: 'stop',
    };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B1', chars: 300, target: 700 }],
    runSegment,
    measureShots: () => ({
      applicable: true,
      beats: [
        { id: 'B1', chars: 500, target: 700 },
        { id: 'B2', chars: 300, target: 700 },
      ],
    }),
  });

  assert.strictEqual(out.callCount, 2, '补入的新不足拍要再扩一次');
  assert.deepStrictEqual(out.supplement.map((shot) => shot.id), ['B2']);
  assert.strictEqual(out.expanded.length, 2, '两遍各记一次扩写成功');
});

test('V2 补完仍不足：不再循环，记 underFilledShots', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  const report = {
    applicable: true,
    beats: [
      { id: 'B1', chars: 500, target: 700 },
      { id: 'B2', chars: 300, target: 700 },
    ],
  };
  const runSegment = async () => ({
    content: '',
    parsed: {
      beats: [
        { id: 'B1', paragraphs: Array.from({ length: 5 }, () => '补'.repeat(120)) },
        { id: 'B2', paragraphs: Array.from({ length: 5 }, () => '补'.repeat(120)) },
      ],
    },
    finishReason: 'stop',
  });

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B1', chars: 300, target: 700 }],
    runSegment,
    measureShots: () => report,
  });

  assert.strictEqual(out.callCount, 2, '同一轮最多补一次，不能开第三遍');
  const under = segmentWriter.underFilledShots(
    plan,
    report,
    ['B1', 'B2']
  );
  assert.ok(
    under.some((shot) => shot.beatId === 'B2'),
    '补完仍不足的拍要记进 underFilledShots'
  );
});

test('V3 扩写指令写明每段至少两句、不少于 90 字，并给示例', () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  const instruction = segmentWriter.buildExpandInstruction({
    group: groups[0],
    groups,
    beats: groups[0].beats,
    shots: [
      { id: 'B1', chars: 300, target: 700 },
      { id: 'B2', chars: 300, target: 700 },
    ],
  });

  assert.match(instruction, /只追加，不重写/);
  assert.match(instruction, /只返回\*\*新增的段落\*\*/);
  assert.match(instruction, /系统会把新增段落按顺序接在该拍末尾/);
  assert.match(instruction, /每段 80–140 字（含标点）/);
  assert.match(instruction, /本次最多再加 2 段/, '段数余量要按计划 ±2 算出来');
  assert.match(instruction, /不要复制该拍原有正文/);
  assert.match(instruction, /"action":"append"/);
});

test('V3 每次有段落被丢都记 expandRejected：attempt、段数、逐段段长、失败原因', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  const runSegment = async () => ({
    content: '',
    parsed: { beats: [{ id: 'B2', paragraphs: ['长'.repeat(150), '长'.repeat(150)] }] },
    finishReason: 'stop',
  });

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 700 }],
    runSegment,
  });

  // 两次尝试各记一条，不再等「两次都被拒」才合并成一条。
  assert.strictEqual(out.expandRejected.length, 2);
  assert.deepStrictEqual(
    out.expandRejected.map((row) => row.attempt),
    [1, 2]
  );
  for (const row of out.expandRejected) {
    assert.strictEqual(row.beatId, 'B2');
    assert.strictEqual(row.paragraphCount, 2);
    assert.deepStrictEqual(row.paragraphLengths, [150, 150]);
    assert.strictEqual(row.dropped.length, 2);
    assert.ok(row.problems.length > 0, '每次被拒都要带失败原因');
  }
});

test('X3 单次被拒也留痕：第二次成功时仍能看到第一次的段长', async () => {
  const plan = expandablePlan();
  const groups = [expandableGroup()];
  let attempts = 0;
  const runSegment = async () => {
    attempts += 1;
    const paragraphs = attempts === 1
      ? ['长'.repeat(150), '长'.repeat(150)]
      : Array.from({ length: 5 }, () => '补'.repeat(120));
    return { content: '', parsed: { beats: [{ id: 'B2', paragraphs }] }, finishReason: 'stop' };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [{ id: 'B2', chars: 300, target: 700 }],
    runSegment,
  });

  assert.strictEqual(out.expanded.length, 1, '第二次合规应被接受');
  const first = out.expandRejected.find((row) => row.attempt === 1);
  assert.ok(first, '第一次的拒绝不能被抹掉');
  assert.deepStrictEqual(first.paragraphLengths, [150, 150]);
  // 追加式扩写里 150 字超过单段 140 的上限，只丢这两段；第二段为超段数上限被丢。
  assert.match(first.problems.join(' '), /超过 140/);
});

/** 固定 100 字一段的正文，用来精确验证 80% 门槛。 */
function fixedBody(count) {
  return Array.from({ length: count }, () => '字'.repeat(100)).join('\n\n');
}

test('续写门槛按组目标的 80%：70% 要续写，90% 不续写', () => {
  const base = {
    isLast: false,
    continued: false,
    targetChars: 1000,
    targetParagraphs: 10,
  };

  assert.strictEqual(
    segmentWriter.needsContinuation({ ...base, content: fixedBody(7) }),
    true,
    '700/1000 低于 80%，应当续写'
  );
  assert.strictEqual(
    segmentWriter.needsContinuation({ ...base, content: fixedBody(9) }),
    false,
    '900/1000 达到 80%，不应续写'
  );
});

test('组目标按计划段数分预算，合计落在范文纯汉字 4433 附近而不是越写越长', () => {
  for (const paragraphsPerBeat of [6, 7]) {
    const plan = makePlan(7, paragraphsPerBeat);
    const groups = segmentWriter.planSegments(plan);
    const total = groups.reduce((sum, g) => sum + g.targetChars, 0);
    assert.ok(total >= 4200 && total <= 4600, `计划段数 ${paragraphsPerBeat * 7} 时组目标合计 ${total}`);
    assert.ok(!('avgCharsPerParagraph' in groups[0]), '不再保留每段均值锚点');
  }
});

test('拼接不重复前文：下一组重抄上一组尾段时只保留一份', async () => {
  const plan = makePlan(4, 10);
  const runner = makeRunner([
    body('甲', 20, '共同尾段。'),
    '共同尾段。\n\n' + body('乙', 20),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(draft.content.split('共同尾段。').length - 1, 1, '重复段只能出现一次');
  assert.match(runner.seen[1].instruction, /共同尾段。/, '第二组指令要带上上一组尾部');
});

test('本组写到下一组标志事件时，代码侧截到该段之前', async () => {
  const plan = makePlan(6, 10);
  const marker = '门环在门槛上敲了三下，这是下一组才出现的暗号';
  plan.beats[3].endHook = marker;
  plan.beats[3].infoGain = '下一组才知道：庙祝袖口绣着县衙的纹样';

  const runner = makeRunner([
    body('甲', 20, `${marker}。`),
    body('乙', 20, '章末钩子。'),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(draft.boundaryTrimmed, 1, '应当识别并截断一次越界');
  assert.ok(!draft.content.includes(marker), '下一组的标志事件不能留在本组正文');
  assert.ok(!draft.content.includes('庙祝袖口绣着县衙的纹样'), '下一组的信息增量也不能提前出现');
  assert.strictEqual(draft.groups[0].content.split(marker).length - 1, 0);
  assert.match(runner.seen[0].instruction, /本组硬边界/, '指令里要写清本组只能写到哪里');
  assert.match(runner.seen[0].instruction, new RegExp(marker), '指令里要列出下一组的标志事件');
});

test('续写从中间整段复述时只保留一份，不把重复段拼进正文', async () => {
  const plan = makePlan(4, 10);
  const repeated = '他把报告页面重新打开，滚到底，那一行「建议人工复核」还在，字很小，嵌在表格最后一行。';
  const runner = makeRunner([
    `只写了一句。\n\n${repeated}`,
    `他先喝了口水。\n\n${repeated}\n\n${body('续', 20)}`,
    body('乙', 20),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(draft.content.split(repeated).length - 1, 1, '同一整段只能出现一次');
  assert.match(draft.content, /他先喝了口水/, '续写新增的内容不能被误删');
});

test('中间组不出现收尾语气，最后一组才收束并埋钩子', async () => {
  const plan = makePlan(4, 10);
  const runner = makeRunner([
    body('甲', 10, '就这样，这一天结束了。'),
    body('甲续', 10),
    body('乙', 20, '照片背面写着主角的名字。'),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.ok(!draft.content.includes('就这样'), '中间组的收尾语气必须清掉');
  assert.match(draft.content, /照片背面写着主角的名字/, '章末钩子要在最后一组');
  assert.strictEqual(runner.seen[0].group.index, 0);
  assert.match(runner.seen[0].instruction, /禁止出现「就这样」「从此」/);
  assert.match(runner.seen[1].instruction, /接着写，不要重开/, '收尾语气命中后要续写');
  assert.match(runner.seen[2].instruction, /可以收束本章/);
});

test('某组提前收尾只续写一次，续写后再短也不重试', async () => {
  const plan = makePlan(4, 10);
  const runner = makeRunner([
    '他只写了两句。',
    '又补了一句。',
    body('乙', 20),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(runner.seen.length, 3, '第一组：起稿 + 一次续写；第二组起稿');
  assert.strictEqual(draft.continuations, 1, '每组最多续写一次');
  assert.strictEqual(runner.seen.filter((s) => s.kind === 'continuation').length, 1);
  assert.match(runner.seen[1].instruction, /接着写，不要重开/);
  assert.match(runner.seen[1].instruction, /不要重开/);
  assert.match(draft.content, /又补了一句/);
});

test('总调用超限时降级交付并打徽标，不无限重试', async () => {
  const plan = makePlan(8);
  const runner = makeRunner([body('甲', 8), body('乙', 8), body('丙', 8)]);

  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    maxCalls: 2,
  });

  assert.strictEqual(runner.seen.length, 2, '到达上限后不再发起调用');
  assert.strictEqual(draft.degraded, 'call_limit');
  assert.strictEqual(draft.callCount, 2);
  assert.ok(draft.content.includes('甲第1段'));
  assert.ok(!draft.content.includes('丙第1段'), '没写到的组不能凭空出现');
  assert.match(segmentWriter.segmentBadge(draft.degraded), /调用次数达到上限/);
});

test('W1 预算表四类之和等于总上限，优先级固定', () => {
  const budget = segmentWriter.SEGMENT_CALL_BUDGET;
  assert.strictEqual(
    Object.values(budget).reduce((sum, n) => sum + n, 0),
    segmentWriter.MAX_SEGMENT_CALLS,
    '分类配额必须刚好等于总上限，不能偷偷加钱'
  );
  assert.strictEqual(budget.draft, 4);
  assert.strictEqual(budget.rewrite, 2);
  assert.strictEqual(budget.expand, 2);
});

test('W1 三组起稿只拿 4 次：3 次初稿 + 最多 1 次续写，续写让位', async () => {
  const plan = makePlan(8);
  // 续写回复必须与初稿明显不同，否则会被「复述丢弃」判掉，测不到预算占用。
  const continuationBody = Array.from(
    { length: 8 },
    (_, i) => `乙续第${i + 1}段：他在灯下把名录一页页翻过去，纸边卷起，指腹沾了一层薄灰。`
  ).join('\n\n');
  const runner = makeRunner([body('甲', 8), continuationBody, body('乙', 8), body('丙', 8)]);

  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft,
  });

  assert.strictEqual(draft.groups.length, 3);
  assert.strictEqual(draft.callCount, 4, '起稿阶段只能花 4 次');
  assert.strictEqual(
    draft.calls.filter((call) => call.kind === 'initial').length,
    3,
    '三组初稿必须都写到'
  );
  assert.strictEqual(
    draft.calls.filter((call) => call.kind === 'continuation').length,
    1,
    '续写最多一次'
  );
  assert.strictEqual(
    draft.continuations + draft.continuationSkipped,
    2,
    '第一组续写后，另外两组要么让位要么已够长，不能多花调用'
  );
  assert.ok(draft.content.includes('丙第1段'), '续写不能挤掉第三组初稿');
});

test('起稿按拍收段但不越过 160：宁可记溢出也不把两段粘成长段', async () => {
  // 2 组 × 2 拍，每拍计划 5 段。第一组给 20 段（每拍 10 段）。
  // 每段约 150 字，两段合并 = 300 字，超过 160 的合并上限：不许合。
  const plan = makePlan(4, 5);
  const runner = makeRunner([body('甲', 20), body('乙', 10)]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(segmentWriter.splitParagraphs(draft.groups[0].content).length, 20, '超上限就不合');
  assert.strictEqual(segmentWriter.splitParagraphs(draft.groups[1].content).length, 10, '合规的组一个字不碰');
  assert.strictEqual(draft.draftTrimmed, 0, '一段都没合，不许硬凑段数');
  assert.ok(draft.draftOverflow.length > 0, '合不动的段数必须记溢出');

  const lengths = segmentWriter.splitParagraphs(draft.content).map((p) => countWords(p));
  assert.ok(lengths.every((n) => n <= 320), '合并不得造出 >320 的段');
  let run = 0;
  let longestShortRun = 0;
  for (const n of lengths) {
    run = n < 40 ? run + 1 : 0;
    longestShortRun = Math.max(longestShortRun, run);
  }
  assert.ok(longestShortRun < 3, '合并不得造出连续 3 段 <40 字');
});

test('交付前段落节奏校正：210 字长段拆到段均区间，一个字不改', () => {
  const sentence = `${'甲'.repeat(69)}。`;
  const text = Array.from({ length: 6 }, () => `${sentence}${sentence}${sentence}`).join('\n\n');
  const out = segmentWriter.rebalanceParagraphShape(text);

  assert.ok(out.split > 0, '210 字段落必须被拆');
  assert.strictEqual(out.merged, 0, '段均偏高时不许再合');
  assert.ok(
    out.meanAfter >= segmentWriter.SHAPE_MEAN_MIN && out.meanAfter <= segmentWriter.SHAPE_MEAN_MAX,
    `段均要回到 ${segmentWriter.SHAPE_MEAN_MIN}–${segmentWriter.SHAPE_MEAN_MAX}，实际 ${out.meanAfter}`
  );
  // 只拆不加字：去掉空白后与原文逐字相同。
  const strip = (value) => value.replace(/\s+/g, '');
  assert.strictEqual(strip(out.content), strip(text), '拆段不得增删正文');
});

test('交付前段落节奏校正：150 字段落在句子边界拆成 100+50，不制造碎段', () => {
  const sentence = `${'乙'.repeat(49)}。`;
  const text = Array.from({ length: 4 }, () => `${sentence}${sentence}${sentence}`).join('\n\n');
  const out = segmentWriter.rebalanceParagraphShape(text);

  assert.ok(out.split > 0, '150 字段落在句号处拆开');
  assert.ok(
    out.meanAfter >= segmentWriter.SHAPE_MEAN_MIN && out.meanAfter <= segmentWriter.SHAPE_MEAN_MAX,
    `段均要回到区间，实际 ${out.meanAfter}`
  );
  const lengths = segmentWriter.splitParagraphs(out.content).map((p) => countWords(p));
  assert.ok(lengths.every((n) => n >= segmentWriter.SHAPE_SHORT_FRAGMENT_MAX), '不得拆出 <40 字的碎段');
});

test('起稿收段合不动时如实记账，不删字也不整组失败', async () => {
  // 每段 200 字：任意两段合并都超 320，只能留在原地并记 overflow。
  const plan = makePlan(4, 5);
  const runner = makeRunner([
    Array.from({ length: 20 }, (_, i) => `长${i}${'字'.repeat(199)}`).join('\n\n'),
    body('乙', 10),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(segmentWriter.splitParagraphs(draft.groups[0].content).length, 20, '合不动就不删字');
  assert.strictEqual(draft.draftTrimmed, 0);
  assert.ok(draft.draftOverflow.length > 0, '合不动的拍要留痕');
  assert.ok(draft.draftOverflow[0].overflow > 0);
});

test('W1 重写只吃自己的 2 次配额，剩余组记名并归因到 rewrite', async () => {
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  groups.forEach((group) => {
    group.content = body(`原${group.index}`, 8);
  });
  const runner = parsedRunner([
    beatReply('B1', Array.from({ length: 3 }, () => '改'.repeat(100))),
    beatReply('B4', Array.from({ length: 3 }, () => '改'.repeat(100))),
    beatReply('B7', Array.from({ length: 3 }, () => '改'.repeat(100))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B1', 'B4', 'B7'], weak: [] },
    runSegment: runner,
    callCount: segmentWriter.SEGMENT_CALL_BUDGET.draft,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft + segmentWriter.SEGMENT_CALL_BUDGET.rewrite,
  });

  assert.strictEqual(out.calls.length, 2, '重写只能发起 2 次');
  assert.strictEqual(out.callCount, 6);
  assert.strictEqual(out.degraded, 'call_limit');
  assert.strictEqual(out.budgetExhaustedBy, 'rewrite', '必须记明是重写把配额用掉');
  assert.deepStrictEqual(out.skippedGroups, [2], '第三组必须留名，不能静默跳过');
});

test('W1 两组起稿仍可各续写一次，不浪费配额', async () => {
  const plan = makePlan(4);
  const runner = makeRunner([body('甲', 8), body('乙', 8)]);

  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft,
  });

  assert.strictEqual(draft.groups.length, 2);
  assert.strictEqual(draft.callCount, 4);
  assert.strictEqual(draft.continuationSkipped, 0);
});

test('W1 预算记账按类别统计实际消耗，并带出耗尽类别', () => {
  const calls = [
    { kind: 'initial' },
    { kind: 'initial' },
    { kind: 'initial' },
    { kind: 'continuation' },
    { kind: 'rewrite' },
    { kind: 'rewrite' },
    { kind: 'expand' },
    { kind: 'expand' },
  ];
  const out = segmentWriter.summarizeCallBudget(calls, {
    exhaustedBy: 'expand',
    skippedGroups: [2],
  });

  assert.deepStrictEqual(out.byKind, {
    initial: 3,
    continuation: 1,
    rewrite: 2,
    expand: 2,
  });
  assert.strictEqual(out.used, 8);
  assert.strictEqual(out.remaining, 0);
  assert.strictEqual(out.exhaustedBy, 'expand');
  assert.deepStrictEqual(out.skippedGroups, [2]);
  assert.strictEqual(out.limit, segmentWriter.MAX_SEGMENT_CALLS);
});

test('W1 预算耗尽徽标写明类别，不再统称分段起稿到上限', () => {
  assert.match(segmentWriter.segmentBadge('call_limit', 'rewrite'), /重写的调用预算用尽/);
  assert.match(segmentWriter.segmentBadge('call_limit', 'expand'), /扩写的调用预算用尽/);
  assert.match(segmentWriter.segmentBadge('call_limit'), /调用次数达到上限/);
});

test('W1 扩写名额不足时先覆盖每个组；写得太少的那次退名额', async () => {
  const plan = {
    beats: [
      { id: 'B1', paragraphs: 5, targetChars: 700 },
      { id: 'B2', paragraphs: 5, targetChars: 700 },
      { id: 'B3', paragraphs: 5, targetChars: 700 },
      { id: 'B4', paragraphs: 5, targetChars: 700 },
    ],
  };
  const groups = [
    {
      index: 0,
      beatIds: ['B1', 'B2'],
      beats: [{ id: 'B1', paragraphs: 5 }, { id: 'B2', paragraphs: 5 }],
      content: Array.from({ length: 10 }, () => '原'.repeat(60)).join('\n\n'),
    },
    {
      index: 1,
      beatIds: ['B3', 'B4'],
      beats: [{ id: 'B3', paragraphs: 5 }, { id: 'B4', paragraphs: 5 }],
      content: Array.from({ length: 10 }, () => '原'.repeat(60)).join('\n\n'),
    },
  ];
  const seen = [];
  const runSegment = async (meta) => {
    seen.push(meta.group.index);
    return {
      content: '',
      parsed: {
        beats: meta.group.beats.map((beat) => ({
          id: beat.id,
          paragraphs: ['短'.repeat(30), '短'.repeat(30)],
        })),
      },
      finishReason: 'stop',
    };
  };

  const out = await segmentWriter.expandMissingBeats({
    plan,
    groups,
    expandShots: [
      { id: 'B1', chars: 300, target: 700 },
      { id: 'B3', chars: 300, target: 700 },
    ],
    runSegment,
    callCount: 0,
    maxCalls: 2,
  });

  // 每次只加 60 字、远不到缺口一半，全部判无效并退名额；
  // 于是两组按「先各组一遍、再各组补一遍」轮流来，不会 0,0 吃光。
  assert.deepStrictEqual(seen, [0, 1, 0, 1], '两组必须交替拿到机会');
  assert.strictEqual(out.calls.length, 4);
  assert.strictEqual(out.refundedCalls, 4);
  assert.strictEqual(out.callCount, 0, '无效调用不占预算');
  assert.strictEqual(out.expanded.length, 0);
});

test('W2 形态违规按类型计数，总数与违规数组一致', () => {
  const plan = makePlan(2, 4); // 每拍计划 4 段，全章 8 段
  const text = [
    '短'.repeat(30),
    '短'.repeat(30),
    '短'.repeat(30),
    '中'.repeat(60),
    '中'.repeat(60),
    '中'.repeat(60),
    '中'.repeat(60),
    '长'.repeat(321),
  ].join('\n\n');

  const shape = segmentWriter.checkParagraphShape(plan, text);

  assert.strictEqual(shape.summary.total, shape.violations.length);
  assert.strictEqual(shape.summary.short_run, 1, '连续 3 段 <40 判碎');
  assert.strictEqual(shape.summary.fragment_ratio, 1, '40–79 占 50%，超过 38.9%');
  assert.strictEqual(shape.summary.too_long, 1, '单段 321 字超过硬拦');
  assert.strictEqual(shape.summary.avg, 1, '段均 81.4 低于 95.3');
  assert.strictEqual(
    Object.keys(shape.summary).sort().join(','),
    'avg,corner_quote,count,dialogue_low,dialogue_ratio,dialogue_stack,fragment_ratio,generic_reference,imagery_density,quote_density,short_run,short_sentence,too_long,total'
  );
});

test('A1 短句比例超范文 1.5 倍触发形态违规，可进入重写', () => {
  const plan = makePlan(2, 15);
  const text = Array.from({ length: 30 }, () => '他走了一步。').join('\n\n');
  const shape = segmentWriter.checkParagraphShape(plan, text);

  assert.strictEqual(shape.summary.short_sentence, 1, '全部是 ≤12 字短句，必须报');
  const row = shape.violations.find((item) => item.kind === 'short_sentence');
  assert.strictEqual(row.ratio, 100);
  assert.strictEqual(row.limit, segmentWriter.SHORT_SENTENCE_RATIO_LIMIT);
  assert.ok(row.beatId, '要挂到具体拍上，重写才有落点');

  const delivery = segmentWriter.evaluateShapeDelivery(shape);
  assert.strictEqual(delivery.passed, false);
  assert.strictEqual(delivery.distributionOk, false);
});

test('A1 引号片段密度与对白占比各自有独立阈值', () => {
  const plan = makePlan(2, 15);
  const quoteHeavy = Array.from(
    { length: 30 },
    () => '“好。”他点头，把门推开，走进院子，看见灯还亮着。'
  ).join('\n\n');
  const quoted = segmentWriter.checkParagraphShape(plan, quoteHeavy);
  assert.strictEqual(quoted.summary.quote_density, 1, '30 个引号片段/约千字，超过 12.2 处/千字');
  const density = quoted.violations.find((item) => item.kind === 'quote_density');
  assert.ok(density.perKilo > segmentWriter.QUOTE_SPAN_LIMIT);
  assert.strictEqual(density.limit, segmentWriter.QUOTE_SPAN_LIMIT);

  const dialogueHeavy = Array.from(
    { length: 30 },
    () => '“我今天一定要把这件事从头到尾说清楚，让所有人都听明白。”他说。'
  ).join('\n\n');
  const talk = segmentWriter.checkParagraphShape(plan, dialogueHeavy);
  assert.strictEqual(talk.summary.dialogue_ratio, 1, '对白占比远超 27%');
  assert.ok(
    talk.violations.find((item) => item.kind === 'dialogue_ratio').ratio >
      segmentWriter.DIALOGUE_RATIO_LIMIT
  );
});

test('A5 全章不足 5000 时按缺口挑扩写拍，单拍刚好达标也要真扩', () => {
  // 两拍各自 2360/2375，都过了单拍 85% 线，但全章只有 4735。
  // 这里显式用 5000 作为 countWords 地板，只测缺口分配逻辑本身；
  // 默认地板已改为范文实测 5047。
  const plan = {
    beats: [
      { id: 'B1', targetChars: 2500 },
      { id: 'B2', targetChars: 2500 },
    ],
  };
  const report = {
    beats: [
      { id: 'B1', chars: 2360 },
      { id: 'B2', chars: 2375 },
    ],
  };
  const shots = segmentWriter.findChapterDeficitShots(plan, report, 5000);
  assert.ok(shots.length > 0, '全章低于 5000 必须挑出扩写拍');
  const headroom = shots.reduce((sum, shot) => sum + (shot.target - shot.chars), 0);
  assert.ok(headroom >= 5000 - 4735, '挑出的拍要覆盖全章缺口');

  // 各拍都已到目标、合计仍不足：兜底挑字数最多的一拍，把缺口记在它头上。
  const fullPlan = {
    beats: [
      { id: 'B1', targetChars: 2400 },
      { id: 'B2', targetChars: 2400 },
    ],
  };
  const fullReport = {
    beats: [
      { id: 'B1', chars: 2400 },
      { id: 'B2', chars: 2400 },
    ],
  };
  const fallback = segmentWriter.findChapterDeficitShots(fullPlan, fullReport, 5000);
  assert.strictEqual(fallback.length, 1, '配额本身不足也要真跑一次，不能凑不出拍就跳过');
  assert.strictEqual(fallback[0].target, 2400 + 200);

  // 已够 5000 不再扩写。
  assert.deepStrictEqual(
    segmentWriter.findChapterDeficitShots(plan, {
      beats: [
        { id: 'B1', chars: 2500 },
        { id: 'B2', chars: 2500 },
      ],
      countTotal: 5330,
    }, 5000),
    []
  );

  // 5000 是含标点的 countWords：汉字 4735、含标点 5400 时已经够长，不应再扩。
  assert.deepStrictEqual(
    segmentWriter.findChapterDeficitShots(
      { beats: [{ id: 'B1', targetChars: 2500 }, { id: 'B2', targetChars: 2500 }] },
      { beats: [{ id: 'B1', chars: 2360 }, { id: 'B2', chars: 2375 }], countTotal: 5400 },
      5000
    ),
    []
  );

  // 同样 4735 个汉字、含标点只有 4735 时仍不足，要扩。
  assert.ok(
    segmentWriter
      .findChapterDeficitShots(
        { beats: [{ id: 'B1', targetChars: 2500 }, { id: 'B2', targetChars: 2500 }] },
        { beats: [{ id: 'B1', chars: 2360 }, { id: 'B2', chars: 2375 }], countTotal: 4735 },
        5000
      )
      .length > 0
  );
});

test('A6 对白低于范文 -20% 触发补对白，而不是只压上限', () => {
  const plan = makePlan(2, 15);
  const noDialogue = Array.from(
    { length: 20 },
    () => '杨平沿着廊下往前走，杨俊在他身后半步，砖缝里的雪水还没有干，靴底踩上去留下两行深浅不一的印子。'
  ).join('\n\n');
  const shape = segmentWriter.checkParagraphShape(plan, noDialogue);
  assert.strictEqual(shape.summary.dialogue_low, 1, '全篇 0 对白必须触发下限');
  assert.strictEqual(shape.summary.dialogue_ratio, 0);
  const row = shape.violations.find((item) => item.kind === 'dialogue_low');
  assert.strictEqual(row.limit, segmentWriter.DIALOGUE_RATIO_MIN);
  assert.strictEqual(segmentWriter.DIALOGUE_RATIO_MIN, 14.4, '范文 17.99 的 -20%');
  assert.strictEqual(segmentWriter.evaluateShapeDelivery(shape).passed, false);
});

test('A3 比喻堆叠与泛称指代各自有范文阈值', () => {
  const plan = makePlan(2, 15);
  const imagery = Array.from(
    { length: 30 },
    () => '他像一块石头，站得像一根桩子，风吹过来，院里的灯晃了一晃。'
  ).join('\n\n');
  const imageShape = segmentWriter.checkParagraphShape(plan, imagery);
  assert.strictEqual(imageShape.summary.imagery_density, 1, '每段两个明喻，密度远超 2.1 处/千字');
  const imageRow = imageShape.violations.find((item) => item.kind === 'imagery_density');
  assert.strictEqual(imageRow.limit, segmentWriter.IMAGERY_LIMIT);
  assert.ok(imageRow.perKilo > segmentWriter.IMAGERY_LIMIT);

  const generic = Array.from(
    { length: 30 },
    () => '姓周的问了一句，那瘦高的也应了一声，其中一个笑了笑。'
  ).join('\n\n');
  const genericShape = segmentWriter.checkParagraphShape(plan, generic);
  assert.strictEqual(genericShape.summary.generic_reference, 1, '泛称指代密度远超 1 处/千字');
  const genericRow = genericShape.violations.find((item) => item.kind === 'generic_reference');
  assert.strictEqual(genericRow.limit, segmentWriter.GENERIC_REF_LIMIT);
  assert.ok(genericRow.perKilo > segmentWriter.GENERIC_REF_LIMIT);

  const clean = Array.from(
    { length: 20 },
    () => '杨平沿着廊下往前走，杨俊在他身后半步，砖缝里的雪水还没有干，靴底踩上去留下两行深浅不一的印子。'
  ).join('\n\n');
  const cleanShape = segmentWriter.checkParagraphShape(plan, clean);
  assert.strictEqual(cleanShape.summary.imagery_density, 0);
  assert.strictEqual(cleanShape.summary.generic_reference, 0);
});

test('A1 文字质感三项只拦新造出来的超限，原本超标的好转不被回滚', () => {
  const cap = segmentWriter.SHORT_SENTENCE_RATIO_LIMIT;
  const before = {
    blocking: [{ kind: 'short_sentence', ratio: 40 }],
    quality: {
      limits: {
        shortSentenceRatio: cap,
        quotePerKilo: 12.2,
        dialogueRatio: 27,
        dialogueRatioMin: segmentWriter.DIALOGUE_RATIO_MIN,
        imageryPerKilo: 2.1,
        genericPerKilo: 1,
      },
    },
    distribution: {},
  };
  const improved = {
    blocking: [{ kind: 'short_sentence', ratio: 30 }],
    quality: {
      limits: {
        shortSentenceRatio: cap,
        quotePerKilo: 12.2,
        dialogueRatio: 27,
        dialogueRatioMin: segmentWriter.DIALOGUE_RATIO_MIN,
        imageryPerKilo: 2.1,
        genericPerKilo: 1,
      },
    },
    distribution: {},
  };
  assert.deepStrictEqual(
    segmentWriter.shapeAcceptProblems(before, improved, ['B1']),
    [],
    '从 40% 降到 30% 仍是好转，不拦'
  );

  const cleanBefore = {
    blocking: [],
    quality: {
      limits: {
        shortSentenceRatio: cap,
        quotePerKilo: 12.2,
        dialogueRatio: 27,
        dialogueRatioMin: segmentWriter.DIALOGUE_RATIO_MIN,
        imageryPerKilo: 2.1,
        genericPerKilo: 1,
      },
    },
    distribution: {},
  };
  const regressed = {
    blocking: [{ kind: 'short_sentence', ratio: 25 }],
    quality: {
      limits: {
        shortSentenceRatio: cap,
        quotePerKilo: 12.2,
        dialogueRatio: 27,
        dialogueRatioMin: segmentWriter.DIALOGUE_RATIO_MIN,
        imageryPerKilo: 2.1,
        genericPerKilo: 1,
      },
    },
    distribution: {},
  };
  const problems = segmentWriter.shapeAcceptProblems(cleanBefore, regressed, ['B1']);
  assert.strictEqual(problems.length, 1);
  assert.match(problems[0], /短句/);
});

test('X1 硬拦只有单段 >320：319 个汉字 + 2 个标点 = 321 字必须报', () => {
  const plan = makePlan(1, 1);
  const text = `${'字'.repeat(319)}，。`;
  const shape = segmentWriter.checkParagraphShape(plan, text);

  const row = shape.violations.find((item) => item.kind === 'too_long');
  assert.ok(row, '超过 320 必须报');
  assert.strictEqual(row.chars, 321);
  // 141 字不再逐段硬拦：范文自己就有 9 段在 141 以上（最长 314）。
  assert.ok(!shape.violations.some((item) => item.kind === 'too_long' && item.chars === 141));
});

test('X1 段数超计划 ±2 只影响 distributionOk，不单独硬拦', () => {
  const plan = makePlan(2, 3); // 每拍计划 3 段
  const text = Array.from({ length: 12 }, () => '字'.repeat(100)).join('\n\n'); // 每拍实际 6 段
  const shape = segmentWriter.checkParagraphShape(plan, text);

  assert.ok(shape.summary.count > 0, '段数确实超出计划 ±2');
  assert.strictEqual(shape.summary.too_long, 0);

  const delivery = segmentWriter.evaluateShapeDelivery(shape);
  assert.strictEqual(delivery.hardBlocked, false, '没有 >320 就不进硬拦');
  assert.strictEqual(delivery.distributionOk, false, '段数越界属于分布不合规');
  assert.strictEqual(delivery.passed, false);
});

test('X1 段均偏高只记数、不判失败；偏低的碎段仍算失败', () => {
  // 计划 2 拍 × 3 段 = 6 段，实际 6 段但每段 200 字：段均 200 偏高。
  const plan = makePlan(2, 3);
  const high = segmentWriter.checkParagraphShape(
    plan,
    Array.from({ length: 6 }, () => '字'.repeat(160) + '“' + '话'.repeat(36) + '”').join('\n\n')
  );
  assert.strictEqual(high.summary.avg, 1, '偏高要记数');
  const highDelivery = segmentWriter.evaluateShapeDelivery(high);
  assert.strictEqual(highDelivery.distributionOk, true, '段均偏高让路，不判失败');

  // 同样 6 段，每段 50 字：段均 50 偏低，是碎段，必须判失败。
  const low = segmentWriter.checkParagraphShape(
    plan,
    Array.from({ length: 6 }, () => '字'.repeat(50)).join('\n\n')
  );
  const lowDelivery = segmentWriter.evaluateShapeDelivery(low);
  assert.strictEqual(low.summary.avg, 1);
  assert.strictEqual(lowDelivery.distributionOk, false, '偏低是碎段，仍要拦');
});

test('X1 反向不允许：单段超过 320 仍按硬拦判失败', () => {
  const plan = makePlan(2, 3);
  const rows = Array.from({ length: 12 }, () => '字'.repeat(100));
  rows[0] = '字'.repeat(321);
  const shape = segmentWriter.checkParagraphShape(plan, rows.join('\n\n'));

  const delivery = segmentWriter.evaluateShapeDelivery(shape);
  assert.strictEqual(delivery.hardBlocked, true);
  assert.strictEqual(delivery.passed, false);
  assert.ok(delivery.blocking.some((row) => row.kind === 'too_long'));
});

test('W1 重写按原因记账：形态与禁写分开计数，同组只算一次调用', () => {
  const out = segmentWriter.summarizeCallBudget([
    { kind: 'rewrite', reasons: ['shape', 'forbidden'] },
    { kind: 'rewrite', reasons: ['missing'] },
  ]);

  assert.deepStrictEqual(out.rewriteReasons, { shape: 1, forbidden: 1, missing: 1 });
  assert.strictEqual(out.byKind.rewrite, 2, '同一组双违规只发一次请求');
});

test('缺拍只重写对应组，其他组正文原样保留', async () => {
  const plan = makePlan(4);
  const draftRunner = makeRunner([body('甲', 8), body('乙', 8)]);
  const draft = await segmentWriter.draftInSegments({ plan, runSegment: draftRunner });

  const beforeGroup = draft.groups[0].content;
  const rewriteRunner = makeRunner(['重写这一组：\n\n' + body('乙改', 8, '章末抬出一口箱子。')]);

  const rewritten = await segmentWriter.rewriteMissingGroups({
    plan,
    groups: draft.groups,
    coverage: {
      covered: [{ id: 'B1' }, { id: 'B2' }, { id: 'B4' }],
      missing: ['B3'],
      weak: [],
    },
    runSegment: rewriteRunner,
    callCount: draft.callCount,
    maxCalls: 8,
  });

  assert.strictEqual(rewriteRunner.seen.length, 1, '只对该缺拍所在的组发起一次重写');
  assert.strictEqual(rewriteRunner.seen[0].group.index, 1);
  assert.strictEqual(rewritten.rewroteGroups, 1);
  assert.match(rewriteRunner.seen[0].instruction, /B3/);
  assert.match(rewriteRunner.seen[0].instruction, /只重写这一组/);
  assert.match(rewriteRunner.seen[0].instruction, /不要整章重来/);

  assert.strictEqual(rewritten.groups[0].content, beforeGroup, '没有缺拍的组不能被改写');
  assert.match(rewritten.content, /甲第1段/, '第一组原样保留');
  assert.match(rewritten.content, /乙改第1段/, '第二组换成重写版');
  assert.match(rewritten.content, /章末抬出一口箱子/);
});

test('悬念违规只重写违规拍所在组，不整章重来', async () => {
  const plan = makePlan(4);
  const draftRunner = makeRunner([body('甲', 8), body('乙', 8)]);
  const draft = await segmentWriter.draftInSegments({ plan, runSegment: draftRunner });

  const beforeGroup = draft.groups[0].content;
  const rewriteRunner = makeRunner(['重写这一组：\n\n' + body('乙改', 8, '章末抬出一口箱子。')]);

  const rewritten = await segmentWriter.rewriteMissingGroups({
    plan,
    groups: draft.groups,
    coverage: { covered: [], missing: [], weak: [] },
    mustWithholdIds: ['B4'],
    runSegment: rewriteRunner,
    callCount: draft.callCount,
    maxCalls: 8,
  });

  assert.strictEqual(rewriteRunner.seen.length, 1, '只对违规拍所在的组发起一次重写');
  assert.strictEqual(rewriteRunner.seen[0].group.index, 1);
  assert.strictEqual(rewritten.rewroteGroups, 1);
  assert.match(
    rewriteRunner.seen[0].instruction,
    /B4：本拍只写形制细节与人物反应，不写制度结论，不替读者解释/
  );
  assert.match(rewriteRunner.seen[0].instruction, /只重写这一组/);
  assert.strictEqual(rewritten.groups[0].content, beforeGroup, '违规拍之外的组不能被改写');
  assert.match(rewritten.content, /甲第1段/, '第一组原样保留');
  assert.match(rewritten.content, /乙改第1段/, '第二组换成重写版');
});

test('不变项数值冲突只重写冲突拍所在组，指令点名期望值与实际值', async () => {
  const plan = makePlan(4);
  const draftRunner = makeRunner([body('甲', 8), body('乙', 8)]);
  const draft = await segmentWriter.draftInSegments({ plan, runSegment: draftRunner });

  const rewriteRunner = makeRunner(['重写这一组：\n\n' + body('乙改', 8, '章末抬出一口箱子。')]);
  const rewritten = await segmentWriter.rewriteMissingGroups({
    plan,
    groups: draft.groups,
    coverage: { covered: [], missing: [], weak: [] },
    invariantConflicts: [
      { beatId: 'B4', label: '寄养年数', expected: '十一年', actual: '十五年' },
    ],
    runSegment: rewriteRunner,
    callCount: draft.callCount,
    maxCalls: 8,
  });

  assert.strictEqual(rewriteRunner.seen.length, 1);
  assert.strictEqual(rewriteRunner.seen[0].group.index, 1);
  assert.match(rewriteRunner.seen[0].instruction, /B4：本拍数值与全章不变项冲突/);
  assert.match(rewriteRunner.seen[0].instruction, /寄养年数应写「十一年」，正文写成了「十五年」/);
  assert.strictEqual(rewritten.groups[0].content, draft.groups[0].content, '未冲突的组不改写');
});

test('续写只补差额，不再按 105% 硬线裁剪正文', async () => {
  const plan = makePlan(4);
  const runner = makeRunner([
    '只写了一句。',
    body('续', 30),
    body('乙', 4),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.match(runner.seen[1].instruction, /再补约 \d+ 个汉字/);
  assert.match(runner.seen[1].instruction, /补到目标就停/);
  assert.match(draft.content, /续第30段/, '续写正文不被代码裁掉，取舍交给写作侧');
});

test('续写指令只带最后一个场景的最后一段，不给整组正文', () => {
  const plan = makePlan(4, 10);
  const groups = segmentWriter.planSegments(plan);
  const group = groups[0];
  const first = '第一段写的是老周在工位边上敲缸子，说名单是上面定的。';
  const middle = '第二段写的是陈默把核对表另存了一份，文件名加了日期。';
  const last = '最后一段写到他伸手去够手机，屏幕朝下扣在桌面上。';
  group.content = `${first}\n\n${middle}\n\n${last}`;

  const instruction = segmentWriter.buildContinuationInstruction({
    plan,
    group,
    groups,
    tail: segmentWriter.continuationAnchor(group.content),
    remainingChars: 300,
  });

  assert.match(instruction, new RegExp(last), '锚点要带最后一段');
  assert.ok(!instruction.includes(first), '不能把第一段带进续写调用');
  assert.ok(!instruction.includes(middle), '不能把中间段带进续写调用');
  assert.match(instruction, /本组其他已写正文不提供/, '要明确只给锚点');
  assert.match(instruction, /不要凭记忆复述/);
  assert.match(instruction, /已经写了 \d+ 字/, '要写清已经写了多少、还差多少');
});

test('续写第一段若是复述已有段落，整段续写直接丢弃', async () => {
  const plan = makePlan(4, 10);
  const initial = '他在前台签完字，把访客牌挂在脖子上，电梯里只有他一个人。';
  const runner = makeRunner([
    `${initial}\n\n他只写了两段。`,
    `${initial.replace('一个人', '一个人影')}\n\n新的续写段落：他推门进去，殿里只有一盏灯，灯芯爆了一下。`,
    body('乙', 30),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(draft.continuationDropped, 1, '复述的续写要整段丢弃并记数');
  assert.ok(!draft.content.includes('新的续写段落'), '丢弃是整段丢弃，不是删掉重复段后保留后半截');
  assert.strictEqual(draft.content.split(initial).length - 1, 1, '原有正文保持一份，不被续写污染');
  assert.strictEqual(draft.continuations, 0);
});

test('场景内无对白的相邻短段可以合并，含对白和跨场景一律不合并', () => {
  const first = '他把车票塞进外套内袋，拉上拉链，又按了按。';
  const second = '站台的风从隧道口灌进来，吹得广告牌边角啪啪响。';
  const dialogue = '「几点的车？」她问。';
  const reaction = '他没答，低头看了一眼表。';
  const nextScene = '第二天清晨，车站里人不多。';

  const merged = segmentWriter.mergeSceneParagraphs([
    first,
    second,
    dialogue,
    reaction,
    nextScene,
  ]);

  assert.strictEqual(merged.length, 4, '只合并了前两段');
  assert.strictEqual(merged[0], `${first}${second}`, '合并是直接接上，不插空行');
  assert.deepStrictEqual(merged.slice(1), [dialogue, reaction, nextScene], '含对白段和跨场景段原样保留');

  const long = ['字'.repeat(70) + '。', '字'.repeat(60) + '。'];
  assert.strictEqual(
    segmentWriter.mergeSceneParagraphs(long).length,
    2,
    '合并后超过 120 字就不合并'
  );

  assert.deepStrictEqual(
    segmentWriter.mergeSceneParagraphs([first, second], { enabled: false }),
    [first, second],
    '开关关闭时一段都不合并'
  );
});

test('起草默认按场景合并段落，同时保留合并前的形态，可关闭', async () => {
  const runOnce = async (mergeScenes) => {
    const plan = makePlan(2, 10);
    const first = '他沿着走廊往东走，路过一间关着门的会议室，又停下来听了听。';
    const second = '走廊尽头是茶水间，水壶还在保温，指示灯亮着。';
    const runner = makeRunner([
      `${first}\n\n${second}\n\n${body('乙', 2)}`,
    ]);
    return segmentWriter.draftInSegments({
      plan,
      runSegment: runner,
      maxCalls: 1,
      mergeScenes,
    });
  };

  const merged = await runOnce(true);
  assert.strictEqual(merged.mergeScenes, true);
  assert.strictEqual(merged.mergedParagraphs, 1, '前两段短且无对白，合并成一段');
  assert.strictEqual(segmentWriter.splitParagraphs(merged.contentBeforeMerge).length, 4);
  assert.strictEqual(segmentWriter.splitParagraphs(merged.content).length, 3);

  const raw = await runOnce(false);
  assert.strictEqual(raw.mergeScenes, false);
  assert.strictEqual(raw.mergedParagraphs, 0);
  assert.strictEqual(raw.content, raw.contentBeforeMerge, '关闭后交付的就是未合并正文');
});

test('全章超过跑飞上限时删去末段之前的段落，最后一段（章末钩子）始终保留', async () => {
  const plan = makePlan(8);
  const marker = '章末钩子：那匹马的鞍下藏着一枚本不该存在的官印。';
  const runner = makeRunner([body('甲', 60), body('乙', 60), body('丙', 60)]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.strictEqual(draft.truncated, true);
  assert.ok(draft.originalChars > segmentWriter.MAX_CHAPTER_CHARS);
  assert.ok(draft.chars <= segmentWriter.MAX_CHAPTER_CHARS);
  const paragraphs = segmentWriter.splitParagraphs(draft.content);
  const last = paragraphs.pop();
  assert.match(last, /[。！？]$/, '截断必须落在完整段，不能切半句');
  // 直接对「带明确末段」的正文验证：即使删到只剩一段，末段也不能丢。
  const withHook = [...paragraphs, marker].join('\n\n');
  const capped = segmentWriter.trimToChars(withHook, 1);
  assert.strictEqual(segmentWriter.splitParagraphs(capped.text).pop(), marker);
});

test('trimToChars 超限时保留原末段、记录删除段数；未超限时不动正文', () => {
  const rows = ['开头第一段。', '中间铺陈第二段。', '中间铺陈第三段。', '章末钩子：门外有人。'];
  const text = rows.join('\n\n');
  const last = rows[rows.length - 1];

  const small = segmentWriter.trimToChars(text, 10000);
  assert.strictEqual(small.trimmed, false);
  assert.strictEqual(small.removedParagraphs, 0);
  assert.strictEqual(small.text, text);

  // 上限只够容纳开头和末段：中间两段必须删掉，末段原样保留。
  const cap = countWords(`${rows[0]}\n\n${last}`);
  const capped = segmentWriter.trimToChars(text, cap);
  assert.strictEqual(capped.trimmed, true);
  assert.strictEqual(capped.keptLast, true);
  assert.strictEqual(segmentWriter.splitParagraphs(capped.text).pop(), last);
  assert.ok(capped.removedParagraphs >= 1);
  assert.ok(!capped.text.includes(rows[2]), '应先删靠近末尾的铺陈段');

  // 只剩末段仍超限时也不能删末段。
  const tiny = segmentWriter.trimToChars(text, 1);
  assert.strictEqual(segmentWriter.splitParagraphs(tiny.text).length, 1);
  assert.strictEqual(segmentWriter.splitParagraphs(tiny.text)[0], last);
  assert.strictEqual(tiny.removedParagraphs, 3);
});

test('buildLengthCompressionInstruction 只选末段之前的长段，末段永不入选', () => {
  const longBody = '他把同一件事反复解释了很多遍，房间里的人都没有说话。'.repeat(8);
  const last = '章末钩子：信封里掉出半枚兵符。';
  const paragraphs = [longBody, longBody, longBody, last];
  const text = paragraphs.join('\n\n');

  const plan = segmentWriter.buildLengthCompressionInstruction(text, {
    maxChapterChars: 300,
  });
  assert.ok(plan);
  assert.ok(plan.excess > 0);
  assert.ok(plan.targets.length >= 1);
  assert.ok(plan.targets.every((row) => row.index < paragraphs.length - 1));
  assert.match(plan.instruction, /最后一段.*原样保留/);
  assert.doesNotMatch(plan.instruction, new RegExp(`【第 ${paragraphs.length - 1} 段】`));

  // 未超限或只有一段时不需要压缩。
  assert.strictEqual(
    segmentWriter.buildLengthCompressionInstruction('短短一段。', { maxChapterChars: 300 }),
    null
  );
  assert.strictEqual(
    segmentWriter.buildLengthCompressionInstruction(last, { maxChapterChars: 1 }),
    null
  );
});

// ---------------------------------------------------------------------------
// P3 段落形态自检：段数、段长、连续短段、对白独立成段、引号
// ---------------------------------------------------------------------------

function shapeRows(count = 12, mutate = () => {}) {
  const longSentence =
    '风雪压着庙檐，他把手按在门环上，指腹能摸到一层薄冰，门里传来一声轻咳。';
  const rows = Array.from({ length: count }, (_, i) => `第${i + 1}段：${longSentence}${longSentence}${longSentence}`);
  mutate(rows);
  return rows.join('\n\n');
}

test('段落形态：合格正文（每拍 3 段、段长 80–140）不报违规', () => {
  const plan = makePlan(4, 3);
  const rows = segmentWriter.splitParagraphs(shapeRows(12));
  // 合格正文也要有 14.4% 以上的直接引语，否则会按对白下限报违规。
  rows[2] = `他把碗沿按住，低声道：“${'今夜的雨怕是不会停，府门外那条路已经积了半尺深的水，车马若要进来，得先清出一条道。'.repeat(2)}”`;
  rows[6] = `杨平把灯挑亮，说：“${'父亲的马车若到得晚，我先去廊下等，免得门吏多问，也免得叫人看出我们初来乍到。'.repeat(2)}”`;
  rows[10] = `廊下的人回话：“${'仓曹方才已经来过一趟，问过名刺与征辟文书，叮嘱说今夜不必再递第二回。'.repeat(2)}”`;
  const result = segmentWriter.checkParagraphShape(plan, rows.join('\n\n'));

  assert.strictEqual(result.applicable, true);
  assert.strictEqual(result.totalParagraphs, 12);
  assert.deepStrictEqual(result.violations, []);
  assert.ok(result.avgChars >= 80 && result.avgChars <= 140);
});

test('段落形态：连续 3 段不足 40 字判违规，两段带前后动作是例外', () => {
  const plan = makePlan(4, 3);

  const threeShort = shapeRows(12, (rows) => {
    rows[3] = '他停住。';
    rows[4] = '他没动。';
    rows[5] = '风停了。';
  });
  const bad = segmentWriter.checkParagraphShape(plan, threeShort);
  assert.ok(bad.violations.some((row) => row.kind === 'short_run'), '连续短段必须被抓到');

  const twoTalk = shapeRows(12, (rows) => {
    rows[3] = '“走吧。”';
    rows[4] = '“这就走。”';
  });
  const ok = segmentWriter.checkParagraphShape(plan, twoTalk);
  assert.ok(!ok.violations.some((row) => row.kind === 'dialogue_stack'), '两句以内且前后有动作句应放行');
});

test('段落形态：40–79 字占比超限、超过 320 字长段、连续独立对白、直角引号都要报', () => {
  const plan = makePlan(4, 3);

  const fragment = segmentWriter.checkParagraphShape(
    plan,
    shapeRows(12, (rows) => {
      rows[0] = '中'.repeat(60);
      rows[1] = '中'.repeat(60);
      rows[2] = '中'.repeat(60);
      rows[3] = '中'.repeat(60);
      rows[4] = '中'.repeat(60);
    })
  );
  assert.ok(fragment.violations.some((row) => row.kind === 'fragment_ratio'), '5/12=41.7% 超过 38.9%');

  const tooLong = segmentWriter.checkParagraphShape(
    plan,
    shapeRows(12, (rows) => {
      rows[1] = '长'.repeat(321);
    })
  );
  assert.ok(tooLong.violations.some((row) => row.kind === 'too_long'));

  const talks = segmentWriter.checkParagraphShape(
    plan,
    shapeRows(12, (rows) => {
      rows[4] = '“走吧。”';
      rows[5] = '“这就走。”';
      rows[6] = '“不等了。”';
    })
  );
  assert.ok(talks.violations.some((row) => row.kind === 'dialogue_stack'), '连续 3 段独立对白必须被抓到');

  const quotes = segmentWriter.checkParagraphShape(
    plan,
    shapeRows(12, (rows) => {
      rows[7] = '他说「走吧」，把门推开了。';
    })
  );
  assert.ok(quotes.violations.some((row) => row.kind === 'corner_quote'));
});

test('段落形态：每拍段数超过计划 ±2 也要报，并定位到拍', () => {
  const plan = makePlan(2, 3);
  const result = segmentWriter.checkParagraphShape(plan, shapeRows(12));

  const counts = result.violations.filter((row) => row.kind === 'count');
  assert.strictEqual(counts.length, 2, '两拍各写了 6 段，计划 3 段，都超 ±2');
  assert.deepStrictEqual(counts.map((row) => row.beatId).sort(), ['B1', 'B2']);
});

test('段落形态违规只重写违规拍所在组，指令给出段数与合并要求', async () => {
  const plan = makePlan(4);
  const draftRunner = makeRunner([body('甲', 8), body('乙', 8)]);
  const draft = await segmentWriter.draftInSegments({ plan, runSegment: draftRunner });

  const beforeGroup = draft.groups[0].content;
  const rewriteRunner = makeRunner(['重写这一组：\n\n' + body('乙改', 8, '章末抬出一口箱子。')]);

  const rewritten = await segmentWriter.rewriteMissingGroups({
    plan,
    groups: draft.groups,
    coverage: { covered: [], missing: [], weak: [] },
    shapeViolations: [
      { beatId: 'B4', kind: 'count', expected: 3, actual: 9, tolerance: 2 },
      { beatId: 'B4', kind: 'fragment_ratio', ratio: 42, limit: 38.9, count: 5, total: 12 },
    ],
    runSegment: rewriteRunner,
    callCount: draft.callCount,
    maxCalls: 8,
  });

  assert.strictEqual(rewriteRunner.seen.length, 1, '只重写违规拍所在组');
  assert.strictEqual(rewriteRunner.seen[0].group.index, 1);
  assert.match(rewriteRunner.seen[0].instruction, /B4：.*段落形态不合规/);
  assert.match(rewriteRunner.seen[0].instruction, /实际 9 段，目标是 3±2 段/);
  assert.match(rewriteRunner.seen[0].instruction, /40–79 字段占 42%（上限 38.9%）/);
  assert.match(rewriteRunner.seen[0].instruction, /段长按范文分布（多数 80–140/);
  assert.match(rewriteRunner.seen[0].instruction, /重写后本拍段数优先落在 \d+–\d+ 段/);
  assert.match(rewriteRunner.seen[0].instruction, /超过 320 的长段才压缩/);
  assert.match(rewriteRunner.seen[0].instruction, /先保本拍纯汉字目标，再调形状/);
  assert.strictEqual(rewritten.groups[0].content, beforeGroup, '违规拍之外的组不能被改写');
});

// ---------------------------------------------------------------------------
// Y3 验收放宽：扩写近失微补、重写按组留痕
// ---------------------------------------------------------------------------

test('Y3.1 扩写段只差 1–4 字到 80 时就地补一句，60–75 字仍拒绝', () => {
  const paragraphs = [
    '甲'.repeat(76),
    '乙'.repeat(79),
    '丙'.repeat(75),
    '丁'.repeat(60),
  ];

  const patches = segmentWriter.microPatchNearMiss(paragraphs);

  assert.deepStrictEqual(patches.map((row) => row.index), [0, 1], '只有 76 与 79 字两段补');
  for (const row of patches) {
    assert.ok(row.before >= 76 && row.before <= 79, '只处理 76–79 字的近失');
    assert.ok(row.after >= segmentWriter.SHAPE_PARAGRAPH_MIN, '补后必须达到 80 字下限');
  }
  assert.strictEqual(countWords(paragraphs[2]), 75, '差 5 字不补，仍拒绝');
  assert.strictEqual(countWords(paragraphs[3]), 60, '差 20 字不补，仍拒绝');
});

test('Y3.2 重写按组留痕：低于原稿 85% 的组进 rewriteReverted，正文回滚为原稿', async () => {
  const plan = makePlan(4);
  const draftRunner = makeRunner([body('甲', 8), body('乙', 8)]);
  const draft = await segmentWriter.draftInSegments({ plan, runSegment: draftRunner });

  const beforeGroup = countWords(draft.groups[1].content);
  const beforeContent = draft.groups[1].content;
  // 只重写 B4，且只回 2 段：本组字数必然低于原稿 85%。
  const rewriteRunner = makeRunner(['重写这一组：\n\n' + body('乙改', 2)]);

  const rewritten = await segmentWriter.rewriteMissingGroups({
    plan,
    groups: draft.groups,
    coverage: { covered: [], missing: [], weak: [] },
    shapeViolations: [{ beatId: 'B4', kind: 'count', expected: 3, actual: 9, tolerance: 2 }],
    runSegment: rewriteRunner,
    callCount: draft.callCount,
    maxCalls: 8,
  });

  assert.strictEqual(rewritten.rewriteReverted.length, 1, '缩水组必须留痕');
  const row = rewritten.rewriteReverted[0];
  assert.strictEqual(row.group, 1);
  assert.strictEqual(row.before, beforeGroup);
  assert.ok(row.ratio < 0.85, `组字数比例 ${row.ratio} 应低于 0.85`);
  assert.strictEqual(rewritten.groups[1].content, beforeContent, '回滚后本组正文必须等于原稿');
  assert.ok(rewritten.content.length > 0, '回滚也必须交付正文，不能整组丢弃');
  assert.ok(
    rewritten.groupDeltas.every((item) => typeof item.after === 'number'),
    '每个重写组都要有前后字数'
  );
});

// ---- P2：前情账本与拼接后连续性检查 ----

/** 两组的计划：每拍都带实体，用来验证账本只收「正文里真的出现过」的道具。 */
function ledgerPlan() {
  const plan = makePlan(6, 3);
  plan.beats.forEach((beat) => {
    beat.entities = ['陈默', '技校证明'];
  });
  return plan;
}

test('P2 前情账本记录事件/道具/原话/时间地点/人物，并从第二组起注入指令', async () => {
  const plan = ledgerPlan();
  const groups = segmentWriter.planSegments(plan);
  groups[0].content = [
    '“把门关上，别让风进来。”陈默把技校证明塞进内袋，指节还在发抖。',
    '第二天，雨停了。老周没有回答，只把炉子上的水壶挪开，壶底压着一张折过的旧报纸。',
  ].join('\n\n');

  const ledger = segmentWriter.buildGroupLedger({
    groups,
    groupIndex: 1,
    characters: ['陈默', '老周'],
  });

  assert.ok(ledger, '第二组必须拿到账本');
  assert.deepStrictEqual(ledger.events, ['B1：本拍目标1', 'B2：本拍目标2', 'B3：本拍目标3']);
  assert.deepStrictEqual(ledger.props, ['技校证明'], '人物卡里的人物不算道具');
  assert.deepStrictEqual(ledger.quotes, ['把门关上，别让风进来。']);
  assert.match(ledger.timePlace, /^第二天/, '要记住最近一次明确的时间/地点转场');
  assert.deepStrictEqual(ledger.present, ['陈默', '老周'], '在场人物只认最后一段里出现过的人名');
  assert.strictEqual(
    segmentWriter.buildGroupLedger({ groups, groupIndex: 0, characters: ['陈默'] }),
    null,
    '第一组没有前情，不应生成账本'
  );

  const runner = makeRunner([body('甲', 6), body('乙', 6)]);
  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    characters: ['陈默'],
  });

  assert.strictEqual(draft.ledgerGroups, 1, '只有第二组起才注入账本');
  const secondGroupCall = runner.seen.find((meta) =>
    /## 分段写作任务（第 2\/2 组）/.test(meta.instruction)
  );
  assert.ok(secondGroupCall, '第二组必须发起一次起稿调用');
  assert.match(secondGroupCall.instruction, /## 前情账本/);
  assert.match(secondGroupCall.instruction, /已完成事件：/);
  assert.match(secondGroupCall.instruction, /当前时间地点：/);
  assert.match(secondGroupCall.instruction, /已经发生，不要重讲，也不要回到更早的时间点/);
});

test('P2 拼接后拦下重演：后一组开头复用前一组尾段整句，只点名该组该拍', () => {
  const plan = makePlan(4, 3);
  const groups = segmentWriter.planSegments(plan);
  const repeated = '陈默把技校证明折好塞进内袋，抬头看见老周正把门帘掀开一条缝。';
  groups[0].content = `${repeated}\n\n老周把炉钩子立在墙边，炉膛里的火已经压成一层暗红。`;
  groups[1].content = `${repeated}\n\n另一段完全不同的正文，写的是雨停之后巷口的脚步声。`;

  const issues = segmentWriter.detectContinuityIssues({ groups });

  assert.strictEqual(issues.length, 1, '只应报一条重演');
  assert.strictEqual(issues[0].kind, 'repeat');
  assert.strictEqual(issues[0].group, 1);
  assert.deepStrictEqual(issues[0].beatIds, [groups[1].beats[0].id], '问题段落属于第二组的第一拍');
  assert.strictEqual(issues[0].against, 0);
  assert.ok(issues[0].evidence.includes('技校证明'));
});

test('P2 拼接后拦下时间倒序：后一组以「三天前」开头就算倒回', () => {
  const plan = makePlan(4, 3);
  const groups = segmentWriter.planSegments(plan);
  groups[0].content = '陈默推门进院，老周正蹲在台阶上修一只坏掉的收音机。';
  groups[1].content = '三天前，陈默还不认识老周。\n\n那天他第一次走进这条巷子，只带了一只旧包。';

  const issues = segmentWriter.detectContinuityIssues({ groups });

  assert.strictEqual(issues.length, 1);
  assert.strictEqual(issues[0].kind, 'timeline');
  assert.strictEqual(issues[0].group, 1);
  assert.deepStrictEqual(issues[0].beatIds, [groups[1].beats[0].id]);
  assert.match(issues[0].evidence, /^三天前/);
});

test('P2 顺叙且不重演的相邻两组不误报', () => {
  const plan = makePlan(4, 3);
  const groups = segmentWriter.planSegments(plan);
  groups[0].content = '陈默推门进院，老周正蹲在台阶上修一只坏掉的收音机，焊锡味混着雨气。';
  groups[1].content = '老周把螺丝刀放下，抬手指了指屋里那盏一直没亮的灯，示意陈默自己进去看。';

  assert.deepStrictEqual(segmentWriter.detectContinuityIssues({ groups }), []);
});

test('P2 连续性问题只重写问题组，沿用既有 85% 回滚与调用记账', async () => {
  const { plan, groups } = rewriteFixture();
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 5 }, () => '改'.repeat(100))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: [], weak: [] },
    continuityIssues: [
      { group: 0, beatIds: ['B2'], kind: 'repeat', evidence: '陈默把技校证明折好', against: 0 },
    ],
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  assert.strictEqual(runner.seen.length, 1, '只重写问题组一次');
  assert.match(runner.seen[0].instruction, /重演了前文已经写过的动作/);
  assert.match(runner.seen[0].instruction, /与前文重复、或把时间倒回了前文之前/);
  assert.ok(out.calls[0].reasons.includes('continuity'), '重写原因要记成 continuity');
  assert.strictEqual(out.callCount, 1);
});

// ---- P3：信息释放时间表 ----

test('P3 底牌提前释放：重写点名提前解释的拍，要求留到指定拍', async () => {
  const { plan, groups } = rewriteFixture();
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 5 }, () => '改'.repeat(100))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: [], weak: [] },
    prematureReveal: [
      {
        id: 'f1',
        content: '主角今年十四岁',
        earliestBeat: 'B2',
        actualBeat: 'B2',
        evidence: '主角今年十四岁',
      },
    ],
    mustRevealIds: ['B2'],
    mustReveal: ['主角今年十四岁（最早 B2 拍才允许说；之前禁止解释）'],
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  const instruction = runner.seen[0].instruction;
  assert.match(instruction, /这些拍涉及背景信息的释放时机/);
  assert.match(instruction, /「主角今年十四岁」最早应在第 B2 拍才允许说，本拍就提前解释了/);
  assert.match(instruction, /本拍按信息释放时间表交代指定背景信息/);
  assert.match(instruction, /必须交代的背景事实（按拍释放/);
  assert.ok(out.calls[0].reasons.includes('reveal'), '重写原因要记成 reveal');
});

// ---- P4：全章重演与时间倒序（HP14 修复二）----

/** 12 段的 4 拍计划：B1 0–2、B2 3–5、B3 6–8、B4 9–11。 */
function chapterPlan() {
  return makePlan(4, 3);
}

function chapterText(rows) {
  return rows.join('\n\n');
}

test('P4 全章重演：同一组内部复读同一句对白也报出来', () => {
  const rows = [
    '陈默推开院门，先看见檐下挂着一串风干的辣椒。',
    '“城北那口井三年前就封了。”老周把炉钩子放下，声音压得很低。',
    '陈默没接话，只把技校证明折好塞回内袋。',
    '院子里静下来，只剩炉膛里的火轻轻响。',
    '老周又低头拨了拨炭，像是要把那句话咽回去。',
    '“城北那口井三年前就封了。”他把同一句话又说了一遍。',
    '陈默抬头看他，屋里的灯正好闪了一下。',
    '两个人都没有再往下说，雨声从檐口落下来。',
    '老周起身把门帘放下，挡住了外面的风。',
    '陈默把椅子往后挪了挪，留出半步的距离。',
    '炉上的水开了，壶盖轻轻跳了两下。',
    '他把火压小，屋里重新暗下来。',
  ];

  const { issues, blocking } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  const quote = issues.find((issue) => issue.kind === 'repeat_quote');
  assert.ok(quote, '逐字复读的对白必须报出来');
  assert.strictEqual(quote.scope, 'chapter');
  assert.strictEqual(quote.blocking, true);
  assert.strictEqual(quote.against, 1, '第一次出现在第 2 段');
  assert.strictEqual(quote.paragraph, 5, '第二次出现在第 6 段');
  assert.ok(quote.evidence.includes('城北那口井'));
  assert.deepStrictEqual(quote.beatIds, ['B1', 'B2']);
  assert.ok(blocking.includes(quote));
});

test('P4 全章重演：换了几个字的整段重演按相似度报出来', () => {
  const first =
    '陈默把技校证明折好塞进内袋，抬头看见老周正把门帘掀开一条缝，炉膛里的火已经压成一层暗红，屋里只剩下收音机的电流声。雨还没有停。';
  const second =
    '陈默把技校证明折好塞进内袋，抬头看见老周正把门帘掀开一条缝，炉膛里的火已经压成一层暗红色，屋里只剩下收音机的电流声。雨还没有停。';
  const rows = [
    first,
    '老周没有回头，只把炉钩子立在墙边。',
    '陈默在门槛外站了一会儿，雨气顺着门缝钻进来。',
    '巷子里的灯一盏一盏亮起来。',
    '老周终于开口，说的却是别的。',
    second,
    '陈默没有接话，只把手放在火边烤了烤。',
    '屋外的雨声慢慢小了。',
    '老周把门帘重新放下。',
    '陈默起身要走，又停住。',
    '两个人隔着炉子站了一会儿。',
    '最后是陈默先转身。',
  ];

  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  const repeat = issues.find((issue) => issue.kind === 'repeat_paragraph');
  assert.ok(repeat, '换了措辞的整段重演必须报出来');
  assert.strictEqual(repeat.blocking, true);
  assert.strictEqual(repeat.against, 0);
  assert.strictEqual(repeat.paragraph, 5);
  assert.ok(repeat.similarity >= 0.55);
  assert.deepStrictEqual(repeat.beatIds, ['B1', 'B2']);
});

test('P4 全章时间倒序：席散之后又回到「当夜」要报出来', () => {
  const rows = [
    '清晨，陈默跟着引路的差役进了城门。',
    '街上还没有什么行人，只有卖水的担子从巷口过去。',
    '他在县衙外的石阶上等了半个时辰。',
    '门房把他领进偏厅，桌上摆着一盏冷茶。',
    '席上的人陆续到齐，谁也没有先开口。',
    '席散之后，院里只剩几盏残灯。',
    '当夜，陈默回到屋里，把门闩上。',
    '他坐在床边，听见远处打更的声音。',
    '灯芯爆了一下，屋子里暗了暗。',
    '他把外袍脱下来，搭在椅背上。',
    '窗外有脚步经过，又很快远去。',
    '陈默没有睡，一直坐到天快亮。',
  ];

  const { issues, blocking } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  const timeline = issues.find((issue) => issue.kind === 'timeline');
  assert.ok(timeline, '席散之后回到当夜必须报时间倒序');
  assert.strictEqual(timeline.scope, 'chapter');
  assert.strictEqual(timeline.blocking, true);
  assert.strictEqual(timeline.against, 5);
  assert.strictEqual(timeline.paragraph, 6);
  assert.ok(blocking.includes(timeline));
});

test('P4 全章时间顺序：跨日重置与回溯提示都不误报', () => {
  const rows = [
    '席散之后，院里只剩几盏残灯。',
    '第二日清晨，陈默又回到那间屋子。',
    '当夜，他想起昨日席上的那句话。',
    '窗外的雨一直没停。',
    '他把灯挑亮，翻开那本旧档。',
    '纸页被风翻得哗啦一响。',
    '远处传来一两声更鼓。',
    '陈默把灯熄灭，和衣躺下。',
  ];

  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'timeline'),
    [],
    '同一天的先后之外，跨日与回溯都不是倒序'
  );
});

test('P4 全章时间顺序：夜里开场、天亮收尾是自然推进，不能误判成倒序', () => {
  const rows = [
    '入夜，陈默跟着引路的差役进了城门。',
    '街上没有什么行人，只有卖水的担子从巷口过去。',
    '他在县衙外的石阶上等了半个时辰。',
    '门房把他领进偏厅，桌上摆着一盏冷茶。',
    '天亮时，差役把名帖送了出来。',
    '陈默把名帖收进袖中，跟着差役往外走。',
    '城门外已经停着一辆马车。',
    '他掀开车帘，回头看了一眼城楼。',
  ];

  const { issues, blocking } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'timeline'),
    [],
    '夜里写到天亮是这一夜结束，不是时间倒回'
  );
  assert.deepStrictEqual(blocking, [], '误判会整章拒交付，必须拦住');
});

test('P4 全章时间顺序：「天亮之前」是预告未来，不是场景所在的时间点', () => {
  const rows = [
    '入夜，陈默跟着引路的差役进了城门。',
    '天亮之前，他必须把名帖送到。',
    '街上没有什么行人，只有卖水的担子从巷口过去。',
    '他在县衙外的石阶上等了半个时辰。',
    '门房把他领进偏厅，桌上摆着一盏冷茶。',
    '他把茶喝了一口，又放下。',
    '窗外传来一两声更鼓。',
    '陈默起身，把外袍理了理。',
  ];

  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'timeline'),
    [],
    '提到尚未到来的时刻不算时间倒回'
  );
});

test('P4 三元组重合：人物/地点/动作高度重合只作警告，不阻断交付', () => {
  const first =
    '陈默走进院子，问老周昨晚去了哪里。老周说没去哪，只是站在门口看了会儿雨。' +
    '陈默没再问，转身走进屋里，把门带上。院子里的水洼映着天光，老周低头点了一支烟，把火柴梗丢在地上。' +
    '雨声从檐口一阵一阵落下来，屋里的炭火也跟着暗了一暗。';
  const second =
    '老周站在院子的檐下，看陈默推门出来，问他是不是要走。陈默说天晚了，先把东西放下。' +
    '老周点头，走进屋里，把灯点上，又出来站在门口听雨。院子里的水洼被风吹皱，老周低头点了一支烟，什么也没说。' +
    '檐外的雨一直没停。';
  const rows = [
    first,
    '巷口的积水漫过脚面，两个人绕了一段路。',
    '门房在廊下添了一盆炭，火苗慢慢立起来。',
    '差役把名帖送进去，回来时只说了一句稍等。',
    '偏厅里的茶换了两次，谁也没有先动。',
    '老周把袖口挽起来，露出手腕上一道旧疤。',
    second,
    '陈默把椅子往后挪了挪，留出半步的距离。',
    '灯芯忽然爆了一下，屋里暗了暗。',
    '院墙上的旧灯笼被风撕开一角。',
    '两个人隔着炉子站了一会儿。',
    '最后是陈默先转身。',
  ];

  const { issues, blocking, warnings } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['陈默', '老周'],
  });

  const triple = issues.find((issue) => issue.kind === 'repeat_triple');
  assert.ok(triple, '人物/地点/动作高度重合要报出来');
  assert.strictEqual(triple.blocking, false, '三元组只作警告');
  assert.ok(warnings.includes(triple));
  assert.ok(!blocking.includes(triple));
});

test('P4 正常章节：顺叙、无复读对白与整段重演时不误报', () => {
  const rows = [
    '天还没亮，陈默就出了门，沿着河堤往东走。',
    '河面上浮着一层薄雾，对岸的树只剩一个轮廓。',
    '他在第三个渡口停下，等一条迟到的渡船。',
    '撑船的老人没有多问，只把竹篙往水里一插。',
    '船到中流，雾散了一些，能看见岸上的屋脊。',
    '陈默把包袱往怀里按了按，确认东西还在。',
    '上岸之后，他顺着石阶走进一条窄巷。',
    '巷子尽头是一扇半旧的木门，门环上缠着布条。',
    '他抬手敲了两下，门里没有动静。',
    '又等了一会儿，才听见里面有脚步挪动。',
    '门开了一条缝，一只眼睛从里面看出来。',
    '陈默报上姓名，门才慢慢打开。',
  ];

  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  assert.deepStrictEqual(issues, []);
});

test('P4 全章问题进入重写指令：点明段号并给出全章改写要求', async () => {
  const { plan, groups } = rewriteFixture();
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 5 }, () => '改'.repeat(100))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: [], weak: [] },
    continuityIssues: [
      {
        kind: 'repeat_quote',
        scope: 'chapter',
        beatIds: ['B2'],
        evidence: '城北那口井三年前就封了',
        against: 1,
        paragraph: 5,
        blocking: true,
      },
      {
        kind: 'timeline',
        scope: 'chapter',
        beatIds: ['B2'],
        evidence: '当夜',
        against: 5,
        paragraph: 6,
        blocking: true,
      },
    ],
    runSegment: runner,
    callCount: 0,
    maxCalls: 8,
  });

  const instruction = runner.seen[0].instruction;
  assert.match(instruction, /同组内部或全章范围内都算/);
  assert.match(instruction, /本章复读了前文同一句对白/);
  assert.match(instruction, /与第 2 段重复/);
  assert.match(instruction, /本章把时间倒了回去/);
  assert.match(instruction, /从本章上一处的时间点顺叙推进/);
  assert.ok(out.calls[0].reasons.includes('continuity'));
});

// ---------------------------------------------------------------------------
// 具名地点与形态类重写优先级
// ---------------------------------------------------------------------------

test('具名地点写进起稿与重写指令：地点/官署首次出现用全称', () => {
  const plan = makePlan(4);
  const groups = segmentWriter.planSegments(plan);
  const instruction = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[0],
    groups,
    tail: '',
  });
  assert.match(instruction, /地点与官署首次出现用具体名称/);
  assert.match(instruction, /本章具名地点与官署/);
  assert.match(instruction, /本章具名人物/);
  assert.match(instruction, /不要用「那座官署」/);
});

test('W1 重写配额不够时形态组优先保留，不被缺拍组全部占走', async () => {
  // 8 拍分 3 组：B1–B3 / B4–B6 / B7–B8。缺拍在组 0、组 1，比喻违规在组 2；
  // 重写只剩 2 次，按组序会先吃掉组 0、组 1，组 2 的比喻永远轮不到。
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  groups.forEach((group) => {
    group.content = body(`原${group.index}`, 8);
  });
  const runner = parsedRunner([
    beatReply('B1', Array.from({ length: 3 }, () => '改'.repeat(180))),
    beatReply('B7', Array.from({ length: 3 }, () => '改'.repeat(180))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B1', 'B4'], weak: [] },
    shapeViolations: [
      { beatId: 'B7', kind: 'imagery_density', perKilo: 2.37, limit: 2.1, sample: '像雾一样' },
    ],
    priorityIds: ['B7'],
    runSegment: runner,
    callCount: segmentWriter.SEGMENT_CALL_BUDGET.draft,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft + segmentWriter.SEGMENT_CALL_BUDGET.rewrite,
  });

  assert.deepStrictEqual(
    runner.seen.map((meta) => meta.group.index),
    [0, 2],
    '缺拍组与形态组各保留一次，形态组不再被挤掉'
  );
  assert.deepStrictEqual(out.rewriteAllocation.priorityGroups, [2]);
  assert.deepStrictEqual(out.rewriteAllocation.keptGroups, [0, 2]);
  assert.deepStrictEqual(out.rewriteAllocation.droppedGroups, [1], '被挤掉的组必须记账');
  assert.deepStrictEqual(out.skippedGroups, [1]);
  assert.strictEqual(out.budgetExhaustedBy, 'rewrite');
  assert.match(runner.seen[1].instruction, /B7/);
  assert.match(runner.seen[1].instruction, /比喻/);
});

test('W1 没有形态优先项时仍按组序先到先得（旧行为不变）', async () => {
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  groups.forEach((group) => {
    group.content = body(`原${group.index}`, 8);
  });
  const runner = parsedRunner([
    beatReply('B1', Array.from({ length: 3 }, () => '改'.repeat(180))),
    beatReply('B4', Array.from({ length: 3 }, () => '改'.repeat(180))),
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B1', 'B4', 'B7'], weak: [] },
    runSegment: runner,
    callCount: segmentWriter.SEGMENT_CALL_BUDGET.draft,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft + segmentWriter.SEGMENT_CALL_BUDGET.rewrite,
  });

  assert.deepStrictEqual(runner.seen.map((meta) => meta.group.index), [0, 1]);
  assert.strictEqual(out.rewriteAllocation, null, '没有形态优先项时不做额外分配');
  assert.deepStrictEqual(out.skippedGroups, [2]);
});

// ---------------------------------------------------------------------------
// 对白下限：比例必须落成可执行的汉字数
// ---------------------------------------------------------------------------

test('对白下限折算成汉字缺口，写手拿到的是字数不是形容词', () => {
  const plan = makePlan(4);
  const shape = segmentWriter.checkParagraphShape(plan, body('甲', 8));
  const row = shape.violations.find((item) => item.kind === 'dialogue_low');
  assert.ok(row, '整组没有直接引语时必须判 dialogue_low');
  assert.strictEqual(row.ratio, 0);
  assert.ok(row.totalChars > 600);
  assert.strictEqual(row.dialogueChars, 0);
  assert.strictEqual(
    row.beatIds.length,
    plan.beats.length,
    '所有低于下限的拍都要进清单，不能只挂最差一拍'
  );
  assert.strictEqual(
    row.deficitChars,
    Math.ceil((segmentWriter.DIALOGUE_RATIO_MIN / 100) * row.totalChars),
    '缺口 = 下限字数 - 现有对白字数'
  );
  assert.ok(row.deficitChars > 100);
});

test('起稿、续写、整组重写指令都带本组对白配额', () => {
  const plan = makePlan(4);
  const groups = segmentWriter.planSegments(plan);
  const segment = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[0],
    groups,
    tail: '',
  });
  const continuation = segmentWriter.buildContinuationInstruction({
    plan,
    group: groups[0],
    groups,
    tail: '甲。',
    remainingChars: 500,
  });
  for (const instruction of [segment, continuation]) {
    assert.match(instruction, /本组对白配额/);
    assert.match(instruction, /至少要有 \d+ 个汉字写在直接引语里/);
  }
});

test('重写指令把对白缺口写成汉字数，并给出本拍最低引语字数', () => {
  const plan = makePlan(4);
  plan.beats[0].targetChars = 1200;
  const groups = segmentWriter.planSegments(plan);
  const row = {
    beatId: plan.beats[0].id,
    kind: 'dialogue_low',
    ratio: 7.85,
    limit: segmentWriter.DIALOGUE_RATIO_MIN,
    totalChars: 5500,
    dialogueChars: 432,
    deficitChars: 380,
  };
  const instruction = segmentWriter.buildBeatRewriteInstruction({
    plan,
    group: groups[0],
    groups,
    problemIds: [],
    shapeViolations: [row],
  });
  assert.match(instruction, /还差约 380 个汉字/);
  assert.match(instruction, /本拍至少写 216 个汉字在直接引语里/, '1200 × 18% ≈ 216');
});

// ---------------------------------------------------------------------------
// 全章密度类违规：展开到所有含标记的拍
// ---------------------------------------------------------------------------

test('全章比喻超限时，所有含比喻的拍都进违规清单', () => {
  const plan = makePlan(4);
  const sentence =
    '雪落在檐上，他把手按在门环上，指腹摸到一层薄冰，门里有人轻轻咳了一声，声音压得很低。';
  const rows = Array.from({ length: 8 }, (_, i) => {
    const tail = i % 2 === 0 ? '瓦上的雪像一层盐，踩上去簌簌地响。' : '';
    return `第${i + 1}段：${sentence}${sentence}${tail}`;
  });
  const shape = segmentWriter.checkParagraphShape(plan, rows.join('\n\n'));
  const row = shape.violations.find((item) => item.kind === 'imagery_density');
  assert.ok(row, '四个比喻标记必须触发全章密度违规');
  assert.strictEqual(row.beatIds.length, plan.beats.length, '每个含标记的拍都要列进 beatIds');
  assert.deepStrictEqual(
    shape.beatIds.sort(),
    plan.beats.map((beat) => beat.id).sort(),
    '对外暴露的 beatIds 是违规拍的并集'
  );
});

test('W1 配额不足时：覆盖类保 1 组，形态类先挑标记最密的组', async () => {
  const plan = makePlan(8);
  const groups = segmentWriter.planSegments(plan);
  groups.forEach((group) => {
    group.content = body(`原${group.index}`, 8);
  });
  const reply = {
    action: 'rewrite',
    beats: [
      { id: 'B4', paragraphs: Array.from({ length: 3 }, () => '改'.repeat(180)) },
      { id: 'B5', paragraphs: Array.from({ length: 3 }, () => '改'.repeat(180)) },
    ],
  };
  const runner = parsedRunner([
    beatReply('B2', Array.from({ length: 3 }, () => '改'.repeat(180))),
    reply,
  ]);

  const out = await segmentWriter.rewriteMissingGroups({
    plan,
    groups,
    coverage: { covered: [], missing: ['B2'], weak: [] },
    shapeViolations: [
      {
        kind: 'imagery_density',
        beatId: 'B4',
        beatIds: ['B4', 'B5', 'B7'],
        perKilo: 3.44,
        limit: 2.1,
        sample: '瓦上的雪像一层盐',
      },
    ],
    priorityIds: ['B4', 'B5', 'B7'],
    runSegment: runner,
    callCount: 4,
    maxCalls: 6,
  });

  assert.deepStrictEqual(
    out.rewriteAllocation.keptGroups,
    [0, 1],
    '覆盖组（B2）保 1 组，形态类选标记更密的组 1（B4+B5）'
  );
  assert.deepStrictEqual(out.rewriteAllocation.priorityGroups, [1]);
  assert.deepStrictEqual(out.rewriteAllocation.droppedGroups, [2], '标记较少的组 2 让位');
  assert.deepStrictEqual(out.skippedGroups, [2]);
  assert.deepStrictEqual(runner.seen.map((meta) => meta.group.index), [0, 1]);
  assert.match(runner.seen[1].instruction, /B4/);
  assert.match(runner.seen[1].instruction, /B5/);
  assert.match(runner.seen[1].instruction, /比喻/);
});

// ---------------------------------------------------------------------------
// 形态验收必须拿到阈值
// ---------------------------------------------------------------------------

test('形态验收带着阈值：对白下限与比喻上限不是 0', () => {
  const plan = makePlan(4);
  const delivery = segmentWriter.evaluateShapeDelivery(
    segmentWriter.checkParagraphShape(plan, body('甲', 8))
  );
  assert.strictEqual(delivery.quality.limits.dialogueRatioMin, segmentWriter.DIALOGUE_RATIO_MIN);
  assert.strictEqual(delivery.quality.limits.imageryPerKilo, segmentWriter.IMAGERY_LIMIT);
});

test('对白补得更低必须被判成问题；补高了但没到下限不拦', () => {
  const limits = { dialogueRatioMin: segmentWriter.DIALOGUE_RATIO_MIN };
  const low = (ratio) => ({
    blocking: [{ kind: 'dialogue_low', ratio }],
    quality: { limits },
  });
  const worse = segmentWriter.shapeAcceptProblems(low(10), low(5), ['B1']);
  assert.match(worse.join('；'), /对白占比 5%（下限 14\.4%）/);
  const better = segmentWriter.shapeAcceptProblems(low(7), low(10), ['B1']);
  assert.deepStrictEqual(better, [], '补高了就该保留，不能因为没有一次到位而回滚');
});

test('比喻超限按实测上限 2.1 判定，不再写「上限 0」', () => {
  const limits = { imageryPerKilo: segmentWriter.IMAGERY_LIMIT };
  const shape = (perKilo) => ({
    blocking: [{ kind: 'imagery_density', perKilo }],
    quality: { limits },
  });
  const problems = segmentWriter.shapeAcceptProblems(shape(2.0), shape(2.5), ['B1']);
  assert.match(problems.join('；'), /比喻密度 2\.5 处\/千字（上限 2\.1 处\/千字）/);
});

// ---------------------------------------------------------------------------
// 形态不合格且重写被回滚：无损修补 + 明确阻断
// ---------------------------------------------------------------------------

test('短句过多时按句边界合并：不删字、不改段数，比例回到上限内', () => {
  const plan = makePlan(4);
  const paragraph =
    '他把手里的拜帖捏紧了。门里没有人应声。廊下风灯晃了两下，照见阶前一层薄雪。';
  const source = Array.from({ length: 10 }, (_, i) => `第${i + 1}段：${paragraph}`).join('\n\n');
  const before = segmentWriter.checkParagraphShape(plan, source);
  const beforeRow = before.violations.find((row) => row.kind === 'short_sentence');
  assert.ok(beforeRow, '十组短句必须触发短句超限');
  assert.ok(beforeRow.ratio > segmentWriter.SHORT_SENTENCE_RATIO_LIMIT);

  const repaired = segmentWriter.repairShortSentences(source);
  assert.ok(repaired.merged > 0, '至少要合并一对短句');
  assert.ok(repaired.merged <= 10, '不会超过实际短句对数');
  assert.strictEqual(
    repaired.text.split(/\n+/).length,
    source.split(/\n+/).length,
    '只并句，不改段数'
  );
  assert.strictEqual(
    repaired.text.replace(/[，。！？!?…\n]/g, '').length,
    source.replace(/[，。！？!?…\n]/g, '').length,
    '不删字'
  );
  const after = segmentWriter.checkParagraphShape(plan, repaired.text);
  assert.ok(!after.violations.some((row) => row.kind === 'short_sentence'), '合并后不再短句超限');
});

test('形态缺口描述写清实际值、阈值与差多少', () => {
  const detail = segmentWriter.formatShapeShortfall([
    { kind: 'short_sentence', ratio: 25.1, limit: 18.4 },
    { kind: 'dialogue_low', ratio: 12.9, limit: 14.4, deficitChars: 380 },
    { kind: 'imagery_density', perKilo: 2.56, limit: 2.1 },
  ]);
  assert.match(detail, /短句占比 25\.1%（上限 18\.4%，多 6\.7pp）/);
  assert.match(detail, /对白占比 12\.9%（下限 14\.4%，差 1\.5pp，约 380 字引语）/);
  assert.match(detail, /比喻密度 2\.56 处\/千字（上限 2\.1，多 0\.46）/);
});

test('开头契约只出现在第 1 组，后组不重复要求重写开头', () => {
  const plan = makePlan(6);
  const groups = segmentWriter.planSegments(plan);
  const first = segmentWriter.buildSegmentInstruction({ plan, group: groups[0], groups });
  assert.match(first, /开头契约（只对第 1 组）/);
  assert.match(first, /第一段第一句必须是主角的具体动作/);
  assert.match(first, /前 5 段内要完成一次选择/);
  assert.match(first, /核心选择拍必须落在第 1 组/);
  assert.match(first, /前 8 段最多一段个人背景/);

  const second = segmentWriter.buildSegmentInstruction({ plan, group: groups[1], groups });
  assert.doesNotMatch(second, /开头契约/);
});

test('第 1 组因形态重写时仍带开头契约，后续组不带', () => {
  const plan = makePlan(4);
  const groups = segmentWriter.planSegments(plan);
  const base = {
    plan,
    groups,
    tail: '',
    nextHead: '',
    brief: null,
  };
  const first = segmentWriter.buildBeatRewriteInstruction({
    ...base,
    group: groups[0],
    problemIds: [groups[0].beatIds[0]],
  });
  assert.match(first, /开头契约（只对第 1 组）/);

  const second = segmentWriter.buildBeatRewriteInstruction({
    ...base,
    group: groups[1],
    problemIds: [groups[1].beatIds[0]],
  });
  assert.doesNotMatch(second, /开头契约/);
});
