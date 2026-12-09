'use strict';

/**
 * 质量趋势与意见反馈。
 *
 *   GET  /api/quality/trends?workId=     通过率、最近记录、高频问题、生效偏好
 *   GET  /api/quality/feedback?workId=    在生效的反馈列表
 *   POST /api/quality/feedback            提交「有用 / 别再报」
 *   POST /api/quality/feedback/revoke    撤回，免报立刻失效
 *
 * 所有入口都先校验作品归属，不能拿别人的 workId / 反馈 id 操作。
 */

const express = require('express');
const trends = require('../services/agent/qualityTrends');
const { ownedWork } = require('../services/scope');

const router = express.Router();

router.get('/trends', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  if (!workId) return res.status(400).json({ error: '缺少 workId' });

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });
    const result = await trends.getTrends({
      userId: req.userId,
      workId,
      limit: req.query.limit,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/feedback', async (req, res) => {
  const workId = String(req.query.workId || '').trim();
  if (!workId) return res.status(400).json({ error: '缺少 workId' });

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });
    res.json({ feedback: await trends.listFeedback({ userId: req.userId, workId }) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/feedback', async (req, res) => {
  const body = req.body || {};
  const workId = String(body.workId || '').trim();
  if (!workId) return res.status(400).json({ error: '缺少 workId' });

  try {
    const work = await ownedWork(workId, req.userId);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    const result = await trends.submitFeedback({
      userId: req.userId,
      workId,
      runId: String(body.runId || ''),
      ruleId: String(body.ruleId || '').trim(),
      ruleName: String(body.ruleName || '').trim(),
      findingKey: String(body.findingKey || '').trim(),
      evidence: String(body.evidence || ''),
      verdict: body.verdict,
      scope: body.scope,
    });
    if (!result.ok) {
      const messages = {
        rule: '缺少规则',
        verdict: '反馈类型不合法',
        finding: '这条意见缺少稳定标识，暂时不能只免报这一条',
      };
      return res.status(400).json({ error: messages[result.reason] || '反馈没记下来' });
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/feedback/revoke', async (req, res) => {
  const id = String((req.body || {}).id || '').trim();
  if (!id) return res.status(400).json({ error: '缺少 id' });

  try {
    const revoked = await trends.revokeFeedback({ userId: req.userId, id });
    if (!revoked) return res.status(404).json({ error: '反馈不存在或已经撤回' });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
