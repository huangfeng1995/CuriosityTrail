/**
 * 待定稿持久化契约：notes / version / chapterMode 与老草稿降级。
 *
 * 刷新后回放不能把 overwrite 当 append 落笔，也不能因为老 staged 缺
 * notes 字段而抛错。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  DRAFT_SCHEMA_VERSION,
  createDraft,
  normalizeStaged,
  setStagedNote,
  clearStagedNote,
  setStagedParagraphText,
  stagedParagraphText,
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

test('setStagedNote / clearStagedNote：只改本地状态，不改原对象', () => {
  const draft = createDraft(TEXT);
  const marked = setStagedNote(draft, 'a1:f1:0', { status: 'accepted', afterText: '改后' });
  assert.equal(marked.notes['a1:f1:0'].status, 'accepted');
  assert.deepEqual(draft.notes, {});

  const cleared = clearStagedNote(marked, 'a1:f1:0');
  assert.deepEqual(cleared.notes, {});
});

test('setStagedParagraphText：手动编辑原语保留其它字段', () => {
  const draft = setStagedNote(createDraft(TEXT), 'n1', { status: 'failed' });
  const next = setStagedParagraphText(draft, 'p1', '风停了。');
  assert.equal(stagedParagraphText(next, 'p1'), '风停了。');
  assert.equal(stagedParagraphText(draft, 'p1'), '风从门缝里钻进来。');
  assert.equal(next.notes.n1.status, 'failed');
  assert.equal(next.version, draft.version);
  assert.equal(stagedParagraphText(next, '不存在'), null);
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
