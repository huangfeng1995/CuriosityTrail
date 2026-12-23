'use strict';

/**
 * 资料员现场查。
 *
 *   POST /api/research/lookup
 *     body: { workId, chapterId, selection, blockId }
 *     返回 { ok, items, notice, searchAvailable }
 *
 * 与 /api/ai 分开挂载：这是一次非流式的小查询，不进对话历史，
 * 也不消耗写作流程的生成预算。检索与模型调用复用现有服务。
 */

const express = require('express');
const { get } = require('../database');
const aiConfig = require('../services/aiConfig');
const { resolveProvider } = require('../services/providers');
const roles = require('../services/roles');
const lookupService = require('../services/research/lookup');

const router = express.Router();

router.post('/lookup', async (req, res) => {
  const { workId = '', chapterId = '', selection = '' } = req.body || {};
  const selected = String(selection || '').trim();

  if (!selected) {
    return res.status(400).json({ error: '先在正文里选中要查的文字' });
  }

  try {
    // 上下文只取归属当前用户的作品与章节，避免拿别人的书名/大纲去查
    let work = null;
    if (workId) {
      work = await get(
        'SELECT id, title, genre FROM works WHERE id = ? AND user_id = ?',
        [String(workId), req.userId]
      );
    }
    let chapter = null;
    if (chapterId && work) {
      chapter = await get(
        'SELECT id, title, outline FROM chapters WHERE id = ? AND work_id = ?',
        [String(chapterId), work.id]
      );
    }

    let resolved;
    try {
      resolved = resolveProvider(aiConfig.getConfig());
    } catch (err) {
      return res.status(502).json({
        code: 'AI_UNAVAILABLE',
        error: `${err.message}；这次没有查，也没有编造来源。`,
      });
    }

    const role = await roles.getRole('researcher', req.userId);
    const result = await lookupService.lookup({
      userId: req.userId,
      workId: work ? work.id : '',
      chapterId: chapter ? chapter.id : '',
      selection: selected,
      context: {
        workTitle: work ? work.title : '',
        workGenre: work ? work.genre : '',
        chapterTitle: chapter ? chapter.title : '',
        chapterOutline: chapter ? chapter.outline : '',
      },
      provider: resolved.provider,
      role,
    });

    if (!result.ok) {
      return res.status(result.code === 'EMPTY_SELECTION' ? 400 : 502).json({
        code: result.code,
        error: result.reason,
      });
    }

    res.json(result);
  } catch (err) {
    res.status(500).json({ error: `查资料失败：${err.message}` });
  }
});

module.exports = router;
