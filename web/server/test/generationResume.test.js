'use strict';

/**
 * 整章起稿的中断续跑。
 *
 * 覆盖三件事：
 *   1. 分段起稿中途断开：已完成的那一组要落库（拍、部分正文、状态 interrupted）；
 *   2. 重新读取：GET /api/chapters/:id/generation 能拿到进度，不必重启服务；
 *   3. 继续生成：不再规划、不重写已完成的拍，只补剩下的拍，交付后进度行清掉。
 *
 * 全程只用假模型端点，不依赖真实 API key。
 */

const test = require('node:test');
const assert = require('node:assert');

const { setupTempEnv, startServer } = require('./helpers');
const { startFakeModel } = require('./fakeModel');

const env = setupTempEnv();

const app = require('../app');
const db = require('../database');
const aiConfig = require('../services/aiConfig');
const aiConfigModule = aiConfig;

let server;
let fakeModel;
let originalConfig;
let workId;
let chapterId;

/** 4 拍的计划：分成 2 组，第一组 B1+B2，第二组 B3+B4。 */
function planJson() {
  const beat = (id, goal) => ({
    id,
    type: id === 'B4' ? '决定' : '行动',
    goal,
    obstacle: '主簿守库，不许任何人入内',
    cost: '抄录被发现就以盗卷论',
    delta: { variable: '处境', from: '被挡在衙门外', to: '摸到库房窗外' },
    infoGain: '库房的锁是新换的',
    paragraphs: 6,
    endHook: '巡夜的差役忽然停下脚',
    entities: [],
  });
  return {
    chapterGoal: '主角在县衙当夜拿到旧案的第一份证据',
    protagonistIntent: '把被抽走的旧档抄回来',
    obstacle: '主簿守库，不许任何人入内',
    cost: '抄录被发现就以盗卷论',
    hook: '抄到的最后一页写着父亲的名字',
    avoidRepeat: [],
    mainType: '转折',
    beats: [
      beat('B1', '夜里绕到县衙后墙'),
      beat('B2', '翻窗进库房找旧档'),
      beat('B3', '在抄录与退走之间取舍'),
      beat('B4', '带着抄本翻屋顶脱身'),
    ],
  };
}

/** 某一组写出来的正文：带拍号前缀，断言时能一眼看出是哪一组。 */
function groupText(tag) {
  return [
    `${tag}-1 雪落在库房外的青砖上，一层薄白，踩上去只响一声。`,
    `${tag}-2 「谁在里头？」老吏的声音从门外传进来，尾音压得很低。`,
    `${tag}-3 他退到梁下，把抄本按在胸口，听见自己的心跳。`,
  ].join('\n\n');
}

function jsonResponse(payload) {
  return { content: JSON.stringify(payload), finishReason: 'stop' };
}

function writerBody(payload) {
  return { content: payload, finishReason: 'stop' };
}

let planCalls = 0;
let writerInstructions = [];
let hangSecondGroup = false;

/** 发一条消息，读到满足条件就断开（模拟关页面/断网）。 */
async function chatAndAbort(body, shouldAbort) {
  const controller = new AbortController();
  const res = await server.request('/api/ai/chat', {
    method: 'POST',
    body,
    signal: controller.signal,
  });
  assert.strictEqual(res.status, 200, 'SSE 应当正常开流');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let aborted = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    if (!aborted && shouldAbort(buffer)) {
      aborted = true;
      controller.abort();
      break;
    }
  }
  return { aborted, buffer };
}

async function readAll(body) {
  const res = await server.request('/api/ai/chat', { method: 'POST', body });
  assert.strictEqual(res.status, 200);
  const text = await res.text();
  return text
    .split('\n\n')
    .filter((chunk) => chunk.trim().startsWith('data:'))
    .map((chunk) => chunk.slice(5).trim())
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => {
      try {
        return JSON.parse(payload);
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
}

async function progressOf() {
  const res = await server.request(`/api/chapters/${chapterId}/generation`);
  if (res.status === 204) return null;
  assert.strictEqual(res.status, 200);
  return res.json();
}

test.before(async () => {
  await db.ready;

  fakeModel = await startFakeModel();
  const { port } = fakeModel.server.address();
  originalConfig = JSON.parse(JSON.stringify(aiConfigModule.getConfig()));
  aiConfigModule.updateConfig({
    provider: 'deepseek',
    deepseek: {
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      model: 'deepseek-flash',
      thinking: false,
    },
  });

  fakeModel.setResponder((body) => {
    const system = String(body?.messages?.[0]?.content || '');
    const last = body?.messages?.[body.messages.length - 1];
    const instruction = String(last?.content || '');

    if (system.includes('你是章节节拍规划器')) {
      planCalls += 1;
      return jsonResponse(planJson());
    }
    if (system.includes('## 本章节拍表')) {
      // 只认「本组只写这几拍」那一行：整份指令里还会出现「已经写完：B1、B2」，
      // 拿整段去 includes 会把第一组误判成第二组。
      const own = (instruction.match(/本组只写这几拍：([^\n（]*)/) || [])[1] || '';
      if (!own) {
        // 续写/重写调用：不补内容，避免污染「只补剩余」的断言。
        return { content: '', finishReason: 'stop' };
      }
      writerInstructions.push(instruction);
      if (own.includes('B3')) {
        return {
          ...writerBody(groupText('第二组')),
          delayMs: hangSecondGroup ? 8000 : 0,
        };
      }
      return writerBody(groupText('第一组'));
    }
    // 其余（覆盖自检、质量自审）给一份无害的 JSON，不影响断言。
    return { content: '{"findings":[]}', finishReason: 'stop' };
  });
  fakeModel.setDefault({ content: '{"findings":[]}', finishReason: 'stop' });

  // 先起服务（登录会建出测试用户），再插作品与章节：章节归属要挂在真实用户下。
  server = await startServer(app);

  const now = new Date().toISOString();
  await db.run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words,
                        quality_config, created_at, modified_at)
     VALUES (?, (SELECT id FROM users WHERE phone = ?), ?, '', '', '', 0, ?, ?, ?)`,
    ['work-resume', server.phone, '中断续跑作品', '{"enabled":false}', now, now]
  );
  workId = 'work-resume';
  chapterId = 'chapter-resume';
  await db.run(
    `INSERT INTO chapters
       (id, work_id, title, seq, volume, status, content, blocks, outline,
        word_count, created_at, modified_at)
     VALUES (?, ?, ?, 1, '', 'draft', '', '[]', ?, 0, ?, ?)`,
    [chapterId, workId, '第一章 夜入县衙', '主角夜里潜入县衙库房，核对被抽走的旧档。', now, now]
  );
});

test.after(async () => {
  if (server) await server.close();
  if (fakeModel) await fakeModel.close();
  if (originalConfig) aiConfigModule.updateConfig(originalConfig);
  env.cleanup();
});

test('中途断开：已完成的一组落库，状态是 interrupted', async () => {
  assert.strictEqual(await progressOf(), null, '一开始不应有进度行');
  hangSecondGroup = true;
  planCalls = 0;
  writerInstructions = [];

  const { aborted } = await chatAndAbort(
    { message: '写这一章', roleKey: 'writer', workId, chapterId },
    // 第二组的思考事件到了，说明第一组已经写完、第二组正在写
    (buffer) => buffer.includes('正在写第 2/2 组') || buffer.includes('正在写第 2/')
  );
  assert.ok(aborted, '应当在第二组生成期间断开');

  // 服务端处理断开需要一点时间（落半截消息 + 标中断）
  let progress = null;
  for (let i = 0; i < 40; i += 1) {
    progress = await progressOf();
    if (progress && progress.status === 'interrupted') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  assert.ok(progress, '断开后必须留下进度行');
  assert.strictEqual(progress.status, 'interrupted');
  assert.strictEqual(progress.totalBeats, 4);
  assert.deepStrictEqual(progress.completedBeats, ['B1', 'B2'], '只记已完成的第一组');
  assert.ok(progress.chars > 0, '半截正文要一起留下来');
  assert.ok(progress.groupsDone >= 1);
  // 中断后作者要能看见「现在写到哪一段」：接口回流已写段落，而不只是字数。
  assert.ok(Array.isArray(progress.paragraphs) && progress.paragraphs.length > 0);
  assert.ok(progress.paragraphs[0].includes('第一组-1'));
  assert.strictEqual(progress.paragraphTotal, progress.paragraphs.length);
  assert.strictEqual(progress.truncated, false);

  // 库里真的有正文，不只是计数
  const row = await db.get(
    'SELECT partial_text, status FROM chapter_generation_progress WHERE chapter_id = ?',
    [chapterId]
  );
  assert.ok(row.partial_text.includes('第一组-1'), '部分正文要落库');
  assert.ok(!row.partial_text.includes('第二组'), '没写完的那组不能在正文里');
});

test('继续生成：不重新规划，只补剩下的拍，并接在前面那段之后', async () => {
  hangSecondGroup = false;
  const plansBefore = planCalls;
  writerInstructions = [];

  const events = await readAll({
    message: '接着上次中断的地方写这一章',
    roleKey: 'writer',
    workId,
    chapterId,
    resumeGeneration: true,
  });

  const action = events.find((event) => event.type === 'action');
  assert.ok(action, '续跑这一轮应当交付正文');
  assert.strictEqual(planCalls, plansBefore, '续跑不重新规划（复用已落库的拍表）');

  // 只对第二组发起写手调用，且指令里不能出现已完成的 B1/B2
  const resumeCalls = writerInstructions.filter((text) => /本组只写这几拍：B3/.test(text));
  assert.ok(resumeCalls.length >= 1, '要为剩余拍发起写手调用');
  for (const instruction of resumeCalls) {
    const own = (instruction.match(/本组只写这几拍：([^\n（]*)/) || [])[1] || '';
    assert.ok(!own.includes('B1'), '已完成的拍不能重新写');
    assert.ok(!own.includes('B2'), '已完成的拍不能重新写');
  }
  assert.strictEqual(
    writerInstructions.filter((text) => /本组只写这几拍：B1/.test(text)).length,
    0,
    '第一组不能重写'
  );

  // 交付正文 = 上次的半截 + 这次补的部分，顺序不乱、不重复开头
  assert.ok(action.content.includes('第一组-1'), '已写的那段要保留');
  assert.ok(action.content.includes('第二组-1'), '补写的部分要接上');
  assert.ok(
    action.content.indexOf('第一组-1') < action.content.indexOf('第二组-1'),
    '顺序必须是先已有、后补写'
  );

  // 交付成功：进度行清掉，作者再刷新不会再看到「上次生成中断」
  assert.strictEqual(await progressOf(), null);
});

test('丢弃进度：删掉那一行，GET 返回 204', async () => {
  // 再制造一次中断
  hangSecondGroup = true;
  await db.run('DELETE FROM chapter_generation_progress WHERE chapter_id = ?', [chapterId]);
  const { aborted } = await chatAndAbort(
    { message: '重新写这一章', roleKey: 'writer', workId, chapterId },
    (buffer) => buffer.includes('正在写第 2/')
  );
  assert.ok(aborted);

  let progress = null;
  for (let i = 0; i < 40; i += 1) {
    progress = await progressOf();
    if (progress && progress.status === 'interrupted') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(progress, '第二次中断也要留进度');

  const del = await server.request(`/api/chapters/${chapterId}/generation`, { method: 'DELETE' });
  assert.strictEqual(del.status, 200);
  assert.strictEqual(await progressOf(), null, '丢弃后不应再读到进度');
  hangSecondGroup = false;
});

test('没有进度时带 resumeGeneration：提示一句并按普通一轮处理', async () => {
  const events = await readAll({
    message: '接着写',
    roleKey: 'writer',
    workId,
    chapterId,
    resumeGeneration: true,
  });
  const notice = events.find(
    (event) => event.type === 'notice' && String(event.content).includes('没有可接着写的进度')
  );
  assert.ok(notice, '要如实告诉作者没有可续跑的进度');
  assert.ok(
    events.some((event) => event.type === 'action'),
    '按普通一轮继续，仍要产出正文'
  );
});
