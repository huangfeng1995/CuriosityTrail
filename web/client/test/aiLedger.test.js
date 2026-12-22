/**
 * AI 改动账本：纯逻辑。
 *
 * 账本要回答「哪一段变了、改前改后是什么、还能不能单独退回」，
 * 这几件事都在这里算：比对块、统计、定位锚点、时间显示。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  changesBetweenBlocks,
  ledgerSummary,
  anchorWords,
  formatChangeTime,
  sourceLabel,
  statusLabel,
} from '../src/components/Editor/aiLedger.js';

const BEFORE = [
  { id: 'b1', type: 'paragraph', content: '杨平推门进来。' },
  { id: 'b2', type: 'paragraph', content: '他把抄本藏进袖中。' },
  { id: 'b3', type: 'paragraph', content: '屋外传来马蹄声。' },
];

test('比对块：只有内容变了的段进账本', () => {
  const after = [
    { id: 'b1', type: 'paragraph', content: '杨平推门进来。' },
    { id: 'b2', type: 'paragraph', content: '他把抄本塞进袖中，指尖蹭到封皮。' },
    { id: 'b3', type: 'paragraph', content: '屋外传来马蹄声。' },
  ];
  const changes = changesBetweenBlocks(BEFORE, after);
  assert.strictEqual(changes.length, 1);
  assert.strictEqual(changes[0].blockId, 'b2');
  assert.strictEqual(changes[0].blockIndex, 1);
  assert.strictEqual(changes[0].before, '他把抄本藏进袖中。');
  assert.strictEqual(changes[0].after, '他把抄本塞进袖中，指尖蹭到封皮。');
  assert.strictEqual(changes[0].action, 'replace');
});

test('比对块：新插入的段记为 insert，改前为空', () => {
  const after = [...BEFORE, { id: 'new', type: 'paragraph', content: '门外的灯灭了。' }];
  const changes = changesBetweenBlocks(BEFORE, after);
  assert.strictEqual(changes.length, 1);
  assert.strictEqual(changes[0].action, 'insert');
  assert.strictEqual(changes[0].before, '');
  assert.strictEqual(changes[0].after, '门外的灯灭了。');
});

test('比对块：空章占位空段不记账，作者删段也不记账', () => {
  const before = [{ id: 'empty', type: 'paragraph', content: '' }, ...BEFORE];
  const after = [{ id: 'empty', type: 'paragraph', content: '' }, BEFORE[0]];
  assert.deepStrictEqual(changesBetweenBlocks(before, after), []);
});

test('统计：总数、可还原、已覆盖分开算', () => {
  const summary = ledgerSummary([
    { status: 'active', restorable: true },
    { status: 'active', restorable: true },
    { status: 'restored', restorable: false },
    { status: 'superseded', superseded: true, restorable: false },
    { status: 'rolled_back', restorable: false },
  ]);
  assert.strictEqual(summary.total, 5);
  assert.strictEqual(summary.restorable, 2);
  assert.strictEqual(summary.restored, 1);
  assert.strictEqual(summary.superseded, 1);
  assert.strictEqual(summary.rolledBack, 1);
  assert.strictEqual(summary.active, 2);
});

test('统计：空账本不报错', () => {
  assert.deepStrictEqual(ledgerSummary(null), {
    total: 0,
    active: 0,
    restored: 0,
    superseded: 0,
    rolledBack: 0,
    restorable: 0,
  });
});

test('定位锚点：取改后第一句的前 30 字', () => {
  const words = anchorWords({
    before: '旧句。',
    after: '他把抄本塞进袖中，指尖蹭到封皮。\n第二段不该被拿来当锚点',
  });
  assert.deepStrictEqual(words, ['他把抄本塞进袖中，指尖蹭到封皮。']);
});

test('定位锚点：改后被清空时退回改前', () => {
  assert.deepStrictEqual(anchorWords({ before: '门外的灯灭了。', after: '' }), [
    '门外的灯灭了。',
  ]);
});

test('文案：来源与状态说人话', () => {
  assert.strictEqual(sourceLabel('inline'), '行内改写');
  assert.strictEqual(sourceLabel('chapter'), '整章写入');
  assert.strictEqual(sourceLabel('quality'), '质量修订');
  assert.strictEqual(statusLabel('superseded'), '已被后续改动覆盖');
  assert.strictEqual(statusLabel('unknown'), '有效');
});

test('时间：按本地时区显示到分钟', () => {
  const local = new Date(2026, 11, 22, 9, 5);
  assert.strictEqual(formatChangeTime(local.toISOString()), '12-22 09:05');
  assert.strictEqual(formatChangeTime('not-a-date'), '');
});
