'use strict';

/**
 * 规划器读作品写法配置的单测。
 *
 * 盯三件事：
 *   1. 大纲模式的规划提示词用 sha256 钉死，防止无心改写悄悄漂移。
 *      无大纲模式的提示词在第 3 项里有意重写：去掉范文六类功能与固定
 *      配比，改成「AI 起草事件链、作者可改」，所以不再钉旧哈希。
 *      哈希取自改动前 HEAD:web/server/services/agent/beatPlan.js
 *      里 OUTLINE_PLAN_PROMPT 模板字符串的原文。
 *   2. 非默认配置真的改变规划：篇幅、每拍段数上限、全章段数区间、
 *      对白目标、targetChars 都跟着作品走。
 *   3. 配置缺失或写坏时回落默认，不让 undefined / NaN 进提示词。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const beatPlan = require('../services/agent/beatPlan');
const { resolveShapeProfile } = require('../services/agent/shapeProfile');

const {
  PLAN_PROMPT,
  OUTLINE_PLAN_PROMPT,
  buildPlanPrompt,
  buildOutlinePlanPrompt,
  resolvePlanProfile,
  validateBeatPlan,
  salvageBeatPlan,
  formatBeatPlan,
} = beatPlan;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * 改动前 HEAD 原文的哈希；质量专项第一批补入「当面戏」硬规则后同步更新：
 * OUTLINE_PLAN_PROMPT 从 1664 字变为 1774 字。仍钉死，防止无心改写悄悄漂移。
 */
const LEGACY_OUTLINE_HASH = '0df18a648b51f122f2447aefbaf8b0712e3e986a2e156576cc961f2d2b4d95cf';

function makePlan(paragraphs = 10) {
  return {
    chapterGoal: '主角查清旧案的第一条线索',
    protagonistIntent: '进庙查案',
    obstacle: '庙祝拦门',
    cost: '交出随身信物',
    hook: '照片背面写着主角的名字',
    avoidRepeat: [],
    mainType: '揭示',
    dialoguePercent: 18,
    beats: Array.from({ length: 4 }, (_, i) => ({
      id: `B${i + 1}`,
      type: i === 3 ? '揭示' : '行动',
      goal: `第${i + 1}拍的具体目标`,
      obstacle: `第${i + 1}拍遇到的阻碍`,
      cost: `第${i + 1}拍付出的代价`,
      delta: { variable: '处境', from: `原状${i + 1}`, to: `新处境${i + 1}` },
      infoGain: `第${i + 1}拍得到的新信息，至少八个字`,
      paragraphs,
      wordShare: 25,
      endHook: `第${i + 1}拍结束时的钩子`,
      // 大纲模式要求每拍显式给 entities；ground 为空时不做接地校验。
      entities: [],
    })),
  };
}

test('大纲规划提示词哈希钉死（含本轮当面戏规则）；无大纲提示词不再含范文模板', () => {
  assert.strictEqual(OUTLINE_PLAN_PROMPT.length, 1774);
  assert.strictEqual(sha256(OUTLINE_PLAN_PROMPT), LEGACY_OUTLINE_HASH);

  // 显式传默认 profile、空配置解析出的 profile，结果也必须完全相同。
  const emptyProfile = resolveShapeProfile('');
  assert.strictEqual(buildPlanPrompt(emptyProfile), PLAN_PROMPT);
  assert.strictEqual(buildOutlinePlanPrompt(emptyProfile), OUTLINE_PLAN_PROMPT);
  assert.strictEqual(buildPlanPrompt(null), PLAN_PROMPT);
  assert.strictEqual(buildOutlinePlanPrompt(undefined), OUTLINE_PLAN_PROMPT);

  // 无大纲模式是 AI 起草事件链，不得再出现六类功能与范文配比。
  assert.doesNotMatch(PLAN_PROMPT, /opening|discussion|identity|father|farewell|departure/);
  assert.doesNotMatch(PLAN_PROMPT, /范文实测配比/);
});

test('默认规划口径：4433 纯汉字、段均 98.5、单拍上限 12、全章 20–80、对白 14–27', () => {
  const p = resolvePlanProfile(resolveShapeProfile(''));
  assert.strictEqual(p.chapterWords, 5047);
  assert.strictEqual(p.chapterCjk, 4433);
  assert.strictEqual(p.meanCjk, 98.5);
  assert.strictEqual(p.maxParagraphsPerBeat, 12);
  assert.strictEqual(p.minTotalParagraphs, 20);
  assert.strictEqual(p.maxTotalParagraphs, 80);
  assert.strictEqual(p.totalBandLow, 35);
  assert.strictEqual(p.totalBandHigh, 65);
  assert.strictEqual(p.dialogueMin, 14);
  assert.strictEqual(p.dialogueMax, 27);
  assert.strictEqual(p.dialogueDefault, 18);
  assert.strictEqual(p.sampleLength, true);
  assert.strictEqual(p.sampleDialogue, true);
});

test('篇幅翻倍：纯汉字目标、targetChars 与段数上限跟着翻倍', () => {
  const profile = resolveShapeProfile({ chapterWords: 10000 });
  const p = resolvePlanProfile(profile);
  assert.strictEqual(p.chapterWords, 10000);
  assert.strictEqual(p.chapterCjk, Math.round((10000 * 4433) / 5047));
  assert.ok(p.maxParagraphsPerBeat >= 23, `单拍上限应约为 24，收到 ${p.maxParagraphsPerBeat}`);
  assert.ok(p.minTotalParagraphs >= 39, `全章下限应约为 40，收到 ${p.minTotalParagraphs}`);
  assert.ok(p.maxTotalParagraphs >= 158, `全章上限应约为 159，收到 ${p.maxTotalParagraphs}`);
  assert.strictEqual(p.sampleLength, false);

  const prompt = buildPlanPrompt(profile);
  assert.match(prompt, new RegExp(`纯汉字约 ${p.chapterCjk}`));
  assert.match(prompt, new RegExp(`targetChars ≈ wordShare × ${p.chapterCjk} / 100`));
  assert.match(prompt, /硬上限 \d+/);
  assert.ok(!/undefined|NaN|null/.test(prompt));

  // 同样的 4 拍 × 10 段，在万字体量下 targetChars 按新总量折算。
  const checked = validateBeatPlan(makePlan(10), { mode: 'outline', profile });
  assert.strictEqual(checked.ok, true, checked.errors.join('；'));
  const expectedFirst = Math.round((25 / 100) * p.chapterCjk);
  assert.strictEqual(checked.plan.beats[0].targetChars, expectedFirst);
});

test('段均调大：全章段数区间收窄，单拍上限按比例下降', () => {
  // 224.32 会按设置项的 0.1 步长归一化成 224.3（与 shapeProfile 一致）。
  const profile = resolveShapeProfile({ paragraphMean: 224.32 });
  const p = resolvePlanProfile(profile);
  assert.strictEqual(p.meanChars, 224.3);
  assert.strictEqual(p.meanCjk, 197);
  assert.ok(p.maxParagraphsPerBeat <= 7, `单拍上限应约为 6，收到 ${p.maxParagraphsPerBeat}`);
  // 折算值约 10 段，但 4 拍 × 每拍至少 3 段是硬下限，所以落在 12。
  assert.strictEqual(p.minTotalParagraphs, 12);
  assert.ok(p.maxTotalParagraphs <= 41, `全章上限应约为 40，收到 ${p.maxTotalParagraphs}`);

  const prompt = buildOutlinePlanPrompt(profile);
  assert.match(prompt, new RegExp(`每拍 3–${p.maxParagraphsPerBeat} 段`));
  assert.match(prompt, new RegExp(`全章合计 ${p.minTotalParagraphs}–${p.maxTotalParagraphs} 段`));
  assert.ok(!/undefined|NaN|null/.test(prompt));
});

test('段均极大导致整章装不下 4 拍时，全章下限退到 12 段而不是永远拒绝', () => {
  const profile = resolveShapeProfile({ chapterWords: 1500, paragraphMean: 300 });
  const p = resolvePlanProfile(profile);
  assert.strictEqual(p.totalParagraphs, 5);
  assert.strictEqual(p.minTotalParagraphs, 12);
  assert.ok(p.maxTotalParagraphs >= p.minTotalParagraphs);

  // 4 拍 × 3 段 = 12 段：这份计划在默认口径下会因不足 20 段被拒，
  // 在下限退到 12 段后应当通过。
  const checked = validateBeatPlan(makePlan(3), { mode: 'outline', profile });
  assert.strictEqual(checked.ok, true, checked.errors.join('；'));
});

test('对白区间跟随作品配置；下限高于上限时自动交换，默认目标夹进区间', () => {
  const profile = resolveShapeProfile({ dialogueRatioMin: 20, dialogueRatioMax: 40 });
  const p = resolvePlanProfile(profile);
  assert.strictEqual(p.dialogueMin, 20);
  assert.strictEqual(p.dialogueMax, 40);
  assert.strictEqual(p.dialogueDefault, 20, '18% 的默认目标要被抬进作者区间');
  assert.strictEqual(p.sampleDialogue, false);

  const prompt = buildPlanPrompt(profile);
  assert.match(prompt, /不得低于 20%，不得超过 40%/);
  assert.doesNotMatch(prompt, /范文实测 18%/);

  const checked = validateBeatPlan(makePlan(10), { mode: 'outline', profile });
  assert.strictEqual(checked.ok, true, checked.errors.join('；'));
  assert.strictEqual(checked.plan.dialoguePercent, 20);

  // 模型给 35 就保留 35；给 90 夹到 40；给 1 抬到 20。
  const at35 = validateBeatPlan({ ...makePlan(10), dialoguePercent: 35 }, { mode: 'outline', profile });
  assert.strictEqual(at35.plan.dialoguePercent, 35);
  const at90 = validateBeatPlan({ ...makePlan(10), dialoguePercent: 90 }, { mode: 'outline', profile });
  assert.strictEqual(at90.plan.dialoguePercent, 40);

  const reversed = resolvePlanProfile(
    resolveShapeProfile({ dialogueRatioMin: 45, dialogueRatioMax: 15 })
  );
  assert.strictEqual(reversed.dialogueMin, 15);
  assert.strictEqual(reversed.dialogueMax, 45);
});

test('非默认段数上限会用于校验与 salvage，不再用写死的 12', () => {
  // 万字体量下单拍上限约 24：给 18 段不应再被判越界。
  const profile = resolveShapeProfile({ chapterWords: 10000 });
  const accepted = validateBeatPlan(makePlan(18), { mode: 'outline', profile });
  assert.strictEqual(accepted.ok, true, accepted.errors.join('；'));

  const salvaged = salvageBeatPlan(makePlan(30), { mode: 'outline', profile });
  assert.ok(salvaged, '30 段的单拍应能被修复而不是整份放弃');
  assert.ok(
    salvaged.beats.every((beat) => beat.paragraphs <= resolvePlanProfile(profile).maxParagraphsPerBeat),
    'salvage 必须按新上限夹取'
  );
});

test('formatBeatPlan 跟随对白配置，默认输出不变', () => {
  const plan = validateBeatPlan(makePlan(10), { mode: 'outline' }).plan;
  const legacyBlock = formatBeatPlan(plan);
  assert.match(legacyBlock, /对白占比目标 14–27%（默认 18%，范文 17\.99%）/);
  assert.strictEqual(formatBeatPlan(plan, null), legacyBlock);

  const profile = resolveShapeProfile({ dialogueRatioMin: 20, dialogueRatioMax: 40 });
  const customBlock = formatBeatPlan(plan, profile);
  assert.match(customBlock, /对白占比目标 20–40%（未指定时按 20%）/);
  assert.doesNotMatch(customBlock, /范文 17\.99%/);
});

test('复用旧拍表时只重算篇幅口径，事件与选项原样保留', () => {
  const { reconcilePlanTargets } = beatPlan;
  const plan = validateBeatPlan(makePlan(10), { mode: 'outline' }).plan;
  const before = JSON.parse(JSON.stringify(plan));
  const custom = resolveShapeProfile({ chapterWords: 10000, dialogueRatioMin: 20, dialogueRatioMax: 40 });

  const result = reconcilePlanTargets(plan, custom);
  assert.strictEqual(result, plan, '原地返回同一份拍表');
  assert.deepStrictEqual(
    plan.beats.map((b) => ({ id: b.id, goal: b.goal, wordShare: b.wordShare, endHook: b.endHook })),
    before.beats.map((b) => ({ id: b.id, goal: b.goal, wordShare: b.wordShare, endHook: b.endHook })),
    '事件、份额与钩子不能动'
  );
  const p = resolvePlanProfile(custom);
  assert.strictEqual(plan.beats[0].targetChars, Math.round((25 / 100) * p.chapterCjk));
  assert.strictEqual(plan.dialoguePercent, 20);
  assert.strictEqual(
    plan.totalParagraphs,
    plan.beats.reduce((sum, b) => sum + b.paragraphs, 0)
  );

  // 改回默认配置后段数应重新折算；再重复调用则必须完全不变（幂等）。
  const snapshot = JSON.stringify(plan);
  reconcilePlanTargets(plan, resolveShapeProfile(''));
  assert.notStrictEqual(JSON.stringify(plan), snapshot, '刚才已按万字体量改过，这里应回到默认值');
  const defaultSnapshot = JSON.stringify(plan);
  reconcilePlanTargets(plan, resolveShapeProfile(''));
  assert.strictEqual(JSON.stringify(plan), defaultSnapshot, '重复调用必须幂等');
});

test('generateBeatPlan 把作品配置真正送进模型请求', async () => {
  const calls = [];
  const profile = resolveShapeProfile({ chapterWords: 10000, dialogueRatioMin: 20, dialogueRatioMax: 40 });
  const p = resolvePlanProfile(profile);
  const rawPlan = JSON.stringify(makePlan(10));

  const result = await beatPlan.generateBeatPlan({
    provider: {
      chat: async (payload) => {
        calls.push(payload);
        return { content: rawPlan, usage: null };
      },
    },
    systemPrompt: '你是规划器',
    instruction: '测试章节',
    planMode: 'outline',
    profile,
  });

  assert.strictEqual(result.plan !== null, true, result.errors.join('；'));
  assert.strictEqual(calls.length, 1);
  const system = calls[0].messages[0].content;
  // 大纲模式用「每拍段数 + 全章段数」表达体量；targetChars 由代码按配置折算。
  assert.match(
    system,
    new RegExp(`每拍 3–${p.maxParagraphsPerBeat} 段，全章合计 ${p.minTotalParagraphs}–${p.maxTotalParagraphs} 段`)
  );
  assert.match(system, /不得低于 20%，不得超过 40%/);
  assert.doesNotMatch(system, /每拍 3–12 段，全章合计 20–80 段/);

  // 不传 profile 时必须用默认提示词。
  const defaultCalls = [];
  await beatPlan.generateBeatPlan({
    provider: {
      chat: async (payload) => {
        defaultCalls.push(payload);
        return { content: rawPlan };
      },
    },
    systemPrompt: '你是规划器',
    instruction: '测试章节',
    planMode: 'outline',
  });
  assert.ok(defaultCalls[0].messages[0].content.includes(OUTLINE_PLAN_PROMPT));
});

test('非法或残缺 profile 一律回落默认，不出现 undefined / NaN', () => {
  for (const bad of [null, undefined, {}, { chapterWords: NaN }, { paragraphMean: 0 }]) {
    const p = resolvePlanProfile(bad);
    assert.strictEqual(p.chapterCjk, 4433);
    assert.strictEqual(p.maxParagraphsPerBeat, 12);
    const prompt = buildPlanPrompt(bad);
    assert.ok(!/undefined|NaN|null/.test(prompt));
    assert.strictEqual(prompt, PLAN_PROMPT);
  }
});
