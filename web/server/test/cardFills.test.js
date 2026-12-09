'use strict';

/**
 * 回填建议：agent 可以建议往作者自己的卡片里填内容，但必须作者确认。
 *
 * 覆盖这些产品行为：
 *   1. 只填空字段：已有内容的字段不落建议，确认时也不覆盖；
 *   2. 未确认的建议不写卡片表，写作上下文拿不到；
 *   3. 确认后才落库；作者自己先填了就不覆盖，建议按丢弃处理并如实报告；
 *   4. 丢弃后不再出现在待确认列表；
 *   5. 别人的建议不能确认。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, run, all, get } = require('../database');
const fills = require('../services/materials/fills');

let server;
let workId;
let userId;
const now = new Date().toISOString();

function api(path, options = {}) {
  return server.request(path, options);
}

test.before(async () => {
  await ready;
  server = await startServer(app);

  const created = await api('/api/works', { method: 'POST', body: { title: '回填建议测试作品' } });
  assert.strictEqual(created.status, 200);
  workId = (await created.json()).id;
  userId = (await get('SELECT id FROM users WHERE phone = ?', ['13900000001'])).id;

  await run(
    `INSERT INTO characters
       (id, work_id, name, aliases, role, identity, personality, speech, goal, arc,
        relations, notes, created_at, modified_at)
     VALUES ('fill-char', ?, '杨平', '', '主角', '杨俊之子', '', '', '', '', '', '', ?, ?)`,
    [workId, now, now]
  );
  await run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
     VALUES ('fill-fs', ?, NULL, '弓的来历', 'foreshadow', '', 1, 'todo', ?, ?)`,
    [workId, now, now]
  );
  await run(
    `INSERT INTO settings (id, work_id, category, name, content, importance, created_at, modified_at)
     VALUES ('fill-setting', ?, '地理', '温县', '', 3, ?, ?)`,
    [workId, now, now]
  );
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('只填空字段：已有内容的字段不落建议，重复建议不堆叠', async () => {
  const result = await fills.createFillProposals({
    userId,
    workId,
    chapterId: '',
    fills: [
      { targetKind: 'character', targetId: 'fill-char', field: 'goal', title: '杨平', value: '想查清父亲被征辟的缘由' },
      { targetKind: 'character', targetId: 'fill-char', field: 'identity', title: '杨平', value: '不该覆盖作者写的身份' },
      { targetKind: 'foreshadow', targetId: 'fill-fs', field: 'content', title: '弓的来历', value: '父亲留下的弓' },
      { targetKind: 'character', targetId: 'fill-char', field: 'goal', title: '杨平', value: '重复的建议' },
      { targetKind: 'character', targetId: 'fill-char', field: 'arc', title: '杨平', value: '不允许的字段' },
      { targetKind: 'character', targetId: 'fill-char', field: 'goal', title: '杨平', value: '   ' },
    ],
  });

  assert.strictEqual(result.created.length, 2);
  const reasons = result.skipped.map((item) => item.reason);
  assert.ok(reasons.includes('这个字段已经有内容，不覆盖'));
  assert.ok(reasons.includes('已经有一条待确认的建议'));
  assert.ok(reasons.includes('不能回填「arc」'));
  assert.ok(reasons.includes('缺少名称或内容'));
});

test('未确认的建议不写卡片表：人物卡与伏笔卡仍是空的', async () => {
  const character = await get('SELECT goal, identity FROM characters WHERE id = ?', ['fill-char']);
  assert.strictEqual(character.goal, '');
  assert.strictEqual(character.identity, '杨俊之子');

  const card = await get('SELECT content FROM plot_cards WHERE id = ?', ['fill-fs']);
  assert.strictEqual(card.content, '');

  const listed = await fills.listFills({ userId, workId, status: 'pending' });
  assert.strictEqual(listed.length, 2);
});

test('确认后才写进卡片；作者自己先填了就不覆盖', async () => {
  const pending = await fills.listFills({ userId, workId, status: 'pending' });
  const goalFill = pending.find((item) => item.field === 'goal');
  const foreshadowFill = pending.find((item) => item.targetKind === 'foreshadow');

  // 作者在确认之前自己把伏笔写完了：agent 的建议不该盖掉它。
  await run("UPDATE plot_cards SET content = '作者自己写的伏笔' WHERE id = 'fill-fs'");

  const result = await fills.confirmFills({ userId, ids: [goalFill.id, foreshadowFill.id] });
  assert.strictEqual(result.confirmed, 1);
  assert.strictEqual(result.skipped.length, 1);
  assert.strictEqual(result.skipped[0].id, foreshadowFill.id);
  assert.match(result.skipped[0].reason, /已经有内容，不覆盖/);

  const character = await get('SELECT goal FROM characters WHERE id = ?', ['fill-char']);
  assert.strictEqual(character.goal, '想查清父亲被征辟的缘由');

  const card = await get('SELECT content FROM plot_cards WHERE id = ?', ['fill-fs']);
  assert.strictEqual(card.content, '作者自己写的伏笔');

  // 没写进去的那条按丢弃收尾，不再挂在待确认列表里。
  const stillPending = await fills.listFills({ userId, workId, status: 'pending' });
  assert.strictEqual(stillPending.length, 0);
  const dismissed = await fills.listFills({ userId, workId, status: 'dismissed' });
  assert.ok(dismissed.some((item) => item.id === foreshadowFill.id));
});

test('新建设定：确认后设定库里多一条', async () => {
  const created = await fills.createFillProposals({
    userId,
    workId,
    fills: [
      {
        targetKind: 'setting',
        targetId: '',
        field: '',
        title: '温县的官署',
        value: '温县设县令，属河内郡。',
        category: '制度',
      },
    ],
  });
  assert.strictEqual(created.created.length, 1);

  const before = await all('SELECT id FROM settings WHERE work_id = ?', [workId]);
  const result = await fills.confirmFills({ userId, ids: [created.created[0].id] });
  assert.strictEqual(result.confirmed, 1);

  const row = await get('SELECT name, category, content FROM settings WHERE work_id = ? AND name = ?', [
    workId,
    '温县的官署',
  ]);
  assert.strictEqual(row.category, '制度');
  assert.strictEqual(row.content, '温县设县令，属河内郡。');
  const after = await all('SELECT id FROM settings WHERE work_id = ?', [workId]);
  assert.strictEqual(after.length, before.length + 1);
});

test('丢弃：建议不再出现在待确认列表，卡片不动', async () => {
  const created = await fills.createFillProposals({
    userId,
    workId,
    fills: [
      {
        targetKind: 'setting',
        targetId: 'fill-setting',
        field: 'content',
        title: '温县',
        value: '河内郡属县。',
      },
    ],
  });
  assert.strictEqual(created.created.length, 1);

  const dismissed = await fills.dismissFills({ userId, ids: [created.created[0].id] });
  assert.strictEqual(dismissed, 1);

  const pending = await fills.listFills({ userId, workId, status: 'pending' });
  assert.strictEqual(pending.length, 0);
  const setting = await get('SELECT content FROM settings WHERE id = ?', ['fill-setting']);
  assert.strictEqual(setting.content, '');
});

test('路由：别人的建议不能确认，别人的作品读不到列表', async () => {
  const created = await fills.createFillProposals({
    userId,
    workId,
    fills: [
      {
        targetKind: 'character',
        targetId: 'fill-char',
        field: 'goal',
        title: '杨平',
        value: '不该被别人写进去',
      },
    ],
  });
  // 目标字段已被上一次确认写满：这条本身就会被拒。
  const skipped = created.skipped.map((item) => item.reason);
  assert.ok(skipped.includes('这个字段已经有内容，不覆盖'));

  const otherCookie = await server.loginAs('13900000003');
  const denied = await server.requestAs(otherCookie, `/api/card-fills?workId=${workId}`);
  assert.strictEqual(denied.status, 404);

  const pending = await fills.listFills({ userId, workId, status: 'pending' });
  assert.strictEqual(pending.length, 0);

  // 自己的作品：列表与确认接口都能正常响应。
  const mine = await api(`/api/card-fills?workId=${workId}&status=confirmed`);
  assert.strictEqual(mine.status, 200);
  const body = await mine.json();
  assert.ok(Array.isArray(body.fills));
  assert.ok(body.fills.length >= 1);

  const noIds = await api('/api/card-fills/confirm', { method: 'POST', body: {} });
  assert.strictEqual(noIds.status, 400);
});
