/**
 * 按批注重写：只出预览、采用才落笔，采用一次 = 一个撤销步。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  PREVIEW_KIND,
  adoptPreview,
  assessPreview,
  composePreviewText,
  planNotePreview,
} from '../src/components/Editor/notePreview.js';

const ITEM = { id: 'b1', paragraphId: 'b1', type: 'paragraph', speaker: '', synthetic: false };
const BLOCKS = [
  { id: 'b1', type: 'paragraph', content: '他把窗关上，屋里一下安静下来，只剩钟摆声。' },
  { id: 'draft:p1', type: 'paragraph', content: '合成段落' },
];

function plan(overrides = {}) {
  return planNotePreview({
    note: {
      id: 'f1',
      blockId: 'b1',
      quote: '他把窗关上',
      text: '动作太轻。',
      suggestion: '改成推上。',
      precision: 'quote',
      ...overrides.note,
    },
    item: overrides.item || ITEM,
    text: overrides.text === undefined ? BLOCKS[0].content : overrides.text,
    blocks: overrides.blocks || BLOCKS,
    workId: 'w1',
    chapterId: 'c1',
  });
}

test('句级预览：selection 只传锚定原句，blocks 只带真实块', () => {
  const result = plan();
  assert.equal(result.ok, true);
  assert.equal(result.kind, PREVIEW_KIND.SENTENCE);
  assert.equal(result.request.selection, '他把窗关上');
  assert.equal(result.request.blockId, 'b1');
  assert.equal(result.request.roleKey, 'editor');
  assert.equal(result.request.useMemory, false);
  assert.deepEqual(result.range, { start: 0, end: 5 });
  assert.ok(!JSON.stringify(result.request).includes('draft:'));
  assert.equal(result.blockText, BLOCKS[0].content);
});

test('整段级预览：selection 传整段，range 覆盖全段', () => {
  const result = plan({ note: { precision: 'block', quote: '' } });
  assert.equal(result.ok, true);
  assert.equal(result.kind, PREVIEW_KIND.BLOCK);
  assert.equal(result.request.selection, BLOCKS[0].content);
  assert.deepEqual(result.range, { start: 0, end: BLOCKS[0].content.length });
  assert.ok(result.request.instruction.includes('按批注重写这一段'));
});

test('待定稿段落不能当改写目标：合成块直接拒绝', () => {
  const result = planNotePreview({
    note: { quote: '风从门缝里钻进来', text: '太静。' },
    item: { id: 'draft:p1', paragraphId: 'draft:p1', synthetic: true },
    text: '风从门缝里钻进来。',
    blocks: BLOCKS,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DRAFT_TARGET');
  assert.equal(result.request, undefined);
});

test('定位失败与多处命中都不生成请求', () => {
  const missing = plan({ note: { quote: '正文里没有这一句' } });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'NOT_FOUND');

  const ambiguous = plan({
    text: '他走了。他走了。',
    note: { quote: '他走了。' },
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.code, 'AMBIGUOUS');
});

test('采用预览：把新句子放回整段，不碰其它文字', () => {
  const result = plan();
  const next = composePreviewText(result.blockText, result.range, '他把窗推上');
  assert.equal(next, '他把窗推上，屋里一下安静下来，只剩钟摆声。');
});

test('预览守卫：句级复读/缩水、整段缩水都挡住', () => {
  assert.equal(assessPreview(PREVIEW_KIND.SENTENCE, '他把窗关上', '他把窗关上').code, 'LOCAL_ECHO');
  assert.equal(assessPreview(PREVIEW_KIND.SENTENCE, '他把窗关上', '').code, 'LOCAL_EMPTY');
  assert.equal(
    assessPreview(
      PREVIEW_KIND.SENTENCE,
      '他把窗关上，屋里一下安静下来，只剩钟摆声。',
      '他关上窗。'
    ).code,
    'LOCAL_SHRUNK'
  );
  assert.equal(
    assessPreview(
      PREVIEW_KIND.BLOCK,
      '他把窗关上，屋里一下安静下来，只剩钟摆声，远处有人轻轻咳嗽了一声。',
      '他关上窗。'
    ).code,
    'SHRUNK'
  );
});

test('采用这版 = 一个撤销步：只替换一块，撤销一次就回到改前', () => {
  const preview = {
    noteId: 'a1:f1:0',
    reviewKey: 'a1:f1',
    blockId: 'b1',
    blockIndex: 0,
    blockText: BLOCKS[0].content,
    nextText: '他把窗推上，屋里一下安静下来，只剩钟摆声。',
    beforeText: '他把窗关上',
    afterText: '他把窗推上',
  };

  let blocks = [{ id: 'b1', type: 'paragraph', content: BLOCKS[0].content }];
  const past = [];
  const replaceBlockWithHistory = (id, patch) => {
    // 与 store 的 replaceBlockWithHistory 一致：先压一份改动前的快照，再替换。
    past.push(blocks);
    blocks = blocks.map((block) => (block.id === id ? { ...block, ...patch } : block));
  };
  const recorded = [];
  const recordAiChanges = (entry) => recorded.push(entry);

  const change = adoptPreview(preview, {
    replaceBlockWithHistory,
    recordAiChanges,
    chapterId: 'c1',
    blocks,
  });

  assert.equal(past.length, 1);
  assert.equal(blocks[0].content, preview.nextText);
  assert.equal(change.blockId, 'b1');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].changes.length, 1);
  assert.equal(recorded[0].changes[0].before, preview.blockText);
  assert.equal(recorded[0].changes[0].after, preview.nextText);

  // 一次撤销回到改前，栈就空了。
  blocks = past.pop();
  assert.equal(blocks[0].content, BLOCKS[0].content);
  assert.equal(past.length, 0);
});

test('没有预览内容时不落笔（刷新后预览消失，正文不受影响）', () => {
  let called = 0;
  const result = adoptPreview(
    { blockId: 'b1', blockText: '原文', nextText: '' },
    { replaceBlockWithHistory: () => { called += 1; } }
  );
  assert.equal(result, null);
  assert.equal(called, 0);
});
