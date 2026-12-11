'use strict';

/**
 * 按作品的写法配置。
 *
 * 覆盖三件事：
 *   1. 归一化：空值回落默认、部分字段、越界夹取、非法取值、未知字段；
 *   2. 迁移：v23 老库升级后原有作品行数不变、新列为空串；
 *   3. 接口：归属校验 404，保存后能原样读回，列表不透出。
 *
 * 另有一条贯穿全文件的底线：默认值必须与写作链路里现有的硬编码常量完全相等，
 * 否则没配置过的作品会在接入配置后悄悄换掉一套标准。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sqlite3 = require('sqlite3');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();
const dbFile = path.join(env.dataDir, 'curiosity.db');

const LEGACY_WORK_COUNT = 2;

/**
 * 造一个 v23 老库：works 已经带 quality_config（上一版加的），
 * 但还没有 writing_config——这正是本次迁移要补的那一列。
 */
function seedLegacyDb() {
  return new Promise((resolve, reject) => {
    const raw = new sqlite3.Database(dbFile);
    raw.exec(
      `
      PRAGMA user_version = 23;

      CREATE TABLE works (
        id          TEXT PRIMARY KEY,
        user_id     TEXT,
        title       TEXT NOT NULL,
        genre       TEXT,
        synopsis    TEXT,
        outline     TEXT,
        target_words INTEGER DEFAULT 0,
        template    TEXT NOT NULL DEFAULT '',
        quality_config TEXT NOT NULL DEFAULT '',
        created_at  TEXT NOT NULL,
        modified_at TEXT NOT NULL
      );

      INSERT INTO works
        (id, user_id, title, genre, synopsis, outline, target_words, template, quality_config,
         created_at, modified_at)
      VALUES
        ('legacy-a', NULL, '迁移前的作品甲', '', '', '', 0, '', '',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('legacy-b', NULL, '迁移前的作品乙', '', '', '', 0, 'history_thriller', '',
         '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      `,
      (err) => {
        if (err) {
          raw.close();
          reject(err);
          return;
        }
        // fixture 自检：老库必须「有 quality_config、没有 writing_config」，
        // 否则下面那条迁移用例测的就不是迁移了。
        raw.all('PRAGMA table_info(works)', (infoErr, rows) => {
          raw.close();
          if (infoErr) {
            reject(infoErr);
            return;
          }
          const names = rows.map((r) => r.name);
          if (names.includes('writing_config') || !names.includes('quality_config')) {
            reject(new Error('老库 fixture 不符合预期：应含 quality_config、不含 writing_config'));
            return;
          }
          resolve();
        });
      }
    );
  });
}

const {
  DEFAULT_CONFIG,
  FIELD_SPECS,
  QUANTITY_TOLERANCE,
  chapterWordsBand,
  countOutlineChapters,
  planChaptersFromTargetWords,
  applyTargetWordsToConfig,
  normalizeConfig,
  deriveTargets,
  parseWorkConfig,
  serializeConfig,
  findStyleConflicts,
  relaxConfigForStyle,
} = require('../services/agent/writingConfig');
const segmentWriter = require('../services/agent/segmentWriter');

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
    body: { title: '写法配置作品' },
  });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

test('默认值逐字段等于范文实测值，一个都不能被顺手取整', () => {
  assert.strictEqual(DEFAULT_CONFIG.enforceShape, true);
  assert.strictEqual(DEFAULT_CONFIG.strictLengthCap, true);
  assert.strictEqual(DEFAULT_CONFIG.chapterWords, 5047);
  assert.strictEqual(DEFAULT_CONFIG.paragraphMean, 112.16, '112.16 不是 112');
  assert.strictEqual(DEFAULT_CONFIG.paragraphHardMax, 320);
  assert.strictEqual(DEFAULT_CONFIG.dialogueRatioMin, 14.4);
  assert.strictEqual(DEFAULT_CONFIG.dialogueRatioMax, 27);
  assert.strictEqual(DEFAULT_CONFIG.shortSentenceRatioMax, 18.4);
  assert.strictEqual(DEFAULT_CONFIG.quoteSpansPerKiloMax, 12.2, '12.2 不是 12');
  assert.strictEqual(DEFAULT_CONFIG.imageryPerKiloMax, 2.1);
  assert.strictEqual(DEFAULT_CONFIG.genericRefPerKiloMax, 1);
});

test('默认值与写作链路现有硬编码常量逐项相等', () => {
  assert.strictEqual(DEFAULT_CONFIG.chapterWords, segmentWriter.TARGET_CHAPTER_CHARS);
  assert.strictEqual(DEFAULT_CONFIG.paragraphMean, segmentWriter.SAMPLE_MEAN_CHARS);
  assert.strictEqual(DEFAULT_CONFIG.paragraphHardMax, segmentWriter.SHAPE_HARD_MAX);
  assert.strictEqual(DEFAULT_CONFIG.dialogueRatioMin, segmentWriter.DIALOGUE_RATIO_MIN);
  assert.strictEqual(DEFAULT_CONFIG.dialogueRatioMax, segmentWriter.DIALOGUE_RATIO_LIMIT);
  assert.strictEqual(DEFAULT_CONFIG.shortSentenceRatioMax, segmentWriter.SHORT_SENTENCE_RATIO_LIMIT);
  assert.strictEqual(DEFAULT_CONFIG.quoteSpansPerKiloMax, segmentWriter.QUOTE_SPAN_LIMIT);
  assert.strictEqual(DEFAULT_CONFIG.imageryPerKiloMax, segmentWriter.IMAGERY_LIMIT);
  assert.strictEqual(DEFAULT_CONFIG.genericRefPerKiloMax, segmentWriter.GENERIC_REF_LIMIT);
});

test('默认配置过一遍归一化后原样不变（夹取与取整不能改动默认值）', () => {
  assert.deepStrictEqual(normalizeConfig(DEFAULT_CONFIG), DEFAULT_CONFIG);
  assert.deepStrictEqual(parseWorkConfig('').config, DEFAULT_CONFIG);
});

test('deriveTargets 在默认值下与链路常量相等，交付上限与验收区间一致', () => {
  assert.deepStrictEqual(deriveTargets(DEFAULT_CONFIG), {
    chapterWords: 5047,
    chapterCjk: 4433,
    maxChapterChars: 6056,
    runawayMaxChars: 7000,
  });
  const targets = deriveTargets(DEFAULT_CONFIG);
  assert.strictEqual(targets.chapterWords, segmentWriter.TARGET_CHAPTER_CHARS);
  assert.strictEqual(targets.chapterCjk, segmentWriter.TARGET_CHAPTER_CJK);
  assert.strictEqual(targets.runawayMaxChars, segmentWriter.MAX_CHAPTER_CHARS);
  // 严格上限 = 验收字数区间上沿，不再沿用 7000 的跑飞兜底。
  const band = chapterWordsBand(5047);
  assert.deepStrictEqual(band, { min: 4038, max: 6056 });
  assert.strictEqual(targets.maxChapterChars, band.max);
});

test('chapterWordsBand 按目标字数 ±20% 推导，非法值回落范文基线', () => {
  assert.strictEqual(QUANTITY_TOLERANCE, 0.2);
  assert.deepStrictEqual(chapterWordsBand(3000), { min: 2400, max: 3600 });
  assert.deepStrictEqual(chapterWordsBand(8000), { min: 6400, max: 9600 });
  assert.deepStrictEqual(chapterWordsBand(0), { min: 4038, max: 6056 });
  assert.deepStrictEqual(chapterWordsBand('abc'), { min: 4038, max: 6056 });
});

// ---------------------------------------------------------------------------
// target_words → 分章与单章字数
// ---------------------------------------------------------------------------

test('大纲写明章数时：按大纲分章，单章字数由目标字数摊平', () => {
  const outline = Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 章 标题`).join('\n');
  assert.strictEqual(countOutlineChapters(outline), 40);

  const plan = planChaptersFromTargetWords({ targetWords: 200000, outline });
  assert.strictEqual(plan.source, 'outline');
  assert.strictEqual(plan.plannedChapters, 40);
  assert.strictEqual(plan.chapterWords, 5000);
});

test('没有大纲时：按范文单章量级估章数，目标字数仍然参与', () => {
  const plan = planChaptersFromTargetWords({ targetWords: 200000, outline: '' });
  assert.strictEqual(plan.source, 'target');
  assert.strictEqual(plan.plannedChapters, 40);
  assert.strictEqual(plan.chapterWords, 5000);
});

test('目标字数为 0 / 非法 / 过小时不分章或落到安全下限', () => {
  assert.strictEqual(planChaptersFromTargetWords({ targetWords: 0 }), null);
  assert.strictEqual(planChaptersFromTargetWords({ targetWords: 'abc' }), null);

  const tiny = planChaptersFromTargetWords({ targetWords: 1200 });
  assert.strictEqual(tiny.plannedChapters, 1);
  assert.strictEqual(tiny.chapterWords, 1500, '单章不能低于字段下限');
});

test('作者从未保存写法配置时：target_words 生效，其他字段保持默认', () => {
  const applied = applyTargetWordsToConfig('', { targetWords: 200000 });
  assert.strictEqual(applied.customized, false);
  assert.strictEqual(applied.plan.changed, true);
  assert.strictEqual(applied.config.chapterWords, 5000);
  assert.strictEqual(applied.config.paragraphMean, DEFAULT_CONFIG.paragraphMean);
  assert.strictEqual(applied.config.dialogueRatioMax, DEFAULT_CONFIG.dialogueRatioMax);
});

test('作者显式保存过写法配置时：target_words 不覆盖它', () => {
  const applied = applyTargetWordsToConfig(serializeConfig({ chapterWords: 3200 }), {
    targetWords: 200000,
  });
  assert.strictEqual(applied.customized, true);
  assert.strictEqual(applied.plan, null);
  assert.strictEqual(applied.config.chapterWords, 3200);
});

test('deriveTargets 按范文比例折算非默认的全章字数', () => {
  assert.deepStrictEqual(deriveTargets({ chapterWords: 3000 }), {
    chapterWords: 3000,
    chapterCjk: Math.round((3000 * 4433) / 5047),
    maxChapterChars: 3600,
    runawayMaxChars: Math.round((3000 * 7000) / 5047),
  });
});

test('关掉严格上限后沿用旧的宽松上限，跑飞兜底不受影响', () => {
  const loose = deriveTargets({ strictLengthCap: false });
  assert.strictEqual(loose.maxChapterChars, 7000);
  assert.strictEqual(loose.runawayMaxChars, 7000);

  const looseSized = deriveTargets({ chapterWords: 8000, strictLengthCap: false });
  assert.strictEqual(looseSized.maxChapterChars, Math.round((8000 * 7000) / 5047));
});

test('FIELD_SPECS 覆盖全部字段，数字字段带取值范围与步长', () => {
  assert.deepStrictEqual(
    FIELD_SPECS.map((spec) => spec.id).sort(),
    Object.keys(DEFAULT_CONFIG).sort()
  );
  for (const spec of FIELD_SPECS) {
    assert.ok(spec.label && spec.hint && spec.group, `${spec.id} 缺少 label/hint/group`);
    assert.strictEqual(typeof spec.unit, 'string');
    if (spec.step === null) {
      assert.strictEqual(typeof DEFAULT_CONFIG[spec.id], 'boolean');
      continue;
    }
    assert.ok(spec.min <= DEFAULT_CONFIG[spec.id], `${spec.id} 默认值低于下界`);
    assert.ok(DEFAULT_CONFIG[spec.id] <= spec.max, `${spec.id} 默认值高于上界`);
    assert.ok(spec.step > 0, `${spec.id} 缺少步长`);
  }
});

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

test('空串 / null / 非法 JSON 一律回落默认，且视为未配置', () => {
  for (const value of ['', null, '不是 JSON']) {
    const { config, customized } = parseWorkConfig(value);
    assert.deepStrictEqual(config, DEFAULT_CONFIG, `${String(value)} 应回落默认`);
    assert.strictEqual(customized, false);
  }
});

test('数组也按未配置处理', () => {
  const { config, customized } = parseWorkConfig('[1,2]');
  assert.deepStrictEqual(config, DEFAULT_CONFIG);
  assert.strictEqual(customized, false);
});

test('只改一个字段时其余字段保持默认', () => {
  const config = normalizeConfig({ chapterWords: 3000 });
  assert.deepStrictEqual(config, { ...DEFAULT_CONFIG, chapterWords: 3000 });
});

test('越界被夹到 FIELD_SPECS 的上下界', () => {
  const config = normalizeConfig({
    chapterWords: 99999,
    paragraphMean: 1,
    paragraphHardMax: 5,
    dialogueRatioMin: -3,
    imageryPerKiloMax: 500,
  });
  assert.strictEqual(config.chapterWords, 12000);
  assert.strictEqual(config.paragraphMean, 40);
  assert.strictEqual(config.paragraphHardMax, 120);
  assert.strictEqual(config.dialogueRatioMin, 0);
  assert.strictEqual(config.imageryPerKiloMax, 50);
});

test('非数字回落默认，数字字符串按数字处理', () => {
  assert.strictEqual(normalizeConfig({ chapterWords: 'abc' }).chapterWords, 5047);
  assert.strictEqual(normalizeConfig({ paragraphMean: null }).paragraphMean, 112.16);
  assert.strictEqual(normalizeConfig({ imageryPerKiloMax: {} }).imageryPerKiloMax, 2.1);
  assert.strictEqual(normalizeConfig({ chapterWords: '' }).chapterWords, 5047);
  assert.strictEqual(normalizeConfig({ chapterWords: '3000' }).chapterWords, 3000);
});

test('enforceShape / strictLengthCap 只认布尔，非布尔回落默认', () => {
  assert.strictEqual(normalizeConfig({ enforceShape: false }).enforceShape, false);
  assert.strictEqual(normalizeConfig({ enforceShape: 'no' }).enforceShape, true);
  assert.strictEqual(normalizeConfig({ enforceShape: 0 }).enforceShape, true);

  assert.strictEqual(normalizeConfig({ strictLengthCap: false }).strictLengthCap, false);
  assert.strictEqual(normalizeConfig({ strictLengthCap: 'no' }).strictLengthCap, true);
  assert.strictEqual(normalizeConfig({ strictLengthCap: 0 }).strictLengthCap, true);
});

test('未知字段被丢弃，序列化再解析后原样相等', () => {
  const config = normalizeConfig({ chapterWords: 3000, secretField: 'x' });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(config, 'secretField'), false);

  const roundTrip = normalizeConfig(serializeConfig(config));
  assert.deepStrictEqual(roundTrip, config);
});

test('小数默认值写进库里再读出来仍是原值', () => {
  const stored = serializeConfig(DEFAULT_CONFIG);
  const { config, customized } = parseWorkConfig(stored);
  assert.strictEqual(customized, true);
  assert.strictEqual(config.paragraphMean, 112.16);
  assert.strictEqual(config.quoteSpansPerKiloMax, 12.2);
  assert.strictEqual(config.shortSentenceRatioMax, 18.4);
  assert.strictEqual(config.dialogueRatioMin, 14.4);
  assert.deepStrictEqual(config, DEFAULT_CONFIG);
});

// ---------------------------------------------------------------------------
// 迁移
// ---------------------------------------------------------------------------

test('v23 老库升级：作品行数不变，writing_config 为空串', async () => {
  const version = await db.get('PRAGMA user_version');
  assert.strictEqual(version.user_version, 26);

  assert.strictEqual(migratedWorkCount, LEGACY_WORK_COUNT, '迁移不能增删作品行');

  const columns = await db.all('PRAGMA table_info(works)');
  const column = columns.find((c) => c.name === 'writing_config');
  assert.ok(column, 'works 应补上 writing_config');
  assert.strictEqual(column.notnull, 1);
  assert.strictEqual(column.dflt_value, "''");

  const legacy = await db.get('SELECT writing_config FROM works WHERE id = ?', ['legacy-a']);
  assert.strictEqual(legacy.writing_config, '', '老作品必须回落到空串，走默认配置');
});

// ---------------------------------------------------------------------------
// 接口
// ---------------------------------------------------------------------------

test('GET：未配置的作品返回默认配置与字段元数据', async () => {
  const res = await server.request(`/api/works/${workId}/writing-config`);
  assert.strictEqual(res.status, 200);

  const body = await res.json();
  assert.deepStrictEqual(body.config, DEFAULT_CONFIG);
  assert.strictEqual(body.customized, false);
  assert.deepStrictEqual(body.defaults, DEFAULT_CONFIG);
  assert.deepStrictEqual(body.fieldSpecs, FIELD_SPECS);
  assert.strictEqual(body.fieldSpecs.find((spec) => spec.id === 'chapterWords').label, '全章大概写多少字');
  assert.ok(
    body.fieldSpecs.find((spec) => spec.id === 'strictLengthCap'),
    '设置页需要能开关严格字数上限'
  );
});

test('PUT 后 GET 能原样读回，列表接口不透出配置', async () => {
  const before = await (await server.request(`/api/works/${workId}`)).json();

  const res = await server.request(`/api/works/${workId}/writing-config`, {
    method: 'PUT',
    body: {
      enforceShape: false,
      chapterWords: 3000,
      paragraphMean: 95.3,
      dialogueRatioMin: 0,
      dialogueRatioMax: 10,
      notAField: 1,
    },
  });
  assert.strictEqual(res.status, 200);

  const saved = await res.json();
  assert.strictEqual(saved.config.enforceShape, false);
  assert.strictEqual(saved.config.chapterWords, 3000);
  assert.strictEqual(saved.config.paragraphMean, 95.3);
  assert.strictEqual(saved.config.dialogueRatioMin, 0);
  assert.strictEqual(saved.config.dialogueRatioMax, 10);
  assert.strictEqual(saved.config.paragraphHardMax, DEFAULT_CONFIG.paragraphHardMax);
  assert.strictEqual(saved.customized, true);

  const read = await (await server.request(`/api/works/${workId}/writing-config`)).json();
  assert.deepStrictEqual(read.config, saved.config);

  // 只改配置不算「改过作品」：列表排序按 modified_at，保存配置不该把作品顶到最前面。
  const after = await (await server.request(`/api/works/${workId}`)).json();
  assert.strictEqual(after.modified_at, before.modified_at, 'PUT 配置不应更新 modified_at');

  const list = await (await server.request('/api/works')).json();
  const row = list.find((w) => w.id === workId);
  assert.ok(row, '作品应出现在列表里');
  assert.strictEqual(
    Object.prototype.hasOwnProperty.call(row, 'writing_config'),
    false,
    '列表接口不应透出 writing_config'
  );
});

test('PUT 非法 body 不报错，宽松归一化后落库', async () => {
  const res = await server.request(`/api/works/${workId}/writing-config`, {
    method: 'PUT',
    body: { chapterWords: 'abc', paragraphMean: null, enforceShape: 'yes', imageryPerKiloMax: {} },
  });
  assert.strictEqual(res.status, 200);

  const body = await res.json();
  assert.deepStrictEqual(body.config, DEFAULT_CONFIG);
});

test('非本人作品 GET/PUT 均返回 404', async () => {
  const otherCookie = await server.loginAs('13900000099');
  const created = await server.requestAs(otherCookie, '/api/works', {
    method: 'POST',
    body: { title: '别人的作品' },
  });
  assert.strictEqual(created.status, 200);
  const otherWorkId = (await created.json()).id;

  const getRes = await server.request(`/api/works/${otherWorkId}/writing-config`);
  assert.strictEqual(getRes.status, 404);
  assert.deepStrictEqual(await getRes.json(), { error: '作品不存在' });

  const putRes = await server.request(`/api/works/${otherWorkId}/writing-config`, {
    method: 'PUT',
    body: { chapterWords: 3000 },
  });
  assert.strictEqual(putRes.status, 404);
  assert.deepStrictEqual(await putRes.json(), { error: '作品不存在' });
});

// ---------------------------------------------------------------------------
// 与文风卡的冲突提示
// ---------------------------------------------------------------------------

function styleWithMetrics(goodMetrics = {}, badMetrics = {}) {
  return {
    good: { rules: { metrics: goodMetrics } },
    bad: { rules: { metrics: badMetrics } },
  };
}

test('文风卡与写法区间无交集时报冲突，有交集或只更严格时不报', () => {
  const config = { dialogueRatioMin: 14.4, dialogueRatioMax: 27, imageryPerKiloMax: 2.1 };

  // 文风卡要求对白 35–45%，写法最多 27%：无法同时满足。
  const tooMuchDialogue = findStyleConflicts(
    config,
    styleWithMetrics({ dialogueRatio: { min: 35, max: 45 } })
  );
  assert.strictEqual(tooMuchDialogue.length, 1);
  assert.strictEqual(tooMuchDialogue[0].field, 'dialogueRatio');
  assert.match(tooMuchDialogue[0].message, /至少 35%/);
  assert.match(tooMuchDialogue[0].message, /最多允许 27%/);

  // 文风卡要求对白不超过 10%，写法要求至少 14.4%：也无法同时满足。
  const tooLittleDialogue = findStyleConflicts(
    config,
    styleWithMetrics({ dialogueRatio: { min: 5, max: 10 } })
  );
  assert.strictEqual(tooLittleDialogue.length, 1);
  assert.match(tooLittleDialogue[0].message, /不超过 10%/);
  assert.match(tooLittleDialogue[0].message, /至少 14\.4%/);

  // 有交集（18–24%）：不报。
  assert.deepStrictEqual(
    findStyleConflicts(config, styleWithMetrics({ dialogueRatio: { min: 18, max: 24 } })),
    []
  );

  // 文风卡只是想更克制（好区间 10–20%，与 14.4–27% 有交集）：不报。
  assert.deepStrictEqual(
    findStyleConflicts(config, styleWithMetrics({ dialogueRatio: { min: 15, max: 20 } })),
    []
  );

  // 比喻：文风卡要求每千字至少 3 处，写法上限 2.1：冲突。
  const imagery = findStyleConflicts(
    config,
    styleWithMetrics({ imageryDensity: { min: 3, max: 5 } })
  );
  assert.strictEqual(imagery.length, 1);
  assert.strictEqual(imagery[0].field, 'imageryPerKiloMax');

  // 没有文风卡或没有度量：不报，也不能抛错。
  assert.deepStrictEqual(findStyleConflicts(config, null), []);
  assert.deepStrictEqual(findStyleConflicts(config, {}), []);
  assert.deepStrictEqual(findStyleConflicts(config, { good: {} }), []);
});

test('冲突时形态让路：只放宽打架的那一项，其余配置不动', () => {
  const config = {
    dialogueRatioMin: 14.4,
    dialogueRatioMax: 27,
    imageryPerKiloMax: 2.1,
    paragraphMean: 112.16,
  };

  // 文风卡要求对白 ≤10%：下限放宽到 0，上限与段均不变。
  const low = relaxConfigForStyle(config, styleWithMetrics({ dialogueRatio: { min: 0, max: 10 } }));
  assert.deepStrictEqual(low.waived, ['dialogue_low']);
  assert.strictEqual(low.dialogueTarget, 10, '规划目标应朝文风卡的上限 10% 靠拢');
  assert.strictEqual(low.config.dialogueRatioMin, 0);
  assert.strictEqual(low.config.dialogueRatioMax, 27);
  assert.strictEqual(low.config.imageryPerKiloMax, 2.1);
  assert.strictEqual(low.config.paragraphMean, 112.16);

  // 文风卡要求对白 35–45%：上限抬到 100，不再逼写手压对白。
  const high = relaxConfigForStyle(config, styleWithMetrics({ dialogueRatio: { min: 35, max: 45 } }));
  assert.deepStrictEqual(high.waived, ['dialogue_ratio']);
  assert.strictEqual(high.dialogueTarget, 35, '规划目标应朝文风卡的下限 35% 靠拢');
  assert.strictEqual(high.config.dialogueRatioMax, 100);
  assert.strictEqual(high.config.dialogueRatioMin, 14.4);

  // 比喻：上限抬到文风卡要求的下限。
  const imagery = relaxConfigForStyle(config, styleWithMetrics({ imageryDensity: { min: 3, max: 5 } }));
  assert.deepStrictEqual(imagery.waived, ['imagery_density']);
  assert.strictEqual(imagery.config.imageryPerKiloMax, 3);

  // 没有冲突时不改动配置，也不产生 waived。
  const noConflict = relaxConfigForStyle(
    config,
    styleWithMetrics({ dialogueRatio: { min: 18, max: 24 } })
  );
  assert.deepStrictEqual(noConflict.waived, []);
  assert.strictEqual(noConflict.dialogueTarget, null);
  assert.deepStrictEqual(noConflict.config, normalizeConfig(config));

  // 不修改入参。
  assert.strictEqual(config.dialogueRatioMin, 14.4);
});

test('GET/PUT 返回 styleConflicts；没有文风卡时为空数组', async () => {
  const getRes = await server.request(`/api/works/${workId}/writing-config`);
  const getBody = await getRes.json();
  assert.ok(Array.isArray(getBody.styleConflicts));
  assert.deepStrictEqual(getBody.styleConflicts, []);

  const putRes = await server.request(`/api/works/${workId}/writing-config`, {
    method: 'PUT',
    body: { dialogueRatioMin: 20, dialogueRatioMax: 40 },
  });
  assert.strictEqual(putRes.status, 200);
  const putBody = await putRes.json();
  assert.ok(Array.isArray(putBody.styleConflicts));
  assert.deepStrictEqual(putBody.styleConflicts, []);
});
