'use strict';

/**
 * 资料员现场查的回归测试。
 *
 * 重点盯住「可信档」这条底线：
 *   - 有出处必须能对上真实检索结果，模型编的书名/网址不能算出处；
 *   - 对不上就降级为可推定，并把降级原因写进 notice；
 *   - 查不到必须明确写「查不到」，不能拿常识冒充有出处。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

const env = setupTempEnv();

const app = require('../app');
const { ready } = require('../database');
const aiConfig = require('../services/aiConfig');
const deepseekSearch = require('../services/search/deepseekSearch');
const lookup = require('../services/research/lookup');

let server;
let fakeModel;
let originalConfig;
let originalAvailable;
let originalSearch;

const EXTERNAL_HITS = [
  {
    title: '中国植物志·白桦',
    url: 'https://example.org/birch',
    snippet: '白桦树皮白色，纸质剥落，喜光耐寒。',
    date: '',
    rerankScore: 2,
    authority: 3,
  },
];

function evidence(overrides = {}) {
  return {
    lines: [],
    internalById: new Map(
      (overrides.internal || []).map((item) => [String(item.id), item])
    ),
    internalByTitle: new Map(
      (overrides.internal || []).map((item) => [item.title, item])
    ),
    externalByUrl: new Map(
      (overrides.external || []).map((item) => [item.url, item])
    ),
    externalByTitle: new Map(
      (overrides.external || []).map((item) => [item.title, item])
    ),
  };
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

  // 外部检索用固定结果，避免测试里去打假模型的 /v1/tools/search
  originalAvailable = deepseekSearch.available;
  originalSearch = deepseekSearch.search;
  deepseekSearch.available = () => true;
  deepseekSearch.search = async () => ({ ok: true, items: EXTERNAL_HITS, reason: '' });

  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  deepseekSearch.available = originalAvailable;
  deepseekSearch.search = originalSearch;
  if (originalConfig) aiConfig.updateConfig(originalConfig);
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 纯函数：查询词与可信档校验
// ---------------------------------------------------------------------------

test('选中文字压成检索词：去首尾标点，截 60 字', () => {
  assert.equal(lookup.buildQuery('「白桦」'), '白桦');
  assert.equal(lookup.buildQuery('  白桦，'), '白桦');
  assert.equal(lookup.buildQuery('白'.repeat(100)).length, 60);
});

test('有出处对不上检索结果时降级为可推定，不保留编的来源', () => {
  const ev = evidence({ internal: [], external: EXTERNAL_HITS });
  const result = lookup.validateLookupReply(
    {
      items: [
        {
          claim: '白桦是落叶乔木',
          confidence: 'sourced',
          sourceTitle: '《不存在的书》',
          url: 'https://fake.example/none',
          quote: '白桦是落叶乔木',
        },
      ],
    },
    ev,
    '白桦'
  );

  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].confidence, 'inferable');
  assert.equal(result.items[0].sourceUrl, '');
  assert.equal(result.items[0].sourceTitle, '');
  assert.equal(result.downgraded, 1);
});

test('有出处能对上外部检索时保留链接，摘句必须逐字命中', () => {
  const ev = evidence({ external: EXTERNAL_HITS });
  const result = lookup.validateLookupReply(
    {
      items: [
        {
          claim: '白桦树皮呈白色',
          confidence: 'sourced',
          url: 'https://example.org/birch',
          quote: '白桦树皮白色',
        },
        {
          claim: '白桦喜光',
          confidence: 'sourced',
          url: 'https://example.org/birch',
          quote: '这句话原文里没有',
        },
      ],
    },
    ev,
    '白桦'
  );

  assert.equal(result.items[0].confidence, 'sourced');
  assert.equal(result.items[0].sourceUrl, 'https://example.org/birch');
  assert.equal(result.items[0].sourceTitle, '中国植物志·白桦');
  assert.equal(result.items[0].quoteVerified, true);

  assert.equal(result.items[1].confidence, 'sourced');
  assert.equal(result.items[1].quote, '', '对不上的摘句要丢掉');
  assert.equal(result.items[1].quoteVerified, false);
});

test('查不到原样保留，不补来源', () => {
  const validated = lookup.validateLookupReply(
    {
      items: [
        {
          claim: '白桦在唐代文献里的记载',
          confidence: '查不到',
          basis: '素材库里没有唐代文献',
        },
      ],
    },
    evidence(),
    '白桦'
  );
  assert.equal(validated.items[0].confidence, 'missing');
  assert.equal(validated.items[0].label, '查不到');
  assert.equal(validated.items[0].sourceUrl, '');
});

test('模型什么都没给时兜底成一条「查不到」', () => {
  const validated = lookup.validateLookupReply({ items: [] }, evidence(), '白桦');
  assert.equal(validated.items.length, 1);
  assert.equal(validated.items[0].confidence, 'missing');
  assert.match(validated.items[0].claim, /没有查到/);
});

// ---------------------------------------------------------------------------
// 路由：选中文 → 资料员 → 可信档
// ---------------------------------------------------------------------------

test('空选区直接 400，不去调模型', async () => {
  const res = await server.request('/api/research/lookup', {
    method: 'POST',
    body: { selection: '   ' },
  });
  assert.equal(res.status, 400);
});

test('有站内素材时可给「有出处」，并带上素材来源', async () => {
  // 造一条能被 FTS 检索到的素材
  const created = await server.request('/api/materials', {
    method: 'POST',
    body: {
      title: '白桦·植物志',
      body: '白桦树皮白色，纸质剥落，喜光耐寒。',
      source: '手记',
      confidence: 'sourced',
      provenance: '中国植物志',
    },
  });
  assert.equal(created.status, 200);
  const material = await created.json();

  fakeModel.setDefault({
    content: JSON.stringify({
      items: [
        {
          claim: '白桦树皮呈白色，纸质剥落',
          confidence: 'sourced',
          materialId: material.id,
          quote: '白桦树皮白色',
        },
        {
          claim: '白桦常生长在北方山坡',
          confidence: 'inferable',
          basis: '由素材里「喜光耐寒」推定',
        },
        {
          claim: '白桦在唐代的种植记载',
          confidence: 'missing',
          basis: '站内素材与外部检索都没有',
        },
      ],
    }),
    finishReason: 'stop',
  });

  const res = await server.request('/api/research/lookup', {
    method: 'POST',
    body: { selection: '白桦', workId: '', chapterId: '' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.ok, true);
  assert.equal(body.items.length, 3);

  const sourced = body.items.find((item) => item.confidence === 'sourced');
  assert.ok(sourced, '应当有一条有出处');
  assert.equal(sourced.sourceType, 'material');
  assert.equal(sourced.materialId, material.id);
  assert.equal(sourced.sourceTitle, '白桦·植物志');
  assert.equal(sourced.sourceUrl, '');

  const inferable = body.items.find((item) => item.confidence === 'inferable');
  assert.ok(inferable);
  assert.ok(inferable.basis.length > 0, '可推定必须说明依据');

  const missing = body.items.find((item) => item.confidence === 'missing');
  assert.ok(missing);
  assert.equal(missing.label, '查不到');
  assert.equal(missing.sourceUrl, '');
});

test('模型编来源时路由降级并在 notice 里说明', async () => {
  fakeModel.setDefault({
    content: JSON.stringify({
      items: [
        {
          claim: '白桦是落叶乔木',
          confidence: 'sourced',
          sourceTitle: '《一本不存在的书》',
          url: 'https://fake.example/book',
        },
      ],
    }),
    finishReason: 'stop',
  });

  const res = await server.request('/api/research/lookup', {
    method: 'POST',
    body: { selection: '白桦' },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.items[0].confidence, 'inferable');
  assert.equal(body.items[0].sourceUrl, '');
  assert.match(body.notice, /降级为「可推定」/);
});

test('模型返回不可解析内容时明确失败，不返回伪造资料', async () => {
  fakeModel.setDefault({ content: '我觉得白桦是一种树。', finishReason: 'stop' });

  const res = await server.request('/api/research/lookup', {
    method: 'POST',
    body: { selection: '白桦' },
  });
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.code, 'INVALID_REPLY');
  assert.match(body.error, /没有编造来源/);
});
