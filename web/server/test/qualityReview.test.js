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
  buildRevisionInstruction,
  normalizeModelFindings,
  mergeFindings,
  applyRevisions,
  repairChapterContinuity,
  buildContinuityReviewPrompt,
  reviewContinuityBlocking,
  summarize,
} = require('../services/agent/qualityReview');
const { splitParagraphs } = require('../services/agent/segmentWriter');

test('规则元数据：十二条、顺序固定、mode 只取 model/hybrid', () => {
  assert.equal(RULE_DEFS.length, 12);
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
    ]
  );
  for (const rule of RULE_DEFS) {
    assert.ok(['model', 'hybrid'].includes(rule.mode));
    assert.equal(typeof rule.name, 'string');
    assert.equal(typeof rule.description, 'string');
  }
});

test('直白情绪词：叙述段报 block，对白段不报', () => {
  const text = '杨平悲痛欲绝，扶着门框站了很久。\n\n“我悲痛欲绝。”';
  const { findings } = evaluateDeterministic({ text });
  const emotion = findings.filter((finding) => finding.ruleId === 'emotionAction');

  assert.equal(emotion.length, 1);
  assert.equal(emotion[0].paragraphIndex, 0);
  assert.equal(emotion[0].severity, 'block');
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
  assert.equal(findings[0].severity, 'block');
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

test('applyRevisions：原样返回不算修改，越权段落不能借模型回复改动', () => {
  const text = '第一段原文。\n\n第二段原文。';
  const same = applyRevisions(
    text,
    [{ paragraphIndex: 0, text: '第一段原文。' }],
    { requireChange: true, allowedIndexes: [0] }
  );
  assert.equal(same.applied, 0);
  assert.equal(same.rejected[0].reason, '改写与原段完全相同，不算已修复');

  const unauthorized = applyRevisions(
    text,
    [{ paragraphIndex: 1, text: '第二段被模型改掉了。' }],
    { requireChange: true, allowedIndexes: [0] }
  );
  assert.equal(unauthorized.applied, 0);
  assert.equal(unauthorized.rejected[0].reason, '段落不在本轮问题清单内');

  const allowed = applyRevisions(
    text,
    [{ paragraphIndex: 0, text: '第一段改过。' }],
    { requireChange: true, allowedIndexes: [0] }
  );
  assert.equal(allowed.applied, 1);
  assert.match(allowed.text, /第一段改过/);
});

test('summarize：显式 unresolved 的旧意见不能被同规则 applied 覆盖', () => {
  const finding = {
    ruleId: 'quantityDate',
    paragraphIndex: 3,
    evidence: '三日',
    severity: 'warn',
  };
  const out = summarize({
    findings: [finding],
    rules: ['quantityDate'],
    applied: [{ ruleId: 'quantityDate', paragraphIndex: 3 }],
    unresolved: [finding],
  });
  assert.equal(out.rules.find((rule) => rule.id === 'quantityDate').status, 'fail');
  assert.equal(out.findings[0].status, 'open');
  assert.equal(out.stats.fixedFindings, 0);
  assert.equal(out.stats.unresolvedFindings, 1);
});

test('交付前连续性修复：复读对白在最后一轮改好后不再阻断', async () => {
  const rows = Array.from(
    { length: 8 },
    (_, index) => `第${index}段叙述，他把手里的东西放到案上，等着门外的回答。`
  );
  rows[1] = '“城北那口井三年前就封了。”老周把炉钩子放下。';
  rows[5] = '“城北那口井三年前就封了。”他又重复了一遍。';
  const text = rows.join('\n\n');

  const out = await repairChapterContinuity({
    body: text,
    maxRounds: 1,
    revise: async ({ indexes }) => {
      assert.deepEqual(indexes, [1, 5]);
      return [
        {
          paragraphIndex: 5,
          text: '他抬头：“旧事不必再提，你只说那晚看见了谁。”',
        },
      ];
    },
  });

  assert.equal(out.initialBlocking, 1);
  assert.equal(out.finalBlocking, 0);
  assert.equal(out.applied, 1);
  assert.equal(out.rounds, 1);
  assert.match(out.text, /旧事不必再提/);
  assert.doesNotMatch(out.text, /城北那口井三年前就封了。”他又重复/);
});

test('交付前连续性修复：重复入场改成进场后的动作后解除阻断', async () => {
  const rows = [
    '天光大亮，堡外一骑先到壕边，马上的人一身皂衣，仰头朝垛口喊话。',
    '老苍头开了耳房的门，抬头等候司马朗的吩咐。',
    '司马朗看见门外那皂衣人，说：“开侧门，只放他一个进来。”',
    '司马防走到案前，翻开夜哨簿，一页一页看得很慢。',
    '司马朗站在案侧，把夜里的事低声说了一遍。',
    '门外忽然有人叩了三下铜环，正是方才那皂衣人。老苍头引他进来。',
    '院里的风从门缝里灌进来，吹得灯焰晃了晃。',
    '司马防抬起头，等着来人开口。',
  ];

  const out = await repairChapterContinuity({
    body: rows.join('\n\n'),
    characters: ['司马朗', '司马防', '老苍头'],
    maxRounds: 1,
    revise: async ({ indexes }) => {
      assert.deepEqual(indexes, [2, 5]);
      return [
        {
          paragraphIndex: 5,
          text: '皂衣人走到案前，朝司马防叉手行礼，随后从怀中取出一枚封了漆的简，双手递上。',
        },
      ];
    },
  });

  assert.equal(out.initialBlocking, 1);
  assert.equal(out.finalBlocking, 0);
  assert.equal(out.applied, 1);
  assert.match(out.text, /皂衣人走到案前/);
});

test('交付前连续性修复：多处材质冲突一次全部放开并修完', async () => {
  const rows = Array.from(
    { length: 9 },
    (_, index) => `第${index}段里众人仍在门洞里说话，灯焰被风吹得晃了一下。`
  );
  rows[1] = '杜衡把符传的两片木牍合起来，递到司马朗手里。';
  rows[4] = '司马朗低头看那纸色，印色新得发亮。';
  rows[7] = '司马防又问起纸的边角，说这纸新得不正常。';
  const text = rows.join('\n\n');
  let reviseCalls = 0;

  const out = await repairChapterContinuity({
    body: text,
    characters: ['司马朗', '杜衡', '司马防'],
    maxRounds: 1,
    revise: async ({ indexes }) => {
      reviseCalls += 1;
      assert.deepEqual(indexes, [1, 4, 7], '所有冲突段都应在第一轮允许修改');
      return [
        { paragraphIndex: 4, text: '司马朗低头看那木牍，封泥的颜色新得发亮。' },
        { paragraphIndex: 7, text: '司马防又问起木牍的边角，说这封泥新得不正常。' },
      ];
    },
  });

  assert.equal(reviseCalls, 1);
  assert.equal(out.initialBlocking, 2);
  assert.equal(out.finalBlocking, 0);
  assert.equal(out.applied, 2);
});

test('交付前连续性修复：模型仍复读时保留阻断，不假装修好', async () => {
  const rows = Array.from(
    { length: 8 },
    (_, index) => `第${index}段叙述，他把手里的东西放到案上，等着门外的回答。`
  );
  rows[1] = '“城北那口井三年前就封了。”老周把炉钩子放下。';
  rows[5] = '“城北那口井三年前就封了。”他又重复了一遍。';
  const text = rows.join('\n\n');

  const out = await repairChapterContinuity({
    body: text,
    maxRounds: 1,
    revise: async () => [
      { paragraphIndex: 5, text: '“城北那口井三年前就封了。”他还是这么说。' },
    ],
  });

  assert.ok(out.finalBlocking >= 1);
  assert.equal(out.report.blocking[0].kind, 'repeat_quote');
});

test('交付前连续性修复：第一轮已应用但未修完时允许第二轮', async () => {
  const rows = Array.from(
    { length: 8 },
    (_, index) => `第${index}段叙述，他把手里的东西放到案上，等着门外的回答。`
  );
  rows[1] = '“城北那口井三年前就封了。”老周把炉钩子放下。';
  rows[5] = '“城北那口井三年前就封了。”他又重复了一遍。';
  let calls = 0;

  const out = await repairChapterContinuity({
    body: rows.join('\n\n'),
    maxRounds: 2,
    revise: async () => {
      calls += 1;
      return [
        {
          paragraphIndex: 5,
          text:
            calls === 1
              ? '“城北那口井三年前就封了。”他低声又说了一次。'
              : '“旧事不必再提。”他抬起头，“你只说那晚看见了谁。”',
        },
      ];
    },
  });

  assert.equal(calls, 2);
  assert.equal(out.rounds, 2);
  assert.equal(out.finalBlocking, 0);
  assert.match(out.text, /旧事不必再提/);
});

test('交付前连续性修复：作者原段不交给模型改写', async () => {
  const rows = Array.from(
    { length: 8 },
    (_, index) => `第${index}段叙述，他把手里的东西放到案上，等着门外的回答。`
  );
  rows[1] = '“城北那口井三年前就封了。”老周把炉钩子放下。';
  rows[5] = '“城北那口井三年前就封了。”他又重复了一遍。';

  let calls = 0;
  const out = await repairChapterContinuity({
    body: rows.join('\n\n'),
    protectedText: rows[5],
    maxRounds: 1,
    revise: async ({ indexes }) => {
      calls += 1;
      assert.deepEqual(indexes, [1, 5]);
      return [
        { paragraphIndex: 5, text: '“这句已经改过。”他说。' },
        { paragraphIndex: 1, text: '老周把炉钩子放下，低声换了个话题，不再提那口井。' },
      ];
    },
  });

  assert.equal(calls, 1);
  assert.ok(out.rejected.some((row) => row.reason === 'user_text'));
  assert.equal(out.applied, 1, '只允许改非作者原文的另一侧');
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

test('mergeFindings：不同冲突另一侧不拼接，同一侧的双侧证据保留', () => {
  const left = {
    ruleId: 'factContinuity',
    paragraphIndex: 1,
    evidence: '门房接过纸卷',
    otherParagraphIndex: 0,
    otherEvidence: '他先递上一枚木符',
    severity: 'block',
  };
  const different = {
    ...left,
    otherParagraphIndex: 5,
    otherEvidence: '后来他又取出一枚铜牌',
  };
  const mergedDifferent = mergeFindings([left], [different]);
  assert.equal(mergedDifferent[0].otherParagraphIndex, 0, '保留严重度更高的原条目，不混拼');
  assert.equal(mergedDifferent[0].otherEvidence, left.otherEvidence);

  const sameSide = {
    ...left,
    evidence: '门房接过纸卷，低头看了一眼',
    otherEvidence: '他先递上一枚木符，隔着门缝送进去',
  };
  const mergedSame = mergeFindings([left], [sameSide]);
  assert.equal(mergedSame[0].otherParagraphIndex, 0);
  assert.equal(mergedSame[0].otherEvidence, sameSide.otherEvidence);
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

test('数量/日期矛盾：双侧证据齐全才进入自动修订，严重度保持不变', () => {
  const text = '他带了四十人出城。\n\n到了城外，只剩四十七人。';
  const raw = {
    findings: [
      {
        ruleId: 'quantityDate',
        verdict: 'fail',
        paragraphIndex: 1,
        evidence: '到了城外，只剩四十七人',
        otherParagraphIndex: 0,
        otherEvidence: '他带了四十人出城',
        suggestion: '保留出城人数，把四十七改成四十',
      },
      {
        ruleId: 'factContinuity',
        verdict: 'fail',
        paragraphIndex: 0,
        evidence: '他带了四十人出城',
        otherParagraphIndex: 1,
        otherEvidence: '到了城外，只剩四十七人',
        suggestion: '统一人数',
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
  const byRule = Object.fromEntries(findings.map((item) => [item.ruleId, item]));
  assert.equal(byRule.quantityDate.otherParagraphIndex, 0);
  assert.equal(byRule.factContinuity.otherParagraphIndex, 1);
});

test('跨段矛盾：另一侧证据缺失、伪造或同段时整条丢弃并计数', () => {
  const text = '他先递上一枚木符。\n\n门缝里递出来的却是一卷纸。\n\n他把木符收好。';
  const base = {
    ruleId: 'factContinuity',
    verdict: 'fail',
    evidence: '门缝里递出来的却是一卷纸',
  };
  const raw = {
    findings: [
      { ...base, otherEvidence: '' },
      { ...base, otherEvidence: '前文写的是一枚玉符' },
      { ...base, otherEvidence: '门缝里递出来的却是一卷纸' },
      { ...base, otherEvidence: '他先递上一枚木符' },
      {
        ...base,
        evidence: '他先递上一枚木符',
        conflictScope: 'same_paragraph',
        otherEvidence: '',
      },
    ],
  };

  const out = normalizeModelFindings(raw, { text, rules: ['factContinuity'] });
  assert.equal(out.findings.length, 2);
  assert.equal(out.dropped, 3, '缺另一侧、伪造另一侧、复制同一句冒充另一侧都丢弃；明确标注的同段矛盾保留');
  const cross = out.findings.find((item) => item.conflictScope === 'cross_paragraph');
  const same = out.findings.find((item) => item.conflictScope === 'same_paragraph');
  assert.equal(cross.paragraphIndex, 1);
  assert.equal(cross.otherParagraphIndex, 0);
  assert.equal(same.otherParagraphIndex, null);
});

test('跨段矛盾修订指令：两侧原文、段号和双侧改写权都开放', () => {
  const text = '他先递上一枚木符，隔着门缝送进去。\n\n门房接过纸卷，低头看了一眼。\n\n他在门外等了很久。';
  const findings = [
    {
      ruleId: 'factContinuity',
      paragraphIndex: 1,
      evidence: '门房接过纸卷',
      otherParagraphIndex: 0,
      otherEvidence: '他先递上一枚木符',
      detail: '符传材质前后不一致',
      suggestion: '统一为木符',
      severity: 'block',
    },
  ];

  const prompt = buildRevisionInstruction({ findings, text, round: 2 });
  assert.match(prompt, /【第 0 段】/);
  assert.match(prompt, /【第 1 段】/);
  assert.match(prompt, /他先递上一枚木符/);
  assert.match(prompt, /门房接过纸卷/);
  assert.match(prompt, /冲突另一侧：第 0 段/);
  assert.match(prompt, /必要时同时返回两侧 revisions/);
  assert.match(prompt, /只能来自下面列出的序号/);

  const parsed = normalizeModelFindings(
    {
      findings: [
        {
          ruleId: 'factContinuity',
          verdict: 'fail',
          evidence: '门房接过纸卷',
          otherEvidence: '他先递上一枚木符',
          suggestion: '统一为木符',
        },
      ],
    },
    { text, rules: ['factContinuity'] }
  );
  const rebuilt = buildRevisionInstruction({
    findings: parsed.findings,
    text,
    round: 2,
  });
  assert.match(rebuilt, /【第 0 段】/);
  assert.match(rebuilt, /【第 1 段】/);
});

test('判定与改写提示词：人物位置跳变要查移动过程，并允许在另一侧补过渡', () => {
  const text =
    '杨平站在门楼垛口后头，风从墙外头吹上来。\n\n杨平已经站在门楼下，抬头看着那几个族人。';
  const judge = buildJudgePrompt({ text, rules: ['factContinuity'] });
  assert.match(judge, /人物是否在门楼\/门洞\/门外\/墙根/);
  assert.match(judge, /同一处之内的转身、抬手、走两步、走到旁边不算跳变/);
  assert.match(judge, /otherEvidence/);

  const findings = [
    {
      ruleId: 'factContinuity',
      paragraphIndex: 0,
      evidence: '杨平站在门楼垛口后头',
      otherParagraphIndex: 1,
      otherEvidence: '杨平已经站在门楼下',
      detail: '人物从垛口到门楼下没有移动过程',
      suggestion: '在后一段补上下楼的动作',
      severity: 'block',
      conflictScope: 'cross_paragraph',
    },
  ];
  const revision = buildRevisionInstruction({ findings, text, round: 1 });
  assert.match(revision, /【第 0 段】/);
  assert.match(revision, /【第 1 段】/);
  assert.match(revision, /优先在换位置的那一侧补一句可见的移动、上下楼、进出或场景转换/);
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

function fakeBlockingReport() {
  const issues = [
    {
      kind: 'identity_conflict',
      evidence: '第 41 段证据',
      paragraph: 40,
      against: 12,
      blocking: true,
    },
    {
      kind: 'space_continuity',
      evidence: '第 56 段证据',
      paragraph: 55,
      against: 50,
      blocking: true,
    },
  ];
  return {
    issues,
    blocking: issues.filter((item) => item.blocking),
    warnings: [],
  };
}

const REVIEW_BODY = Array.from({ length: 60 }, (_, i) => `第${i + 1}段正文。`).join('\n\n');

test('连续性复核：逐对带上前后两段原文，模型明确判假的才降级', async () => {
  const report = fakeBlockingReport();
  let captured = null;
  const out = await reviewContinuityBlocking({
    body: REVIEW_BODY,
    report,
    review: async (prompt) => {
      captured = prompt;
      return {
        verdicts: [
          { index: 0, contradiction: false, reason: '这是簿册追记' },
          { index: 1, contradiction: true, reason: '人已出门又无交代回到门内' },
        ],
      };
    },
  });

  assert.match(captured.user, /第 13 段/);
  assert.match(captured.user, /第 41 段/);
  assert.equal(out.reviewed, 2);
  assert.equal(out.dismissed.length, 1);
  assert.equal(out.confirmed.length, 1);
  assert.equal(out.report.blocking.length, 1);
  assert.equal(out.report.warnings.length, 1);
  assert.equal(out.report.warnings[0].dismissedByReview, true);
  assert.equal(out.report.warnings[0].reviewReason, '这是簿册追记');
});

test('连续性复核：漏答、非布尔结论、模型异常都保持阻断，不静默放行', async () => {
  const report = fakeBlockingReport();
  const missing = await reviewContinuityBlocking({
    body: REVIEW_BODY,
    report,
    review: async () => ({ verdicts: [] }),
  });
  assert.equal(missing.confirmed.length, 2);
  assert.equal(missing.unresolved.length, 2);

  const wrongType = await reviewContinuityBlocking({
    body: REVIEW_BODY,
    report,
    review: async () => ({
      verdicts: [
        { index: 0, contradiction: 'false' },
        { index: 1, contradiction: false },
      ],
    }),
  });
  assert.equal(wrongType.confirmed.length, 1);
  assert.equal(wrongType.unresolved[0].index, 0);

  await assert.rejects(
    reviewContinuityBlocking({
      body: REVIEW_BODY,
      report,
      review: async () => {
        throw new Error('timeout');
      },
    }),
    /timeout/
  );
});

test('连续性复核：没有阻断项时不调模型', async () => {
  let called = false;
  const out = await reviewContinuityBlocking({
    body: REVIEW_BODY,
    report: { issues: [], blocking: [], warnings: [] },
    review: async () => {
      called = true;
      return {};
    },
  });
  assert.equal(called, false);
  assert.equal(out.reviewed, 0);
  assert.deepEqual(out.confirmed, []);
});
