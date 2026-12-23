'use strict';

/**
 * 跨章前情。
 *
 * 守住三件事：
 *   - 新章能读到上一章摘要 / 未解线索 / 在场人物；
 *   - 作者改的那一句落库，刷新后还在；
 *   - 改过的那一句真的进生成上下文，不是只显示不生效。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer, createUser } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');
const { assembleContext } = require('../services/context');
const chapterRecap = require('../services/agent/chapterRecap');

let server;
let seq = 0;

const SUMMARY = {
  progress: '杨平随父亲离开温县，在司马府与司马朗告别。',
  open_threads: '犀角弓为什么不能示人；司马朗欲言又止的那句话',
  setting: '建安四年冬，温县到城外驿道',
  characters: ['杨平', '杨俊', '司马朗'],
};

async function seedChapters() {
  seq += 1;
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user, '默认测试用户应当存在');

  const workId = `work-recap-${seq}`;
  const prevId = `chapter-recap-prev-${seq}`;
  const nextId = `chapter-recap-next-${seq}`;
  const now = new Date().toISOString();

  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, user.id, `前情测试${seq}`, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline,
       word_count, summary, summary_words, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'done', ?, '[]', '', 1200, ?, 1200, ?, ?)`,
    [
      prevId,
      workId,
      '第 1 章 温县',
      '杨平随父亲离开温县。',
      JSON.stringify(SUMMARY),
      now,
      now,
    ]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline,
       word_count, created_at, modified_at)
     VALUES (?, ?, ?, 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [nextId, workId, '第 2 章 驿道', now, now]
  );

  return { userId: user.id, workId, prevId, nextId };
}

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('新章能读到上一章摘要、未解线索与在场人物', async () => {
  const { nextId, prevId } = await seedChapters();

  const res = await server.request(`/api/chapters/${nextId}/recap`);
  assert.equal(res.status, 200);
  const recap = await res.json();

  assert.equal(recap.previous.id, prevId);
  assert.equal(recap.previous.seq, 1);
  assert.equal(recap.hasSummary, true);
  assert.deepEqual(
    recap.items.map((item) => item.label),
    ['上一章摘要', '未解线索', '在场人物']
  );
  assert.match(recap.items[0].text, /杨平随父亲离开温县/);
  assert.match(recap.items[1].text, /犀角弓/);
  assert.equal(recap.items[2].text, '杨平、杨俊、司马朗');
  assert.equal(recap.count, 3);
  assert.equal(recap.note, '');
});

test('作者改一句：落库、刷新后还在、计数加一', async () => {
  const { nextId } = await seedChapters();

  const saved = await server.request(`/api/chapters/${nextId}/recap`, {
    method: 'PUT',
    body: { note: '  杨平怀里还揣着那封没送出去的信。  ' },
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).note, '杨平怀里还揣着那封没送出去的信。');

  const again = await (await server.request(`/api/chapters/${nextId}/recap`)).json();
  assert.equal(again.note, '杨平怀里还揣着那封没送出去的信。');
  assert.equal(again.count, 4);

  // 清空 = 回到纯摘要
  const cleared = await server.request(`/api/chapters/${nextId}/recap`, {
    method: 'PUT',
    body: { note: '' },
  });
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.note, '');
  assert.equal(clearedBody.count, 3);
});

test('上一章没有摘要时前情为空，不编内容', async () => {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  const now = new Date().toISOString();
  const workId = `work-recap-empty-${crypto.randomUUID()}`;
  const chapterId = `chapter-recap-empty-${crypto.randomUUID()}`;
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '空前情', '', '', '', 0, ?, ?)`,
    [workId, user.id, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline,
       word_count, created_at, modified_at)
     VALUES (?, ?, '第 1 章', 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const recap = await (await server.request(`/api/chapters/${chapterId}/recap`)).json();
  assert.equal(recap.previous, null);
  assert.deepEqual(recap.items, []);
  assert.equal(recap.count, 0);
});

test('别人的章节读不到前情', async () => {
  const other = await createUser({ phone: '13900009901' });
  const now = new Date().toISOString();
  const workId = `work-recap-other-${crypto.randomUUID()}`;
  const chapterId = `chapter-recap-other-${crypto.randomUUID()}`;
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '别人的书', '', '', '', 0, ?, ?)`,
    [workId, other.id, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline,
       word_count, created_at, modified_at)
     VALUES (?, ?, '第 1 章', 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const res = await server.request(`/api/chapters/${chapterId}/recap`);
  assert.equal(res.status, 404);
});

test('作者改的那一句真的进生成上下文', async () => {
  const { userId, workId, nextId } = await seedChapters();
  const note = '杨平怀里还揣着那封没送出去的信。';

  await server.request(`/api/chapters/${nextId}/recap`, {
    method: 'PUT',
    body: { note },
  });

  const { messages } = await assembleContext({
    workId,
    chapterId: nextId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages.map((m) => m.content).join('\n\n');

  assert.ok(system.includes('作者确认的前情'), '上下文应带作者确认的前情');
  assert.ok(system.includes(note), '改后的那一句必须真的进请求');
  // 上一章摘要同样在上下文里，两处不互相替代
  assert.ok(system.includes('杨平随父亲离开温县'), '上一章摘要仍应保留');
});

test('recapItems 不拿空字段凑数', () => {
  assert.deepEqual(chapterRecap.recapItems({ progress: '', characters: [] }), []);
  const items = chapterRecap.recapItems({ progress: '推进了一件事', characters: ['甲'] });
  assert.deepEqual(items.map((item) => item.key), ['summary', 'characters']);
});
