/**
 * 整章待定稿：拆段、类型、落块。
 *
 * 这些规则决定「作者点接受之后正文长什么样」，必须能在没有浏览器的情况下验：
 *   1. 段落形态（正文/对白/独白/分场）不被压平；
 *   2. 拒绝的段落不产生块，块数 = 接受数；
 *   3. 落块过程不改动传进来的旧块数组（撤销要靠它逐字还原）。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  splitDraftParagraphs,
  classifyParagraph,
  applyDraftToBlocks,
  toggleParagraph,
  setAllAccepted,
  draftStats,
} from '../src/components/Assistant/draftParagraphs.js';

const SAMPLE = [
  '雪落在库房外的青砖上，一层薄白。',
  '「谁在里头？」老吏的声音从门外传进来。',
  '（他没有退路，抄本还在袖中。）',
  '* * *',
  '天快亮时，他从屋顶翻了出去。',
].join('\n\n');

test('拆段：保留对白、独白与分场符的类型', () => {
  const paragraphs = splitDraftParagraphs(SAMPLE);
  assert.deepStrictEqual(
    paragraphs.map((item) => item.type),
    ['paragraph', 'dialogue', 'inner', 'scene_break', 'paragraph']
  );
  assert.strictEqual(paragraphs[1].text, '「谁在里头？」老吏的声音从门外传进来。');
  assert.strictEqual(paragraphs[3].text, '', '分场符没有正文');
  assert.ok(paragraphs.every((item) => item.accepted), '默认全部接受');
});

test('拆段：整段没有空行时按行拆，不把整章当成一段', () => {
  const paragraphs = splitDraftParagraphs('第一行。\n第二行。\n第三行。');
  assert.strictEqual(paragraphs.length, 3);
});

test('拆段：说话人前缀归到块字段，正文不重复名字', () => {
  const shape = classifyParagraph('杨平：我知道你昨晚去了县衙。');
  assert.strictEqual(shape.type, 'dialogue');
  assert.strictEqual(shape.speaker, '杨平');
  assert.strictEqual(shape.text, '我知道你昨晚去了县衙。');
});

test('拆段：空内容返回空数组，不制造空段', () => {
  assert.deepStrictEqual(splitDraftParagraphs('   \n\n '), []);
});

test('落块：只写被接受的段落，块数 = 接受数', () => {
  const draft = { paragraphs: splitDraftParagraphs(SAMPLE) };
  const result = applyDraftToBlocks([], draft, 'append', '');

  assert.strictEqual(result.accepted, 5);
  assert.strictEqual(result.blocks.length, 5);
  assert.deepStrictEqual(
    result.blocks.map((block) => block.type),
    ['paragraph', 'dialogue', 'inner', 'scene_break', 'paragraph']
  );
  // 字数 = 接受段落的非空白字符数，分场符为 0
  const expectedChars = result.blocks
    .map((block) => block.content.replace(/\s/g, '').length)
    .reduce((a, b) => a + b, 0);
  assert.strictEqual(result.chars, expectedChars);
  assert.strictEqual(result.insertedIds.length, 5);
});

test('落块：拒绝的段落既不产生块，也不进正文', () => {
  const draft = setAllAccepted({ paragraphs: splitDraftParagraphs(SAMPLE) }, false);
  const kept = toggleParagraph(toggleParagraph(draft, 'p1'), 'p2');
  const stats = draftStats(kept);
  assert.strictEqual(stats.accepted, 2);

  const result = applyDraftToBlocks([], kept, 'append', '');
  assert.strictEqual(result.blocks.length, 2);
  const joined = result.blocks.map((block) => block.content).join('');
  assert.ok(joined.includes('雪落在库房外的青砖上'));
  assert.ok(joined.includes('谁在里头'));
  assert.ok(!joined.includes('他没有退路'), '被拒绝的独白不能出现在正文里');
  assert.ok(!joined.includes('天快亮时'));
});

test('落块：全部拒绝时返回 null，不写空章', () => {
  const draft = setAllAccepted({ paragraphs: splitDraftParagraphs(SAMPLE) }, false);
  assert.strictEqual(applyDraftToBlocks([], draft, 'append', ''), null);
});

test('落块：空章的占位空段被清掉，块数 = 接受数', () => {
  const placeholder = [{ id: 'empty', type: 'paragraph', content: '' }];
  const draft = { paragraphs: splitDraftParagraphs(SAMPLE) };
  const result = applyDraftToBlocks(placeholder, draft, 'append', '');

  assert.strictEqual(result.blocks.length, 5);
  assert.ok(!result.blocks.some((block) => block.id === 'empty'), '占位空段不该留在正文里');
});

test('落块：追加到已有正文时不改动旧块（撤销快照才逐字可信）', () => {
  const existing = [
    { id: 'old-1', type: 'paragraph', content: '旧的正文。' },
    { id: 'old-2', type: 'dialogue', content: '「在。」', speaker: '杨平' },
  ];
  const snapshot = JSON.parse(JSON.stringify(existing));
  const draft = { paragraphs: splitDraftParagraphs('新写的一段。') };
  const result = applyDraftToBlocks(existing, draft, 'append', '');

  assert.strictEqual(result.blocks.length, 3);
  assert.deepStrictEqual(existing, snapshot, '旧块数组必须原样不动');
  assert.deepStrictEqual(result.blocks.slice(0, 2), snapshot);
  assert.strictEqual(result.blocks[2].content, '新写的一段。');
});

test('落块：第二次整章生成选覆盖时，旧正文整章替换', () => {
  const existing = [
    { id: 'old-1', type: 'paragraph', content: '旧的正文。' },
    { id: 'old-2', type: 'paragraph', content: '旧的第二段。' },
  ];
  const snapshot = JSON.parse(JSON.stringify(existing));
  const draft = { paragraphs: splitDraftParagraphs('重写的一段。\n\n重写的第二段。') };
  const result = applyDraftToBlocks(existing, draft, 'append', '', 'overwrite');

  assert.strictEqual(result.blocks.length, 2);
  assert.deepStrictEqual(existing, snapshot, '旧块数组必须原样不动，撤销才可信');
  assert.deepStrictEqual(
    result.blocks.map((block) => block.content),
    ['重写的一段。', '重写的第二段。']
  );
});

test('落块：续写模式保留旧正文，把新段接在后面', () => {
  const existing = [{ id: 'old-1', type: 'paragraph', content: '旧的正文。' }];
  const draft = { paragraphs: splitDraftParagraphs('接着写的一段。') };
  const result = applyDraftToBlocks(existing, draft, 'append', '', 'continue');

  assert.strictEqual(result.blocks.length, 2);
  assert.strictEqual(result.blocks[0].content, '旧的正文。');
  assert.strictEqual(result.blocks[1].content, '接着写的一段。');
});

test('落块：insert 按 target 定位到指定块之后', () => {
  const existing = [
    { id: 'a', type: 'paragraph', content: '一' },
    { id: 'b', type: 'paragraph', content: '二' },
  ];
  const result = applyDraftToBlocks(
    existing,
    { paragraphs: splitDraftParagraphs('插进来的。') },
    'insert',
    'a'
  );
  assert.deepStrictEqual(
    result.blocks.map((block) => block.content),
    ['一', '插进来的。', '二']
  );
});

test('落块：target 找不到时落到末尾，不丢内容', () => {
  const existing = [{ id: 'a', type: 'paragraph', content: '一' }];
  const result = applyDraftToBlocks(
    existing,
    { paragraphs: splitDraftParagraphs('补一段。') },
    'insert',
    '不存在的块'
  );
  assert.strictEqual(result.blocks[result.blocks.length - 1].content, '补一段。');
});

test('统计：接受段数与字数随勾选变化', () => {
  const draft = { paragraphs: splitDraftParagraphs(SAMPLE) };
  const before = draftStats(draft);
  const after = draftStats(toggleParagraph(draft, 'p1'));
  assert.strictEqual(after.accepted, before.accepted - 1);
  assert.ok(after.chars < before.chars);
  // 原对象不被修改：勾选返回新对象
  assert.strictEqual(draft.paragraphs[0].accepted, true);
});
