/**
 * 本地改句守卫：空、过短、过长、换行/多段、原样复读。
 * 短句同样适用，不再只看 ≥30 字的长段。
 */

import test from 'node:test';
import assert from 'node:assert';

import {
  assessLocalRewrite,
  normalizeEcho,
  LOCAL_MIN_RATIO,
  LOCAL_MAX_RATIO,
} from '../src/components/Editor/writebackGuard.js';

test('本地守卫：空内容拒绝', () => {
  const result = assessLocalRewrite('他推门出去。', '   ');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCAL_EMPTY');
});

test('本地守卫：短句也按 40% 下限判断', () => {
  const result = assessLocalRewrite('他慢慢地站了起来。', '他。');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCAL_SHRUNK');
  assert.ok(LOCAL_MIN_RATIO === 0.4);
});

test('本地守卫：超过 300% 拒绝（改句不该扩成一段）', () => {
  const before = '他起身。';
  const after = '他起身，抖了抖袖子，推开窗，屋外的风灌进来，雨声一下子近了，青砖上的水光晃得人睁不开眼。';
  const result = assessLocalRewrite(before, after);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCAL_EXPANDED');
  assert.ok(LOCAL_MAX_RATIO === 3);
});

test('本地守卫：含换行/多段拒绝', () => {
  const result = assessLocalRewrite('他推门出去。', '他推门出去。\n雨下大了。');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'LOCAL_MULTILINE');
});

test('本地守卫：归一化后与原句相同（复读）拒绝', () => {
  assert.equal(normalizeEcho('他，推门。'), normalizeEcho('他推门'));
  const same = assessLocalRewrite('他推门出去。', '他推门出去');
  assert.equal(same.ok, false);
  assert.equal(same.code, 'LOCAL_ECHO');

  const punctuationOnly = assessLocalRewrite('他推门出去。', '他推门，出去！');
  assert.equal(punctuationOnly.ok, false);
  assert.equal(punctuationOnly.code, 'LOCAL_ECHO');
});

test('本地守卫：正常改句放行', () => {
  const result = assessLocalRewrite('他慢慢地站了起来。', '他起身，扶住桌沿。');
  assert.deepEqual(result, { ok: true });
});
