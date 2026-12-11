'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { setupTempEnv } = require('./helpers');

const env = setupTempEnv();
const { ready, run, get } = require('../database');
const skeletonAnchor = require('../services/agent/skeletonAnchor');

test.before(async () => {
  await ready;
});

test.after(() => env.cleanup());

async function seed() {
  const now = new Date().toISOString();
  await run(
    'INSERT INTO users (id, phone, nickname, role, created_at) VALUES (?, ?, ?, ?, ?)',
    ['u-skeleton', '13900009999', '骨架作者', 'user', now]
  );
  await run(
    `INSERT INTO works (id, user_id, title, genre, outline, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ['w-skeleton', 'u-skeleton', '骨架测试', '悬疑', '第一章：发现旧信。第二章：对峙。', now, now]
  );
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, status, content, outline, summary, word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'c-skeleton',
      'w-skeleton',
      '旧信',
      3,
      'completed',
      '他先把旧信摊在桌上。\n\n中段，他发现落款日期不对。\n\n最后，他把信折回去，问了一句：谁改过日期？',
      '先发现旧信；中段核对日期；结尾留下谁改过日期的疑问。',
      JSON.stringify({ progress: '发现落款日期不对', open_threads: '谁改过日期' }),
      1200,
      now,
      now,
    ]
  );
  await run(
    `INSERT INTO quality_runs
       (id, user_id, work_id, chapter_id, passed, rounds, total_findings, unresolved, fixed, created_at)
     VALUES (?, ?, ?, ?, 1, 1, 0, 0, 0, ?)`,
    ['q-skeleton', 'u-skeleton', 'w-skeleton', 'c-skeleton', now]
  );
}

test('从作者保留的章节提炼骨架并缓存', async () => {
  await seed();
  const injection = await skeletonAnchor.buildInjection({
    workId: 'w-skeleton',
    userId: 'u-skeleton',
  });
  assert.match(injection, /作者自己的编排骨架/);
  assert.match(injection, /第 3 章《旧信》/);
  assert.match(injection, /开场：/);
  assert.match(injection, /收束：/);
  assert.match(injection, /不抄句子/);

  const cached = await get('SELECT * FROM work_anchor_skeletons WHERE work_id = ?', ['w-skeleton']);
  assert.ok(cached);
  assert.strictEqual(cached.source_chapter_id, 'c-skeleton');

  const decision = await get(
    "SELECT * FROM work_decisions WHERE work_id = ? AND step = 'auto_skeleton'",
    ['w-skeleton']
  );
  assert.ok(decision);
  assert.strictEqual(decision.actor, 'editor');
});

test('没有满意章节时不注入，也不退回内置范文', async () => {
  const injection = await skeletonAnchor.buildInjection({ workId: 'w-empty' });
  assert.strictEqual(injection, '');
});
