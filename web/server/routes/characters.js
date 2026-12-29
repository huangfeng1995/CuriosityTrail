'use strict';

/**
 * 人物卡路由。
 *
 *   GET    /api/characters?workId=    人物列表
 *   POST   /api/characters            新建人物
 *   GET    /api/characters/:id        人物详情
 *   PUT    /api/characters/:id        更新人物
 *   DELETE /api/characters/:id        删除人物
 */

const express = require('express');
const crypto = require('crypto');
const { all, get, run } = require('../database');
const { ownedWork, ownedCharacter } = require('../services/scope');
const memory = require('../services/memory/indexer');
const notes = require('../services/memory/notes');
const memoryExclusions = require('../services/memory/exclusions');

const router = express.Router();
const now = () => new Date().toISOString();

/**
 * relations 允许传数组或 JSON 字符串，统一存成 JSON 字符串。
 */
function normalizeRelations(relations) {
  if (!relations) return '';
  if (typeof relations === 'string') return relations;
  return JSON.stringify(relations);
}

/**
 * 三组变量：生理 / 社会 / 心理。
 *
 * OOC 判定只看这三组能不能解释人物行为，所以它们必须与其它字段一样落库、
 * 一样进生成上下文。单字段截到 200 字：人物卡是长期资产，
 * 一次粘贴整段小传会把上下文预算挤掉。
 */
const TRIO_FIELDS = [
  'physio_age',
  'physio_looks',
  'physio_habit',
  'social_origin',
  'social_job',
  'social_class',
  'social_relations',
  'psych_want',
  'psych_fear',
  'psych_belief',
];
const TRIO_FIELD_LIMIT = 200;

function normalizeTrio(body = {}) {
  const out = {};
  for (const field of TRIO_FIELDS) {
    if (body[field] === undefined) continue;
    out[field] = String(body[field] == null ? '' : body[field]).slice(0, TRIO_FIELD_LIMIT);
  }
  return out;
}

router.get('/', async (req, res) => {
  const { workId } = req.query;
  try {
    const rows = workId
      ? await all(
          `SELECT c.* FROM characters c
           JOIN works w ON w.id = c.work_id
           WHERE c.work_id = ? AND w.user_id = ?
           ORDER BY c.name`,
          [workId, req.userId]
        )
      : await all(
          `SELECT c.* FROM characters c
           JOIN works w ON w.id = c.work_id
           WHERE w.user_id = ?
           ORDER BY c.modified_at DESC`,
          [req.userId]
        );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  const {
    workId,
    name,
    aliases,
    role,
    identity,
    personality,
    speech,
    goal,
    arc,
    relations,
    notes,
    canon,
    stance,
    bottom_line,
    weakness,
  } = req.body || {};

  if (!workId) return res.status(400).json({ error: '缺少 workId' });
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: '人物姓名不能为空' });
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    const id = crypto.randomUUID();
    const ts = now();
    const trio = normalizeTrio(req.body || {});
    await run(
      `INSERT INTO characters
         (id, work_id, name, aliases, role, identity, personality, speech, goal, arc, relations, notes,
          canon, stance, bottom_line, weakness,
          physio_age, physio_looks, physio_habit,
          social_origin, social_job, social_class, social_relations,
          psych_want, psych_fear, psych_belief,
          created_at, modified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        workId,
        String(name).trim(),
        aliases || '',
        role || '',
        identity || '',
        personality || '',
        speech || '',
        goal || '',
        arc || '',
        normalizeRelations(relations),
        notes || '',
        canon ?? null,
        stance ?? null,
        bottom_line ?? null,
        weakness ?? null,
        trio.physio_age || '',
        trio.physio_looks || '',
        trio.physio_habit || '',
        trio.social_origin || '',
        trio.social_job || '',
        trio.social_class || '',
        trio.social_relations || '',
        trio.psych_want || '',
        trio.psych_fear || '',
        trio.psych_belief || '',
        ts,
        ts,
      ]
    );

    // 新建的人物卡立刻进记忆库：作者可能马上就让 AI 参考这个人
    memory.scheduleIndex({
      userId: req.userId,
      workId,
      sourceType: 'character',
      sourceId: id,
    });

    res.json(await get('SELECT * FROM characters WHERE id = ?', [id]));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const row = await ownedCharacter(req.params.id, req.userId);
    if (!row) return res.status(404).json({ error: '人物不存在' });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  const {
    name,
    aliases,
    role,
    identity,
    personality,
    speech,
    goal,
    arc,
    relations,
    notes,
    canon,
    stance,
    bottom_line,
    weakness,
  } = req.body || {};

  try {
    const existing = await ownedCharacter(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '人物不存在' });

    const trio = normalizeTrio(req.body || {});
    await run(
      `UPDATE characters SET name = ?, aliases = ?, role = ?, identity = ?, personality = ?,
         speech = ?, goal = ?, arc = ?, relations = ?, notes = ?,
         canon = ?, stance = ?, bottom_line = ?, weakness = ?,
         physio_age = ?, physio_looks = ?, physio_habit = ?,
         social_origin = ?, social_job = ?, social_class = ?, social_relations = ?,
         psych_want = ?, psych_fear = ?, psych_belief = ?,
         modified_at = ?
       WHERE id = ?`,
      [
        name !== undefined ? String(name).trim() : existing.name,
        aliases !== undefined ? aliases : existing.aliases,
        role !== undefined ? role : existing.role,
        identity !== undefined ? identity : existing.identity,
        personality !== undefined ? personality : existing.personality,
        speech !== undefined ? speech : existing.speech,
        goal !== undefined ? goal : existing.goal,
        arc !== undefined ? arc : existing.arc,
        relations !== undefined ? normalizeRelations(relations) : existing.relations,
        notes !== undefined ? notes : existing.notes,
        canon !== undefined ? canon : existing.canon,
        stance !== undefined ? stance : existing.stance,
        bottom_line !== undefined ? bottom_line : existing.bottom_line,
        weakness !== undefined ? weakness : existing.weakness,
        ...TRIO_FIELDS.map((field) =>
          trio[field] !== undefined ? trio[field] : existing[field]
        ),
        now(),
        req.params.id,
      ]
    );

    // 档案改了，旧块作废、重新入索引
    memory.scheduleIndex({
      userId: req.userId,
      workId: existing.work_id,
      sourceType: 'character',
      sourceId: req.params.id,
    });

    res.json(await ownedCharacter(req.params.id, req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const existing = await ownedCharacter(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '人物不存在' });

    await run('DELETE FROM characters WHERE id = ?', [req.params.id]);

    // 人没了，记忆里的"林昭"也得跟着消失，否则召回会捞到一个空壳人物
    memory.scheduleRemove({
      userId: req.userId,
      sourceType: 'character',
      sourceId: req.params.id,
    });

    // 挂在这个人物上的专用记忆标成失效；通用记忆不动。
    await notes.invalidateBySource({
      userId: req.userId,
      sourceType: 'character',
      sourceId: req.params.id,
      reason: '人物卡已删除',
    });

    // 人物没了，这个来源的剔除记录也一起清
    await memoryExclusions.clearBySource({
      userId: req.userId,
      sourceType: 'character',
      sourceId: req.params.id,
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
