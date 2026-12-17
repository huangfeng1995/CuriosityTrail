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
  requiredEventMissingReason,
  requiredEventAudit,
  extractRequiredEvents,
  attachRequiredEvents,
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
        actor: '林砚',
        choice: '把唯一的信物押在门口换进门',
        givesUp: '随身信物',
        newInfo: '庙里供着的不是城隍像，而是一张旧照片',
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
        actor: '林砚',
        choice: '当面追问照片来历',
        givesUp: '与庙祝相安无事的余地',
        newInfo: '旧案发生在二十年前',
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
        actor: '林砚',
        choice: '连夜去翻旧档',
        givesUp: '不惊动任何人的打算',
        newInfo: '有人一直在抹掉这桩旧案',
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
        actor: '林砚',
        choice: '把这桩旧案翻到底',
        givesUp: '当面指认照片上那个人的机会',
        newInfo: '取走照片的人用的是知县的印泥',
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
  assert.deepStrictEqual(result.plan.beats[0].delta, {
    variable: '处境',
    from: '被挡在庙外',
    to: '得以进入内殿',
  });
  // 四件事原样落到拍上；拍表不再带段数、字数、份额。
  assert.strictEqual(result.plan.beats[0].actor, '林砚');
  assert.strictEqual(result.plan.beats[0].choice, '把唯一的信物押在门口换进门');
  assert.strictEqual(result.plan.beats[0].givesUp, '随身信物');
  assert.strictEqual(result.plan.beats[0].newInfo, '庙里供着的不是城隍像，而是一张旧照片');
  for (const beat of result.plan.beats) {
    assert.ok(!('paragraphs' in beat), '不再带段数');
    assert.ok(!('wordShare' in beat), '不再带份额');
    assert.ok(!('targetChars' in beat), '不再带字数目标');
  }
});

test('节拍数越界、缺字段、缺 endHook、四件事缺一都会被拒绝', () => {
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
      '缺谁做出选择',
      makePlan({ beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, actor: '' } : b)) }),
      /actor（谁做出选择）不能为空/,
    ],
    [
      '缺做了什么选择',
      makePlan({ beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, choice: '' } : b)) }),
      /choice（做了什么选择）不能为空/,
    ],
    [
      '缺为此放弃了什么',
      makePlan({ beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, givesUp: '' } : b)) }),
      /givesUp（为此放弃了什么）不能为空/,
    ],
    [
      '缺读者新知道什么',
      makePlan({ beats: makePlan().beats.map((b, i) => (i === 0 ? { ...b, newInfo: '' } : b)) }),
      /newInfo（读者读完这一拍新知道了什么）不能为空/,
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

test('规划提示词不再派篇幅：不要求段数、字数、份额与对白占比', () => {
  for (const prompt of [PLAN_PROMPT, OUTLINE_PLAN_PROMPT]) {
    assert.doesNotMatch(prompt, /wordShare/);
    assert.doesNotMatch(prompt, /targetChars/);
    assert.doesNotMatch(prompt, /dialoguePercent/);
    assert.doesNotMatch(prompt, /paragraphs（/);
    assert.match(prompt, /actor（谁做出选择）/);
    assert.match(prompt, /choice（做了什么选择）/);
    assert.match(prompt, /givesUp（为此放弃了什么）/);
    assert.match(prompt, /newInfo（读者读完这一拍新知道了什么）/);
  }

  // 校验器也不再卡段数：8 拍、每拍 12 段这种表只要四件事齐就算合格。
  const many = makePlan();
  many.beats = Array.from({ length: 8 }, (_, i) => ({
    ...many.beats[i % many.beats.length],
    id: `B${i + 1}`,
  }));
  const result = validateBeatPlan(many);
  assert.strictEqual(result.ok, true, result.errors.join('；'));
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

test('必发事件：从大纲原句提取，数量一致时逐条挂到节拍并进入补写指令', () => {
  const outline = [
    '【本章剧情】司马朗留守坞堡。',
    '',
    '【必须依次发生的事件】',
    '1. 杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞。',
    '2. 司马防归来，认出符传逾制。',
    '3. 真正的使者到场，带来一句让司马家无法置身事外的话。',
    '',
    '【可以虚构的空白】',
    '- 夜哨规矩。',
  ].join('\n');

  assert.deepStrictEqual(extractRequiredEvents(outline), [
    '杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞。',
    '司马防归来，认出符传逾制。',
    '真正的使者到场，带来一句让司马家无法置身事外的话。',
  ]);

  const plan = validateBeatPlan(makePlan()).plan;
  // 这份夹具是四拍；改成三条事件以外的数量时只保留总表，不硬配。
  attachRequiredEvents(plan, outline);
  assert.strictEqual(plan.requiredEvents.length, 3);
  assert.ok(plan.beats.every((beat) => !beat.requiredEvent), '数量不一致不能乱配拍号');

  const threeBeatPlan = {
    ...plan,
    beats: plan.beats.slice(0, 3),
    totalParagraphs: 30,
  };
  attachRequiredEvents(threeBeatPlan, outline);
  assert.match(threeBeatPlan.beats[2].requiredEvent, /真正的使者到场/);
  attachRequiredEvents(threeBeatPlan, '【必须依次发生的事件】\n1. 只保留一件事。');
  assert.deepStrictEqual(threeBeatPlan.requiredEvents, ['只保留一件事。']);
  assert.ok(threeBeatPlan.beats.every((beat) => !beat.requiredEvent), '拍数不一致时要清掉旧绑定');

  const block = formatBeatPlan(threeBeatPlan);
  assert.match(block, /必须真正发生的事件/);
  assert.match(block, /只保留一件事/);

  attachRequiredEvents(threeBeatPlan, outline);
  const fullBlock = formatBeatPlan(threeBeatPlan);
  assert.match(fullBlock, /讨一封荐书/);
  assert.match(fullBlock, /真正的使者到场/);
  assert.match(fullBlock, /"requiredEvent"/);

  const instruction = buildRewriteInstruction(threeBeatPlan, {
    missing: ['B3'],
    weak: [],
  });
  assert.match(instruction, /【必须真正发生】/);
  assert.match(instruction, /真正的使者到场/);
  assert.match(instruction, /不能只在对话里提到/);
});

test('必发事件复核：许可进门洞不等于本人已经进入，想到逾制也不等于认出', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  plan.requiredEvents = [
    '杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞，不许开正门。',
    '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。',
  ];
  plan.beats[0].requiredEvent = plan.requiredEvents[0];
  plan.beats[1].requiredEvent = plan.requiredEvents[1];
  const body = [
    '司马朗说：“只开前门洞，正门落闩。”杜衡把木牍从门缝里递进来。',
    '司马朗看完，把木牍递还出去，始终隔着门说话。',
    '司马防翻过夜哨簿，说这不像寻常驿路文书。',
    '他想说“逾制”，话到嘴边又咽了回去。',
    '其余情节继续推进，众人等待天亮。',
    '使者在天亮以后到达堡外。',
  ].join('\n\n');
  const candidate = {
    covered: plan.beats.map((beat, index) => ({
      id: beat.id,
      evidence: index === 0 ? '只开前门洞' : index === 1 ? '不像寻常驿路文书' : '使者在天亮以后',
    })),
    missing: [],
    weak: [],
  };
  const out = validateCoverage(candidate, plan, body);
  assert.ok(out.missing.includes('B1'));
  assert.ok(out.missing.includes('B2'));
  assert.match(out.requiredEventMissingReasons.B1, /实际进入前门洞/);
  assert.match(out.requiredEventMissingReasons.B2, /明确认出/);
  const instruction = buildRewriteInstruction(plan, out);
  assert.match(instruction, /本次具体缺口/);
  assert.match(instruction, /只写了许可、开门缝/);
});

test('必发事件复核：实际走进门洞并明确指出逾制后不再误判', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  plan.requiredEvents = [
    '杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞，不许开正门。',
    '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。',
  ];
  plan.beats[0].requiredEvent = plan.requiredEvents[0];
  plan.beats[1].requiredEvent = plan.requiredEvents[1];
  const body = [
    '杜衡跨过门槛，走进前门洞，仍没有被放进内堡。',
    '司马朗在门洞里当面问他荐书和符传的事。',
    '司马防指着印式说：“这方印用得不对，是逾制。”',
    '众人听完都没有再说话。',
    '其余情节继续推进，众人等待天亮。',
    '使者在天亮以后到达堡外。',
  ].join('\n\n');
  const candidate = {
    covered: plan.beats.map((beat, index) => ({
      id: beat.id,
      evidence: index === 0 ? '走进前门洞' : index === 1 ? '是逾制' : '使者在天亮以后',
    })),
    missing: [],
    weak: [],
  };
  const out = validateCoverage(candidate, plan, body);
  assert.ok(!out.missing.includes('B1'));
  assert.ok(!out.missing.includes('B2'));
  assert.deepStrictEqual(out.requiredEventMissingReasons, {});
});

test('必发事件复核：从侧门侧身进来算实际入场，未进门仍不算', () => {
  const event = '杜衡要求入堡并讨荐书；只许其进前门洞，不许开正门。';
  assert.ok(!requiredEventMissingReason(event, '杜衡翻身下马，侧着身子进来，随行的人被拦在门外。'));
  assert.ok(!requiredEventMissingReason(event, '杜衡侧身进来，站在门洞里。'));
  assert.ok(!requiredEventMissingReason(event, '杜衡把缰绳交给身后的人，整了整袍袖，侧身进来，袍角擦着门框。'));
  assert.match(requiredEventMissingReason(event, '杜衡没有进门，只在门外说话。'), /没有写到本人实际进入/);
});

test('最终事件审计：使者到场但只说“一句话”不算带来具体压力', () => {
  const event = '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。';
  const emptyMessage = [
    '清晨，一名司空府吏员到了堡门外。',
    '他走到司马防面前，说奉司空府之命来问一句话。',
    '他把话说完，便合上漆匣，等着司马防回话。',
    '司马防请他先行回复，随后站在阶上没有说话。',
  ].join('\n\n');
  assert.match(requiredEventMissingReason(event, emptyMessage), /具体话语或要求/);

  const concrete = emptyMessage.replace(
    '他把话说完，便合上漆匣，等着司马防回话。',
    '他说：“昨夜司马家送水粟的事，许都已经知道，请司马家给一个明确回话。”'
  );
  assert.ok(!requiredEventMissingReason(event, concrete));

  const levy = [
    '清晨，司空府掾属韩暨到了堡门外，先递进名刺。',
    '他站在正门外说：“司空有令，河内诸堡凡能出丁助军者，各以堡主名姓上簿。”',
  ].join('\n\n');
  assert.ok(!requiredEventMissingReason(event, levy));

  const chooseSide = [
    '堡门外七八骑勒住马，为首那人拱手：“司空府门下，奉司空公命，送书与司马京兆。”',
    '他扬声道：“司空公问，如今这个局面，司马家是站着看，还是选一边站。”',
  ].join('\n\n');
  assert.ok(!requiredEventMissingReason(event, chooseSide));
});

test('使者门禁：只有通报不算具体要求，赴郡城听调与输粟算', () => {
  const event = '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。';
  const announcement = [
    '司马防转身要往内墙走，脚步忽然停住。',
    '堡外又起了马蹄声，只一骑，到门下停稳。墙上的哨探身问，下头的人扬声报：“奉司空府之命，有话要当面带给司马家。”',
    '司马防回过身来，跟司马朗对看了一眼，谁都没先动。',
  ].join('\n\n');
  assert.match(requiredEventMissingReason(event, announcement), /具体话语或要求/);

  const concrete = [
    '司马防亲自到门洞接的。司空府掾属周毗进门后呈上封好的文书。',
    '周毗说：“请司马氏三日内遣人至郡城听调，并输粟二百斛至县仓。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(event, concrete), '');
});

test('现场验传：帛书翻到背面与紧邻代词承接也算验看', () => {
  const event = '司马朗在言谈与验看符传中试探杜衡，发现符传印色新、说辞有破绽，却没有当场揭穿。';
  const body = [
    '司马朗伸手说：“照规矩验传。”杜衡双手把帛书递过来。',
    '他把帛书凑到火把下，随后翻到背面去看那行字，没有立刻说话。',
    '司马朗问：“从事这一路从获嘉来，走的是哪条道？”杜衡答了原武渡口。',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(event, body), '');
});

test('最终事件审计：原题六拍拆成七拍后仍逐条核验全部原始事件', () => {
  const requiredEvents = [
    '司马朗巡夜时发现一队流民接近堡门，队伍里混着不像难民的骑马者。',
    '自称司空府从事的杜衡要求入堡并讨一封荐书，司马朗只许他进前门洞，不许开正门。',
    '司马朗在言谈与验看符传中试探杜衡，发现符传印色新、说辞有破绽，却没有当场揭穿。',
    '族人施压、杜衡催逼，司马朗最终决定不开堡门，只送水粟安置流民，并记下当夜一切。',
    '天亮时司马防连夜赶回，看过夜哨簿与符传描述，认出其中「逾制」的不对劲。',
    '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。',
  ];
  const plan = {
    requiredEvents,
    beats: [
      { id: 'B1', goal: '夜哨生疑' },
      { id: 'B2', goal: '发现骑马者' },
      { id: 'B3', goal: '开门安置，只许进前门洞' },
      { id: 'B4', goal: '验传试探' },
      { id: 'B5', goal: '抉择与记录' },
      { id: 'B6', goal: '父亲认出逾制' },
      { id: 'B7', goal: '真使到场' },
    ],
  };
  const body = [
    '流民接近堡门，队伍里有骑马者。',
    '杜衡始终站在门槛外，没有进入前门洞。',
    '司马朗接过符传，看见印色新，又问获嘉道路，杜衡回答有破绽。',
    '司马朗决定不开正门，只送水粟，并把经过记入夜哨簿。',
    '司马防回堡看簿，说这枚印很大，却没有指出任何逾制异常。',
    '使者到场，只说许都在问河内各家，随后转身离开。',
  ].join('\n\n');
  const reasons = [...requiredEventAudit(plan, body).entries()];
  assert.ok(reasons.some(([id, reason]) => id === 'B3' && /没有写到本人实际进入前门洞/.test(reason)));
  assert.ok(reasons.some(([id, reason]) => id === 'B6' && /没有明确认出/.test(reason)));
  assert.ok(reasons.some(([id, reason]) => id === 'B7' && /具体话语或要求/.test(reason)));
});

test('最终事件审计：假设某官称才逾制，不等于已经认出眼前实物逾制', () => {
  const rankEvent = '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。';
  const conditional = '司马防说：“司空府私辟掾属，从来只署从事两字。若在从事前头还压着别的官称，那就是逾制。”';
  assert.match(requiredEventMissingReason(rankEvent, conditional), /没有明确认出/);
  const actual = '司马防指着簿上记下的署衔说：“这枚符传在从事前多了一层官称，与我见过的旧样不合，疑似逾制，还得核对。”';
  assert.strictEqual(requiredEventMissingReason(rankEvent, actual), '');
});

test('最终事件审计：经验性样式异常与“不能只做看客”也算具体事件证据', () => {
  const rankEvent = '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。';
  const empirical = '司马防指着木牍说：“这不是司空府该发出来的样式，先记下疑点，明日再查。”';
  assert.strictEqual(requiredEventMissingReason(rankEvent, empirical), '');

  const envoyEvent = '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。';
  const onlooker = [
    '司空府使者到栅外勒住，下马后抱着封泥匣子走到门前。',
    '他高声说：“司空传话，河内之事，司马氏既在温县，便不好只做个看客了。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, onlooker), '');

  const levyOrTroops = [
    '两名骑者到堡门前勒住，一名吏员进堡向司马防拱手。',
    '他说：“河内诸豪族，或输粮，或出兵，总得择一头站着。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, levyOrTroops), '');
});

test('最终事件审计：印位边栏旧样差异和使者交兵要求可客观识别', () => {
  const rankEvent = '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。';
  const empirical = '司马防说：“我见过旧传，印压的位置、边栏的宽窄，不是这个样子。疑似逾制，还得取旧传核对。”';
  assert.strictEqual(requiredEventMissingReason(rankEvent, empirical), '');

  const envoyEvent = '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。';
  const envoy = [
    '王则翻身下马，走到阶前，说：“司空府遣我来。”',
    '他接着要求：“把坞堡的兵交出来，随军听调。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, envoy), '');

  const command = [
    '使者走到门槛前，向司马防拱手。',
    '他说：“府君传话，请司马公择日到郡城，当面说清。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, command), '');

  const charge = [
    '司空府使者到堡门外下马，手持文书。',
    '他说：“凡坞堡藏匿袁氏细作者，以同罪论。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, charge), '');
});

test('最终事件审计：问发传日期和使者要求转输堡也算现场盘问与具体要求', () => {
  const inspectEvent = '司马朗在言谈与验看符传中试探杜衡，发现符传印色新、说辞有破绽，却没有当场揭穿。';
  const inspected = [
    '杜衡把纸卷递过来，司马朗伸手接过符传，就着火光展开。',
    '他问杜衡：“这传是哪一日发的？”杜衡答是本月初。',
    '司马朗看出朱色浮在纸面，没有当场揭穿。',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(inspectEvent, inspected), '');

  const envoyEvent = '真正的司空府使者随后到堡，带来一句让司马家无法置身事外的话。';
  const envoy = [
    '一骑快马到壕边勒住，张固下马，取出封泥书信。',
    '他说：“府君有令，望即日择一堡为转输之所，请当面给个回话。”',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(envoyEvent, envoy), '');
});

test('现场验传：事后写簿不能替代接过符传和盘问说辞', () => {
  const event =
    '司马朗在言谈与验看符传中试探杜衡，发现符传印色新、说辞有破绽，却没有当场揭穿。';
  const live = [
    '杜衡从怀里取出符传递过来，司马朗接在手里，就着灯看印色和纸背。',
    '司马朗问：“获嘉城外的乡聚还在不在？”杜衡答得含糊。',
    '司马朗没有当场揭穿，只把符传还给他。',
    '族人随后聚在门内争论。',
    '司马朗决定不开正门，只送水粟。',
    '他把当夜的人数和符传形制写进夜哨簿。',
    '司马防天亮回堡看簿，指出逾制。',
    '真使者随后到堡传话。',
  ].join('\n\n');
  assert.strictEqual(requiredEventMissingReason(event, live), '');

  const recordOnly = [
    '杜衡进了门洞，司马朗让他先等着，没有接他的符传。',
    '族人聚在门内争论是否开门。',
    '司马朗决定不开正门，只送水粟。',
    '他在夜哨簿上写下“印色鲜”，又记下来人来自获嘉。',
    '司马防天亮回堡看簿，指出逾制。',
    '真使者随后到堡传话。',
  ].join('\n\n');
  assert.match(requiredEventMissingReason(event, recordOnly), /事后.*不能替代/);
});

test('最终事件审计：同一顶层事件只核一次，换拍不重复误报', () => {
  const plan = {
    requiredEvents: [
      '杜衡要求入堡，司马朗只许他进前门洞，不许开正门。',
      '司马朗在言谈与验看符传中试探杜衡，发现印色新、说辞有破绽。',
      '司马防看过夜哨簿与符传描述，认出其中「逾制」的不对劲。',
    ],
    beats: [
      { id: 'B1', goal: '杜衡到门前，族人争论' },
      { id: 'B2', goal: '只许杜衡进前门洞，不许开正门' },
      { id: 'B3', goal: '司马朗借验看符传盘问' },
      { id: 'B4', goal: '司马防认出逾制' },
    ],
  };
  const body = [
    '门缝里挤进一个人，他进门先拱手，正是杜衡。',
    '司马朗把木牍拿过来，凑到灯下看印色，又问获嘉乡聚和渡口。',
    '杜衡答得迟疑，司马朗没有当场揭穿。',
    '司马防回堡翻过夜哨簿，说：“印式大一圈，就是逾制。”',
  ].join('\n\n');
  assert.deepStrictEqual(Object.fromEntries(requiredEventAudit(plan, body)), {});

  const recordOnly = body.replace(
    '司马朗把木牍拿过来，凑到灯下看印色，又问获嘉乡聚和渡口。',
    '司马朗后来在夜哨簿上记下印色新，又向司马防复述了一遍。'
  );
  const reasons = Object.fromEntries(requiredEventAudit(plan, recordOnly));
  assert.ok(reasons.B3);
  assert.match(reasons.B3, /事后.*不能替代/);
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
  assert.ok(calls[0].maxTokens >= 5200, '规划预算须容得下 8 拍完整结构，3600 曾耗尽并截断');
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

test('事件链：function 是自由标签，原样保留且不触发任何固定配比', () => {
  const plan = sixBeatFunctionPlan(['入城', '试探', '交底', '对峙', '抉择', '离场']);
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    result.plan.beats.map((b) => b.function),
    ['入城', '试探', '交底', '对峙', '抉择', '离场']
  );
  assert.ok(result.plan.beats.every((b) => !('wordShare' in b)), '不再派份额');
  assert.deepStrictEqual(result.plan.functionMissing, []);
  assert.deepStrictEqual(result.plan.shareMissing, []);
  assert.strictEqual(result.plan.chainSource, 'draft');
});

test('事件链：旧六类标签也只当普通文字，不再决定篇幅', () => {
  const result = validateBeatPlan(sixBeatFunctionPlan());
  assert.strictEqual(result.ok, true);
  assert.ok(!('shareRole' in result.plan.beats[0]), '不再有 shareRole 概念');
  assert.ok(
    result.plan.beats.every((b) => !('wordShare' in b) && !('targetChars' in b)),
    '旧标签不能带出篇幅'
  );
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
  assert.strictEqual(out.plan.beats[0].type, '过渡', '非法 type 回落为过渡');
  assert.match(out.plan.beats[0].actor, /原计划缺谁做出选择/);
  assert.match(out.plan.beats[0].choice, /原计划缺做了什么选择/);
  assert.match(out.plan.beats[0].givesUp, /原计划缺为此放弃了什么/);
  assert.match(out.plan.beats[0].newInfo, /原计划缺读者读完这一拍新知道了什么/);
  assert.ok(out.errors.length > 0);
});

test('事件链：两拍可以承担同一种功能标签，不做类别汇总', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      goal: index === 2 || index === 3 ? '回城交代身世' : beat.goal,
      function: index === 2 || index === 3 ? 'identity' : '',
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    result.plan.beats.filter((b) => b.function === 'identity').map((b) => b.id),
    ['B3', 'B4']
  );
  assert.deepStrictEqual(result.plan.shareMissing, []);
});

test('计划校验：身世交代放在哪一拍、占多少，由本章事件决定，不再按范文比例拒绝', () => {
  const plan = makePlan({
    beats: makePlan().beats.map((beat, index) => ({
      ...beat,
      wordShare: [30, 30, 10, 30][index],
      ...(index === 2 ? { type: '过渡', goal: '回城路上顺带交代身世' } : {}),
    })),
  });
  const result = validateBeatPlan(plan);
  assert.strictEqual(result.ok, true, `不应再因身世份额被拒：${result.errors.join('；')}`);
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

test('篇幅配比自检：只给每拍实际份额，不设目标区间、不列超标拍', () => {
  const plan = validateBeatPlan(makePlan()).plan;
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
  assert.deepStrictEqual(shares.outOfRange, [], '拍表不再给目标份额，没有超标可列');
  for (const row of shares.beats) {
    assert.strictEqual(row.target, null);
    assert.strictEqual(row.range, null);
  }
});

test('篇幅记账：旧拍表里的 shareMissing 不再让整章退出篇幅统计', () => {
  const plan = validateBeatPlan(makePlan()).plan;
  plan.shareMissing = ['identity'];
  const body = ['甲乙丙丁戊己庚辛壬癸', '子丑寅卯辰巳午未申酉'].join('\n\n');

  const shares = checkWordShares(plan, body);
  assert.strictEqual(shares.applicable, true);
  assert.deepStrictEqual(shares.shareMissing, []);
  assert.ok(shares.total > 0, '每拍字数仍要算出来供扩写判断');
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

test('规划提示词：AI 起草事件链，明确禁止固定功能模板与范文配比', () => {
  assert.match(PLAN_PROMPT, /本章没有作者写好的大纲。事件链由你/);
  assert.match(PLAN_PROMPT, /作者会在开写前看到并可以改/);
  assert.match(PLAN_PROMPT, /不要套用任何固定的功能模板或固定篇幅配比/);
  assert.match(PLAN_PROMPT, /function（自由标签/);
  assert.doesNotMatch(PLAN_PROMPT, /六类必须各出现至少一次/);
  assert.doesNotMatch(PLAN_PROMPT, /opening：开场/);
  assert.doesNotMatch(PLAN_PROMPT, /范文实测配比/);
  assert.match(PLAN_PROMPT, /每拍必须写清四件事，缺一件这一拍就不成立/);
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

test('大纲模式：4 拍自由 function 通过，不套六类，也不派份额', () => {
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
  assert.ok(check.plan.beats.every((beat) => !('wordShare' in beat)), '不再派份额');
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

test('篇幅记账：大纲模式与 AI 起草模式都按拍表目标统计每拍字数', () => {
  const raw = makeOutlinePlan();
  const plan = validateBeatPlan(raw, { mode: 'outline', ground: OUTLINE_GROUND }).plan;
  const body = Array.from({ length: 40 }, () => '这是正文里的一段话。').join('\n');
  const report = checkWordShares(plan, body);

  assert.strictEqual(report.applicable, true);
  assert.ok(report.total > 0);
  assert.strictEqual(report.beats.length, plan.beats.length);
  assert.ok(report.beats.every((row) => row.chars > 0));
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
