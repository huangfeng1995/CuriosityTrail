'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { chooseDimensions } = require('../services/agent/inspirationPolicy');

test('有伏笔线索时优先选回收/冲突方向', () => {
  const dimensions = chooseDimensions({
    chapter: { outline: '回收上一章的伏笔；两人发生对峙；结尾留下秘密。' },
  });
  assert.strictEqual(dimensions.length, 3);
  assert.ok(dimensions.includes('payoff'));
  assert.ok(dimensions.includes('conflict'));
});

test('没有资料时也有稳定的 3 个方向', () => {
  const dimensions = chooseDimensions({});
  assert.deepStrictEqual(dimensions, ['motivation', 'conflict', 'suspense']);
});
