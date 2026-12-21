'use strict';

/**
 * 章节交付质量状态的接口回归。
 *
 * 走真服务与真库：交付门禁记录写进 quality_runs，
 * 章节 GET/PUT 都能读回 pass/draft 与原因列表，不再默认当完成。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, get } = require('../database');
const delivery = require('../services/quality/delivery');

let server;

async function seedWork() {
  const workRes = await server.request('/api/works', {
    method: 'POST',
    body: { title: '温县旧事', genre: '历史', synopsis: '一场离开温县的远行' },
  });
  assert.strictEqual(workRes.status, 200);
  const work = await workRes.json();

  const chapterRes = await server.request(`/api/works/${work.id}/chapters`, {
    method: 'POST',
    body: { title: '第一章 山上' },
  });
  assert.strictEqual(chapterRes.status, 200);
  const chapter = await chapterRes.json();

  const row = await get('SELECT user_id FROM works WHERE id = ?', [work.id]);
  return { work, chapter, userId: row.user_id };
}

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('交付时有硬伤：保存 draft，章节接口返回状态与原因', async () => {
  const { work, chapter, userId } = await seedWork();
  const text = [
    '杨平今年十八岁。他是四岁来的温县。',
    '司马懿笑着说：「你爹把你扔我们家一扔十年。」',
    '司马防说：「这六年，你在我家吃、在我家住。」',
  ].join('\n\n');

  const quality = await delivery.evaluateDelivery({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    text,
    chapterWords: 924,
  });
  assert.strictEqual(quality.status, 'draft');
  assert.ok(quality.runId, '门禁结果应写进 quality_runs');
  assert.ok(
    quality.reasons.some((reason) => reason.name === '数字类事实冲突'),
    '原因列表里应包含数字类事实冲突'
  );

  const res = await server.request(`/api/chapters/${chapter.id}`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.quality.status, 'draft');
  assert.ok(body.quality.reasons.length >= 1);
  assert.ok(body.quality.checkedAt);
});

test('交付时无硬伤：保存 pass，刷新章节仍读得到', async () => {
  const { work, chapter, userId } = await seedWork();
  const text = require('node:fs').readFileSync(
    require('node:path').join(__dirname, 'fixtures/baseline/sample.md'),
    'utf8'
  );

  const quality = await delivery.evaluateDelivery({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    text,
    chapterWords: 924,
  });
  assert.strictEqual(quality.status, 'pass');
  assert.deepStrictEqual(quality.reasons, []);

  const res = await server.request(`/api/chapters/${chapter.id}`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.quality.status, 'pass');
  assert.deepStrictEqual(body.quality.reasons, []);
});

test('未跑过交付门禁的章节：返回 unchecked，不假装已完成', async () => {
  const { chapter } = await seedWork();
  const res = await server.request(`/api/chapters/${chapter.id}`);
  const body = await res.json();
  assert.strictEqual(body.quality.status, 'unchecked');
  assert.deepStrictEqual(body.quality.reasons, []);
});

test('保存正文后接口仍返回最近一次交付状态', async () => {
  const { work, chapter, userId } = await seedWork();
  await delivery.evaluateDelivery({
    userId,
    workId: work.id,
    chapterId: chapter.id,
    text: '杨平今年十八岁，四岁来的，一扔十年。',
    chapterWords: 924,
  });

  const res = await server.request(`/api/chapters/${chapter.id}`, {
    method: 'PUT',
    body: { blocks: [{ id: 'b1', type: 'paragraph', content: '杨平今年十八岁，四岁来的，一扔十年。' }] },
  });
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.strictEqual(body.quality.status, 'draft');
  assert.ok(body.quality.reasons.some((reason) => reason.name === '数字类事实冲突'));
});
