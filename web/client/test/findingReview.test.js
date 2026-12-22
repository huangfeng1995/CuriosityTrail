/**
 * 审稿意见的硬伤/建议分层与忽略、申诉（纯函数）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SEVERITY_LABEL,
  REVIEW_LABEL,
  severityOf,
  severityLabel,
  defaultExpanded,
  reviewOf,
  isIgnored,
  isAppealed,
  validateReason,
  buildReviewPayload,
} from '../src/components/Assistant/findingReview.js';

test('没标 severity 的旧意见按建议处理', () => {
  assert.equal(severityOf({}), 'advice');
  assert.equal(severityOf({ severity: 'hard' }), 'hard');
  assert.equal(severityOf({ severity: 'weird' }), 'advice');
  assert.equal(severityLabel({ severity: 'hard' }), SEVERITY_LABEL.hard);
});

test('硬伤默认展开，建议默认折叠', () => {
  assert.equal(defaultExpanded({ severity: 'hard' }), true);
  assert.equal(defaultExpanded({ severity: 'advice' }), false);
  assert.equal(defaultExpanded({}), false);
});

test('忽略与申诉状态从 review 读取', () => {
  assert.equal(isIgnored({ review: { verdict: 'ignored' } }), true);
  assert.equal(isIgnored({ review: { verdict: 'appealed' } }), false);
  assert.equal(isAppealed({ review: { verdict: 'appealed' } }), true);
  assert.equal(reviewOf({}), null);
  assert.equal(reviewOf({ review: 'bad' }), null);
  assert.equal(REVIEW_LABEL.ignored, '已忽略');
});

test('忽略和申诉都必须写理由', () => {
  assert.match(validateReason('', 'ignored'), /为什么忽略/);
  assert.match(validateReason('   ', 'appealed'), /申诉理由/);
  assert.equal(validateReason('有意留白', 'ignored'), '');
  assert.match(validateReason('x'.repeat(1001), 'ignored'), /太长/);
});

test('提交体带上消息/意见 id 与章节，理由去掉首尾空白', () => {
  const payload = buildReviewPayload({
    messageId: 'm1',
    findingId: 'f1',
    verdict: 'ignored',
    reason: '  有意留白  ',
    chapterId: 'c1',
  });
  assert.deepEqual(payload, {
    messageId: 'm1',
    findingId: 'f1',
    verdict: 'ignored',
    reason: '有意留白',
    chapterId: 'c1',
    workId: '',
  });
});
