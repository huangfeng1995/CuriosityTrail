'use strict';

// R5：正文批注（待定稿内联）验收。
//
// 覆盖四件事：
//   ① 布局：1440 / 760 都没有横向溢出，批注气泡在文档流里、不遮正文；
//      760 是移动单栏 + 底部抽屉。
//   ② 结构：批注只在正文里（折叠一行 + 展开气泡），右栏不再有计数行与卡片列表；
//      批注标记落在正文对应段落上。
//   ③ 失败路径：没有可用 provider 时点「接受这一处」，先出现 loading，
//      再出错误提示与「重试」，正文与待定稿一个字符都不变。
//   ④ 成功路径：假模型 + 真实 /api/ai/inline，只替换锚定句，
//      目标块前后缀逐字不变、其他块完全不变，刷新后仍在。
//
// 造数（含 findings 的 assistant 消息）由 global-setup 用 sqlite3 直写临时库，
// 形状与后端单测共用 server/test/fixtures/inlineNotesSeed.js。

const assert = require('node:assert');
const http = require('node:http');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { fixture } = require('../helpers');
const {
  SEED_ANCHOR_QUOTE,
  SEED_REPLACEMENT,
} = require('../../server/test/fixtures/inlineNotesSeed');

const PHONE = process.env.E2E_PHONE || '13700000000';

/** 走查截图只留在任务工作区 / 共享目录，不进仓库。 */
async function shot(page, name) {
  const dir = process.env.E2E_SHOT_DIR || require('os').tmpdir();
  const fs = require('fs');
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: require('path').join(dir, name), fullPage: false });
}


// 直写 / 改角色都要落到 webServer 用的那个临时库上，必须先设 DATA_DIR。
process.env.DATA_DIR = path.join(__dirname, '..', '.tmp', 'data');
const db = require('../../server/database');

/** 把 fixture 章节重置成造数正文（三个段落，中间那段带批注锚点）。 */
async function resetChapter(page) {
  const f = fixture();
  const res = await page.request.put(`/api/chapters/${f.chapter.id}`, {
    data: { blocks: f.notesBlocks },
  });
  expect(res.ok()).toBeTruthy();
}

/**
 * 打开写作页并等到造数消息恢复出来。
 *
 * 造数会话是这部作品最新的一条，且这章在本浏览器没有会话指针，
 * 所以 restoreChapterConversation 会按「最近一条会话」恢复它。
 */
async function openWithNotes(page) {
  await resetChapter(page);
  // 把这一章的会话指针直接指到造数会话：别的用例也会在这个作品下建会话，
  // 依赖「最近一条会话」的兜底会让批注用例时有时无。
  const f = fixture();
  await page.addInitScript(
    ({ workId, chapterId, conversationId }) => {
      localStorage.setItem(
        'ct.chat.chapter.v1',
        JSON.stringify({ [workId]: { [chapterId]: { id: conversationId } } })
      );
    },
    { workId: f.work.id, chapterId: f.chapter.id, conversationId: f.notesConversationId }
  );
  await page.goto(`/works/${f.work.id}`);
  await expect(page.locator('.ct-chapter-title')).toBeVisible();
  await expect(page.locator('[data-block-id]')).toHaveCount(3);
  // 正文批注条（窄屏下沟槽标记会隐藏，批注条始终在）。
  await expect(page.locator('.ct-inline-notes .ct-note-chip').first()).toBeVisible();
}

/** 展开批注气泡，返回气泡元素。 */
async function openNoteBubble(page) {
  const chip = page.locator('.ct-inline-notes .ct-note-chip').first();
  await chip.click();
  const bubble = page.locator('.ct-inline-note-bubble');
  await expect(bubble).toBeVisible();
  return bubble;
}

/** 正文快照：按 DOM 顺序取每个块的 textarea 值。 */
function blockTexts(page) {
  return page.locator('[data-block-id]').evaluateAll((nodes) =>
    nodes.map((node) => {
      const field = node.querySelector('textarea, input');
      return field ? field.value : node.textContent.trim();
    })
  );
}

/** 页面级横向溢出检查：文档、body、正文滚动容器三层都不许溢出。 */
async function expectNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => {
    const editor = document.querySelector('.ct-editor-scroll');
    return {
      viewport: window.innerWidth,
      doc: document.documentElement.scrollWidth,
      body: document.body.scrollWidth,
      editor: editor ? { scroll: editor.scrollWidth, client: editor.clientWidth } : null,
    };
  });
  expect(metrics.doc, `${label}：document 横向溢出`).toBeLessThanOrEqual(metrics.viewport + 1);
  expect(metrics.body, `${label}：body 横向溢出`).toBeLessThanOrEqual(metrics.viewport + 1);
  if (metrics.editor) {
    expect(metrics.editor.scroll, `${label}：正文容器横向溢出`).toBeLessThanOrEqual(
      metrics.editor.client + 1
    );
  }
}

/** 批注气泡与任何正文块都不相交（气泡在文档流里，占位而不盖字）。 */
async function expectBubbleNotCoveringText(page) {
  const hits = await page.evaluate(() => {
    const bubble = document.querySelector('.ct-inline-note-bubble');
    if (!bubble) return ['气泡不存在'];
    const b = bubble.getBoundingClientRect();
    const overlapped = [];
    document.querySelectorAll('.ct-block-text-wrap').forEach((wrap) => {
      const r = wrap.getBoundingClientRect();
      const intersect =
        r.right > b.left + 1 &&
        r.left < b.right - 1 &&
        r.bottom > b.top + 1 &&
        r.top < b.bottom - 1;
      if (intersect) {
        overlapped.push(wrap.closest('[data-block-id]')?.getAttribute('data-block-id') || '?');
      }
    });
    return overlapped;
  });
  assert.deepStrictEqual(hits, [], '批注气泡不能盖住正文');
}

/** 假 Ollama：/api/chat 返回一句 JSON 改写结果，用来验证真实 /api/ai/inline 链路。 */
function startFakeOllama(reply) {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch (e) {
        body = {};
      }
      const content = JSON.stringify({ action: 'replace', content: reply, reason: '' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: body.model || 'qwen2.5:7b',
          message: { role: 'assistant', content },
          done: true,
          done_reason: 'stop',
        })
      );
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => server.close(done));
        },
      });
    });
  });
}

/** 写 AI 配置：需要管理员（只有管理员能改全站模型配置）。 */
async function setAiConfig(page, data) {
  const res = await page.request.put('/api/config/ai', { data });
  expect(res.ok()).toBeTruthy();
}

test.beforeAll(async () => {
  await db.ready;
  // 改全站 AI 配置的接口只对管理员开放；测试库里的登录用户提权，
  // 成功路径才能把 provider 指到假模型上。
  await db.run("UPDATE users SET role = 'admin' WHERE phone = ?", [PHONE]);
});

// ---------------------------------------------------------------------------
// 1440：桌面布局与结构
// ---------------------------------------------------------------------------

test.describe('正文批注 @1440', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test.beforeEach(async ({ page }) => {
    await openWithNotes(page);
  });

  test('布局：无横向溢出，气泡不遮正文', async ({ page }) => {
    await expectNoHorizontalOverflow(page, '1440');
    const bubble = await openNoteBubble(page);
    // 气泡不再重复原句（句子就在上方一行），只放意见与改法。
    await expect(bubble.locator('.ct-note-text')).toContainText('砸出');
    await expect(bubble.locator('.ct-note-act', { hasText: '接受这一处' })).toBeVisible();
    await expectNoHorizontalOverflow(page, '1440（气泡展开）');
    await expectBubbleNotCoveringText(page);
  });

  test('结构：批注只在正文，右栏不再重复计数', async ({ page }) => {
    // 右栏不再有「本轮 N 条批注在正文」指路行，也不铺整章卡片列表。
    const right = page.locator('.ct-col-right');
    await expect(right.locator('.ct-notes-line')).toHaveCount(0);
    await expect(right.locator('.ct-finding-list')).toHaveCount(0);
    await expect(right.locator('.ct-finding')).toHaveCount(0);
    await expect(right.locator('.ct-note-card')).toHaveCount(0);

    // 正文：锚点所在段落有沟槽标记与编号气泡，其他段落没有。
    const target = page.locator('[data-block-id="blk-rain-2"]');
    await expect(target).toHaveClass(/has-findings/);
    await expect(page.locator('[data-block-id="blk-rain-1"]')).not.toHaveClass(/has-findings/);
    await expect(page.locator('[data-block-id="blk-rain-3"]')).not.toHaveClass(/has-findings/);
    // 折叠行：严重度 + ≤40 字意见 + 展开箭头，其余信息展开后才出现。
    const strip = page.locator('.ct-inline-notes .ct-inline-note-strip');
    await expect(strip).toContainText('批注 1');
    const chip = page.locator('.ct-inline-notes .ct-note-chip').first();
    await expect(chip.locator('.ct-note-sev')).toHaveText(/硬伤|建议/);
    await expect(chip.locator('.ct-note-chip-arrow')).toBeVisible();
    await expect(page.locator('.ct-inline-note-bubble')).toHaveCount(0);

    // 点沟槽标记：正文里画出这一句的区间高亮。
    await target.locator('.ct-block-finding-trigger').click();
    await expect(page.locator('[data-block-id="blk-rain-2"] .ct-block-highlight mark')).toHaveText(
      SEED_ANCHOR_QUOTE
    );
  });
});

// ---------------------------------------------------------------------------
// 760：移动单栏 + 底部抽屉
// ---------------------------------------------------------------------------

test.describe('正文批注 @760', () => {
  test.use({ viewport: { width: 760, height: 900 } });

  test.beforeEach(async ({ page }) => {
    await openWithNotes(page);
  });

  test('布局：单栏 + 底部抽屉，无横向溢出，气泡不遮正文', async ({ page }) => {
    // 单栏：桌面三栏不渲染，正文在移动编辑器里。
    await expect(page.locator('.ct-workspace-mobile')).toBeVisible();
    await expect(page.locator('.ct-mobile-editor')).toBeVisible();
    await expect(page.locator('.ct-col-center')).toHaveCount(0);
    await expectNoHorizontalOverflow(page, '760');

    // 气泡展开后仍在文档流里，不遮正文，也不撑出横向滚动。
    const bubble = await openNoteBubble(page);
    await expect(bubble.locator('.ct-note-text')).toContainText('砸出');
    await expectNoHorizontalOverflow(page, '760（气泡展开）');
    await expectBubbleNotCoveringText(page);

    // 右栏改成底部抽屉：默认收起，打开后贴底、通栏。
    // 放在气泡断言之后：抽屉是覆盖层，打开后会把正文盖住（这是抽屉本来的行为）。
    const host = page.locator('.ct-drawer-host').last();
    await page.locator('button[aria-label="打开 AI 助手"]').click();
    await expect(host).toHaveAttribute('data-open', 'true');
    const drawer = page.locator('.ct-drawer-right');
    await expect(drawer).toBeVisible();
    // 抽屉有 0.28s 的 transform 过渡：等它停稳再量位置。
    const drawerBox = () =>
      drawer.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      });
    await expect
      .poll(async () => {
        const box = await drawerBox();
        return Math.abs(box.bottom - box.innerHeight);
      })
      .toBeLessThanOrEqual(2);
    const rect = await drawerBox();
    expect(Math.abs(rect.width - rect.innerWidth), '抽屉要通栏').toBeLessThanOrEqual(2);
    expect(rect.top, '抽屉从底部弹出，不是侧滑').toBeGreaterThan(200);
    await expectNoHorizontalOverflow(page, '760（抽屉打开）');
  });
});

// ---------------------------------------------------------------------------
// 失败路径：没有可用 provider
// ---------------------------------------------------------------------------

test.describe('接受这一处：失败路径', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('无可用 provider：loading → 错误提示 + 重试，正文逐字不变', async ({ page }) => {
    // 只把回包推迟一点，让 loading 可观测；响应仍由真实服务端给出（provider 连不上）。
    await page.route('**/api/ai/inline', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 500));
      await route.continue();
    });

    await openWithNotes(page);
    const before = await blockTexts(page);
    assert.deepStrictEqual(before, fixture().notesBlocks.map((block) => block.content));

    const bubble = await openNoteBubble(page);
    await bubble.locator('button', { hasText: '接受这一处' }).click();

    // 1) loading：按钮变成「正在改这一句…」，并且不可重复点击。
    const loading = bubble.locator('button', { hasText: '正在改这一句' });
    await expect(loading).toBeVisible();
    await expect(loading).toBeDisabled();

    // 2) 错误提示 + 重试入口。
    const preview = bubble.locator('.ct-note-preview.is-error');
    await expect(preview).toBeVisible();
    await expect(preview.locator('.ct-note-preview-head')).toHaveText('接受这一处没改成');
    const errorText = await preview.locator('.ct-note-preview-error').innerText();
    // 错误码映射成中文：英文原始错误（fetch failed / upstream 502）不能出现在作者眼前。
    expect(errorText).toMatch(/[\u4e00-\u9fa5]/);
    expect(errorText).not.toContain('fetch failed');
    expect(errorText).not.toMatch(/ECONN|ETIMEDOUT/);
    const retry = preview.locator('button', { hasText: '重试' });
    await expect(retry).toBeVisible();

    // 3) 正文与操作前逐字相同。
    assert.deepStrictEqual(await blockTexts(page), before, '失败后正文必须逐字不变');

    // 4) 点重试：同样先 loading、再报错，正文仍然不变。
    await retry.click();
    await expect(bubble.locator('button', { hasText: '正在改这一句' })).toBeVisible();
    await expect(bubble.locator('.ct-note-preview.is-error')).toBeVisible();
    assert.deepStrictEqual(await blockTexts(page), before, '重试失败后正文必须逐字不变');
  });
});

// ---------------------------------------------------------------------------
// 成功路径：假模型 + 真实 /api/ai/inline
// ---------------------------------------------------------------------------

test.describe('接受这一处：成功路径', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('只替换锚定句，其他块不变，刷新后仍在', async ({ page }) => {
    const fake = await startFakeOllama(SEED_REPLACEMENT);
    const expected = '陈默把伞收了，' + SEED_REPLACEMENT + '。';
    try {
      await setAiConfig(page, {
        provider: 'ollama',
        ollama: { baseUrl: fake.url, model: 'qwen2.5:7b' },
      });

      await openWithNotes(page);
      const before = await blockTexts(page);

      const bubble = await openNoteBubble(page);
      await bubble.locator('button', { hasText: '接受这一处' }).click();

      // 只改锚定句：目标块前后缀逐字不变，另外两块完全不变。
      const target = page.locator('textarea[placeholder="正文…"]').nth(1);
      await expect(target).toHaveValue(expected);
      const after = await blockTexts(page);
      assert.deepStrictEqual(after[0], before[0], '第一段必须逐字不变');
      assert.deepStrictEqual(after[2], before[2], '第三段必须逐字不变');
      assert.deepStrictEqual(
        after[1],
        '陈默把伞收了，' + SEED_REPLACEMENT + '。',
        '目标块只替换锚定句'
      );

      // 落笔成功给出明确回执。
      await expect(page.locator('.ant-message').last()).toContainText('已按批注改好这一句');

      // 已接受的那一处仍留在正文：左侧标记 + 「已改」气泡，点开有撤销入口。
      const targetBlock = page.locator('[data-block-id="blk-rain-2"]');
      await expect(targetBlock).toHaveClass(/has-findings/);
      // 折叠行不再写状态字：状态靠 is-accepted 与块上的「已按这处改过」表达。
      await expect(page.locator('.ct-inline-notes .ct-note-chip').first()).toHaveClass(
        /is-accepted/
      );
      await targetBlock.locator('.ct-block-finding-trigger').hover();
      const acceptedPop = page.locator('.ant-popover').last();
      await expect(acceptedPop).toContainText('已按这处改过');
      await expect(acceptedPop.locator('.ct-block-finding-undo')).toBeVisible();

      // 等自动落库（防抖 800ms）后刷新：正文不回退，批注仍是已改。
      const f = fixture();
      await expect(async () => {
        const res = await page.request.get(`/api/chapters/${f.chapter.id}`);
        const chapter = await res.json();
        // 详情接口的 blocks 是 JSON 字符串快照（content 只是派生文本），要解析后再比。
        const blocks = JSON.parse(chapter.blocks || '[]');
        expect(blocks[1]?.content).toBe(expected);
      }).toPass({ timeout: 15000 });

      await page.reload();
      await expect(page.locator('.ct-chapter-title')).toBeVisible();
      await expect(page.locator('textarea[placeholder="正文…"]').nth(1)).toHaveValue(expected);

      // 刷新后：标记还在，撤销仍可达，撤销后原句逐字还原。
      const reloadedBlock = page.locator('[data-block-id="blk-rain-2"]');
      await expect(reloadedBlock).toHaveClass(/has-findings/);
      await reloadedBlock.locator('.ct-block-finding-trigger').hover();
      const reloadedPop = page.locator('.ant-popover').last();
      await expect(reloadedPop).toContainText('已按这处改过');
      await reloadedPop.locator('.ct-block-finding-undo').click();
      await expect(page.locator('textarea[placeholder="正文…"]').nth(1)).toHaveValue(
        '陈默把伞收了，' + SEED_ANCHOR_QUOTE + '。'
      );
    } finally {
      // 还原成「没有可用 provider」，后面的用例/规格仍走失败路径。
      await setAiConfig(page, {
        provider: 'deepseek',
        ollama: { baseUrl: 'http://127.0.0.1:1', model: 'qwen2.5:7b' },
      });
      await fake.close();
    }
  });

  test('afterText 被手改：批注不静默丢，⋯ 里提示已失效', async ({ page }) => {
    const fake = await startFakeOllama(SEED_REPLACEMENT);
    try {
      await setAiConfig(page, {
        provider: 'ollama',
        ollama: { baseUrl: fake.url, model: 'qwen2.5:7b' },
      });

      await openWithNotes(page);
      const bubble = await openNoteBubble(page);
      await bubble.locator('button', { hasText: '接受这一处' }).click();
      const target = page.locator('textarea[placeholder="正文…"]').nth(1);
      await expect(target).toHaveValue('陈默把伞收了，' + SEED_REPLACEMENT + '。');

      // 手改这一段，让 afterText 也对不上：批注不能静默消失。
      await target.fill('陈默把伞收了，这一段后来被作者手改过。');
      // v1.5 起左栏「标注」面板已移除：失效批注只在章节「⋯」里报一个数。
      await page.locator('button[aria-label="更多章节操作"]').click();
      const menu = page.locator('.ant-dropdown-menu').last();
      await expect(menu).toContainText(/\d+ 条批注已失效/);
    } finally {
      await setAiConfig(page, {
        provider: 'deepseek',
        ollama: { baseUrl: 'http://127.0.0.1:1', model: 'qwen2.5:7b' },
      });
      await fake.close();
    }
  });

  test('落笔记一个独立撤销步：一次撤销回到原句', async ({ page }) => {
    const fake = await startFakeOllama(SEED_REPLACEMENT);
    try {
      await setAiConfig(page, {
        provider: 'ollama',
        ollama: { baseUrl: fake.url, model: 'qwen2.5:7b' },
      });

      await openWithNotes(page);
      const before = await blockTexts(page);
      const bubble = await openNoteBubble(page);
      await bubble.locator('button', { hasText: '接受这一处' }).click();
      await expect(page.locator('textarea[placeholder="正文…"]').nth(1)).toHaveValue(
        '陈默把伞收了，' + SEED_REPLACEMENT + '。'
      );

      // 一次撤销只回退这一步替换，三段都回到接受前。
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
      await expect(page.locator('textarea[placeholder="正文…"]').nth(1)).toHaveValue(
        '陈默把伞收了，' + SEED_ANCHOR_QUOTE + '。'
      );
      assert.deepStrictEqual(await blockTexts(page), before, '撤销后正文应与接受前逐字一致');
    } finally {
      await setAiConfig(page, {
        provider: 'deepseek',
        ollama: { baseUrl: 'http://127.0.0.1:1', model: 'qwen2.5:7b' },
      });
      await fake.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 拒绝已改写的批注：先逐字还原原句，再标记不改（v1.5 批次 4）
// ---------------------------------------------------------------------------

for (const vp of [
  { name: '1440', width: 1440, height: 900 },
  { name: '1080', width: 1080, height: 1920 },
]) {
  test.describe(`拒绝已改写的批注 @${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test.beforeEach(async () => {
      // 「拒绝」会把 verdict 落进 finding_reviews；两档视口共用同一条造数消息，
      // 第一档跑完第二档就看不到这条待办批注了。每条用例开始前清掉服务端记录。
      await db.ready;
      await db.run('DELETE FROM finding_reviews WHERE message_id = ?', [
        fixture().notesMessageId,
      ]);
    });

    test('接受后再拒绝：原句逐字还原，三段都回到生成前', async ({ page }) => {
      const fake = await startFakeOllama(SEED_REPLACEMENT);
      try {
        await setAiConfig(page, {
          provider: 'ollama',
          ollama: { baseUrl: fake.url, model: 'qwen2.5:7b' },
        });

        await openWithNotes(page);
        const before = await blockTexts(page);

        // 1) 接受这一处：只替换锚定句。
        const bubble = await openNoteBubble(page);
        await bubble.locator('button', { hasText: '接受这一处' }).click();
        const target = page.locator('textarea[placeholder="正文…"]').nth(1);
        await expect(target).toHaveValue('陈默把伞收了，' + SEED_REPLACEMENT + '。');
        await shot(page, `notes-accepted-${vp.name}.png`);

        // 2) 拒绝：正文里那一句要逐字回到原句，不是只打个标记。
        const reopened = page.locator('.ct-inline-note-bubble');
        await expect(reopened.locator('.ct-note-act', { hasText: '拒绝' })).toBeVisible();
        await reopened.locator('.ct-note-act', { hasText: '拒绝' }).click();

        await expect(target).toHaveValue('陈默把伞收了，' + SEED_ANCHOR_QUOTE + '。');
        assert.deepStrictEqual(await blockTexts(page), before, '拒绝后正文必须逐字回到生成前');
        // 批注被标为不改，折叠行随之收起。
        await expect(page.locator('.ct-inline-notes .ct-note-chip')).toHaveCount(0);
        await shot(page, `notes-rejected-${vp.name}.png`);
      } finally {
        await setAiConfig(page, {
          provider: 'deepseek',
          ollama: { baseUrl: 'http://127.0.0.1:1', model: 'qwen2.5:7b' },
        });
        await fake.close();
      }
    });
  });
}
