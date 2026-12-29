'use strict';

// 左栏布局回归（v1.3 上线后两人实测的问题）：
//   1) 目录树被下方页签压住，选中章节只剩上半截。
//
// 这里断言几何尺寸，不靠截图肉眼比对：树高在切换面板时必须是同一个数、
// 目录树与页签之间留 8px。v1.5 起「标注」面板已移除，面板一共 5 个。

const { test, expect } = require('@playwright/test');
const { fixture, openTab } = require('../helpers');

const PANEL_LABELS = ['人物', '设定', '情节', '灵感', '记忆'];

// 目录树高度的上下限，与 theme.css 里 .ct-tree 的 min-height / max-height 对应
const TREE_MIN = 160;
const TREE_MAX = 340;

const VIEWPORTS = [
  { name: '1440×900', width: 1440, height: 900 },
  { name: '1080×1920', width: 1080, height: 1920 },
];

async function openWorkspace(page) {
  await page.goto(`/works/${fixture().work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
}

/** 取元素盒子；元素不存在时给出可读的失败信息，而不是 null 上做算术。 */
async function boxOf(locator, label) {
  const box = await locator.boundingBox();
  expect(box, `${label} 没有渲染出来`).toBeTruthy();
  return box;
}

for (const vp of VIEWPORTS) {
  test.describe(`左栏目录树 @${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test.beforeEach(async ({ page }) => {
      await openWorkspace(page);
      // 明确选中一章，避免依赖「自动打开第一章」的时序
      await page.locator('.ct-tree-label', { hasText: fixture().chapter.title }).first().click();
    });

    test('树高不随下方面板变化，且落在 160–340px', async ({ page }) => {
      const tree = page.locator('.ct-tree');
      const heights = [];

      for (const label of PANEL_LABELS) {
        await openTab(page, label);
        const box = await boxOf(tree, `面板「${label}」下的目录树`);
        heights.push(box.height);
      }

      // 每个面板下都是同一个高度：面板内容多少不许压缩目录树
      heights.forEach((height, index) => {
        expect(
          Math.abs(height - heights[0]),
          `面板「${PANEL_LABELS[index]}」下树高 ${height}，与「${PANEL_LABELS[0]}」下的 ${heights[0]} 不一致`
        ).toBeLessThanOrEqual(1);
      });
      expect(heights[0]).toBeGreaterThanOrEqual(TREE_MIN - 0.5);
      expect(heights[0]).toBeLessThanOrEqual(TREE_MAX + 0.5);
    });

    test('选中章节整行可见，新建章节不被裁，页签留 8px', async ({ page }) => {
      const tree = await boxOf(page.locator('.ct-tree'), '目录树');
      const active = await boxOf(
        page.locator('.ct-tree-children .ct-tree-row.is-active').first(),
        '选中的章节行'
      );
      const add = await boxOf(page.locator('.ct-tree-add').first(), '新建章节按钮');
      const nav = await boxOf(page.locator('.ct-panel-nav'), '页签栏');

      // 选中行整行落在树的可见区里，不再只剩上半截
      expect(active.y).toBeGreaterThanOrEqual(tree.y - 0.5);
      expect(active.y + active.height).toBeLessThanOrEqual(tree.y + tree.height + 0.5);

      // 「新建章节」也要看得见（1080×1920 下曾被裁掉）
      expect(add.y + add.height).toBeLessThanOrEqual(tree.y + tree.height + 0.5);

      // 目录树与页签之间留 8px 空白，中间那道分隔线占 1px
      const gap = nav.y - (tree.y + tree.height);
      expect(gap).toBeGreaterThanOrEqual(8);
      expect(gap).toBeLessThanOrEqual(10);
    });
  });
}
