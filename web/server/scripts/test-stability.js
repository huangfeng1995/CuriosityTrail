#!/usr/bin/env node
'use strict';

/**
 * 稳定性脚本：把同一组用例连跑 N 次，逐次打印 pass/fail。
 *
 * 用来盯住「单独跑绿、连着跑红」的用例（最典型的是记忆召回：后台索引
 * 没跑完就断言，结果随机器快慢漂移）。CI 不跑循环——太慢；
 * PR / 发布前在 Node 20 上跑 10 次并把输出存档。
 *
 * 用法：
 *   npm run test:stability
 *   node scripts/test-stability.js --file=test/memoryChat.test.js --times=10
 *   node scripts/test-stability.js --file=test/memoryExclusions.test.js --times=3
 */

const { spawnSync } = require('child_process');
const path = require('path');

/**
 * 取命令行参数。
 * @param {string} name
 * @param {string} fallback
 * @returns {string}
 */
function arg(name, fallback) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const file = arg('file', 'test/memoryChat.test.js');
const times = Math.max(1, Number(arg('times', '10')) || 10);
const root = path.join(__dirname, '..');

let failed = 0;
for (let run = 1; run <= times; run += 1) {
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    ['--test', '--test-concurrency=1', '--require', './test/setup.js', file],
    { cwd: root, encoding: 'utf8' }
  );
  const ok = result.status === 0;
  if (!ok) failed += 1;
  console.log(`[stability] run ${run}/${times} ${ok ? 'PASS' : 'FAIL'} (${Date.now() - started}ms)`);
  if (!ok) {
    console.log(result.stdout || '');
    console.log(result.stderr || '');
  }
}

console.log(`[stability] ${times - failed}/${times} passed, ${failed} failed (${file})`);
process.exit(failed ? 1 : 0);
