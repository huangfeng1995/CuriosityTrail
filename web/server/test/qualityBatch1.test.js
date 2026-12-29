'use strict';

/**
 * 质量专项第一批（T1–T5）的回归。
 *
 * 只跑纯逻辑，不碰数据库、不调模型：
 *   - 重复候选不再拦交付，逐对追问含义；
 *   - 卡面外用词（监生/官家/号舍/会试）能报出，正确称谓可放行；
 *   - 因果缺口与人物首现只作候选提示，不参与 pass/fail；
 *   - 新增 5 条自审规则的 fail/pass 分支与严重度上限；
 *   - C1–C3 加分项单独计分，不影响 overall；
 *   - 1/2 号基准元数据与正文占位（不得编造正文）。
 */

const test = require('node:test');
const assert = require('node:assert');

const fs = require('node:fs');
const path = require('node:path');

const {
  RULE_DEFS,
  RULE_SEVERITY_CAP,
  evaluateDeterministic,
  evaluateAnchors,
  buildJudgePrompt,
  normalizeModelFindings,
} = require('../services/agent/qualityReview');
const { DEFAULT_CONFIG, RULE_LABELS } = require('../services/agent/qualityConfig');
const { evaluate, checkDuplicate } = require('../services/quality/gate');
const { normalizeRules } = require('../services/pipeline/anchors');
const { checkAnchors } = require('../services/pipeline/anchorCheck');
const { judge, BONUS_ITEMS } = require('../services/baseline/judge');
const { listBaselineSamples } = require('../services/baseline/cases');
const {
  validatePlanBrief,
  formatPlanBrief,
  briefCoverage,
} = require('../services/agent/planBrief');
const { measureText, SAMPLE_PROPER_NOUNS } = require('../services/baseline/profile');
const { loadBaseline } = require('./fixtures/quality/loadBaseline');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/baseline/sample.md');
const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');
const fixtureWords = measureText(fixtureText).words;

const NEW_RULES = [
  'repetitionMeaning',
  'causalChain',
  'characterIntro',
  'onstageOpponent',
  'sceneDelta',
];

// ---------------------------------------------------------------------------
// 重复：只提示、不拦交付
// ---------------------------------------------------------------------------

test('重复候选：同一句出现四次也只列疑似对，不 block，逐对问含义', () => {
  const sentence = '他把锁扣重新扣了一遍，今天还是没有扣严。';
  const text = [
    sentence,
    '窗外起了风。',
    '王先生把折角推回来。',
    sentence,
    '族叔在门口站了一会儿。',
    sentence,
    sentence,
  ].join('\n\n');

  const check = checkDuplicate(text);
  assert.strictEqual(check.status, 'fail');
  assert.strictEqual(check.blocking, false, '重复不允许拦交付');
  assert.ok(check.candidates.length >= 3, `应逐对给出疑似对，实际 ${check.candidates.length}`);
  for (const pair of check.candidates) {
    assert.match(pair.question, /含义一样吗/);
    assert.strictEqual(typeof pair.first, 'number');
    assert.strictEqual(typeof pair.second, 'number');
  }

  const result = evaluate({ text, chapterWords: measureText(text).words });
  assert.strictEqual(result.status, 'pass', '只有重复时仍可交付');
  const duplicate = result.checks.find((item) => item.id === 'duplicate');
  assert.strictEqual(duplicate.blocking, false);
  assert.ok(result.reasons.every((reason) => reason.severity === 'warn'));
});

test('重复候选：同一交付动作重复，改为成对提示而不是按次数判违规', () => {
  const text = [
    '他把底稿递给王先生，没有松手。',
    '王先生把纸角折回来，又推回桌面。',
    '他把底稿递给王先生，这次松了手。',
  ].join('\n\n');

  const check = checkDuplicate(text);
  const transfer = check.candidates.filter((item) => item.kind === 'transfer');
  assert.strictEqual(transfer.length, 1, '两次交付应组成一对候选');
  assert.match(transfer[0].question, /含义一样吗/);
  assert.strictEqual(check.blocking, false);
});

// ---------------------------------------------------------------------------
// 卡面外用词
// ---------------------------------------------------------------------------

const TERM_CARD_ANCHOR = {
  id: 'a-term-card',
  status: 'active',
  confidence: 'sourced',
  immutable: 1,
  subject: '辽代官制称谓',
  claim: '辽代称国子生，不称监生；称陛下/郎主，不称官家',
  rules: [
    {
      rule_type: 'term_outside_card',
      params: {
        terms: ['监生', '官家', '号舍', '会试'],
        allow_near: ['国子生', '陛下', '郎主'],
      },
    },
  ],
};

test('卡面外用词：监生/官家命中即报，同句正确称谓放行', () => {
  const hits = checkAnchors([TERM_CARD_ANCHOR], 1, [
    { id: 'b1', content: '他由监生入仕。官家没有回话。' },
  ]);
  assert.strictEqual(hits.length, 2, `应报出两处卡面外用词，实际 ${JSON.stringify(hits)}`);
  assert.ok(hits.every((hit) => hit.ruleType === 'term_outside_card'));

  const allowed = checkAnchors([TERM_CARD_ANCHOR], 1, [
    { id: 'b1', content: '他由国子生入仕。陛下没有回话。' },
  ]);
  assert.deepStrictEqual(allowed, [], '卡面内正确称谓不应误报');
});

test('卡面外用词：走自审锚点时会带 block 严重度（有出处且不可改）', () => {
  const findings = evaluateAnchors({
    text: '他由监生入仕。',
    anchors: [TERM_CARD_ANCHOR],
    chapterSeq: 1,
  });
  assert.strictEqual(findings.length, 1);
  assert.strictEqual(findings[0].ruleId, 'factAnchor');
  assert.strictEqual(findings[0].severity, 'block');
  assert.match(findings[0].detail, /国子生/);
});

test('卡面外用词：没有词表的规则按坏规则丢弃，退为 manual_only', () => {
  const normalized = normalizeRules([
    { rule_type: 'term_outside_card', params: { terms: [' ', ''] } },
  ]);
  assert.deepStrictEqual(normalized.rules, [{ rule_type: 'manual_only', params: {} }]);
  assert.ok(normalized.dropped.some((item) => item.includes('缺词表')));
});

// ---------------------------------------------------------------------------
// 因果 / 人物首现候选
// ---------------------------------------------------------------------------

test('因果候选：烧纸没有写何时点火，只作候选且不进入 findings', () => {
  const result = evaluateDeterministic({ text: '他在坟前烧纸。\n\n风把纸灰吹起来。' });
  const causal = result.candidates.filter((item) => item.ruleId === 'causalChain');
  assert.strictEqual(causal.length, 1);
  assert.strictEqual(causal[0].candidate, true);
  assert.match(causal[0].detail, /烧纸/);
  assert.ok(!result.findings.some((item) => item.ruleId === 'causalChain'), '候选不能算 fail');
});

test('首现候选：人物第一次出场只有姓名年龄，提示补形象', () => {
  const result = evaluateDeterministic({
    text: '杨平今年十八岁。\n\n他沿河岸慢慢走。',
    context: { characters: [{ name: '杨平' }] },
  });
  const intro = result.candidates.filter((item) => item.ruleId === 'characterIntro');
  assert.strictEqual(intro.length, 1);
  assert.match(intro[0].detail, /杨平/);
  assert.strictEqual(intro[0].candidate, true);
});

test('判定提示词带上确定性候选，但说明只是提示', () => {
  const prompt = buildJudgePrompt({
    text: '他在坟前烧纸。',
    rules: ['causalChain'],
    context: {},
  });
  assert.match(prompt, /确定性候选/);
  assert.match(prompt, /causalChain/);
  assert.match(prompt, /不代表结论/);
});

// ---------------------------------------------------------------------------
// 新增 5 条规则：fail / pass 分支与严重度上限
// ---------------------------------------------------------------------------

test('新增 5 条规则已登记、默认开启、标签齐备、严重度上限为 warn', () => {
  for (const id of NEW_RULES) {
    assert.ok(RULE_DEFS.some((rule) => rule.id === id), `RULE_DEFS 缺 ${id}`);
    assert.strictEqual(DEFAULT_CONFIG.rules[id], true, `${id} 默认应开启`);
    assert.strictEqual(typeof RULE_LABELS[id], 'string');
    assert.strictEqual(RULE_SEVERITY_CAP[id], 'warn', `${id} 不能升成硬伤`);
  }
});

test('新增 5 条规则：证据逐字命中才收，fail 进建议、pass 不进', () => {
  const text = '他把门推开。';
  for (const ruleId of NEW_RULES) {
    const fail = normalizeModelFindings(
      {
        findings: [
          { ruleId, verdict: 'fail', evidence: '他把门推开。', suggestion: '补一句触发' },
        ],
      },
      { text, rules: [ruleId] }
    );
    assert.strictEqual(fail.findings.length, 1, `${ruleId} 的 fail 应被收下`);
    assert.strictEqual(fail.findings[0].severity, 'warn');

    const pass = normalizeModelFindings(
      { findings: [{ ruleId, verdict: 'pass' }] },
      { text, rules: [ruleId] }
    );
    assert.strictEqual(pass.findings.length, 0, `${ruleId} 的 pass 不应产生意见`);
  }
});

// ---------------------------------------------------------------------------
// C1–C3 加分项
// ---------------------------------------------------------------------------

function allManualPass() {
  return {
    A1: 'pass',
    A2: 'pass',
    A3: 'pass',
    A6: 'pass',
    B1: 'pass',
    B2: 'pass',
    B3: 'pass',
    B4: 'pass',
    B5: 'pass',
    B6: 'pass',
  };
}

test('C1–C3 只计加分，不改变整体合格判定', () => {
  assert.deepStrictEqual(BONUS_ITEMS.map((item) => item.id), ['C1', 'C2', 'C3']);

  const base = {
    properNouns: SAMPLE_PROPER_NOUNS,
    chapterWords: fixtureWords,
    manual: allManualPass(),
  };
  const withoutBonus = judge(fixtureText, base);
  const withBonus = judge(fixtureText, {
    ...base,
    bonus: { C1: 'pass', C2: 'pass', C3: 'pass' },
  });
  const withBonusFail = judge(fixtureText, {
    ...base,
    bonus: { C1: 'fail', C2: 'fail', C3: 'fail' },
  });

  assert.strictEqual(withoutBonus.overall, 'pass');
  assert.strictEqual(withBonus.overall, withoutBonus.overall, '加分项不能改变合格结论');
  assert.strictEqual(withBonus.bonusScore, 3);
  assert.deepStrictEqual(withBonus.bonusPassedIds, ['C1', 'C2', 'C3']);
  assert.strictEqual(withBonusFail.overall, withoutBonus.overall);
  assert.strictEqual(withBonusFail.bonusScore, 0);
});

// ---------------------------------------------------------------------------
// 当面戏 brief
// ---------------------------------------------------------------------------

test('brief 接受 onstage 条目，并进入硬覆盖与写手约束', () => {
  const validated = validatePlanBrief({
    items: [
      {
        kind: 'onstage',
        text: '萧得里哥当面追问箱子里藏什么，主角交出半页底稿',
        keywords: ['萧得里哥', '底稿'],
        source: '本章大纲',
      },
    ],
  });
  assert.strictEqual(validated.ok, true);
  const item = validated.brief.items.find((entry) => entry.kind === 'onstage');
  assert.ok(item, 'onstage 条目应保留');
  assert.strictEqual(item.id, 'OS1');

  const formatted = formatPlanBrief(validated.brief);
  assert.match(formatted, /当面戏/);
  assert.match(formatted, /萧得里哥/);

  const coverage = briefCoverage(validated.brief, {
    beats: [
      {
        id: 'B1',
        goal: '萧得里哥当面追问箱子里藏什么，主角交出半页底稿',
        obstacle: '萧得里哥挡在门口不放他走',
        cost: '失去半页底稿',
        infoGain: '他知道对方已经起疑',
        endHook: '箱子还没有打开',
        delta: { variable: '处境', from: '被追问', to: '交出底稿' },
      },
    ],
  });
  assert.ok(coverage.covered.includes('OS1'), '拍表写到对手与底稿后应算覆盖');
});

// ---------------------------------------------------------------------------
// 基准元数据与正文占位
// ---------------------------------------------------------------------------

test('1 号基准：内耗型、只覆盖内耗型，批注要点齐全', () => {
  const samples = listBaselineSamples();
  const first = samples.find((item) => item.id === 'baseline-1-inner-conflict');
  assert.ok(first, '应有 1 号基准');
  assert.strictEqual(first.type, '内耗型');
  assert.match(first.scope, /不推及全书/);
  const notes = first.annotations.map((item) => item.text).join('\n');
  for (const keyword of ['锁扣', '折角', '压箱底', '写给主考还是官家', '烧纸', '族叔', '会试', '监生', '官家', '号舍', '宁江州', '内心独白', '可总得有人写', '萧得里哥', '底稿']) {
    assert.ok(notes.includes(keyword), `1 号批注缺关键词：${keyword}`);
  }
});

test('2 号基准：只登记指标与结构，不保存全文', () => {
  const second = listBaselineSamples().find((item) => item.id === 'baseline-2-yangping-snow-deer');
  assert.ok(second, '应预留 2 号基准');
  assert.deepStrictEqual(second.metrics, {
    paragraphs: 45,
    paragraphMean: 112,
    sentenceAvg: 29.5,
    shortSentenceRatio: 12.3,
  });
  assert.strictEqual(second.textAvailable, false);
  assert.match(second.textNote, /公开/);
});

test('1/2 号正文只有占位注释：loader 判不可用，不能拿占位文字跑分', () => {
  for (const id of ['baseline-1-inner-conflict', 'baseline-2-yangping-snow-deer']) {
    const loaded = loadBaseline(id);
    assert.strictEqual(loaded.available, false, `${id} 还没拿到正文`);
    assert.strictEqual(loaded.text, null);
    assert.match(loaded.reason, /占位|待提供/);
  }
});
