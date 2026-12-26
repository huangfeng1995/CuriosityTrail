'use strict';

/**
 * 长期记忆作用域与删除级联。
 *
 * 盯住四件事：
 *   1. 通用记忆（跨作品偏好）与专用记忆（作品/章节/人物/情节）分开存；
 *   2. 专用记忆必须有来源，来源没了就失效，注入不再使用；通用记忆保留；
 *   3. 删章节会清掉它的情节卡与关联记忆，左侧不会残留孤儿卡；
 *   4. 删正文但章节还在时，派生情节卡标「待同步」，作者可手动重新同步；
 *      批量清理删掉的条目不会被下一次抽取写回来。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeSidecar } = require('./fakeSidecar');

const env = setupTempEnv();

const app = require('../app');
const { ready, run, all, get } = require('../database');
const config = require('../config');
const indexer = require('../services/memory/indexer');
const exclusions = require('../services/memory/exclusions');
const notes = require('../services/memory/notes');
const plotCards = require('../services/plotCards');
const extractor = require('../services/memory/extractor');
const retriever = require('../services/memory/retriever');
const { assembleContext } = require('../services/context');

let server;
let userId;
let fakeSidecar;
let originalBaseUrl;

async function seedWork(title = '记忆作用域测试') {
  const workRes = await server.request('/api/works', { method: 'POST', body: { title } });
  assert.strictEqual(workRes.status, 200);
  const work = await workRes.json();

  const chapterRes = await server.request(`/api/works/${work.id}/chapters`, {
    method: 'POST',
    body: { title: '第一章' },
  });
  assert.strictEqual(chapterRes.status, 200);
  const chapter = await chapterRes.json();
  return { work, chapter };
}

async function rowsOf(workId) {
  // 通用记忆的 work_id 为空，不在作品过滤里，单独带上。
  return all(
    `SELECT * FROM memories
     WHERE work_id = ? OR (work_id IS NULL AND scope = 'general')
     ORDER BY created_at`,
    [workId]
  );
}

test.before(async () => {
  await ready;
  fakeSidecar = await startFakeSidecar();
  originalBaseUrl = config.vikingBaseUrl;
  config.vikingBaseUrl = fakeSidecar.url;

  server = await startServer(app);
  const sessionRes = await server.request('/api/auth/session');
  const session = await sessionRes.json();
  userId = session.user.id;

  // 记忆抽取在单测里保持关闭：需要时直接调 notes / extractor。
  process.env.MEMORY_EXTRACT_ENABLED = 'false';
});

test.after(async () => {
  if (server) await server.close();
  if (fakeSidecar) await fakeSidecar.close();
  if (originalBaseUrl) config.vikingBaseUrl = originalBaseUrl;
  env.cleanup();
});

test('规则分类：通用偏好 / 章节指令 / 一次性 / 无关', () => {
  assert.strictEqual(notes.classifyText('以后每章保持 5000 字'), 'general');
  assert.strictEqual(notes.classifyText('不要用现代词'), 'general');
  assert.strictEqual(notes.classifyText('这一章不要出现雨'), 'chapter');
  assert.strictEqual(notes.classifyText('刚才那句先删掉'), 'oneoff');
  assert.strictEqual(notes.classifyText('好的'), 'irrelevant');
  assert.strictEqual(notes.classifyText('林昭是左撇子'), 'work');
});

test('模型不可用时只保留明确偏好，不推断事实', () => {
  const items = notes.conservativeItems('这一章先这样。以后每章保持 5000 字。不要用现代词。林昭是左撇子。');
  assert.deepStrictEqual(
    items.map((item) => item.text),
    ['以后每章保持 5000 字', '不要用现代词']
  );
  assert.ok(items.every((item) => item.scope === 'general'));
});

test('抽取解析兼容新对象与旧字符串两种形态', () => {
  const modern = extractor.parseMemoryItems(
    '{"memories":[{"text":"不要用现代词","scope":"general"},{"text":"林昭认得令牌","scope":"character","sourceName":"林昭"}]}'
  );
  assert.strictEqual(modern.length, 2);
  assert.strictEqual(modern[0].scope, 'general');
  assert.strictEqual(modern[1].sourceName, '林昭');

  const legacy = extractor.parseMemoryItems('{"facts":["林昭认得令牌"]}');
  assert.strictEqual(legacy.length, 1);
  assert.strictEqual(legacy[0].text, '林昭认得令牌');
  assert.strictEqual(legacy[0].scope, '');
});

test('通用记忆跨作品常驻；章节 / 人物 / 情节记忆必须带来源', async () => {
  const { work, chapter } = await seedWork('记忆写入测试');
  const now = new Date().toISOString();
  await run(
    `INSERT INTO characters (id, work_id, name, aliases, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ['mem-char-chen', work.id, '陈默', '老陈', now, now]
  );
  const card = await plotCards.createCard({
    workId: work.id,
    chapterId: chapter.id,
    title: '雨夜追踪',
    kind: 'plot',
  });

  const result = await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [
      { text: '以后每章保持 5000 字', scope: 'general' },
      { text: '本章结尾停在门被推开的那一刻', scope: 'chapter' },
      { text: '陈默进门先摸左耳', scope: 'character', sourceName: '老陈' },
      { text: '雨夜追踪这场要留下车辙线索', scope: 'plot', sourceName: '雨夜追踪' },
      { text: '林昭认得令牌上的家徽', scope: 'work' },
      { text: '刚才那句先删掉', scope: 'general' },
      { text: '陈默其实是卧底', scope: 'character', sourceName: '不存在的人' },
    ],
    origin: 'extract',
  });

  assert.strictEqual(result.recorded, 4, '通用 + 章节 + 人物 + 情节各一条');
  assert.deepStrictEqual(result.vectorTexts, ['林昭认得令牌上的家徽'], '作品级事实仍走向量层');
  assert.strictEqual(result.dropped, 2, '一次性细节与解析不到的人物都丢弃');

  const rows = await rowsOf(work.id);
  const general = rows.find((row) => row.scope === 'general');
  assert.strictEqual(general.work_id, null, '通用记忆不绑作品');
  assert.strictEqual(general.source_type, '');
  const chapterRow = rows.find((row) => row.scope === 'chapter');
  assert.strictEqual(chapterRow.source_id, chapter.id);
  const characterRow = rows.find((row) => row.scope === 'character');
  assert.strictEqual(characterRow.source_id, 'mem-char-chen');
  const plotRow = rows.find((row) => row.scope === 'plot');
  assert.strictEqual(plotRow.source_id, card.id);
});

test('来源删除后专用记忆失效、注入不再使用；通用记忆保留', async () => {
  const { work, chapter } = await seedWork('记忆注入测试');
  const now = new Date().toISOString();
  await run(
    `INSERT INTO characters (id, work_id, name, created_at, modified_at) VALUES (?, ?, ?, ?, ?)`,
    ['mem-char-lin', work.id, '林昭', now, now]
  );

  // 人物记忆只在人物出场时注入：先把人物写进正文。
  await server.request(`/api/chapters/${chapter.id}`, {
    method: 'PUT',
    body: { blocks: [{ id: 'mem-b1', type: 'paragraph', content: '林昭推门进来。' }] },
  });

  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [
      { text: '不要用现代词', scope: 'general' },
      { text: '林昭右手有旧伤', scope: 'character', sourceName: '林昭' },
    ],
  });

  const contextBefore = await assembleContext({
    workId: work.id,
    chapterId: chapter.id,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  assert.ok(contextBefore.messages[0].content.includes('不要用现代词'));
  assert.ok(contextBefore.messages[0].content.includes('林昭右手有旧伤'));

  // 删人物：记忆标失效，注入消失
  const del = await server.request('/api/characters/mem-char-lin', { method: 'DELETE' });
  assert.strictEqual(del.status, 200);

  const invalid = await all(
    "SELECT * FROM memories WHERE source_type = 'character' AND source_id = 'mem-char-lin'"
  );
  assert.strictEqual(invalid.length, 1);
  assert.strictEqual(invalid[0].status, 'invalid');

  const contextAfter = await assembleContext({
    workId: work.id,
    chapterId: chapter.id,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  assert.ok(contextAfter.messages[0].content.includes('不要用现代词'), '通用记忆必须保留');
  assert.ok(!contextAfter.messages[0].content.includes('林昭右手有旧伤'), '失效记忆不再注入');
});

test('删章节：情节卡不残留，章节 / 情节记忆失效，通用记忆保留', async () => {
  const { work, chapter } = await seedWork('删章级联测试');
  const card = await plotCards.createCard({
    workId: work.id,
    chapterId: chapter.id,
    title: '要删掉的卡',
    kind: 'plot',
  });
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [
      { text: '全篇保持冷峻白描', scope: 'general' },
      { text: '本章要写一场雨', scope: 'chapter' },
      { text: '这张卡写一场追车', scope: 'plot', sourceName: '要删掉的卡' },
    ],
  });

  const del = await server.request(`/api/chapters/${chapter.id}`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);

  const cards = await all('SELECT id FROM plot_cards WHERE chapter_id = ?', [chapter.id]);
  assert.strictEqual(cards.length, 0, '章节下的情节卡必须一起删掉');

  const listRes = await server.request(`/api/plot-cards/work/${work.id}`);
  const listed = await listRes.json();
  assert.ok(!listed.some((row) => row.id === card.id), '左侧情节不能显示已删章节的卡');

  const rows = await all('SELECT * FROM memories WHERE work_id = ?', [work.id]);
  const chapterRow = rows.find((row) => row.scope === 'chapter');
  const plotRow = rows.find((row) => row.scope === 'plot');
  assert.strictEqual(chapterRow.status, 'invalid');
  assert.strictEqual(plotRow.status, 'invalid');

  const general = await all(
    "SELECT * FROM memories WHERE user_id = ? AND scope = 'general' AND text = '全篇保持冷峻白描'",
    [userId]
  );
  assert.strictEqual(general.length, 1);
  assert.strictEqual(general[0].status, 'active');
});

test('只删正文：派生情节卡标待同步、默认不注入，可手动重新同步', async () => {
  const { work, chapter } = await seedWork('待同步测试');
  const now = new Date().toISOString();
  await run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, source_block_id, stale, created_at, modified_at)
     VALUES (?, ?, ?, ?, 'plot', '', 0, 'doing', 'block-1', 0, ?, ?)`,
    ['mem-card-derived', work.id, chapter.id, '从正文派生的卡', now, now]
  );

  // 先写正文，再清空
  await server.request(`/api/chapters/${chapter.id}`, {
    method: 'PUT',
    body: { blocks: [{ id: 'block-1', type: 'paragraph', content: '雨下了一夜。' }] },
  });
  const emptied = await server.request(`/api/chapters/${chapter.id}`, {
    method: 'PUT',
    body: { blocks: [] },
  });
  assert.strictEqual(emptied.status, 200);

  const card = await plotCards.getCard('mem-card-derived');
  assert.strictEqual(card.stale, 1, '派生卡应标成待同步');

  const forContext = await plotCards.listForContext(work.id, chapter.id);
  assert.ok(!forContext.some((row) => row.id === 'mem-card-derived'), '待同步的卡不再注入');

  const resync = await server.request('/api/plot-cards/mem-card-derived/resync', {
    method: 'POST',
  });
  assert.strictEqual(resync.status, 200);
  const after = await resync.json();
  assert.strictEqual(after.stale, 0);
  assert.strictEqual(after.status, 'todo');
});

test('批量删除落墓碑：同一内容不会被抽取写回；失效来源可一键清理', async () => {
  const { work, chapter } = await seedWork('批量清理测试');
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [{ text: '通篇不要出现现代词', scope: 'general' }],
  });

  const rows = await all("SELECT * FROM memories WHERE user_id = ? AND scope = 'general'", [
    userId,
  ]);
  const target = rows.find((row) => row.text === '通篇不要出现现代词');
  assert.ok(target);

  const del = await server.request('/api/memories/delete', {
    method: 'POST',
    body: { ids: [target.id] },
  });
  assert.strictEqual(del.status, 200);
  assert.strictEqual((await del.json()).removed, 1);

  // 再抽到同一句：墓碑挡住，不复活
  const again = await notes.recordItems({
    userId,
    workId: work.id,
    items: [{ text: '通篇不要出现现代词', scope: 'general' }],
  });
  assert.strictEqual(again.recorded, 0);

  // 失效来源：先造一条，再让来源失效，然后一键清理
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [{ text: '本章开头先写雨声', scope: 'chapter' }],
  });
  await notes.invalidateBySource({
    userId,
    sourceType: 'chapter',
    sourceId: chapter.id,
    reason: '测试',
  });
  const cleanup = await server.request('/api/memories/cleanup-invalid', {
    method: 'POST',
    body: { workId: work.id },
  });
  assert.strictEqual(cleanup.status, 200);
  assert.ok((await cleanup.json()).removed >= 1);
});

test('删作品：本作品专用记忆清掉，通用记忆保留', async () => {
  const { work, chapter } = await seedWork('删作品测试');
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [
      { text: '全书统一第三人称', scope: 'general' },
      { text: '本章只写一个场景', scope: 'chapter' },
    ],
  });

  const del = await server.request(`/api/works/${work.id}`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);

  const left = await all('SELECT * FROM memories WHERE work_id = ?', [work.id]);
  assert.strictEqual(left.length, 0);

  const general = await all(
    "SELECT * FROM memories WHERE user_id = ? AND scope = 'general' AND text = '全书统一第三人称'",
    [userId]
  );
  assert.strictEqual(general.length, 1, '通用记忆不随作品删除');
});

// ---------------------------------------------------------------------------
// v1.5 来源级联 / 记忆关闭时的清理 / 重新生成回收
// ---------------------------------------------------------------------------

test('来源删除：排除台账跟着清（章 / 人物 / 设定）', async () => {
  const { work, chapter } = await seedWork('排除清理测试');
  const now = new Date().toISOString();
  await run(
    'INSERT INTO characters (id, work_id, name, created_at, modified_at) VALUES (?, ?, ?, ?, ?)',
    ['excl-char', work.id, '陈默', now, now]
  );
  await run(
    `INSERT INTO settings (id, work_id, category, name, content, created_at, modified_at)
     VALUES (?, ?, '世界', '许都', '都城', ?, ?)`,
    ['excl-setting', work.id, now, now]
  );

  await exclusions.add({
    userId,
    workId: work.id,
    items: [{ sourceType: 'chapter', sourceId: chapter.id, scope: 'source' }],
  });
  await exclusions.add({
    userId,
    workId: work.id,
    items: [{ sourceType: 'character', sourceId: 'excl-char', scope: 'source' }],
  });
  await exclusions.add({
    userId,
    workId: work.id,
    items: [{ sourceType: 'setting', sourceId: 'excl-setting', scope: 'source' }],
  });

  const before = await get(
    'SELECT COUNT(*) AS n FROM memory_exclusions WHERE user_id = ? AND work_id = ?',
    [userId, work.id]
  );
  assert.strictEqual(before.n, 3);

  const delChar = await server.request('/api/characters/excl-char', { method: 'DELETE' });
  assert.strictEqual(delChar.status, 200);

  const afterChar = await all(
    "SELECT id FROM memory_exclusions WHERE user_id = ? AND source_type = 'character'",
    [userId]
  );
  assert.strictEqual(afterChar.length, 0, '人物删除后它的排除行必须清掉');

  const delSetting = await server.request('/api/settings/excl-setting', { method: 'DELETE' });
  assert.strictEqual(delSetting.status, 200);

  const afterSetting = await all(
    "SELECT id FROM memory_exclusions WHERE user_id = ? AND source_type = 'setting'",
    [userId]
  );
  assert.strictEqual(afterSetting.length, 0, '设定删除后它的排除行必须清掉');

  const delChapter = await server.request(`/api/chapters/${chapter.id}`, { method: 'DELETE' });
  assert.strictEqual(delChapter.status, 200);

  const afterChapter = await all(
    "SELECT id FROM memory_exclusions WHERE user_id = ? AND source_type = 'chapter' AND source_id = ?",
    [userId, chapter.id]
  );
  assert.strictEqual(afterChapter.length, 0, '章节删除后它的排除行必须清掉');
});

test('记忆关闭时删章 / 清空正文：台账块仍然归零，重开也不召回', async () => {
  const { work, chapter } = await seedWork('记忆开关测试');
  await server.request(`/api/chapters/${chapter.id}`, {
    method: 'PUT',
    body: {
      blocks: [
        { id: 'sw-1', type: 'paragraph', content: '林昭握着一枚青铜令牌，站在雨夜的巷口。' },
      ],
    },
  });
  await indexer.indexSource({
    userId,
    workId: work.id,
    sourceType: 'chapter',
    sourceId: chapter.id,
  });
  const indexed = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND source_id = ?',
    [userId, chapter.id]
  );
  assert.ok(indexed.n >= 1, '先要有块');

  const originalEnabled = config.memoryEnabled;
  config.memoryEnabled = false;
  try {
    // 清空正文
    const emptied = await server.request(`/api/chapters/${chapter.id}`, {
      method: 'PUT',
      body: { blocks: [] },
    });
    assert.strictEqual(emptied.status, 200);
    await indexer.whenIdle();

    const afterEmpty = await get(
      'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND source_id = ?',
      [userId, chapter.id]
    );
    assert.strictEqual(afterEmpty.n, 0, '记忆关闭时清空正文也要把台账清干净');

    // 再写正文、建索引，然后在关闭状态下删章
    await server.request(`/api/chapters/${chapter.id}`, {
      method: 'PUT',
      body: {
        blocks: [
          { id: 'sw-2', type: 'paragraph', content: '林昭握着一枚青铜令牌，站在雨夜的巷口。' },
        ],
      },
    });
  } finally {
    config.memoryEnabled = originalEnabled;
  }

  await indexer.indexSource({
    userId,
    workId: work.id,
    sourceType: 'chapter',
    sourceId: chapter.id,
  });
  const reindexed = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND source_id = ?',
    [userId, chapter.id]
  );
  assert.ok(reindexed.n >= 1, '重新打开后可以再建块');

  config.memoryEnabled = false;
  try {
    const del = await server.request(`/api/chapters/${chapter.id}`, { method: 'DELETE' });
    assert.strictEqual(del.status, 200);
    await indexer.whenIdle();
  } finally {
    config.memoryEnabled = originalEnabled;
  }

  const left = await get(
    'SELECT COUNT(*) AS n FROM memory_chunks WHERE user_id = ? AND source_id = ?',
    [userId, chapter.id]
  );
  assert.strictEqual(left.n, 0, '记忆关闭时删章也要归零');

  // 重新启用后不召回（来源已经不存在）
  const recalled = await retriever.retrieve({
    userId,
    workId: work.id,
    query: '林昭握着一枚青铜令牌',
    excludeChapterId: chapter.id,
  });
  assert.strictEqual(recalled.degraded, false);
  assert.ok(!recalled.refs.some((ref) => ref.sourceId === chapter.id));
});

test('重新生成回收：只回收该消息派生且无其他来源的 extract 行，不写墓碑', async () => {
  const { work, chapter } = await seedWork('回收测试');
  const tombstonesBefore = await get(
    'SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?',
    [userId]
  );

  // 同一句话来自两条回答：一条临时消息、一条已无其他来源
  const sameText = '通篇不要用网络流行语';
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [{ text: sameText, scope: 'general' }],
    origin: 'extract',
    sourceMessageId: 'msg-a',
  });
  await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [{ text: sameText, scope: 'general' }],
    origin: 'extract',
    sourceMessageId: 'msg-b',
  });

  const row = await get(
    "SELECT id FROM memories WHERE user_id = ? AND scope = 'general' AND text = ?",
    [userId, sameText]
  );
  assert.ok(row, '同一内容只留一行记忆');

  // 删 msg-a：msg-b 还挂着，不能被回收
  const first = await notes.reclaimBySource({ userId, sourceId: 'msg-a' });
  assert.strictEqual(first.reclaimed, 0, '还有别的来源时不能回收');
  const still = await get('SELECT COUNT(*) AS n FROM memories WHERE id = ?', [row.id]);
  assert.strictEqual(still.n, 1);

  // 删 msg-b：现在没有任何来源，且是 extract → 删行
  const second = await notes.reclaimBySource({ userId, sourceId: 'msg-b' });
  assert.strictEqual(second.reclaimed, 1);
  const gone = await get('SELECT COUNT(*) AS n FROM memories WHERE id = ?', [row.id]);
  assert.strictEqual(gone.n, 0);

  const tombstonesAfter = await get(
    'SELECT COUNT(*) AS n FROM memory_tombstones WHERE user_id = ?',
    [userId]
  );
  assert.strictEqual(tombstonesAfter.n, tombstonesBefore.n, '回收不能写墓碑');

  // 回收后可以重新抽取（没有墓碑挡路）
  const again = await notes.recordItems({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    items: [{ text: sameText, scope: 'general' }],
    origin: 'extract',
    sourceMessageId: 'msg-c',
  });
  assert.strictEqual(again.recorded, 1, '回收后同一句可以重新抽取');

  // manual 的记忆不参与回收
  const manualText = '全篇保持冷峻白描';
  await notes.recordManualMessage({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    text: manualText,
    sourceMessageId: 'msg-manual',
  });
  await notes.reclaimBySource({ userId, sourceId: 'msg-manual' });
  const manualLeft = await get(
    'SELECT COUNT(*) AS n FROM memories WHERE user_id = ? AND text = ?',
    [userId, manualText]
  );
  assert.strictEqual(manualLeft.n, 1, 'manual 记忆不因为重新生成被删');

  // 历史无 provenance 的行不动
  const legacyId = 'legacy-no-provenance';
  await run(
    `INSERT INTO memories
       (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
        status, invalid_reason, origin, created_at, updated_at)
     VALUES (?, ?, NULL, 'general', '', '', '历史行没有来源', 'legacy-hash', 'active', '', 'extract', ?, ?)`,
    [legacyId, userId, new Date().toISOString(), new Date().toISOString()]
  );
  await notes.reclaimBySource({ userId, sourceId: 'msg-c' });
  const legacy = await get('SELECT COUNT(*) AS n FROM memories WHERE id = ?', [legacyId]);
  assert.strictEqual(legacy.n, 1, '没有来源记录的历史行不能被猜着删');
});
