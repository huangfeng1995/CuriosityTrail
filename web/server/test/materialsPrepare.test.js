'use strict';

/**
 * 第 4 项（4.2）：缺口自动补齐。
 *
 * 覆盖这些产品行为：
 *   1. 只补「agent 可以自己补」的缺口，需要作者提供的（上一章没写）不碰；
 *   2. 整理出来的条目全部可撤：撤回后体检立刻回到缺口；
 *   3. 有出处必须对得上本次联网检索的结果，对不上一律降级、出处清空；
 *      没配联网检索时如实说明，不产生任何有出处的条目；
 *   4. 有出处的条目待作者确认，确认前不算备好；
 *   5. 动机与伏笔是故事内部的事，不联网；
 *   6. 模型返回不合法时零写入，缺口保持原样。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, run, all, get } = require('../database');
const prepare = require('../services/materials/prepare');
const readiness = require('../services/materials/readiness');
const store = require('../services/materials/store');

let server;
let workId;
let chapterId;
let previousChapterId;
let userId;
const now = new Date().toISOString();

function api(path, options = {}) {
  return server.request(path, options);
}

async function insertChapter(id, title, seq, extra = {}) {
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, summary,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', ?, '[]', ?, ?, ?, ?, ?)`,
    [
      id,
      workId,
      title,
      seq,
      extra.content || '',
      extra.outline || '',
      extra.summary || '',
      extra.wordCount || 0,
      now,
      now,
    ]
  );
}

async function insertCharacter(id, name, fields = {}) {
  await run(
    `INSERT INTO characters
       (id, work_id, name, aliases, role, identity, personality, speech, goal, arc,
        relations, notes, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, '', '', ?, '', '', '', ?, ?)`,
    [id, workId, name, fields.aliases || '', fields.role || '配角', fields.identity || '', fields.goal || '', now, now]
  );
}

async function insertSetting(id, name) {
  await run(
    `INSERT INTO settings (id, work_id, category, name, content, importance, created_at, modified_at)
     VALUES (?, ?, '地理', ?, ?, 3, ?, ?)`,
    [id, workId, name, `${name}的说明`, now, now]
  );
}

async function insertForeshadow(id, title, fields = {}) {
  await run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
     VALUES (?, ?, NULL, ?, 'foreshadow', ?, 1, ?, ?, ?)`,
    [id, workId, title, fields.content || '', fields.status || 'todo', now, now]
  );
}

/**
 * 假模型：按角色分流。
 * 整理调用（资料整理员）、拟检索词（资料检索员）与摘要调用的系统提示不同，据此分别回预设内容，
 * 避免「先补摘要」把整理请求的预设回复吃掉。
 */
function fakeProvider({ prepare: prepareReply, summary: summaryReply, queries: queriesReply } = {}) {
  return {
    calls: 0,
    prepareCalls: 0,
    summaryCalls: 0,
    queryCalls: 0,
    async chat({ messages }) {
      this.calls += 1;
      const system = String((messages && messages[0] && messages[0].content) || '');
      if (system.includes('资料检索员')) {
        this.queryCalls += 1;
        return { content: queriesReply === undefined ? '{"queries":[]}' : queriesReply };
      }
      if (system.includes('资料整理员')) {
        this.prepareCalls += 1;
        return { content: prepareReply === undefined ? '{}' : prepareReply };
      }
      this.summaryCalls += 1;
      return {
        content: summaryReply === undefined ? '{"progress":"杨平收弓回城"}' : summaryReply,
      };
    },
  };
}

/** 临时接管联网检索，测完恢复；calls 记录真正发起的检索。 */
async function withSearch({ available = true, items = [], ok = true } = {}, fn) {
  const deepseekSearch = require('../services/search/deepseekSearch');
  const originalAvailable = deepseekSearch.available;
  const originalSearch = deepseekSearch.search;
  const calls = [];
  deepseekSearch.available = () => available;
  deepseekSearch.search = async (query, options) => {
    calls.push({ query, options });
    return { ok, items, reason: ok ? '' : '检索失败' };
  };
  try {
    return await fn(calls);
  } finally {
    deepseekSearch.available = originalAvailable;
    deepseekSearch.search = originalSearch;
  }
}

test.before(async () => {
  await ready;
  // 测试里绝不能真连模型：把三个 provider 全部置为未配置，
  // 没注入假模型的路径一律走「没配模型」分支。
  const aiConfig = require('../services/aiConfig');
  aiConfig.updateConfig({
    provider: 'deepseek',
    deepseek: { apiKey: '', baseUrl: '', model: '' },
    openaiCompat: { apiKey: '', baseUrl: '', model: '' },
    ollama: { baseUrl: '', model: '' },
  });
  server = await startServer(app);

  const created = await api('/api/works', { method: 'POST', body: { title: '素材补齐测试作品' } });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;
  userId = (await get('SELECT id FROM users WHERE phone = ?', ['13900000001'])).id;

  previousChapterId = 'prep-ch1';
  chapterId = 'prep-ch2';
  await insertChapter(previousChapterId, '第一章', 1, { content: '杨平收弓回城。', wordCount: 6 });
  await insertChapter(chapterId, '第二章', 2, { outline: '杨平在雪地里遇到司马懿' });
  await insertCharacter('prep-char-yang', '杨平', { role: '主角' });
  await insertSetting('prep-setting-wen', '温县');
  await insertForeshadow('prep-fs-bow', '弓的来历', { content: '' });
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('校验：不对应缺口、标题没点到主体、缺正文的条目一律拒绝', () => {
  const gaps = [
    { category: 'motivation', categoryLabel: '人物动机', what: '杨平还没有动机', why: '', fix: 'agent', subject: '杨平' },
  ];
  const { items, rejected } = prepare.validatePrepareReply(
    {
      items: [
        { gap: '不存在的缺口', title: '无关条目', body: '正文', confidence: 'inferable' },
        { gap: '杨平还没有动机', title: '某人动机', body: '正文', confidence: 'inferable' },
        { gap: '杨平还没有动机', title: '杨平的动机', body: '   ', confidence: 'inferable' },
        { gap: '杨平还没有动机', title: '杨平的动机', body: '想查清父亲被征辟的缘由', confidence: 'inferable' },
      ],
    },
    { gaps, corpus: '杨平想查清父亲被征辟的缘由' }
  );

  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].title, '杨平的动机');
  assert.deepStrictEqual(
    rejected.map((item) => item.reason).sort(),
    ['不对应任何缺口', '标题没有点到「杨平」', '缺少正文'].sort()
  );
});

test('校验：自称有出处一律降级为可推定并清空出处；摘句不在材料里就丢掉', () => {
  const gaps = [
    { category: 'setting', categoryLabel: '设定事实', what: '这部作品还没有任何设定', why: '', fix: 'agent', subject: '' },
  ];
  const { items } = prepare.validatePrepareReply(
    {
      items: [
        {
          gap: '这部作品还没有任何设定',
          title: '温县的官署',
          body: '温县设县令。',
          confidence: 'sourced',
          provenance: '《三国志·魏书》',
          evidence: '这段话材料里根本没有',
        },
      ],
    },
    { gaps, corpus: '温县是河内郡属县' }
  );

  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].confidence, 'inferable');
  assert.strictEqual(items[0].downgraded, true);
  assert.strictEqual(items[0].evidence, '');
  assert.strictEqual(items[0].tags, 'prep,setting');
});

test('校验：查不到的条目自动补上「待补」首行；同一标题只留一条', () => {
  const gaps = [
    { category: 'foreshadow', categoryLabel: '伏笔台账', what: '伏笔卡「弓的来历」没写内容', why: '', fix: 'agent', subject: '弓的来历' },
  ];
  const { items } = prepare.validatePrepareReply(
    {
      items: [
        { gap: '伏笔卡「弓的来历」没写内容', title: '弓的来历', body: '材料里没有交代', confidence: 'missing' },
        { gap: '伏笔卡「弓的来历」没写内容', title: '弓的来历', body: '重复条目', confidence: 'inferable' },
      ],
    },
    { gaps, corpus: '' }
  );

  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].confidence, 'missing');
  assert.match(items[0].body, /^待补：伏笔卡「弓的来历」没写内容/);
});

test('补齐：条目进素材库、全部可撤；撤回后体检回到缺口', async () => {
  const before = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(before.ready, false);
  assert.ok(before.gaps.some((item) => item.what === '杨平还没有动机'));
  assert.ok(before.gaps.some((item) => item.what === '伏笔卡「弓的来历」没写内容'));

  const provider = fakeProvider({
    prepare: JSON.stringify({
      items: [
        {
          gap: '杨平还没有动机',
          title: '杨平的动机',
          body: '杨平想查清父亲被征辟的缘由。',
          confidence: 'sourced',
          provenance: '《三国志》',
          evidence: '杨平想查清父亲被征辟的缘由',
        },
        {
          gap: '伏笔卡「弓的来历」没写内容',
          title: '弓的来历',
          body: '材料里没有交代这把弓的来历。',
          confidence: 'missing',
          provenance: '',
          evidence: '',
        },
        {
          gap: '杨平还没有身份设定',
          title: '杨平的身份',
          body: '杨平是杨俊之子，寄养在温县司马防家。',
          confidence: 'inferable',
          provenance: '',
          evidence: '',
        },
      ],
    }),
  });

  const result = await prepare.runPrepare({ userId, workId, chapterId, provider });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.created.length, 3);
  assert.strictEqual(result.downgraded, 1, '自称有出处的那条要被降级');
  assert.strictEqual(provider.prepareCalls, 1);
  // 上一章摘要也由这一步补上（第一章有正文但没摘要）。
  assert.strictEqual(result.summaryGenerated, true);
  assert.strictEqual(provider.summaryCalls, 1);

  const rows = await all('SELECT * FROM materials WHERE user_id = ? AND work_id = ?', [userId, workId]);
  assert.strictEqual(rows.length, 3);
  for (const row of rows) {
    assert.strictEqual(row.status, 'active', '没有出处的条目自动入库');
    assert.strictEqual(row.provenance, '', '本流程不产生出处');
    assert.ok(['inferable', 'missing'].includes(row.confidence));
    assert.ok(String(row.tags).includes('prep'));
    assert.strictEqual(row.created_by, 'agent');
  }

  const after = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(after.gapCount, 0, '补齐后不应再报缺口');
  assert.strictEqual(after.ready, true);
  assert.ok(after.preparedCount >= 2);
  const motivation = after.categories.find((item) => item.key === 'motivation');
  assert.strictEqual(motivation.status, 'prepared');

  // 撤回一条：对应缺口立刻回来。
  const yang = rows.find((row) => row.title === '杨平的动机');
  await store.retract(userId, yang.id);
  const reverted = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(reverted.ready, false);
  assert.ok(reverted.gaps.some((item) => item.what === '杨平还没有动机' && !item.prepared));
});

test('补齐：没有 agent 缺口时什么都不做', async () => {
  await run("UPDATE characters SET goal = '查清旧案', identity = '杨俊之子' WHERE id = 'prep-char-yang'");
  await run("UPDATE plot_cards SET content = '父亲留下的弓' WHERE id = 'prep-fs-bow'");
  await run("UPDATE chapters SET summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?", [previousChapterId]);
  await run("UPDATE materials SET status = 'retracted' WHERE user_id = ? AND work_id = ?", [userId, workId]);

  const report = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(report.ready, true, '四类都齐备');

  const provider = fakeProvider();
  const result = await prepare.runPrepare({ userId, workId, chapterId, provider });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.reason, 'nothing_to_do');
  assert.strictEqual(provider.calls, 0, '不该花模型调用');
});

test('补齐：模型返回不合法时零写入，缺口保持原样', async () => {
  await run("UPDATE characters SET goal = '' WHERE id = 'prep-char-yang'");
  const provider = fakeProvider({ prepare: '这不是 JSON' });

  const result = await prepare.runPrepare({ userId, workId, chapterId, provider });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'invalid');
  const rows = await all('SELECT * FROM materials WHERE user_id = ? AND work_id = ? AND status != ?', [
    userId,
    workId,
    'retracted',
  ]);
  assert.strictEqual(rows.length, 0);
});

/** 临时把 provider 解析打成「没配模型」，测完恢复。 */
async function withoutProvider(fn) {
  const providers = require('../services/providers');
  const original = providers.resolveProvider;
  providers.resolveProvider = () => {
    throw new Error('没有可用的 AI provider');
  };
  try {
    return await fn();
  } finally {
    providers.resolveProvider = original;
  }
}

test('补齐：需要作者补的缺口不碰；没配模型时明确报「没配模型」', async () => {
  // 上一章正文清空：这一条只能由作者补，agent 不该去写上一章。
  await run("UPDATE chapters SET content = '', word_count = 0, summary = '' WHERE id = ?", [
    previousChapterId,
  ]);
  const report = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  const previousGap = report.gaps.find((item) => item.category === 'previous');
  assert.strictEqual(previousGap.fix, 'author');

  const provider = fakeProvider();
  const result = await prepare.runPrepare({ userId, workId, chapterId, provider });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(provider.summaryCalls, 0, '上一章没正文时不该去生成摘要');

  // 不注入假模型：解析不到 provider 时必须明说，不假装补过。
  const noProvider = await withoutProvider(() => prepare.runPrepare({ userId, workId, chapterId }));
  assert.strictEqual(noProvider.ok, false);
  assert.strictEqual(noProvider.reason, 'provider');
});

test('路由：别人的章节不能补齐', async () => {
  const otherCookie = await server.loginAs('13900000003');
  const denied = await server.requestAs(otherCookie, `/api/chapters/${chapterId}/materials/prepare`, {
    method: 'POST',
  });
  assert.strictEqual(denied.status, 404);

  // 自己的章节：没配模型时明确返回原因，不假装补过。
  const body = await withoutProvider(async () => {
    const res = await api(`/api/chapters/${chapterId}/materials/prepare`, { method: 'POST' });
    assert.strictEqual(res.status, 200);
    return res.json();
  });
  assert.strictEqual(body.ok, false);
  assert.strictEqual(body.reason, 'provider');
});

test('校验：出处必须对得上本次检索结果，对不上一律降级并清空出处', () => {
  const gaps = [
    {
      category: 'setting',
      categoryLabel: '设定事实',
      what: '杨平还没有身份设定',
      why: '',
      fix: 'agent',
      subject: '杨平',
    },
    {
      category: 'setting',
      categoryLabel: '设定事实',
      what: '司马懿还没有身份设定',
      why: '',
      fix: 'agent',
      subject: '司马懿',
    },
    {
      category: 'setting',
      categoryLabel: '设定事实',
      what: '温县还没有设定',
      why: '',
      fix: 'agent',
      subject: '温县',
    },
  ];
  const sources = [
    { url: 'https://example.com/a', title: '司马懿生平', snippet: '司马懿，字仲达，河内温县人。' },
  ];
  const { items } = prepare.validatePrepareReply(
    {
      items: [
        {
          gap: '杨平还没有身份设定',
          title: '杨平的身份（对得上）',
          body: '河内温县人。',
          confidence: 'sourced',
          provenance: '司马懿生平',
          sourceUrl: 'https://example.com/a',
          evidence: '河内温县人',
        },
        {
          gap: '司马懿还没有身份设定',
          title: '司马懿的身份（网址不在结果里）',
          body: '编的。',
          confidence: 'sourced',
          provenance: '某百科',
          sourceUrl: 'https://example.com/zzz',
          evidence: '河内温县人',
        },
        {
          gap: '温县还没有设定',
          title: '温县的设定（摘句不在摘要里）',
          body: '编的。',
          confidence: 'sourced',
          provenance: '司马懿生平',
          sourceUrl: 'https://example.com/a',
          evidence: '这句话摘要里没有',
        },
        {
          gap: '杨平还没有身份设定',
          title: '杨平的身份（同一个缺口第二条）',
          body: '同一个缺口只留一条。',
          confidence: 'inferable',
        },
      ],
    },
    { gaps, corpus: '', sources }
  );

  assert.strictEqual(items.length, 3, '同一个缺口只留一条');
  const [good, badUrl, badEvidence] = items;
  assert.strictEqual(good.confidence, 'sourced');
  assert.strictEqual(good.origin, 'web');
  assert.strictEqual(good.provenance, '司马懿生平');
  assert.strictEqual(good.sourceUrl, 'https://example.com/a');
  assert.strictEqual(good.downgraded, false);

  for (const item of [badUrl, badEvidence]) {
    assert.strictEqual(item.confidence, 'inferable');
    assert.strictEqual(item.downgraded, true);
    assert.strictEqual(item.provenance, '');
    assert.strictEqual(item.sourceUrl, '');
    assert.strictEqual(item.origin, 'model');
  }
});

test('联网查证：出处对得上才入库为待确认，作者确认后体检才算备好', async () => {
  await run("UPDATE characters SET goal = '', identity = '' WHERE id = 'prep-char-yang'");
  await run("UPDATE plot_cards SET content = '' WHERE id = 'prep-fs-bow'");
  await run(
    "UPDATE chapters SET content = '杨平收弓回城。', word_count = 6, summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?",
    [previousChapterId]
  );
  await run("UPDATE materials SET status = 'retracted' WHERE user_id = ? AND work_id = ?", [
    userId,
    workId,
  ]);

  const provider = fakeProvider({
    queries: JSON.stringify({
      queries: [{ gap: '杨平还没有身份设定', query: '杨平 身份 河内' }],
    }),
    prepare: JSON.stringify({
      items: [
        {
          gap: '杨平还没有身份设定',
          title: '杨平的身份',
          body: '杨平是河内温县人。',
          confidence: 'sourced',
          provenance: '司马懿生平',
          sourceUrl: 'https://example.com/a',
          evidence: '河内温县人',
        },
        {
          gap: '杨平还没有动机',
          title: '杨平的动机',
          body: '想查清父亲被征辟的缘由。',
          confidence: 'inferable',
          provenance: '',
          evidence: '',
        },
        {
          gap: '伏笔卡「弓的来历」没写内容',
          title: '弓的来历',
          body: '材料里没有交代。',
          confidence: 'missing',
          provenance: '',
          evidence: '',
        },
      ],
    }),
  });

  let searchCalls = [];
  const result = await withSearch(
    {
      items: [
        {
          title: '司马懿生平',
          url: 'https://example.com/a',
          snippet: '司马懿，字仲达，河内温县人。',
        },
      ],
    },
    async (calls) => {
      searchCalls = calls;
      return prepare.runPrepare({ userId, workId, chapterId, provider });
    }
  );

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.searchQueries, 1);
  assert.strictEqual(result.searchHits, 1);
  assert.strictEqual(searchCalls.length, 1);
  assert.strictEqual(searchCalls[0].query, '杨平 身份 河内');
  assert.strictEqual(provider.queryCalls, 1);
  assert.strictEqual(provider.prepareCalls, 1);
  assert.strictEqual(provider.summaryCalls, 0);
  assert.strictEqual(result.pending, 1, '有出处的条目必须等作者确认');

  const rows = await all('SELECT * FROM materials WHERE user_id = ? AND work_id = ? AND status != ?', [
    userId,
    workId,
    'retracted',
  ]);
  const sourced = rows.find((row) => row.title === '杨平的身份');
  assert.strictEqual(sourced.confidence, 'sourced');
  assert.strictEqual(sourced.origin, 'web');
  assert.strictEqual(sourced.status, 'pending');
  assert.strictEqual(sourced.provenance, '司马懿生平');
  assert.strictEqual(sourced.source_url, 'https://example.com/a');
  assert.ok(String(sourced.search_log).includes('https://example.com/a'));

  // 没确认之前不算备好：写作检索也拿不到它，不能报成齐备。
  const beforeConfirm = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(beforeConfirm.ready, false);
  const settingGap = beforeConfirm.gaps.find((item) => item.what === '杨平还没有身份设定');
  assert.strictEqual(settingGap.prepared, false);

  await store.confirmBatch(userId, [sourced.id]);
  const afterConfirm = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(afterConfirm.ready, true);
  assert.strictEqual(afterConfirm.gapCount, 0);
});

test('没配联网检索：如实说明只做了推断整理，不发起检索、不产生出处', async () => {
  await run("UPDATE characters SET goal = '', identity = '' WHERE id = 'prep-char-yang'");
  await run("UPDATE plot_cards SET content = '' WHERE id = 'prep-fs-bow'");
  await run(
    "UPDATE chapters SET content = '杨平收弓回城。', word_count = 6, summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?",
    [previousChapterId]
  );
  await run("UPDATE materials SET status = 'retracted' WHERE user_id = ? AND work_id = ?", [
    userId,
    workId,
  ]);

  const provider = fakeProvider({
    prepare: JSON.stringify({
      items: [
        {
          gap: '杨平还没有身份设定',
          title: '杨平的身份',
          body: '杨平是杨俊之子。',
          confidence: 'sourced',
          provenance: '《三国志》',
          sourceUrl: 'https://example.com/a',
          evidence: '河内温县人',
        },
      ],
    }),
  });

  let searchCalls = [];
  const result = await withSearch({ available: false }, async (calls) => {
    searchCalls = calls;
    return prepare.runPrepare({ userId, workId, chapterId, provider });
  });

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.searchUnavailable, true);
  assert.strictEqual(result.searchQueries, 0);
  assert.strictEqual(searchCalls.length, 0);
  assert.strictEqual(provider.queryCalls, 0, '没配检索就不该花一次拟词调用');
  assert.strictEqual(result.downgraded, 1);

  const rows = await all('SELECT * FROM materials WHERE user_id = ? AND work_id = ? AND status != ?', [
    userId,
    workId,
    'retracted',
  ]);
  for (const row of rows) {
    assert.notStrictEqual(row.confidence, 'sourced');
    assert.strictEqual(row.provenance, '');
    assert.strictEqual(row.status, 'active');
  }
});

test('动机与伏笔缺口不联网：网上查不到，不花检索费', async () => {
  await run("UPDATE characters SET goal = '', identity = '杨俊之子' WHERE id = 'prep-char-yang'");
  await run("UPDATE plot_cards SET content = '' WHERE id = 'prep-fs-bow'");
  await run(
    "UPDATE chapters SET content = '杨平收弓回城。', word_count = 6, summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?",
    [previousChapterId]
  );
  await run("UPDATE materials SET status = 'retracted' WHERE user_id = ? AND work_id = ?", [
    userId,
    workId,
  ]);

  const provider = fakeProvider({
    prepare: JSON.stringify({
      items: [
        {
          gap: '杨平还没有动机',
          title: '杨平的动机',
          body: '想查清父亲被征辟的缘由。',
          confidence: 'inferable',
          provenance: '',
          evidence: '',
        },
      ],
    }),
  });

  let searchCalls = [];
  const result = await withSearch(
    { items: [{ title: '司马懿生平', url: 'https://example.com/a', snippet: '河内温县人' }] },
    async (calls) => {
      searchCalls = calls;
      return prepare.runPrepare({ userId, workId, chapterId, provider });
    }
  );

  assert.strictEqual(result.ok, true);
  assert.strictEqual(searchCalls.length, 0);
  assert.strictEqual(provider.queryCalls, 0);
  assert.strictEqual(result.searchUnavailable, false);
  assert.strictEqual(result.searchQueries, 0);
});

test('校验：回填建议必须对准缺口给出的卡片与字段，同一缺口不许两头占', () => {
  const gaps = [
    {
      category: 'motivation',
      categoryLabel: '人物动机',
      what: '杨平还没有动机',
      why: '',
      fix: 'agent',
      subject: '杨平',
      targetKind: 'character',
      targetId: 'prep-char-yang',
      field: 'goal',
    },
    {
      category: 'motivation',
      categoryLabel: '人物动机',
      what: '这部作品还没有人物卡',
      why: '',
      fix: 'agent',
      subject: '',
      targetKind: '',
      targetId: '',
      field: '',
    },
  ];
  const { items, fills, rejected } = prepare.validatePrepareReply(
    {
      fills: [
        {
          gap: '杨平还没有动机',
          targetKind: 'character',
          targetId: 'prep-char-yang',
          field: 'goal',
          title: '模型自己写的名字',
          value: '想查清父亲被征辟的缘由',
          confidence: 'inferable',
        },
        {
          gap: '杨平还没有动机',
          targetKind: 'character',
          targetId: 'prep-char-yang',
          field: 'identity',
          title: '杨平',
          value: '字段对不上',
          confidence: 'inferable',
        },
        {
          gap: '这部作品还没有人物卡',
          targetKind: 'character',
          targetId: '',
          field: 'goal',
          title: '某人',
          value: '这条缺口没有卡片可回填',
          confidence: 'inferable',
        },
        {
          gap: '杨平还没有动机',
          targetKind: 'character',
          targetId: 'prep-char-yang',
          field: 'goal',
          title: '杨平',
          value: '   ',
          confidence: 'inferable',
        },
      ],
      items: [
        {
          gap: '杨平还没有动机',
          title: '杨平的动机',
          body: '同一个缺口又塞一条素材',
          confidence: 'inferable',
        },
      ],
    },
    { gaps, corpus: '' }
  );

  assert.strictEqual(fills.length, 1);
  assert.strictEqual(fills[0].title, '杨平', '名称以缺口主体为准');
  assert.strictEqual(fills[0].field, 'goal');
  assert.strictEqual(items.length, 0, '已经提了回填建议的缺口不再进素材库');
  const reasons = rejected.map((item) => item.reason);
  assert.ok(reasons.includes('回填目标与缺口不一致'));
  assert.ok(reasons.includes('这条缺口没有对应卡片，不能回填'));
  assert.ok(reasons.includes('缺少内容'));
});

test('回填建议：只落成待确认，确认前不写卡片；确认后体检才算齐备', async () => {
  const fillsService = require('../services/materials/fills');

  await run("UPDATE characters SET goal = '', identity = '杨俊之子' WHERE id = 'prep-char-yang'");
  await run("UPDATE plot_cards SET content = '父亲留下的弓' WHERE id = 'prep-fs-bow'");
  await run(
    "UPDATE chapters SET content = '杨平收弓回城。', word_count = 6, summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?",
    [previousChapterId]
  );
  await run("UPDATE materials SET status = 'retracted' WHERE user_id = ? AND work_id = ?", [
    userId,
    workId,
  ]);
  await run("UPDATE card_fill_proposals SET status = 'dismissed' WHERE user_id = ? AND work_id = ?", [
    userId,
    workId,
  ]);

  const provider = fakeProvider({
    prepare: JSON.stringify({
      items: [],
      fills: [
        {
          gap: '杨平还没有动机',
          targetKind: 'character',
          targetId: 'prep-char-yang',
          field: 'goal',
          title: '杨平',
          value: '想查清父亲被征辟的缘由',
          confidence: 'inferable',
        },
      ],
    }),
  });

  const result = await prepare.runPrepare({ userId, workId, chapterId, provider });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.fills.length, 1);
  assert.strictEqual(result.created.length, 0, '回填建议不该同时往素材库塞条目');
  assert.match(result.summary, /回填建议/);

  // 确认之前：卡片不动，体检仍然报缺口，但标出「已提建议、等你确认」。
  const character = await get('SELECT goal FROM characters WHERE id = ?', ['prep-char-yang']);
  assert.strictEqual(character.goal, '');

  const waiting = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(waiting.ready, false);
  assert.strictEqual(waiting.pendingFillCount, 1);
  const motivationGap = waiting.gaps.find((item) => item.what === '杨平还没有动机');
  assert.strictEqual(motivationGap.pendingFill, true);

  // 已经有待确认的建议：再点一次不该重复跑模型。
  const again = fakeProvider();
  const second = await prepare.runPrepare({ userId, workId, chapterId, provider: again });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.reason, 'nothing_to_do');
  assert.strictEqual(again.calls, 0);

  const confirmed = await fillsService.confirmFills({ userId, ids: [result.fills[0].id] });
  assert.strictEqual(confirmed.confirmed, 1);

  const after = await get('SELECT goal FROM characters WHERE id = ?', ['prep-char-yang']);
  assert.strictEqual(after.goal, '想查清父亲被征辟的缘由');

  const done = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  assert.strictEqual(done.ready, true);
  assert.strictEqual(done.gapCount, 0);
  assert.strictEqual(done.pendingFillCount, 0);
});
