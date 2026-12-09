/**
 * 自审意见反馈的展示与请求体（纯函数）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  feedbackLabel,
  buildFeedbackPayload,
  canMuteSingle,
  feedbackResultMessage,
} from '../src/components/Assistant/qualityFeedback.js';
import { buildQualityView } from '../src/components/Assistant/qualityReviewView.js';

test('反馈文案：有用 / 只免报这条 / 整类免报', () => {
  assert.match(feedbackLabel('useful'), /有用/);
  assert.match(feedbackLabel('irrelevant', 'finding'), /这条不再报/);
  assert.match(feedbackLabel('irrelevant', 'rule'), /这类.*不再报/);
});

test('请求体带上规则与稳定指纹；「有用」不会变成免报', () => {
  const item = {
    key: 'emotionAction::2::她感到伤心',
    ruleId: 'emotionAction',
    ruleName: '情绪由动作和物件承担',
    evidence: '她感到伤心',
  };

  const useful = buildFeedbackPayload({
    workId: 'w1',
    runId: 'r1',
    item,
    verdict: 'useful',
  });
  assert.equal(useful.workId, 'w1');
  assert.equal(useful.runId, 'r1');
  assert.equal(useful.findingKey, item.key);
  assert.equal(useful.scope, 'finding');

  const ruleMute = buildFeedbackPayload({
    workId: 'w1',
    item,
    verdict: 'irrelevant',
    scope: 'rule',
  });
  assert.equal(ruleMute.scope, 'rule');
  assert.equal(ruleMute.verdict, 'irrelevant');
});

test('没有指纹的旧意见不能「只免报这一条」，只能整类免报', () => {
  assert.equal(canMuteSingle({ key: 'r::0::x', ruleId: 'r' }), true);
  assert.equal(canMuteSingle({ key: '', ruleId: 'r' }), false);
  assert.equal(canMuteSingle(null), false);

  const failed = feedbackResultMessage(
    { error: '缺少稳定标识' },
    'irrelevant',
    'finding'
  );
  assert.match(failed, /稳定标识/);
});

test('质量视图保留 key 与 ruleId，反馈才能挂到具体意见上', () => {
  const view = buildQualityView({
    passed: false,
    rules: [{ id: 'emotionAction', status: 'fail' }],
    findings: [
      {
        key: 'emotionAction::2::她感到非常伤心。',
        ruleId: 'emotionAction',
        ruleName: '情绪由动作和物件承担',
        paragraphIndex: 2,
        evidence: '她感到非常伤心。',
        suggestion: '落到动作上。',
        severity: 'block',
      },
    ],
  });

  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].key, 'emotionAction::2::她感到非常伤心。');
  assert.equal(view.items[0].ruleId, 'emotionAction');
});
