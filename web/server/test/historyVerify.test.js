'use strict';

/**
 * 动笔前史实查证的独立测试。
 *
 * 覆盖四件事：
 *   1. 什么时候查（历史类作品 / 作者明确要求），什么时候整段跳过；
 *   2. 联网与否怎么定：默认不联网，作者说联网才联网；
 *   3. 定级：有出处且摘句逐字命中才算「有出处」，其余一律降级；
 *   4. 落库：一律待确认，重复与已驳回的不再入库。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const { setupTempEnv } = require('./helpers');
const env = setupTempEnv();

const db = require('../database');
const historyVerify = require('../services/agent/historyVerify');

test.before(async () => {
  await db.ready;
});

test.after(async () => {
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 1. 闸门
// ---------------------------------------------------------------------------

test('历史类作品自动查证：类型、设定或大纲里出现真实朝代/年号', () => {
  const byGenre = historyVerify.verifyGate({ work: { genre: '历史悬疑' } });
  assert.strictEqual(byGenre.run, true);
  assert.strictEqual(byGenre.reason, 'history_work');
  assert.strictEqual(byGenre.online, false, '默认不联网');

  const byDynasty = historyVerify.verifyGate({ work: { synopsis: '东汉末年，曹操迎天子都许' } });
  assert.strictEqual(byDynasty.run, true);

  const byEra = historyVerify.verifyGate({
    work: {},
    chapterOutline: '建安五年春，杨平奉命查符传案',
  });
  assert.strictEqual(byEra.run, true);
});

test('普通作品不查证：不多调模型、不联网、不落库', () => {
  const gate = historyVerify.verifyGate({
    work: { genre: '都市', synopsis: '现代职场里的一场并购' },
    chapterOutline: '她在会议室里等到深夜。',
    message: '写这一章',
  });
  assert.strictEqual(gate.run, false);
  assert.strictEqual(gate.reason, 'not_history');
  assert.strictEqual(gate.online, false);
});

test('作者明确要求核实史实：即使不是历史类作品也查', () => {
  const gate = historyVerify.verifyGate({
    work: { genre: '都市' },
    message: '写之前先帮我核实一下里面的史实',
  });
  assert.strictEqual(gate.run, true);
  assert.strictEqual(gate.reason, 'author_asked');
  assert.strictEqual(gate.online, false);
});

test('作者明确要求联网：才走外部检索', () => {
  const gate = historyVerify.verifyGate({
    work: { genre: '历史' },
    message: '这一章的官制先联网查一下再写',
  });
  assert.strictEqual(gate.run, true);
  assert.strictEqual(gate.online, true);
});

// ---------------------------------------------------------------------------
// 2. 提示词与检索词
// ---------------------------------------------------------------------------

test('检索词：本章大纲优先，其次资料员上报的缺口，且不超过长度上限', () => {
  const query = historyVerify.buildSearchQuery({
    chapterOutline: '杨平连夜赶往获嘉，核对符传。',
    missing: [{ what: '符传的形制' }, { what: '' }],
  });
  assert.ok(query.includes('获嘉'));
  assert.ok(query.includes('符传的形制'));
  assert.ok(query.length <= 120);

  assert.strictEqual(historyVerify.buildSearchQuery({}), '');
});

test('提示词：写清「架空虚构不列」「不许编出处」，并带上检索到的原文', () => {
  const prompt = historyVerify.buildVerifyPrompt({
    chapterOutline: '建安五年春，曹操与袁绍对峙。',
    retrieved: [{ title: '三国志·武帝纪', url: 'https://example.com/a', snippet: '五年春正月，操东征。' }],
    existing: [{ subject: '获嘉', claim: '去获嘉不需要渡河' }],
  });

  assert.ok(prompt.includes('架空虚构'));
  assert.ok(prompt.includes('不许编造书名'));
  assert.ok(prompt.includes('三国志·武帝纪'));
  assert.ok(prompt.includes('五年春正月，操东征。'));
  assert.ok(prompt.includes('获嘉：去获嘉不需要渡河'));
  assert.ok(prompt.includes('"claims"'));
});

// ---------------------------------------------------------------------------
// 3. 清洗与定级
// ---------------------------------------------------------------------------

test('清洗：类别不合法、缺主体或缺说法的条目丢弃，最多六条', () => {
  const claims = historyVerify.parseVerifyReply({
    claims: [
      { kind: 'place', subject: '获嘉', claim: '获嘉在温县以北，去获嘉不需要渡河' },
      { kind: 'place', subject: '', claim: '缺主体' },
      { kind: 'unknown', subject: '曹操', claim: '类别不合法' },
      { kind: 'time', subject: '建安五年', claim: '' },
      { kind: 'place', subject: '获嘉', claim: '获嘉在温县以北，去获嘉不需要渡河' },
      ...Array.from({ length: 8 }, (_, index) => ({
        kind: 'event',
        subject: `事件${index}`,
        claim: `第 ${index} 条说法，用于测试上限`,
      })),
    ],
  });

  assert.strictEqual(claims.length, 6);
  assert.strictEqual(claims[0].subject, '获嘉');
  assert.equal(
    claims.filter((claim) => claim.subject === '获嘉').length,
    1,
    '同一件事只留一条'
  );
  assert.ok(!claims.some((claim) => claim.kind === 'unknown'));

  assert.deepStrictEqual(historyVerify.parseVerifyReply(null), []);
  assert.deepStrictEqual(historyVerify.parseVerifyReply({ claims: 'nope' }), []);
});

test('定级：不联网时一律「可推定」且不可改——模型记忆不算史实', () => {
  const anchors = historyVerify.gradeClaims({
    claims: [
      {
        kind: 'place',
        subject: '获嘉',
        claim: '去获嘉不需要渡河',
        sourceTitle: '后汉书',
        sourceLocator: '卷七十四',
        sourceQuote: '获嘉在河内郡北',
      },
    ],
    retrieved: [],
  });

  assert.strictEqual(anchors.length, 1);
  assert.strictEqual(anchors[0].confidence, 'inferable');
  assert.strictEqual(anchors[0].immutable, 0);
  assert.strictEqual(anchors[0].sourceTitle, '');
});

test('定级：联网后出处标题、定位、摘句逐字命中才算「有出处」', () => {
  const retrieved = [
    { title: '后汉书·袁绍传', url: 'https://example.com/hhs', snippet: '建安五年春，绍攻白马。' },
  ];
  const anchors = historyVerify.gradeClaims({
    claims: [
      {
        kind: 'event',
        subject: '建安五年春',
        claim: '建安五年春袁绍攻白马，尚未攻破获嘉',
        sourceTitle: '后汉书·袁绍传',
        sourceLocator: 'https://example.com/hhs',
        sourceQuote: '建安五年春，绍攻白马。',
      },
      {
        kind: 'event',
        subject: '编造',
        claim: '模型自己编的出处',
        sourceTitle: '三国志',
        sourceLocator: '武帝纪',
        sourceQuote: '这段摘句在检索结果里找不到',
      },
      {
        kind: 'event',
        subject: '缺定位',
        claim: '有标题有摘句但没有定位',
        sourceTitle: '后汉书·袁绍传',
        sourceLocator: '',
        sourceQuote: '建安五年春，绍攻白马。',
      },
    ],
    retrieved,
  });

  assert.strictEqual(anchors[0].confidence, 'sourced');
  assert.strictEqual(anchors[0].immutable, 1);
  assert.strictEqual(anchors[0].sourceTitle, '后汉书·袁绍传');
  assert.strictEqual(anchors[1].confidence, 'inferable');
  assert.strictEqual(anchors[1].immutable, 0);
  assert.strictEqual(anchors[1].sourceTitle, '');
  assert.strictEqual(anchors[2].confidence, 'inferable');
});

// ---------------------------------------------------------------------------
// 4. 落库
// ---------------------------------------------------------------------------

async function seedWork(id) {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO works (id, user_id, title, genre, created_at, modified_at)
     VALUES (?, NULL, ?, '历史', ?, ?)`,
    [id, `查证作品${id}`, now, now]
  );
  return id;
}

test('落库：一律待确认，重复说法不重复入库', async () => {
  const workId = await seedWork('work-verify-1');
  const anchors = historyVerify.gradeClaims({
    claims: [
      { kind: 'place', subject: '获嘉', claim: '去获嘉不需要渡河', sourceTitle: '', sourceLocator: '', sourceQuote: '' },
      { kind: 'time', subject: '建安五年', claim: '建安五年春袁绍尚未攻破获嘉', sourceTitle: '', sourceLocator: '', sourceQuote: '' },
    ],
    retrieved: [],
  });

  const first = await historyVerify.persistPendingAnchors({ workId, anchors });
  assert.strictEqual(first.created, 2);

  const rows = await db.all('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(rows.length, 2);
  for (const row of rows) {
    assert.strictEqual(row.status, 'pending', '没确认之前不能生效');
    assert.strictEqual(row.confidence, 'inferable');
    assert.strictEqual(row.immutable, 0);
  }

  const second = await historyVerify.persistPendingAnchors({ workId, anchors });
  assert.strictEqual(second.created, 0);
  assert.strictEqual(second.skipped, 2);
});

test('落库：作者驳回过的说法不再弹出来', async () => {
  const workId = await seedWork('work-verify-2');
  const anchors = historyVerify.gradeClaims({
    claims: [
      { kind: 'place', subject: '获嘉', claim: '去获嘉不需要渡河', sourceTitle: '', sourceLocator: '', sourceQuote: '' },
    ],
    retrieved: [],
  });

  await historyVerify.persistPendingAnchors({ workId, anchors });
  await db.run("UPDATE work_anchors SET status = 'rejected' WHERE work_id = ?", [workId]);

  const again = await historyVerify.persistPendingAnchors({ workId, anchors });
  assert.strictEqual(again.created, 0);
  assert.strictEqual(again.skipped, 1);
  const rows = await db.all('SELECT status FROM work_anchors WHERE work_id = ?', [workId]);
  assert.deepStrictEqual(rows.map((row) => row.status), ['rejected']);
});

test('落库：有出处的锚点带标题与定位，摘句一并留档', async () => {
  const workId = await seedWork('work-verify-3');
  const anchors = historyVerify.gradeClaims({
    claims: [
      {
        kind: 'event',
        subject: '建安五年春',
        claim: '建安五年春袁绍攻白马',
        sourceTitle: '后汉书·袁绍传',
        sourceLocator: 'https://example.com/hhs',
        sourceQuote: '建安五年春，绍攻白马。',
      },
    ],
    retrieved: [
      { title: '后汉书·袁绍传', url: 'https://example.com/hhs', snippet: '建安五年春，绍攻白马。' },
    ],
  });

  const saved = await historyVerify.persistPendingAnchors({ workId, anchors });
  assert.strictEqual(saved.created, 1);

  const row = await db.get('SELECT * FROM work_anchors WHERE work_id = ?', [workId]);
  assert.strictEqual(row.confidence, 'sourced');
  assert.strictEqual(row.immutable, 1);
  assert.strictEqual(row.source_title, '后汉书·袁绍传');
  assert.strictEqual(row.source_locator, 'https://example.com/hhs');
  assert.strictEqual(row.source_quote, '建安五年春，绍攻白马。');
  assert.strictEqual(row.status, 'pending');
});

// ---------------------------------------------------------------------------
// 5. 过程条
// ---------------------------------------------------------------------------

test('过程条：不联网时明说「凭模型记忆、无出处」，并提示要去确认', () => {
  const entry = historyVerify.verifyToolEntry({
    reason: '',
    online: false,
    anchors: [
      { kind: 'place', subject: '获嘉', claim: '去获嘉不需要渡河', confidence: 'inferable' },
    ],
  });

  assert.strictEqual(entry.tool, 'history_verify');
  assert.ok(entry.summary.includes('无出处'));
  assert.ok(entry.detail.some((row) => row.label === '下一步'));
  assert.ok(entry.detail.some((row) => row.text.includes('没有可定位的出处')));
});

test('过程条：没有可查证内容与调用失败都如实说明', () => {
  const empty = historyVerify.verifyToolEntry({ reason: '', online: false, anchors: [] });
  assert.ok(empty.summary.includes('没有需要查证'));

  const failed = historyVerify.verifyToolEntry({ reason: 'timeout', online: false, anchors: [] });
  assert.ok(failed.summary.includes('超时'));
});

test('生成：provider 返回 JSON 才算成功，解析失败按 invalid 回落', async () => {
  const ok = await historyVerify.generateVerifyReply({
    provider: {
      chat: async () => ({ content: '{"claims":[]}', usage: { total_tokens: 12 } }),
    },
    prompt: 'x',
  });
  assert.strictEqual(ok.reason, '');
  assert.deepStrictEqual(ok.parsed, { claims: [] });

  const bad = await historyVerify.generateVerifyReply({
    provider: { chat: async () => ({ content: '不是 JSON' }) },
    prompt: 'x',
  });
  assert.strictEqual(bad.reason, 'invalid');
  assert.strictEqual(bad.parsed, null);

  const thrown = await historyVerify.generateVerifyReply({
    provider: {
      chat: async () => {
        const err = new Error('boom');
        err.code = 'AI_TIMEOUT';
        throw err;
      },
    },
    prompt: 'x',
  });
  assert.strictEqual(thrown.reason, 'timeout');
});

test('环境自检：测试库路径在临时目录', () => {
  assert.ok(path.join(env.dataDir, 'curiosity.db').includes('ct-test'));
});
