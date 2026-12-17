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
const { DEFAULT_PROFILE } = require('../services/agent/shapeProfile');
const { countWords } = require('../services/wordCount');

// 这些用例只验证段数、段均或定点替换；无标点的人工长串不应额外触发最长句。
const NO_SENTENCE_MAX_PROFILE = { ...DEFAULT_PROFILE, sentenceMaxChars: 0 };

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

test('每组指令都带完整节拍表引用、已写尾部与本组要写清的事', () => {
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
  // 写手拿的是「这几拍要写清的事」，不是字数配额。
  assert.match(middle, /## 本组要写清的事/);
  assert.match(middle, /谁做出选择/);
  assert.match(middle, /做了什么选择/);
  assert.match(middle, /为此放弃了什么/);
  assert.match(middle, /读者新知道什么/);
  assert.match(middle, /篇幅只是软提示：全章大致 \d+–\d+ 字（含标点）/);
  assert.doesNotMatch(middle, /本组大致写 \d+ 个汉字/);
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

test('写手指令只讲事、不派配额：起稿与重写都不再出现段均、段数、对白、比喻这些数字', () => {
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
  const rewrite = segmentWriter.buildBeatRewriteInstruction({
    plan,
    group: groups[1],
    groups,
    problemIds: ['B3'],
    tail: '上一组最后一段原文。',
    nextHead: '',
  });

  for (const instruction of [middle, last, rewrite]) {
    // 讲清楚就停，不为凑字数拉长。
    assert.match(instruction, /讲清楚就停/);
    assert.match(instruction, /不要为凑字数拉长/);
    assert.match(instruction, /不要把同一件事换个说法再讲一遍/);
    // 交稿前三问。
    assert.match(instruction, /读者多知道了什么/);
    assert.match(instruction, /谁做了选择、为此放弃了什么/);
    assert.match(instruction, /是否重复前文/);
    // 查错项仍在。
    assert.match(instruction, /引号统一用全角 “”，禁止使用「」/);
    assert.match(instruction, /人物不能瞬移/);
    assert.match(instruction, /道具也要接着写/);
    assert.match(instruction, /官制硬边界/);
    assert.match(instruction, /交稿前自检/);

    // 不再派任何数量。
    assert.doesNotMatch(instruction, /本组大致写 \d+ 个汉字/);
    assert.doesNotMatch(instruction, /每拍段落数必须等于节拍表的段数/);
    assert.doesNotMatch(instruction, /段均向范文/);
    assert.doesNotMatch(instruction, /对白占比/);
    assert.doesNotMatch(instruction, /比喻不堆叠/);
    assert.doesNotMatch(instruction, /引号片段不超过/);
  }

  assert.match(middle, /篇幅只是软提示：全章大致 \d+–\d+ 字（含标点）/);
  assert.match(last, /可以收束本章/);
  assert.match(rewrite, /把点名拍的四件事讲清楚/);
  assert.match(rewrite, /重写后本组不得低于原稿 85%/);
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
    profile: NO_SENTENCE_MAX_PROFILE,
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

/** 固定 100 字一段的正文，用来精确验证 80% 门槛。 */
function fixedBody(count) {
  return Array.from({ length: count }, () => '字'.repeat(100)).join('\n\n');
}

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
    body('乙', 20, '照片背面写着主角的名字。'),
  ]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.ok(!draft.content.includes('就这样'), '中间组的收尾语气必须清掉');
  assert.match(draft.content, /照片背面写着主角的名字/, '章末钩子要在最后一组');
  assert.strictEqual(runner.seen.length, 2, '每组一次，写短了也不再续写');
  assert.strictEqual(runner.seen[0].group.index, 0);
  assert.match(runner.seen[0].instruction, /禁止出现「就这样」「从此」/);
  assert.match(runner.seen[1].instruction, /可以收束本章/);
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

test('W1 预算表三类之和等于总上限', () => {
  const budget = segmentWriter.SEGMENT_CALL_BUDGET;
  assert.strictEqual(
    Object.values(budget).reduce((sum, n) => sum + n, 0),
    segmentWriter.MAX_SEGMENT_CALLS,
    '分类配额必须刚好等于总上限，不能偷偷加钱'
  );
  assert.strictEqual(budget.draft, 4);
  assert.strictEqual(budget.rewrite, 2);
  assert.strictEqual(budget.reader, 2);
});

test('W1 三组起稿只花 3 次初稿，写短了也不再续写', async () => {
  const plan = makePlan(8);
  const runner = makeRunner([body('甲', 2), body('乙', 2), body('丙', 2)]);

  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft,
  });

  assert.strictEqual(draft.groups.length, 3);
  assert.strictEqual(draft.callCount, 3, '每组一次，写完就停');
  assert.deepStrictEqual(
    draft.calls.map((call) => call.kind),
    ['initial', 'initial', 'initial'],
    '不再有续写调用'
  );
  assert.ok(draft.content.includes('丙第1段'));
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

test('W1 预算记账按类别统计实际消耗，并带出耗尽类别', () => {
  const calls = [
    { kind: 'initial' },
    { kind: 'initial' },
    { kind: 'initial' },
    { kind: 'rewrite' },
    { kind: 'rewrite' },
    { kind: 'reader' },
    { kind: 'reader' },
  ];
  const out = segmentWriter.summarizeCallBudget(calls, {
    exhaustedBy: 'rewrite',
    skippedGroups: [2],
  });

  assert.deepStrictEqual(out.byKind, {
    initial: 3,
    rewrite: 2,
    reader: 2,
  });
  assert.strictEqual(out.used, 7);
  assert.strictEqual(out.remaining, 1);
  assert.strictEqual(out.exhaustedBy, 'rewrite');
  assert.deepStrictEqual(out.skippedGroups, [2]);
  assert.strictEqual(out.limit, segmentWriter.MAX_SEGMENT_CALLS);
  assert.deepStrictEqual(out.priority, ['initial', 'rewrite', 'reader']);
});

test('W1 预算耗尽徽标写明类别，不再统称分段起稿到上限', () => {
  assert.match(segmentWriter.segmentBadge('call_limit', 'rewrite'), /重写的调用预算用尽/);
  assert.match(segmentWriter.segmentBadge('call_limit', 'reader'), /读者审的调用预算用尽/);
  assert.match(segmentWriter.segmentBadge('call_limit'), /调用次数达到上限/);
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
    'avg,corner_quote,count,dialogue_low,dialogue_ratio,dialogue_stack,fragment_ratio,generic_reference,imagery_density,quote_density,sentence_max,short_run,short_sentence,too_long,total'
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

test('段落清洗：只接回孤闭合引号，不合并正常对白段', () => {
  const source = [
    '杜衡说：“上月初的事，记不清日子了。',
    '”司马朗点点头，没有追问。',
    '“公子守得好。”杜衡放下碗。',
    '司马朗没有接话，只看着门外。',
  ].join('\n\n');
  const actual = segmentWriter.joinOrphanClosingQuoteParagraphs(source);
  const paragraphs = segmentWriter.splitParagraphs(actual);
  assert.strictEqual(paragraphs.length, 3);
  assert.match(paragraphs[0], /记不清日子了。”司马朗/);
  assert.match(paragraphs[1], /^“公子守得好。”/);
});

test('A1 最长句超过上限时定点报违规，拆句后消除', () => {
  const plan = makePlan(2, 15);
  const longClause = '他站在门前看着远处的火把和车流';
  const longSentence = `${longClause.repeat(8)}。`;
  const text = Array.from({ length: 30 }, () => '他站在门楼下看着门外。')
    .map((paragraph, index) => (index === 0 ? longSentence : paragraph))
    .join('\n\n');
  const shape = segmentWriter.checkParagraphShape(plan, text);
  const row = shape.violations.find((item) => item.kind === 'sentence_max');

  assert.ok(row, '超过 95 字的句子必须报出');
  assert.ok(row.max > 95);
  assert.strictEqual(row.limit, 95);
  assert.ok(row.beatIds.length > 0);
  assert.strictEqual(segmentWriter.evaluateShapeDelivery(shape).distributionOk, false);

  const fixed = text.replace(longSentence, `${longClause.repeat(2)}。${longClause.repeat(2)}。`);
  const after = segmentWriter.checkParagraphShape(plan, fixed);
  assert.ok(!after.violations.some((item) => item.kind === 'sentence_max'));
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
    Array.from({ length: 6 }, () => '字'.repeat(160) + '“' + '话'.repeat(36) + '”').join('\n\n'),
    NO_SENTENCE_MAX_PROFILE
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

test('trimToChars 保护结尾情节：先删中段铺陈，不先删最后两拍', () => {
  const rows = [
    '中段开头。',
    '重复的铺陈一。',
    '重复的铺陈二。',
    '父亲归来，认出印信逾制。',
    '真使者到场，带来一句新的问话。',
  ];
  const text = rows.join('\n\n');
  const last = rows[rows.length - 1];
  const ending = rows[rows.length - 2];
  const cap = countWords([rows[0], ending, last].join('\n\n'));

  const oldStyle = segmentWriter.trimToChars(text, cap);
  assert.ok(!oldStyle.text.includes(ending), '对照：不保护时旧逻辑会先删掉倒数第二段');

  const capped = segmentWriter.trimToChars(text, cap, { protectTail: 1 });
  assert.strictEqual(capped.trimmed, true);
  assert.ok(capped.text.includes(ending), '父亲归来/真使者这类结尾情节要先保住');
  assert.strictEqual(segmentWriter.splitParagraphs(capped.text).pop(), last, '末段始终保留');
  assert.ok(!capped.text.includes(rows[2]), '应先删靠近结尾的中段铺陈');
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

// ---------------------------------------------------------------------------
// Y3 验收放宽：扩写近失微补、重写按组留痕
// ---------------------------------------------------------------------------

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
    coverage: { covered: [], missing: ['B4'], weak: [] },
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
    '“把门关上，别让风进来。”陈默站在门楼下把技校证明塞进内袋，指节还在发抖。',
    '第二天，雨停了。老周站在门洞里头没有回答，只把炉子上的水壶挪开，壶底压着一张折过的旧报纸。',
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
  assert.deepStrictEqual(
    ledger.positions,
    [{ name: '陈默', place: '门楼下' }, { name: '老周', place: '门洞里头' }],
    '要记住每个人最后明确出现的位置原词，供下一组接续'
  );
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
  assert.match(secondGroupCall.instruction, /人物位置：/);
  assert.match(secondGroupCall.instruction, /要补一句可见的移动过程|不能直接出现在另一处/);
  assert.match(secondGroupCall.instruction, /人物不能瞬移/);
  assert.match(secondGroupCall.instruction, /已经发生，不要重讲，也不要回到更早的时间点/);
});

test('位置账本：多人同句时只归同一小句，无法区分归属就不记', () => {
  const plan = ledgerPlan();
  const groups = segmentWriter.planSegments(plan);
  groups[0].content = '司马朗站在门楼下，司马防往墙根看了一眼。';

  const ledger = segmentWriter.buildGroupLedger({
    groups,
    groupIndex: 1,
    characters: ['司马朗', '司马防'],
  });
  assert.deepStrictEqual(
    ledger.positions,
    [{ name: '司马朗', place: '门楼下' }, { name: '司马防', place: '墙根' }]
  );

  groups[0].content = '司马朗和司马防一起站在门楼下。';
  const ambiguous = segmentWriter.buildGroupLedger({
    groups,
    groupIndex: 1,
    characters: ['司马朗', '司马防'],
  });
  assert.deepStrictEqual(ambiguous.positions, [], '同一小句多个人物时不能把地点只归给其中一个');

  groups[0].content = '“去门楼。”司马朗说。';
  const spoken = segmentWriter.buildGroupLedger({
    groups,
    groupIndex: 1,
    characters: ['司马朗'],
  });
  assert.deepStrictEqual(spoken.positions, [], '台词里要去的地点不是说话人当前位置');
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

test('P4 相邻段逐字复制：即使只隔一段也按整段重演阻断', () => {
  const duplicate =
    '“父亲走时怎么交代的？”他合上簿子，问老苍头。老苍头把灯换了只手，说三更点一遍，五更再点一遍，簿子上要见字，旁的话一句也没有留下。司马朗点点头，沿着马道往墙上去。';
  const rows = [
    '司马朗站在垛口边，看着墙外的火把。',
    duplicate,
    duplicate,
    '巡到北墙时，风忽然大了起来。',
    '官道尽头出现一串火把，还有马的轮廓。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });
  const hit = issues.find((issue) => issue.kind === 'repeat_paragraph');
  assert.ok(hit);
  assert.strictEqual(hit.against, 1);
  assert.strictEqual(hit.paragraph, 2);
  assert.strictEqual(hit.similarity, 1);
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

// ---- 重复入场：已放行/已进场的人，不能无交代地再从门外进来 ----

function entryRows({
  first = '司马朗看见门外那皂衣人，说：“开侧门，只放他一个进来。”',
  later = '门外忽然有人叩了三下铜环，正是方才那皂衣人。老苍头引他进来。',
  between = ['司马防走到案前，翻开夜哨簿。', '司马朗站在案侧，把夜里的事说了一遍。'],
} = {}) {
  return [
    '天光大亮，堡外一骑先到壕边，马上的人一身皂衣，仰头朝垛口喊话。',
    '老苍头开了耳房的门，抬头等候司马朗的吩咐。',
    first,
    ...between,
    later,
    '司马防接过皂衣人递上的文书，低头看了两行。',
    '司马朗站在一旁，没有插话。',
    '院里的风从门缝里灌进来，吹得灯焰晃了晃。',
    '司马防把文书合上，抬眼看向儿子。',
    '司马朗明白，这件事还没有完。',
  ];
}

test('重复入场：已下令放行的皂衣人，后文又在门外叩门并被引入，必须报出', () => {
  const { issues, blocking } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(entryRows()),
    characters: ['司马朗', '司马防', '老苍头'],
  });

  const entry = issues.find((issue) => issue.kind === 'repeat_entry');
  assert.ok(entry, '放行写在台词里、后文用「方才那皂衣人」回指，也要认出来');
  assert.strictEqual(entry.blocking, true);
  assert.strictEqual(entry.paragraph, 5, '后一次叩门在第 6 段');
  assert.strictEqual(entry.against, 2, '放行命令在第 3 段');
  assert.strictEqual(entry.name, '皂衣人');
  assert.ok(blocking.includes(entry));
});

test('重复入场：有名有姓的人物已进门，后文又被门房通报求见，也要报出', () => {
  const rows = entryRows({
    first: '杜衡进门洞时低了一下头，抬手掸了掸袍角。',
    later: '门房进来禀报，说杜衡在门外叩门求见。',
  });
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });

  const entry = issues.find((issue) => issue.kind === 'repeat_entry');
  assert.ok(entry, '同一人物已经进门，不能又在门外求见');
  assert.strictEqual(entry.name, '杜衡');
  assert.strictEqual(entry.paragraph, 5);
});

test('重复入场：已经回堡走到灯下的人，无离场又被写成再次进堡，必须报出', () => {
  const rows = [
    '天色泛白时，司马防翻身下马，径直走到灯下，伸手取过夜哨簿。',
    '司马朗站在一旁，把夜里的事说了一遍。',
    '司马防一页一页翻着，没有立刻开口。',
    '门外的风从门缝里灌进来，灯焰晃了晃。',
    '司马朗回答了印色和纸张的问题。',
    '司马防把簿子合上，朝正院走去。',
    '过了片刻，老苍头在楼下喊老爷回来了。',
    '司马防进堡门时袍子上全是泥，他进门先向司马朗要夜哨簿。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '老苍头'],
  });
  const hit = issues.find((issue) => issue.kind === 'repeat_entry');
  assert.ok(hit, '同一清晨不能无离场再次回堡');
  assert.strictEqual(hit.name, '司马防');
  assert.strictEqual(hit.paragraph, 7);
});

test('重复入场：首次回堡与否定的「没进门洞」不误报', () => {
  const rows = [
    '西边道上传来马蹄声，司马朗走到门楼边。',
    '哨卒喊：“家主回来了。”',
    '司马防进堡门时袍子没换，泥点落在下摆上。',
    '他进门先把马鞭递给堡丁，目光落在司马朗脸上。',
    '司马朗迎上去，说起夜里的来客。',
    '司马防没有答话，只伸手要夜哨簿。',
    '杜衡没进门洞，只把符传从门槛外递进来。',
    '司马朗接过符传，就着灯细看。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'repeat_entry'),
    []
  );
});

test('人物位置：父亲明确未归后突然出现给警告，正常连夜回堡不报警', () => {
  const rows = [
    '司马朗说：“家父司马防赴郡城议事未归，堡里由我做主。”',
    '杜衡在门洞里递上符传，司马朗接过验看。',
    '司马朗询问获嘉路程，杜衡回答时顿了一下。',
    '族人聚在门楼下争论是否开正门。',
    '司马朗决定只送水粟，不开正门。',
    '老苍头带人把水粟抬到渠口，流民在堡外领取。',
    '司马朗回到门房，把今夜的人数和马匹写进夜哨簿。',
    '司马防止住老苍头，自己走到门楼下，没有开门。',
    '司马朗看见父亲的手在袖子里攥了一下。',
  ];
  const { warnings } = segmentWriter.detectChapterContinuityIssues({
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(warnings.some((issue) => issue.kind === 'location_jump'));

  const returned = rows.slice(0, 7);
  returned.push('天边泛白时，司马防连夜赶回，翻身下马后进了门洞。');
  returned.push('司马防走到案前，翻开夜哨簿。');
  const clean = segmentWriter.detectChapterContinuityIssues({
    body: chapterText(returned),
    characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.deepStrictEqual(
    clean.warnings.filter((issue) => issue.kind === 'location_jump'),
    []
  );
});

test('重复入场：叫家丁开前门不是司马朗自己再次进门', () => {
  const rows = [
    '司马朗站在门洞内侧，隔着门缝观察堡外的杜衡。',
    '杜衡在门外报出姓名和来意。',
    '司马朗继续询问获嘉情形，没有开门。',
    '杜衡抬手朝身后的流民示意。',
    '司马朗看了他一眼，回头叫守门家丁把前门洞的小门开一道缝。',
    '司马朗说：“请杜从事进前门洞说话。”',
    '杜衡侧身进了门洞，站在火把照得到的地方。',
    '司马朗向他索要符传验看。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    body: chapterText(rows),
    characters: ['司马朗', '杜衡'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'repeat_entry'),
    []
  );
});

test('重复入场：中途明确离场、次日再来、换了来人、追记簿子都不误报', () => {
  const cases = [
    {
      name: '离场后再回来',
      rows: entryRows({
        between: [
          '司马防走到案前，翻开夜哨簿。',
          '皂衣人告辞出堡，骑马沿官道离去。',
        ],
      }),
    },
    {
      name: '次日再来',
      rows: entryRows({
        between: [
          '司马防走到案前，翻开夜哨簿。',
          '第二日清晨，门外又响起马蹄声。',
        ],
      }),
    },
    {
      name: '另一个来人',
      rows: entryRows({
        later: '门外忽然又有人叩门，老苍头引另一名使者进来。',
      }),
    },
    {
      name: '簿子追记',
      rows: entryRows({
        first: '杜衡进门洞时低了一下头。',
        later: '司马朗在簿上写道：亥时，自称司空府从事杜衡叩门求见。',
      }),
    },
    {
      name: '声音传进来不是人进来',
      rows: entryRows({
        first: '杜衡进门洞时低了一下头。',
        later: '门缝外沉默片刻，杜衡的声音才传进来，仍是客气的。',
      }),
    },
    {
      name: '不许放人进来不是放行',
      rows: entryRows({
        first: '司马朗说：“从侧门小甬道出去送水，不许开门，不许放人进来。”',
      }),
    },
  ];

  for (const item of cases) {
    const { issues } = segmentWriter.detectChapterContinuityIssues({
      plan: chapterPlan(),
      body: chapterText(item.rows),
      characters: ['司马朗', '司马防', '杜衡', '老苍头'],
    });
    assert.deepStrictEqual(
      issues.filter((issue) => issue.kind === 'repeat_entry'),
      [],
      `${item.name}：不应报重复入场`
    );
  }
});

test('重复入场进入修复指令：明确要求改成进场后的动作或补离场交代', () => {
  const rows = entryRows();
  const issue = { kind: 'repeat_entry', against: 2, paragraph: 5, blocking: true };
  const out = segmentWriter.buildContinuityRevisionInstruction({
    body: chapterText(rows),
    issues: [issue],
  });

  assert.deepStrictEqual(out.indexes, [2, 5]);
  assert.match(out.instruction, /已经进场的人/);
  assert.match(out.instruction, /改成他进场之后的后续动作/);
  assert.match(out.instruction, /离场、再次到场/);
});

// ---- 道具递接：已经递还/收好的东西，不能无交接回到原主手里 ----

function propRows({
  later = '司马朗把帛卷合上，指腹在印角上按了按。',
  middle = ['杜衡把木匣放在膝上，没有再说话。', '门洞外传来流民的咳嗽声。'],
} = {}) {
  return [
    '杜衡打开木匣，取出一卷帛，展开递过来。',
    '司马朗接过符传，凑到灯下细看。',
    '司马朗把帛卷好，递还给杜衡。',
    '杜衡接过帛，慢慢卷回木匣里。',
    ...middle,
    later,
    '司马朗抬起眼，没有立刻说话。',
    '杜衡把木匣往怀里收了收。',
    '炭盆里的炭塌了一块，火星子溅起来。',
    '门外的风一直没有停。',
  ];
}

test('道具递接：符传已经递还并被杜衡收起，司马朗又合上帛卷要报出', () => {
  const { issues, blocking } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(propRows()),
    characters: ['司马朗', '杜衡'],
  });

  const prop = issues.find((issue) => issue.kind === 'prop_handoff');
  assert.ok(prop, '帛卷是符传载体，递还后原主不能无交接再翻看');
  assert.strictEqual(prop.blocking, true);
  assert.strictEqual(prop.prop, '符传');
  assert.strictEqual(prop.name, '司马朗');
  assert.strictEqual(prop.against, 2);
  assert.strictEqual(prop.paragraph, 6);
  assert.ok(blocking.includes(prop));
});

test('道具递接：递还后「收入袖中」「从怀里取出」也算持有动作', () => {
  const rows = [
    '杜衡从怀里取出符传，递给司马朗。',
    '司马朗接过木牍，凑到灯下细看。',
    '司马朗把木牍递还给杜衡。',
    '杜衡伸手来接，收进怀里。',
    '门洞外传来流民的咳嗽声。',
    '三叔公踩着门槛走进来，低声催促司马朗落笔。',
    '司马朗把木牍往袖里收了收，说此事明日再议。',
    '杜衡没有接话，只看着他。',
    '杜衡从怀里取出那卷木牍，在手上掂了掂。',
    '司马朗的手在袖子里捏到那卷木牍的边。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '三叔公'],
  });
  const hits = issues.filter((issue) => issue.kind === 'prop_handoff');
  assert.ok(hits.some((issue) => issue.name === '司马朗' && issue.paragraph === 6));
  assert.ok(!hits.some((issue) => issue.name === '杜衡' && issue.paragraph === 8), '当前持有人再取出不应误报');
});

test('道具递接：已归还并收入袖中，原主不能没有取回又递一次', () => {
  const rows = [
    '杜衡把符传递给司马朗。',
    '司马朗接过符传，就着灯细看。',
    '司马朗把符传递还给杜衡。',
    '杜衡伸手接了，收回袖中。',
    '门外的风一直没有停。',
    '司马朗又把符传从小窗递出去。',
    '杜衡伸手接住，没有说话。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_handoff');
  assert.ok(hit, '未取回就再次递出应报出');
  assert.strictEqual(hit.name, '司马朗');
  assert.strictEqual(hit.paragraph, 5);

  const regained = rows.slice();
  regained[5] = '司马朗说还要再看一眼，伸手把符传取回。';
  regained[6] = '他看完后，再次把符传递还给杜衡。';
  const second = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(regained),
    characters: ['司马朗', '杜衡'],
  });
  assert.deepStrictEqual(
    second.issues.filter((issue) => issue.kind === 'prop_handoff'),
    [],
    '明确取回后再次递还不应误报'
  );
});

test('道具递接：把话递回来、递眼神不是递交实物，不误报', () => {
  const rows = [
    '杜衡把符传递给司马朗，司马朗接过细看。',
    '司马朗看完，把符传递还给杜衡。',
    '杜衡收好符传，仍旧站在门边。',
    '司马朗问他是否还有话说。',
    '杜衡没有立刻回答。',
    '他却把话递回来：“少主人当真不肯写这封荐书？”',
    '司马朗摇了摇头。',
    '门外的风还在吹。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_handoff'),
    []
  );
});

test('道具递接：真使者新到的密封木牍可独立交接，但旧符无交接翻看仍报错', () => {
  const rows = [
    '杜衡把木牍递给司马朗，司马朗接过细看。',
    '司马朗把木牍递还，杜衡伸两指接了，收回袖中。',
    '司马防回堡后，司马朗向他禀报验符的经过。',
    '司马防翻看夜哨簿，指出印色和印式的问题。',
    '堡门外又起马蹄声，老苍头片刻后托着一枚封泥完好的木牍进来。',
    '杜衡接过木牍，转呈司马防，司马防掰开封泥，展开木牍。',
    '使者在门外等候回话。',
    '司马防看完，抬头看向司马朗。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防', '老苍头'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_handoff'),
    []
  );

  const withOldReturn = [...rows];
  withOldReturn.splice(2, 0, '杜衡也不催，司马朗却把符翻过来，指腹蹭过印背。');
  const detected = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(withOldReturn),
    characters: ['司马朗', '杜衡', '司马防', '老苍头'],
  });
  assert.ok(
    detected.issues.some((issue) => issue.kind === 'prop_handoff' && issue.name === '司马朗'),
    '旧符已经退还后，司马朗不能无交接再翻一次'
  );
});

test('道具材质：父亲问印色时，答语里的「纸面也平」也要与木牍核对', () => {
  const rows = [
    '杜衡递来一枚木牍符传，司马朗就着灯细看，印色鲜亮。',
    '司马朗把木牍还给杜衡，杜衡收回袖中。',
    '司马防天亮后回堡，接过夜哨簿翻看。',
    '他指着记录问：“符传你亲手接的？印色如何？”司马朗答：“新。边角不见磨损，纸面也平。”',
    '司马防把简片往桌上一扣，指出这符传不合私行规矩。',
    '司空府使者随后到堡，带来一句要紧的话。',
    '司马防回头看向司马朗，没有立刻答复。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_material');
  assert.ok(hit);
  assert.strictEqual(hit.paragraph, 3);
  assert.match(hit.evidence, /纸面/);
});

test('道具状态：木牍夹板内夹帛、没有递还及新竹筒文书均不误报', () => {
  const rows = [
    '杜衡从袖中取出一件东西，是一枚木牍，两片木板合着，中间夹着帛。',
    '他把帛抽出来一半，递到灯下，司马朗接过那半幅帛。',
    '司马朗把帛放回木牍里，没递还，捏在手里问话。',
    '他把木牍合上，仍旧捏着，没有立刻递回去。',
    '杜衡伸手来取，手指搭上木牍一端，司马朗松手，杜衡收回袖中。',
    '真使者随后骑马到来，从鞍边取下封了漆的竹筒。',
    '司马防拆开竹筒，抽出里面的木牍，就着灯看完。',
    '他把木牍递回给老苍头，回头看向司马朗。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防', '老苍头'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => ['prop_material', 'prop_handoff'].includes(issue.kind)),
    []
  );
});

test('材质与时间：同段明确纸质不与纸面冲突，下午研的墨不是时间倒回', () => {
  const rows = [
    '司马朗在夜里巡墙，发现一队流民接近堡门。',
    '杜衡进入门洞，从袖中取出一卷物事递过来。',
    '司马朗接在手里，是一方符传，纸质的，比木牍轻，朱砂浮在纸面上。',
    '他翻过来看纸背，又看了很久才递回去。',
    '杜衡收好符传，继续讨要荐书。',
    '族人聚在门内争论，司马朗最终决定只送水粟。',
    '他走到矮案边，案上摊着夜哨簿，墨是下午研的。',
    '司马朗提笔记录今夜的人数、马匹和符传形制。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => ['prop_material', 'timeline'].includes(issue.kind)),
    []
  );
});

test('道具材质与持有：翻夜哨簿里的符传记录不等于再看实物', () => {
  const rows = [
    '杜衡从怀里取出一块木牍，递给司马朗。',
    '司马朗看完木牍，把它递还给杜衡。',
    '杜衡收好木牍，退到门洞一边。',
    '司马防天亮后回堡，司马朗把夜哨簿递过去。',
    '司马防一页一页翻，翻到符传那一栏，手指按在纸面上停住。',
    '他念出簿子上的“印色新”，又问符传究竟看了几遍。',
    '司马朗站在一旁回答，没有再去袖中取符传。',
    '真正的使者随后到达，送来一封绢书。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => ['prop_material', 'prop_handoff'].includes(issue.kind)),
    []
  );
});

test('道具材质：复述印色与纸角时也不能把绢符传变成纸', () => {
  const rows = [
    '杜衡把符传递过来，司马朗接在手里，看见绢角起毛。',
    '司马朗把符传卷好，递还杜衡。',
    '司马防回堡后翻看夜哨簿，问：“你说印色浮在绢面上，朱砂没吃进去？”',
    '司马朗看着夜哨簿说：“是。纸角是旧的，印是新的。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_material'));
});

test('道具材质：明确更正“不是纸，是绢”不按材质冲突处理', () => {
  const rows = [
    '杜衡把符传递过来，司马朗接在手里。',
    '司马朗说：“我原以为是纸，细看才知道不是纸，是绢。”',
    '他把符传递还杜衡。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.deepStrictEqual(issues.filter((x) => x.kind === 'prop_material'), []);
});

test('道具材质：夜哨簿记录「验其符传，纸质厚」仍须与实物木牍一致', () => {
  const rows = [
    '杜衡把一方木牍递过来，司马朗接在手里，就着灯看。',
    '司马朗看完木牍，把符传递还杜衡。',
    '杜衡收好符传，退到门边。',
    '司马朗坐在案后写夜哨簿，簿子上墨还未干。',
    '他写道：验其符传，纸质厚，印色朱红。',
    '司马防回堡后接过夜哨簿，一行一行看下去。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  assert.ok(
    issues.some((issue) => issue.kind === 'prop_material'),
    '簿子自身的纸可以另算，但记录中的符传载体不能改变'
  );
});

test('道具持有：收入袖中的夜哨簿不能无交接回到案上', () => {
  const rows = [
    '司马朗把案上的夜哨簿折好，收回袖中，转身走向门洞内侧。',
    '族中几位长辈已经站在那里，司马承拄着杖，要他开门。',
    '司马朗拒绝开正门，只答应送水粟给堡外的人。',
    '司马朗把案上的夜哨簿摊开，说要把今夜的事逐条记下。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马承'],
  });
  assert.ok(
    issues.some((issue) => issue.kind === 'prop_handoff' && issue.prop === '夜哨簿'),
    '簿子已收入袖中，再次摊在案上必须写明取回'
  );
});

test('道具持有：未归还时，同一段连续验看不误报', () => {
  const retained = [
    '杜衡把符传递过来，司马朗接在手里，就着灯展开。',
    '司马朗看完印色，把折好的符传捏在手里，没有马上还。',
    '司马朗又把符传展开一角，看那方印的边栏。',
  ];
  const retainedReport = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(retained), characters: ['杜衡', '司马朗'],
  });
  assert.deepStrictEqual(retainedReport.issues.filter((x) => x.kind === 'prop_handoff'), []);
});

test('时代与称谓：在世父亲不能称先父，建安语境不写门下省', () => {
  const rows = [
    '建安五年，父亲赴郡城议事，司马朗留守堡中，按父亲定下的规矩巡夜。',
    '杜衡说：“上月廿三，在司空府门下省领的符传。”',
    '司马朗说：“堡门夜里不启，这是先父定下的规矩。”',
    '天亮后司马防乘车回堡，接过夜哨簿查看。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡'],
  });
  const wording = issues.filter((issue) => issue.kind === 'setting_wording');
  assert.strictEqual(wording.length, 2);
  assert.deepStrictEqual(wording.map((issue) => issue.paragraph).sort((a, b) => a - b), [1, 2]);
  assert.ok(wording.every((issue) => issue.blocking));

  const instruction = segmentWriter.buildContinuityRevisionInstruction({
    body: chapterText(rows),
    issues: wording,
  });
  assert.deepStrictEqual(instruction.indexes.sort((a, b) => a - b), [1, 2]);
  assert.match(instruction.instruction, /先父/);
  assert.match(instruction.instruction, /门下省/);
});

test('史实措辞：不把骑缝用印和府职业名写成绝对定制', () => {
  const rows = [
    '司马防翻看夜哨簿，问清符传上的印在何处。',
    '司马防说：“司空府的符传，印该压在骑缝上，一半在官纸，一半在牒尾。”',
    '他又说：“从事是州郡辟的，司空府里这一层，叫掾，不叫从事。”',
    '司马朗听完没有说话。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防'],
  });
  const wording = issues.filter((x) => x.kind === 'setting_wording');
  assert.strictEqual(wording.length, 2);
  assert.ok(wording.every((x) => x.blocking));
});

test('史实措辞：不知道印的大小，不能用“照你说的大一圈”作判断', () => {
  const rows = [
    '司马朗在门洞里核对夜哨簿，灯芯爆了一下。',
    '司马朗说：“印多大，我说不上来，当时只想着别让人看出我在数。”',
    '司马防说：“若照你说的比常制大出一圈，要么是假传，要么是有人让你认下它。”',
    '门外的风停了，父子俩都没有再说话。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && /印的大小/.test(x.message)));
});

test('道具材质：符传回答省略名词时，后文纸面仍与前文帛质冲突', () => {
  const rows = [
    '杜衡从怀里取出一卷帛符传，司马朗接过，看见印色很新。',
    '司马朗看完，把帛卷递还给杜衡。',
    '杜衡收好符传，退回门洞。',
    '司马防天亮后回堡，接过司马朗递来的夜哨簿。',
    '司马防问：“符传什么样？”',
    '司马朗答：“帛的，二尺不到，朱印。”',
    '司马防又问：“印在何处？”',
    '司马朗答：“骑缝，压在年月日上。”他顿了顿，又补一句，“印色很新，纸面摸着还有潮气，角上没有磨痕。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  const material = issues.filter((issue) => issue.kind === 'prop_material');
  assert.strictEqual(material.length, 1);
  assert.match(material[0].evidence, /纸面/);
  assert.strictEqual(material[0].blocking, true);
});

test('道具材质：新到使者另呈木牍，不与上一位来客的纸符传混为一件', () => {
  const rows = [
    '杜衡从怀里取出一封纸符传，司马朗接过，看见纸面很新。',
    '司马朗把纸符传递还，杜衡收好。',
    '司马防回堡后翻看夜哨簿，指出符传印色不对。',
    '天亮以后，众人仍在门洞里说话。',
    '晌午前，南边来了一骑，一个穿皂色吏服的人到壕边停下。',
    '那人从怀里取出一枚木牍，双手举过头顶，说这是司空府的口信。',
    '司马防让人放下吊桥，木牍递进门洞。',
    '司马朗看见父亲翻开木牍，神情凝重。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_material'),
    []
  );
});

test('道具递接：他把那卷帛递回后，下一段不能再递一次', () => {
  const rows = [
    '杜衡取出帛符传，递给司马朗。',
    '司马朗接在手里，就着火把看，又问了获嘉路程。',
    '司马朗没有再追。他把那卷帛在手里掂了掂，递回去。杜衡接了，收进袖中。',
    '司马朗把帛卷递回去，转身往门里走。',
    '族中长辈已经站在门槛内侧。',
    '司马朗向众人说明不能开正门。',
    '老苍头把当夜情形写进夜哨簿。',
    '司马防天亮后回堡看簿。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_handoff');
  assert.ok(hit);
  assert.strictEqual(hit.against, 2);
  assert.strictEqual(hit.paragraph, 3);
});

test('道具递接：明确另领且并非同一件的新符传不沿旧链误报', () => {
  const rows = [
    '杜衡取出帛符传，司马朗接过验看。',
    '司马朗把帛符传递还，杜衡收回袖中。',
    '司马防回堡翻看夜哨簿，指出印式逾制。',
    '门外又有使者到场，众人随司马防登上门楼。',
    '王则进门洞，从怀中取出一卷符传，双手呈上。',
    '那是他出府时另领的一卷，与昨夜杜衡所持并非同一件。',
    '司马防接过来，就着门口的光验看印色。',
    '王则随后转达了司空府的问话。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防', '王则'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_handoff'),
    []
  );
});

test('连续性数量：同一夜哨簿先记马四匹，后念马六匹必须报出', () => {
  const rows = [
    '司马朗等人在门楼上观察来敌。',
    '老苍头把夜哨簿摊在石墩上，落笔写下「马四匹」。',
    '杜衡在门洞里递交符传，司马朗接过细看。',
    '族人聚在门外争论是否开门。',
    '司马朗翻开夜哨簿，就着火把念道：「骑马者四，马六匹。」',
    '众人听完都没有说话。',
    '司马防天亮时回到堡中。',
    '使者随后到堡，送来一封书信。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });
  const hit = issues.find((issue) => issue.kind === 'count_mismatch');
  assert.ok(hit);
  assert.strictEqual(hit.against, 1);
  assert.strictEqual(hit.paragraph, 4);
  assert.strictEqual(hit.fromCount, 4);
  assert.strictEqual(hit.toCount, 6);
});

test('连续性数量：不确定的观察和后来新增马匹不误报', () => {
  const rows = [
    '老苍头眯着眼说：「四匹，许是五匹，有一匹给挡着了。」',
    '司马朗继续盯着门外的火把。',
    '老苍头把夜哨簿摊在石墩上，先写下马四匹。',
    '远处又传来马蹄声，两骑赶到流民队伍后面。',
    '司马朗后来翻开夜哨簿，把新增两骑和马六匹一并补上。',
    '族人仍在争论开门的事。',
    '司马防天亮时回到堡中。',
    '使者随后到堡，送来一封书信。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'count_mismatch'),
    []
  );
});

test('道具递接：交给老苍头记档后，司马朗不能又从自己袖中取出同一绢传', () => {
  const rows = [
    '杜衡从袖中取出一卷帛，递给司马朗。',
    '司马朗接过帛，展开细看，绢面很新。',
    '司马朗把帛递给老苍头，说：“记档。”',
    '老苍头接过帛，就着石墩铺开簿子。',
    '杜衡站在门洞里，没有再催。',
    '司马防回堡后问起符传。',
    '司马朗从袖中取出那片绢，摊在石阶上。',
    '司马防蹲下身，就着灯看印。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防', '老苍头'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_handoff');
  assert.ok(hit, '已交给老苍头的绢传不能无交接回到司马朗袖中');
  assert.strictEqual(hit.paragraph, 6);
  assert.strictEqual(hit.name, '司马朗');
});

test('道具递接：另一位使者呈来的新符传不沿用上一位来客的状态', () => {
  const rows = [
    '杜衡把符传递给司马朗，司马朗看后又递还给他。',
    '杜衡收回符传，站在门洞里。',
    '天光渐亮时，堡外又响起马蹄声。',
    '哨卒通报：“门外一人递符传，自称司空府使者。”',
    '那人双手把符传捧起来。',
    '司马防伸手接过新符传，翻到背面细看。',
    '司马防看完，把符传递回去。',
    '使者站在门外，没有立刻开口。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '杜衡', '司马防'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_handoff'),
    [],
    '另一件符传应有独立交接链'
  );
});

test('道具递接：未入人物卡的族人把当前持有的符传收走也要报出', () => {
  const rows = [
    '杜衡从袖中取出符传，递了过来。',
    '司马朗就着灯凑近看竹简。',
    '司马朗把竹简转了个方向，查看边角。',
    '杜衡站在门边，没有催促。',
    '司马朗问他一路上的渡口情形。',
    '杜衡答了两句，仍旧看着他。',
    '司马通把符传往袖里收，隔着衣袖按了一下。',
    '随后杜衡又从袖中取出那卷符传。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    // 刻意不放司马通：正文临时起名的配角也要识别明确的「把」字句。
    characters: ['司马朗', '杜衡'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_handoff');
  assert.ok(hit);
  assert.strictEqual(hit.name, '司马通');
  assert.strictEqual(hit.paragraph, 6);
});

test('道具递接：原主再次接过、当前持有人继续翻看、簿上记录都不误报', () => {
  const cases = [
    {
      name: '明确再次接过',
      rows: propRows({
        later: '司马朗伸手说：“再给我看一眼。”杜衡把符传递过去，司马朗接过帛卷合上。',
      }),
    },
    {
      name: '当前持有人继续翻看',
      rows: propRows({
        later: '杜衡把帛卷展开，又低头看了一遍。',
      }),
    },
    {
      name: '刚递还又明确拿回',
      rows: [
        '司马防把夜哨簿合上，递还给司马朗。',
        '司马朗接过簿子，退到案边。',
        '门外响起一阵马蹄声。',
        '老苍头举起灯，朝堡门方向看。',
        '司马防没有立刻答话。',
        '司马防把刚递还儿子的夜哨簿又拿回来，合上。',
        '司马朗站在一旁，没有出声。',
        '来人在门外站定。',
      ],
    },
    {
      name: '翻的是簿上关于符传的记录',
      rows: [
        '司马朗把夜哨簿递给司马防。',
        '司马防接过簿子，一页一页翻看。',
        '司马朗站在案侧，没有出声。',
        '司马防翻到记符传的那一行，手指停住。',
        '院里的风从门缝里灌进来。',
        '司马朗等着父亲开口。',
        '司马防把簿子合上，抬眼看他。',
        '灯芯爆了一下，屋子里暗了暗。',
      ],
    },
    {
      name: '同一人连续合上、翻回簿子',
      rows: [
        '司马朗在案前合上夜哨簿。',
        '司马防走进门洞，径直来到案前。',
        '司马防把夜哨簿拿起来翻，一页一页翻得很慢。',
        '司马朗站在一旁，把夜里的事说了一遍。',
        '司马防把簿子放平，手指点在那一行字上。',
        '他把簿子合上一半，抬眼看儿子。',
        '司马防把那半页翻回去，重新看水粟那一笔。',
        '司马朗没有辩解。',
      ],
    },
  ];

  for (const item of cases) {
    const { issues } = segmentWriter.detectChapterContinuityIssues({
      plan: chapterPlan(),
      body: chapterText(item.rows),
      characters: ['司马朗', '司马防', '杜衡'],
    });
    assert.deepStrictEqual(
      issues.filter((issue) => issue.kind === 'prop_handoff'),
      [],
      `${item.name}：不应报道具递接矛盾`
    );
  }
});

test('道具材质：符传先写成木牍、后文又写成纸，必须报出', () => {
  const rows = [
    '杜衡打开木匣，取出符传递过来。',
    '司马朗接过符传，就着灯细看。',
    '符传是两片木牍合起来的，绳结打得很讲究。',
    '他用拇指在印色上蹭了一下。',
    '杜衡看着他，没有说话。',
    '司马朗问：“这符传是哪一曹办的？”',
    '杜衡答了，声音仍旧平稳。',
    '后来司马朗向父亲复述，纸色、篆字、边角揉旧的痕迹都说了。',
    '司马防听到一半，忽然抬眼。',
    '门外的风还没有停。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡'],
  });
  const material = issues.find((issue) => issue.kind === 'prop_material');
  assert.ok(material, '木牍不能无解释变成纸');
  assert.strictEqual(material.paragraph, 7);
  assert.strictEqual(material.material, '纸');
});

test('道具材质：向父亲复述形制时说错载体也要报出', () => {
  const rows = [
    '杜衡从袖中取出一卷帛，双手递过来。',
    '司马朗接过帛卷，就着灯细看，帛面很新。',
    '司马朗把帛卷递还，杜衡收回袖中。',
    '后来司马防问起符传的形制。',
    '司马朗答道：“木牍，长一尺，青绦系腰，正面朱印。”',
    '司马防听完，手指在桌面上敲了一下。',
    '门外的天光一点点亮起来。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡'],
  });
  const hit = issues.find((issue) => issue.kind === 'prop_material');
  assert.ok(hit, '对白里把帛说成木牍也应阻断');
  assert.strictEqual(hit.paragraph, 4);
});

test('道具材质：疑问、更正与另一件道具的对白不误报', () => {
  const rows = [
    '司马朗接过符传，看见它是两片木牍合起来的。',
    '他问：“难道是纸的？”杜衡摇头，没有回答。',
    '司马朗又说：“原来是木牍，不是纸。”',
    '司马防问：“若是帛的，又该如何？”',
    '杜衡仍旧站在门边。',
    '后来使者呈上另一枚纸符传，司马防接了过来。',
    '天光从门缝里照进来。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(),
    body: chapterText(rows),
    characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.deepStrictEqual(
    issues.filter((issue) => issue.kind === 'prop_material'),
    []
  );
});

test('道具材质：夜哨簿的纸、明确另一件或无法确认的材质不误报', () => {
  const cases = [
    [
      '司马朗接过符传，看见符传是两片木牍合起来的。',
      '他把符传递还给杜衡。',
      '司马朗走到案前，翻开夜哨簿。',
      '案上摊着夜哨簿，灯挪过来，纸面泛黄。',
      '他把符传的尺寸与印色写下去。',
      '杜衡在一旁看着，没有催促。',
      '门外的风从门缝里灌进来。',
      '司马朗写完最后一笔，合上簿子。',
    ],
    [
      '司马朗接过符传，看见符传是两片木牍合起来的。',
      '他把符传递还给杜衡。',
      '后来使者又呈上另一枚符传，是纸的。',
      '司马防接过那枚纸符传，低头细看。',
      '这一次没有人说话。',
      '灯焰晃了一下。',
      '司马朗站在父亲身后。',
      '天色已经大亮。',
    ],
  ];

  for (const rows of cases) {
    const { issues } = segmentWriter.detectChapterContinuityIssues({
      plan: chapterPlan(),
      body: chapterText(rows),
      characters: ['司马朗', '司马防', '杜衡'],
    });
    assert.deepStrictEqual(
      issues.filter((issue) => issue.kind === 'prop_material'),
      [],
      '簿子纸张或另一件符传不应算成同一件道具变色'
    );
  }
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

test('P4 交付前修复：删除后出现的整段重演，保留第一次出现的段落', () => {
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
    '最后是陈默先转身，门在身后轻轻合上。',
  ];

  const out = segmentWriter.removeRepeatedParagraphs({
    plan: chapterPlan(),
    body: chapterText(rows),
  });

  assert.strictEqual(out.removed.length, 1);
  assert.strictEqual(out.removed[0].paragraph, 5);
  assert.strictEqual(out.removed[0].text, second);
  assert.ok(out.text.startsWith(first));
  assert.ok(out.text.includes('最后是陈默先转身'));
  assert.deepStrictEqual(out.report.blocking, []);
});

test('P4 删段同步分组：相同段落出现两次时只删后一份', () => {
  const repeated = '同一段文字在章内出现了两次，后一份才是需要移除的重演。';
  const groups = [
    { index: 0, beatIds: ['B1'], content: `开头第一段。\n\n${repeated}` },
    { index: 1, beatIds: ['B2'], content: `${repeated}\n\n章末钩子。` },
  ];

  const out = segmentWriter.removeParagraphsFromGroups(groups, [
    { text: repeated, beatId: 'B2' },
  ]);
  assert.match(out[0].content, /同一段文字/);
  assert.doesNotMatch(out[1].content, /同一段文字/);
  assert.match(out[1].content, /章末钩子/);
});

test('P4 交付前修复：重复段位于末段或属于作者原文时不直接删除', () => {
  const first =
    '陈默把技校证明折好塞进内袋，抬头看见老周正把门帘掀开一条缝，炉膛里的火已经压成一层暗红，屋里只剩下收音机的电流声。雨还没有停。';
  const last =
    '陈默把技校证明折好塞进内袋，抬头看见老周正把门帘掀开一条缝，炉膛里的火已经压成一层暗红色，屋里只剩下收音机的电流声。雨还没有停。';
  const middle = Array.from({ length: 9 }, (_, index) => `这是互不相同的过渡段落${index}，他沿着廊下慢慢往前走，听见远处传来的雨声。`);
  const rows = [first, ...middle, last];

  const keepLast = segmentWriter.removeRepeatedParagraphs({
    plan: chapterPlan(),
    body: chapterText(rows),
  });
  assert.strictEqual(keepLast.removed.length, 0, '末段可能是章末钩子，不能删');
  assert.strictEqual(keepLast.deferred.length, 1);

  const protectedMiddle = [first, ...middle];
  protectedMiddle.splice(5, 0, last);
  const keepUserText = segmentWriter.removeRepeatedParagraphs({
    plan: chapterPlan(),
    body: chapterText(protectedMiddle),
    protectedText: last,
  });
  assert.strictEqual(keepUserText.removed.length, 0, '作者已有正文不能被静默删除');
  assert.strictEqual(keepUserText.deferred.length, 1);
});

test('P4 交付前修复指令：同时给出冲突两侧原文、段号与可改段号', () => {
  const rows = Array.from({ length: 8 }, (_, index) => `第${index}段正文，写他在屋里等待门外的消息。`);
  const issue = { kind: 'repeat_quote', against: 1, paragraph: 5, blocking: true };
  const out = segmentWriter.buildContinuityRevisionInstruction({
    body: chapterText(rows),
    issues: [issue],
  });

  assert.deepStrictEqual(out.indexes, [1, 5]);
  assert.match(out.instruction, /前文第 1 段/);
  assert.match(out.instruction, /后文第 5 段/);
  assert.match(out.instruction, new RegExp(rows[1]));
  assert.match(out.instruction, new RegExp(rows[5]));
  assert.match(out.instruction, /只能来自这些段号：1、5/);
});

test('P4 修改后复检：只报新增阻断，原有问题不重复算作新增', () => {
  const before = [{ kind: 'repeat_quote', against: 1, paragraph: 5 }];
  const after = [
    { kind: 'repeat_quote', against: 1, paragraph: 5 },
    { kind: 'timeline', against: 7, paragraph: 9 },
  ];

  const introduced = segmentWriter.diffContinuityIssues(before, after);
  assert.deepStrictEqual(introduced, [after[1]]);
});

// ---------------------------------------------------------------------------
// 具名地点与形态类重写优先级
// ---------------------------------------------------------------------------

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

test('人物经历、兄弟排行与簿册符传持有：阻断无据制度措辞和无交接回跳', () => {
  const rows = [
    '司马朗把夜哨簿双手递给司马防。',
    '司马防翻了两页，把簿子递还给他，司马朗伸手接过。',
    '司马朗说：“符传的形制，我当年在京兆见过几回。”',
    '司马防说：“我当年在京兆也见过几回，可以帮你核对。”',
    '司马防又说：“西曹不掌这个，边栏是有尺寸的，职名与差遣也须相称。”',
    '司马防还说：“那符传的行款逾了制，文书上的自称不是寻常差使该有的写法。”',
    '过了片刻，司马防把夜哨簿摊在膝头，又从头翻看。',
    '司马懿说：“二哥，那几匹马的鞍子比人新。”',
    '司马防又说：“符传由驿传验过，自有当地亭部引接，哪有揣着符传挨门讨荐书的。”',
    '杜衡把符传收回袖中，转身退到门外。',
    '真使者的文书与杜衡那份摆在一处，印色一旧一新。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马懿', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 2 && /京兆/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 7 && /二哥/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 8 && /驿传/.test(x.message)));
  assert.ok(!issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3 && /京兆/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 5 && /行款/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 6));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 10 && x.prop === '符传'));
});

test('符传递回后对方同段接过不算重复递交，中缝骑缝印式不能写成朝廷定制', () => {
  const rows = [
    '杜衡从袖中取出符传，递给司马朗。',
    '司马朗接过符传，就着火把翻看印色和名押。',
    '杜衡说：“这符传您收着，等司马公回来再看。”',
    '他把符传递了回去。杜衡伸手接过，慢慢收回袖里。',
    '司马防后来说：“朝廷符传，司空印压的是中缝，四角有骑缝的半印，不是从尚书台一路发下来的。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4 && /中缝/.test(x.message)));
});

test('时间与材质：三更后不能把刚发生的事记成戌亥时，木牍符传不能按纸纹比较', () => {
  const rows = [
    '老苍头说三更刚过，司马朗继续在墙头守着。',
    '杜衡从袖中取出一片木牍，说是符传，司马朗接过查看。',
    '司马朗把木牍还给杜衡，随后回屋翻开哨簿。',
    '他在簿上写道：戌时三刻，东南有火光移动；亥时，流民至堡门。',
    '司马防合上哨簿，说：“我见过的旧传，印都是压在字上的，印色会洇进纸纹里。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'timeline' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'prop_material' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4 && /压在字上/.test(x.message)));
});

test('材质与新道具：纸卷不能下一段变木牍，里正旧传和使者新帛传不沿旧链误报', () => {
  const rows = [
    '杜衡从怀中取出一卷文书，里头是纸卷，递到司马朗面前。',
    '司马朗却把两片木牍翻开，就着火把看上面的字和印。',
    '后来司马朗说，去年征夫时里正拿过一份旧传，纸边卷毛，印色发暗。',
    '真使者进门，从怀中取出一卷帛传，双手递给司马防。',
    '司马防伸手接过，把那卷帛传翻到钤印处，就灯照了照。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_material' && x.paragraph === 1));
  assert.ok(!issues.some((x) => x.kind === 'prop_material' && x.paragraph === 2));
  assert.ok(!issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 4));
});

test('空间连续：杜衡已进前门洞后不能无退出交代又站回门槛外', () => {
  const rows = [
    '杜衡侧身进来，站在门洞里，把符传递给司马朗。',
    '司马朗接过符传，就着火把翻看。',
    '族人聚到门洞内侧，催司马朗给一句准话。',
    '杜衡站在门槛外，不进来，也不走。',
    '司马朗说：“杜从事一个人已经进了前门洞，就还在此处说话。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));
});

test('成年司马懿、司空府从事名目与突然出现的符传描样应被阻断', () => {
  const rows = [
    '人群后头挤过来一个半大的身影，是司马懿，仰着脸说要看来人。',
    '杜衡低头进了门洞，在门房坐下，后来又在门外催水。',
    '司马防说：“司空府里没这个名目，从事是州郡的称法。”',
    '他把簿子翻开，翻到夹着符传描样的那一页。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马懿', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 0 && /成年/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 2 && /名目/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3 && x.prop === '符传描样'));
});

test('身份与空间：杜衡进洞后不能又在门外站着，后到使者不能再次自称杜衡', () => {
  const rows = [
    '杜衡迈步进来，站在门洞里，身后的人被拦在官道边。',
    '司马朗翻开夜哨簿，让族人有异议就画字。',
    '杜衡在门外站着，说司马氏闭门不纳，担不起责任。',
    '随后他抬脚跨过门槛，走进侧屋。',
    '又一名马上人到了堡外，扬声说：“司空府从事杜衡，奉府檄调河内兵曹。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'identity_conflict' && x.paragraph === 4));
});

test('同一批流民人数不能无更正从六七十缩成四十余，族人也不能从内院直接站回门外', () => {
  const rows = [
    '杜衡说这六七十口人里有老有小，只求在门洞里避风。',
    '司马朗没有答应开正门，只继续盘问符传和来路。',
    '族人从东边廊下过来，为首的族叔站在门槛外朝门外努嘴。',
    '司马朗与杜衡在门洞内说话，没有留意族叔何时出去。',
    '后来司马朗在夜哨簿上写：来者约四十余口，骑马者五。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡', '族叔'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'fact_continuity' && x.paragraph === 4));
});

test('同一本夜哨簿不能从纸页无交代变成竹简', () => {
  const rows = [
    '司马朗翻开夜哨簿，指腹压着纸面上未干的墨痕。',
    '老苍头接过簿子，把今夜人数和马匹逐项记下。',
    '司马防回堡后伸手要簿，司马朗把夜哨簿递过去。',
    '司马防手指压着竹简，把简举到门口的光下细看。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_material' && x.paragraph === 3));
});

test('符传还给杜衡后司马朗不能无交接收回，抄录简牍交给老苍头后也不能自动回袖', () => {
  const rows = [
    '司马朗验过符传，和杜衡继续问答。',
    '司马朗把符传还回去，杜衡接过符传。',
    '司马朗把抄录的简牍递给老苍头收好，老苍头应下。',
    '司马朗问了路线和荐书，族人还在争论。',
    '司马朗把符传收回袖中，又从袖中取出抄录的简牍。',
    '天亮后司马防回堡，司马朗从怀里取出简卷递过去。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '抄录简牍'));
});

test('已经决定不开门并送水粟后，不能换措辞再次决定和重新安排分发', () => {
  const rows = [
    '司马朗说开正门不行，水粟这就送出去，先安置墙外流民。',
    '族人争论片刻，杜衡继续催促荐书。',
    '司马朗说：“正门今日不开。”又命人按人头算粟，一家一家来。',
    '老苍头按吩咐把水粟送到墙外，流民依次领取。',
    '司马朗随后又安排一人两升、孩子减半，让两个嗓门大的在墙头喊。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'repeat_paragraph' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'repeat_paragraph' && x.paragraph === 4));
  assert.ok(!issues.some((x) => x.kind === 'repeat_paragraph' && x.paragraph === 3));
});

test('复述来客口供不能把城东的修仁里改成修仁坊，叙述也不能把虚报人数当实数', () => {
  const rows = [
    '杜衡答道：“城西修仁里的，里正姓张。”司马朗记得修仁里在城东。',
    '司马朗没有当场揭穿，只继续问来路和口数。',
    '墙外蹲坐的有三百来口，孩子在妇人怀里哭。',
    '司马防回堡后问起盘问结果。',
    '司马朗说：“他把里名说成了修仁坊。”又说墙根坐下的不到两百。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡', '司马防'],
  });
  assert.ok(issues.some((x) => x.kind === 'fact_continuity' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'fact_continuity' && x.paragraph === 2));
});

test('杜衡进入门洞后不能又隔着门板或闩缝从门外来问答和递物', () => {
  const rows = [
    '司马朗让杜衡一个人进前门洞说话，杜衡进了门洞，站在门闩外头三步远。',
    '两人当面问过符传和荐书，司马朗没有答应。',
    '杜衡的声音隔着门板和铁钉传进来，像是仍在堡外。',
    '司马朗隔着闩缝说荐书做不得主，又从闩下缝隙把布袋递给外面的人。',
    '司马朗让老苍头把今夜的事记入夜哨簿。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));
});

test('台词里说「让我在门外等」是安排或假设，不是站位，不能当空间矛盾拦下', () => {
  const rows = [
    '杜衡侧身进来，站在门洞里，把符传递给司马朗。',
    '司马朗接过符传，就着灯翻看，没有当场答应。',
    '门洞外传来一声马嘶，很短，被人勒住了。司马朗没接荐书的话，只说：“从事要歇脚，堡外墙根底下已经安排下了。”杜衡看着他，笑意还在，眼睛却定了一定：“少主人这话，是让我在门外等司马公回来？”',
    '司马朗把前门洞的侧门掩上，插好横闩，从门楼底下退出来。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(
    !issues.some((x) => x.kind === 'space_continuity'),
    `台词里的假设不该算站位矛盾：${JSON.stringify(issues.filter((x) => x.kind === 'space_continuity'))}`
  );

  // 叙述层写明他又站回门外，仍然要拦。
  const moved = rows.slice();
  moved[2] = '杜衡站在门槛外，不进来，也不走。';
  const blocked = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(moved), characters: ['司马朗', '杜衡'],
  });
  assert.ok(blocked.issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
});

test('真使者另取的一卷符传与杜衡那一卷明写不同，不能当同一件判递接矛盾', () => {
  const rows = [
    '杜衡从袖中取出符传，递给司马朗验看。',
    '司马朗看过印色，把符传递还给杜衡。',
    '杜衡接过符传，卷起来塞回袖中。',
    '天亮后堡门外又来一人，自称司空府掾属。',
    '司马朗朝下问：“尊驾既是司空府的人，可有符传？”那人从袖中取出一卷，系在绳上吊上去，司马朗接住，展开就着火。',
    '这一卷是帛的，比昨夜杜衡那一卷窄些，字也密。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(
    !issues.some((x) => x.kind === 'prop_handoff'),
    `明写两卷不是同一件，不该判递接矛盾：${JSON.stringify(issues.filter((x) => x.kind === 'prop_handoff'))}`
  );
});

test('结尾不能重复派使者追问站队，也不能无依据宣布这回才是真的', () => {
  const rows = [
    '第一名西曹掾到场，问司马家打算站在哪一边。',
    '司马防接过木牍，没有回答，只低头看印。',
    '父子二人讨论印色和文书字样，仍未作出答复。',
    '门外又有人叩门，司马防说：“这回是真的，真的一来，假的就走不远了。”',
    '第二名使者又问：“司马氏打算站在哪一边？”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防'],
  });
  assert.ok(issues.some((x) => x.kind === 'identity_conflict' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'repeat_entry' && x.paragraph === 4));
});

test('前后问答：已说明渡口摆渡，不能在后文改成叫不上名', () => {
  const rows = [
    '杜衡说走城南官道，过了渡口，又说渡口还摆渡，只是船少，等了大半日。',
    '司马朗当时没有追问，只把印色记在心里。',
    '司马朗后来对族人说：“获嘉城南的路他记不清，渡口也叫不上名。”',
    '族人听后没有再催着开门。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'timeline' && x.paragraph === 2));
});

test('簿册记录：另一人无交接落笔要阻断，明确递接后放行', () => {
  const bad = [
    '司马朗把夜哨簿摊在左手掌上，右手拇指压住那页纸。',
    '老苍头应了一声，蹲下身，就着灯光，一笔一笔往簿子上落。',
    '司马朗接过簿子，递给司马防翻看。',
    '司马防看完，把簿子递还给司马朗。',
  ];
  const badReport = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(bad), characters: ['司马朗', '司马防', '老苍头'],
  });
  assert.ok(badReport.issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 1));
  const good = [
    '司马朗把夜哨簿摊在左手掌上，递给老苍头记录。',
    '老苍头接过簿子，蹲下身，就着灯光，一笔一笔往簿子上落。',
    '司马朗等他写完，把簿子收回手中。',
    '司马防回堡后，司马朗把夜哨簿递上去。',
  ];
  const goodReport = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(good), characters: ['司马朗', '司马防', '老苍头'],
  });
  assert.deepStrictEqual(goodReport.issues.filter((x) => x.kind === 'prop_handoff'), []);
});

test('人物设定与材质：司马懿年龄、掾属任衔和纸帛回指要阻断', () => {
  const rows = [
    '司马朗在门洞里盘问杜衡，司马懿从人后头挤上来。',
    '他才十五六岁，眼睛一直盯着门外的马匹。',
    '司马朗接过木牍，就着灯看印色，又把符传还给杜衡。',
    '司马防说：“印泥吃进纸里会发暗，这一枚却新得很。”',
    '司马防又说：“假司马是军中职，司空府征辟的掾属，从来不用这个衔。”',
    '司马防还说：“司空府出来的符传，绳结是单扣，双扣是别处旧例。”',
    '司马防又道：“司空府的印该落在哪一处、边栏该是什么成色，都有定例。”',
    '真使者递入一卷帛书，司马防展开，那张纸边在灯下微微地抖。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马懿', '司马防'],
  });
  const kinds = issues.filter((x) => x.blocking).map((x) => `${x.kind}:${x.paragraph}`);
  assert.ok(kinds.includes('setting_wording:1'), kinds.join(','));
  assert.ok(kinds.includes('setting_wording:4'), kinds.join(','));
  assert.ok(kinds.includes('setting_wording:5'), kinds.join(','));
  assert.ok(kinds.includes('setting_wording:6'), kinds.join(','));
  assert.ok(kinds.includes('prop_material:3'), kinds.join(','));
  assert.ok(kinds.includes('prop_material:7'), kinds.join(','));
});

test('道具持有：父亲往怀里塞回簿子，儿子接过不算重复接手', () => {
  const rows = [
    '司马朗从匣中取出夜哨簿，递给司马防翻看。',
    '司马防看完最后一页，把簿子合上，仍拿在手里。',
    '司马防把簿子往他怀里一塞，说：“收好。”',
    '司马朗双手接过簿子，指腹在封皮上压了一道印子。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防'],
  });
  assert.deepStrictEqual(issues.filter((x) => x.kind === 'prop_handoff'), []);
});

test('时间与关键道具：今日序数冲突、符传留石台后来客离开要阻断', () => {
  const rows = [
    '司马朗巡完北墙，心想父亲外出，今日已是第十一日。',
    '杜衡把符传递过来，司马朗接过看了看。',
    '司马朗把符传放在石台上，没有递回去。',
    '他继续询问获嘉渡口的情形，杜衡一一答了。',
    '老苍头说：“父亲走时说三日，今日是第二日。”',
    '杜衡转身走出门洞，上马离开，符传仍留在石台上。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && /今日第/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传'));
});

test('杜衡入场后不能写“走后”，成年司马懿和私辟等级断言要阻断', () => {
  const rows = [
    '杜衡侧身进了前门洞，站在灯下递上符传。',
    '司马朗接过符传，问他从哪条路来。',
    '杜衡走后，司马懿才凑到司马朗耳边说话。',
    '杜衡仍站在门洞里，又开口讨要荐书。',
    '司马懿身量还没长足，靠在门边听他们说话。',
    '司马防说：“司空府私辟的掾属，用不到这样的传。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马懿', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 5));
});

test('夜哨簿递还老苍头后，司马防无再次交接不能直接按住', () => {
  const base = [
    '司马朗把夜哨簿递给司马防，司马防翻到末页。',
    '司马防看完，把夜哨簿递回给老苍头。',
    '老苍头接过簿子，退到灯影里。',
    '司马防转过身，继续询问杜衡的事。',
    '司马防的手在夜哨簿上按了一下，又问起符传。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(base), characters: ['司马朗', '司马防', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '夜哨簿' && x.paragraph === 4));

  const handedAgain = base.slice();
  handedAgain[3] = '老苍头又把夜哨簿递上，司马防接过，转身询问杜衡的事。';
  const again = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(handedAgain), characters: ['司马朗', '司马防', '老苍头'],
  });
  assert.ok(!again.issues.some((x) => x.kind === 'prop_handoff' && x.prop === '夜哨簿' && x.paragraph === 4));
});

test('掾属职事格式不能写成定例，前门洞规则前后不能无说明反转', () => {
  const rows = [
    '老苍头说：“验过符传，许其入前门洞，不许越内墙一步。”',
    '杜衡进入门洞，递上符传，司马朗就着灯翻看。',
    '司马朗记得父亲说过，掾属名号写进传里，例该与所领职事一并写明。',
    '后来老苍头又说：“夜半以后，外人进不得门洞，只可在门外递话。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'fact_continuity' && x.paragraph === 3));

  const changed = rows.slice();
  changed[3] = '老苍头补充说：“今夜特例，规矩改了，外人只可在门外递话。”';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(changed), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'fact_continuity' && x.paragraph === 3));
});

test('逾制不能直接坐实，杜衡入门后不能无退出又在门洞外说话', () => {
  const rows = [
    '杜衡侧身进了门洞，站在灯下递上符传。',
    '司马朗接过纸卷，问他从获嘉走哪条路来。',
    '杜衡在门洞外说：“郎君若肯开正门，就灯下验。”',
    '司马防后来翻看夜哨簿，说：“印色新、印位偏，这就是逾制。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));

  const careful = rows.slice(0, 3).concat([
    '司马防说：“这与我见过的旧样不同，疑是逾制；是否真是如此，还得取旧传核对。”',
  ]);
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(careful), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));
});

test('n95 私辟身份与朝廷符传不能互斥，旧传骑缝也不能写成通例', () => {
  const rows = [
    '杜衡把帛传递给司马朗，司马朗接过来看了印色和纸背。',
    '司马防回堡后翻看夜哨簿，问清杜衡的自称和路线。',
    '司马防说：“他是府里自辟的掾属，又带着朝廷的符传，这两样凑在一处就不对。”',
    '他接着说：“我在京兆见过的传，印都压在骑缝上，没有这样的。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.filter((x) => x.kind === 'setting_wording' && x.paragraph === 2).length >= 1);
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));

  const careful = rows.slice(0, 2).concat([
    '司马防说：“我见过的一件旧传，印色沉在帛里；这件印色浮着，与旧样不同。是否逾制，还得取旧传核对。”',
  ]);
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(careful), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 2));
});

test('n93 私辟与朝廷符传互斥及重复跨门限要阻断，明确出洞后放行', () => {
  const rows = [
    '杜衡从那道缝里进来，向司马朗拱手，说想讨一封荐书。',
    '司马朗接过符传，就着火光翻看，又问他路上走了几日。',
    '杜衡还站在洞内那道门槛外，司马朗再次请他进门洞。',
    '杜衡抬脚跨过门限，接过水碗喝了一口。',
    '司马防说：“私辟用名刺文书，朝廷符传须有司空印玺，这两样东西从来不走一条路。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));

  const exited = rows.slice(0, 4);
  exited[2] = '杜衡喝完水，转身出洞，翻身上马，带着随从沿官道离开。';
  exited[3] = '司马朗看着他们走远，回头吩咐老苍头把夜哨簿取来。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(exited), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'space_continuity' && x.paragraph >= 2));
});

test('杜衡曾进入前门洞，退场后也不能被追述成一夜没进来', () => {
  const rows = [
    '杜衡进门洞时拱手行礼，说自己是司空府从事。',
    '司马朗接过符传，就着灯翻看，又问他几时领的传。',
    '杜衡退到门洞外的石阶上坐下，说愿意等天亮。',
    '司马防回堡后问来人在哪，司马朗说：“在壕外，一夜没进来。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));

  const inner = rows.slice();
  inner[3] = '司马朗说：“在壕外，未进内墙，一直在前门洞外。”';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(inner), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));
});

test('符传交接：老苍头已接过后，杜衡不能无退还又从袖中首次取出', () => {
  const base = [
    '杜衡进入门洞，从袖中取出符传。',
    '老苍头先伸手接了，凑近灯笼翻看，又递进门槛。',
    '杜衡解着袖口系带，说司空府征辟掾属走的是私辟路子。',
    '杜衡从袖中抽出一卷纸，两指捏着递向司马朗。',
    '司马朗展开纸卷，看印色和纸角。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(base), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 3));

  const returned = base.slice();
  returned[2] = '老苍头把符传递还杜衡，杜衡接过后解着袖口系带。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(returned), characters: ['司马朗', '杜衡', '老苍头'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3));
});

test('n99 已呈阅簿册再合上不误报，出门后转身取物不判重复入门', () => {
  const rows = [
    '杜衡进入前门洞，把符传递给司马朗，司马朗接过细看。',
    '司马朗命人送水粟，自己在夜哨簿上记下人数，随后把簿子递给老苍头。',
    '天亮时司马防回堡，司马朗取回夜哨簿，双手呈上，司马防逐页翻看。',
    '司马防把簿子合上，压在案上，说：“是否逾制，得取旧样来对。”',
    '堡外又有马蹄声，来人自称司空府传话，奉司空府之命来问司马家一句话。',
    '司马防跨出门槛，司马朗跟出去半步，随后转身进门，再走出去站在父亲身后。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(!issues.some((x) => x.kind === 'repeat_entry'), JSON.stringify(issues.filter((x) => x.blocking)));
});

test('n99 章末不能回想前文未出现且未写离场的杜衡临别话', () => {
  const rows = [
    '杜衡进入前门洞，在灯下递上符传，司马朗接过来看了印色。',
    '杜衡一直在门洞里坐着，没有离开，也没有再说什么。',
    '第二名使者到场，要求司马家在随军输粮和赴郡城说明之间答复。',
    '使者走后，司马朗捧着夜哨簿，忽然想起杜衡临走前回头说的那句话——司马家的门，早晚是要开的。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'unfounded_recall' && x.paragraph === 3));

  const planted = rows.slice();
  planted[1] = '杜衡转身出了门洞，上马前回头说：“司马家的门，早晚是要开的。”随后沿官道离开。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(planted), characters: ['司马朗', '杜衡'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'unfounded_recall'));
});

test('n100 成年年龄、入门后外侧站位、木牍折起和过亭制度均须拦截', () => {
  const rows = [
    '杜衡自己侧身挤了进来，站在门洞内掸去袍角的灰。',
    '司马懿站在阴影里，十六岁的身量已经抽开，肩还窄。',
    '杜衡一直没动。他站在门洞外侧的台阶下说话。',
    '司马防把木牍合上，折起来，收进袖中。',
    '司马防说：“从获嘉来要过亭，身上得带着县里的东西；外郡逃难的人，拿不到这样的传。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '司马懿', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 1 && /二十出头/.test(x.message)));
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'prop_material' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));

  const good = [
    '杜衡侧身挤进门洞，站在灯下。',
    '司马懿二十出头，站在司马朗身侧查看门外的马。',
    '杜衡随后退到门洞外侧的台阶下，继续与司马朗说话。',
    '司马防把纸卷合上，折起来，收进袖中。',
    '司马防说：“这一处与我见过的旧样不同，是否逾制，还得取旧样核对。”',
  ];
  const clean = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(good), characters: ['司马朗', '司马防', '司马懿', '杜衡'],
  });
  assert.ok(!clean.issues.some((x) => x.blocking), JSON.stringify(clean.issues.filter((x) => x.blocking)));
});

test('n101 已完成安置、记账和父亲复核不能无新触发重演，杜衡不能回到墙外', () => {
  const rows = [
    '杜衡侧身进来，站在门洞内。',
    '司马朗说：“正门不开，取水粟来，从门洞递出去。”',
    '老苍头说：“今夜的事我逐条写在木牍上。”',
    '司马防从马上下来，进门就问：“夜哨簿呢？”随后翻看并说要取旧样核对。',
    '真使者到场，要求司马家出粟三千石并到郡城说明。',
    '杜衡在门外道了谢。',
    '司马朗又一条一条报，老苍头报一句便落一笔，重新记账。',
    '司马防坐在门楼下，又一页一页翻起夜哨簿。',
    '司马防说：“这卷纸不是官用麻纸。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 5));
  assert.ok(issues.some((x) => x.kind === 'repeat_paragraph' && x.paragraph === 6));
  assert.ok(issues.some((x) => x.kind === 'repeat_entry' && x.paragraph === 7));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 8));
});

test('n102 父亲翻阅夜哨簿木牍不与已收回的绢符传串链，名押定数仍阻断', () => {
  const rows = [
    '杜衡走进前门洞，取出绢符传递给司马朗。',
    '司马朗看完，把符传递还杜衡，杜衡接过去收回袖中。',
    '司马朗把夜哨簿木牍递给老苍头，让他记下人马和符传形制。',
    '司马防回堡，伸手要过夜哨簿，逐行查看。',
    '司马防没接话，把木牍翻过来又看了一遍，才问名押。',
    '司马防说：“我见过的旧传，名押都跟着职事写，什么人押什么字，有定数。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(!issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 4),
    JSON.stringify(issues.filter((x) => x.blocking)));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 5));
});

test('n103 符传不得在正式递还前提前收回，簿册交出后不能无交接再翻', () => {
  const rows = [
    '司马朗接过纸传，仔细查看印色和纸背。',
    '杜衡接回纸卷，先往袖口里送，随后又抽回来。',
    '司马朗继续盘问渡口，随后把纸传卷回原样，递还过去，杜衡接传。',
    '老苍头把木牍捧到灯下，司马防逐行翻看。',
    '司马防把木牍塞给老苍头，转身问杜衡收传的动作。',
    '司马防走到门楼下，就着天光把簿子翻回那一行。',
    '文吏说：“不是征辟的文书，也不是传车，用不着符传。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 1));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '夜哨簿' && x.paragraph === 5));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 6));

  const repaired = rows.slice();
  repaired[1] = '司马懿看见杜衡的手伸到一半，又停在袖口。';
  repaired[5] = '老苍头又把木牍递回司马防手中，司马防就着天光把簿子翻回那一行。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(repaired), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'prop_handoff' && [1, 5].includes(x.paragraph)));
});

test('n104 未归还的符传不能再次由杜衡展开，簿册交出后不能无取回再合', () => {
  const rows = [
    '杜衡把符传递给司马朗，司马朗接过符传细看。',
    '司马朗把符传卷起来，没有递回去。',
    '杜衡在门洞里听完，把手里那卷符传又展了一寸。',
    '杜衡又把符传从袖中取出，展开递过来。',
    '司马朗合上夜哨簿木牍，交给老苍头，让他收好。',
    '司马朗把夜哨簿合上，手指在木牍边缘来回蹭。',
    '司马防说：“凡过关津，验过就押墨记；一年半载，纸角总要起毛。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '符传' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.prop === '夜哨簿' && x.paragraph === 5));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 6));

  const repaired = rows.slice();
  repaired[2] = '杜衡站在门洞里，等司马朗继续问话。';
  repaired[3] = '司马朗把符传递还杜衡，杜衡接过收入袖中。';
  repaired[5] = '老苍头把夜哨簿递回司马朗手中，司马朗把簿子合上。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(repaired), characters: ['司马朗', '司马防', '杜衡', '老苍头'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'prop_handoff' && [2, 3, 5].includes(x.paragraph)));
});

test('n106 私辟与朝廷符传不得互斥，父亲已翻阅的簿册不能又从司马朗手里抽回', () => {
  const rows = [
    '司马朗把夜哨簿递过去，司马防就着天光一页一页翻。',
    '司马防把簿子合上，又打开，指节在簿面上叩了两下。',
    '司马防把夜哨簿从司马朗手里抽回去，往自己袖中一塞。',
    '司马防说：“征辟掾属是私辟，用不着朝廷符传；用了符传，就是奉了事的。奉事的人，骑从有数。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));
});

test('n107 记账回溯不判新使者，西曹职掌和曹名定例及簿册回跳要拦截', () => {
  const rows = [
    '杜衡进入前门洞，递上符传，司马朗看过之后交还。',
    '杜衡离开后，司马朗蘸墨，在夜哨簿上一条一条写：为首者自称司空府从事，符传印色浮新。',
    '司马防说：“司空府西曹掌的是掾属的除授与考课。”',
    '司马防又说：“从事后面跟着曹名，署衔都带职事，分得清清楚楚。”',
    '司马防把夜哨簿递还司马朗，起身走向内墙。',
    '司空府使者到场，呈上文书，要求三日内遣人赴郡城并输粟。',
    '司马防手里还捏着那块夜哨簿，没有立刻接文书。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!issues.some((x) => x.kind === 'identity_conflict' && x.paragraph === 1));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 6));
});

test('n108 纸帛互换、手中未收起又摸出及私辟格式断言要拦截', () => {
  const rows = [
    '杜衡从袖中取出符传，纸色发黄，司马朗接过纸卷验看。',
    '司马朗把符传递还，杜衡接过符传，仍捏在手里。',
    '杜衡退到栅门外，随后又走回来。',
    '杜衡从怀里摸出一件东西，是卷成筒的帛，递了过来。',
    '司马朗接过帛卷，说西曹管的是府中吏员考绩。',
    '司马防说：“司空府私辟掾属，文书上只写辟召，不写职事。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_material' && x.paragraph >= 3));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 5));
});

test('n109 重复收袖和还簿、补造换鞋解释及旧传老化通例要拦截', () => {
  const rows = [
    '司马朗把符传递还，杜衡伸手接了，把符传收回袖中。',
    '司马朗看见封漆侧边有刻痕，又问了一句。',
    '杜衡把符传收回袖里，没有立刻答话。',
    '司马防说：“旧传的印吃进纸里，年月久了会洇开一圈，边角先起毛。你说的这个，是临时压上去的。”',
    '司马防把簿子递还给他，说需要取旧样核对。',
    '司马朗回忆说：“他说马是路上捡的，靴底干净是换过鞋。”',
    '司马防把簿子往司马朗怀里一塞，转身看向堡外。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'unfounded_recall' && x.paragraph === 5));
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 6));

  const lawful = [
    '杜衡解释说：“靴底干净是换过鞋。”',
    '杜衡把符传收回袖中。',
    '司马朗提出再看封漆，杜衡又从袖中取出符传递过来。',
    '司马朗看过之后递还，杜衡接过，把符传收回袖里。',
    '司马朗回忆：“他先前说过靴底干净是换过鞋。”',
  ];
  const replay = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(lawful), characters: ['司马朗', '杜衡'],
  });
  assert.ok(!replay.issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3));
  assert.ok(!replay.issues.some((x) => x.kind === 'unfounded_recall'));
});

test('n112 门槛位置、逾制定论及门吏独立呈簿要正确区分', () => {
  const rows = [
    '杜衡从门外走来，司马朗盯着他跨过门槛的动作，让他在前门洞说话。',
    '司马朗把帛卷递还，杜衡接过并收回布囊。',
    '杜衡站在门洞内，司马朗给他让了半步。',
    '门洞外，杜衡忽然轻轻叹了口气。',
    '司马防翻看旧样后说：“若真是司空府的东西，不该是这么个制法。这叫逾制。”',
    '司马朗从门吏手里取过木牍，双手递上，司马防就着天光翻看夜哨簿。',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'space_continuity' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));
  assert.ok(!issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 5));
});

test('n113 簿册官称不是重复台词，未归还符传不能由杜衡收起', () => {
  const rows = [
    '杜衡说自己是“司空府从事”，随后递上符传。',
    '司马朗接过符传查验，没有立刻递回去，捏在手里继续盘问。',
    '司马朗转身时把符传按在门楼栏杆上，继续与族人说话。',
    '杜衡不再多话，慢慢把手里那卷符传收进袖中，转身离开。',
    '司马朗在夜哨簿上记录：自称司空府从事，官称“司空府从事”，印色新，存疑待核。',
    '司马防说：“司空府征辟掾属，是私辟，用不着朝廷的符传。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 5));
  assert.ok(!issues.some((x) => x.kind === 'repeat_quote' && x.paragraph === 4));
});

test('n114 验看不能重演初次递交，名押随职事和传文留底定制要拦截', () => {
  const rows = [
    '杜衡递上符传，司马朗接过纸卷，纸卷展开一半，看到朱印和名押。',
    '司马朗把纸卷整个展开，问杜衡从哪条路来，亭卒是否验传。',
    '杜衡双手递过来时，司马朗没有马上接，先看他的手，这才伸手接过。',
    '司马防说：“名押该随着职事写，不该只写从事号。”',
    '使者说：“出府时都留了底，昨夜那卷不在底册上。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'prop_handoff' && x.paragraph === 2));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));
});

test('时间与名押：二更后不能把刚到的人记成戌时，印侧名押定制要阻断', () => {
  const rows = [
    '哨兵说：“二更过半，没有动静。”司马朗沿墙查哨。',
    '堡外来了一队流民，杜衡进入门洞递交符传。',
    '司马朗盘问渡口和路线，又命人送水粟。',
    '他在夜哨簿上写道：戌时三刻，堡外来二十余人，持帛传。',
    '司马防回堡看簿，说：“正经的传，印下有司空本人的名押，写在印侧。”',
  ];
  const { issues } = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(rows), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(issues.some((x) => x.kind === 'timeline' && x.paragraph === 3));
  assert.ok(issues.some((x) => x.kind === 'setting_wording' && x.paragraph === 4));

  const earlierRecord = rows.slice();
  earlierRecord[0] = '哨兵说：“初更刚过，没有动静。”司马朗沿墙查哨。';
  const good = segmentWriter.detectChapterContinuityIssues({
    plan: chapterPlan(), body: chapterText(earlierRecord), characters: ['司马朗', '司马防', '杜衡'],
  });
  assert.ok(!good.issues.some((x) => x.kind === 'timeline' && x.paragraph === 3));
});

test('前文装配：道具持有链、最容易被否认的手上动作和时点都要带上', () => {
  const rows = [
    '二更时分，司马朗在门楼上看见官道上来了一队人。',
    '杜衡从袖中取出一卷帛，双手递过来。',
    '司马朗接过帛卷，展开来看，印色浮在帛面上。',
    '他用指腹在印上按了一下，朱砂没怎么沾手。',
    '司马朗问杜衡从哪条路来，亭卒是否验过传。',
    '杜衡答得顺，说河内郡到温县这一段的亭多半空了。',
    '司马朗又问领传的时间，杜衡说也就半月前。',
    '司马朗把帛卷递还过去。',
    '杜衡伸手来接，手指一合就把帛卷收进袖中。',
    '司马朗回到门房，老苍头已把夜哨簿摊在案上。',
    '司马朗蘸墨，把时辰、来人数目和那些话一条一条记下。',
    '老苍头把灯提到门口，说马蹄声是往堡门来的。',
  ];
  const body = rows.join('\n\n');
  const characters = ['司马朗', '杜衡', '老苍头'];
  const propNames = ['帛卷', '夜哨簿'];
  const context = segmentWriter.buildChapterContext({ text: body, characters, propNames });

  assert.ok(context);
  assert.strictEqual(context.total, rows.length);
  assert.strictEqual(context.recentFrom, 7);

  const silk = context.props.find((item) => item.prop === '帛卷');
  assert.ok(silk, '应识别出帛卷的持有链');
  assert.strictEqual(silk.holder, '杜衡');
  assert.strictEqual(silk.no, 9);
  assert.ok(silk.previous && silk.previous.holder === '司马朗');

  const ledger = context.props.find((item) => item.prop === '夜哨簿');
  assert.ok(ledger && ledger.holder === '老苍头' && ledger.no === 10);

  // 第 4 段「用指腹按印」最容易被后文否认，必须留在梗概里。
  assert.ok(context.digest.some((item) => item.no === 4 && /指腹/.test(item.text)));
  assert.deepStrictEqual(context.time, { mark: '二更', no: 1 });

  const block = segmentWriter.contextBlock(context, { includeRaw: true });
  assert.match(block, /更早内容梗概/);
  assert.match(block, /最近原文/);
  assert.match(block, /状态卡/);
  assert.match(block, /帛卷现在在杜衡手里（第9段「收进」）/);
  assert.match(block, /已经写过的动作不许在后文否认/);
});

test('前文装配：没有已写正文时不产出；不给原文时只留梗概与状态卡', () => {
  assert.strictEqual(segmentWriter.buildChapterContext({ text: '', characters: ['司马朗'] }), null);

  const context = segmentWriter.buildChapterContext({
    text: '司马朗把帛卷递还过去。\n\n杜衡把帛卷收进袖中。',
    characters: ['司马朗', '杜衡'],
    propNames: ['帛卷'],
  });
  const block = segmentWriter.contextBlock(context, { includeRaw: false });
  assert.ok(!/最近原文/.test(block));
  assert.match(block, /状态卡/);
  assert.match(block, /帛卷现在在杜衡手里/);
});

/** 能返回 parsed 的假写手：提问轮次要靠 parsed.action 判定。 */
function makeAskRunner(replies) {
  const seen = [];
  let index = 0;
  const run = async (meta) => {
    seen.push(meta);
    const reply = replies[index] ?? replies[replies.length - 1];
    index += 1;
    if (typeof reply === 'string') return { content: reply, finishReason: 'stop' };
    return { content: reply.content || '', parsed: reply.parsed, finishReason: 'stop' };
  };
  run.seen = seen;
  return run;
}

const ASK_REPLY = {
  content: '',
  parsed: {
    action: 'ask',
    questions: [
      {
        question: '章末那位使者此行要司马朗做什么？缺了它这一拍写不实。',
        options: ['征辟入司空府', '随军出征', '到郡城说明情况'],
      },
    ],
  },
};

test('提问归一化：非 ask 不算提问；问题最多三个、空问题丢掉、选项补 id', () => {
  assert.strictEqual(segmentWriter.parseWriterAsk(null), null);
  assert.strictEqual(segmentWriter.parseWriterAsk({ action: 'append', content: '正文' }), null);
  assert.strictEqual(segmentWriter.parseWriterAsk({ action: 'ask', questions: [] }), null);
  assert.strictEqual(
    segmentWriter.parseWriterAsk({ action: 'ask', questions: [{ question: '   ' }] }),
    null,
    '没有问题可问就不算提问'
  );

  const ask = segmentWriter.parseWriterAsk({
    action: 'ask',
    questions: [
      { q: '问题一', options: ['甲', { label: '乙' }, { id: 'X', label: '丙' }, ''] },
      { question: '' },
      { question: '问题三' },
      { question: '问题四' },
    ],
  });
  assert.strictEqual(ask.questions.length, 3, '每章最多三个问题');
  assert.deepStrictEqual(ask.questions.map((item) => item.id), ['Q1', 'Q2', 'Q3']);
  assert.strictEqual(ask.questions[0].question, '问题一');
  assert.deepStrictEqual(
    ask.questions[0].options.map((option) => option.id),
    ['A', 'B', 'X'],
    '选项 id 缺失时按 A/B/C 补齐，空选项丢掉'
  );
  assert.deepStrictEqual(ask.questions[1].options, []);
});

test('写手提问：第一组就问时停下，不写正文、不再往下写', async () => {
  const plan = makePlan(6, 10);
  const runner = makeAskRunner([ASK_REPLY, body('乙', 20)]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.ok(draft.needInfo, '必须把问题交出去');
  assert.strictEqual(draft.needInfo.questions.length, 1);
  assert.strictEqual(draft.needInfo.groupIndex, 0);
  assert.strictEqual(draft.content, '', '提问轮次不交付正文');
  assert.strictEqual(runner.seen.length, 1, '问完就停，不再写后面的组');
  assert.strictEqual(draft.degraded, '', '提问不是降级');
  assert.strictEqual(draft.groups.filter((group) => group.content).length, 0);
});

test('写手提问：第二组才问时同样作废半章，等作者答完重跑', async () => {
  const plan = makePlan(6, 10);
  const runner = makeAskRunner([body('甲', 20), ASK_REPLY, body('丙', 20)]);

  const draft = await segmentWriter.draftInSegments({ plan, runSegment: runner });

  assert.ok(draft.needInfo);
  assert.strictEqual(draft.needInfo.groupIndex, 1);
  assert.strictEqual(draft.content, '', '答案可能推翻前文，半章不保留');
  assert.strictEqual(runner.seen.length, 2, '第三组不该再被调用');
});

test('写手提问：作者已答过（allowAsk=false）时再问不算提问', async () => {
  const plan = makePlan(6, 10);
  const runner = makeAskRunner([ASK_REPLY, body('乙', 20)]);

  const draft = await segmentWriter.draftInSegments({
    plan,
    runSegment: runner,
    allowAsk: false,
  });

  assert.strictEqual(draft.needInfo, undefined);
  assert.strictEqual(draft.degraded, 'empty', '没有正文就按空回复处理');
});

test('写手提问：指令里写清「默认直接写、最多一次、最多三问」，已答过就禁止再问', () => {
  const plan = makePlan(6, 10);
  const groups = segmentWriter.planSegments(plan);
  const open = segmentWriter.buildSegmentInstruction({ plan, group: groups[0], groups });
  assert.match(open, /信息不足时可以提问（每章最多一次）/);
  assert.match(open, /默认直接写/);
  assert.match(open, /1–3 个问题/);

  const closed = segmentWriter.buildSegmentInstruction({
    plan,
    group: groups[0],
    groups,
    allowAsk: false,
  });
  assert.match(closed, /不得提问/);
  assert.ok(!/信息不足时可以提问/.test(closed));
});
