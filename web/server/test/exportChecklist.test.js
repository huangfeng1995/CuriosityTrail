'use strict';

/**
 * 导出前检查。
 *
 * 守住三件事：
 *   - 检查表按章节给出可交付 / 草稿 / 未检查；
 *   - 导出接口支持 chapters= 只导选中范围，且不传时仍是整部作品；
 *   - 别人的作品读不到检查表。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer, createUser } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, get, run } = require('../database');

let server;

async function seedWork() {
  const user = await get('SELECT id FROM users WHERE phone = ?', [server.phone]);
  assert.ok(user);
  const now = new Date().toISOString();
  const workId = `work-export-${crypto.randomUUID()}`;
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '导出检查', '', '', '', 0, ?, ?)`,
    [workId, user.id, now, now]
  );

  const chapters = [
    { id: `ch-pass-${crypto.randomUUID()}`, seq: 1, title: '第 1 章 可交付', passed: 1 },
    { id: `ch-draft-${crypto.randomUUID()}`, seq: 2, title: '第 2 章 草稿', passed: 0 },
    { id: `ch-unchecked-${crypto.randomUUID()}`, seq: 3, title: '第 3 章 未检查', passed: null },
  ];

  for (const chapter of chapters) {
    await run(
      `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline,
         word_count, created_at, modified_at)
       VALUES (?, ?, ?, ?, '第一卷', 'draft', ?, '[]', '', 100, ?, ?)`,
      [chapter.id, workId, chapter.title, chapter.seq, `正文${chapter.seq}`, now, now]
    );
    if (chapter.passed !== null) {
      await run(
        `INSERT INTO quality_runs (id, user_id, work_id, chapter_id, chapter_seq, chapter_title,
           passed, rules_json, findings_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
        [
          `qr-${crypto.randomUUID()}`,
          user.id,
          workId,
          chapter.id,
          chapter.seq,
          chapter.title,
          chapter.passed,
          JSON.stringify([
            { ruleId: 'deliveryGate', ruleName: '交付门禁', status: chapter.passed ? 'pass' : 'fail' },
          ]),
          now,
        ]
      );
    }
  }

  return { workId, chapters, userId: user.id };
}

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('检查表给出每章质量档：可交付 / 草稿 / 未检查', async () => {
  const { workId, chapters } = await seedWork();

  const res = await server.request(`/api/export/work/${workId}/checklist`);
  assert.equal(res.status, 200);
  const body = await res.json();

  assert.equal(body.chapters.length, 3);
  const byId = new Map(body.chapters.map((chapter) => [chapter.id, chapter]));
  assert.equal(byId.get(chapters[0].id).quality.status, 'pass');
  assert.equal(byId.get(chapters[1].id).quality.status, 'draft');
  assert.equal(byId.get(chapters[2].id).quality.status, 'unchecked');
});

test('chapters= 只导勾选范围，不再整本导出', async () => {
  const { workId, chapters } = await seedWork();
  const ids = [chapters[0].id, chapters[2].id].join(',');

  const res = await server.request(`/api/export/work/${workId}/txt?chapters=${ids}`);
  assert.equal(res.status, 200);
  const text = await res.text();

  assert.ok(text.includes('第 1 章 可交付'));
  assert.ok(text.includes('第 3 章 未检查'));
  assert.ok(!text.includes('第 2 章 草稿'), '没勾的章节不应被导出');
});

test('不带 chapters= 时保持原行为：整部作品', async () => {
  const { workId } = await seedWork();

  const res = await server.request(`/api/export/work/${workId}/txt`);
  const text = await res.text();
  assert.ok(text.includes('第 1 章 可交付'));
  assert.ok(text.includes('第 2 章 草稿'));
  assert.ok(text.includes('第 3 章 未检查'));
});

test('别人的作品读不到检查表', async () => {
  const other = await createUser({ phone: '13900009902' });
  const now = new Date().toISOString();
  const workId = `work-export-other-${crypto.randomUUID()}`;
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '别人的书', '', '', '', 0, ?, ?)`,
    [workId, other.id, now, now]
  );

  const res = await server.request(`/api/export/work/${workId}/checklist`);
  assert.equal(res.status, 404);
});
