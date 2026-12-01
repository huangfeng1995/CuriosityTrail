'use strict';

/**
 * 节拍规划与覆盖自检测试。
 *
 * 盯住四件事：
 *   1. 节拍表 JSON 结构不合格时必须拒绝，不能把缺代价/缺钩子的表交给写手；
 *   2. 自检报告的 missing 必须以节拍表为准重算，不能照抄模型自相矛盾的列表；
 *   3. 缺拍重写指令要逐条列出缺失拍的关键要素；
 *   4. 规划/自检失败一律返回 null，让路由能降级直写，不把整轮拖挂。
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  validateBeatPlan,
  salvageBeatPlan,
  validateCoverage,
  formatBeatPlan,
  buildRewriteInstruction,
  beatBadge,
  generateBeatPlan,
  checkBeatCoverage,
  checkWordShares,
  PLAN_PROMPT,
  OUTLINE_PLAN_PROMPT,
} = require('../services/agent/beatPlan');

const { buildSegmentInstruction } = require('../services/agent/segmentWriter');

/**
 * 一份合格的四拍节拍表。段落合计 40（全章配额下限，对齐 5000 字长章）。
 */
function makePlan(overrides = {}) {
  return {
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
        cost: '把唯一的信物押在门口',
        delta: { variable: '处境', from: '被挡在庙外', to: '得以进入内殿' },
        infoGain: '庙里供着的不是城隍像，而是一张旧照片',
        paragraphs: 10,
        endHook: '照片上的人穿着现任知县的官服',
      },
      {
        id: 'B2',
        type: '冲突',
        goal: '问出照片来历',
        obstacle: '庙祝闪烁其词',
        cost: '激怒庙祝，被赶出去',
        delta: { variable: '关系', from: '互相试探', to: '彻底翻脸' },
        infoGain: '旧案发生在二十年前，当时知县尚未到任',
        paragraphs: 10,
        endHook: '庙祝说漏了「那年冬天」四个字',
      },
      {
        id: 'B3',
        type: '转折',
        goal: '从旧档里找出那年冬天的记录',
        obstacle: '档案被抽走了关键几页',
        cost: '惊动了管档的主簿',
        delta: { variable: '信息', from: '以为只是一桩旧案', to: '发现有人一直在抹掉它' },
        infoGain: '缺失的几页正好是案发前后三个月',
        paragraphs: 10,
        endHook: '主簿当夜就请了病假',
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
      },
    ],
    ...overrides,
  };
}

/**
 * 自检用例的正文：下面各条 evidence 都真的出现在这段文字里。
 *
 * 证据必须能在正文中找到（validateCoverage 会核对），所以用例不能只给
 * 一句「B1 的正文原句」就断言覆盖——那正是「自证」的老毛病。
 */
const COVERAGE_BODY = [
  '林砚在门槛外站了一会儿，才伸手推门。',
  '老周不答，只说香案后头还有一箱旧档。',
  'B1 的正文原句，写在第一段里。',
  'B2 的正文原句，写在第二段里。',
  'B3 的正文原句，写在第三段里。',
  'B4 的正文原句，写在第四段里。',
  '这是一段明显超过三十个字的证据'.repeat(3) + '。',
].join('\n\n');

/** 六拍功能表：默认覆盖六类，可替换 functions 以测缺类。 */
function sixBeatFunctionPlan(functions = ['opening', 'discussion', 'identity', 'father', 'farewell', 'departure']) {
  const base = makePlan().beats;
  return makePlan({
    beats: [
      ...base,
      { ...base[3], id: 'B5', type: '决定' },
      { ...base[3], id: 'B6', type: '决定' },
    ].map((beat, index) => ({
      ...beat,
      id: `B${index + 1}`,
      function: functions[index],
      functionReason: `第${index + 1}拍：${beat.goal}，有人在场且处境发生变化`,
    })),
  });
}

test('合格节拍表通过校验并归一化', () => {
  const result = validateBeatPlan(makePlan());

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.errors.length, 0);
  assert.strictEqual(result.plan.beats.length, 4);
  assert.strictEqual(result.plan.totalParagraphs, 40);
  assert.deepStrictEqual(result.plan.beats[0].delta, {
    variable: '处境',
    from: '被挡在庙外',
    to: '得以进入内殿',
  });
});

test('节拍数越界、缺字段、缺 endHook、段数越界都会被拒绝', () => {
  const cases = [
    ['拍数太少', makePlan({ beats: makePlan().beats.slice(0, 3) }), /节拍数必须在 4–8/],
    [
      '缺 endHook',
      makePlan({
        beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, endHook: '' } : b)),
      }),
      /endHook 不能为空/,
    ],
    [
      '全章段数太少',
      makePlan({ beats: makePlan().beats.map((b) => ({ ...b, paragraphs: 1 })) }),
      /全章段落数必须在 20–80/,
    ],
    [
      '单拍段落少于 3',
      makePlan({
        beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, paragraphs: 2 } : b)),
      }),
      /paragraphs 必须是 3–12/,
    ],
    [
      '单拍段落多于 12',
      makePlan({
        beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, paragraphs: 13 } : b)),
      }),
      /paragraphs 必须是 3–12/,
    ],
    [
      'infoGain 太短',
      makePlan({ beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, infoGain: '很短' } : b)) }),
      /infoGain 至少 8 个字/,
    ],
    [
      'delta 前后相同',
      makePlan({
        beats: makePlan().beats.map((b, i) =>
          i === 0 ? { ...b, delta: { ...b.delta, to: b.delta.from } } : b
        ),
      }),
      /delta.from 与 to 不能相同/,
    ],
    [
      'mainType 不在节拍里',
      makePlan({ mainType: '过渡' }),
      /mainType 必须与某一个节拍的 type 相同/,
    ],
    ['空钩子', makePlan({ hook: '欲知后事如何，且听下回分解' }), /空钩/],
  ];

  for (const [name, candidate, pattern] of cases) {
    const result = validateBeatPlan(candidate);
    assert.strictEqual(result.ok, false, `${name} 应当被拒绝`);
    assert.match(result.errors.join('；'), pattern, `${name} 的错误信息应能定位原因`);
  }
});

test('非 JSON / 非对象输入直接拒绝', () => {
  for (const input of ['这不是 JSON', '[]', null, 42]) {
    const result = validateBeatPlan(input);
    assert.strictEqual(result.ok, false);
    assert.ok(result.errors.length > 0);
  }
});

test('自检：模型漏报的拍要按节拍表补回 missing，并保留 30 字以内的证据', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: '林砚在门槛外站了一会儿，才伸手推门' },
        { id: 'B2', evidence: '老周不答，只说香案后头还有一箱旧档' },
      ],
      missing: ['B4'],
      weak: [],
      hookPresent: true,
      chapterGoalMet: false,
    },
    plan,
    COVERAGE_BODY
  );

  assert.ok(coverage, '合法自检结果应当返回报告');
  assert.deepStrictEqual(coverage.covered, ['B1', 'B2']);
  assert.deepStrictEqual(coverage.missing, ['B3', 'B4'], 'B3 没被提到，必须按节拍表判为缺失');
  assert.deepStrictEqual(coverage.evidence, [
    { id: 'B1', evidence: '林砚在门槛外站了一会儿，才伸手推门' },
    { id: 'B2', evidence: '老周不答，只说香案后头还有一箱旧档' },
  ]);
  assert.strictEqual(coverage.hookPresent, true);
  assert.strictEqual(coverage.chapterGoalMet, false);
});

test('章末自检：末段只重复前文意象不算钩子，即使模型说 hookPresent', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const body = [
    '林砚在门槛外站了一会儿，才伸手推门。',
    '老周不答，只说香案后头还有一箱旧档。',
    '庙檐下的雪压着灯笼，风一过就簌簌落下一层白。',
    '庙檐下的雪压着灯笼，风一过就簌簌落下一层白。',
  ].join('\n\n');

  const coverage = validateCoverage(
    { covered: [], missing: [], weak: [], hookPresent: true },
    plan,
    body
  );

  assert.strictEqual(coverage.hookPresent, false, '重复意象没有新信息，不能算合格钩子');
  assert.strictEqual(coverage.ending.repeatedImagery, true);
  assert.ok(coverage.ending.repeatedWith >= 0, '必须指出与第几段重复');
  assert.strictEqual(coverage.ending.passed, false);
});

test('章末自检：带来未决决定且不重复意象，才算合格收束', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const body = [
    '庙檐下的雪压着灯笼，风一过就簌簌落下一层白。',
    '老周把门关上，说旧档只剩半箱。',
    '林砚没有立刻走，他决定第二天带着照片去县衙后门等那个人。',
  ].join('\n\n');

  const coverage = validateCoverage(
    {
      covered: [],
      missing: [],
      weak: [],
      ending: { newInfo: false, unresolvedDecision: true, repeatedImagery: false },
    },
    plan,
    body
  );

  assert.strictEqual(coverage.hookPresent, true);
  assert.deepStrictEqual(coverage.ending, {
    newInfo: false,
    unresolvedDecision: true,
    repeatedImagery: false,
    repeatedWith: -1,
    passed: true,
  });
});

test('自检：没有证据的 covered 不算覆盖，证据超长会被截到 30 字', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: '' },
        { id: 'B2', evidence: '这是一段明显超过三十个字的证据'.repeat(3) },
        'B3',
      ],
      missing: [],
      weak: [],
    },
    plan,
    COVERAGE_BODY
  );

  assert.ok(coverage);
  assert.deepStrictEqual(coverage.covered, ['B2']);
  assert.deepStrictEqual(coverage.missing, ['B1', 'B3', 'B4'], '没证据的拍要落回 missing');
  assert.strictEqual(Array.from(coverage.evidence[0].evidence).length, 30, '证据必须截到 30 字');
});

test('自检：covered 与 missing 自相矛盾时以 covered 为准', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: 'B1 的正文原句' },
        { id: 'B2', evidence: 'B2 的正文原句' },
        { id: 'B3', evidence: 'B3 的正文原句' },
        { id: 'B4', evidence: 'B4 的正文原句' },
      ],
      missing: ['B2'],
      weak: [],
    },
    plan,
    COVERAGE_BODY
  );

  assert.deepStrictEqual(coverage.missing, [], '已判 covered 的拍不能同时算缺失');
});

test('自检：weak 的拍既不算覆盖也不算缺失', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: 'B1 的正文原句' },
        { id: 'B2', evidence: 'B2 的正文原句' },
      ],
      missing: [],
      weak: [{ id: 'B3', reason: '只有事件，没有写出信息变化' }],
    },
    plan,
    COVERAGE_BODY
  );

  assert.deepStrictEqual(coverage.covered, ['B1', 'B2']);
  assert.deepStrictEqual(coverage.missing, ['B4']);
  assert.deepStrictEqual(coverage.weak, [{ id: 'B3', reason: '只有事件，没有写出信息变化' }]);
});

test('自检：编造的 id 与坏输入一律忽略', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: 'B1 的正文原句' },
        { id: 'B9', evidence: '不存在的拍' },
      ],
      weak: [{ id: 'B9' }],
    },
    plan,
    COVERAGE_BODY
  );
  assert.ok(coverage);
  assert.ok(!coverage.covered.includes('B9'), '不存在的 id 不能混进报告');
  assert.ok(!coverage.missing.includes('B9'));

  assert.strictEqual(validateCoverage('不是 JSON', plan, COVERAGE_BODY), null);
  assert.strictEqual(validateCoverage({ covered: [] }, null, COVERAGE_BODY), null);
});

test('自检：证据在正文里找不到时不算覆盖（模型编原句也挡得住）', () => {
  const plan = validateBeatPlan(makePlan()).plan;

  // 模型声称 B1 覆盖了，并给出一句「证据」；但这句在正文里根本不存在。
  const coverage = validateCoverage(
    {
      covered: [
        { id: 'B1', evidence: '林砚在门槛外站了一会儿，才伸手推门' },
        { id: 'B2', evidence: '老周不答，只说香案后头还有一箱旧档' },
      ],
      missing: [],
      weak: [],
    },
    plan,
    '正文里只有庙门半掩，没有模型声称的那两句话。'
  );

  assert.deepStrictEqual(coverage.covered, [], '编造的证据不能算覆盖');
  assert.deepStrictEqual(coverage.missing, ['B1', 'B2', 'B3', 'B4'], '未覆盖的拍要落回 missing');
});

test('自检：正文与证据只差空白时仍算覆盖', () => {
  const plan = validateBeatPlan(makePlan()).plan;

  const coverage = validateCoverage(
    {
      covered: [{ id: 'B1', evidence: '林砚在门槛外站了一会儿， 才伸手推门' }],
      missing: [],
      weak: [],
    },
    plan,
    '林砚在门槛外站了一会儿，\n才伸手推门。'
  );

  assert.deepStrictEqual(coverage.covered, ['B1'], '换行/多空格不该把真证据判丢');
});

test('自检报告带上 avoidRepeat 与重演违规，交付时能看出它被用过', () => {
  const plan = validateBeatPlan(
    makePlan({ avoidRepeat: ['主角在城门口被拦下', '老周交出旧档'] })
  ).plan;

  const coverage = validateCoverage(
    {
      covered: [{ id: 'B1', evidence: 'B1 的正文原句' }],
      missing: ['B2', 'B3', 'B4'],
      weak: [],
      repeatViolations: ['主角又在城门口被拦下'],
    },
    plan,
    COVERAGE_BODY
  );

  assert.deepStrictEqual(coverage.avoidRepeat, ['主角在城门口被拦下', '老周交出旧档']);
  assert.deepStrictEqual(coverage.repeatViolations, ['主角又在城门口被拦下']);
});

test('avoidRepeat 会写进分组起稿指令（写手真的能看到）', () => {
  const plan = validateBeatPlan(
    makePlan({ avoidRepeat: ['主角在城门口被拦下'] })
  ).plan;
  const group = {
    index: 0,
    isLast: false,
    beatIds: ['B1', 'B2'],
    beats: plan.beats.slice(0, 2),
    targetChars: 2400,
    targetParagraphs: 24,
  };

  const instruction = buildSegmentInstruction({ plan, group, groups: [group] });

  assert.match(instruction, /本章不要重复的旧事件/, '要有独立的硬约束小节');
  assert.match(instruction, /主角在城门口被拦下/, '具体旧事件要列出来');
});

test('规划提示词的段数区间与校验器一致（全章 20–80）', () => {
  assert.match(PLAN_PROMPT, /每拍 3–12 段/, '单拍区间要写清楚');
  assert.match(PLAN_PROMPT, /全章合计必须落在 20–80 段之间/, '总区间必须与校验器同口径');

  // 校验器真的按 20–80 卡：8 拍 × 12 段 = 96 段要判废。
  const tooMany = makePlan();
  tooMany.beats = Array.from({ length: 8 }, (_, i) => ({
    ...tooMany.beats[i % tooMany.beats.length],
    id: `B${i + 1}`,
    paragraphs: 12,
  }));
  const result = validateBeatPlan(tooMany);
  assert.ok(result.errors.some((e) => /全章段落数必须在 20–80 之间/.test(e)), '超上限要被校验器挡下');
});

test('重写指令逐条列出缺失拍的要素，并要求重写全文', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const coverage = {
    covered: ['B1', 'B2', 'B3'],
    missing: ['B4'],
    weak: [],
    hookPresent: false,
    chapterGoalMet: true,
  };

  const instruction = buildRewriteInstruction(plan, coverage);

  assert.match(instruction, /缺失：B4/);
  assert.match(instruction, /B4/);
  assert.match(instruction, /确认照片上的人是谁/, '要说明缺拍的目标');
  assert.match(instruction, /照片已被人提前取走/, '要说明缺拍的阻碍');
  assert.match(instruction, /只想查清线索/, '要说明变量起点');
  assert.match(instruction, /把这桩旧案翻到底/, '要说明变量终点');
  assert.match(instruction, /重写全文/, '要求整篇重写，不让模型局部拼接');
});

test('formatBeatPlan 输出硬约束标题与节拍表 JSON', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  const block = formatBeatPlan(plan);

  assert.match(block, /## 本章节拍表（硬约束，必须覆盖）/);
  assert.match(block, /正文里不要写节拍编号/);
  assert.ok(block.includes('"chapterGoal"'), '节拍表要以 JSON 形式交给写手');
  assert.ok(block.includes('"B4"'));
  assert.strictEqual(formatBeatPlan(null), '');
});

test('编排徽标只在真正有问题时出现', () => {
  assert.strictEqual(beatBadge({ coverage: null, checkError: 'timeout' }), '【编排自检：未自检】');
  assert.strictEqual(beatBadge({ coverage: null, truncated: true }), '【编排自检：未自检（截断）】');
  assert.strictEqual(
    beatBadge({ coverage: null, checkError: 'time_budget' }),
    '【编排自检：未自检（时间不足）】'
  );
  assert.strictEqual(
    beatBadge({ coverage: null, checkError: 'recheck' }),
    '【编排自检：已重写，复核未完成】',
    '复核失败时不能拿重写前的旧报告冒充当前结论'
  );
  assert.strictEqual(
    beatBadge({ coverage: { missing: [] }, rewrote: true }),
    '',
    '覆盖齐全时不打扰作者'
  );
  assert.strictEqual(
    beatBadge({ coverage: { missing: ['B4'] } }),
    '【编排自检：缺 B4】'
  );
  assert.strictEqual(
    beatBadge({ coverage: { missing: ['B4'] }, rewrote: true }),
    '【编排自检：重写后仍缺 B4】'
  );
  assert.strictEqual(
    beatBadge({ coverage: { missing: ['B4'] }, rewriteFailed: true }),
    '【编排自检：重写失败，保留第一版；缺 B4】'
  );
});

// ---------------------------------------------------------------------------
// provider 调用：失败必须降级为 null，不能抛给路由
// ---------------------------------------------------------------------------

test('规划：第一次不合格时带错误清单重试，第二次合格即返回', async () => {
  const queue = [
    { content: '{"beats":[]}' },
    { content: JSON.stringify(makePlan()) },
  ];
  const calls = [];
  const provider = {
    async chat(options) {
      calls.push(options);
      const next = queue.shift();
      return { content: next.content, finishReason: 'stop' };
    },
  };

  const out = await generateBeatPlan({
    provider,
    systemPrompt: '写手上下文',
    instruction: '写第一章',
  });

  assert.ok(out.plan, '第二次合格时应当拿到节拍表');
  assert.strictEqual(calls.length, 2, '不合格才重试，且最多两次');
  assert.deepStrictEqual(calls[0].jsonOutput, true);
  assert.strictEqual(calls[0].maxTokens, 3600, '规划预算须容得下具名清单，2600 会截断');
  assert.match(String(calls[0].messages[1].content), /写第一章/);
  assert.match(
    String(calls[1].messages[1].content),
    /不合格/,
    '第二次要把上一次的错误告诉模型'
  );
  assert.ok(
    String(calls[1].messages[1].content).includes('{"beats":[]}'),
    '第二次要把上一版输出带上，模型才能就地修而不是盲写重来'
  );
  assert.match(String(calls[1].messages[1].content), /不要省略任何一拍/);
});

test('规划：两次都不合格时返回 invalid 而不是抛错', async () => {
  const provider = {
    async chat() {
      return { content: '{"beats":[]}', finishReason: 'stop' };
    },
  };

  const out = await generateBeatPlan({
    provider,
    systemPrompt: '上下文',
    instruction: '写第一章',
  });

  assert.strictEqual(out.plan, null);
  assert.strictEqual(out.reason, 'invalid');
  assert.ok(out.errors.length > 0);
});

test('规划：超时/取消返回 timeout，上游报错返回 error', async () => {
  const timeoutProvider = {
    async chat() {
      const err = new Error('超时');
      err.code = 'AI_TIMEOUT';
      throw err;
    },
  };
  const out = await generateBeatPlan({
    provider: timeoutProvider,
    systemPrompt: '上下文',
    instruction: '写第一章',
  });
  assert.strictEqual(out.plan, null);
  assert.strictEqual(out.reason, 'timeout');

  const brokenProvider = {
    async chat() {
      throw new Error('上游挂了');
    },
  };
  const out2 = await generateBeatPlan({
    provider: brokenProvider,
    systemPrompt: '上下文',
    instruction: '写第一章',
  });
  assert.strictEqual(out2.plan, null);
  assert.strictEqual(out2.reason, 'error');
});

test('规划：信号已取消时不再发起请求', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;
  const provider = {
    async chat() {
      called = true;
      return { content: '{}' };
    },
  };

  const out = await generateBeatPlan({
    provider,
    systemPrompt: '上下文',
    instruction: '写第一章',
    options: { signal: controller.signal },
  });

  assert.strictEqual(called, false);
  assert.strictEqual(out.reason, 'timeout');
});

test('篇幅配比：模型没给 wordShare 时按段落权重折算，合计 100', () => {
  const result = validateBeatPlan(makePlan());
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.plan.beats.map((b) => b.wordShare), [25, 25, 25, 25]);
});

test('篇幅配比：模型给齐且合计接近 100 时保留原目标', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      wordShare: [10, 14, 30, 46][index],
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.plan.beats.map((b) => b.wordShare), [10, 14, 30, 46]);
});

test('篇幅配比：按范文六段功能套用目标份额，识别不出的拍保留原份额', () => {
  const goals = [
    '杨平在雪地山中打猎，放走母鹿',
    '两人下山回城，途中议论河内形势',
    '杨平回城到家，交代身世与寄养旧事',
    '父亲持符传突然到司马府',
    '在门前告别，司马防托付给杨俊',
    '杨平启程，登车离开温县',
  ];
  const functions = ['opening', 'discussion', 'identity', 'father', 'farewell', 'departure'];
  const base = makePlan().beats;
  const plan = makePlan({
    beats: [
      ...base.map((beat, index) => ({
        ...beat,
        goal: goals[index],
        function: functions[index],
        functionReason: `第${index + 1}拍：有人在场并发生了对应事件，处境改变`,
      })),
      { ...base[3], id: 'B5', type: '决定', goal: goals[4], function: 'farewell' },
      { ...base[3], id: 'B6', type: '决定', goal: goals[5], function: 'departure' },
    ],
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.plan.shareMissing, []);
  assert.deepStrictEqual(result.plan.functionMissing, []);
  assert.deepStrictEqual(
    result.plan.beats.map((b) => [b.id, b.shareRole, b.wordShare]),
    [
      ['B1', 'opening', 9],
      ['B2', 'discussion', 25.2],
      ['B3', 'identity', 16.2],
      ['B4', 'father', 24.6],
      ['B5', 'farewell', 18.4],
      ['B6', 'departure', 6.7],
    ]
  );
});

test('功能拍：六类缺一记 functionMissing，但不判计划作废（留给路由重排）', () => {
  const functions = ['opening', 'discussion', 'identity', 'father', 'farewell', ''];
  const plan = sixBeatFunctionPlan(functions);
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true, '缺功能拍不能直接把计划作废，否则会掉进整章直写');
  assert.deepStrictEqual(result.plan.functionMissing, ['departure']);
  assert.ok(result.plan.functionReasonMissing.includes('B6:未分类'));
});

test('功能拍：分类只看显式 function，不按 goal 关键词猜', () => {
  // B1 的 goal 含「雪地/猎鹿/启程」等旧规则会误判成 departure 的词，但 function=opening。
  const plan = sixBeatFunctionPlan();
  plan.beats[0].goal = '雪地里猎鹿，随后启程回城';
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.plan.beats[0].shareRole, 'opening');
  assert.strictEqual(result.plan.beats[0].wordShare, 9);
  assert.deepStrictEqual(result.plan.functionMissing, []);
});

test('篇幅配比：按 function 给出目标字数，wordShares 输出实值区间与命中', () => {
  const plan = sixBeatFunctionPlan();
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    result.plan.beats.map((b) => b.wordShare),
    [9, 25.2, 16.2, 24.6, 18.4, 6.7]
  );
  // targetChars 是纯汉字：范文实测纯汉字 4433（countWords 5047）。
  assert.deepStrictEqual(
    result.plan.beats.map((b) => b.targetChars),
    [399, 1117, 718, 1091, 816, 297]
  );

  // 按计划段数写等长段落，实际份额应落在目标 ±5pp 内。
  const rows = result.plan.beats.flatMap((beat) =>
    Array.from({ length: beat.paragraphs }, () => '雪'.repeat(100))
  );
  const shares = checkWordShares(result.plan, rows.join('\n\n'));
  assert.strictEqual(shares.applicable, true);
  assert.strictEqual(shares.beats.length, 6);
  for (const row of shares.beats) {
    assert.ok(Array.isArray(row.range), `${row.id} 必须有目标区间`);
    assert.strictEqual(typeof row.share, 'number');
    assert.strictEqual(typeof row.hit, 'boolean');
  }
  const identity = shares.roleShares.find((row) => row.function === 'identity');
  assert.deepStrictEqual(identity.range.map((v) => Math.round(v * 10) / 10), [11.2, 21.2]);
  assert.ok(identity.share >= 11.2, `identity 实际 ${identity.share}% 应 ≥11.2%`);
  assert.strictEqual(identity.hit, true);
  const farewell = shares.roleShares.find((row) => row.function === 'farewell');
  assert.deepStrictEqual(farewell.range.map((v) => Math.round(v * 10) / 10), [13.4, 23.4]);
  assert.ok(farewell.share >= 13.4, `farewell 实际 ${farewell.share}% 应 ≥13.4%`);
});

test('R4：结构不合格时不返回 null，按最接近合法的版本交付', async () => {
  const provider = {
    async chat() {
      return {
        content: JSON.stringify({
          chapterGoal: '章目标',
          protagonistIntent: '意图',
          obstacle: '阻碍',
          cost: '代价',
          hook: '钩子',
          mainType: '过渡',
          beats: [
            {
              id: 'B1',
              type: '不存在的类型',
              goal: '目标',
              obstacle: '阻碍',
              cost: '代价',
              delta: { variable: '处境', from: '甲', to: '乙' },
              infoGain: '信息增量足够长',
              paragraphs: 99,
              endHook: '钩子',
            },
          ],
        }),
        finishReason: 'stop',
      };
    },
  };
  const out = await generateBeatPlan({ provider, systemPrompt: '上下文', instruction: '写第一章' });
  assert.ok(out.plan, '可解析但不合格的节拍表应修复后交付');
  assert.strictEqual(out.reason, 'salvaged');
  assert.strictEqual(out.plan.salvaged, true);
  assert.strictEqual(out.plan.beats[0].paragraphs, 12, '段数夹到 3–12');
  assert.strictEqual(out.plan.beats[0].type, '过渡', '非法 type 回落为过渡');
  assert.ok(out.errors.length > 0);
});

test('篇幅配比：同类功能有多拍时按段数分摊该功能总份额', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      goal: index === 2 || index === 3 ? '回城交代身世' : beat.goal,
      function: index === 2 || index === 3 ? 'identity' : '',
      paragraphs: index === 2 ? 6 : index === 3 ? 4 : beat.paragraphs,
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  const identity = result.plan.beats.filter((b) => b.shareRole === 'identity');
  assert.deepStrictEqual(identity.map((b) => b.wordShare), [9.7, 6.5]);
  assert.ok(
    result.plan.shareMissing.includes('father') || result.plan.shareMissing.includes('opening'),
    '未覆盖的功能要记在 shareMissing 里，不能静默'
  );
});

test('计划校验拒绝：回城/身世并进过渡拍且份额低于 16%', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      wordShare: [30, 30, 10, 30][index],
      ...(index === 2 ? { type: '过渡', goal: '回城路上顺带交代身世' } : {}),
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes('把身世（寄养/年龄/籍贯/旧事）并进了过渡拍')),
    `应拒绝合并身世，实际：${result.errors.join('；')}`
  );
});

test('计划校验放行：回城路上的途中议论拍不算身世合并', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      wordShare: [10, 14, 30, 46][index],
      ...(index === 1 ? { type: '过渡', goal: '两人下山回城，途中议论河内形势' } : {}),
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true, `途中议论拍不应被误判，实际：${result.errors.join('；')}`);
});

test('计划校验拒绝：两拍都写完整交付', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => {
      if (index === 2) return { ...beat, goal: '在门前把杨平交给杨俊' };
      if (index === 3) return { ...beat, infoGain: '司马防把杨平交给杨俊，话说完就上车' };
      return beat;
    }),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, false);
  assert.ok(
    result.errors.some((error) => error.includes('两拍都写了完整交付')),
    `应拒绝重复交付，实际：${result.errors.join('；')}`
  );
});

test('篇幅配比自检：正文纯汉字份额超出 ±5pp 的拍被列出', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  // 这组用例只验证份额计算，不验证六段功能是否排齐。
  plan.shareMissing = [];
  const body = [
    '甲乙丙丁戊己庚辛壬癸',
    '子丑寅卯辰巳午未申酉',
    '一二三四五六七八九十'.repeat(5),
    '天地玄黄宇宙洪荒日月盈昃'.repeat(3),
  ].join('\n\n');

  const shares = checkWordShares(plan, body);
  assert.strictEqual(shares.applicable, true);
  assert.strictEqual(shares.total, 10 + 10 + 50 + 36);
  assert.deepStrictEqual(
    shares.beats.map((row) => row.share),
    [9.4, 9.4, 47.2, 34]
  );
  assert.ok(shares.outOfRange.includes('B1'));
  assert.ok(shares.outOfRange.includes('B3'));
  assert.ok(shares.outOfRange.includes('B4'));
});

test('篇幅配比自检：缺功能拍时不拿绝对配比逐拍判越界，只报缺哪类拍', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  // 本章没有「回城/身世」功能拍：目标份额合计不到 100，
  // 此时逐拍越界没有可比性，只能报告结构缺拍。
  plan.shareMissing = ['identity'];
  const body = ['甲乙丙丁戊己庚辛壬癸', '子丑寅卯辰巳午未申酉'].join('\n\n');

  const shares = checkWordShares(plan, body);
  assert.strictEqual(shares.applicable, false);
  assert.strictEqual(shares.reason, 'share_missing');
  assert.deepStrictEqual(shares.shareMissing, ['identity']);
  assert.deepStrictEqual(shares.outOfRange, [], '缺功能拍时不能把每一拍都判成越界');
});

test('自检：超时返回 null 与 timeout，正文留空不发起请求', async () => {
  const plan = validateBeatPlan(makePlan()).plan;

  const timeoutProvider = {
    async chat() {
      const err = new Error('超时');
      err.code = 'AI_TIMEOUT';
      throw err;
    },
  };
  const out = await checkBeatCoverage({
    provider: timeoutProvider,
    plan,
    body: '一段正文',
  });
  assert.strictEqual(out.coverage, null);
  assert.strictEqual(out.reason, 'timeout');

  let called = false;
  const provider = {
    async chat() {
      called = true;
      return { content: '{}' };
    },
  };
  const empty = await checkBeatCoverage({ provider, plan, body: '   ' });
  assert.strictEqual(empty.coverage, null);
  assert.strictEqual(empty.reason, 'no_body');
  assert.strictEqual(called, false);
});

test('规划提示词：明确 function 语义与 paragraphs/wordShare/targetChars 的关系', () => {
  assert.match(PLAN_PROMPT, /function 只能取以下六类/);
  assert.match(PLAN_PROMPT, /opening|discussion|identity|father|farewell|departure/);
  assert.match(PLAN_PROMPT, /不许按关键词猜/);
  assert.match(PLAN_PROMPT, /paragraphs 是这一拍的段落数，硬上限 12/);
  assert.match(PLAN_PROMPT, /targetChars 与 wordShare 要能对上/);
});

// ---------------------------------------------------------------------------
// P1：有本章大纲时按大纲拆拍，六类功能只做无大纲兜底
// ---------------------------------------------------------------------------

const OUTLINE_GROUND = {
  outline: '陈默在测评室遇到老周，小林在走廊等他，最后陈默签了确认单离开。',
  instruction: '按本章大纲写这一章',
  characters: [{ name: '陈默', aliases: '阿默' }],
  settings: [{ name: '测评室' }],
  materials: [{ title: '明代酒楼陈设' }],
};

/** 四拍大纲计划：function 是自由标签，不落六类。 */
function makeOutlinePlan(overrides = {}) {
  const plan = makePlan();
  plan.beats = plan.beats.map((beat, index) => ({
    ...beat,
    function: ['入场', '试探', '冲突', '决定'][index],
    entities: [['陈默', '测评室'], ['老周'], ['小林'], ['确认单']][index],
    wordShare: 25,
    turn: `第 ${index + 1} 拍的转折`,
  }));
  return { ...plan, ...overrides };
}

test('大纲模式：4 拍自由 function 通过，不套六类，也不改大纲的份额', () => {
  const plan = makeOutlinePlan();
  const check = validateBeatPlan(plan, { mode: 'outline', ground: OUTLINE_GROUND });

  assert.strictEqual(check.ok, true, check.errors.join('；'));
  assert.strictEqual(check.plan.planMode, 'outline');
  assert.deepStrictEqual(check.plan.functionMissing, [], '大纲模式不要求六类功能');
  assert.deepStrictEqual(check.plan.functionReasonMissing, []);
  assert.deepStrictEqual(
    check.plan.beats.map((beat) => beat.function),
    ['入场', '试探', '冲突', '决定'],
    'function 作为自由标签原样保留'
  );
  assert.deepStrictEqual(
    check.plan.beats.map((beat) => beat.wordShare),
    [25, 25, 25, 25],
    '不再被范文份额覆盖'
  );
});

test('大纲模式：拍里出现无出处的人名/道具时拒绝该计划', () => {
  const plan = makeOutlinePlan();
  plan.beats[1].entities = ['老周', '父亲', '技校证明'];

  const check = validateBeatPlan(plan, { mode: 'outline', ground: OUTLINE_GROUND });

  assert.strictEqual(check.ok, false);
  const joined = check.errors.join('；');
  assert.match(joined, /父亲/);
  assert.match(joined, /技校证明/);
  assert.match(joined, /找不到出处/);
});

test('大纲模式：别名、设定名、素材标题都可以作为出处', () => {
  const plan = makeOutlinePlan();
  plan.beats[0].entities = ['阿默', '测评室'];
  plan.beats[1].entities = ['明代酒楼陈设'];

  const check = validateBeatPlan(plan, { mode: 'outline', ground: OUTLINE_GROUND });
  assert.strictEqual(check.ok, true, check.errors.join('；'));
});

test('大纲模式：人物卡身份/弱点/目标也是实体出处', () => {
  const ground = {
    ...OUTLINE_GROUND,
    characters: [
      {
        name: '陈默',
        aliases: '阿默',
        identity: '随身带着父亲留下的犀角弓',
        weakness: '惧水',
        goal: '查清旧案',
      },
    ],
  };
  const plan = makeOutlinePlan();
  plan.beats[0].entities = ['犀角弓', '惧水', '查清旧案'];
  const check = validateBeatPlan(plan, { mode: 'outline', ground });
  assert.strictEqual(check.ok, true, check.errors.join('；'));

  const outside = makeOutlinePlan();
  outside.beats[0].entities = ['王警官'];
  assert.strictEqual(
    validateBeatPlan(outside, { mode: 'outline', ground }).ok,
    false,
    '卡外的新人名仍必须被拒'
  );
});

test('大纲模式：上一章结尾原文也是实体出处', () => {
  const ground = {
    ...OUTLINE_GROUND,
    previousChapter: '司马防在车前把弓交回陈默手里，说别把仁心丢在路上。',
  };
  const plan = makeOutlinePlan();
  plan.beats[0].entities = ['弓'];
  const check = validateBeatPlan(plan, { mode: 'outline', ground });
  assert.strictEqual(check.ok, true, check.errors.join('；'));
});

test('大纲模式：brief 非 inferred 条目是实体出处，inferred 条目不给自己当出处', () => {
  const ground = {
    ...OUTLINE_GROUND,
    brief: {
      items: [
        { kind: 'mustPresent', text: '陈默向门吏递上名刺与征辟文书', keywords: ['门吏'], inferred: false },
      ],
    },
  };
  const plan = makeOutlinePlan();
  plan.beats[0].entities = ['名刺', '征辟文书', '门吏'];
  const check = validateBeatPlan(plan, { mode: 'outline', ground });
  assert.strictEqual(check.ok, true, check.errors.join('；'));

  const inferredGround = {
    ...OUTLINE_GROUND,
    brief: {
      items: [
        { kind: 'mustPresent', text: '有人送来王警官的密信', keywords: ['密信'], inferred: true },
      ],
    },
  };
  const inferredPlan = makeOutlinePlan();
  inferredPlan.beats[0].entities = ['密信'];
  assert.strictEqual(
    validateBeatPlan(inferredPlan, { mode: 'outline', ground: inferredGround }).ok,
    false,
    'inferred=true 的 brief 条目是模型推断，不能作为出处'
  );
});

test('大纲模式：情节卡标题与备注也是实体出处，卡外的仍被拒', () => {
  const ground = {
    ...OUTLINE_GROUND,
    plotCards: [
      {
        id: 'pc-1',
        title: '档案室的第三份验尸报告',
        content: '陈默用老周给的钥匙打开档案柜，发现报告末页被撕走。',
        kind: 'plot',
        status: 'todo',
      },
    ],
  };

  const withCardEntities = makeOutlinePlan();
  withCardEntities.beats[0].entities = ['验尸报告', '钥匙'];
  const ok = validateBeatPlan(withCardEntities, { mode: 'outline', ground });
  assert.strictEqual(ok.ok, true, ok.errors.join('；'));

  const withOutsideEntity = makeOutlinePlan();
  withOutsideEntity.beats[0].entities = ['王警官'];
  const rejected = validateBeatPlan(withOutsideEntity, { mode: 'outline', ground });
  assert.strictEqual(rejected.ok, false);
  assert.match(rejected.errors.join('；'), /王警官/);
  assert.match(rejected.errors.join('；'), /找不到出处/);
});

test('大纲模式：规划提示词列出情节卡节点，卡外实体仍触发重排', async () => {
  const calls = [];
  const provider = {
    async chat(options) {
      calls.push(options);
      return { content: JSON.stringify(makeOutlinePlan()) };
    },
  };
  const ground = {
    ...OUTLINE_GROUND,
    plotCards: [
      {
        title: '档案室的第三份验尸报告',
        content: '陈默用老周给的钥匙打开档案柜。',
        kind: 'plot',
        status: 'doing',
      },
      {
        title: '周父当年在河内做过县吏',
        content: '到第九章才收的伏笔。',
        kind: 'foreshadow',
        status: 'done',
      },
    ],
  };

  await generateBeatPlan({
    provider,
    systemPrompt: '## 作品上下文',
    instruction: '按本章大纲写这一章',
    planMode: 'outline',
    ground,
    options: {},
  });

  const system = calls[0].messages[0].content;
  assert.match(system, /本章情节卡（「待写\/进行中」是本章要排进拍表的事件来源/);
  assert.match(system, /\[情节\] 档案室的第三份验尸报告（进行中：本章要写出）/);
  assert.match(system, /\[伏笔\] 周父当年在河内做过县吏（已完成：只承接，不重演）/);
  assert.match(system, /清单、大纲与情节卡之外的人名、物名、关键道具一律不得出现/);
});

test('大纲模式：重排后仍带无出处实体时，salvage 拒绝该拍；不足 4 拍则放弃计划', () => {
  const five = makeOutlinePlan();
  five.beats = [
    ...five.beats,
    { ...five.beats[3], id: 'B5', function: '收束', entities: ['新来的主任'], wordShare: 20 },
  ];

  const kept = salvageBeatPlan(five, { mode: 'outline', ground: OUTLINE_GROUND });
  assert.ok(kept, '去掉一拍后仍有 4 拍，应保留');
  assert.strictEqual(kept.beats.length, 4);
  assert.ok(
    !kept.beats.some((beat) => beat.entities.includes('新来的主任')),
    '含无出处实体的拍必须被丢掉'
  );

  const three = makeOutlinePlan();
  three.beats = three.beats.slice(0, 3).map((beat) => ({
    ...beat,
    entities: ['父亲'],
  }));
  assert.strictEqual(
    salvageBeatPlan(three, { mode: 'outline', ground: OUTLINE_GROUND }),
    null,
    '剩下不足 4 拍时应放弃计划，宁可直写也不写新人物'
  );
});

test('大纲模式：生成时提示词不要求六类，并附可用实体；发明实体触发一次重排', async () => {
  const good = makeOutlinePlan();
  const bad = makeOutlinePlan();
  bad.beats[1].entities = ['父亲', '技校证明'];

  const calls = [];
  const provider = {
    async chat(options) {
      calls.push(options);
      return { content: JSON.stringify(calls.length === 1 ? bad : good) };
    },
  };

  const out = await generateBeatPlan({
    provider,
    systemPrompt: '## 作品上下文',
    instruction: '按本章大纲写这一章',
    planMode: 'outline',
    ground: OUTLINE_GROUND,
    options: {},
  });

  assert.strictEqual(calls.length, 2, '无出处实体会触发一次重排');
  assert.match(calls[0].messages[0].content, /不要套用任何固定功能模板/);
  assert.doesNotMatch(calls[0].messages[0].content, /六类必须各出现至少一次/);
  assert.match(calls[0].messages[0].content, /可用实体（人名 \/ 物名 \/ 关键道具只能从这里取）/);
  assert.match(calls[0].messages[0].content, /陈默/);
  assert.match(calls[1].messages[1].content, /父亲|技校证明/, '重排指令要列出无出处实体');

  assert.ok(out.plan);
  assert.strictEqual(out.plan.planMode, 'outline');
  for (const beat of out.plan.beats) {
    assert.ok(
      !beat.entities.includes('父亲') && !beat.entities.includes('技校证明'),
      '最终计划不能保留发明出来的实体'
    );
  }
});

test('大纲模式：范文功能份额验收不适用', () => {
  const raw = makeOutlinePlan();
  const plan = validateBeatPlan(raw, { mode: 'outline', ground: OUTLINE_GROUND }).plan;
  const body = Array.from({ length: 40 }, () => '这是正文里的一段话。').join('\n');
  const report = checkWordShares(plan, body);

  assert.strictEqual(report.applicable, false);
  assert.strictEqual(report.reason, 'outline_mode');
  assert.deepStrictEqual(report.outOfRange, []);
  // 不验配比，但每拍字数与总字数必须算出来：扩写闸门要看它。
  assert.ok(report.total > 0);
  assert.strictEqual(report.beats.length, plan.beats.length);
  assert.ok(report.beats.every((row) => row.chars > 0));
});

test('A2 规划阶段给对白占比目标：缺省 18%，越界夹到 27%', () => {
  const withTarget = makeOutlinePlan({ dialoguePercent: 15 });
  const plan = validateBeatPlan(withTarget, { mode: 'outline', ground: OUTLINE_GROUND }).plan;
  assert.strictEqual(plan.dialoguePercent, 15);

  const missing = validateBeatPlan(makeOutlinePlan(), {
    mode: 'outline',
    ground: OUTLINE_GROUND,
  }).plan;
  assert.strictEqual(missing.dialoguePercent, 18, '没给就按范文 18%');

  const tooHigh = validateBeatPlan(makeOutlinePlan({ dialoguePercent: 45 }), {
    mode: 'outline',
    ground: OUTLINE_GROUND,
  }).plan;
  assert.strictEqual(tooHigh.dialoguePercent, 27, '目标上限 27%，不因此判计划作废');

  const tooLow = validateBeatPlan(makeOutlinePlan({ dialoguePercent: 5 }), {
    mode: 'outline',
    ground: OUTLINE_GROUND,
  }).plan;
  assert.strictEqual(tooLow.dialoguePercent, 14, '目标下限 14%（范文 -20%）');
});

test('A2 两个规划提示词都要求给 dialoguePercent，并写进写手节拍表', () => {
  assert.match(PLAN_PROMPT, /dialoguePercent/);
  assert.match(PLAN_PROMPT, /不得低于 14%/);
  assert.match(PLAN_PROMPT, /不得超过 27%/);
  assert.match(OUTLINE_PLAN_PROMPT, /dialoguePercent/);
  assert.match(OUTLINE_PLAN_PROMPT, /不得低于 14%/);
  assert.match(OUTLINE_PLAN_PROMPT, /不得超过 27%/);

  const plan = validateBeatPlan(makeOutlinePlan({ dialoguePercent: 15 }), {
    mode: 'outline',
    ground: OUTLINE_GROUND,
  }).plan;
  const text = formatBeatPlan(plan);
  assert.match(text, /对白占比目标 14–27%/);
  assert.match(text, /低于下限要把关键交锋写成直接引语/);
  assert.match(text, /同一轮交流写进同一段/);
});

test('大纲提示词：要求 4–8 拍与每拍目标/阻碍/转折/代价', () => {
  assert.match(OUTLINE_PLAN_PROMPT, /4–8 拍/);
  assert.match(OUTLINE_PLAN_PROMPT, /目标/);
  assert.match(OUTLINE_PLAN_PROMPT, /阻碍/);
  assert.match(OUTLINE_PLAN_PROMPT, /转折/);
  assert.match(OUTLINE_PLAN_PROMPT, /代价/);
  assert.match(OUTLINE_PLAN_PROMPT, /entities/);
  assert.doesNotMatch(OUTLINE_PLAN_PROMPT, /六类必须各出现至少一次/);
});


test('大纲模式：段数按目标纯汉字 ÷ 范文纯汉字段均 98.5 反推', () => {
  // 这是 HP14 验收里「计划 26 段、正文 6328 字」的回归。
  // 份额按范文纯汉字 4433 折算，段数按 4433/45≈98.5 字/段反推；
  // 单拍上限 12 把第三拍压到 12，共 43 段。
  const plan = makePlan();
  const shares = [26.9, 23.1, 30.8, 19.2];
  plan.beats.forEach((beat, index) => {
    beat.paragraphs = 7;
    beat.wordShare = shares[index];
    beat.entities = [];
  });

  const result = validateBeatPlan(plan, { mode: 'outline' });
  assert.strictEqual(result.ok, true, (result.errors || []).join('；'));
  assert.deepStrictEqual(
    result.plan.beats.map((beat) => beat.targetChars),
    [1192, 1024, 1365, 851]
  );
  assert.deepStrictEqual(
    result.plan.beats.map((beat) => beat.paragraphs),
    [12, 10, 12, 9]
  );
});

// ---------------------------------------------------------------------------
// 具名人物与地点：专名密度在规划层安排，不在写作层硬凑
// ---------------------------------------------------------------------------

test('具名：只收「有名、有身份、有本章具体动作」的配角，卡外与只报名字的丢掉', () => {
  const ground = {
    outline: '杨平随父抵达许都，入司空府为掾属。杨俊被单独召见。',
    characters: [
      { name: '杨平', role: '主角', identity: '杨俊之子', goal: '在许都活下去' },
      { name: '杨俊', role: '主角之父', identity: '河内获嘉豪族' },
      { name: '司马懿', role: '挚友', identity: '司马防次子' },
    ],
    settings: [{ name: '司空府', category: '组织', content: '开府之处' }],
  };
  const plan = makeOutlinePlan({
    namedCast: [
      { name: '杨平', role: '主角', beat: 'B1', action: '随父抵达许都并办理入府手续' },
      { name: '杨俊', role: '主角之父', beat: 'B3', action: '被单独召见，与旧臣争执' },
      { name: '司马懿', role: '挚友', beat: 'B2', action: '' },
      { name: '无名氏', role: '门吏', beat: 'B1', action: '拦住杨平索要名刺' },
      { name: '杨平', role: '主角', beat: 'B2', action: '同一个人重复报名应当被去重' },
    ],
    namedPlaces: [
      { name: '司空府', kind: 'office', beat: 'B2' },
      { name: '许都', kind: 'city', beat: 'B1' },
      { name: '洛阳', kind: 'place', beat: 'B1' },
      { name: '门房', kind: 'place', beat: 'B9' },
    ],
  });
  plan.beats.forEach((beat) => {
    beat.entities = [];
  });

  const check = validateBeatPlan(plan, { mode: 'outline', ground });
  assert.strictEqual(check.ok, true, check.errors.join('；'));
  assert.deepStrictEqual(
    check.plan.namedCast.map((row) => row.name),
    ['杨平', '杨俊'],
    '没有具体动作、卡外、重复的人物都不进清单'
  );
  assert.deepStrictEqual(
    check.plan.namedPlaces.map((row) => `${row.name}:${row.kind}:${row.beat}`),
    ['司空府:office:B2', '许都:place:B1'],
    '卡外地点被拒；kind 非法时按 place；拍号不在拍表里时留空'
  );
});

test('具名：规划没给清单时，只从本章大纲点名的人物/地点兜底', () => {
  const ground = {
    outline: '杨平随父抵达许都，入司空府为掾属。杨俊被单独召见。',
    characters: [
      { name: '杨平', role: '主角', identity: '杨俊之子' },
      { name: '杨俊', role: '主角之父', identity: '河内获嘉豪族' },
      { name: '司马懿', role: '挚友', identity: '司马防次子' },
    ],
    settings: [
      { name: '司空府', category: '组织', content: '' },
      { name: '温县', category: '地理', content: '' },
    ],
  };

  const plan = makeOutlinePlan();
  plan.beats.forEach((beat) => {
    beat.entities = [];
  });

  const check = validateBeatPlan(plan, { mode: 'outline', ground });
  assert.strictEqual(check.ok, true, check.errors.join('；'));
  assert.deepStrictEqual(
    check.plan.namedCast.map((row) => row.name),
    ['杨平', '杨俊'],
    '大纲没点名的司马懿不进兜底清单——不按卡表顺序硬凑'
  );
  assert.match(check.plan.namedCast[0].action, /杨平/, '动作取大纲里提到他的那一句');
  assert.match(check.plan.namedCast[1].action, /杨俊/);
  assert.deepStrictEqual(
    check.plan.namedPlaces.map((row) => row.name),
    ['司空府'],
    '大纲没点名的温县不进清单'
  );
  assert.strictEqual(check.plan.namedPlaces[0].kind, 'office');
});

test('formatBeatPlan 列出具名人物与地点，并要求首次出现用全称', () => {
  const plan = {
    ...makePlan(),
    namedCast: [{ name: '杨俊', role: '曲梁长', beat: 'B2', action: '在司空府门前拦下杨平' }],
    namedPlaces: [{ name: '司空府', kind: 'office', beat: 'B2' }],
  };
  const out = formatBeatPlan(plan);
  assert.match(out, /本章具名人物/);
  assert.match(out, /杨俊（曲梁长）在 B2/);
  assert.match(out, /本章具名地点与官署/);
  assert.match(out, /司空府（官署）/);
  assert.match(out, /第一次出现要用上面这个全称/);
});

test('两个规划提示词都要求具名人物与地点，并禁止为凑密度硬塞人名', () => {
  for (const prompt of [PLAN_PROMPT, OUTLINE_PLAN_PROMPT]) {
    assert.match(prompt, /namedCast/);
    assert.match(prompt, /namedPlaces/);
    assert.match(prompt, /为凑密度硬塞人名/);
    assert.match(prompt, /至少 6 字/);
  }
});
