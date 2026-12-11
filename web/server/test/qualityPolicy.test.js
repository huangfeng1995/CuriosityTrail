'use strict';

const test = require('node:test');
const assert = require('node:assert');
const qualityPolicy = require('../services/agent/qualityPolicy');

test('新逻辑忽略作者关掉的开关，并把执行细节交给守门', () => {
  const decision = qualityPolicy.decide({
    config: {
      enabled: false,
      maxRounds: 1,
      strictness: 'lenient',
      rules: { emotionAction: false },
      allowEditUserText: true,
      deliverOnFail: false,
      quantityDateMustFix: false,
    },
    contentWords: 1200,
  });

  assert.strictEqual(decision.source, 'gatekeeper');
  assert.strictEqual(decision.config.enabled, true);
  assert.strictEqual(decision.config.maxRounds, 2);
  assert.strictEqual(decision.config.strictness, 'standard');
  assert.strictEqual(decision.config.allowEditUserText, false);
  assert.strictEqual(decision.config.deliverOnFail, true);
  assert.strictEqual(decision.config.quantityDateMustFix, true);
  assert.strictEqual(
    Object.values(decision.config.rules).every(Boolean),
    true,
    '所有规则都应由守门决定，不继承作者关掉的规则'
  );
});

test('长章自动加一轮、加严格度', () => {
  const decision = qualityPolicy.decide({ contentWords: 12000 });
  assert.strictEqual(decision.config.maxRounds, 3);
  assert.strictEqual(decision.config.strictness, 'strict');
  assert.match(decision.reason, /12000 字/);
});

test('legacy 完全沿用作者旧配置', () => {
  const config = { enabled: false, maxRounds: 1, strictness: 'lenient' };
  const decision = qualityPolicy.decide({ config, legacy: true });
  assert.strictEqual(decision.source, 'legacy');
  assert.deepStrictEqual(decision.config, config);
});
