'use strict';

// v1.5 空章入口 + 生成完直接写入 + ⋯ 撤销：mock SSE 用例。
//
// 覆盖四件事（1440 与 1080 两档都跑）：
//   ① 空章只摆一个输入框：一句引导 + 「我先写」，示例 chips 只填入不发送；
//   ② 写手整章回复生成完直接进正文，不需要作者再点任何按钮，正文里没有待定稿横条；
//   ③ 「⋯」里有「撤销这次写入」，撤销后正文逐字回到生成前；
//   ④ 刷新后不会把已撤销的那一次重写回来。
//
// 不走真实模型：拦截 /api/ai/chat 回一份 SSE。

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { fixture } = require('../helpers');

const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

const GENERATED = ['风从门缝里钻进来，灯芯爆了一下。', '他把抄本按进袖中，退到门后。'].join('\n\n');

const CHAPTER_EVENTS = [
  { type: 'token', content: '风从门缝里' },
  {
    type: 'action',
    content: GENERATED,
    action: 'append',
    target: '',
    reason: '按这一章的要求写开篇',
    citations: [],
    findings: [],
    skills: [],
  },
  {
    type: 'done',
    conversationId: 'e2e-write-conv',
    messageId: 'e2e-write-msg',
    userMessageId: 'e2e-write-user',
  },
];

async function mockChat(page, events) {
  await page.route('**/api/ai/chat', async (route) => {
    await route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
      body: sse(events),
    });
  });
}

/** 计划评审没过、停在抉择面板：用来验「回任务书」。 */
const PLAN_BLOCKED_EVENTS = [
  {
    type: 'plan_review',
    pass: false,
    summary: '这一拍冲突没起来，先回去改要求',
    stats: { model: 'ok' },
    replans: 0,
    findings: [
      {
        dimension: 'conflict',
        severity: 'block',
        beatId: 'B2',
        detail: '反派为什么非要今晚动手，没有交代',
        suggestion: '补一句他要找的东西今晚就会转手',
      },
    ],
  },
  {
    type: 'plan_ready',
    planId: 'e2e-plan-blocked',
    beatId: 'B2',
    goal: '让追捕真正发生',
    options: [{ id: 'o1', label: '正面撞上', consequence: '冲突立刻升级' }],
    beats: [
      { id: 'B1', type: '铺垫', goal: '雪夜巡街' },
      { id: 'B2', type: '冲突', goal: '追捕开始' },
    ],
    review: {
      pass: false,
      summary: '这一拍冲突没起来，先回去改要求',
      stats: { model: 'ok' },
      findings: [
        {
          dimension: 'conflict',
          severity: 'block',
          beatId: 'B2',
          detail: '反派为什么非要今晚动手，没有交代',
          suggestion: '补一句他要找的东西今晚就会转手',
        },
      ],
    },
  },
  {
    type: 'done',
    conversationId: 'e2e-plan-conv',
    messageId: 'e2e-plan-msg',
    userMessageId: 'e2e-plan-user',
  },
];

/** 走查截图只留在任务工作区 / 共享目录，不进仓库。 */
async function shot(page, name) {
  const dir = process.env.E2E_SHOT_DIR || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, name) });
}

/** 这一段用例自己建的空章：跑完删掉，别把左栏目录撑长影响别的用例。 */
const createdChapters = [];

/**
 * 每个用例开一章新的空章。
 *
 * 不复用 fixture 章节：别的用例会在那一章上跑过对话，恢复出来的旧消息会让
 * 「空章首屏」不再是空的。新章没有会话、没有正文，才是空章入口的起点。
 */
async function openEmptyChapter(page) {
  const f = fixture();
  const title = `空章 ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const created = await page.request.post(`/api/works/${f.work.id}/chapters`, {
    data: { title, outline: '' },
  });
  expect(created.ok()).toBeTruthy();
  const chapter = await created.json();
  createdChapters.push(chapter.id);
  await page.goto(`/works/${f.work.id}`);
  await expect(page.locator('.ct-chapter-title')).toBeVisible();
  await page.locator('.ct-tree-label', { hasText: title }).first().click();
  await expect(page.locator('.ct-chapter-title')).toHaveValue(title);
  // 角色切到写手：上一轮用例可能停在别的角色上，而空章入口只对写手出现。
  await page.locator('.ct-role-tab', { hasText: '写手' }).click();
}

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '1080', width: 1080, height: 1920 },
];

test.afterAll(async ({ request }) => {
  for (const id of createdChapters.splice(0)) {
    await request.delete(`/api/chapters/${id}`);
  }
});

for (const vp of VIEWPORTS) {
  test.describe(`空章入口与直接写入 @${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test.beforeEach(async ({ page }) => {
      await openEmptyChapter(page);
      await expect(page.locator('.ct-ai-empty-entry')).toBeVisible();
    });

    test('空章：一个输入框 + 一句引导，示例只填入不发送', async ({ page }) => {
      const entry = page.locator('.ct-ai-empty-entry');
      await expect(entry).toBeVisible();
      // 引导语 ≤30 字，且不再是「问四个问题」的开工卡。
      const guide = await entry.locator('.ct-ai-empty-text').innerText();
      expect(guide.length).toBeLessThanOrEqual(30);
      await expect(entry.locator('.ct-ai-empty-link')).toHaveText('我先写');
      await expect(page.locator('.ct-kickoff')).toHaveCount(0);

      const input = page.locator('textarea.ct-ai-textarea');
      await expect(input).toHaveAttribute('placeholder', /这一章的要求或想法/);
      // 空章不摆写手的默认建议（「接着上一段往下写」在这里不成立）。
      await expect(page.locator('.ct-ai-suggestions')).toHaveCount(0);

      const chips = page.locator('.ct-entry-chips .ct-chip');
      await expect(chips).toHaveCount(2);
      await expect(chips.first()).toHaveText('按现有人设写开篇');
      await chips.first().click();
      await expect(input).toHaveValue('按现有人设写开篇');
      // 填入不发送：对话里仍然空着。
      await expect(page.locator('.ct-msg')).toHaveCount(0);
      // 主按钮在空章叫「开写」，有内容才可点。
      const start = page.getByRole('button', { name: '开写' });
      await expect(start).toBeEnabled();
      await input.fill('');
      await expect(start).toBeDisabled();
      await shot(page, `empty-entry-${vp.name}.png`);

      // 章节头只留高频：质量徽标、改动账本、事件链/历史版本都不再挂在这里。
      await expect(page.locator('.ct-editor-head .ct-quality')).toHaveCount(0);
      await expect(page.locator('.ct-ledger-chip')).toHaveCount(0);
      const moreBtn = page.locator('button[aria-label="更多章节操作"]');
      // 悬浮提示不能再提已撤掉的「历史版本」。
      await expect(moreBtn).toHaveAttribute('title', '更多章节操作');
      await moreBtn.click();
      const menu = page.locator('.ant-dropdown-menu').last();
      await expect(menu.locator('.ant-dropdown-menu-item')).toContainText([
        '立即保存',
        '导出…',
      ]);
      await expect(menu).not.toContainText('本章事件链');
      await expect(menu).not.toContainText('历史版本');
    });

    test('右栏收起条与左栏同一套结构', async ({ page }) => {
      await page.keyboard.press('Control+\\');
      const rail = page.locator('.ct-left-rail.is-right');
      await expect(rail).toBeVisible();
      const box = await rail.boundingBox();
      expect(Math.round(box.width)).toBe(44);
      const style = await rail.evaluate((node) => {
        const cs = getComputedStyle(node);
        return {
          paddingTop: cs.paddingTop,
          gap: cs.rowGap,
          borderLeft: cs.borderLeftWidth,
          borderRight: cs.borderRightWidth,
        };
      });
      expect(style).toEqual({
        paddingTop: '10px',
        gap: '4px',
        borderLeft: '1px',
        borderRight: '0px',
      });
      const btn = rail.locator('.ct-left-rail-btn');
      await expect(btn).toHaveCount(1);
      expect(Math.round((await btn.boundingBox()).width)).toBe(32);
      await shot(page, `rail-collapsed-${vp.name}.png`);
      // 点一下展开，回到三栏。
      await btn.click();
      await expect(page.locator('.ct-col-right')).toBeVisible();
    });

    test('生成完直接写入：不点任何按钮，正文出现且无待定稿横条', async ({ page }) => {
      await mockChat(page, CHAPTER_EVENTS);
      await page.locator('textarea.ct-ai-textarea').fill('写一场雪夜追捕，别用回忆。');
      await page.getByRole('button', { name: '开写' }).click();

      // 正文自动出现：生成的每一段都在编辑器里。
      await expect(page.locator('[data-block-id]')).toHaveCount(2);
      const values = await page
        .locator('textarea[placeholder="正文…"]')
        .evaluateAll((nodes) => nodes.map((node) => node.value));
      expect(values).toEqual(GENERATED.split('\n\n'));

      // 正文里不再有待定稿横条 / 逐段待定稿标签。
      await expect(page.locator('.ct-inline-bar')).toHaveCount(0);
      await expect(page.locator('[data-draft-paragraph]')).toHaveCount(0);
      await expect(page.locator('.ct-draft-line')).toHaveCount(0);

      // 右栏只留一行结果（reason），不重复正文。
      const right = page.locator('.ct-col-right');
      await expect(right.locator('.ct-chapter-result')).toContainText('按这一章的要求写开篇');
      await expect(right.locator('.ct-action-body')).toHaveCount(0);
      await expect(page.locator('.ant-message').last()).toContainText('已写入正文');
      await shot(page, `written-${vp.name}.png`);
    });

    test('⋯ 菜单撤销这次写入：正文回到生成前，刷新不重写', async ({ page }) => {
      await mockChat(page, CHAPTER_EVENTS);
      await page.locator('textarea.ct-ai-textarea').fill('写一场雪夜追捕。');
      await page.getByRole('button', { name: '开写' }).click();
      await expect(page.locator('[data-block-id]')).toHaveCount(2);

      // 撤销入口只在这一次写入仍生效时出现。
      await page.locator('button[aria-label="更多章节操作"]').click();
      await page.locator('.ant-dropdown-menu-item:has-text("撤销这次写入")').click();

      await expect(page.locator('[data-block-id]')).toHaveCount(0);
      // 撤销之后菜单项消失：没有可撤销的写入了。
      await page.locator('button[aria-label="更多章节操作"]').click();
      await expect(
        page.locator('.ant-dropdown-menu-item:has-text("撤销这次写入")')
      ).toHaveCount(0);
      await shot(page, `reverted-${vp.name}.png`);

      // 刷新：正文保持生成前状态，不会再被自动写一遍。
      // 刷新后页面会回到默认章节（章节选择不落 URL），点回这一章再断言。
      const activeTitle = await page.locator('.ct-chapter-title').inputValue();
      await page.reload();
      await expect(page.locator('.ct-chapter-title')).toBeVisible();
      await page.locator('.ct-tree-label', { hasText: activeTitle }).first().click();
      await expect(page.locator('.ct-chapter-title')).toHaveValue(activeTitle);
      await page.locator('.ct-role-tab', { hasText: '写手' }).click();
      await expect(page.locator('[data-block-id]')).toHaveCount(0);
      await expect(page.locator('.ct-inline-bar')).toHaveCount(0);
      // 刷新后撤销项也不会再冒出来（写入记录是「已撤销」）。
      await page.locator('button[aria-label="更多章节操作"]').click();
      await expect(
        page.locator('.ant-dropdown-menu-item:has-text("撤销这次写入")')
      ).toHaveCount(0);
    });

    // B8：撤销后不等保存状态、不等 800ms 防抖，立刻刷新。
    // 旧实现用 navigator.sendBeacon 发 POST（接口只认 PUT → 404），
    // 撤销结果根本没落盘，刷新就把两段正文读回来。
    test('⋯ 撤销后立刻刷新（0ms）：正文不复活，且撤销本身已落盘', async ({ page }) => {
      await mockChat(page, CHAPTER_EVENTS);
      await page.locator('textarea.ct-ai-textarea').fill('写一场雪夜追捕。');
      await page.getByRole('button', { name: '开写' }).click();
      await expect(page.locator('[data-block-id]')).toHaveCount(2);

      // 记下撤销这一刻真正发出去的 PUT（请求体里不能再有生成的句子）。
      // 卸载时的 keepalive 请求会随导航离开当前文档，response 事件可能丢失，
      // 所以状态码不在这里等，改为刷新后直接读服务端内容来判定「已落盘」。
      const putBodies = [];
      page.on('request', (req) => {
        if (req.method() !== 'PUT' || !req.url().includes('/api/chapters/')) return;
        putBodies.push(req.postData() || '');
      });

      const activeTitle = await page.locator('.ct-chapter-title').inputValue();
      await page.locator('button[aria-label="更多章节操作"]').click();
      await page.locator('.ant-dropdown-menu-item:has-text("撤销这次写入")').click();
      // 关键：这一行之前不做任何等待——撤销后 0ms 刷新。
      await page.reload();

      const revertedPut = putBodies.some((body) => {
        try {
          const blocks = JSON.parse(body).blocks;
          return (
            Array.isArray(blocks) &&
            !blocks.some((block) =>
              String(block.content || '').includes('风从门缝里钻进来')
            )
          );
        } catch (e) {
          return false;
        }
      });
      expect(revertedPut).toBe(true);

      // 服务端已经是撤销后的内容：PUT 真的写进去了（404 的话这里还是两段）。
      const chapterId = createdChapters[createdChapters.length - 1];
      const stored = await page.request.get(`/api/chapters/${chapterId}`);
      expect(stored.status()).toBe(200);
      expect((await stored.json()).content).toBe('');

      // 刷新后页面回到默认章节，点回这一章再断言。
      await expect(page.locator('.ct-chapter-title')).toBeVisible();
      await page.locator('.ct-tree-label', { hasText: activeTitle }).first().click();
      await expect(page.locator('.ct-chapter-title')).toHaveValue(activeTitle);
      await expect(page.locator('[data-block-id]')).toHaveCount(0);
      await shot(page, `revert-reload-0ms-${vp.name}.png`);
    });

    // 同一条兜底路径：打完最后一句，在 800ms 防抖触发前刷新。
    test('打字后 800ms 内刷新：最后一句不丢', async ({ page }) => {
      await mockChat(page, CHAPTER_EVENTS);
      await page.locator('textarea.ct-ai-textarea').fill('写一场雪夜追捕。');
      await page.getByRole('button', { name: '开写' }).click();
      await expect(page.locator('[data-block-id]')).toHaveCount(2);

      const activeTitle = await page.locator('.ct-chapter-title').inputValue();
      const first = page.locator('textarea[placeholder="正文…"]').first();
      await first.fill('雪停了，他把门闩上。');
      // 给 React 提交状态的时间，但远小于 800ms 防抖窗口。
      await page.waitForTimeout(120);

      // 刷新前真正发出去的那次保存：必须是 PUT（接口只认 PUT），
      // 而且带着刚打的最后一句。sendBeacon 的 POST 会 404，这里会直接挂。
      const chapterWrites = [];
      page.on('request', (req) => {
        if (req.url().includes('/api/chapters/') && req.method() !== 'GET') {
          chapterWrites.push({ method: req.method(), body: req.postData() || '' });
        }
      });

      // 卸载时的 keepalive PUT 会随导航一起离开当前文档，
      // Playwright 有时收不到它的 response 事件；这里只看请求与最终结果。
      await page.reload();

      const flushed = chapterWrites.filter(
        (call) => call.method === 'PUT' && call.body.includes('雪停了，他把门闩上。')
      );
      expect(flushed.length).toBeGreaterThan(0);
      expect(chapterWrites.some((call) => call.method === 'POST')).toBe(false);

      await expect(page.locator('.ct-chapter-title')).toBeVisible();
      await page.locator('.ct-tree-label', { hasText: activeTitle }).first().click();
      await expect(page.locator('.ct-chapter-title')).toHaveValue(activeTitle);
      await expect(page.locator('textarea[placeholder="正文…"]').first()).toHaveValue(
        '雪停了，他把门闩上。'
      );
    });

    // 计划评审没过时，作者要能回到任务书改要求：
    // 「回任务书」必须可见、只此一颗，点开就是输入区「更多要求」那张弹层。
    test('计划评审没过：回任务书可见且能打开任务书弹层', async ({ page }) => {
      await mockChat(page, PLAN_BLOCKED_EVENTS);
      await page.locator('textarea.ct-ai-textarea').fill('写一场雪夜追捕，冲突要足。');
      await page.getByRole('button', { name: '开写' }).click();

      const card = page.locator('.ct-plan-pause');
      await expect(card).toBeVisible();
      await expect(card).toContainText('计划评审未过');

      const taskBtn = card.locator('.ct-plan-pause-task');
      await expect(taskBtn).toHaveCount(1);
      await expect(taskBtn).toHaveText('回任务书');
      // 旧的「回开工卡」按钮与重复按钮都不该再出现。
      await expect(card.locator('.ct-plan-pause-back')).toHaveCount(0);
      await expect(card.locator('.ct-plan-pause-actions button')).toHaveText([
        '改这一拍',
        '回任务书',
        '已知风险，仍按这版写',
        '放弃这次规划',
      ]);

      await expect(taskBtn).toBeEnabled();
      await taskBtn.click();
      const modal = page.locator('.ant-modal-content').last();
      await expect(modal.locator('.ant-modal-title')).toHaveText('本章任务书');
      await expect(modal.locator('.ct-task.is-embedded')).toBeVisible();
      await shot(page, `plan-pause-task-sheet-${vp.name}.png`);
    });
  });
}
