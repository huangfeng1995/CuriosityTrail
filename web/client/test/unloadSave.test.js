import test from 'node:test';
import assert from 'node:assert/strict';

import { putKeepalive, putOnUnload } from '../src/store/unloadSave.js';

/**
 * 关页 / 刷新兜底保存的请求形态。
 *
 * 背景（B8）：这里原来用 navigator.sendBeacon，它只能发 POST，
 * 而保存接口只认 PUT——POST /api/chapters/:id → 404，PUT → 200。
 * 于是「撤销后立刻刷新不复活」「打完字 800ms 内刷新不丢最后一句」两条验收线
 * 一直是假通过。这组断言把「必须是 keepalive 的 PUT」钉死，改回 POST/sendBeacon 会直接挂。
 */

const recorder = () => {
  const calls = [];
  const fetchImpl = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ ok: true });
  };
  return { calls, fetchImpl };
};

test('卸载保存必须是 PUT + keepalive + Cookie 鉴权', () => {
  const { calls, fetchImpl } = recorder();
  putOnUnload('ch-1', [{ id: 'b1', type: 'paragraph', text: '最后一句' }], fetchImpl);

  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, '/api/chapters/ch-1');
  assert.equal(init.method, 'PUT');
  assert.equal(init.keepalive, true);
  assert.equal(init.credentials, 'include');
  assert.equal(init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(init.body), {
    blocks: [{ id: 'b1', type: 'paragraph', text: '最后一句' }],
  });
});

test('撤销后落盘的是清空后的 blocks，不是旧正文', () => {
  const { calls, fetchImpl } = recorder();
  putKeepalive('ch-2', [], fetchImpl);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'PUT');
  assert.deepEqual(JSON.parse(calls[0].init.body), { blocks: [] });
});

test('没有章节 id 或 blocks 不是数组时不发请求', () => {
  const { calls, fetchImpl } = recorder();
  assert.equal(putOnUnload('', [{ id: 'b1' }], fetchImpl), false);
  assert.equal(putOnUnload('ch-1', null, fetchImpl), false);
  assert.equal(putOnUnload('ch-1', '{}', fetchImpl), false);
  assert.equal(calls.length, 0);
});

test('卸载兜底吞掉请求失败，不抛未处理的 rejection', async () => {
  const failing = () => Promise.reject(new Error('offline'));
  assert.equal(putOnUnload('ch-3', [], failing), true);
  // 让 rejection 的 catch 有机会执行；有未处理 rejection 时 node --test 会报错
  await new Promise((resolve) => setTimeout(resolve, 0));
});

test('putKeepalive 把请求 Promise 交给调用方，便于看状态码', async () => {
  const { fetchImpl } = recorder();
  const pending = putKeepalive('ch-4', [], fetchImpl);
  assert.equal(typeof pending.then, 'function');
  assert.deepEqual(await pending, { ok: true });
});
