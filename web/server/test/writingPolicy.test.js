'use strict';

const test = require('node:test');
const assert = require('node:assert');
const writingPolicy = require('../services/agent/writingPolicy');
const { DEFAULT_CONFIG } = require('../services/agent/writingConfig');

test('情感/都市题材提高对白区间，并按目标字数安排单章', () => {
  const decision = writingPolicy.decide({
    config: { ...DEFAULT_CONFIG, chapterWords: 5047, dialogueRatioMin: 14.4, dialogueRatioMax: 27 },
    plan: { chapterWords: 5000 },
    genre: '都市情感',
  });
  assert.strictEqual(decision.source, 'planner');
  assert.strictEqual(decision.config.chapterWords, 5000);
  assert.strictEqual(decision.config.dialogueRatioMin, 18);
  assert.strictEqual(decision.config.dialogueRatioMax, 32);
  assert.ok(decision.config.paragraphMean > 80);
  assert.ok(decision.sceneTarget >= 4);
  assert.match(decision.reason, /约 4 场/);
});

test('历史/悬疑题材收窄对白区间', () => {
  const decision = writingPolicy.decide({ genre: '历史悬疑', plan: { chapterWords: 7000 } });
  assert.strictEqual(decision.config.dialogueRatioMin, 10);
  assert.strictEqual(decision.config.dialogueRatioMax, 22);
});

test('legacy 沿用作者原配置', () => {
  const config = { ...DEFAULT_CONFIG, chapterWords: 3333, dialogueRatioMin: 40, dialogueRatioMax: 55 };
  const decision = writingPolicy.decide({ config, legacy: true });
  assert.strictEqual(decision.source, 'legacy');
  assert.strictEqual(decision.config.chapterWords, 3333);
  assert.strictEqual(decision.config.dialogueRatioMin, 40);
});
