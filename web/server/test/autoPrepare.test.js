'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { setupTempEnv } = require('./helpers');

const env = setupTempEnv();
const database = require('../database');
const { autoPrepare, agentGaps } = require('../services/materials/autoprepare');

test.before(async () => {
  await database.ready;
});

test.after(async () => {
  await database.close();
  env.cleanup();
});

test('只挑 agent 能补、且还没补的缺口', () => {
  const gaps = agentGaps({
    gaps: [
      { fix: 'agent', prepared: false, pendingFill: false },
      { fix: 'agent', prepared: true, pendingFill: false },
      { fix: 'agent', prepared: false, pendingFill: true },
      { fix: 'author', prepared: false, pendingFill: false },
    ],
  });
  assert.strictEqual(gaps.length, 1);
});

test('缺 workId/chapterId 时直接跳过，不调用模型', async () => {
  const result = await autoPrepare({ userId: 'u1', workId: '', chapterId: '' });
  assert.strictEqual(result.status, 'skipped');
});
