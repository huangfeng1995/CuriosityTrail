'use strict';

/**
 * 按作品的质量自审配置。
 *
 * 覆盖三件事：
 *   1. 归一化：空值回落默认、部分字段、非法取值、未知规则；
 *   2. 迁移：v22 老库升级后原有作品行数不变、新列为空串；
 *   3. 接口：归属校验 404，保存后能原样读回。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sqlite3 = require('sqlite3');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const dbFile = path.join(env.dataDir, 'curiosity.db');

const LEGACY_WORK_COUNT = 2;

function seedLegacyDb() {
  return new Promise((resolve, reject) => {
    const raw = new sqlite3.Database(dbFile);
    raw.exec(
      `
      PRAGMA user_version = 22;

      CREATE TABLE works (
        id          TEXT PRIMARY KEY,
        user_id     TEXT,
        title       TEXT NOT NULL,
        genre       TEXT,
        synopsis    TEXT,
        outline     TEXT,
        target_words INTEGER DEFAULT 0,
        template    TEXT NOT NULL DEFAULT '',
        created_at  TEXT NOT NULL,
        modified_at TEXT NOT NULL
      );

      INSERT INTO works
        (id, user_id, title, genre, synopsis, outline, target_words, template, created_at, modified_at)
      VALUES
        ('legacy-a', NULL, '迁移前的作品甲', '', '', '', 0, '',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('legacy-b', NULL, '迁移前的作品乙', '', '', '', 0, 'history_thriller',
         '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      `,
      (err) => {
        raw.close();
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

const {
  DEFAULT_CONFIG,
  normalizeConfig,
  parseWorkConfig,
  serializeConfig,
} = require('../services/agent/qualityConfig');

let db;
let server;
let workId;
let migratedWorkCount;

test.before(async () => {
  await seedLegacyDb();

  db = require('../database');
  await db.ready;
  // 迁移刚完成、测试尚未造新作品时记下行数
  migratedWorkCount = (await db.get('SELECT COUNT(*) AS c FROM works')).c;

  const app = require('../app');
  server = await startServer(app);

  const created = await server.request('/api/works', {
    method: 'POST',
    body: { title: '质量配置作品' },
  });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

test('默认开启：没配置过的作品也会自审，作者可以随时关掉', () => {
  assert.strictEqual(DEFAULT_CONFIG.enabled, true, '事实与连续性核对默认必须开启');
  assert.strictEqual(parseWorkConfig('').config.enabled, true);
  assert.strictEqual(normalizeConfig({ enabled: false }).enabled, false, '作者关掉后必须真的关掉');
});

test('事实与连续性三条规则默认开启，可单独关闭', () => {
  for (const id of ['factContinuity', 'quantityDate', 'factAnchor']) {
    assert.strictEqual(DEFAULT_CONFIG.rules[id], true, `${id} 默认应开启`);
  }
  const { rules } = normalizeConfig({ rules: { quantityDate: false } });
  assert.strictEqual(rules.quantityDate, false);
  assert.strictEqual(rules.factContinuity, true);
  assert.strictEqual(rules.factAnchor, true);
});

test('数量/日期矛盾默认只提示，可调成必须改', () => {
  assert.strictEqual(DEFAULT_CONFIG.quantityDateMustFix, false);
  assert.strictEqual(normalizeConfig({}).quantityDateMustFix, false);
  assert.strictEqual(normalizeConfig({ quantityDateMustFix: true }).quantityDateMustFix, true);
  assert.strictEqual(normalizeConfig({ quantityDateMustFix: 'yes' }).quantityDateMustFix, false);
});

test('空串 / null / 非法 JSON 一律回落默认，且视为未配置', () => {
  for (const value of ['', null, '不是 JSON']) {
    const { config, customized } = parseWorkConfig(value);
    assert.deepStrictEqual(config, DEFAULT_CONFIG, `${String(value)} 应回落默认`);
    assert.strictEqual(customized, false);
  }
});

test('只改 maxRounds 时其余字段保持默认', () => {
  const config = normalizeConfig({ maxRounds: 3 });
  assert.deepStrictEqual(config, { ...DEFAULT_CONFIG, maxRounds: 3 });
});

test('非法 maxRounds 被夹取或回落', () => {
  assert.strictEqual(normalizeConfig({ maxRounds: 0 }).maxRounds, 1);
  assert.strictEqual(normalizeConfig({ maxRounds: 9 }).maxRounds, 3);
  assert.strictEqual(normalizeConfig({ maxRounds: 'abc' }).maxRounds, 2);
});

test('未知规则被丢弃，已知规则的 false 被保留', () => {
  const { rules } = normalizeConfig({ rules: { singleEvent: false, notARule: false } });
  assert.strictEqual(rules.singleEvent, false);
  assert.strictEqual(rules.beatDelta, true);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(rules, 'notARule'), false);
  assert.deepStrictEqual(Object.keys(rules).sort(), Object.keys(DEFAULT_CONFIG.rules).sort());
});

test('未知顶层字段不进入配置，序列化后仍是完整对象', () => {
  const config = normalizeConfig({ maxRounds: 1, secretField: 'x' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(config, 'secretField'), false);

  const roundTrip = normalizeConfig(serializeConfig(config));
  assert.deepStrictEqual(roundTrip, config);
});

// ---------------------------------------------------------------------------
// 迁移
// ---------------------------------------------------------------------------

test('v22 老库升级：作品行数不变，quality_config 为空串', async () => {
  const version = await db.get('PRAGMA user_version');
  assert.strictEqual(version.user_version, 24);

  assert.strictEqual(migratedWorkCount, LEGACY_WORK_COUNT, '迁移不能增删作品行');

  const columns = await db.all('PRAGMA table_info(works)');
  const column = columns.find((c) => c.name === 'quality_config');
  assert.ok(column, 'works 应补上 quality_config');
  assert.strictEqual(column.notnull, 1);
  assert.strictEqual(column.dflt_value, "''");

  const legacy = await db.get('SELECT quality_config FROM works WHERE id = ?', ['legacy-a']);
  assert.strictEqual(legacy.quality_config, '', '老作品必须回落到空串，走默认配置');
});

// ---------------------------------------------------------------------------
// 接口
// ---------------------------------------------------------------------------

test('GET：未配置的作品返回默认配置与规则中文名', async () => {
  const res = await server.request(`/api/works/${workId}/quality-config`);
  assert.strictEqual(res.status, 200);

  const body = await res.json();
  assert.deepStrictEqual(body.config, DEFAULT_CONFIG);
  assert.strictEqual(body.customized, false);
  assert.deepStrictEqual(body.defaults, DEFAULT_CONFIG);
  assert.strictEqual(body.ruleLabels.singleEvent, '一章只讲一件被打断的事');
});

test('PUT 后 GET 能原样读回，列表接口不透出配置', async () => {
  const res = await server.request(`/api/works/${workId}/quality-config`, {
    method: 'PUT',
    body: {
      maxRounds: 3,
      strictness: 'strict',
      quantityDateMustFix: true,
      rules: { singleEvent: false, notARule: true },
    },
  });
  assert.strictEqual(res.status, 200);

  const saved = await res.json();
  assert.strictEqual(saved.config.maxRounds, 3);
  assert.strictEqual(saved.config.strictness, 'strict');
  assert.strictEqual(saved.config.quantityDateMustFix, true);
  assert.strictEqual(saved.config.rules.singleEvent, false);
  assert.strictEqual(saved.config.rules.beatDelta, true);
  assert.strictEqual(saved.customized, true);

  const read = await (await server.request(`/api/works/${workId}/quality-config`)).json();
  assert.deepStrictEqual(read.config, saved.config);

  const list = await (await server.request('/api/works')).json();
  const row = list.find((w) => w.id === workId);
  assert.ok(row, '作品应出现在列表里');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(row, 'quality_config'),
    false,
    '列表接口不应透出 quality_config'
  );
});

test('PUT 非法 body 不报错，宽松归一化后落库', async () => {
  const res = await server.request(`/api/works/${workId}/quality-config`, {
    method: 'PUT',
    body: { maxRounds: 'abc', strictness: 'unknown', enabled: 'yes', rules: 'nope' },
  });
  assert.strictEqual(res.status, 200);

  const body = await res.json();
  assert.strictEqual(body.config.maxRounds, DEFAULT_CONFIG.maxRounds);
  assert.strictEqual(body.config.strictness, DEFAULT_CONFIG.strictness);
  assert.strictEqual(body.config.enabled, DEFAULT_CONFIG.enabled);
  assert.deepStrictEqual(body.config.rules, DEFAULT_CONFIG.rules);
});

test('非本人作品 GET/PUT 均返回 404', async () => {
  const otherCookie = await server.loginAs('13900000099');
  const created = await server.requestAs(otherCookie, '/api/works', {
    method: 'POST',
    body: { title: '别人的作品' },
  });
  assert.strictEqual(created.status, 200);
  const otherWorkId = (await created.json()).id;

  const getRes = await server.request(`/api/works/${otherWorkId}/quality-config`);
  assert.strictEqual(getRes.status, 404);
  assert.deepStrictEqual(await getRes.json(), { error: '作品不存在' });

  const putRes = await server.request(`/api/works/${otherWorkId}/quality-config`, {
    method: 'PUT',
    body: { maxRounds: 1 },
  });
  assert.strictEqual(putRes.status, 404);
  assert.deepStrictEqual(await putRes.json(), { error: '作品不存在' });
});
