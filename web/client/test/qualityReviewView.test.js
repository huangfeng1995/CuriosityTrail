import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQualityView } from '../src/components/Assistant/qualityReviewView.js';

/**
 * 质量自检展示层测试。
 *
 * 后端给结构化结果，这里只验证翻译规则：显示与否、语气、标题、
 * 条目排序/截断，以及「已自动修改」与段号文案。
 */

test('没有自审结果或自审关闭时不显示', () => {
  assert.equal(buildQualityView(null).visible, false);
  assert.equal(buildQualityView(undefined).visible, false);
  assert.equal(buildQualityView({ enabled: false }).visible, false);
});

test('全部通过：语气 pass，标题含「通过」与检查项数', () => {
  const view = buildQualityView({
    enabled: true,
    passed: true,
    rules: [{ status: 'pass' }, { status: 'pass' }],
    findings: [],
    warnings: [],
  });

  assert.equal(view.visible, true);
  assert.equal(view.tone, 'pass');
  assert.match(view.headline, /通过/);
  assert.match(view.headline, /2 项/);
  assert.equal(view.detail, '');
  assert.deepEqual(view.items, []);
});

test('只有提醒：语气 warn，标题含「提醒」', () => {
  const view = buildQualityView({
    enabled: true,
    passed: true,
    rules: [{ status: 'warn' }],
    findings: [],
    warnings: [
      {
        ruleId: 'r1',
        ruleName: '规则甲',
        paragraphIndex: 1,
        evidence: '原句甲',
        suggestion: '改成动作',
      },
      {
        ruleId: 'r2',
        ruleName: '规则乙',
        paragraphIndex: 2,
        evidence: '原句乙',
        suggestion: '补一个物件',
      },
    ],
  });

  assert.equal(view.tone, 'warn');
  assert.match(view.headline, /提醒/);
  assert.match(view.headline, /2/);
  assert.equal(view.items.length, 2);
  assert.deepEqual(
    view.items.map((item) => item.severity),
    ['warn', 'warn']
  );
});

test('未达标：fail 在前 warn 在后，按段排序，最多 6 条，detail 提示另有', () => {
  const findings = [
    { ruleId: 'f5', ruleName: '未达标五', paragraphIndex: 5, evidence: 'e5', suggestion: 's', severity: 'block' },
    { ruleId: 'w9', ruleName: '提醒九', paragraphIndex: 9, evidence: 'e9', suggestion: 's', severity: 'warn' },
    { ruleId: 'f1', ruleName: '未达标一', paragraphIndex: 1, evidence: 'e1', suggestion: 's', severity: 'block' },
    { ruleId: 'w0', ruleName: '提醒零', paragraphIndex: 0, evidence: 'e0', suggestion: 's', severity: 'warn' },
    { ruleId: 'f3', ruleName: '未达标三', paragraphIndex: 3, evidence: 'e3', suggestion: 's', severity: 'block' },
    { ruleId: 'w4', ruleName: '提醒四', paragraphIndex: 4, evidence: 'e4', suggestion: 's', severity: 'warn' },
    { ruleId: 'w2', ruleName: '提醒二', paragraphIndex: 2, evidence: 'e2', suggestion: 's', severity: 'warn' },
    { ruleId: 'w6', ruleName: '提醒六', paragraphIndex: 6, evidence: 'e6', suggestion: 's', severity: 'warn' },
    { ruleId: 'w7', ruleName: '提醒七', paragraphIndex: 7, evidence: 'e7', suggestion: 's', severity: 'warn' },
  ];

  const view = buildQualityView({
    enabled: true,
    passed: false,
    rules: [],
    findings,
    warnings: [],
  });

  assert.equal(view.tone, 'fail');
  assert.match(view.headline, /未达标/);
  assert.equal(view.items.length, 6);

  // fail 在前：三段未达标按第 2/4/6 段升序
  assert.deepEqual(
    view.items.slice(0, 3).map((item) => item.severity),
    ['fail', 'fail', 'fail']
  );
  assert.deepEqual(
    view.items.slice(0, 3).map((item) => item.paragraphLabel),
    ['第 2 段', '第 4 段', '第 6 段']
  );

  // warn 在后：三段提醒按第 1/3/5 段升序
  assert.deepEqual(
    view.items.slice(3).map((item) => item.severity),
    ['warn', 'warn', 'warn']
  );
  assert.deepEqual(
    view.items.slice(3).map((item) => item.paragraphLabel),
    ['第 1 段', '第 3 段', '第 5 段']
  );

  assert.match(view.detail, /另有 3 处未展开/);
});

test('已自动修改的类数由 rules 里 fixed 状态统计', () => {
  const view = buildQualityView({
    enabled: true,
    passed: true,
    rules: [{ status: 'fixed' }, { status: 'fixed' }, { status: 'pass' }],
    findings: [],
    warnings: [],
  });

  assert.equal(view.appliedLabel, '已自动修改 2 类问题');
});

test('agent 的取舍说明原样透出，没有就不硬编', () => {
  const withNote = buildQualityView({
    enabled: true,
    passed: false,
    rules: [],
    findings: [],
    warnings: [],
    decision: {
      code: 'deliver_after_max_rounds',
      line: '改满 2 轮仍有 1 处未解决，已照常交付。',
    },
  });
  assert.equal(withNote.note, '改满 2 轮仍有 1 处未解决，已照常交付。');

  const withoutNote = buildQualityView({
    enabled: true,
    passed: true,
    rules: [],
    findings: [],
    warnings: [],
  });
  assert.equal(withoutNote.note, '');
});

test('非法段落下标不硬编段号：paragraphLabel 为空串', () => {
  const view = buildQualityView({
    enabled: true,
    passed: false,
    rules: [],
    findings: [
      { ruleId: 'a', ruleName: '负数', paragraphIndex: -1, evidence: 'x', suggestion: 'y', severity: 'block' },
      { ruleId: 'b', ruleName: '小数', paragraphIndex: 1.5, evidence: 'x', suggestion: 'y', severity: 'block' },
      { ruleId: 'c', ruleName: '字符串', paragraphIndex: '2', evidence: 'x', suggestion: 'y', severity: 'block' },
      { ruleId: 'd', ruleName: '缺失', evidence: 'x', suggestion: 'y', severity: 'block' },
      { ruleId: 'e', ruleName: '合法', paragraphIndex: 0, evidence: 'x', suggestion: 'y', severity: 'block' },
    ],
    warnings: [],
  });

  const byRule = Object.fromEntries(view.items.map((item) => [item.ruleName, item]));
  assert.equal(byRule['负数'].paragraphLabel, '');
  assert.equal(byRule['小数'].paragraphLabel, '');
  assert.equal(byRule['字符串'].paragraphLabel, '');
  assert.equal(byRule['缺失'].paragraphLabel, '');
  assert.equal(byRule['合法'].paragraphLabel, '第 1 段');
});
