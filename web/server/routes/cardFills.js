'use strict';

/**
 * 回填建议路由。
 *
 *   GET  /api/card-fills?workId=&status=pending  建议列表
 *   POST /api/card-fills/confirm                 确认：写进空字段（一次一批）
 *   POST /api/card-fills/dismiss                 丢弃
 *
 * 设计底线：agent 只能提建议，确认前不写任何卡片表；
 * 确认时只填空字段，作者自己写过的内容不会被覆盖。
 */

const express = require('express');
const fills = require('../services/materials/fills');
const { ownedWork } = require('../services/scope');

const router = express.Router();

/** 一次最多处理几条：批量确认，但不把一屏全点掉。 */
const MAX_BATCH = 20;

const idsOf = (body) =>
  Array.isArray((body || {}).ids) ? body.ids.filter((id) => typeof id === 'string' && id) : [];

router.get('/', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  const status = String(req.query.status || 'pending').trim();
  if (!workId) return res.status(400).json({ error: '缺少 workId' });
  if (!fills.STATUS_VALUES.includes(status)) {
    return res.status(400).json({ error: 'status 不合法' });
  }

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });
    res.json({ fills: await fills.listFills({ userId: req.userId, workId, status }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/confirm', async (req, res) => {
  const ids = idsOf(req.body);
  if (!ids.length) return res.status(400).json({ error: '缺少 ids' });
  if (ids.length > MAX_BATCH) {
    return res.status(400).json({ error: `一次最多确认 ${MAX_BATCH} 条` });
  }

  try {
    const result = await fills.confirmFills({ userId: req.userId, ids });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/dismiss', async (req, res) => {
  const ids = idsOf(req.body);
  if (!ids.length) return res.status(400).json({ error: '缺少 ids' });
  if (ids.length > MAX_BATCH) {
    return res.status(400).json({ error: `一次最多丢弃 ${MAX_BATCH} 条` });
  }

  try {
    const dismissed = await fills.dismissFills({ userId: req.userId, ids });
    res.json({ dismissed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.MAX_BATCH = MAX_BATCH;
