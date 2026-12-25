'use strict';

/**
 * 灵感速记路由。
 *
 *   GET    /api/inspirations?workId=&chapterId=    列表（按作品隔离）
 *   POST   /api/inspirations                       新建（同作品同章按内容去重）
 *   PUT    /api/inspirations/:id                   更新（含置顶）
 *   DELETE /api/inspirations/:id                   删除（同时记忽略，不再复活）
 *   POST   /api/inspirations/ignore                忽略一条 AI 方向（按作品/章节/内容落库）
 *   GET    /api/inspirations/suggestions/options   灵感方向维度清单
 *   POST   /api/inspirations/suggestions           生成一组候选方向（只读，不落库）
 */

const express = require('express');
const crypto = require('crypto');
const { all, get, run } = require('../database');
const { ownedWork, ownedChapter } = require('../services/scope');
const { aiLimiter } = require('../middleware/rateLimit');
const inspirationPrompts = require('../services/inspirationPrompts');
const inspirationPolicy = require('../services/agent/inspirationPolicy');
const decisions = require('../services/agent/decisions');

const router = express.Router();
const now = () => new Date().toISOString();

/** 灵感内容指纹：归一化空白后取 sha1。同一作品同一章用它去重。 */
function hashOf(text) {
  return crypto
    .createHash('sha1')
    .update(String(text || '').replace(/\s+/g, ' ').trim())
    .digest('hex');
}

/** 校验作品 / 章节归属；不合法时返回错误字符串。 */
async function checkScope({ workId, chapterId, userId }) {
  if (!workId) return '';
  const work = await ownedWork(workId, userId);
  if (!work) return '作品不存在';
  if (chapterId) {
    const chapter = await ownedChapter(chapterId, userId);
    if (!chapter || chapter.work_id !== workId) return '章节不属于该作品';
  }
  return '';
}

router.get('/', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  const chapterId = String(req.query.chapterId || '').trim();

  try {
    const params = [req.userId];
    let sql = 'SELECT * FROM inspirations WHERE user_id = ?';
    if (workId) {
      sql += ' AND work_id = ?';
      params.push(workId);
    }
    if (chapterId) {
      sql += ' AND chapter_id = ?';
      params.push(chapterId);
    }
    sql += ' ORDER BY pinned DESC, consumed ASC, created_at DESC';
    res.json(await all(sql, params));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const { workId, chapterId, text, tags, pinned } = req.body || {};
  if (!text || !String(text).trim()) {
    return res.status(400).json({ error: '内容不能为空' });
  }

  try {
    const scopeError = await checkScope({
      workId: String(workId || '').trim(),
      chapterId: String(chapterId || '').trim(),
      userId: req.userId,
    });
    if (scopeError) return res.status(404).json({ error: scopeError });

    const clean = String(text).trim();
    const hash = hashOf(clean);
    const finalWorkId = workId ? String(workId).trim() : null;
    const finalChapterId = chapterId ? String(chapterId).trim() : null;

    // 同作品同章的同一条内容只留一行：反复点「留作灵感」不会刷出一堆重复。
    const existing = await get(
      `SELECT * FROM inspirations
       WHERE user_id = ?
         AND IFNULL(work_id, '') = IFNULL(?, '')
         AND IFNULL(chapter_id, '') = IFNULL(?, '')
         AND content_hash = ?
       LIMIT 1`,
      [req.userId, finalWorkId, finalChapterId, hash]
    );
    if (existing) return res.json(existing);

    const id = crypto.randomUUID();
    await run(
      `INSERT INTO inspirations
         (id, user_id, work_id, chapter_id, text, tags, consumed, pinned, content_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      [
        id,
        req.userId,
        finalWorkId,
        finalChapterId,
        clean,
        tags || '',
        pinned ? 1 : 0,
        hash,
        now(),
      ]
    );
    res.json(await get('SELECT * FROM inspirations WHERE id = ? AND user_id = ?', [id, req.userId]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  const { text, tags, consumed, pinned } = req.body || {};
  try {
    const existing = await get('SELECT * FROM inspirations WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.userId,
    ]);
    if (!existing) return res.status(404).json({ error: '灵感不存在' });

    const nextText = text !== undefined ? String(text).trim() : existing.text;
    if (!nextText) return res.status(400).json({ error: '内容不能为空' });

    await run(
      `UPDATE inspirations
       SET text = ?, tags = ?, consumed = ?, pinned = ?, content_hash = ?
       WHERE id = ? AND user_id = ?`,
      [
        nextText,
        tags !== undefined ? tags : existing.tags,
        consumed !== undefined ? (consumed ? 1 : 0) : existing.consumed,
        pinned !== undefined ? (pinned ? 1 : 0) : existing.pinned,
        hashOf(nextText),
        req.params.id,
        req.userId,
      ]
    );
    res.json(await get('SELECT * FROM inspirations WHERE id = ? AND user_id = ?', [req.params.id, req.userId]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 删除一条便签，同时把它记成「忽略」。
 *
 * 不记的话，下一次生成很可能又给出同一句方向——作者删过的内容反复冒出来，
 * 比不生成更烦人。
 */
router.delete('/:id', async (req, res) => {
  try {
    const existing = await get('SELECT * FROM inspirations WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.userId,
    ]);
    if (!existing) return res.status(404).json({ error: '灵感不存在' });

    const result = await run('DELETE FROM inspirations WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.userId,
    ]);
    if (!result.changes) return res.status(404).json({ error: '灵感不存在' });

    if (existing.work_id) {
      await run(
        `INSERT OR IGNORE INTO inspiration_ignores
           (user_id, work_id, chapter_id, content_hash, text, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          req.userId,
          existing.work_id,
          existing.chapter_id || '',
          existing.content_hash || hashOf(existing.text),
          existing.text,
          now(),
        ]
      );
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** 忽略一条 AI 方向：按作品 / 章节 / 内容指纹落库。 */
router.post('/ignore', async (req, res) => {
  const { workId, chapterId, text } = req.body || {};
  const clean = String(text || '').trim();
  if (!workId) return res.status(400).json({ error: '缺少 workId' });
  if (!clean) return res.status(400).json({ error: '内容不能为空' });

  try {
    const scopeError = await checkScope({
      workId: String(workId).trim(),
      chapterId: String(chapterId || '').trim(),
      userId: req.userId,
    });
    if (scopeError) return res.status(404).json({ error: scopeError });

    await run(
      `INSERT OR IGNORE INTO inspiration_ignores
         (user_id, work_id, chapter_id, content_hash, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        req.userId,
        String(workId).trim(),
        chapterId ? String(chapterId).trim() : '',
        hashOf(clean),
        clean,
        now(),
      ]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 灵感方向
// ---------------------------------------------------------------------------

router.get('/suggestions/options', (req, res) => {
  res.json({
    dimensions: inspirationPrompts.listDimensions(),
    defaultCount: inspirationPrompts.DEFAULT_COUNT,
    minCount: inspirationPrompts.MIN_COUNT,
    maxCount: inspirationPrompts.MAX_COUNT,
  });
});

router.post('/suggestions', aiLimiter, async (req, res) => {
  const body = req.body || {};
  const workId = String(body.workId || '').trim();
  const chapterId = String(body.chapterId || '').trim();
  const dimension = String(body.dimension || '').trim();
  const count = inspirationPrompts.clampCount(body.count);
  const exclude = Array.isArray(body.exclude) ? body.exclude : [];
  let dimensions = Array.isArray(body.dimensions) ? body.dimensions : [];

  if (!workId) return res.status(400).json({ error: '缺少 workId' });

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    let chapter = null;
    if (chapterId) {
      chapter = await ownedChapter(chapterId, req.userId);
      if (!chapter || chapter.work_id !== workId) {
        return res.status(404).json({ error: '章节不存在' });
      }
    }

    // 作者不再勾维度：灵感 agent 按本章资料自动挑 2–3 个方向。
    const autoSelected = !dimensions.length && !dimension;
    if (autoSelected) {
      dimensions = inspirationPolicy.chooseDimensions({ chapter, work });
    }

    // 作者忽略过的方向：既让模型避开（exclude），也在返回前再按指纹过滤一遍，
    // 避免模型换个说法又把同一句递回来。
    const ignored = await all(
      `SELECT content_hash, text FROM inspiration_ignores
       WHERE user_id = ? AND work_id = ? AND chapter_id = ?`,
      [req.userId, workId, chapterId]
    );
    const ignoredHashes = new Set(ignored.map((row) => row.content_hash));
    const mergedExclude = [...exclude, ...ignored.map((row) => row.text)].slice(-60);

    const result = await inspirationPrompts.suggest({
      work,
      chapter,
      userId: req.userId,
      dimension,
      count,
      exclude: mergedExclude,
      dimensions,
    });

    // 同一次返回里也不允许重复：按归一化指纹去重。
    const seen = new Set();
    const groups = (Array.isArray(result.groups) ? result.groups : [])
      .map((group) => ({
        ...group,
        prompts: (Array.isArray(group.prompts) ? group.prompts : []).filter((prompt) => {
          const hash = hashOf(prompt && prompt.text);
          if (ignoredHashes.has(hash) || seen.has(hash)) return false;
          seen.add(hash);
          return true;
        }),
      }))
      .filter((group) => group.prompts.length);

    if (autoSelected) {
      await decisions.record({
        userId: req.userId,
        workId,
        chapterId,
        stage: 'inspiration',
        actor: 'inspiration',
        step: 'dimension_pick',
        basis: { hasChapter: Boolean(chapter) },
        decision: { dimensions },
        reason: `按本章资料自动选了 ${dimensions.length} 个灵感方向，不再让作者勾选。`,
        model: 'rule-based',
        thinking: 'disabled',
        dedupeKey: `inspiration:${workId}:${chapterId || ''}:${dimensions.join(',')}`,
      });
    }

    if (!groups.length) {
      // 区分两种空：模型这次没给出可用方向，和「给出的都被作者忽略过」。
      // 后者才显示「都被你忽略过了」，否则作者会以为自己的忽略记录出了问题。
      const rawCount = (Array.isArray(result.groups) ? result.groups : []).reduce(
        (total, group) => total + (Array.isArray(group.prompts) ? group.prompts.length : 0),
        0
      );
      const allIgnored = rawCount > 0;
      return res.json({
        ...result,
        groups: [],
        allIgnored,
        reason: allIgnored
          ? '这些方向都被你忽略过了。换一批，或者先去清理忽略记录。'
          : result.reason || '这次没有生成可用的方向，可以再试一次。',
      });
    }
    res.json({ ...result, groups });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
