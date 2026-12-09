import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStoryChainView,
  validateStoryChain,
  SOURCE_LABELS,
} from '../src/components/Editor/storyChainView.js';

function payload(overrides = {}) {
  return {
    planId: 'p1',
    source: 'draft',
    reusable: true,
    plan: {
      beats: Array.from({ length: 4 }, (_, i) => ({
        id: `B${i + 1}`,
        type: '行动',
        goal: `第${i + 1}拍目标`,
        obstacle: `阻碍${i + 1}`,
        cost: `代价${i + 1}`,
        endHook: `悬念${i + 1}`,
        // 内部字段不应出现在编辑表单里
        targetChars: 1108,
        delta: { variable: '处境', from: 'a', to: 'b' },
      })),
    },
    ...overrides,
  };
}

test('没有事件链：hasPlan=false，不显示来源标签', () => {
  const view = buildStoryChainView({ plan: null });
  assert.equal(view.hasPlan, false);
  assert.deepEqual(view.beats, []);
  assert.equal(view.sourceLabel, '');
  assert.equal(view.stale, false);
});

test('AI 草稿：明确标「AI 拟的，可改」，只暴露四个作者字段', () => {
  const view = buildStoryChainView(payload());
  assert.equal(view.hasPlan, true);
  assert.equal(view.source, 'draft');
  assert.equal(view.sourceLabel, SOURCE_LABELS.draft);
  assert.match(view.sourceLabel, /AI 拟的/);
  assert.equal(view.beats.length, 4);
  assert.deepEqual(Object.keys(view.beats[0]).sort(), [
    'cost',
    'endHook',
    'goal',
    'id',
    'obstacle',
    'type',
  ]);
  assert.equal(view.summary, '第1拍目标 → 第2拍目标');
});

test('作者确认过的版本标「已确认」；过期计划标 stale', () => {
  const confirmed = buildStoryChainView(payload({ source: 'confirmed' }));
  assert.equal(confirmed.sourceLabel, '已确认');

  const stale = buildStoryChainView(payload({ reusable: false }));
  assert.equal(stale.stale, true);
  assert.equal(stale.reusable, false);
});

test('保存校验：4–8 拍且每拍有目标', () => {
  const beats = payload().plan.beats;
  assert.equal(validateStoryChain(beats), '');
  assert.match(validateStoryChain(beats.slice(0, 2)), /4–8 拍/);

  const emptyGoal = beats.map((beat) => ({ ...beat }));
  emptyGoal[2].goal = '   ';
  assert.match(validateStoryChain(emptyGoal), /第 3 拍/);

  assert.match(validateStoryChain([]), /4–8 拍/);
});
