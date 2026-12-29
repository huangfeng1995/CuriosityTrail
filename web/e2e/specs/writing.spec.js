'use strict';

// 章节写作主流程：块编辑、字数统计、自动落库。

const { test, expect } = require('@playwright/test');
const { fixture, button } = require('../helpers');

test.describe('章节写作', () => {
  test.beforeEach(async ({ page }) => {
    const f = fixture();
    // 把全局 fixture 章节重置成单个段落块，保证用例互不影响。
    // 必须带正文：内联批注版本里，「只有空占位段」的章节在正文区不渲染任何块
    // （留给待定稿占位），空内容会得到 0 个 [data-block-id]。
    await page.request.put(`/api/chapters/${f.chapter.id}`, {
      data: { blocks: [{ id: 'blk-e2e', type: 'paragraph', content: '开头一句。' }] },
    });
    await page.goto(`/works/${f.work.id}`);
    await expect(page.locator('.ct-chapter-title')).toBeVisible();
    await expect(page.locator('[data-block-id]')).toHaveCount(1);
  });

  test('编辑器展示章节标题与正文块', async ({ page }) => {
    await expect(page.locator('.ct-chapter-title')).toHaveValue(fixture().chapter.title);
    await expect(page.locator('textarea[placeholder="正文…"]')).toBeVisible();
  });

  test('输入正文后字数更新并自动落库', async ({ page }) => {
    const f = fixture();
    await page.locator('textarea[placeholder="正文…"]').fill('他走进巷子。');
    await expect(page.getByText('6 字')).toBeVisible();

    // 防抖 800ms 落库，轮询 API 直到字数写回
    await expect(async () => {
      const res = await page.request.get(`/api/chapters/${f.chapter.id}`);
      const chapter = await res.json();
      expect(chapter.word_count).toBe(6);
    }).toPass({ timeout: 15000 });
  });

  test('添加内容块并删除', async ({ page }) => {
    await button(page, '添加内容块').click();
    await button(page, '对白').click();
    await expect(page.locator('[data-block-id]')).toHaveCount(2);
    await expect(page.locator('input[placeholder="说话人"]')).toBeVisible();

    await page.locator('button[title="删除"]').last().click();
    await expect(page.locator('[data-block-id]')).toHaveCount(1);
  });

  test('章节标题失焦后保存', async ({ page }) => {
    const title = page.locator('.ct-chapter-title');
    await title.fill('E2E 改过的标题');
    await title.blur();
    await expect(async () => {
      const res = await page.request.get(`/api/chapters/${fixture().chapter.id}`);
      const chapter = await res.json();
      expect(chapter.title).toBe('E2E 改过的标题');
    }).toPass({ timeout: 15000 });
  });

  test('整段转为对白块，一次撤销还原', async ({ page }) => {
    const text = page.locator('textarea[placeholder="正文…"]');
    await text.fill('第一句。第二句。第三句。');

    // 「标为对白」的选区工具条已下线：现在走块自带的类型菜单（正文 → 对白）。
    await page.locator('button[title="转为其他块类型"]').first().click();
    await page.locator('.ant-dropdown-menu-item:has-text("对白")').click();

    await expect(page.locator('input[placeholder="说话人"]')).toBeVisible();
    await expect(page.locator('textarea.ct-block-dialogue')).toHaveValue(
      '第一句。第二句。第三句。'
    );

    // 转类型只记一个撤销点：按一次就回到普通段落
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
    await expect(page.locator('input[placeholder="说话人"]')).toHaveCount(0);
    await expect(page.locator('textarea[placeholder="正文…"]')).toHaveValue(
      '第一句。第二句。第三句。'
    );
  });

  test('防抖窗口内切章，刚写的字不丢', async ({ page }) => {
    const f = fixture();
    // 章节名带时间戳：重试用例复用同一个库，固定名字会堆出重复行
    const otherTitle = `换章测试 ${Date.now()}`;
    const created = await page.request.post(`/api/works/${f.work.id}/chapters`, {
      data: { title: otherTitle },
    });
    expect(created.ok()).toBeTruthy();

    await page.goto(`/works/${f.work.id}`);
    await expect(page.locator('[data-block-id]')).toHaveCount(1);
    // 别的用例可能改过标题，现取当前章名，别用 fixture 里的旧值
    const firstTitle = await page.locator('.ct-chapter-title').inputValue();

    // 写完立刻切章：800ms 防抖还没触发，最容易被上一次实现整段丢掉
    await page.locator('textarea[placeholder="正文…"]').fill('换章前刚写的一句。');
    await page.locator('.ct-tree-label', { hasText: otherTitle }).first().click();
    await expect(page.locator('.ct-chapter-title')).toHaveValue(otherTitle);
    // 新章还没有块：确认确实切过去了，而不是停在旧章
    await expect(page.locator('[data-block-id]')).toHaveCount(0);

    // 切回来，内容必须还在
    await page.locator('.ct-tree-label', { hasText: firstTitle }).first().click();
    await expect(page.locator('textarea[placeholder="正文…"]')).toHaveValue('换章前刚写的一句。');
  });
});
