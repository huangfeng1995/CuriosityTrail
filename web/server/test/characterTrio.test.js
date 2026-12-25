'use strict';

/**
 * 人物卡三组变量（生理 / 社会 / 心理）。
 *
 * 盯住三件事：
 *   1. 十个字段能落库，PUT 只改传了的项，没传的不能被清空；
 *   2. 写手上下文按组输出，空组不出现；
 *   3. OOC 判定只按「正当」——行为能否由三组变量解释，
 *      「相关/比例」只作编辑建议，不进硬伤。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');

// 必须在 require 业务模块之前设好 DATA_DIR
const env = setupTempEnv();

const app = require('../app');
const { ready, run } = require('../database');
const { assembleContext } = require('../services/context');
const {
  RULE_DEFS,
  RULE_SEVERITY_CAP,
  buildJudgePrompt,
} = require('../services/agent/qualityReview');

let server;

const TRIO = {
  physio_age: '34 岁',
  physio_looks: '瘦高，左眉有一道旧疤',
  physio_habit: '说话前先摸左耳',
  social_origin: '城郊铁匠家长子',
  social_job: '刑侦支队队长',
  social_class: '体制内中层',
  social_relations: '与法医老周是过命交情',
  psych_want: '查清三年前的旧案',
  psych_fear: '再因为自己的判断害死同伴',
  psych_belief: '证据不会骗人，人会',
};

test.before(async () => {
  await ready;
  server = await startServer(app);
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('三组变量能保存、只改一项时其它项保持原值', async () => {
  const workRes = await server.request('/api/works', {
    method: 'POST',
    body: { title: '三组变量测试' },
  });
  assert.strictEqual(workRes.status, 200);
  const work = await workRes.json();

  const createdRes = await server.request('/api/characters', {
    method: 'POST',
    body: { workId: work.id, name: '陈默', ...TRIO },
  });
  assert.strictEqual(createdRes.status, 200);
  const created = await createdRes.json();
  for (const [field, value] of Object.entries(TRIO)) {
    assert.strictEqual(created[field], value, `${field} 应原样落库`);
  }

  const putRes = await server.request(`/api/characters/${created.id}`, {
    method: 'PUT',
    body: { psych_fear: '怕再失去搭档' },
  });
  assert.strictEqual(putRes.status, 200);
  const updated = await putRes.json();
  assert.strictEqual(updated.psych_fear, '怕再失去搭档');
  assert.strictEqual(updated.psych_want, TRIO.psych_want, '没传的项不能被清空');
  assert.strictEqual(updated.physio_age, TRIO.physio_age, '没传的项不能被清空');
});

test('写手上下文按组注入三组变量，空组不输出空标题', async () => {
  const now = new Date().toISOString();
  const sessionRes = await server.request('/api/auth/session');
  assert.strictEqual(sessionRes.status, 200);
  const session = await sessionRes.json();
  assert.ok(session.authenticated && session.user?.id, '需要先有登录用户');
  const userId = session.user.id;

  const workId = 'work-trio-context';
  const chapterId = 'chapter-trio-context';
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '三组变量上下文', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', ?, '[]', '', 0, ?, ?)`,
    [chapterId, workId, '陈默推门进来，顾棠在檐下等他。', now, now]
  );
  await run(
    `INSERT INTO characters
       (id, work_id, name, role,
        physio_age, physio_looks, physio_habit,
        social_origin, social_job, social_class, social_relations,
        psych_want, psych_fear, psych_belief,
        created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'char-trio-chen',
      workId,
      '陈默',
      '刑侦支队队长',
      ...Object.values(TRIO),
      now,
      now,
    ]
  );
  // 三组全空的人物：不应出现任何空的分组行
  await run(
    `INSERT INTO characters (id, work_id, name, role, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ['char-trio-gu', workId, '顾棠', '报馆编辑', now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.ok(system.includes('生理：年龄 34 岁；外貌 瘦高，左眉有一道旧疤；习惯动作 说话前先摸左耳'));
  assert.ok(system.includes('社会：出身 城郊铁匠家长子；职业 刑侦支队队长；阶层 体制内中层；关系 与法医老周是过命交情'));
  assert.ok(system.includes('心理：最想要 查清三年前的旧案；最怕 再因为自己的判断害死同伴；坚信 证据不会骗人，人会'));

  for (const title of ['生理：', '社会：', '心理：']) {
    const occurrences = system.split(title).length - 1;
    assert.strictEqual(occurrences, 1, `${title} 只应出现一次，空组不能输出空标题`);
  }
});

test('OOC 判定只看「正当」，相关/比例只作编辑建议', () => {
  const ooc = RULE_DEFS.find((rule) => rule.id === 'ooc');
  assert.ok(ooc, 'OOC 规则应存在');
  assert.ok(ooc.description.includes('三组变量'), '判定依据应是三组变量');
  assert.ok(ooc.description.includes('正当'), '判定口径应是「正当」');
  assert.ok(ooc.description.includes('编辑建议'), '相关/比例应只作编辑建议');
  assert.strictEqual(RULE_SEVERITY_CAP.ooc, 'block', 'OOC 仍是硬伤类，只是判据收窄');
});

test('判定提示词只带正文里出现的角色，并给出三组变量', () => {
  const prompt = buildJudgePrompt({
    text: '老陈推门进来，先摸了一下左耳，才开口。',
    rules: ['ooc'],
    context: {
      characters: [
        { name: '陈默', aliases: '老陈，小默', ...TRIO },
        { name: '林霜', role: '法医', psych_want: '调离这座城市' },
      ],
    },
  });

  assert.ok(prompt.includes('【陈默】'), '别名命中也要带上这张卡');
  assert.ok(prompt.includes('生理：年龄 34 岁'), '判定提示词要带生理组');
  assert.ok(prompt.includes('社会：'), '判定提示词要带社会组');
  assert.ok(prompt.includes('心理：最想要 查清三年前的旧案'), '判定提示词要带心理组');
  assert.ok(!prompt.includes('【林霜】'), '没在正文出现的角色不进判定提示词');
  assert.ok(prompt.includes('出场比重'), '要明确相关/比例属编辑建议');
});

test('没有人物卡时如实说明，不把缺卡当成没写', () => {
  const prompt = buildJudgePrompt({
    text: '陈默推门进来。',
    rules: ['ooc'],
    context: {},
  });
  assert.ok(prompt.includes('（未提供人物卡）'));
});
