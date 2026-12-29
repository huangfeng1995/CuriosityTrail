/**
 * 写后自审自改（判定层与改写指令层）的独立测试。
 *
 * 这一层不接写作链路、不调模型：确定性检查、模型结果清洗、合并、
 * 定点改写指令与 applyRevisions 都能单独断言。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  RULE_DEFS,
  evaluateDeterministic,
  evaluateAnchors,
  buildJudgePrompt,
  normalizeModelFindings,
  mergeFindings,
  applyRevisions,
  summarize,
} = require('../services/agent/qualityReview');
const { splitParagraphs } = require('../services/agent/segmentWriter');

test('规则元数据：二十四条、顺序固定、mode 只取 model/hybrid', () => {
  assert.equal(RULE_DEFS.length, 24);
  assert.deepEqual(
    RULE_DEFS.map((rule) => rule.id),
    [
      'singleEvent',
      'beatDelta',
      'infoEscalation',
      'evidenceCarry',
      'emotionAction',
      'dialogueDelta',
      'concreteness',
      'chapterHook',
      'setupPayoff',
      'factContinuity',
      'quantityDate',
      'factAnchor',
      'mainline',
      'ooc',
      'timeline',
      'deletable',
      'readability',
      'showNotTell',
      'dialogueSubtext',
      'repetitionMeaning',
      'causalChain',
      'characterIntro',
      'onstageOpponent',
      'sceneDelta',
    ]
  );
  for (const rule of RULE_DEFS) {
    assert.ok(['model', 'hybrid'].includes(rule.mode));
    assert.equal(typeof rule.name, 'string');
    assert.equal(typeof rule.description, 'string');
  }
});

test('直白情绪词：叙述段报建议，对白段不报', () => {
  const text = '杨平悲痛欲绝，扶着门框站了很久。\n\n“我悲痛欲绝。”';
  const { findings } = evaluateDeterministic({ text });
  const emotion = findings.filter((finding) => finding.ruleId === 'emotionAction');

  assert.equal(emotion.length, 1);
  assert.equal(emotion[0].paragraphIndex, 0);
  // v1.1 分层：展示变讲述进建议，不再算硬伤。
  assert.equal(emotion[0].severity, 'warn');
  assert.ok(emotion[0].evidence.includes('悲痛欲绝'));
});

test('evidence 必须是原文逐字子串', () => {
  const text = '杨平悲痛欲绝，扶着门框站了很久。\n\n他推开门，屋里空无一人。';
  const { findings } = evaluateDeterministic({ text });
  const withVerbatimEvidence = findings.filter((finding) =>
    ['emotionAction', 'chapterHook'].includes(finding.ruleId)
  );

  assert.ok(withVerbatimEvidence.length >= 1);
  for (const finding of withVerbatimEvidence) {
    assert.ok(text.includes(finding.evidence), `证据不在原文中：${finding.evidence}`);
  }
});

test('模型证据不在原文：整条丢弃并计入 dropped', () => {
  const text = '他把刀放在桌上。\n\n门外有人。';
  const raw = {
    findings: [
      {
        ruleId: 'emotionAction',
        verdict: 'fail',
        paragraphIndex: 0,
        evidence: '他悲痛欲绝',
        suggestion: '改成动作',
      },
    ],
  };
  const result = normalizeModelFindings(raw, { text, rules: ['emotionAction'] });

  assert.equal(result.findings.length, 0);
  assert.equal(result.dropped, 1);
});

test('模型输出解析不出 findings：parsed=false，不能被当成「没有意见」', () => {
  const text = '第一段。';

  // 解析不了（不是 JSON / 没有 findings 数组 / 是空串）：都要标成不可信。
  for (const raw of [
    '复查模型返回了一段无法解析的话',
    '',
    null,
    JSON.stringify({ message: 'ok' }),
    JSON.stringify({ findings: 'none' }),
  ]) {
    const result = normalizeModelFindings(raw, { text, rules: ['emotionAction'] });
    assert.equal(result.parsed, false, `应判为不可信：${JSON.stringify(raw)}`);
    assert.equal(result.findings.length, 0);
  }

  // 能解析且 findings 是数组（哪怕为空）：这是可信的「全部通过」。
  const pass = normalizeModelFindings({ findings: [] }, { text, rules: ['emotionAction'] });
  assert.equal(pass.parsed, true);
  assert.equal(pass.findings.length, 0);
});

test('段落下标按 evidence 重新解析，不信任模型给的下标', () => {
  const text = '第一段没有事。\n\n第二段写他心如刀绞的样子。';
  const raw = {
    findings: [
      {
        ruleId: 'emotionAction',
        verdict: 'fail',
        paragraphIndex: 9,
        evidence: '心如刀绞的样子',
        suggestion: '换成动作',
      },
    ],
  };
  const { findings } = normalizeModelFindings(raw, { text, rules: ['emotionAction'] });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].paragraphIndex, 1);
  // 展示变讲述属建议级：定位逻辑照旧，严重度不再升格成硬伤。
  assert.equal(findings[0].severity, 'warn');
});

test('applyRevisions：拒绝越界下标与超长改写，段数不变', () => {
  const text = '原文段落。\n\n第二段。';
  const result = applyRevisions(text, [
    { paragraphIndex: 5, text: '越界改写' },
    { paragraphIndex: 0, text: '原文段落。'.repeat(8) },
  ]);

  assert.equal(result.applied, 0);
  assert.equal(result.rejected.length, 2);
  assert.equal(result.text, text);
  assert.equal(splitParagraphs(result.text).length, splitParagraphs(text).length);
});

test('applyRevisions：合法改写只替换目标段并保留空行', () => {
  const text = '原文段落。\n\n第二段。';
  const result = applyRevisions(text, [{ paragraphIndex: 0, text: '改后段落。' }]);

  assert.equal(result.applied, 1);
  assert.deepEqual(result.rejected, []);
  assert.equal(result.text, '改后段落。\n\n第二段。');
  assert.equal(splitParagraphs(result.text).length, 2);
});

test('summarize 状态推导：pass / fixed / fail 各一例', () => {
  const finding = {
    ruleId: 'emotionAction',
    paragraphIndex: 0,
    evidence: '悲痛欲绝',
    suggestion: '换成动作',
    severity: 'block',
  };

  const passed = summarize({
    findings: [],
    rounds: 1,
    maxRounds: 3,
    rules: ['emotionAction'],
    applied: [],
  });
  assert.equal(passed.rules.find((rule) => rule.id === 'emotionAction').status, 'pass');
  assert.equal(passed.rules.find((rule) => rule.id === 'singleEvent').status, 'skipped');
  assert.equal(passed.passed, true);

  const fixed = summarize({
    findings: [finding],
    rounds: 1,
    maxRounds: 3,
    rules: ['emotionAction'],
    applied: ['emotionAction'],
  });
  assert.equal(fixed.rules.find((rule) => rule.id === 'emotionAction').status, 'fixed');
  assert.equal(fixed.stats.fixedFindings, 1);
  assert.equal(fixed.passed, true);

  const failed = summarize({
    findings: [finding],
    rounds: 1,
    maxRounds: 3,
    rules: ['emotionAction'],
    applied: [],
  });
  assert.equal(failed.rules.find((rule) => rule.id === 'emotionAction').status, 'fail');
  assert.equal(failed.passed, false);
});

test('mergeFindings：同规则同段去重，按 RULE_DEFS 顺序输出', () => {
  const detFindings = [
    {
      ruleId: 'chapterHook',
      paragraphIndex: 1,
      evidence: '短证据',
      detail: 'det',
      suggestion: 's',
      severity: 'warn',
    },
    {
      ruleId: 'emotionAction',
      paragraphIndex: 0,
      evidence: '他很悲伤',
      detail: 'det',
      suggestion: 's',
      severity: 'warn',
    },
  ];
  const modelFindings = [
    {
      ruleId: 'emotionAction',
      paragraphIndex: 0,
      evidence: '他很悲伤，悲痛欲绝',
      detail: 'model',
      suggestion: 's',
      severity: 'block',
    },
  ];

  const merged = mergeFindings(detFindings, modelFindings);

  assert.equal(merged.length, 2);
  assert.equal(merged[0].ruleId, 'emotionAction');
  assert.equal(merged[0].severity, 'block');
  assert.equal(merged[0].evidence, '他很悲伤，悲痛欲绝');
  assert.equal(merged[1].ruleId, 'chapterHook');
});

test('统计字段齐全，缺失的伏笔术语产出 warn', () => {
  const text = '张三走进温县，手里捏着二尺符传。\n\n李四在司马府等他。';
  const { findings, stats } = evaluateDeterministic({
    text,
    context: { foreshadowTerms: ['青铜虎符'] },
  });

  for (const key of [
    'paragraphs',
    'chars',
    'dialogueRatio',
    'concretenessPerKilo',
    'dialogueTurns',
    'pureDialogueRuns',
  ]) {
    assert.equal(typeof stats[key], 'number', `stats.${key} 应为数字`);
  }

  const payoff = findings.find((finding) => finding.ruleId === 'setupPayoff');
  assert.ok(payoff);
  assert.equal(payoff.evidence, '青铜虎符');
  assert.equal(payoff.severity, 'warn');
});

test('章末钩子：短促无信号末段告警，带悬念信号不告警', () => {
  const weak = evaluateDeterministic({ text: '他推开门，屋里空无一人。' });
  const weakHook = weak.findings.find((finding) => finding.ruleId === 'chapterHook');
  assert.ok(weakHook);
  assert.equal(weakHook.severity, 'warn');
  assert.ok('他推开门，屋里空无一人。'.includes(weakHook.evidence));

  const strong = evaluateDeterministic({
    text: '他推开门，屋里空无一人，桌上却多了一只不知谁放下的碗。',
  });
  assert.equal(
    strong.findings.some((finding) => finding.ruleId === 'chapterHook'),
    false
  );
});

test('判定提示词：只列指定规则并给出固定 JSON 格式', () => {
  const prompt = buildJudgePrompt({
    text: '正文。',
    rules: ['emotionAction', 'chapterHook'],
    context: { chapterGoal: '查清父亲为何连夜进城', outline: '开局发现符传' },
  });

  assert.ok(prompt.includes('[emotionAction]'));
  assert.ok(prompt.includes('[chapterHook]'));
  assert.equal(prompt.includes('[singleEvent]'), false);
  assert.ok(prompt.includes('本章目标：查清父亲为何连夜进城'));
  assert.ok(prompt.includes('"findings"'));
  assert.ok(prompt.includes('一字不差'));
});

// ---------------------------------------------------------------------------
// 事实与连续性：锚点冲突、数量/日期分级
// ---------------------------------------------------------------------------

/** 一条已确认、有出处、不可改的锚点：正文里出现「渡河」即冲突。 */
function sourcedAnchor(overrides = {}) {
  return {
    id: 'anchor-1',
    status: 'active',
    subject: '获嘉',
    claim: '获嘉在温县以北，去获嘉不需要渡河',
    confidence: 'sourced',
    immutable: 1,
    rules: JSON.stringify([{ rule_type: 'term_forbidden', params: { terms: ['渡河'] } }]),
    ...overrides,
  };
}

test('锚点冲突：本地命中转成 factAnchor，证据是原文原句', () => {
  const text = '他连夜渡河，天亮前赶到了获嘉。';
  const findings = evaluateAnchors({ text, anchors: [sourcedAnchor()], chapterSeq: 5 });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].ruleId, 'factAnchor');
  assert.equal(findings[0].paragraphIndex, 0);
  assert.equal(findings[0].severity, 'block');
  assert.ok(text.includes(findings[0].evidence), '证据必须是原文子串');
  assert.ok(findings[0].detail.includes('去获嘉不需要渡河'));
});

test('锚点冲突：没出处或可改的锚点只提示，不强制改写', () => {
  const text = '他连夜渡河，天亮前赶到了获嘉。';
  const findings = evaluateAnchors({
    text,
    anchors: [sourcedAnchor({ confidence: 'inferable', immutable: 0 })],
    chapterSeq: 5,
  });

  assert.equal(findings.length, 1);
  assert.equal(findings[0].severity, 'warn');
});

test('锚点冲突：待确认的锚点与没有锚点都不产出意见', () => {
  const text = '他连夜渡河，天亮前赶到了获嘉。';

  assert.deepEqual(
    evaluateAnchors({ text, anchors: [sourcedAnchor({ status: 'pending' })], chapterSeq: 5 }),
    []
  );
  assert.deepEqual(evaluateAnchors({ text, anchors: [], chapterSeq: 5 }), []);
  assert.deepEqual(evaluateAnchors({ text: '', anchors: [sourcedAnchor()], chapterSeq: 5 }), []);
});

test('锚点冲突：同一段命中多条锚点合成一条，段号按证据位置解析', () => {
  const text = '他连夜渡河进了城。\n\n城门下，渡河的船还拴在桩上。';
  const anchors = [
    sourcedAnchor(),
    sourcedAnchor({ id: 'anchor-2', claim: '这一夜黄河没有船', rules: '[]' }),
  ];
  const findings = evaluateAnchors({ text, anchors, chapterSeq: 5 });

  assert.equal(findings.length, 2);
  assert.deepEqual(
    findings.map((finding) => finding.paragraphIndex),
    [0, 1]
  );
});

test('数量/日期矛盾：证据再长也只提示，不直接改写正文', () => {
  const text = '他带了四十人出城。\n\n到了城外，只剩四十七人。';
  const raw = {
    findings: [
      {
        ruleId: 'quantityDate',
        verdict: 'fail',
        paragraphIndex: 1,
        evidence: '到了城外，只剩四十七人',
        suggestion: '统一人数',
      },
      {
        ruleId: 'factContinuity',
        verdict: 'fail',
        paragraphIndex: 0,
        evidence: '他带了四十人出城',
        suggestion: '统一状态',
      },
    ],
  };
  const { findings } = normalizeModelFindings(raw, {
    text,
    rules: ['quantityDate', 'factContinuity'],
  });

  assert.equal(findings.length, 2);
  assert.equal(findings.find((item) => item.ruleId === 'quantityDate').severity, 'warn');
  assert.equal(findings.find((item) => item.ruleId === 'factContinuity').severity, 'block');
});

test('v1.1 分层：硬伤只留设定冲突/OOC/时间线/主线偏离，其余进建议', () => {
  const text = '他推门进去，屋里没有人。\n\n他站在原地，等了一会儿。';
  const raw = {
    findings: [
      { ruleId: 'mainline', verdict: 'fail', evidence: '他推门进去', suggestion: '回到主线' },
      { ruleId: 'ooc', verdict: 'fail', evidence: '他站在原地', suggestion: '按人物卡改' },
      { ruleId: 'timeline', verdict: 'fail', evidence: '他推门进去', suggestion: '统一时间' },
      { ruleId: 'deletable', verdict: 'fail', evidence: '他站在原地', suggestion: '删掉' },
      { ruleId: 'readability', verdict: 'fail', evidence: '他推门进去', suggestion: '拆句' },
      { ruleId: 'showNotTell', verdict: 'fail', evidence: '他站在原地', suggestion: '用动作' },
      { ruleId: 'dialogueSubtext', verdict: 'fail', evidence: '他推门进去', suggestion: '改对白' },
    ],
  };
  const rules = ['mainline', 'ooc', 'timeline', 'deletable', 'readability', 'showNotTell', 'dialogueSubtext'];
  const { findings } = normalizeModelFindings(raw, { text, rules });
  const severityOf = (ruleId) => findings.find((item) => item.ruleId === ruleId).severity;

  assert.equal(severityOf('mainline'), 'block');
  assert.equal(severityOf('ooc'), 'block');
  assert.equal(severityOf('timeline'), 'block');
  for (const advice of ['deletable', 'readability', 'showNotTell', 'dialogueSubtext']) {
    assert.equal(severityOf(advice), 'warn', `${advice} 应该是建议`);
  }
});

test('判定提示词：带上已确认的史实设定，并要求拿不准就填 uncertain', () => {
  const prompt = buildJudgePrompt({
    text: '正文。',
    rules: ['factAnchor'],
    context: {
      anchors: [
        { subject: '获嘉', claim: '去获嘉不需要渡河', source_title: '《后汉书》' },
        { subject: '', claim: '建安五年春袁军尚未攻破获嘉' },
      ],
    },
  });

  assert.ok(prompt.includes('不可改的史实与设定'));
  assert.ok(prompt.includes('获嘉：去获嘉不需要渡河（出处：《后汉书》）'));
  assert.ok(prompt.includes('建安五年春袁军尚未攻破获嘉'));
  assert.ok(prompt.includes('拿不准就填 uncertain'));

  const empty = buildJudgePrompt({ text: '正文。', rules: ['factAnchor'], context: {} });
  assert.ok(empty.includes('本章没有已确认的史实设定'));
});
