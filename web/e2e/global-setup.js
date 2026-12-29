'use strict';

/**
 * 全局前置：登录一次，把会话写进 storage state。
 *
 * 为什么不每个用例各登录一次？
 * 登录接口有防爆破限流（同一 IP 每 15 分钟 5 次）。用例一多就会被限流打回，
 * 测试变成随机失败。登录一次、把 Cookie 存下来给所有用例复用，问题就没了。
 *
 * 顺带把要用的测试数据也准备好：一部作品、一个章节。
 * 作品和章节是所有用例的公共起点，后面的用例往上面加内容。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { request } = require('@playwright/test');

const PORT = Number(process.env.E2E_PORT || 3457);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const PHONE = process.env.E2E_PHONE || '13700000000';
const SMS_CODE = process.env.E2E_SMS_CODE || '135790';

const STATE_FILE = path.join(__dirname, '.tmp', 'storage-state.json');

/** 公共测试数据，写到临时文件里给用例读 */
const FIXTURE_FILE = path.join(__dirname, '.tmp', 'fixture.json');

/** webServer 用的临时库目录：直写造数必须落在同一个文件上。 */
const DATA_DIR = path.join(__dirname, '.tmp', 'data');

// 造数形状与后端单测共用同一份常量（见 server/test/fixtures/inlineNotesSeed.js）。
const {
  SEED_BLOCKS,
  SEED_MESSAGE,
  buildSeedPayload,
} = require('../server/test/fixtures/inlineNotesSeed');

/**
 * 正文批注造数：一条「含 findings 的 assistant 消息」。
 *
 * 不走模型、也不走 /api/ai/chat——critic 链路要真实跑一遍就得配 provider，
 * E2E 服务刻意没有可用模型（失败路径要用）。这里用 sqlite3 直写临时库，
 * 数据形状由 server/test/fixtures/inlineNotesSeed 统一，后端单测会断言
 * 它与真 critic 链路的产出一致，避免「造的数据前端根本不认」的假绿。
 */
async function seedNotesConversation(work, chapter) {
  // database 模块在 require 时就把 DATA_DIR 解析成绝对路径，必须先设环境变量。
  process.env.DATA_DIR = DATA_DIR;
  const db = require('../server/database');
  await db.ready;

  const user = await db.get('SELECT id FROM users WHERE phone = ?', [PHONE]);
  if (!user) throw new Error('E2E 造数失败：登录用户不存在');

  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const now = new Date().toISOString();

  await db.run(
    `INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [conversationId, user.id, work.id, '批注造数', now, now]
  );
  await db.run(
    `INSERT INTO messages
       (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, 'complete')`,
    [
      messageId,
      conversationId,
      SEED_MESSAGE.role,
      SEED_MESSAGE.content,
      SEED_MESSAGE.roleKey,
      SEED_MESSAGE.action,
      JSON.stringify(buildSeedPayload()),
      now,
    ]
  );

  return { notesBlocks: SEED_BLOCKS, conversationId, messageId };
}

async function main() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });

  const ctx = await request.newContext({ baseURL: BASE_URL });

  // 1. 走「发验证码 → 登录」流程，拿到会话 Cookie
  const sendRes = await ctx.post('/api/auth/send-code', {
    data: { phone: PHONE },
  });
  if (!sendRes.ok()) {
    throw new Error(`E2E 发送验证码失败（${sendRes.status()}）：${await sendRes.text()}`);
  }

  const loginRes = await ctx.post('/api/auth/login', {
    data: { phone: PHONE, code: SMS_CODE },
  });
  if (!loginRes.ok()) {
    const body = await loginRes.text();
    throw new Error(`E2E 登录失败（${loginRes.status()}）：${body}`);
  }

  // 2. 存下登录态，后续所有用例直接带着它跑
  await ctx.storageState({ path: STATE_FILE });

  // 3. 准备公共数据：一部作品 + 一个章节
  const workRes = await ctx.post('/api/works', {
    data: { title: 'E2E 测试小说', genre: '悬疑', synopsis: '给自动化测试用的样稿' },
  });
  if (!workRes.ok()) {
    throw new Error(`创建测试作品失败（${workRes.status()}）：${await workRes.text()}`);
  }
  const work = await workRes.json();

  const chapterRes = await ctx.post(`/api/works/${work.id}/chapters`, {
    data: { title: '第一章 雨夜' },
  });
  if (!chapterRes.ok()) {
    throw new Error(`创建测试章节失败（${chapterRes.status()}）：${await chapterRes.text()}`);
  }
  const chapter = await chapterRes.json();

  // 3.1 正文批注造数：先把这一章换成锚定句所在的三个段落，再直写带 findings 的消息。
  // 换块必须走公开接口，块结构与「内容快照」的联动由服务端负责，不能手改 columns。
  const blocksRes = await ctx.put(`/api/chapters/${chapter.id}`, {
    data: { blocks: SEED_BLOCKS },
  });
  if (!blocksRes.ok()) {
    throw new Error(`写入批注造数正文失败（${blocksRes.status()}）：${await blocksRes.text()}`);
  }
  const notes = await seedNotesConversation(work, chapter);

  // 4. 一条素材，供"引用定位"用例查找原文
  const body =
    '雨夜的巷子很窄，两边的墙挤过来，只留一线天。' +
    '陈默把伞收了，雨水顺着伞骨往下淌，在青石板上砸出一串细响。' +
    '巷口的路灯忽明忽暗，把他的影子拉长又压短。';
  const materialRes = await ctx.post('/api/materials', {
    data: { title: '雨夜巷子', body, source: '手记', tags: '环境描写,悬疑' },
  });
  if (!materialRes.ok()) {
    throw new Error(`创建测试素材失败（${materialRes.status()}）：${await materialRes.text()}`);
  }
  const material = await materialRes.json();

  fs.writeFileSync(
    FIXTURE_FILE,
    JSON.stringify(
      {
        work,
        chapter,
        material,
        // 素材正文里的一段，用来验证"定位到原文"能高亮到正确位置
        materialSnippet: '雨水顺着伞骨往下淌，在青石板上砸出一串细响',
        // 正文批注造数用的三个段落，inline-notes.spec 重置章节时要用。
        notesBlocks: notes.notesBlocks,
        // 造数会话 id：inline-notes 直接把章节指针指到它，避免依赖
        // 「最近一条会话」的兜底（别的用例也会在这个作品下建会话）。
        notesConversationId: notes.conversationId,
        notesMessageId: notes.messageId,
      },
      null,
      2
    )
  );

  await ctx.dispose();
}

module.exports = main;
