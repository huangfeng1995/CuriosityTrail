'use strict';

/**
 * 写手 → 资料员：开写前取材。
 *
 * 盯住四件事：
 *   1. 请求由 brief 机械生成，写清本章缺什么；
 *   2. 资料员的返回必须过实体接地，卡外名字、没出处、泛称一律拒绝；
 *   3. 可用项落库后能跨章复用，同一章重跑不重复问；
 *   4. 调用有预算：复用拍表/没有大纲/本章已取过都不再调用。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv } = require('./helpers');
const env = setupTempEnv();

const db = require('../database');
const researchPull = require('../services/agent/researchPull');

let userId;
let workId;

const CORPUS = '杨平与司马懿在温县山中打猎，回城途经司马府。司马防在堂上等他们。';

test.before(async () => {
  await db.ready;
  userId = crypto.randomUUID();
  workId = crypto.randomUUID();
  const ts = new Date().toISOString();
  await db.run(
    'INSERT INTO users (id, phone, nickname, created_at) VALUES (?, ?, ?, ?)',
    [userId, '13900000002', '取材测试', ts]
  );
  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, template, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
    [workId, userId, '取材测试作品', '历史', '', '', 5000, ts, ts]
  );
});

test.after(async () => {
  env.cleanup();
});

test('请求由 brief 机械生成：写清本章缺的具名素材与必须到场的人', () => {
  const request = researchPull.buildResearchRequest({
    outline: '杨平随父亲赴许都，在司马府告别。',
    brief: {
      items: [
        { kind: 'mustPresent', text: '司马防到场并当面托付', inferred: false },
        { kind: 'loss', text: '交出犀角弓', inferred: false },
        { kind: 'mustPresent', text: '司马朗随行', inferred: true },
      ],
    },
    cached: [{ name: '温县' }, { name: '司空府' }],
  });

  assert.match(request, /具名配角、地名\/官署、制度词、道具/);
  assert.match(request, /杨平随父亲赴许都/);
  assert.match(request, /司马防到场并当面托付/);
  assert.match(request, /交出犀角弓/);
  assert.ok(!request.includes('司马朗随行'), 'inferred 项不能当成硬需求');
  assert.match(request, /已入库可复用（不要重复列，写手会直接看到）：温县、司空府/);
  assert.match(request, /找不到就明说没有，不要编/);
});

test('资料员返回：卡外名字、没出处、泛称一律拒绝，可用项带出处', () => {
  const out = researchPull.validateResearchReply(
    {
      items: [
        { name: '司马懿', kind: 'person', source: '人物卡', evidence: '司马懿', useFor: 'B1 同行议论' },
        { name: '温县', kind: 'place', source: '设定', evidence: '温县山中打猎' },
        { name: '司马府', kind: 'office', source: '设定' },
        { name: '曹阿瞒', kind: 'person', source: '人物卡', evidence: '曹操' },
        { name: '许都', kind: 'place', source: '网页' },
        { name: '父亲', kind: 'person', source: '人物卡' },
      ],
      missing: [{ kind: 'office', what: '传诏的具体官署', why: '设定里只有司空府' }],
    },
    { corpus: CORPUS, cachedNames: ['杨平'] }
  );

  assert.deepStrictEqual(
    out.items.map((item) => item.name),
    ['司马懿', '温县', '司马府']
  );
  assert.strictEqual(out.items[0].evidence, '司马懿');
  assert.strictEqual(out.items[2].evidence, '', '没给摘句时不编原文');
  assert.ok(
    out.rejected.some((item) => item.name === '曹阿瞒' && item.reason === '卡外名字'),
    '卡外名字必须拒绝'
  );
  assert.ok(out.rejected.some((item) => item.name === '许都' && item.reason === '没有标出处'));
  assert.ok(out.rejected.some((item) => item.name === '父亲' && item.reason === '泛称不是专名'));
  assert.strictEqual(out.missing.length, 1);
});

test('资料员返回：与缓存同名的条目静默去重', () => {
  const out = researchPull.validateResearchReply(
    {
      items: [{ name: '司马懿', kind: 'person', source: '人物卡' }],
    },
    { corpus: CORPUS, cachedNames: ['司马懿'] }
  );
  assert.strictEqual(out.items.length, 0);
  assert.strictEqual(out.rejected.length, 0);
});

test('调用闸门：只在写手 + 大纲 + brief + 未取过时上场，最多一次', () => {
  const brief = { items: [{ kind: 'loss', text: '交出犀角弓' }] };
  const base = { planningEnabled: true, reusedPlan: false, planMode: 'outline', brief };

  assert.strictEqual(researchPull.researchGate({ ...base, planningEnabled: false }).reason, 'not_writer_chapter');
  assert.strictEqual(researchPull.researchGate({ ...base, reusedPlan: true }).reason, 'reused_plan');
  assert.strictEqual(researchPull.researchGate({ ...base, planMode: 'reference' }).reason, 'no_outline');
  assert.strictEqual(researchPull.researchGate({ ...base, brief: null }).reason, 'no_brief');
  assert.strictEqual(
    researchPull.researchGate({ ...base, cachedForChapter: [{ name: '司马懿' }] }).reason,
    'cached_chapter'
  );
  assert.strictEqual(
    researchPull.researchGate({ ...base, callsUsed: 1, maxCalls: 1 }).reason,
    'budget_exhausted'
  );
  assert.strictEqual(researchPull.researchGate(base).run, true);
});

test('写手块：可用项带出处，没有的明说；被拒绝的名字不进入写手提示', () => {
  const block = researchPull.researchWriterBlock({
    items: [
      { name: '司马懿', kind: 'person', source: '人物卡', evidence: '司马懿', useFor: 'B1' },
    ],
    reusable: [{ name: '温县', kind: 'place', source: '设定', evidence: '温县山中' }],
    missing: [{ kind: 'office', what: '传诏官署', why: '设定里没有' }],
    rejected: [{ name: '曹阿瞒', reason: '卡外名字' }],
  });

  assert.match(block, /配角·司马懿/);
  assert.match(block, /出处：人物卡（司马懿）/);
  assert.match(block, /资料员已入库、可复用的具名素材/);
  assert.match(block, /地名·温县｜出处：设定/);
  assert.match(block, /资料员确认没有的（不要编造）/);
  assert.match(block, /传诏官署/);
  assert.ok(!block.includes('曹阿瞒'), '卡外名字不能写进写手提示');
  assert.match(block, /清单外不得新增人名、地名、官署或制度词/);
});

test('过程条：先给「问」，再给可用项、没有与拒绝项', () => {
  const entry = researchPull.researchToolEntry({
    request: '本章需要：具名配角、地名/官署',
    items: [{ name: '温县', kind: 'place', source: '设定', evidence: '温县山中' }],
    missing: [{ kind: 'prop', what: '犀角弓', why: '设定里没有' }],
    rejected: [{ name: '曹阿瞒', reason: '卡外名字' }],
    calls: 1,
    reason: '',
  });

  assert.strictEqual(entry.tool, 'researcher');
  assert.strictEqual(entry.detail[0].label, '问');
  assert.ok(entry.detail.some((item) => item.label === '地名·温县' && item.text.includes('出处：设定')));
  assert.ok(entry.detail.some((item) => item.label === '没有·道具'));
  assert.ok(entry.detail.some((item) => item.label === '拒绝·曹阿瞒' && item.text === '卡外名字'));
  assert.match(entry.summary, /1 项可用/);
});

test('过程条：调用失败时说明原因，不假装「0 项可用」', () => {
  const entry = researchPull.researchToolEntry({
    request: '本章需要：具名配角',
    items: [],
    missing: [],
    rejected: [],
    calls: 1,
    reason: 'timeout',
  });
  assert.match(entry.summary, /超时/);
});

test('落库复用：同一作品同名只留一条，本章重跑直接命中缓存', async () => {
  const items = [
    { name: '司马懿', kind: 'person', source: '人物卡', evidence: '司马懿', useFor: 'B1' },
    { name: '温县', kind: 'place', source: '设定', evidence: '温县', useFor: 'B1' },
  ];
  const saved = await researchPull.persistResearchItems({
    userId,
    workId,
    chapterId: 'ch-1',
    items,
  });
  assert.strictEqual(saved, 2);

  const first = await researchPull.loadCachedResearch({ userId, workId, chapterId: 'ch-1' });
  assert.strictEqual(first.all.length, 2);
  assert.strictEqual(first.forChapter.length, 2);
  assert.strictEqual(
    first.forChapter.find((item) => item.name === '司马懿').source,
    '人物卡'
  );

  // 同一条目在下一章再取到：更新章节与出处，不新增行。
  await researchPull.persistResearchItems({
    userId,
    workId,
    chapterId: 'ch-2',
    items: [{ name: '司马懿', kind: 'person', source: '设定', evidence: '司马懿在堂上', useFor: 'B3' }],
  });
  const second = await researchPull.loadCachedResearch({ userId, workId, chapterId: 'ch-2' });
  assert.strictEqual(second.all.length, 2, '同名不重复入库');
  const picked = second.all.find((item) => item.name === '司马懿');
  assert.strictEqual(picked.source, '设定');
  assert.strictEqual(picked.evidence, '司马懿在堂上');
  assert.strictEqual(second.forChapter.length, 1);
});

test('生成：provider 返回 JSON 才算成功，解析失败按 invalid 回落', async () => {
  const calls = [];
  const provider = {
    async chat(options) {
      calls.push(options);
      return { content: JSON.stringify({ items: [], missing: [] }), usage: { total_tokens: 10 } };
    },
  };
  const ok = await researchPull.generateResearchReply({
    provider,
    systemPrompt: '人物卡：司马懿；设定：温县',
    request: '本章需要具名配角',
  });
  assert.ok(ok.parsed);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].jsonOutput, true);
  assert.match(String(calls[0].messages[0].content), /资料员/);
  assert.match(String(calls[0].messages[1].content), /本章需要具名配角/);

  const invalid = {
    async chat() {
      return { content: '不是 JSON' };
    },
  };
  const bad = await researchPull.generateResearchReply({
    provider: invalid,
    systemPrompt: '上下文',
    request: '要素材',
  });
  assert.strictEqual(bad.parsed, null);
  assert.strictEqual(bad.reason, 'invalid');

  const broken = {
    async chat() {
      throw new Error('上游挂了');
    },
  };
  const err = await researchPull.generateResearchReply({
    provider: broken,
    systemPrompt: '上下文',
    request: '要素材',
  });
  assert.strictEqual(err.reason, 'error');
});
