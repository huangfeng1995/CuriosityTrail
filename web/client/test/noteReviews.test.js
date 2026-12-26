/**
 * 拒绝 / 已解决 / 恢复为未处理的本地记录（服务端暂不支持这两个 verdict）。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  reviewKeyOf,
  readChapterReviews,
  writeChapterReview,
  clearChapterReview,
  restoreChapterReview,
} from '../src/components/Editor/noteReviews.js';

/** 内存版 localStorage：node 里没有浏览器存储。 */
function installStorage() {
  const box = new Map();
  globalThis.window = {
    localStorage: {
      getItem: (key) => (box.has(key) ? box.get(key) : null),
      setItem: (key, value) => box.set(key, String(value)),
      removeItem: (key) => box.delete(key),
    },
    dispatchEvent: () => true,
  };
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  return box;
}

installStorage();

test('稳定键：优先服务端消息 id，刷新前后不变', () => {
  assert.equal(reviewKeyOf({ messageId: 'a-1', serverMessageId: 'm1', id: 'f1' }), 'm1:f1');
  assert.equal(reviewKeyOf({ messageId: 'a-1', id: 'f1' }), 'a-1:f1');
  assert.equal(reviewKeyOf({ id: 'f1' }), '');
  assert.equal(reviewKeyOf({ messageId: 'm1' }), '');
});

test('拒绝后记在本地，可恢复为未处理', () => {
  writeChapterReview('c1', 'm1:f1', { status: 'rejected' });
  assert.equal(readChapterReviews('c1')['m1:f1'].status, 'rejected');

  restoreChapterReview('c1', 'm1:f1');
  assert.equal(readChapterReviews('c1')['m1:f1'].status, 'open');
  assert.equal(readChapterReviews('c1')['m1:f1'].reason, '');
});

test('按章隔离，清掉一条不影响别的章', () => {
  writeChapterReview('c1', 'm1:f1', { status: 'resolved' });
  writeChapterReview('c2', 'm9:f9', { status: 'rejected' });
  clearChapterReview('c1', 'm1:f1');
  assert.equal(readChapterReviews('c1')['m1:f1'], undefined);
  assert.equal(readChapterReviews('c2')['m9:f9'].status, 'rejected');
  assert.deepEqual(readChapterReviews(''), {});
});
