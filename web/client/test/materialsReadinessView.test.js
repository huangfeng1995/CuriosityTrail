import test from 'node:test';
import assert from 'node:assert/strict';

import {
  readinessBadge,
  buildReadinessView,
  prepareReceipt,
  CATEGORY_ORDER,
  STATUS_LABELS,
} from '../src/components/Editor/materialsReadinessView.js';

function report(overrides = {}) {
  return {
    ready: false,
    gapCount: 2,
    categories: [
      { key: 'motivation', label: '人物动机', status: 'gap', checked: 2, note: '', gaps: [
        { category: 'motivation', categoryLabel: '人物动机', what: '杨平还没有动机', why: '动机是空的', fix: 'agent' },
      ] },
      { key: 'setting', label: '设定事实', status: 'ready', checked: 3, note: '', gaps: [] },
      { key: 'foreshadow', label: '伏笔台账', status: 'gap', checked: 1, note: '', gaps: [
        { category: 'foreshadow', categoryLabel: '伏笔台账', what: '伏笔卡「弓」没写内容', why: '只有标题', fix: 'agent' },
      ] },
      { key: 'previous', label: '上一章结束状态', status: 'na', checked: 0, note: '这是第一章', gaps: [] },
    ],
    gaps: [
      { category: 'motivation', categoryLabel: '人物动机', what: '杨平还没有动机', why: '动机是空的', fix: 'agent' },
      { category: 'foreshadow', categoryLabel: '伏笔台账', what: '伏笔卡「弓」没写内容', why: '只有标题', fix: 'agent' },
    ],
    ...overrides,
  };
}

test('没有体检结果：徽标不显示任何字', () => {
  assert.deepEqual(readinessBadge(null), { text: '', tone: 'idle', title: '' });
  assert.deepEqual(readinessBadge({}), { text: '', tone: 'idle', title: '' });
});

test('有缺口：徽标只说缺几项，并在提示里点名缺的是哪几类', () => {
  const badge = readinessBadge(report());
  assert.equal(badge.tone, 'warn');
  assert.equal(badge.text, '本章素材缺 2 项');
  assert.match(badge.title, /人物动机/);
  assert.match(badge.title, /伏笔台账/);
  assert.doesNotMatch(badge.title, /设定事实/);
});

test('齐备：徽标说齐备，提示写明四类都齐', () => {
  const badge = readinessBadge(report({ ready: true, gapCount: 0, gaps: [] }));
  assert.equal(badge.tone, 'ok');
  assert.equal(badge.text, '本章素材齐备');
  assert.match(badge.title, /上一章结束状态/);
});

test('明细按固定顺序排四类，缺口按谁来补分组', () => {
  const view = buildReadinessView(report());
  assert.deepEqual(view.categories.map((item) => item.key), [...CATEGORY_ORDER]);
  assert.equal(view.gapCount, 2);
  assert.equal(view.agentCount, 2);
  assert.equal(view.authorCount, 0);
  assert.equal(view.categories[0].statusLabel, STATUS_LABELS.gap);
  assert.equal(view.categories[3].statusLabel, STATUS_LABELS.na);
  assert.equal(view.categories[3].note, '这是第一章');
});

test('需要作者补的缺口单独计数', () => {
  const base = report();
  base.categories[3] = {
    key: 'previous',
    label: '上一章结束状态',
    status: 'gap',
    checked: 1,
    note: '',
    gaps: [
      { category: 'previous', categoryLabel: '上一章结束状态', what: '上一章还没有正文', why: '接不上', fix: 'author' },
    ],
  };
  const view = buildReadinessView(base);
  assert.equal(view.authorCount, 1);
  assert.equal(view.categories[3].gaps[0].fixLabel, '需要你来补');
});

test('接口缺类或字段异常时不崩，按不适用兜底', () => {
  const view = buildReadinessView({ ready: false, categories: [{ key: 'motivation', label: '人物动机' }] });
  assert.equal(view.categories.length, 4);
  assert.equal(view.categories[0].status, 'na');
  assert.equal(view.categories[1].label, '');
  assert.deepEqual(view.categories[1].gaps, []);
  assert.equal(view.gapCount, 0);
});

test('已备好：徽标说清是 agent 备的，提示里写明可撤', () => {
  const base = report();
  const markPrepared = (item) => ({ ...item, prepared: true, preparedTitle: '杨平的动机' });
  const prepared = {
    ...base,
    ready: true,
    gapCount: 0,
    preparedCount: 2,
    gaps: base.gaps.map(markPrepared),
    categories: base.categories.map((category) => ({
      ...category,
      status: category.status === 'gap' ? 'prepared' : category.status,
      gaps: category.gaps.map(markPrepared),
    })),
  };
  const badge = readinessBadge(prepared);
  assert.equal(badge.tone, 'ok');
  assert.match(badge.text, /已备好/);
  assert.match(badge.text, /2 项由 agent 备好/);
  assert.match(badge.title, /可撤/);

  const view = buildReadinessView(prepared);
  assert.equal(view.preparedCount, 2);
  assert.equal(view.agentCount, 0, '已备好的不该再让 agent 跑一遍');
  assert.equal(view.categories[0].statusLabel, STATUS_LABELS.prepared);
});

test('补齐回执：成功、没缺口、失败三种语气都能说清', () => {
  const ok = prepareReceipt({
    ok: true,
    summary: '入库 2 条、合并 0 条',
    summaryGenerated: true,
    downgraded: 1,
    created: [
      { title: '杨平的动机', confidence: 'inferable' },
      { title: '弓的来历', confidence: 'missing' },
    ],
    merged: [],
    rejected: [{ title: '无关条目', reason: '不对应任何缺口' }],
  });
  assert.equal(ok.tone, 'success');
  assert.match(ok.title, /入库 2 条/);
  assert.ok(ok.lines.some((line) => /上一章摘要/.test(line)));
  assert.ok(ok.lines.some((line) => /查不到，已标待补/.test(line)));
  assert.ok(ok.lines.some((line) => /没采纳：无关条目/.test(line)));
  assert.ok(ok.lines.some((line) => /没做外部查证/.test(line)));

  const nothing = prepareReceipt({ ok: true, reason: 'nothing_to_do' });
  assert.equal(nothing.tone, 'info');
  assert.match(nothing.title, /没有 agent 能补的缺口/);

  const failed = prepareReceipt({ ok: false, reason: 'provider' });
  assert.equal(failed.tone, 'warning');
  assert.match(failed.title, /还没配置模型/);
  assert.deepEqual(failed.lines, []);

  assert.equal(prepareReceipt(null).tone, 'warning');
});

test('补齐回执：联网查证后，有出处的条目必须点明「待你确认」并给出确认入口', () => {
  const receipt = prepareReceipt({
    ok: true,
    summary: '入库 2 条、合并 0 条；其中 1 条有出处，待你批量确认后才进写作检索',
    searchQueries: 2,
    searchHits: 5,
    downgraded: 1,
    pending: 1,
    created: [
      { title: '杨平的身份', confidence: 'sourced', status: 'pending' },
      { title: '杨平的动机', confidence: 'inferable', status: 'active' },
    ],
  });

  assert.equal(receipt.tone, 'success');
  assert.equal(receipt.pending, 1);
  assert.match(receipt.action, /确认这 1 条/);
  assert.ok(receipt.lines.some((line) => /联网查了 2 次，命中 5 条网页/.test(line)));
  assert.ok(receipt.lines.some((line) => /杨平的身份（有出处，待你确认/.test(line)));
  assert.ok(receipt.lines.some((line) => /还有 1 条等你确认/.test(line)));
  assert.ok(receipt.lines.some((line) => /出处对不上本次检索结果/.test(line)));
  assert.ok(!receipt.lines.some((line) => /没做外部查证/.test(line)));
});

test('补齐回执：没配联网检索时如实说明，不让作者以为查过资料', () => {
  const receipt = prepareReceipt({
    ok: true,
    summary: '入库 1 条、合并 0 条',
    searchUnavailable: true,
    searchQueries: 0,
    created: [{ title: '杨平的身份', confidence: 'inferable', status: 'active' }],
  });

  assert.equal(receipt.tone, 'success');
  assert.equal(receipt.pending, 0);
  assert.match(receipt.action, /逐条看、可撤/);
  assert.ok(receipt.lines.some((line) => /没配联网检索/.test(line)));
  assert.ok(!receipt.lines.some((line) => /联网查了/.test(line)));
});

test('已提回填建议的缺口：不再让 agent 重跑，明细里标出「等你确认」', () => {
  const base = report();
  const waiting = {
    ...base,
    gaps: base.gaps.map((item) => ({ ...item, pendingFill: true })),
    categories: base.categories.map((category) => ({
      ...category,
      gaps: category.gaps.map((item) => ({ ...item, pendingFill: true })),
    })),
  };

  const view = buildReadinessView(waiting);
  assert.equal(view.agentCount, 0, '已有待确认建议的缺口不该再让 agent 跑一遍');
  assert.equal(view.confirmCount, 2);
  assert.equal(view.categories[0].gaps[0].pendingFill, true);

  const badge = readinessBadge(waiting);
  assert.equal(badge.tone, 'warn');
  assert.equal(badge.text, '本章素材有 2 项等你确认');
  assert.match(badge.title, /确认/);
});

test('补齐回执：回填建议逐条点名，并说清确认前不会写进卡片', () => {
  const receipt = prepareReceipt({
    ok: true,
    summary: '已提 1 条回填建议，等你确认后才写进卡片',
    fills: [{ targetKind: 'character', title: '杨平', field: 'goal', value: '想查清旧案' }],
    fillsSkipped: [{ title: '弓的来历', reason: '这个字段已经有内容，不覆盖' }],
  });

  assert.equal(receipt.tone, 'success');
  assert.ok(receipt.lines.some((line) => /回填建议：人物卡「杨平」的动机/.test(line)));
  assert.ok(receipt.lines.some((line) => /确认后才写进去/.test(line)));
  assert.ok(receipt.lines.some((line) => /没提回填建议：弓的来历/.test(line)));
});
