'use strict';

/**
 * 开写前自动备料。
 *
 * 作者不再进「素材准备」页点按钮。写作请求开始时，material agent 只做一次
 * 轻量体检：只有 agent 能补的缺口才触发整理；作者才能补的缺口不碰。
 * 失败不阻塞写作，只在工作记录里留一条判断。
 */

const readiness = require('./readiness');
const prepare = require('./prepare');
const decisions = require('../agent/decisions');
const policyMode = require('../agent/policyMode');

const inFlight = new Set();

function agentGaps(report) {
  const gaps = Array.isArray(report?.gaps) ? report.gaps : [];
  return gaps.filter(
    (item) => item && item.fix === 'agent' && !item.prepared && !item.pendingFill
  );
}

/**
 * @param {{userId: string, workId: string, chapterId: string}} params
 * @returns {Promise<{status: string, result?: object}>}
 */
async function autoPrepare({ userId, workId, chapterId } = {}) {
  if (!userId || !workId || !chapterId) return { status: 'skipped' };
  if (policyMode.isLegacy()) return { status: 'legacy' };

  const key = `${userId}:${chapterId}`;
  if (inFlight.has(key)) return { status: 'in_flight' };
  inFlight.add(key);

  try {
    const report = await readiness.checkChapterReadiness({ userId, workId, chapterId });
    const gaps = agentGaps(report);
    if (!gaps.length) {
      await decisions.record({
        userId,
        workId,
        chapterId,
        stage: 'materials',
        actor: 'material',
        step: 'auto_prepare',
        basis: { gapCount: report?.gapCount || 0, agentGaps: 0 },
        decision: { action: 'skip' },
        reason: '开写前体检没有 agent 能补的缺口，不调用模型。',
        model: 'rule-based',
        thinking: 'disabled',
        dedupeKey: `materials:${workId}:${chapterId}:skip`,
      });
      return { status: 'nothing_to_do' };
    }

    const result = await prepare.runPrepare({ userId, workId, chapterId });
    await decisions.record({
      userId,
      workId,
      chapterId,
      stage: 'materials',
      actor: 'material',
      step: 'auto_prepare',
      basis: { gapCount: report?.gapCount || 0, agentGaps: gaps.length },
      decision: {
        action: 'prepare',
        ok: result?.ok !== false,
        reason: result?.reason || '',
        created: Array.isArray(result?.created) ? result.created.length : 0,
        fills: Array.isArray(result?.fills) ? result.fills.length : 0,
      },
      reason: result?.summary || `开写前自动补了 ${gaps.length} 项素材。`,
      model: 'rule-based',
      thinking: 'disabled',
      dedupeKey: `materials:${workId}:${chapterId}:${gaps.length}`,
    });
    return { status: result?.ok === false ? 'failed' : 'prepared', result };
  } catch (err) {
    await decisions.record({
      userId,
      workId,
      chapterId,
      stage: 'materials',
      actor: 'material',
      step: 'auto_prepare',
      basis: { error: String(err && err.message) },
      decision: { action: 'error' },
      reason: '开写前备料失败，正文照常写；缺口保留。',
      model: 'rule-based',
      thinking: 'disabled',
    });
    return { status: 'error' };
  } finally {
    inFlight.delete(key);
  }
}

module.exports = { autoPrepare, agentGaps };
