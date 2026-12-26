/**
 * 正文批注单一数据源：合并视图、状态优先级、编号、请求构造、定位失败。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  buildMergedView,
  buildInlineNotes,
  buildNoteRequest,
  relocateNoteQuote,
  countOpenNotes,
} from '../src/components/Editor/inlineNotes.js';
import { createDraft } from '../src/components/Assistant/draftParagraphs.js';
import { reviewKeyOf } from '../src/components/Editor/noteReviews.js';

const BLOCKS = [
  { id: 'b1', type: 'paragraph', content: '他把窗关上，屋里安静下来。' },
  { id: 'b2', type: 'paragraph', content: '雨落在青砖上，一层薄白。' },
];

const STAGED = createDraft(
  ['风从门缝里钻进来。', '「谁在里头？」老吏的声音从门外传进来。'].join('\n\n')
);

function msg(id, findings, roleKey = 'critic') {
  return {
    id,
    role: 'assistant',
    roleKey,
    action: 'comment',
    findings,
  };
}

test('合并视图：append 把待定稿段落排在正文之后', () => {
  const view = buildMergedView(BLOCKS, STAGED, 'append', '');
  assert.deepEqual(
    view.items.map((item) => item.id),
    ['b1', 'b2', 'draft:p1', 'draft:p2']
  );
  assert.equal(view.items[2].synthetic, true);
  assert.equal(view.mergedBlocks.length, 4);
  assert.equal(view.mergedBlocks[2].id, 'draft:p1');
  assert.equal(view.mergedBlocks[2].content, '风从门缝里钻进来。');
});

test('合并视图：insert 复用 target 解析（先块 id，再 content.includes，最后末尾）', () => {
  assert.deepEqual(
    buildMergedView(BLOCKS, STAGED, 'insert', 'b1').items.map((item) => item.id),
    ['b1', 'draft:p1', 'draft:p2', 'b2']
  );
  assert.deepEqual(
    buildMergedView(BLOCKS, STAGED, 'insert', '屋里安静').items.map((item) => item.id),
    ['b1', 'draft:p1', 'draft:p2', 'b2']
  );
  assert.deepEqual(
    buildMergedView(BLOCKS, STAGED, 'insert', '找不到的落点').items.map((item) => item.id),
    ['b1', 'b2', 'draft:p1', 'draft:p2']
  );
});

test('合并视图：空占位段不留在正文里（与 applyDraftToBlocks 同一规则）', () => {
  const view = buildMergedView(
    [{ id: 'blank', type: 'paragraph', content: '   ' }],
    STAGED,
    'append',
    ''
  );
  assert.deepEqual(view.items.map((item) => item.id), ['draft:p1', 'draft:p2']);
});

test('合并视图：overwrite 待定稿在前，旧块标 archived 不消失', () => {
  const view = buildMergedView(BLOCKS, STAGED, 'append', '', 'overwrite');
  assert.deepEqual(
    view.items.map((item) => item.id),
    ['draft:p1', 'draft:p2', 'b1', 'b2']
  );
  assert.equal(view.items[2].archived, true);
  assert.equal(view.items[0].archived, false);
});

test('状态优先级：本地 note > payload.handled > review.ignored > locate', () => {
  const staged = {
    ...STAGED,
    notes: {
      'a1:f1:0': { status: 'accepted', beforeText: '他把窗关上', afterText: '他把窗推上' },
    },
  };
  const messages = [
    msg('a1', [
      {
        id: 'f1',
        blockId: 'b1',
        quote: '他把窗关上',
        text: '动作太轻。',
        suggestion: '改成「推上」。',
        handled: true,
      },
    ]),
  ];
  const model = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    staged,
    action: 'append',
    target: '',
  });
  assert.equal(model.notes[0].status, 'accepted');
  assert.equal(model.notes[0].marker, 0);
  assert.equal(model.notes[0].suggestion, '改成「推上」。');
  assert.equal(countOpenNotes(model), 0);
});

test('状态优先级：handled 压过 locate，ignored 进归档', () => {
  const messages = [
    msg('a1', [
      { id: 'f1', blockId: 'b1', quote: '他把窗关上', text: '已处理。', handled: true },
      {
        id: 'f2',
        blockId: 'b2',
        quote: '雨落在青砖上',
        text: '不要这条。',
        review: { verdict: 'ignored', reason: '故意留白' },
      },
    ]),
  ];
  const model = buildInlineNotes({ blocks: BLOCKS, messages });
  assert.deepEqual(
    model.notes.map((note) => note.status),
    ['handled', 'ignored']
  );
  assert.equal(model.archives.handled.length, 1);
  assert.equal(model.archives.ignored.length, 1);
});

test('编号只给 located 且未处理：stale / ignored 不占号', () => {
  const messages = [
    msg('a1', [
      { id: 'f1', blockId: 'b1', quote: '他把窗关上，屋里', text: '一。' },
      { id: 'f2', blockId: 'b1', quote: '屋里安静下来', text: '二。' },
      { id: 'f3', blockId: 'b2', quote: '对不上的一句原文', text: '三。' },
      {
        id: 'f4',
        blockId: 'b2',
        quote: '雨落在青砖上',
        text: '四。',
        review: { verdict: 'ignored', reason: '不改' },
      },
    ]),
  ];
  const model = buildInlineNotes({ blocks: BLOCKS, messages });
  const byId = Object.fromEntries(model.notes.map((note) => [note.id, note]));
  assert.equal(byId.f1.marker, 1);
  assert.equal(byId.f2.marker, 2);
  assert.equal(byId.f3.marker, 0);
  assert.equal(byId.f4.marker, 0);
  assert.equal(model.counts.open, 2);
});

test('待定稿段落上的意见只作质量提示：不占编号，也不是 inline 目标', () => {
  const messages = [
    msg('a1', [
      {
        id: 'f1',
        blockId: 'draft:p1',
        quote: '风从门缝里钻进来',
        text: '这一句太静。',
        suggestion: '加一点声音。',
      },
    ]),
  ];
  const model = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    staged: STAGED,
    action: 'append',
    target: '',
  });
  const note = model.notes[0];
  assert.equal(note.status, 'open');
  assert.equal(note.draftHint, true);
  assert.equal(note.blockId, 'draft:p1');
  assert.equal(note.paragraphIndex, 2);
  assert.equal(note.marker, 0);
  assert.ok(note.range.start >= 0);
  assert.equal(model.counts.open, 0);
  assert.equal(model.counts.draftHints, 1);
});

test('overwrite 下旧块批注进失效归档，不留在待办', () => {
  const messages = [
    msg('a1', [
      { id: 'f1', blockId: 'b1', quote: '他把窗关上', text: '旧块的批注。' },
    ]),
  ];
  const model = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    staged: STAGED,
    action: 'append',
    target: '',
    chapterMode: 'overwrite',
  });
  assert.equal(model.notes[0].status, 'stale');
  assert.equal(model.notes[0].reason, 'overwritten');
  assert.equal(model.notes[0].marker, 0);
  assert.equal(model.archives.stale.length, 1);
});

test('请求构造：只带真实块，selection 只传锚定原句，roleKey=editor，useMemory=false', () => {
  const item = { id: 'b1', type: 'paragraph', speaker: '', synthetic: false };
  const payload = buildNoteRequest({
    note: { text: '这一句太静。', suggestion: '加一点声音。' },
    item,
    blocks: [
      { id: 'b1', type: 'paragraph', content: '他把窗关上，屋里安静下来。' },
      { id: 'draft:p1', type: 'paragraph', content: '合成段落不该出现在请求里' },
    ],
    workId: 'w1',
    chapterId: 'c1',
    anchorText: '他把窗关上',
  });
  assert.equal(payload.action, 'rewrite');
  assert.equal(payload.selection, '他把窗关上');
  assert.equal(payload.blockId, 'b1');
  assert.equal(payload.roleKey, 'editor');
  assert.equal(payload.useMemory, false);
  assert.equal(payload.workId, 'w1');
  assert.equal(payload.chapterId, 'c1');
  assert.ok(payload.instruction.includes('这一句太静。'));
  assert.ok(payload.instruction.includes('加一点声音。'));
  // v2.1：待定稿段落不作为 inline 目标，请求体里不能出现合成 id。
  assert.ok(!JSON.stringify(payload).includes('draft:'));
});

test('请求构造：合成段落不作为目标，直接返回 null', () => {
  const payload = buildNoteRequest({
    note: { text: '这一句太静。' },
    item: { id: 'draft:p1', synthetic: true },
    blocks: BLOCKS,
    anchorText: '风从门缝里钻进来。',
  });
  assert.equal(payload, null);
});

test('拒绝 / 已解决：本地记录压过服务端 handled，可恢复为未处理', () => {
  const base = {
    id: 'f1',
    blockId: 'b1',
    quote: '他把窗关上',
    text: '动作太轻。',
  };
  const messages = [msg('a1', [{ ...base, handled: true }])];
  const key = reviewKeyOf({ messageId: 'a1', id: 'f1' });

  const rejected = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    localReviews: { [key]: { status: 'rejected' } },
  });
  assert.equal(rejected.notes[0].status, 'rejected');
  assert.equal(rejected.notes[0].marker, 0);
  assert.equal(rejected.archives.rejected.length, 1);

  const resolved = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    localReviews: { [key]: { status: 'resolved' } },
  });
  assert.equal(resolved.notes[0].status, 'resolved');
  assert.equal(resolved.archives.resolved.length, 1);

  // 恢复为未处理：本地 open 压过 payload.handled，回到待办并重新占编号。
  const restored = buildInlineNotes({
    blocks: BLOCKS,
    messages,
    localReviews: { [key]: { status: 'open' } },
  });
  assert.equal(restored.notes[0].status, 'open');
  assert.equal(restored.notes[0].marker, 1);
  assert.equal(restored.counts.open, 1);
});

test('接受后刷新：原句被替换，用 afterText 在同一块重定位，仍渲染且可撤销', () => {
  const messages = [
    msg('a1', [
      { id: 'f1', blockId: 'b1', quote: '他把窗关上，屋里安静', text: '动作太轻。' },
    ]),
  ];
  const key = reviewKeyOf({ messageId: 'a1', id: 'f1' });
  const localReviews = {
    [key]: {
      status: 'accepted',
      blockId: 'b1',
      paragraphId: 'b1',
      beforeText: '他把窗关上，屋里安静',
      afterText: '他把窗推上',
    },
  };
  const blocks = [{ id: 'b1', type: 'paragraph', content: '他把窗推上，屋里安静下来。' }];
  const model = buildInlineNotes({ blocks, messages, localReviews });
  const note = model.notes[0];
  assert.equal(note.status, 'accepted');
  assert.equal(note.blockId, 'b1');
  assert.equal(note.paragraphId, 'b1');
  assert.equal(note.revived, true);
  assert.equal(note.lost, false);
  assert.equal(note.afterText, '他把窗推上');
  assert.equal(note.range.start, 0);
  assert.equal(note.range.end, '他把窗推上'.length);
  assert.equal(model.archives.lost.length, 0);

  // 刷新 = 同一份输入重新算一次：定位结果必须稳定，不能时有时无。
  const again = buildInlineNotes({ blocks, messages, localReviews });
  assert.equal(again.notes[0].paragraphId, 'b1');
  assert.equal(again.notes[0].status, 'accepted');
});

test('afterText 也定位不到：不静默消失，进左栏已处理并提示 ⌘Z', () => {
  const messages = [
    msg('a1', [
      { id: 'f1', blockId: 'b1', quote: '他把窗关上，屋里安静', text: '动作太轻。' },
    ]),
  ];
  const key = reviewKeyOf({ messageId: 'a1', id: 'f1' });
  const localReviews = {
    [key]: {
      status: 'accepted',
      blockId: 'b1',
      beforeText: '他把窗关上，屋里安静',
      afterText: '他把窗推上',
    },
  };
  const blocks = [{ id: 'b1', type: 'paragraph', content: '这一段后来被手工重写了。' }];
  const model = buildInlineNotes({ blocks, messages, localReviews });
  const note = model.notes[0];
  assert.equal(note.status, 'accepted');
  assert.equal(note.lost, true);
  assert.equal(note.paragraphId, '');
  assert.match(note.lostHint, /⌘Z/);
  assert.equal(model.archives.lost.length, 1);
  assert.equal(model.archives.lost[0].noteId, note.noteId);
});

test('同一条意见既命中草稿提示又对真实块 stale：只归一个分类，计数不重复', () => {
  const messages = [
    msg('a1', [
      {
        id: 'f1',
        blockId: 'b1',
        quote: '风从门缝里钻进来',
        text: '这一句太静。',
      },
    ]),
  ];
  // 真实块里对不上（原本会判 stale），待定稿里有这句（判 located）。
  const blocks = [{ id: 'b1', type: 'paragraph', content: '他把窗关上，屋里安静下来。' }];
  const model = buildInlineNotes({
    blocks,
    messages,
    staged: STAGED,
    action: 'append',
    target: '',
  });

  assert.equal(model.notes.length, 1);
  assert.equal(model.notes[0].draftHint, true);
  assert.equal(model.notes[0].status, 'open');
  // 已作为草稿提示呈现，就不能再进「已失效」归档。
  assert.equal(model.archives.stale.length, 0);
  assert.equal(model.counts.total, 1);
  assert.equal(model.counts.draftHints, 1);
});

test('失败回未处理：failed 仍占编号，可原地重试', () => {
  const key = 'a1:f1:0';
  const staged = {
    ...STAGED,
    notes: { [key]: { status: 'failed', error: '正文里已经找不到这句原话' } },
  };
  const messages = [
    msg('a1', [
      {
        id: 'f1',
        blockId: 'b1',
        quote: '他把窗关上，屋里',
        text: '动作太轻。',
      },
    ]),
  ];
  const model = buildInlineNotes({ blocks: BLOCKS, messages, staged, action: 'append' });
  assert.equal(model.notes[0].status, 'failed');
  assert.equal(model.notes[0].marker, 1);
  assert.equal(model.notes[0].localNote.error, '正文里已经找不到这句原话');
  assert.equal(model.counts.open, 1);
});

test('定位：找不到 / 多处相同都失败；对话引文去掉「说话人：」后能定位', () => {
  assert.equal(relocateNoteQuote('他把窗关上。', '不存在').ok, false);
  assert.deepEqual(
    relocateNoteQuote('他走了。他走了。', '他走了。'),
    { ok: false, code: 'AMBIGUOUS' }
  );

  const hit = relocateNoteQuote('「谁在里头？」老吏的声音从门外传进来。', '老吏：「谁在里头？」', {
    type: 'dialogue',
    speaker: '老吏',
  });
  assert.equal(hit.ok, true);
  assert.equal(hit.anchorText, '「谁在里头？」');
});
