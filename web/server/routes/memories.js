'use strict';

/**
 * 长期记忆台账路由（作者可见、可清理）。
 *
 *   GET    /api/memories                   列表（按作品 / 作用域 / 章节 / 状态筛选）
 *   POST   /api/memories                   手动新增一条（通用偏好或来源记忆）
 *   POST   /api/memories/delete            批量删除（落墓碑，不会被抽取写回）
 *   POST   /api/memories/cleanup-invalid   清理全部失效来源
 *   DELETE /api/memories/:id               删除单条
 *
 * 这里只碰 memories 台账，不动向量层（memory_chunks）。
 */

const express = require('express');
const { ownedWork } = require('../services/scope');
const notes = require('../services/memory/notes');

const router = express.Router();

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

router.post('/delete', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  if (!ids.length) return res.status(400).json({ error: '没有选中任何记忆' });

  try {
    const removed = await notes.remove({ userId: req.userId, ids });
    res.json({ ok: true, removed });
  } catch (err) {
    res.status(500).json({ error: err.message });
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

router.delete('/:id', async (req, res) => {
  try {
    const removed = await notes.remove({ userId: req.userId, ids: [req.params.id] });
    if (!removed) return res.status(404).json({ error: '记忆不存在' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
