'use strict';

/**
 * 上下文装配测试。
 *
 * 盯住一件事：**空章节时，模型必须知道该怎么写**。
 *
 * 不说的话模型只能靠猜：它会给出 action="append" 加一个指向
 * 不存在段落的 target，前端回写时找不到落点，作者看到的是
 * "当前章节还没有正文"，AI 写的内容就这么丢了。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, createUser } = require('./helpers');

const env = setupTempEnv();

const db = require('../database');
const {
  assembleContext,
  trimHistory,
  applyBudget,
  applyBudgetWithReport,
  formatOmittedNotice,
} = require('../services/context');

test('空章节：明确告诉模型正文会作为第一段插入', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-empty';
  const chapterId = 'chapter-empty';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '测试作品', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第一章', now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });

  const system = messages[0].content;
  assert.ok(system.includes('本章还没有正文'), '应说明本章还没有正文');
  assert.ok(system.includes('insert'), '应告诉模型用 insert 落笔');
  assert.ok(system.includes('不要编造块ID'), '应要求模型不要编造块ID');
});

test('有正文的章节：照常注入正文与段落索引', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-body';
  const chapterId = 'chapter-body';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '测试作品二', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', ?, ?, '', 0, ?, ?)`,
    [
      chapterId,
      workId,
      '第一章',
      '十点整，雨落下来。',
      JSON.stringify([
        { id: 'b1', type: 'paragraph', content: '十点整，雨落下来。' },
      ]),
      now,
      now,
    ]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });

  const system = messages[0].content;
  assert.ok(system.includes('十点整，雨落下来。'), '应注入章节正文');
  assert.ok(system.includes('[b1]'), '应注入段落索引');
  assert.ok(!system.includes('本章还没有正文'), '有正文时不该说本章没有正文');
});

test('空章节：按大纲与上一章出场注入人物卡，高重要性设定全量注入', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-empty-cards';
  const prevId = 'chapter-prev-cards';
  const chapterId = 'chapter-empty-cards';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', ?, 0, ?, ?)`,
    [workId, userId, '测试作品三', '林砚在城隍庙查一桩旧案，老周会来找他。', now, now]
  );

  // 上一章确实出场过「老周」（周岑的别名），本章还是空白
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'done', ?, ?, '', 0, ?, ?)`,
    [
      prevId,
      workId,
      '第一章',
      '老周推门进来，手里拎着一盏马灯。',
      JSON.stringify([
        { id: 'p1', type: 'paragraph', content: '老周推门进来，手里拎着一盏马灯。' },
      ]),
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第二章', now, now]
  );

  const characters = [
    { id: 'c1', name: '林砚', aliases: '' },       // 只在大纲里出现
    { id: 'c2', name: '周岑', aliases: '老周' },   // 只在上一章出现（用别名）
    { id: 'c3', name: '程雾', aliases: '' },       // 两处都没出现
  ];
  for (const c of characters) {
    await db.run(
      `INSERT INTO characters (id, work_id, name, aliases, created_at, modified_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [c.id, workId, c.name, c.aliases, now, now]
    );
  }

  await db.run(
    `INSERT INTO settings (id, work_id, category, name, content, importance, created_at, modified_at)
     VALUES (?, ?, '地点', '城隍庙', '城中最老的庙，梁上还留着弹孔。', 4, ?, ?)`,
    ['s1', workId, now, now]
  );
  await db.run(
    `INSERT INTO settings (id, work_id, category, name, content, importance, created_at, modified_at)
     VALUES (?, ?, '背景', '年号', '故事发生在旧历年间。', 2, ?, ?)`,
    ['s2', workId, now, now]
  );

  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });

  const system = messages[0].content;

  assert.strictEqual(meta.emptyChapter, true, '应识别为空章');
  assert.strictEqual(meta.previousChapter, prevId, '应记录上一章');
  assert.deepStrictEqual(
    meta.characters.sort(),
    ['周岑', '林砚'].sort(),
    '只注入大纲与上一章出场过的人物，不注入没出现过的'
  );
  assert.ok(system.includes('【林砚】'), '大纲里的人物应注入');
  assert.ok(system.includes('【周岑】'), '上一章出场的人物应注入');
  assert.ok(!system.includes('【程雾】'), '两处都没出现的人物不该注入');
  assert.ok(system.includes('城隍庙'), '高重要性设定应全量注入');
  assert.ok(!system.includes('【年号'), '低重要性且未出现的设定不该注入');
  assert.ok(system.includes('本章还没有正文'), '仍要说明本章还没有正文');
});

test('情节卡进入写手上下文：本章卡与全书卡都可见，非写手不注入', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-plot-cards';
  const chapterId = 'chapter-plot-cards';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '情节卡测试', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第七章', now, now]
  );

  await db.run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
     VALUES (?, ?, ?, ?, 'plot', ?, 0, 'todo', ?, ?)`,
    [
      'pc-chapter',
      workId,
      chapterId,
      '档案室的第三份验尸报告',
      '陈默用老周给的钥匙打开档案柜，发现报告末页被人撕走。',
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO plot_cards
       (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
     VALUES (?, ?, NULL, ?, 'foreshadow', ?, 1, 'done', ?, ?)`,
    ['pc-work', workId, '周父当年在河内做过县吏', '这条伏笔到第九章才收。', now, now]
  );

  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.strictEqual(meta.plotCards, 2);
  assert.ok(system.includes('## 本章情节卡'), '写手上下文必须有情节卡分区');
  assert.ok(
    system.includes('[本章/情节] 档案室的第三份验尸报告（待写：本章要写出）'),
    '本章卡要标清来源与「本章要写出」'
  );
  assert.ok(system.includes('陈默用老周给的钥匙打开档案柜'), '卡里的备注要进 prompt');
  assert.ok(
    system.includes('[全书/伏笔] 周父当年在河内做过县吏（已完成：只承接，不重演）'),
    '全书级卡也要进，并标明已完成只承接'
  );
  assert.ok(system.includes('「已完成」的节点只承接，不得重演'), '已完成节点要限制重演');
  assert.ok(system.includes('卡里没有的人名、物名、关键道具不得新增'), '卡外实体要禁止新增');

  const reviewer = await assembleContext({
    workId,
    chapterId,
    roleKey: 'reviewer',
    scope: 'chapter',
    userId,
  });
  assert.ok(!reviewer.messages[0].content.includes('## 本章情节卡'), '非写手角色不注入情节卡');
  assert.strictEqual(reviewer.meta.plotCards, 0);
});

test('本章没有情节卡时退回旧上下文，不出现情节卡分区', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-no-plot-cards';
  const chapterId = 'chapter-no-plot-cards';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '无卡测试', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第一章', now, now]
  );

  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });

  assert.strictEqual(meta.plotCards, 0);
  assert.ok(!messages[0].content.includes('## 本章情节卡'), '没卡时不应凭空出现分区');
});

test('情节卡读取上限：本章最多 8 张、全书最多 4 张', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-plot-card-limits';
  const chapterId = 'chapter-plot-card-limits';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '上限测试', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第一章', now, now]
  );

  for (let i = 0; i < 10; i += 1) {
    await db.run(
      `INSERT INTO plot_cards
         (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
       VALUES (?, ?, ?, ?, 'plot', '', ?, 'todo', ?, ?)`,
      [`pc-ch-${i}`, workId, chapterId, `本章卡${i}`, i, now, now]
    );
  }
  for (let i = 0; i < 5; i += 1) {
    await db.run(
      `INSERT INTO plot_cards
         (id, work_id, chapter_id, title, kind, content, seq, status, created_at, modified_at)
       VALUES (?, ?, NULL, ?, 'plot', '', ?, 'todo', ?, ?)`,
      [`pc-work-${i}`, workId, `全书卡${i}`, 100 + i, now, now]
    );
  }

  const cards = await require('../services/plotCards').listForContext(workId, chapterId);

  assert.strictEqual(cards.length, 12);
  assert.deepStrictEqual(
    cards.map((card) => card.id),
    [
      ...Array.from({ length: 8 }, (_, i) => `pc-ch-${i}`),
      ...Array.from({ length: 4 }, (_, i) => `pc-work-${i}`),
    ],
    '先本章卡后全书卡，各自按上限截断'
  );
});

test('历史裁剪：超预算时保留最近消息，并从 user 开始', () => {
  const history = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'a'.repeat(100) },
    { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'b'.repeat(100) },
  ];

  // 预算放不下最早的 q1 + a，但能放下 q2 + b
  const { rows, omitted } = trimHistory(history, 150);
  assert.strictEqual(omitted, 2, '应省略前两条');
  assert.strictEqual(rows.length, 2, '只保留最近一轮');
  assert.strictEqual(rows[0].role, 'user', '必须从 user 消息开始');
  assert.strictEqual(rows[0].content, 'q2');
});

test('历史裁剪：未超预算时原样保留', () => {
  const history = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: 'a' },
  ];
  const { rows, omitted } = trimHistory(history, 1000);
  assert.strictEqual(omitted, 0);
  assert.deepStrictEqual(rows, history);
});

test('上下文预算：超预算先丢低优先级分区，角色提示词不动', () => {
  const parts = [
    { text: 'role-prompt', priority: 1 },
    { text: `## 正文\n${'c'.repeat(200)}`, priority: 2 },
    { text: `## 灵感\n${'i'.repeat(100)}`, priority: 6 },
  ];

  const fitted = applyBudget(parts, 200);
  assert.strictEqual(fitted[0].text, 'role-prompt', '最高优先级不能被截');
  assert.ok(fitted[2].text === '', '最低优先级的灵感整段让位');
  assert.ok(fitted[1].text.length > 0, '正文保留');
});

test('预算报告：整段丢弃的分区带上类别与条数', () => {
  const parts = [
    { text: 'role', priority: 1, label: '角色提示词' },
    { text: 'c'.repeat(300), priority: 2, label: '当前章节正文' },
    { text: 'x'.repeat(200), priority: 3, label: '人物卡', count: 4 },
    { text: 'y'.repeat(100), priority: 6, label: '灵感速记', count: 2 },
  ];

  const { parts: fitted, dropped } = applyBudgetWithReport(parts, 400);
  assert.strictEqual(fitted[0].text, 'role');
  assert.ok(
    dropped.some((d) => d.label === '灵感速记' && d.count === 2),
    '最低优先级整段丢弃，并按条数报告'
  );
  assert.ok(
    !dropped.some((d) => d.label === '角色提示词'),
    '角色提示词不应出现在丢弃报告里'
  );
});

test('预算报告：fixed 分区既不被裁也不进报告', () => {
  const parts = [
    { text: 'a'.repeat(100), priority: 1, fixed: true, label: '技能清单' },
    { text: 'b'.repeat(500), priority: 3, label: '设定卡', count: 3 },
  ];

  const { parts: fitted, dropped } = applyBudgetWithReport(parts, 0);
  assert.strictEqual(fitted[0].text.length, 100, 'fixed 原样保留');
  assert.ok(!dropped.some((d) => d.label === '技能清单'));
  assert.ok(dropped.some((d) => d.label === '设定卡' && d.count === 3));
});

test('未载入提示：只说不含内容，不承诺可以自行检索', () => {
  const text = formatOmittedNotice([
    { label: '人物卡', count: 3, chars: 800 },
    { label: '当前章节正文', count: null, chars: 4800 },
  ]);
  assert.ok(text.includes('## 本轮未载入'));
  assert.ok(text.includes('人物卡：3 条'));
  assert.ok(text.includes('当前章节正文（约 4800 字）'));
  assert.ok(text.includes('不要凭空编造'));
  assert.ok(!/可检索|可获取|可查询|可以查到/.test(text), '不能承诺模型去检索');
});

test('未载入提示：没有丢弃时为空串，不改变原有输出', () => {
  assert.strictEqual(formatOmittedNotice([]), '');
});

test('正常装配：预算充足时不出现未载入提示', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-no-omit';
  const chapterId = 'chapter-no-omit';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', '', 0, ?, ?)`,
    [workId, userId, '预算充足', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, '第一章', now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });

  assert.ok(!messages[0].content.includes('本轮未载入'), '没有丢弃就不应出现提示');
});

test('跨章承接：写作上下文注入上一章原文结尾', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-prev-body';
  const prevId = 'prev-body-1';
  const chapterId = 'prev-body-2';
  const prevTail = '他把门闩上，雪声一下子隔在屋外。';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '承接测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'done', ?, ?, '', 0, ?, ?)`,
    [
      prevId,
      workId,
      prevTail,
      JSON.stringify([{ id: 'p1', type: 'paragraph', content: prevTail }]),
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.ok(system.includes('## 跨章承接：第 1 章《第一章》落点与原文'));
  assert.ok(system.includes(prevTail), '上一章原文必须真的进 prompt');
  assert.ok(system.includes('末句（语气参照，不要照抄）'), '要给出末句语气锚点');
  assert.ok(system.includes('视角：第三人称（沿用上一章，不要中途切换）'));
  assert.strictEqual(meta.previousChapter, prevId);
});

test('跨章承接：紧邻上一章为空时回退到最近有正文的前章', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-prev-fallback';
  const firstId = 'fallback-1';
  const emptyId = 'fallback-2';
  const chapterId = 'fallback-3';
  const firstTail = '灯芯爆了一下，他把密诏压进砚台底下。';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '回退测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'done', ?, ?, '', 0, ?, ?)`,
    [
      firstId,
      workId,
      firstTail,
      JSON.stringify([{ id: 'f1', type: 'paragraph', content: firstTail }]),
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [emptyId, workId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第三章', 3, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.strictEqual(meta.previousChapter, firstId, '应跳过空章回退到第一章');
  assert.ok(system.includes('第 1 章《第一章》'), '标题必须指明回退到了哪一章');
  assert.ok(system.includes(firstTail), '回退后的正文必须进 prompt');
  assert.ok(!system.includes('第 2 章《第二章》'), '不能把空章当成承接对象');
});

test('跨章承接块：时间地点与在场人物来自上一章摘要，原文兜底', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-prev-handoff';
  const prevId = 'handoff-1';
  const chapterId = 'handoff-2';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '落点测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO characters (id, work_id, name, aliases, created_at, modified_at)
     VALUES ('handoff-c1', ?, '周岑', '老周', ?, ?)`,
    [workId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, summary, summary_words, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'done', ?, '[]', '', ?, 900, ?, ?)`,
    [
      prevId,
      workId,
      '老周推门进来，抖掉肩上的雪。他把灯挑亮，说密诏已经不在了。',
      JSON.stringify({
        progress: '老周带来密诏失踪的消息。',
        open_threads: '密诏被谁取走',
        setting: '雪夜，城隍庙后殿',
        characters: ['周岑'],
      }),
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.ok(system.includes('时间地点：雪夜，城隍庙后殿'));
  assert.ok(system.includes('在场人物：周岑'));
  assert.ok(system.includes('视角：第三人称（沿用上一章，不要中途切换）'));
  assert.ok(system.includes('未解：密诏被谁取走'));
  assert.ok(system.includes('末句（语气参照，不要照抄）：他把灯挑亮，说密诏已经不在了。'));
});

test('跨章承接：规划上下文只给上一章结尾摘要，不注入整章', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-prev-plan';
  const prevId = 'plan-prev-1';
  const chapterId = 'plan-prev-2';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '规划承接测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'done', ?, ?, '', 0, ?, ?)`,
    [prevId, workId, '雪压着屋脊，他数到第三声更鼓才合眼。', '[]', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
    includeChapterBody: false,
  });
  const system = messages[0].content;

  assert.ok(system.includes('## 上一章结尾（前情摘要）'));
  assert.ok(system.includes('更鼓'), '规划也要能看到上一章结尾原文');
  assert.ok(!system.includes('## 当前章节正文'), '规划不注入整章正文');
});

test('默认文风基线：写手上下文注入 sample.md 实测口径，其他角色不注入', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-style-baseline';
  const chapterId = 'style-baseline-1';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '基线测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const writer = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const writerSystem = writer.messages[0].content;
  assert.strictEqual(writer.meta.styleBaseline, true);
  assert.ok(writerSystem.includes('## 文风基线（范文 sample.md 实测）'));
  assert.ok(writerSystem.includes('段均 112 字'), '段均必须来自实测，不是手写形容词');
  assert.ok(writerSystem.includes('对白约占 18%'));
  assert.ok(writerSystem.includes('≤12 字短句约 12%'));

  const editor = await assembleContext({
    workId,
    chapterId,
    roleKey: 'editor',
    scope: 'chapter',
    userId,
  });
  assert.strictEqual(editor.meta.styleBaseline, false);
  assert.ok(!editor.messages[0].content.includes('## 文风基线'), '基线只给写手');
});

test('跨章承接：第一人称叙述被识别并沿用，对白里的「我」不误判', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-person-detect';
  const prevId = 'person-1';
  const chapterId = 'person-2';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '人称测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'done', ?, '[]', '', 0, ?, ?)`,
    [
      prevId,
      workId,
      '我推门进去，看见灯还亮着。我把伞收起，听见脚步。我停在屏风后，不敢出声。我数着更鼓，手心出汗。我知道有人来过。',
      now,
      now,
    ]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第二章', 2, '', 'draft', '', '[]', '', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  assert.ok(messages[0].content.includes('视角：第一人称（沿用上一章，不要中途切换）'));

  // 第三人称叙述 + 对白里的「我」：不能误判成第一人称。
  await db.run(
    'UPDATE chapters SET content = ? WHERE id = ?',
    ['他推门进去，说：「我看见了。」他把伞收起，听见脚步，停在屏风后。', prevId]
  );
  const second = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  assert.ok(second.messages[0].content.includes('视角：第三人称（沿用上一章，不要中途切换）'));
});

test('人物卡四列进入写手上下文，空值不输出空标题', async () => {
  await db.ready;

  const now = new Date().toISOString();
  const userId = (await createUser()).id;
  const workId = 'work-character-fields';
  const chapterId = 'chapter-character-fields';

  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '人物四列测试', '', '', '', 0, ?, ?)`,
    [workId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', ?, '[]', '', 0, ?, ?)`,
    [chapterId, workId, '沈砚走进雨里，顾棠在檐下等他。', now, now]
  );

  await db.run(
    `INSERT INTO characters
       (id, work_id, name, role, canon, stance, bottom_line, weakness, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'char-shen',
      workId,
      '沈砚',
      '巡捕房探长',
      '正史无此人，虚构角色',
      '表面替租界办事，实则暗中保护学生',
      '不会对无辜者开枪',
      '妹妹的安危会让他失去判断',
      now,
      now,
    ]
  );
  // 四列为空的人物：不应出现任何空标题
  await db.run(
    `INSERT INTO characters (id, work_id, name, role, created_at, modified_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    ['char-gu', workId, '顾棠', '报馆编辑', now, now]
  );

  const { messages } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  });
  const system = messages[0].content;

  assert.ok(system.includes('正史/虚构：正史无此人，虚构角色'));
  assert.ok(system.includes('立场：表面替租界办事，实则暗中保护学生'));
  assert.ok(system.includes('底线：不会对无辜者开枪'));
  assert.ok(system.includes('弱点：妹妹的安危会让他失去判断'));

  // 顾棠四列为空，不能只留一个冒号加换行
  const fieldTitles = ['正史/虚构：', '立场：', '底线：', '弱点：'];
  for (const title of fieldTitles) {
    const occurrences = system.split(title).length - 1;
    assert.strictEqual(occurrences, 1, `${title} 只应出现一次，空值不能输出空标题`);
  }
});

/**
 * 造一份「空的第一章 + 大纲里没有的人物卡」。
 *
 * 作者原话里点名的人物，在标题、大纲、正文里都找不到——这正是 v1.5 要修的场景：
 * 「根据我设定的人物写第一章」时，人物卡必须能靠这句话被挑进来。
 */
async function seedEmptyFirstChapter({ workId, chapterId, userId, title }) {
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, ?, '', '', ?, 0, ?, ?)`,
    [workId, userId, title, '雨夜，主角在城外驿亭等一封迟到的信。', now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', '', '[]', '主角在驿亭等到天亮，信没有来。', 0, ?, ?)`,
    [chapterId, workId, now, now]
  );
  await db.run(
    `INSERT INTO characters (id, work_id, name, role, psych_want, created_at, modified_at)
     VALUES (?, ?, '沈砚', '巡捕房探长，正在查一桩旧案', '把妹妹接出城', ?, ?)`,
    [`${workId}-shen`, workId, now, now]
  );
  await db.run(
    `INSERT INTO characters (id, work_id, name, role, created_at, modified_at)
     VALUES (?, ?, '顾棠', '报馆编辑', ?, ?)`,
    [`${workId}-gu`, workId, now, now]
  );
}

test('空章：作者原话点名的人物，即使大纲里没写也进写手上下文', async () => {
  await db.ready;

  const userId = (await createUser()).id;
  const workId = 'work-intent-match';
  const chapterId = 'chapter-intent-match';
  await seedEmptyFirstChapter({ workId, chapterId, userId, title: '意图匹配' });

  const intent = '根据我现在设定的人物以及人物小传，帮我写第一章，主角是沈砚';
  const { messages, meta } = await assembleContext({
    workId,
    chapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
    // 只走 assembleContext 的内部参数：/api/ai/chat 的请求字段没有新增。
    intent,
  });

  const system = messages[0].content;
  assert.strictEqual(meta.emptyChapter, true);
  assert.ok(system.includes('【沈砚】'), '原话里点名的人物卡必须进写手 system');
  assert.ok(system.includes('巡捕房探长'), '人物小传要跟着人物卡一起进来');
  assert.ok(!system.includes('【顾棠】'), '没被点名、大纲里也没有的人物不该被带进来');
  assert.ok(!system.includes(intent), '原话只参与匹配，不新增提示词段落');
});

test('空章不传 intent：人物卡选取与 1d0a5c8 完全一致', async () => {
  await db.ready;

  const userId = (await createUser()).id;
  const workId = 'work-intent-absent';
  const chapterId = 'chapter-intent-absent';
  await seedEmptyFirstChapter({ workId, chapterId, userId, title: '无意图形' });

  const base = { workId, chapterId, roleKey: 'writer', scope: 'chapter', userId };
  const withoutIntent = await assembleContext(base);
  const withEmptyIntent = await assembleContext({ ...base, intent: '' });

  assert.strictEqual(
    withoutIntent.messages[0].content,
    withEmptyIntent.messages[0].content,
    '不传 intent 与传空串必须逐字相同'
  );
  assert.deepStrictEqual(withoutIntent.meta.characters, [], '不传 intent 时不该凭空带入人物卡');
  assert.ok(
    !withoutIntent.messages[0].content.includes('【沈砚】'),
    '不传 intent 时空章仍按旧规则：匹配不到就不带人物卡'
  );

  // 非空章：正文已经足够判断「写了谁」，intent 不应改变任何输出。
  const bodyWorkId = 'work-intent-nonempty';
  const bodyChapterId = 'chapter-intent-nonempty';
  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '有正文', '', '', '', 0, ?, ?)`,
    [bodyWorkId, userId, now, now]
  );
  await db.run(
    `INSERT INTO chapters (id, work_id, title, seq, volume, status, content, blocks, outline, word_count, created_at, modified_at)
     VALUES (?, ?, '第一章', 1, '', 'draft', ?, ?, '', 0, ?, ?)`,
    [
      bodyChapterId,
      bodyWorkId,
      '沈砚推门进来，雨从檐上落下来。',
      JSON.stringify([{ id: 'n1', type: 'paragraph', content: '沈砚推门进来，雨从檐上落下来。' }]),
      now,
      now,
    ]
  );

  const nonEmptyBase = {
    workId: bodyWorkId,
    chapterId: bodyChapterId,
    roleKey: 'writer',
    scope: 'chapter',
    userId,
  };
  const nonEmptyWithout = await assembleContext(nonEmptyBase);
  const nonEmptyWith = await assembleContext({ ...nonEmptyBase, intent: '主角换成顾棠' });

  assert.strictEqual(
    nonEmptyWith.messages[0].content,
    nonEmptyWithout.messages[0].content,
    '非空章的上下文不能因为多了 intent 而改变'
  );
});

test.after(async () => {
  env.cleanup();
});
