'use strict';

/**
 * 真实老库：finding_reviews 的 verdict 只允许 ignored / appealed。
 *
 * 本次在版本 26 内扩容（不抬 user_version）：加 rejected / resolved。
 * SQLite 改不了 CHECK，只能重建表，所以这里盯的是重建路径本身：
 *   1. 作者已有的处理记录一行不丢、字段逐列不变；
 *   2. user_version 仍是 26；
 *   3. 两个索引都补回来了（唯一索引是 ON CONFLICT 的前提，漏建直接 500）；
 *   4. 新状态可写、非法状态仍被 CHECK 拒绝；
 *   5. 二次启动幂等，不会重复重建。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const sqlite3 = require('sqlite3');

const { setupTempEnv } = require('./helpers');

const env = setupTempEnv();
const dbFile = path.join(env.dataDir, 'curiosity.db');

const USER_ID = 'u-v26';
const WORK_ID = 'w-v26';
const CHAPTER_ID = 'c-v26';
const CONVERSATION_ID = 'conv-v26';

const OLD_REVIEWS = [
  {
    id: 'fr-ignored',
    message_id: 'msg-v26-1',
    finding_id: 'f1',
    verdict: 'ignored',
    reason: '这句是有意留白',
    reply: '',
    created_at: '2026-03-01T00:00:00.000Z',
    updated_at: '2026-03-01T00:00:00.000Z',
  },
  {
    id: 'fr-appealed',
    message_id: 'msg-v26-2',
    finding_id: 'f2',
    verdict: 'appealed',
    reason: '前文交代过',
    reply: '确实交代过，这条我撤回。',
    created_at: '2026-03-02T00:00:00.000Z',
    updated_at: '2026-03-03T00:00:00.000Z',
  },
];

let logs = [];
const realLog = console.log;
console.log = (...args) => {
  logs.push(args.join(' '));
  realLog(...args);
};

function seedOldDb() {
  return new Promise((resolve, reject) => {
    const raw = new sqlite3.Database(dbFile);
    raw.exec(
      `
      PRAGMA user_version = 26;

      CREATE TABLE users (
        id         TEXT PRIMARY KEY,
        phone      TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );
      INSERT INTO users (id, phone, created_at)
      VALUES ('${USER_ID}', '13800000026', '2026-01-01T00:00:00.000Z');

      CREATE TABLE works (
        id          TEXT PRIMARY KEY,
        user_id     TEXT,
        title       TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        modified_at TEXT NOT NULL
      );
      INSERT INTO works (id, user_id, title, created_at, modified_at)
      VALUES ('${WORK_ID}', '${USER_ID}', '迁移前就存在的作品',
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

      CREATE TABLE conversations (
        id         TEXT PRIMARY KEY,
        user_id    TEXT,
        work_id    TEXT,
        title      TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
      VALUES ('${CONVERSATION_ID}', '${USER_ID}', '${WORK_ID}', '审稿',
              '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z');

      CREATE TABLE messages (
        id              TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role            TEXT NOT NULL,
        content         TEXT,
        created_at      TEXT NOT NULL
      );
      INSERT INTO messages (id, conversation_id, role, content, created_at)
      VALUES ('msg-v26-1', '${CONVERSATION_ID}', 'assistant', '审稿意见一', '2026-03-01T00:00:00.000Z'),
             ('msg-v26-2', '${CONVERSATION_ID}', 'assistant', '审稿意见二', '2026-03-02T00:00:00.000Z');

      -- v26 老结构：CHECK 里只有 ignored / appealed
      CREATE TABLE finding_reviews (
        id           TEXT PRIMARY KEY,
        user_id      TEXT NOT NULL,
        work_id      TEXT NOT NULL DEFAULT '',
        chapter_id   TEXT NOT NULL DEFAULT '',
        message_id   TEXT NOT NULL,
        finding_id   TEXT NOT NULL,
        verdict      TEXT NOT NULL CHECK (verdict IN ('ignored','appealed')),
        reason       TEXT NOT NULL DEFAULT '',
        reply        TEXT NOT NULL DEFAULT '',
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE UNIQUE INDEX idx_finding_reviews_unique
        ON finding_reviews(message_id, finding_id);
      CREATE INDEX idx_finding_reviews_chapter
        ON finding_reviews(chapter_id, created_at);

      ${OLD_REVIEWS.map(
        (r) => `INSERT INTO finding_reviews
          (id, user_id, work_id, chapter_id, message_id, finding_id,
           verdict, reason, reply, created_at, updated_at)
        VALUES ('${r.id}', '${USER_ID}', '${WORK_ID}', '${CHAPTER_ID}', '${r.message_id}',
                '${r.finding_id}', '${r.verdict}', '${r.reason}', '${r.reply}',
                '${r.created_at}', '${r.updated_at}');`
      ).join('\n')}
      `,
      (err) => {
        raw.close();
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

let db;

test.before(async () => {
  await seedOldDb();
  db = require('../database');
  await db.ready;
});

test.after(() => {
  console.log = realLog;
  env.cleanup();
});

test('老库升级：CHECK 放开 rejected/resolved，处理记录逐列不变', async () => {
  const version = await db.get('PRAGMA user_version');
  assert.strictEqual(version.user_version, 26, '版本 26 内增量，不能抬 user_version');

  const table = await db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_reviews'"
  );
  assert.match(table.sql, /'rejected'/, 'CHECK 应包含 rejected');
  assert.match(table.sql, /'resolved'/, 'CHECK 应包含 resolved');
  assert.match(table.sql, /'ignored'/, '原有状态不能丢');
  assert.match(table.sql, /'appealed'/, '原有状态不能丢');

  const rows = await db.all('SELECT * FROM finding_reviews ORDER BY id');
  assert.strictEqual(rows.length, OLD_REVIEWS.length, '老记录不能丢行');
  for (const expected of OLD_REVIEWS) {
    const actual = rows.find((r) => r.id === expected.id);
    assert.ok(actual, `记录 ${expected.id} 应保留`);
    assert.strictEqual(actual.user_id, USER_ID);
    assert.strictEqual(actual.work_id, WORK_ID);
    assert.strictEqual(actual.chapter_id, CHAPTER_ID);
    assert.strictEqual(actual.message_id, expected.message_id);
    assert.strictEqual(actual.finding_id, expected.finding_id);
    assert.strictEqual(actual.verdict, expected.verdict);
    assert.strictEqual(actual.reason, expected.reason);
    assert.strictEqual(actual.reply, expected.reply);
    assert.strictEqual(actual.created_at, expected.created_at);
    assert.strictEqual(actual.updated_at, expected.updated_at);
  }
});

test('老库升级：唯一索引与章节索引都补回来了（ON CONFLICT 依赖它）', async () => {
  const indexes = (await db.all('PRAGMA index_list(finding_reviews)')).map((i) => ({
    name: i.name,
    unique: i.unique,
  }));
  const unique = indexes.find((i) => i.name === 'idx_finding_reviews_unique');
  assert.ok(unique, '唯一索引必须补建，漏了会让重复处理直接 500');
  assert.strictEqual(unique.unique, 1, '(message_id, finding_id) 必须是唯一索引');
  assert.ok(
    indexes.some((i) => i.name === 'idx_finding_reviews_chapter'),
    '按章节的普通索引也要补建'
  );
});

test('老库升级：ON CONFLICT upsert 可用，重复处理只更新同一条', async () => {
  const ts = '2026-04-01T00:00:00.000Z';
  const sql = `INSERT INTO finding_reviews
      (id, user_id, work_id, chapter_id, message_id, finding_id,
       verdict, reason, reply, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(message_id, finding_id) DO UPDATE SET
      verdict = excluded.verdict,
      reason = excluded.reason,
      reply = excluded.reply,
      work_id = excluded.work_id,
      chapter_id = excluded.chapter_id,
      updated_at = excluded.updated_at`;

  // 第一次：新状态 rejected，不要求理由
  await db.run(sql, [
    'fr-new-1', USER_ID, WORK_ID, CHAPTER_ID, 'msg-v26-1', 'f7',
    'rejected', '', '', ts, ts,
  ]);

  // 第二次：同一条意见改判 resolved，不堆新行
  await db.run(sql, [
    'fr-new-2', USER_ID, WORK_ID, CHAPTER_ID, 'msg-v26-1', 'f7',
    'resolved', '', '', ts, '2026-04-02T00:00:00.000Z',
  ]);

  const rows = await db.all(
    'SELECT * FROM finding_reviews WHERE message_id = ? AND finding_id = ?',
    ['msg-v26-1', 'f7']
  );
  assert.strictEqual(rows.length, 1, 'ON CONFLICT 必须命中唯一索引，不能插入第二条');
  assert.strictEqual(rows[0].verdict, 'resolved');
  assert.strictEqual(rows[0].updated_at, '2026-04-02T00:00:00.000Z');
  assert.strictEqual(rows[0].work_id, WORK_ID);
});

test('老库升级：非法状态仍被 CHECK 拒绝', async () => {
  await assert.rejects(
    db.run(
      `INSERT INTO finding_reviews
         (id, user_id, work_id, chapter_id, message_id, finding_id,
          verdict, reason, reply, created_at, updated_at)
       VALUES ('fr-bad', ?, ?, ?, 'msg-v26-9', 'f9', 'dismissed', '', '',
               '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z')`,
      [USER_ID, WORK_ID, CHAPTER_ID]
    ),
    /CHECK/,
    '未知状态不能被写入'
  );
});

test('老库升级：二次启动幂等，不重复重建也不丢行', async () => {
  const before = await db.get('SELECT COUNT(*) AS c FROM finding_reviews');

  await db.close();
  logs = [];
  await db.reopen();

  assert.ok(
    !logs.some((line) => line.includes('执行增量迁移')),
    '二次启动不应再走版本迁移'
  );

  const version = await db.get('PRAGMA user_version');
  assert.strictEqual(version.user_version, 26);

  const after = await db.get('SELECT COUNT(*) AS c FROM finding_reviews');
  assert.strictEqual(after.c, before.c, '二次启动后行数不能变化');

  const table = await db.get(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_reviews'"
  );
  assert.match(table.sql, /'rejected'/, '二次启动不应把表退回旧 CHECK');

  const indexes = (await db.all('PRAGMA index_list(finding_reviews)')).map((i) => i.name);
  assert.ok(indexes.includes('idx_finding_reviews_unique'));
  assert.ok(indexes.includes('idx_finding_reviews_chapter'));
});

test('同一库连续启动两次：finding_reviews 不重建、数据不变', async () => {
  // 守的是「两处 CHECK 文本不一致」这个坑：SCHEMA 常量里没写 rejected 时，
  // 每次启动都会判定老表需要重建——数据照样搬得过去，看不出异常，
  // 但每次启动都在做无谓的 DROP/CREATE（并发启动、备份期间尤其危险）。
  //
  // 判定手段用 PRAGMA schema_version：SQLite 每次真正改结构都会 +1，
  // 而 IF NOT EXISTS 的空操作不会。表被重建过，这个数就一定变了。
  const before = {
    schemaVersion: (await db.get('PRAGMA schema_version')).schema_version,
    tableSql: (
      await db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_reviews'")
    ).sql,
    rows: await db.all('SELECT * FROM finding_reviews ORDER BY id'),
  };

  await db.close();
  await db.reopen();

  const after = {
    schemaVersion: (await db.get('PRAGMA schema_version')).schema_version,
    tableSql: (
      await db.get("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'finding_reviews'")
    ).sql,
    rows: await db.all('SELECT * FROM finding_reviews ORDER BY id'),
  };

  assert.strictEqual(
    after.schemaVersion,
    before.schemaVersion,
    '第二次启动不应改动任何表结构：改了就是 finding_reviews 又被重建了一遍'
  );
  assert.strictEqual(after.tableSql, before.tableSql, '建表语句要逐字不变');
  assert.deepStrictEqual(after.rows, before.rows, '处理记录必须逐列不变');
  assert.ok(after.rows.length >= OLD_REVIEWS.length, '原有记录不能被重建吃掉');
});
