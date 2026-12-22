'use strict';

/**
 * AI 改动账本。
 *
 * 要守住的三件事：
 *   1. 每次 AI 改正文都留一条账，刷新/重启后还在（落 SQLite）；
 *   2. 单条还原只动那一段；这一段之后又被改过时必须报覆盖，不能假装成功；
 *   3. 整章退回要回到「第一次 AI 改动之前」，而不是退回上一次保存。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const app = require('../app');
const { all, get, ready } = require('../database');

let server;
let workId;
let chapterId;

const ORIGINAL = [
  { id: 'b1', type: 'paragraph', content: '杨平推门进来。' },
  { id: 'b2', type: 'paragraph', content: '他把抄本藏进袖中。' },
];

async function blocks() {
  const row = await get('SELECT blocks FROM chapters WHERE id = ?', [chapterId]);
  return JSON.parse(row.blocks);
}

async function record(changes, baselineBlocks = ORIGINAL) {
  return server.request(`/api/chapters/${chapterId}/ai-changes`, {
    method: 'POST',
    body: { changes, baselineBlocks },
  });
}

async function list() {
  const res = await server.request(`/api/chapters/${chapterId}/ai-changes`);
  assert.strictEqual(res.status, 200);
  return (await res.json()).changes;
}

test.before(async () => {
  await ready;
  server = await startServer(app);
  const work = await (
    await server.request('/api/works', { method: 'POST', body: { title: '账本测试' } })
  ).json();
  workId = work.id;
  const chapter = await (
    await server.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      body: { title: '第 1 章' },
    })
  ).json();
  chapterId = chapter.id;
  const saved = await server.request(`/api/chapters/${chapterId}`, {
    method: 'PUT',
    body: { blocks: ORIGINAL },
  });
  assert.strictEqual(saved.status, 200);
});

test.after(async () => {
  await server.close();
  env.cleanup();
});

test('记一条改动：落库并在列表里带回改前/改后与理由', async () => {
  const res = await record([
    {
      source: 'inline',
      action: 'replace',
      blockId: 'b1',
      blockIndex: 0,
      before: '杨平推门进来。',
      after: '杨平推开门，雪气灌进来。',
      reason: '让进门这一下有声音',
      instruction: '改得更具体',
    },
  ]);
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).recorded, 1);

  await server.request(`/api/chapters/${chapterId}`, {
    method: 'PUT',
    body: {
      blocks: [
        { id: 'b1', type: 'paragraph', content: '杨平推开门，雪气灌进来。' },
        ORIGINAL[1],
      ],
    },
  });

  const changes = await list();
  assert.strictEqual(changes.length, 1);
  assert.strictEqual(changes[0].source, 'inline');
  assert.strictEqual(changes[0].blockId, 'b1');
  assert.strictEqual(changes[0].before, '杨平推门进来。');
  assert.strictEqual(changes[0].after, '杨平推开门，雪气灌进来。');
  assert.strictEqual(changes[0].reason, '让进门这一下有声音');
  assert.strictEqual(changes[0].status, 'active');
  assert.strictEqual(changes[0].restorable, true);
  assert.ok(changes[0].createdAt, '要带时间');
});

test('改前改后一样的不记账', async () => {
  const res = await record([
    { source: 'inline', blockId: 'b2', blockIndex: 1, before: '一样', after: '一样' },
  ]);
  assert.strictEqual((await res.json()).recorded, 0);
});

test('第二个段落再来一条：列表两条、最新在前', async () => {
  const res = await record([
    {
      source: 'chapter',
      action: 'replace',
      blockId: 'b2',
      blockIndex: 1,
      before: '他把抄本藏进袖中。',
      after: '他把抄本塞进袖中，指尖蹭到封皮。',
      reason: '章末落在物件上',
    },
  ]);
  assert.strictEqual(res.status, 200);
  await server.request(`/api/chapters/${chapterId}`, {
    method: 'PUT',
    body: {
      blocks: [
        { id: 'b1', type: 'paragraph', content: '杨平推开门，雪气灌进来。' },
        { id: 'b2', type: 'paragraph', content: '他把抄本塞进袖中，指尖蹭到封皮。' },
      ],
    },
  });

  const changes = await list();
  assert.strictEqual(changes.length, 2);
  assert.strictEqual(changes[0].blockId, 'b2', '最新一条在前');
  assert.ok(changes.every((item) => item.restorable));
});

test('基线只建一份：第一次 AI 改动前的手动快照', async () => {
  const rows = await all(
    "SELECT * FROM chapter_versions WHERE chapter_id = ? AND label = 'AI 改动前'",
    [chapterId]
  );
  assert.strictEqual(rows.length, 1);
  const chapter = await get('SELECT ai_baseline_version_id FROM chapters WHERE id = ?', [
    chapterId,
  ]);
  assert.strictEqual(chapter.ai_baseline_version_id, rows[0].id);
  // 基线存的是第一次改动之前的正文
  const baseline = JSON.parse(rows[0].blocks);
  assert.deepStrictEqual(
    baseline.map((block) => block.content),
    ORIGINAL.map((block) => block.content)
  );
});

test('单条还原：只退那一段，较早一条仍在', async () => {
  const before = await list();
  const latest = before[0];
  const earlier = before[1];

  const res = await server.request(
    `/api/chapters/${chapterId}/ai-changes/${latest.id}/restore`,
    { method: 'POST' }
  );
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  const restoredBlocks = JSON.parse(data.chapter.blocks);
  assert.strictEqual(restoredBlocks[1].content, '他把抄本藏进袖中。');
  // 较早那一条的正文没被连带改动
  assert.strictEqual(restoredBlocks[0].content, '杨平推开门，雪气灌进来。');

  const after = await list();
  const restoredRow = after.find((item) => item.id === latest.id);
  const earlierRow = after.find((item) => item.id === earlier.id);
  assert.strictEqual(restoredRow.status, 'restored');
  assert.strictEqual(restoredRow.restorable, false);
  assert.strictEqual(earlierRow.status, 'active', '较早一条仍在');
});

test('重复还原同一条：409，不假装成功', async () => {
  const changes = await list();
  const restored = changes.find((item) => item.status === 'restored');
  const res = await server.request(
    `/api/chapters/${chapterId}/ai-changes/${restored.id}/restore`,
    { method: 'POST' }
  );
  assert.strictEqual(res.status, 409);
  assert.strictEqual((await res.json()).code, 'ALREADY_RESTORED');
});

test('段落被后续改动覆盖：409 SUPERSEDED，并标成已覆盖', async () => {
  // 作者在那一段上又改了一次，改后的原文已经对不上
  await server.request(`/api/chapters/${chapterId}`, {
    method: 'PUT',
    body: {
      blocks: [
        { id: 'b1', type: 'paragraph', content: '杨平推开门。' },
        { id: 'b2', type: 'paragraph', content: '他把抄本藏进袖中。' },
      ],
    },
  });

  const earlier = (await list()).find((item) => item.status === 'active');
  assert.ok(earlier, '应还有一条有效记录');
  const res = await server.request(
    `/api/chapters/${chapterId}/ai-changes/${earlier.id}/restore`,
    { method: 'POST' }
  );
  assert.strictEqual(res.status, 409);
  const body = await res.json();
  assert.strictEqual(body.code, 'SUPERSEDED');
  assert.match(body.error, /又被改过/);

  const row = (await list()).find((item) => item.id === earlier.id);
  assert.strictEqual(row.status, 'superseded');
  assert.strictEqual(row.superseded, true);
});

test('整章退回：回到第一次 AI 改动前，账目全部作废', async () => {
  const res = await server.request(`/api/chapters/${chapterId}/ai-changes/rollback`, {
    method: 'POST',
  });
  assert.strictEqual(res.status, 200);
  const data = await res.json();
  assert.deepStrictEqual(
    JSON.parse(data.chapter.blocks).map((block) => block.content),
    ORIGINAL.map((block) => block.content)
  );

  const changes = await list();
  assert.ok(changes.length >= 2);
  assert.ok(
    changes.every((item) => ['rolled_back', 'restored'].includes(item.status)),
    '有效与已覆盖的都要作废'
  );

  const chapter = await get('SELECT ai_baseline_version_id FROM chapters WHERE id = ?', [
    chapterId,
  ]);
  assert.strictEqual(chapter.ai_baseline_version_id, '', '基线指针清空，下次改动重新建');
});

test('没有 AI 改动记录时不能整章退回', async () => {
  const res = await server.request(`/api/chapters/${chapterId}/ai-changes/rollback`, {
    method: 'POST',
  });
  assert.strictEqual(res.status, 409);
  assert.strictEqual((await res.json()).code, 'NO_BASELINE');
});

test('不存在的章节：读写账本都是 404，不报 500', async () => {
  const res = await server.request('/api/chapters/not-a-real-chapter/ai-changes');
  assert.strictEqual(res.status, 404);
  const missing = await server.request('/api/chapters/not-a-real-chapter/ai-changes', {
    method: 'POST',
    body: { changes: [{ source: 'inline', blockId: 'x', before: 'a', after: 'b' }] },
  });
  assert.strictEqual(missing.status, 404);
});
