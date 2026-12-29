'use strict';

/**
 * 重启模拟：两阶段子进程（验收 AC-01②）。
 *
 * 为什么不用「delete require.cache 再 require 一次」：那只是重新读模块，
 * 数据库连接、索引队列、模块状态全在内存里，作者遇到的
 * 「服务重启后旧记忆又回来了」一条都验不到。
 *
 * 所以这里真的 spawn 两个进程：
 *   阶段 1：建作品/章节、建索引、写一条剔除，打印后**退出**；
 *   阶段 2：同一 DATA_DIR 重新起进程，只 require database + retriever，召一次。
 *
 * 两阶段串行，共用同一个临时 DATA_DIR 与父进程里的假 sidecar，
 * 不并发写同一个 SQLite（仓库的单实例约束）。
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { spawn } = require('child_process');

const { setupTempEnv } = require('./helpers');
const { startFakeSidecar } = require('./fakeSidecar');

const env = setupTempEnv();

const ROOT = path.join(__dirname, '..');

let fakeSidecar;

/**
 * 跑一个阶段脚本，返回它最后一行 JSON。
 *
 * **必须用异步 spawn，不能用 spawnSync**：假 sidecar 跑在父进程里，
 * spawnSync 会把父进程的事件循环整个堵住，子进程的 /index 请求
 * 一直等到超时，索引失败、断言全跟着错。
 *
 * @param {string} script
 * @returns {Promise<{json: object, stdout: string, stderr: string}>}
 */
function runPhase(script) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'fixtures', script)], {
      cwd: ROOT,
      env: {
        ...process.env,
        DATA_DIR: env.dataDir,
        NODE_ENV: 'test',
        MEMORY_ENABLED: 'true',
        ALLOW_MULTI_INSTANCE: '1',
        VIKING_BASE_URL: fakeSidecar.url,
      },
    });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(
          new Error(`阶段脚本 ${script} 退出码 ${code}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
        );
        return;
      }
      const line = stdout
        .split('\n')
        .map((item) => item.trim())
        .filter((item) => item.startsWith('{'))
        .pop();
      if (!line) {
        reject(
          new Error(`阶段脚本 ${script} 没有输出 JSON\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`)
        );
        return;
      }
      resolve({ json: JSON.parse(line), stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

test.before(async () => {
  fakeSidecar = await startFakeSidecar();
});

test.after(async () => {
  if (fakeSidecar) await fakeSidecar.close();
  env.cleanup();
});

test('重启后已剔除的块不再被召回（两阶段子进程）', async () => {
  const phase1 = await runPhase('memoryRestartPhase1.js');
  assert.strictEqual(phase1.json.phase, 1);
  assert.strictEqual(phase1.json.excluded, 1, '阶段 1 应当写进一条排除');
  assert.ok(
    phase1.json.beforeRefs.includes(phase1.json.refId),
    '正控制：写剔除之前必须召回得到这一块'
  );

  const phase2 = await runPhase('memoryRestartPhase2.js');
  assert.strictEqual(phase2.json.phase, 2);
  assert.strictEqual(phase2.json.degraded, false, '阶段 2 不能是降级结果');
  assert.ok(
    !phase2.json.refs.some((ref) => ref.id === phase1.json.refId),
    `重启后被剔除的块不能回来\n阶段 1：${phase1.stdout}\n阶段 2：${phase2.stdout}`
  );
});
