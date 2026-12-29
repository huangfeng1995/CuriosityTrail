'use strict';

/**
 * 长期记忆台账路由（作者可见、可清理）。
 *
 *   GET    /api/memories                   台账列表（保持现状）
 *   GET    /api/memories/chunks            AI 自动记忆块列表（左栏第二栏）
 *   POST   /api/memories                   手动新增一条（通用偏好或来源记忆）
 *   POST   /api/memories/exclusions        剔除 AI 召回块（永久、可撤销）
 *   DELETE /api/memories/exclusions/:id    撤销一条剔除
 *   POST   /api/memories/delete            批量删除台账（落墓碑，不可撤销）
 *   POST   /api/memories/cleanup-invalid   清理全部失效来源
 *   POST   /api/memories/suggest-cleanup   AI 建议（只读）
 *   POST   /api/memories/cleanup-orphans   显式清理孤儿块（需二次确认）
 *   DELETE /api/memories/:id               删除单条
 *
 * 两种语义不能混：
 *   - 「剔除」写 memory_exclusions，不删块、不删向量、不写墓碑，可撤销；
 *   - 「删除台账」删行 + 写墓碑，不可撤销。
 *
 * 所有新接口错误体统一 `{ error: '中文可读文案', code: 'MEMORY_*' }`。
 */

const express = require('express');
const { ownedWork } = require('../services/scope');
const notes = require('../services/memory/notes');
const exclusions = require('../services/memory/exclusions');
const chunks = require('../services/memory/chunks');
const suggest = require('../services/memory/suggest');
const indexer = require('../services/memory/indexer');

const router = express.Router();

/** 批量接口的条数上限。 */
const MAX_BATCH = 200;

router.get('/', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  const scope = String(req.query.scope || '').trim();
  const chapterId = String(req.query.chapterId || '').trim();
  const status = String(req.query.status || '').trim();

  try {
    if (workId) {
      const work = await ownedWork(workId, req.userId);
      if (!work) return res.status(404).json({ error: '作品不存在' });
    }
    res.json(await notes.list({ userId: req.userId, workId, scope, chapterId, status }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/memories/chunks
 *
 * query: workId(必填) limit(默认 50，最大 100) offset sourceType includeExcluded
 */
router.get('/chunks', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  if (!workId) {
    return res
      .status(400)
      .json({ error: '缺少作品', code: 'MEMORY_CHUNKS_INVALID' });
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) {
      return res.status(404).json({ error: '作品不存在', code: 'MEMORY_WORK_NOT_FOUND' });
    }

    const payload = await chunks.listChunks({
      userId: req.userId,
      workId,
      limit: req.query.limit,
      offset: req.query.offset,
      sourceType: String(req.query.sourceType || '').trim(),
      includeExcluded: String(req.query.includeExcluded || '') === 'true',
    });

    res.json({ ok: true, ...payload });
  } catch (err) {
    res
      .status(500)
      .json({ error: '读取 AI 记忆失败，请稍后重试', code: 'MEMORY_CHUNKS_FAILED' });
  }
});

router.post('/', async (req, res) => {
  const { workId, scope, sourceType, sourceId, text } = req.body || {};

  try {
    if (workId) {
      const work = await ownedWork(workId, req.userId);
      if (!work) return res.status(404).json({ error: '作品不存在' });
    }
    const result = await notes.createManual({
      userId: req.userId,
      workId: workId || '',
      scope,
      sourceType: sourceType || '',
      sourceId: sourceId || '',
      text,
    });
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/memories/exclusions
 *
 * body: {
 *   workId,
 *   reason?,
 *   items: [{ sourceType, sourceId, chunkNo?, contentHash?, scope? }]  // 1..200
 * }
 *
 * 块粒度以 memory_chunks.content_hash 为准；重复提交幂等；
 * 查不到块只计入 missing，不报错。
 *
 * 返回 { ok, excluded, already, missing, ids }：`ids` 里既有新写入行的 id，
 * 也有已存在排除行的 id（契约补充，v1.4 交付），already > 0 时前端仍可用它做撤销。
 */
router.post('/exclusions', async (req, res) => {
  const body = req.body || {};
  const workId = String(body.workId || '').trim();
  const items = Array.isArray(body.items) ? body.items : [];

  if (!workId || !items.length || items.length > MAX_BATCH) {
    return res.status(400).json({
      error: `一次只能剔除 1~${MAX_BATCH} 条记忆`,
      code: 'MEMORY_EXCLUDE_INVALID',
    });
  }
  for (const item of items) {
    const sourceType = String((item && item.sourceType) || '');
    const sourceId = String((item && item.sourceId) || '');
    const scope = (item && item.scope) || 'chunk';
    if (!exclusions.SOURCE_TYPES.includes(sourceType) || !sourceId) {
      return res.status(400).json({ error: '记忆来源不合法', code: 'MEMORY_EXCLUDE_INVALID' });
    }
    if (!exclusions.SCOPES.includes(scope)) {
      return res.status(400).json({ error: '剔除粒度不合法', code: 'MEMORY_EXCLUDE_INVALID' });
    }
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) {
      return res.status(404).json({ error: '作品不存在', code: 'MEMORY_WORK_NOT_FOUND' });
    }

    const result = await exclusions.add({
      userId: req.userId,
      workId,
      items,
      reason: body.reason,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error(`剔除记忆失败：${err.message || err}`);
    res.status(500).json({ error: '剔除失败，请稍后重试', code: 'MEMORY_EXCLUDE_FAILED' });
  }
});

/**
 * DELETE /api/memories/exclusions/:id
 *
 * 撤销一条剔除。只能撤销自己的。
 */
router.delete('/exclusions/:id', async (req, res) => {
  try {
    const removed = await exclusions.remove({ userId: req.userId, id: req.params.id });
    if (!removed) {
      return res.status(404).json({ error: '剔除记录不存在', code: 'MEMORY_EXCLUDE_NOT_FOUND' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: '撤销失败，请稍后重试', code: 'MEMORY_EXCLUDE_FAILED' });
  }
});

/**
 * POST /api/memories/delete
 *
 * body: { ids: [] }  // 1..200
 * SAVEPOINT 内「查行 → 写墓碑 → 删来源记录 → 删行」，失败整批回滚。
 */
router.post('/delete', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
  if (!ids.length || ids.length > MAX_BATCH) {
    return res.status(400).json({
      error: `一次只能删除 1~${MAX_BATCH} 条记忆`,
      code: 'MEMORY_DELETE_INVALID',
    });
  }

  try {
    const result = await notes.remove({ userId: req.userId, ids });
    // blocked：同时挡掉的召回块数。前端可据此说明「已同步从记忆参考移除」。
    res.json({
      ok: true,
      removed: result.removed,
      missing: result.missing,
      blocked: result.blocked || 0,
    });
  } catch (err) {
    console.error(`批量删除记忆失败：${err.message || err}`);
    res.status(500).json({ error: '删除失败，请稍后重试', code: 'MEMORY_DELETE_FAILED' });
  }
});

router.post('/cleanup-invalid', async (req, res) => {
  const workId = String(req.body?.workId || '').trim();

  try {
    if (workId) {
      const work = await ownedWork(workId, req.userId);
      if (!work) return res.status(404).json({ error: '作品不存在' });
    }
    const removed = await notes.cleanupInvalid({ userId: req.userId, workId });
    res.json({ ok: true, removed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * POST /api/memories/suggest-cleanup
 *
 * body: { workId, chapterId? }  // 纯只读
 * 返回：[{ kind, id, text, scope, reason, confidence }]
 *
 * 契约补充（v1.4 交付）：kind='chunk' 的项额外带块定位
 * `{ sourceType, sourceId, chunkNo, contentHash, ref }`，字段名与 SSE `memory`
 * 事件一致，前端可原样拼进 POST /api/memories/exclusions 的 items（scope='chunk'）。
 */
router.post('/suggest-cleanup', async (req, res) => {
  const body = req.body || {};
  const workId = String(body.workId || '').trim();
  const chapterId = String(body.chapterId || '').trim();

  if (!workId) {
    return res.status(400).json({ error: '缺少作品', code: 'MEMORY_SUGGEST_INVALID' });
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) {
      return res.status(404).json({ error: '作品不存在', code: 'MEMORY_WORK_NOT_FOUND' });
    }
    res.json(await suggest.suggestCleanup({ userId: req.userId, workId, chapterId }));
  } catch (err) {
    console.error(`AI 建议失败：${err.message || err}`);
    res.status(500).json({ error: 'AI 建议生成失败，请稍后重试', code: 'MEMORY_SUGGEST_FAILED' });
  }
});

/**
 * POST /api/memories/cleanup-orphans
 *
 * body: { workId }
 * 显式清理来源已不存在的块（需要前端二次确认）。
 */
router.post('/cleanup-orphans', async (req, res) => {
  const workId = String(req.body?.workId || '').trim();
  if (!workId) {
    return res.status(400).json({ error: '缺少作品', code: 'MEMORY_ORPHAN_INVALID' });
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) {
      return res.status(404).json({ error: '作品不存在', code: 'MEMORY_WORK_NOT_FOUND' });
    }
    const result = await indexer.cleanupOrphans({ userId: req.userId, workId });
    res.json({ ok: true, removed: result.removed });
  } catch (err) {
    console.error(`孤儿块清理失败：${err.message || err}`);
    res
      .status(500)
      .json({ error: '清理孤儿记忆失败，请稍后重试', code: 'MEMORY_ORPHAN_CLEANUP_FAILED' });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const result = await notes.remove({ userId: req.userId, ids: [req.params.id] });
    if (!result.removed) return res.status(404).json({ error: '记忆不存在' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
