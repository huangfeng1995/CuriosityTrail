'use strict';

/**
 * Agent 决策记录查询。
 *
 *   GET /api/decisions?workId=&chapterId=&stage=&limit=
 *
 * 只读接口，给「工作记录」和排障用。不提供写入口：
 * 决策由 ai.js 在自审/规划时自动写入。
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

module.exports = router;
