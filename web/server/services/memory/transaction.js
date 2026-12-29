'use strict';

/**
 * 记忆模块的统一写事务队列。
 *
 * 为什么必须集中一个队列：node-sqlite3 只有一条连接，而 SAVEPOINT 是连接级的。
 * 两个逻辑事务交错执行时：
 *
 *   A: SAVEPOINT a      ← 实际开了事务
 *   B: SAVEPOINT b      ← 变成 a 的嵌套
 *   A: RELEASE a        ← 提交事务，同时销毁 b
 *   B: RELEASE b        ← SQLITE_ERROR: no such savepoint: b
 *
 * 索引后台队列、剔除接口、批量删除接口都会写库，必须共用同一把锁。
 * 这个 bug 在 v1.3 里只影响索引器自己（它有自己的队列），
 * v1.5 新增的接口在请求链路里并发写，就会直接撞上。
 *
 * 用 SAVEPOINT 而不是 BEGIN：外层可能已经有事务（迁移、作品删除），
 * 这时 SAVEPOINT 只做嵌套，不会再发一次 BEGIN。
 */

const { run } = require('../../database');

/** 事务尾指针：新事务必须等前一个跑完。 */
let tail = Promise.resolve();

/** SAVEPOINT 名字序号。 */
let seq = 0;

/**
 * 在事务里执行一段工作。
 *
 * @param {Function} work
 * @returns {Promise<any>}
 */
async function inTransaction(work) {
  const name = `memory_tx_${++seq}`;

  const previous = tail;
  let release;
  tail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;

  try {
    await run(`SAVEPOINT ${name}`);
    const result = await work();
    await run(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (err) {
    await run(`ROLLBACK TO SAVEPOINT ${name}`).catch(() => {});
    await run(`RELEASE SAVEPOINT ${name}`).catch(() => {});
    throw err;
  } finally {
    release();
  }
}

module.exports = { inTransaction };
