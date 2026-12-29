/**
 * 整章落笔契约：version / chapterMode 与老草稿降级。
 *
 * 生成完直接写入正文之后，待定稿不再可编辑；这里只锁「写进正文」这一步的
 * 口径：老数据缺 notes/version 不能抛错，overwrite 不能退化成 append。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  DRAFT_SCHEMA_VERSION,
  createDraft,
  normalizeStaged,
  applyDraftToBlocks,
} from '../src/components/Assistant/draftParagraphs.js';
import { planDraftPlacement } from '../src/components/Editor/draftPlacement.js';

const TEXT = ['风从门缝里钻进来。', '雨落在青砖上，一层薄白。'].join('\n\n');

test('createDraft：初始化 notes 与 version（可带 chapterMode）', () => {
  const draft = createDraft(TEXT, { chapterMode: 'overwrite' });
  assert.deepEqual(draft.notes, {});
  assert.equal(draft.version, DRAFT_SCHEMA_VERSION);
  assert.equal(draft.chapterMode, 'overwrite');
  assert.equal(draft.paragraphs.length, 2);
});

test('normalizeStaged：旧草稿缺 notes/version 时降级补齐', () => {
  const legacy = { paragraphs: [{ id: 'p1', type: 'paragraph', text: '旧草稿。', accepted: true }] };
  const normalized = normalizeStaged(legacy);
  assert.deepEqual(normalized.notes, {});
  assert.equal(normalized.version, DRAFT_SCHEMA_VERSION);
  assert.equal(normalized.paragraphs.length, 1);

  assert.equal(normalizeStaged(null), null);
  assert.equal(normalizeStaged({ paragraphs: null }), null);
});

test('chapterMode 随 staged 保留：overwrite 不会退化成 append', () => {
  const draft = createDraft(TEXT, { chapterMode: 'overwrite' });
  const persisted = JSON.parse(JSON.stringify(normalizeStaged(draft)));
  assert.equal(persisted.chapterMode, 'overwrite');

  const oldBlocks = [{ id: 'b1', type: 'paragraph', content: '旧正文。' }];
  const result = applyDraftToBlocks(
    oldBlocks,
    persisted,
    'append',
    '',
    persisted.chapterMode
  );
  assert.equal(result.blocks.length, 2);
  assert.ok(!result.blocks.some((block) => block.content === '旧正文。'));

  // 预览落位与真正落笔的顺序一致：待定稿在前。
  const plan = planDraftPlacement(oldBlocks, 'append', '', persisted.chapterMode);
  assert.equal(plan.overwrite, true);
  assert.deepEqual(plan.base, []);
});

test('落笔：写入不改动传进来的旧块数组（撤销快照逐字可信）', () => {
  const oldBlocks = [
    { id: 'b1', type: 'paragraph', content: '旧的正文。' },
    { id: 'b2', type: 'paragraph', content: '旧的第二段。' },
  ];
  const snapshot = JSON.parse(JSON.stringify(oldBlocks));
  const result = applyDraftToBlocks(oldBlocks, createDraft(TEXT), 'append', '');
  assert.deepEqual(oldBlocks, snapshot);
  assert.equal(result.blocks.length, 4);
});
