'use strict';

/**
 * Agent 决策记录查询与反馈。
 *
 *   GET  /api/decisions?workId=&chapterId=&stage=&limit=
 *   POST /api/decisions/:id/dispute  作者标记「这条判断不对」
 *
 * 查询只读；反馈只改这一条记录，不反过来改历史判断。
 */

const express = require('express');
const decisions = require('../services/agent/decisions');
const { ownedWork, ownedChapter } = require('../services/scope');

const router = express.Router();

router.get('/', async (req, res) => {
  const workId = String(req.query.workId || '');
  const chapterId = String(req.query.chapterId || '');
  const stage = String(req.query.stage || '');
  const limit = Number(req.query.limit) || 50;

  try {
    if (workId) {
      const work = await ownedWork(workId, req.userId);
      if (!work) return res.status(404).json({ error: '未找到该作品' });
    }
    if (chapterId) {
      const chapter = await ownedChapter(chapterId, req.userId);
      if (!chapter) return res.status(404).json({ error: '未找到该章节' });
      if (workId && chapter.work_id !== workId) {
        return res.status(400).json({ error: '章节不属于该作品' });
      }
    }

    const rows = await decisions.list({
      userId: req.userId,
      workId,
      chapterId,
      stage,
      limit,
    });
    res.json({ decisions: rows });
  } catch (err) {
    console.error('[decisions] 查询失败:', err.message);
    res.status(500).json({ error: '查询决策记录失败' });
  }
});

router.post('/:id/dispute', async (req, res) => {
  try {
    const row = await decisions.dispute({
      userId: req.userId,
      id: req.params.id,
      note: req.body?.note,
    });
    if (!row) return res.status(404).json({ error: '未找到这条判断' });
    res.json({ decision: row });
  } catch (err) {
    console.error('[decisions] 记录反馈失败:', err.message);
    res.status(500).json({ error: '记录反馈失败' });
  }
});

module.exports = router;
