'use strict';

/**
 * 建章卡的视角字段。
 *
 * 建章卡会把「视角」随章节一起落库；老客户端不传时保持空串，
 * 与升级前的章节行为完全一致（生成时按老口径推断）。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const app = require('../app');
const { all, ready } = require('../database');

let server;
let workId;

test.before(async () => {
  // 必须先等迁移跑完再登录：验证码要走库，库没建好会 500。
  await ready;
  server = await startServer(app);
  const res = await server.request('/api/works', {
    method: 'POST',
    body: { title: '建章卡测试' },
  });
  assert.strictEqual(res.status, 200);
  workId = (await res.json()).id;
});

test.after(async () => {
  await server.close();
  env.cleanup();
});

test('新建章节：带视角时落库，并在章节详情里读回', async () => {
  const res = await server.request(`/api/works/${workId}/chapters`, {
    method: 'POST',
    body: { title: '第 1 章', outline: '杨平离开温县', perspective: '第三人称·主角' },
  });
  assert.strictEqual(res.status, 200);
  const chapter = await res.json();
  assert.strictEqual(chapter.title, '第 1 章');
  assert.strictEqual(chapter.outline, '杨平离开温县');
  assert.strictEqual(chapter.perspective, '第三人称·主角');

  const detail = await (await server.request(`/api/chapters/${chapter.id}`)).json();
  assert.strictEqual(detail.perspective, '第三人称·主角');
});

test('新建章节：不传视角时保持空串（向后兼容）', async () => {
  const res = await server.request(`/api/works/${workId}/chapters`, {
    method: 'POST',
    body: {},
  });
  assert.strictEqual(res.status, 200);
  const chapter = await res.json();
  // 老行为：不给标题时按序号兜底
  assert.strictEqual(chapter.title, '第 2 章');
  assert.strictEqual(chapter.perspective, '');
});

test('更新章节：只改视角时不动正文与大纲', async () => {
  const created = await (
    await server.request(`/api/works/${workId}/chapters`, {
      method: 'POST',
      body: { title: '第 3 章', outline: '旧大纲', perspective: '第三人称·主角' },
    })
  ).json();

  const res = await server.request(`/api/chapters/${created.id}`, {
    method: 'PUT',
    body: { perspective: '第一人称·主角' },
  });
  assert.strictEqual(res.status, 200);
  const updated = await res.json();
  assert.strictEqual(updated.perspective, '第一人称·主角');
  assert.strictEqual(updated.title, '第 3 章');
  assert.strictEqual(updated.outline, '旧大纲');

  // 不传视角的保存不会把它清空
  const again = await server.request(`/api/chapters/${created.id}`, {
    method: 'PUT',
    body: { outline: '新大纲' },
  });
  const kept = await again.json();
  assert.strictEqual(kept.perspective, '第一人称·主角');
  assert.strictEqual(kept.outline, '新大纲');
});

test('老库升级：chapters 表补上 perspective 列，老章默认空串', async () => {
  const columns = await all('PRAGMA table_info(chapters)');
  const perspective = columns.find((column) => column.name === 'perspective');
  assert.ok(perspective, 'chapters 应有 perspective 列');
  assert.strictEqual(perspective.notnull, 1);
  assert.strictEqual(perspective.dflt_value, "''");
});
