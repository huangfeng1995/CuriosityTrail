'use strict';

/**
 * 情节卡路由。
 *
 *   GET    /api/plot-cards/work/:workId            作品的全部卡片
 *   POST   /api/plot-cards/work/:workId            新建卡片
 *   PUT    /api/plot-cards/:id                     更新卡片
 *   DELETE /api/plot-cards/:id                     删除卡片
 */

const express = require('express');
const { get } = require('../database');
const plotCards = require('../services/plotCards');
const notes = require('../services/memory/notes');
const { ownedWork, ownedPlotCard } = require('../services/scope');

const router = express.Router();

router.get('/work/:workId', async (req, res) => {
  try {
    const work = await ownedWork(req.params.workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    res.json(await plotCards.listCards(req.params.workId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/work/:workId', async (req, res) => {
  const { title, chapterId, kind, content, status } = req.body || {};
  if (!title || !String(title).trim()) {
    return res.status(400).json({ error: '卡片标题不能为空' });
  }

  try {
    const work = await ownedWork(req.params.workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    // 卡片挂到章上时，校验章确实属于这部作品
    if (chapterId) {
      const chapter = await get(
        'SELECT id FROM chapters WHERE id = ? AND work_id = ?',
        [chapterId, req.params.workId]
      );
      if (!chapter) return res.status(400).json({ error: '章节不属于该作品' });
    }

    const card = await plotCards.createCard({
      workId: req.params.workId,
      chapterId,
      title,
      kind,
      content,
      status,
    });
    res.json(card);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  const { title, kind, content, status, chapterId } = req.body || {};
  if (title !== undefined && !String(title).trim()) {
    return res.status(400).json({ error: '卡片标题不能为空' });
  }

  try {
    const existing = await ownedPlotCard(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '卡片不存在' });

    // 换挂章节时同样要校验：不能把卡片挂到别人的章上
    if (chapterId) {
      const chapter = await get(
        'SELECT id FROM chapters WHERE id = ? AND work_id = ?',
        [chapterId, existing.work_id]
      );
      if (!chapter) return res.status(400).json({ error: '章节不属于该作品' });
    }

    const card = await plotCards.updateCard(req.params.id, {
      title,
      kind,
      content,
      status,
      chapterId,
    });
    if (!card) return res.status(404).json({ error: '卡片不存在' });
    res.json(card);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const existing = await ownedPlotCard(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '卡片不存在' });

    const ok = await plotCards.deleteCard(req.params.id);
    if (!ok) return res.status(404).json({ error: '卡片不存在' });

    // 情节卡没了，挂在它下面的专用记忆也跟着失效。
    await notes.invalidateBySource({
      userId: req.userId,
      sourceType: 'plot',
      sourceId: req.params.id,
      reason: '情节卡已删除',
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 重新同步：正文改过 / 章节正文被清空后，作者确认这张卡还要用。
 * 只清「待同步」并放回「待写」，不自动重算卡片内容。
 */
router.post('/:id/resync', async (req, res) => {
  try {
    const existing = await ownedPlotCard(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '卡片不存在' });

    const card = await plotCards.resyncCard(req.params.id);
    if (!card) return res.status(404).json({ error: '卡片不存在' });
    res.json(card);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
