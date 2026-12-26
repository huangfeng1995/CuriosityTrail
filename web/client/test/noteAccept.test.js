/**
 * 句级「接受这一处」：请求体、失败/重试、落笔前重定位、撤销与同段串行。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  ACCEPT_ERROR_TEXT,
  ACCEPT_INSTRUCTION_TAIL,
  acceptErrorMessage,
  acceptingNoteId,
  friendlyErrorMessage,
  isBlockBusy,
  planNoteAccept,
  runNoteAccept,
} from '../src/components/Editor/noteAccept.js';
import { relocateNoteQuote } from '../src/components/Editor/inlineNotes.js';
import { composePreviewText } from '../src/components/Editor/notePreview.js';

const BLOCK_TEXT = '他把窗关上，屋里一下安静下来，只剩钟摆声。';
const BLOCKS = [
  { id: 'b1', type: 'paragraph', content: BLOCK_TEXT },
  { id: 'draft:p1', type: 'paragraph', content: '待定稿合成段落' },
];
const ITEM = { id: 'b1', paragraphId: 'b1', type: 'paragraph', speaker: '', synthetic: false };
const NOTE = {
  id: 'f1',
  messageId: 'm1',
  serverMessageId: 'm1',
  blockId: 'b1',
  quote: '他把窗关上',
  text: '动作太轻。',
  suggestion: '改成推上。',
  precision: 'quote',
};

function plan(overrides = {}) {
  return planNoteAccept({
    note: { ...NOTE, ...(overrides.note || {}) },
    item: overrides.item || ITEM,
    text: overrides.text === undefined ? BLOCK_TEXT : overrides.text,
    blocks: overrides.blocks || BLOCKS,
    workId: 'w1',
    chapterId: 'c1',
  });
}

test('请求体：selection 只含锚定原句，blockId 是真实块，绝不出现 draft:pN', () => {
  const result = plan();
  assert.equal(result.ok, true);
  assert.equal(result.request.action, 'rewrite');
  assert.equal(result.request.selection, '他把窗关上');
  assert.equal(result.request.blockId, 'b1');
  assert.equal(result.request.roleKey, 'editor');
  assert.equal(result.request.useMemory, false);
  assert.equal(result.request.workId, 'w1');
  assert.equal(result.request.chapterId, 'c1');
  assert.ok(result.request.instruction.includes('动作太轻。'));
  assert.ok(result.request.instruction.includes('改成推上。'));
  assert.ok(result.request.instruction.includes(ACCEPT_INSTRUCTION_TAIL));
  assert.deepEqual(
    result.request.blocks.map((block) => block.id),
    ['b1']
  );
  assert.ok(!JSON.stringify(result.request).includes('draft:'));
});

test('整段级批注不走「接受这一处」，合成段落直接拒绝', () => {
  assert.equal(plan({ note: { precision: 'block' } }).code, 'NOT_SENTENCE');
  assert.equal(
    planNoteAccept({
      note: NOTE,
      item: { id: 'draft:p1', paragraphId: 'draft:p1', synthetic: true },
      text: '风从门缝里钻进来。',
      blocks: BLOCKS,
    }).code,
    'DRAFT_TARGET'
  );
  assert.equal(plan({ note: { quote: '正文里没有这一句' } }).code, 'NOT_FOUND');
  assert.equal(plan({ text: '他走了。他走了。', note: { quote: '他走了。' } }).code, 'AMBIGUOUS');
});

test('成功：只替换锚定区间，正文其余文字逐字不变', async () => {
  const writes = [];
  const requests = [];
  let reads = 0;
  const result = await runNoteAccept({
    note: NOTE,
    item: ITEM,
    blocks: BLOCKS,
    workId: 'w1',
    chapterId: 'c1',
    getText: () => {
      reads += 1;
      return BLOCK_TEXT;
    },
    fetchFn: async (payload) => {
      requests.push(payload);
      return { ok: true, status: 200, data: { action: 'replace', content: '他把窗推上' } };
    },
    write: (payload) => writes.push(payload),
  });

  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(reads, 2, '规划时读一次，落笔前再读一次重新定位');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].nextText, '他把窗推上，屋里一下安静下来，只剩钟摆声。');
  assert.equal(writes[0].beforeText, '他把窗关上');
  assert.equal(writes[0].afterText, '他把窗推上');
});

test('失败：正文不动、给出人话错误；再点一次（重试）能成功', async () => {
  const writes = [];
  let attempt = 0;
  const fetchFn = async () => {
    attempt += 1;
    if (attempt === 1) {
      return { ok: false, status: 400, data: { code: 'INLINE_BLOCK_NOT_FOUND', error: 'x' } };
    }
    return { ok: true, status: 200, data: { action: 'replace', content: '他把窗推上' } };
  };
  const options = {
    note: NOTE,
    item: ITEM,
    blocks: BLOCKS,
    getText: () => BLOCK_TEXT,
    fetchFn,
    write: (payload) => writes.push(payload),
  };

  const failed = await runNoteAccept(options);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'INLINE_BLOCK_NOT_FOUND');
  assert.equal(failed.error, acceptErrorMessage('INLINE_BLOCK_NOT_FOUND'));
  assert.equal(writes.length, 0);

  const retried = await runNoteAccept(options);
  assert.equal(retried.ok, true);
  assert.equal(writes.length, 1);
});

test('守卫：复读/缩水不落笔', async () => {
  const cases = [
    { content: '他把窗关上', code: 'LOCAL_ECHO' },
    { content: '他', code: 'LOCAL_SHRUNK' },
    { content: '', code: 'EMPTY_RESULT' },
  ];
  for (const item of cases) {
    const writes = [];
    const result = await runNoteAccept({
      note: NOTE,
      item: ITEM,
      blocks: BLOCKS,
      getText: () => BLOCK_TEXT,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        data: { action: 'replace', content: item.content },
      }),
      write: (payload) => writes.push(payload),
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, item.code);
    assert.equal(writes.length, 0);
  }
});

test('落笔前重定位：请求期间原句被改掉就失败，不留半截替换', async () => {
  const writes = [];
  let reads = 0;
  const result = await runNoteAccept({
    note: NOTE,
    item: ITEM,
    blocks: BLOCKS,
    getText: () => {
      reads += 1;
      return reads === 1 ? BLOCK_TEXT : '屋里一下安静下来，只剩钟摆声。';
    },
    fetchFn: async () => ({
      ok: true,
      status: 200,
      data: { action: 'replace', content: '他把窗推上' },
    }),
    write: (payload) => writes.push(payload),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'NOT_FOUND');
  assert.equal(writes.length, 0);
});

test('撤销替换：用 afterText 重新定位，还原成原句', () => {
  const afterText = '他把窗推上';
  const changed = composePreviewText(
    BLOCK_TEXT,
    { start: 0, end: '他把窗关上'.length },
    afterText
  );
  const located = relocateNoteQuote(changed, afterText);
  assert.equal(located.ok, true);
  const restored = composePreviewText(changed, located.range, '他把窗关上');
  assert.equal(restored, BLOCK_TEXT);
});

test('同段串行：同一块在途时拒绝第二次，别的块不受影响', () => {
  const inFlight = { b1: { noteId: 'a1:f1:0', mode: 'accept' } };
  assert.equal(isBlockBusy(inFlight, 'b1'), true);
  assert.equal(isBlockBusy(inFlight, 'b2'), false);
  assert.equal(isBlockBusy({}, 'b1'), false);
});

test('loading 口径：接受这一处在途才算「正在改这一句」', () => {
  // 有值 = 按钮显示「正在改这一句…」且整章「写入正文」禁用。
  assert.equal(acceptingNoteId({ b1: { noteId: 'a1:f1:0', mode: 'accept' } }), 'a1:f1:0');
  // 预览请求不落笔，不应该挡住整章写入。
  assert.equal(acceptingNoteId({ b1: { noteId: 'a1:f1:0', mode: 'preview' } }), '');
  assert.equal(acceptingNoteId({}), '');
  assert.equal(acceptingNoteId(null), '');
});

test('错误文案全覆盖：每个码都是中文，英文原始错误不外泄', () => {
  for (const [code, text] of Object.entries(ACCEPT_ERROR_TEXT)) {
    assert.ok(/[\u4e00-\u9fa5]/.test(text), `${code} 应有中文提示`);
  }
  assert.equal(
    friendlyErrorMessage('AI_PROVIDER_ERROR'),
    '模型服务暂时不可用，请稍后重试'
  );
  assert.equal(friendlyErrorMessage('AI_TIMEOUT'), ACCEPT_ERROR_TEXT.AI_TIMEOUT);
  assert.equal(
    friendlyErrorMessage('SOMETHING_NEW', 'fetch failed'),
    ACCEPT_ERROR_TEXT.DEFAULT
  );
  assert.equal(friendlyErrorMessage('', 'upstream 502 Bad Gateway'), ACCEPT_ERROR_TEXT.DEFAULT);
  // 服务端已经给了中文，就沿用服务端那句，不再套模板。
  assert.equal(friendlyErrorMessage('SOMETHING_NEW', '服务端说了一句中文'), '服务端说了一句中文');
});

test('provider 失败：给中文提示、不落笔', async () => {
  const writes = [];
  const result = await runNoteAccept({
    note: NOTE,
    item: ITEM,
    blocks: BLOCKS,
    getText: () => BLOCK_TEXT,
    fetchFn: async () => ({
      ok: false,
      status: 500,
      data: { code: 'AI_PROVIDER_ERROR', error: 'fetch failed' },
    }),
    write: (payload) => writes.push(payload),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AI_PROVIDER_ERROR');
  assert.equal(result.error, '模型服务暂时不可用，请稍后重试');
  assert.equal(writes.length, 0);
});
