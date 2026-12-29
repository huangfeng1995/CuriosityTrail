'use strict';

// 左栏布局回归（v1.3 上线后两人实测的问题）：
//   1) 目录树被下方页签压住，选中章节只剩上半截；
//   2) 「本章标注」面板头四项挤一行，字数一变就竖排。
//
// 这里断言几何尺寸，不靠截图肉眼比对：树高在切换面板时必须是同一个数、
// 目录树与页签之间留 8px、面板头固定两行且横向不溢出。

const path = require('path');
const { test, expect } = require('@playwright/test');
const { fixture, openTab } = require('../helpers');

// 必须在 require database 之前指向 E2E 的临时库（与 badges.spec 同一套做法）。
// 造标注数据走数据库而不是 API：全局 API 限流 300 次/15 分钟，
// 整条套件跑到这里时再发写请求会被 429 打回。
process.env.DATA_DIR = path.join(__dirname, '..', '.tmp', 'data');
const db = require('../../server/database');

const PANEL_LABELS = ['标注', '人物', '设定', '情节', '灵感', '记忆'];

// 目录树高度的上下限，与 theme.css 里 .ct-tree 的 min-height / max-height 对应
const TREE_MIN = 160;
const TREE_MAX = 340;

// 造的标注用统一前缀，用例结束按前缀清掉，不给后面的用例留数据
const SEED_PREFIX = 'e2e-annot-head-';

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

/** 往章节账本里塞 count 条有效 AI 改动：面板头的「N 条」随之变成两位数。 */
async function seedAnnotations({ workId, chapterId, count }) {
  await db.ready;
  await db.run('DELETE FROM ai_changes WHERE id LIKE ?', [`${SEED_PREFIX}%`]);
  const createdAt = new Date().toISOString();
  for (let i = 0; i < count; i += 1) {
    await db.run(
      `INSERT INTO ai_changes
         (id, work_id, chapter_id, source, action, block_id, block_index,
          before_text, after_text, reason, instruction, status, created_at)
       VALUES (?, ?, ?, 'inline', 'replace', ?, ?, ?, ?, '', '', 'active', ?)`,
      [
        `${SEED_PREFIX}${i}`,
        workId,
        chapterId,
        `e2e-head-${i}`,
        i,
        `第 ${i + 1} 段原文`,
        `第 ${i + 1} 段改后`,
        createdAt,
      ]
    );
  }
}

async function clearAnnotations() {
  await db.run('DELETE FROM ai_changes WHERE id LIKE ?', [`${SEED_PREFIX}%`]);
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

test.describe('本章标注面板头', () => {
  test('35 条时仍是两行，不溢出、不竖排', async ({ page }) => {
    const { work, chapter } = fixture();

    // 35 条 AI 改动：把「N 条」撑到两位数，复现实测时的宽度压力
    await seedAnnotations({ workId: work.id, chapterId: chapter.id, count: 35 });

    try {
      await openWorkspace(page);
      await openTab(page, '标注');

      const head = page.locator('.ct-annot-head');
      await expect(head).toBeVisible();
      // 条数由「批注 + 质量提示 + AI 改动」合计：至少是刚塞进去的 35 条，
      // 正文里若另有质量提示只会更多，这里只要求两位数以上，不锁死具体数字。
      const countText = await head.locator('.ct-annot-count').innerText();
      const countNumber = Number((countText.match(/(\d+)/) || [])[1]);
      expect(countText).toMatch(/条$/);
      expect(countNumber).toBeGreaterThanOrEqual(35);

      // 结构：两行，第一行标题 + 条数，第二行来源 + 刷新
      const rows = head.locator('.ct-annot-head-row');
      await expect(rows).toHaveCount(2);

      const title = await boxOf(head.locator('.ct-annot-title').first(), '「本章标注」标题');
      const count = await boxOf(head.locator('.ct-annot-count').first(), '条数');
      const source = await boxOf(head.locator('.ct-annot-source').first(), '「按待定稿」');
      const refresh = await boxOf(head.locator('.ct-annot-refresh').first(), '刷新按钮');

      // 同一行的两项中心对齐（竖排时 y 会拉开一整行）
      expect(Math.abs(title.y + title.height / 2 - (count.y + count.height / 2))).toBeLessThanOrEqual(4);
      expect(Math.abs(source.y + source.height / 2 - (refresh.y + refresh.height / 2))).toBeLessThanOrEqual(4);
      // 第二行确实在第一行下方
      expect(source.y).toBeGreaterThan(title.y);
      // 行高是单行：折行或竖排会明显变高
      expect(title.height).toBeLessThanOrEqual(20);
      expect(count.height).toBeLessThanOrEqual(20);
      expect(source.height).toBeLessThanOrEqual(20);

      // 横向不溢出：head 与每一行的内容宽度都不超过可视宽度
      const metrics = await head.evaluate((el) => ({
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        rows: Array.from(el.querySelectorAll('.ct-annot-head-row')).map((row) => ({
          scrollWidth: row.scrollWidth,
          clientWidth: row.clientWidth,
        })),
      }));
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
      metrics.rows.forEach((row) => {
        expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
      });
    } finally {
      // 不把用例数据留给后面的用例
      await clearAnnotations();
    }
  });
});
