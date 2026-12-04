'use strict';

// 素材库：搜索、引用定位、focus 参数打开只读详情。

const { test, expect } = require('@playwright/test');
const { fixture, button } = require('../helpers');

test.describe('素材库', () => {
  test('搜索素材能命中正文片段', async ({ page }) => {
    const f = fixture();
    await page.goto('/materials');

    const search = page.getByPlaceholder('搜索素材标题、正文、标签');
    await search.fill('青石板');
    await search.press('Enter');
    await expect(page.getByText(f.material.title).first()).toBeVisible();

    const res = await page.request.get(`/api/materials/search?q=${encodeURIComponent('青石板')}`);
    expect(res.ok()).toBe(true);
    const body = await res.json();
    const list = Array.isArray(body) ? body : body.results || body.items || [];
    expect(list.some((m) => m.id === f.material.id)).toBe(true);
  });

  test('引用定位高亮命中原文片段', async ({ page }) => {
    const f = fixture();
    await page.goto(
      `/materials?focus=${f.material.id}&snippet=${encodeURIComponent(f.materialSnippet)}`
    );
    await expect(page.locator('.ant-drawer mark').first()).toContainText(f.materialSnippet);
  });

  test('focus 参数打开素材只读详情，可切换到编辑', async ({ page }) => {
    const f = fixture();
    const detailRes = await page.request.get(`/api/materials/${f.material.id}`);
    expect(detailRes.ok()).toBe(true);
    const material = await detailRes.json();

    await page.goto(`/materials?focus=${f.material.id}`);

    const modal = page.locator('.ant-modal-content').last();
    await expect(modal).toBeVisible();
    await expect(modal.getByText('素材详情', { exact: true })).toBeVisible();
    await expect(modal.locator('form')).toHaveCount(0);
    await expect(modal.locator('input, textarea')).toHaveCount(0);
    await expect(modal.locator('.ct-material-detail-body')).toContainText(material.body);

    await button(modal, '编辑').click();
    const editor = page.locator('.ant-modal-content').last();
    await expect(editor.getByText('编辑素材', { exact: true })).toBeVisible();
    await expect(editor.locator('form')).toBeVisible();
  });
});
