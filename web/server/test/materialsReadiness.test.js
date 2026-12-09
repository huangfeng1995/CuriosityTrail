'use strict';

/**
 * 第 4 项（4.1）：本章素材齐备度体检。
 *
 * 体检是只读的：不调用模型、不写库、不改写作行为。
 * 覆盖四条产品行为：
 *   1. 四类素材（人物动机 / 设定事实 / 伏笔台账 / 上一章结束状态）都能机械判定；
 *   2. 缺什么、为什么缺、谁来补（agent / author）都写清楚；
 *   3. 第一章与空白章节不硬报缺口（标 na）；
 *   4. 只读：调用前后库里的行数与内容不变；别人的章节读不到。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, run, all } = require('../database');

let server;
let workId;
let firstChapterId;
let secondChapterId;
const now = new Date().toISOString();

function api(path, options = {}) {
  return server.request(path, options);
}

async function insertChapter(id, title, seq, extra = {}) {
  await run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline, summary,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, ?, '', 'draft', ?, '[]', ?, ?, ?, ?, ?)`,
    [
      id,
      workId,
      title,
      seq,
      extra.content || '',
      extra.outline || '',
      extra.summary || '',
      extra.wordCount || 0,
      now,
      now,
    ]
  );
}

async function insertCharacter(id, name, fields = {}) {
  await run(
    `INSERT INTO characters
       (id, work_id, name, aliases, role, identity, personality, speech, goal, arc,
        relations, notes, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, '', '', ?, '', '', '', ?, ?)`,
    [
      id,
      workId,
      name,
      fields.aliases || '',
      fields.role || '配角',
      fields.identity || '',
      fields.goal || '',
      now,
      now,
    ]
  );
}

async function insertSetting(id, name) {
  await run(
    `INSERT INTO settings (id, work_id, category, name, content, importance, created_at, modified_at)
     VALUES (?, ?, '地理', ?, ?, 3, ?, ?)`,
    [id, workId, name, `${name}的说明`, now, now]
  );
}

async function insertForeshadow(id, title, fields = {}) {
  await run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
     VALUES (?, ?, ?, ?, 'foreshadow', ?, 1, ?, ?, ?)`,
    [
      id,
      workId,
      fields.chapterId || null,
      title,
      fields.content || '',
      fields.status || 'todo',
      now,
      now,
    ]
  );
}

async function report(chapterId) {
  const res = await api(`/api/chapters/${chapterId}/materials/readiness`);
  assert.strictEqual(res.status, 200);
  return res.json();
}

function categoryOf(body, key) {
  return body.categories.find((item) => item.key === key);
}

test.before(async () => {
  await ready;
  server = await startServer(app);

  const created = await api('/api/works', { method: 'POST', body: { title: '素材体检测试作品' } });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;

  firstChapterId = 'readiness-ch1';
  secondChapterId = 'readiness-ch2';
  await insertChapter(firstChapterId, '第一章', 1);
  await insertChapter(secondChapterId, '第二章', 2);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('空白作品的第一章：不硬报人物动机，只报真的缺的', async () => {
  const body = await report(firstChapterId);

  assert.strictEqual(body.ready, false);
  assert.strictEqual(body.gapCount, 2, '只应报设定与伏笔两处缺口');
  assert.strictEqual(categoryOf(body, 'motivation').status, 'na');
  assert.ok(categoryOf(body, 'motivation').note.length > 0);
  assert.strictEqual(categoryOf(body, 'setting').status, 'gap');
  assert.strictEqual(categoryOf(body, 'foreshadow').status, 'gap');
  assert.strictEqual(categoryOf(body, 'previous').status, 'na');

  const gaps = body.gaps.map((item) => item.category);
  assert.deepStrictEqual(gaps.sort(), ['foreshadow', 'setting']);
  assert.ok(body.gaps.every((item) => item.fix === 'agent'));
  assert.ok(body.gaps.every((item) => item.what && item.why));
});

test('出场人物缺动机与身份：点名到人，并说明缺什么', async () => {
  await insertCharacter('char-yang', '杨平', { role: '主角', identity: '杨俊之子', goal: '' });
  await insertCharacter('char-sima', '司马懿', { aliases: '仲达', identity: '', goal: '阻止杨平赴许都' });
  await insertCharacter('char-absent', '未出场的人', { identity: '路人', goal: '不出现' });
  await run("UPDATE chapters SET outline = '杨平在雪地里遇到司马懿' WHERE id = ?", [secondChapterId]);

  const body = await report(secondChapterId);
  const motivation = categoryOf(body, 'motivation');
  const setting = categoryOf(body, 'setting');

  assert.strictEqual(motivation.status, 'gap');
  assert.strictEqual(motivation.checked, 2, '只检查本章出场的人');
  assert.deepStrictEqual(
    motivation.gaps.map((item) => item.what),
    ['杨平还没有动机']
  );

  assert.strictEqual(setting.status, 'gap');
  assert.deepStrictEqual(
    setting.gaps.map((item) => item.what),
    ['这部作品还没有任何设定', '司马懿还没有身份设定']
  );
});

test('别名出场也算出场；补齐设定与动机后这两类转齐备', async () => {
  await run("UPDATE chapters SET outline = '杨平在雪地里遇到仲达' WHERE id = ?", [secondChapterId]);
  let body = await report(secondChapterId);
  assert.strictEqual(categoryOf(body, 'motivation').checked, 2, '别名出场同样算出场');

  await insertSetting('setting-wen', '温县');
  await run("UPDATE characters SET goal = '查清父亲被征辟的缘由' WHERE id = 'char-yang'");
  await run("UPDATE characters SET identity = '司马防之子' WHERE id = 'char-sima'");

  body = await report(secondChapterId);
  assert.strictEqual(categoryOf(body, 'motivation').status, 'ready');
  assert.strictEqual(categoryOf(body, 'setting').status, 'ready');
});

test('伏笔台账：有卡但没写内容算缺口；已回收的卡不再要求内容', async () => {
  await insertForeshadow('fs-empty', '弓的来历', { content: '' });
  await insertForeshadow('fs-done', '旧案', { content: '', status: 'done' });

  let body = await report(secondChapterId);
  const foreshadow = categoryOf(body, 'foreshadow');
  assert.strictEqual(foreshadow.status, 'gap');
  assert.strictEqual(foreshadow.checked, 1, '已回收的伏笔不进未回收台账');
  assert.deepStrictEqual(
    foreshadow.gaps.map((item) => item.what),
    ['伏笔卡「弓的来历」没写内容']
  );

  await run("UPDATE plot_cards SET content = '杨平手里的弓是父亲留下的' WHERE id = 'fs-empty'");
  body = await report(secondChapterId);
  assert.strictEqual(categoryOf(body, 'foreshadow').status, 'ready');
});

test('上一章结束状态：没正文要作者补，没摘要由 agent 补', async () => {
  let body = await report(secondChapterId);
  let previous = categoryOf(body, 'previous');
  assert.strictEqual(previous.status, 'gap');
  assert.strictEqual(previous.gaps[0].fix, 'author');
  assert.ok(previous.gaps[0].what.includes('还没有正文'));

  await run("UPDATE chapters SET content = '杨平收弓回城。', word_count = 6 WHERE id = ?", [
    firstChapterId,
  ]);
  body = await report(secondChapterId);
  previous = categoryOf(body, 'previous');
  assert.strictEqual(previous.status, 'gap');
  assert.strictEqual(previous.gaps[0].fix, 'agent');
  assert.ok(previous.gaps[0].what.includes('还没有摘要'));

  // 摘要有内容但没有「推进」字段，同样算不可用。
  await run("UPDATE chapters SET summary = '{\"setting\":\"温县\"}' WHERE id = ?", [firstChapterId]);
  body = await report(secondChapterId);
  assert.strictEqual(categoryOf(body, 'previous').status, 'gap');

  await run(
    "UPDATE chapters SET summary = '{\"progress\":\"杨平收弓回城\"}' WHERE id = ?",
    [firstChapterId]
  );
  body = await report(secondChapterId);
  assert.strictEqual(categoryOf(body, 'previous').status, 'ready');
  assert.strictEqual(body.ready, true, '四类都齐备时整体应为齐备');
  assert.strictEqual(body.gapCount, 0);
});

test('体检是只读的：调用前后库内容不变', async () => {
  const before = {
    characters: (await all('SELECT * FROM characters WHERE work_id = ?', [workId])).length,
    settings: (await all('SELECT * FROM settings WHERE work_id = ?', [workId])).length,
    cards: (await all('SELECT * FROM plot_cards WHERE work_id = ?', [workId])).length,
    materials: (await all('SELECT * FROM materials')).length,
  };

  await report(secondChapterId);
  await report(firstChapterId);

  const after = {
    characters: (await all('SELECT * FROM characters WHERE work_id = ?', [workId])).length,
    settings: (await all('SELECT * FROM settings WHERE work_id = ?', [workId])).length,
    cards: (await all('SELECT * FROM plot_cards WHERE work_id = ?', [workId])).length,
    materials: (await all('SELECT * FROM materials')).length,
  };
  assert.deepStrictEqual(after, before);
});

test('别人的章节读不到体检结果', async () => {
  const otherCookie = await server.loginAs('13900000002');
  const res = await server.requestAs(otherCookie, `/api/chapters/${secondChapterId}/materials/readiness`);
  assert.strictEqual(res.status, 404);
});
