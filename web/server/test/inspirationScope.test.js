'use strict';

/**
 * 灵感的作用域与忽略持久化。
 *
 * 盯住三件事：
 *   1. 便签按作品 / 章节隔离，不跨作品串用；
 *   2. 同一作品同一章的同一条内容只存一份；
 *   3. 忽略 / 删除的方向落库，重新生成时被过滤；全部忽略时返回空态而不是又冒出来。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, all } = require('../database');
const inspirationPrompts = require('../services/inspirationPrompts');

let server;

async function seedWork(title) {
  const workRes = await server.request('/api/works', { method: 'POST', body: { title } });
  assert.strictEqual(workRes.status, 200);
  const work = await workRes.json();
  const chapterRes = await server.request(`/api/works/${work.id}/chapters`, {
    method: 'POST',
    body: { title: '第一章 雨夜' },
  });
  assert.strictEqual(chapterRes.status, 200);
  const chapter = await chapterRes.json();
  return { work, chapter };
}

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('便签按作品隔离，同作品同章按内容去重', async () => {
  const first = await seedWork('第一部');
  const second = await seedWork('第二部');

  const saveFirst = await server.request('/api/inspirations', {
    method: 'POST',
    body: {
      workId: first.work.id,
      chapterId: first.chapter.id,
      text: '雨夜里的车辙',
    },
  });
  assert.strictEqual(saveFirst.status, 200);
  const saved = await saveFirst.json();
  assert.strictEqual(saved.work_id, first.work.id);
  assert.strictEqual(saved.chapter_id, first.chapter.id);

  // 再存一遍同一句：返回同一条，不新增
  const saveAgain = await server.request('/api/inspirations', {
    method: 'POST',
    body: {
      workId: first.work.id,
      chapterId: first.chapter.id,
      text: '雨夜里的车辙',
    },
  });
  assert.strictEqual(saveAgain.status, 200);
  assert.strictEqual((await saveAgain.json()).id, saved.id);

  await server.request('/api/inspirations', {
    method: 'POST',
    body: { workId: second.work.id, chapterId: second.chapter.id, text: '另一部作品的念头' },
  });

  const listFirst = await server.request(`/api/inspirations?workId=${first.work.id}`);
  const firstItems = await listFirst.json();
  assert.strictEqual(firstItems.length, 1);
  assert.strictEqual(firstItems[0].text, '雨夜里的车辙');

  const listSecond = await server.request(`/api/inspirations?workId=${second.work.id}`);
  const secondItems = await listSecond.json();
  assert.strictEqual(secondItems.length, 1);
  assert.strictEqual(secondItems[0].text, '另一部作品的念头');
});

test('置顶会落库，列表按置顶优先返回', async () => {
  const { work, chapter } = await seedWork('置顶测试');
  const older = await (
    await server.request('/api/inspirations', {
      method: 'POST',
      body: { workId: work.id, chapterId: chapter.id, text: '先记下的一条' },
    })
  ).json();
  await server.request('/api/inspirations', {
    method: 'POST',
    body: { workId: work.id, chapterId: chapter.id, text: '后记下的一条' },
  });

  const pinRes = await server.request(`/api/inspirations/${older.id}`, {
    method: 'PUT',
    body: { pinned: 1 },
  });
  assert.strictEqual(pinRes.status, 200);
  assert.strictEqual((await pinRes.json()).pinned, 1);

  const list = await (await server.request(`/api/inspirations?workId=${work.id}`)).json();
  assert.strictEqual(list[0].id, older.id);
});

test('忽略落库：重新生成时过滤掉，全部忽略返回空态', async () => {
  const { work, chapter } = await seedWork('忽略测试');
  const original = inspirationPrompts.suggest;

  const ignoreRes = await server.request('/api/inspirations/ignore', {
    method: 'POST',
    body: { workId: work.id, chapterId: chapter.id, text: '已经被忽略的方向' },
  });
  assert.strictEqual(ignoreRes.status, 200);

  const rows = await all(
    "SELECT * FROM inspiration_ignores WHERE work_id = ? AND chapter_id = ?",
    [work.id, chapter.id]
  );
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].text, '已经被忽略的方向');

  inspirationPrompts.suggest = async () => ({
    groups: [
      {
        dimension: 'twist',
        label: '转折',
        prompts: [
          { id: 'p1', text: '已经被忽略的方向', anchor: '第一章', reason: '测试' },
          { id: 'p2', text: '一个新的方向', anchor: '第一章', reason: '测试' },
        ],
      },
    ],
    generatedAt: new Date().toISOString(),
  });

  try {
    const res = await server.request('/api/inspirations/suggestions', {
      method: 'POST',
      body: { workId: work.id, chapterId: chapter.id },
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    const texts = data.groups.flatMap((group) => group.prompts.map((item) => item.text));
    assert.deepStrictEqual(texts, ['一个新的方向'], '忽略过的方向不能再出现');

    // 换一个章节：同一句在别的章没有被忽略，应该能看到
    const otherChapter = await (
      await server.request(`/api/works/${work.id}/chapters`, {
        method: 'POST',
        body: { title: '第二章' },
      })
    ).json();
    const otherRes = await server.request('/api/inspirations/suggestions', {
      method: 'POST',
      body: { workId: work.id, chapterId: otherChapter.id },
    });
    const otherData = await otherRes.json();
    assert.ok(
      otherData.groups[0].prompts.some((item) => item.text === '已经被忽略的方向'),
      '忽略只作用于同一章'
    );

    // 模型只剩下被忽略的那一条：返回空态
    inspirationPrompts.suggest = async () => ({
      groups: [
        {
          dimension: 'twist',
          label: '转折',
          prompts: [{ id: 'p1', text: '已经被忽略的方向', anchor: '', reason: '' }],
        },
      ],
      generatedAt: new Date().toISOString(),
    });
    const emptyRes = await server.request('/api/inspirations/suggestions', {
      method: 'POST',
      body: { workId: work.id, chapterId: chapter.id },
    });
    const emptyData = await emptyRes.json();
    assert.deepStrictEqual(emptyData.groups, []);
    assert.strictEqual(emptyData.allIgnored, true);
  } finally {
    inspirationPrompts.suggest = original;
  }
});

test('删除便签同时记忽略，避免同一方向再被提出来', async () => {
  const { work, chapter } = await seedWork('删除灵感测试');
  const saved = await (
    await server.request('/api/inspirations', {
      method: 'POST',
      body: { workId: work.id, chapterId: chapter.id, text: '删掉的方向' },
    })
  ).json();

  const del = await server.request(`/api/inspirations/${saved.id}`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);

  const ignores = await all(
    "SELECT * FROM inspiration_ignores WHERE work_id = ? AND chapter_id = ?",
    [work.id, chapter.id]
  );
  assert.strictEqual(ignores.length, 1);
  assert.strictEqual(ignores[0].text, '删掉的方向');
});
