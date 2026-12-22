/**
 * 待定稿全屏预览：统计口径与按钮文案。
 *
 * 全屏底部写「写入 N 段」、右侧写「取消 X 段」，
 * 这两个数字必须和真正落块的段落数一致，否则作者会以为少了内容。
 */

import test from 'node:test';
import assert from 'node:assert';

import { splitDraftParagraphs, toggleParagraph, applyDraftToBlocks } from '../src/components/Assistant/draftParagraphs.js';
import { previewSummary, writeLabel } from '../src/components/Assistant/draftPreview.js';

const SAMPLE = [
  '雪落在库房外的青砖上，一层薄白。',
  '「谁在里头？」老吏的声音从门外传进来。',
  '（他没有退路，抄本还在袖中。）',
  '* * *',
  '天快亮时，他从屋顶翻了出去。',
].join('\n\n');

test('全屏统计：默认全选时接受段数等于总段数', () => {
  const summary = previewSummary({ paragraphs: splitDraftParagraphs(SAMPLE) });
  assert.strictEqual(summary.total, 5);
  assert.strictEqual(summary.accepted, 5);
  assert.strictEqual(summary.rejected, 0);
  assert.ok(summary.chars > 0);
});

test('全屏统计：取消两段后接受数、取消数与按钮文案同步', () => {
  const draft = { paragraphs: splitDraftParagraphs(SAMPLE) };
  const picked = toggleParagraph(toggleParagraph(draft, 'p2'), 'p4');
  const summary = previewSummary(picked);

  assert.strictEqual(summary.accepted, 3);
  assert.strictEqual(summary.rejected, 2);
  assert.strictEqual(writeLabel(summary), '写入 3 段');

  // 数字必须和真正落块的段落数一致：全屏说 3 段，正文就只多 3 段。
  const result = applyDraftToBlocks([], picked, 'append', '');
  assert.strictEqual(result.blocks.length, summary.accepted);
  assert.ok(!result.blocks.some((block) => block.content.includes('谁在里头')));
  assert.ok(!result.blocks.some((block) => block.type === 'scene_break'));
});

test('全屏统计：一段都没勾时不显示「写入 0 段」', () => {
  const draft = {
    paragraphs: splitDraftParagraphs(SAMPLE).map((item) => ({ ...item, accepted: false })),
  };
  const summary = previewSummary(draft);
  assert.strictEqual(summary.accepted, 0);
  assert.strictEqual(writeLabel(summary), '至少勾选一段');
});

test('全屏统计：空待定稿不报错', () => {
  const summary = previewSummary(null);
  assert.deepStrictEqual(summary, { total: 0, accepted: 0, rejected: 0, chars: 0 });
});
