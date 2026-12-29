'use strict';

// 记忆剔除的 UI 用例。
//
// 只验界面与请求体：/api/ai/chat 的 SSE 由测试自己造，/api/memories* 全部 mock。
// 「下一轮是否真的不再引用」属于后端召回链路，不在这里冒充验收。

const { test, expect } = require('@playwright/test');
const { fixture, button } = require('../helpers');

const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');

const REFS = [
  {
    id: 'chapter:ch-e2e:0',
    sourceType: 'chapter',
    sourceId: 'ch-e2e',
    chunkNo: 0,
    contentHash: 'hash-chapter-1',
    label: '第 1 章·雨夜',
    preview: '雨夜的巷子很窄，两边的墙挤过来。',
    score: 0.9,
    messageId: '',
  },
  {
    id: 'conv_raw:m-e2e:1',
    sourceType: 'conv_raw',
    sourceId: 'm-e2e',
    chunkNo: 1,
    contentHash: 'hash-conv-2',
    label: '对话·原文',
    preview: '陈默说：别忘了那封信。',
    score: 0.8,
    messageId: 'm-e2e',
  },
];

function chatEvents(refs = REFS) {
  return [
    { type: 'memory', refs, degraded: false, code: '' },
    { type: 'token', content: '他推开门。' },
    {
      type: 'action',
      content: '他推开门。',
      action: 'append',
      target: '',
      reason: '',
      citations: [],
      findings: [],
      skills: [],
    },
    {
      type: 'done',
      conversationId: 'e2e-memory-conv',
      messageId: 'e2e-memory-msg',
      userMessageId: 'e2e-memory-user',
    },
  ];
}

async function openWorkspace(page) {
  const f = fixture();
  await page.request.put(`/api/chapters/${f.chapter.id}`, {
    data: { blocks: [{ id: 'blk-e2e', type: 'paragraph', content: '' }] },
  });
  await page.goto(`/works/${f.work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
}

async function ask(page) {
  await page.locator('textarea.ct-ai-textarea').fill('继续写一段');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(page.locator('.ct-action-card').last()).toBeVisible();
}

async function openMemorySidePanel(page) {
  await page.locator('.ct-panel-tab:has-text("记忆")').first().click();
  await expect(page.getByTestId('memory-chunks-list')).toBeVisible();
}

const NOTES = [
  { id: 'n1', text: 'E2E 记忆甲：冷峻白描', scope: 'general', status: 'active', source_label: '' },
  { id: 'n2', text: 'E2E 记忆乙：陈默怕水', scope: 'character', status: 'active', source_label: '人物卡·陈默' },
];

const CHUNKS = [
  {
    kind: 'chunk',
    id: 'chapter:ch1:0',
    ref: { sourceType: 'chapter', sourceId: 'ch1', chunkNo: 0, contentHash: 'h-ch1' },
    label: '第 1 章·雨夜',
    preview: '雨夜的巷子很窄。',
    status: 'indexed',
    excluded: false,
    exclusionId: '',
    orphan: false,
  },
  {
    kind: 'chunk',
    id: 'conv_raw:m1:0',
    ref: { sourceType: 'conv_raw', sourceId: 'm1', chunkNo: 0, contentHash: 'h-m1' },
    label: '对话·原文',
    preview: '陈默说：别忘了那封信。',
    status: 'indexed',
    excluded: false,
    exclusionId: '',
    orphan: false,
  },
];

/** 左栏公共 mock：台账两条，记忆块按「已剔除」状态动态返回。 */
async function mockLeftPanel(page, state) {
  await page.route(/\/api\/memories\?/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(state.notes),
    });
  });

  await page.route(/\/api\/memories\/chunks\?/, async (route) => {
    const includeExcluded = route.request().url().includes('includeExcluded=true');
    const items = CHUNKS.map((item) => {
      const isExcluded = item.ref.contentHash === state.excludedHash;
      return isExcluded && includeExcluded
        ? { ...item, excluded: true, exclusionId: 'excl-e2e-1' }
        : item;
    }).filter((item) => includeExcluded || item.ref.contentHash !== state.excludedHash);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, total: items.length, limit: 50, offset: 0, items }),
    });
  });
}

test('右栏剔除成功：条目立即消失、摘要与重新生成入口保留、请求体字段齐全', async ({
  page,
}) => {
  const captured = {};
  await page.route('**/api/ai/chat', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      body: sse(chatEvents()),
    });
  });
  await page.route(/\/api\/memories\/exclusions$/, async (route) => {
    captured.body = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, excluded: 1, already: 0, missing: 0, ids: ['excl-1'] }),
    });
  });
  await page.route(/\/api\/memories\/exclusions\/[^/]+$/, async (route) => {
    captured.undoUrl = route.request().url();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await openWorkspace(page);
  await ask(page);

  const panel = page.getByTestId('memory-panel');
  await expect(panel).toBeVisible();
  await panel.locator('.ct-memory-head').click();
  await expect(panel.getByTestId('memory-exclude')).toHaveCount(2);

  await panel.getByTestId('memory-exclude').first().click();

  await expect(panel.getByTestId('memory-exclude')).toHaveCount(1);
  await expect(panel.getByTestId('memory-excluded-summary')).toContainText('已剔除 1 条');
  await expect(panel.getByTestId('memory-regenerate')).toBeVisible();

  // 请求体按契约带全：作品、来源、块号、内容 hash、粒度
  expect(captured.body.workId).toBe(fixture().work.id);
  expect(captured.body.items).toHaveLength(1);
  expect(captured.body.items[0]).toMatchObject({
    sourceType: 'chapter',
    sourceId: 'ch-e2e',
    chunkNo: 0,
    contentHash: 'hash-chapter-1',
    scope: 'chunk',
  });

  // 成功 toast 支持撤销：条目放回、摘要消失
  await page.locator('.ant-message').getByRole('button', { name: '撤销' }).click();
  await expect(panel.getByTestId('memory-exclude')).toHaveCount(2);
  await expect(panel.getByTestId('memory-excluded-summary')).toHaveCount(0);
  expect(captured.undoUrl).toContain('/api/memories/exclusions/excl-1');
});

test('右栏剔除失败：中文提示可见、条目保留、重新生成仍可用', async ({ page }) => {
  await page.route('**/api/ai/chat', async (route) => {
    await route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
      body: sse(chatEvents()),
    });
  });
  await page.route(/\/api\/memories\/exclusions$/, async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: '剔除失败，请稍后重试', code: 'MEMORY_EXCLUDE_FAILED' }),
    });
  });

  await openWorkspace(page);
  await ask(page);

  const panel = page.getByTestId('memory-panel');
  await panel.locator('.ct-memory-head').click();
  await panel.getByTestId('memory-exclude').first().click();

  await expect(page.locator('.ant-message')).toContainText('剔除失败');
  await expect(panel.getByTestId('memory-exclude')).toHaveCount(2);
  await expect(panel.getByTestId('memory-regenerate')).toBeVisible();
});

test('左栏台账删除：确认框有摘要，POST 带正确 ids，列表刷新', async ({ page }) => {
  const state = { notes: NOTES.slice(), excludedHash: '' };
  const captured = {};
  await mockLeftPanel(page, state);
  await page.route(/\/api\/memories\/delete$/, async (route) => {
    captured.body = route.request().postDataJSON();
    state.notes = state.notes.filter((item) => !captured.body.ids.includes(item.id));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, removed: 1, missing: 0 }),
    });
  });

  await page.goto(`/works/${fixture().work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
  await openMemorySidePanel(page);

  const notes = page.getByTestId('memory-notes-list');
  await expect(notes.locator('.ct-card-item')).toHaveCount(2);
  await notes.locator('.ant-checkbox-input').first().check();
  await page.getByTestId('memory-delete-selected').click();

  const confirm = page.locator('.ant-modal-confirm').last();
  await expect(confirm).toContainText('删除选中的 1 条记忆');
  await expect(confirm).toContainText('E2E 记忆甲');
  await button(confirm, '删除').click();

  await expect(notes.locator('.ct-card-item')).toHaveCount(1);
  expect(captured.body.ids).toEqual(['n1']);
});

test('左栏记忆块：勾选剔除后条目消失，「已剔除」筛选可撤销', async ({ page }) => {
  const state = { notes: NOTES.slice(), excludedHash: '' };
  const captured = { exclude: null, undoUrls: [] };
  await mockLeftPanel(page, state);
  await page.route(/\/api\/memories\/exclusions$/, async (route) => {
    captured.exclude = route.request().postDataJSON();
    state.excludedHash = captured.exclude.items[0].contentHash;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, excluded: 1, already: 0, missing: 0, ids: ['excl-e2e-1'] }),
    });
  });
  await page.route(/\/api\/memories\/exclusions\/[^/]+$/, async (route) => {
    captured.undoUrls.push(route.request().url());
    state.excludedHash = '';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.goto(`/works/${fixture().work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
  await openMemorySidePanel(page);

  const chunks = page.getByTestId('memory-chunks-list');
  await expect(chunks.getByTestId('memory-chunk-select')).toHaveCount(2);

  await chunks.getByTestId('memory-chunk-select').first().check();
  await page.getByTestId('memory-exclude-selected').click();
  const confirm = page.locator('.ant-modal-confirm').last();
  await expect(confirm).toContainText('永久剔除选中的 1 个记忆块');
  await button(confirm, '剔除').click();

  await expect(chunks.getByTestId('memory-chunk-select')).toHaveCount(1);
  expect(captured.exclude.items[0]).toMatchObject({
    sourceType: 'chapter',
    sourceId: 'ch1',
    chunkNo: 0,
    contentHash: 'h-ch1',
    scope: 'chunk',
  });

  // 勾「已剔除」后能看到被剔除的条目，并可撤销
  await page.getByLabel('筛选已剔除的记忆块').check();
  await expect(chunks.getByTestId('memory-chunk-select')).toHaveCount(2);
  await expect(chunks.locator('.ct-badge', { hasText: '已剔除' })).toHaveCount(1);
  await chunks.getByTestId('memory-chunk-undo').click();

  await expect(chunks.locator('.ct-badge', { hasText: '已剔除' })).toHaveCount(0);
  expect(captured.undoUrls[0]).toContain('/api/memories/exclusions/excl-e2e-1');
});

test('批量删除失败：中文提示、列表不变、选中保留', async ({ page }) => {
  const state = { notes: NOTES.slice(), excludedHash: '' };
  await mockLeftPanel(page, state);
  await page.route(/\/api\/memories\/delete$/, async (route) => {
    await route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: '删除失败，请稍后重试', code: 'MEMORY_DELETE_FAILED' }),
    });
  });

  await page.goto(`/works/${fixture().work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
  await openMemorySidePanel(page);

  const notes = page.getByTestId('memory-notes-list');
  const first = notes.locator('.ant-checkbox-input').first();
  await first.check();
  await page.getByTestId('memory-delete-selected').click();
  await button(page.locator('.ant-modal-confirm').last(), '删除').click();

  // 走的是面板的 catch 分支：必须命中 showError 的稳定定位点，而不是静默失败。
  await expect(page.getByTestId('memory-error')).toContainText('删除失败');
  await expect(page.locator('.ant-message')).toContainText('删除失败');
  await expect(notes.locator('.ct-card-item')).toHaveCount(2);
  await expect(first).toBeChecked();
});

test('AI 建议：默认 0 勾选，确认只提交勾选的 1 条', async ({ page }) => {
  const state = { notes: NOTES.slice(), excludedHash: '' };
  const captured = {};
  await mockLeftPanel(page, state);
  await page.route(/\/api\/memories\/suggest-cleanup$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify([
        {
          kind: 'note',
          id: 'n1',
          text: 'E2E 记忆甲：冷峻白描',
          scope: 'general',
          reason: '来源已删除',
          confidence: 'high',
        },
        {
          kind: 'note',
          id: 'n2',
          text: 'E2E 记忆乙：陈默怕水',
          scope: 'character',
          reason: '完全重复',
          confidence: 'medium',
        },
      ]),
    });
  });
  await page.route(/\/api\/memories\/delete$/, async (route) => {
    captured.body = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, removed: 1, missing: 0 }),
    });
  });

  await page.goto(`/works/${fixture().work.id}`);
  await expect(page.locator('.ant-input-borderless')).toBeVisible();
  await openMemorySidePanel(page);

  await page.getByTestId('memory-suggest-open').click();
  const modal = page.locator('.ant-modal').last();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('memory-suggest-item')).toHaveCount(2);

  const boxes = modal.getByTestId('memory-suggest-item').locator('.ant-checkbox-input');
  await expect(boxes.nth(0)).not.toBeChecked();
  await expect(boxes.nth(1)).not.toBeChecked();
  await expect(modal.getByTestId('memory-suggest-confirm')).toBeDisabled();

  await boxes.nth(0).check();
  await modal.getByTestId('memory-suggest-confirm').click();

  expect(captured.body.ids).toEqual(['n1']);
});
