/**
 * 资料员现场查：结果映射的单元测试。
 *
 * 守住三条：
 *   - 查不到的条目不能引用、不能当事实；
 *   - 有出处的引用块必须带来源，可推定的不冒充出处；
 *   - 存素材按可信档走素材库的机械约束。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  trustMeta,
  canUse,
  citationBlock,
  factConstraint,
  appendMustKeep,
  materialPayload,
  insertionIndex,
} from '../src/components/Assistant/researchItems.js';

const sourced = {
  id: 'r1',
  confidence: 'sourced',
  claim: '白桦树皮呈白色，纸质剥落',
  quote: '白桦树皮白色',
  sourceTitle: '中国植物志·白桦',
  sourceUrl: 'https://example.org/birch',
  materialId: '',
  basis: '',
};

const inferable = {
  id: 'r2',
  confidence: 'inferable',
  claim: '白桦常生长在北方山坡',
  quote: '',
  basis: '由「喜光耐寒」推定',
};

const missing = {
  id: 'r3',
  confidence: 'missing',
  claim: '白桦在唐代的种植记载',
  basis: '站内与外部都没有查到',
};

test('可信档文案', () => {
  assert.equal(trustMeta(sourced).label, '有出处');
  assert.equal(trustMeta(inferable).label, '可推定');
  assert.equal(trustMeta(missing).label, '查不到');
  assert.equal(trustMeta(null).label, '查不到');
});

test('查不到的条目不能引用，也不能当事实', () => {
  assert.equal(canUse(sourced), true);
  assert.equal(canUse(inferable), true);
  assert.equal(canUse(missing), false);
  assert.equal(citationBlock(missing), null);
  assert.equal(factConstraint(missing), '');
});

test('有出处的引用块正文带原文、来源单独存，导出能看到', () => {
  const block = citationBlock(sourced);
  assert.equal(block.type, 'citation');
  assert.equal(block.content, '「白桦树皮白色」');
  assert.match(block.source, /中国植物志/);
  assert.match(block.source, /https:\/\/example\.org\/birch/);
});

test('可推定的引用块不挂链接、不冒充出处', () => {
  const block = citationBlock(inferable);
  assert.equal(block.type, 'citation');
  assert.equal(block.content, '「白桦常生长在北方山坡」');
  assert.equal(block.source, '据上下文推定，没有现成出处');
  assert.ok(!block.source.includes('http'));
});

test('只取事实：写成约束，不写成引文', () => {
  const line = factConstraint(sourced);
  assert.match(line, /^事实：/);
  assert.match(line, /出处：中国植物志/);
  assert.ok(!line.includes('「'));
});

test('追加事实：重复的一句不写两遍', () => {
  const once = appendMustKeep('', '事实：白桦树皮白色');
  assert.equal(once, '事实：白桦树皮白色');
  assert.equal(appendMustKeep(once, '事实：白桦树皮白色'), once);
  assert.equal(appendMustKeep(once, '事实：白桦喜光'), '事实：白桦树皮白色；事实：白桦喜光');
});

test('存素材：有出处带 provenance，可推定不带，查不到写待补', () => {
  const a = materialPayload(sourced);
  assert.equal(a.confidence, 'sourced');
  assert.equal(a.provenance, '中国植物志·白桦');
  assert.equal(a.sourceUrl, 'https://example.org/birch');

  const b = materialPayload(inferable);
  assert.equal(b.confidence, 'inferable');
  assert.equal(b.provenance, '');

  const c = materialPayload(missing);
  assert.equal(c.confidence, 'missing');
  assert.equal(c.provenance, '');
  assert.match(c.body, /^待补：/);
});

test('引用块插在选中段之后，找不到就追加到章末', () => {
  const blocks = [
    { id: 'a', content: '一' },
    { id: 'b', content: '二' },
  ];
  assert.equal(insertionIndex(blocks, 'a'), 1);
  assert.equal(insertionIndex(blocks, 'b'), 2);
  assert.equal(insertionIndex(blocks, 'missing'), 2);
  assert.equal(insertionIndex(null, 'a'), 0);
});
