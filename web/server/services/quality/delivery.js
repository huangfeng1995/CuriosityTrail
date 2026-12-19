'use strict';

/**
 * 章节交付质量状态（pass = 可交付 / draft = 草稿）。
 *
 * 这一层把离线门禁（services/quality/gate.js）接到写作链路上：
 *   - 交付时按作品的质量规则与单章字数跑一次确定性检查；
 *   - 结果写进现有 quality_runs（不新建表、不改数据库迁移），
 *     用规则 id `deliveryGate` 与自审记录区分；
 *   - 章节 API 从最近一条门禁记录里读回状态与原因，供前端显示徽标。
 *
 * 失败一律吞掉：质量状态是附加信息，不能反过来把正文交付弄挂。
 */

const { get } = require('../../database');
const qualityConfig = require('../agent/qualityConfig');
const writingConfig = require('../agent/writingConfig');
const qualityTrends = require('../agent/qualityTrends');
const gate = require('./gate');

const GATE_RULE_ID = 'deliveryGate';
const GATE_RULE_NAME = '交付质量门禁';

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

/** 读作品的质量规则与单章目标字数；读不到就用默认值，不阻塞交付。 */
async function loadOptions({ userId, workId }) {
  const row = await get(
    'SELECT quality_config, writing_config FROM works WHERE id = ? AND user_id = ?',
    [workId, userId]
  ).catch(() => null);
  const quality = qualityConfig.parseWorkConfig(row ? row.quality_config : '').config;
  const writing = writingConfig.parseWorkConfig(row ? row.writing_config : '').config;
  return {
    rules: quality.rules,
    chapterWords: Number(writing.chapterWords) || 0,
  };
}

/** 门禁结果 → 前端/接口用的状态对象。 */
function toQuality(result) {
  return {
    status: result.status,
    reasons: result.reasons,
    checkedAt: new Date().toISOString(),
    source: GATE_RULE_ID,
    version: result.version,
  };
}

/** 门禁结果 → quality_runs.recordRun 需要的 review 结构。 */
function toReview(result) {
  return {
    passed: result.status === 'pass',
    rounds: 0,
    rules: [
      {
        id: GATE_RULE_ID,
        name: GATE_RULE_NAME,
        status: result.status === 'pass' ? 'pass' : 'fail',
      },
    ],
    findings: result.reasons.map((reason, index) => ({
      key: `${GATE_RULE_ID}:${reason.checkId}:${index}`,
      ruleId: `${GATE_RULE_ID}:${reason.checkId}`,
      ruleName: reason.name,
      paragraphIndex: reason.evidence.length ? reason.evidence[0].paragraphIndex : null,
      evidence: reason.evidence.length ? reason.evidence[0].quote : reason.detail,
      detail: reason.detail,
      suggestion: '',
      severity: reason.severity,
      status: 'open',
    })),
    stats: {
      totalFindings: result.reasons.length,
      unresolvedFindings: result.reasons.length,
      fixedFindings: 0,
    },
  };
}

/**
 * 交付时跑门禁并留档。
 *
 * @param {{userId: string, workId: string, chapterId?: string, messageId?: string,
 *   text: string, brief?: Object|null, chapterWords?: number}} params
 * @returns {Promise<Object>} {status, reasons, checkedAt, source, version}
 */
async function evaluateDelivery({
  userId,
  workId,
  chapterId = '',
  messageId = '',
  text,
  brief = null,
  chapterWords = 0,
}) {
  let options = { rules: qualityConfig.DEFAULT_CONFIG.rules, chapterWords: 0 };
  try {
    options = await loadOptions({ userId, workId });
  } catch (err) {
    console.error('[quality] 读取作品质量配置失败（按默认规则继续）:', err.message);
  }

  const result = gate.evaluate({
    text,
    brief,
    chapterWords: Number(chapterWords) > 0 ? Number(chapterWords) : options.chapterWords,
    rules: options.rules,
  });

  const quality = toQuality(result);

  if (chapterId) {
    try {
      const saved = await qualityTrends.recordRun({
        userId,
        workId,
        chapterId,
        messageId,
        review: toReview(result),
      });
      if (saved) quality.runId = saved.id;
    } catch (err) {
      console.error('[quality] 门禁记录保存失败（不影响交付）:', err.message);
    }
  }

  return quality;
}

/** 章节最近一次门禁结果；没有记录时 status=unchecked。 */
async function readDeliveryStatus({ userId, workId, chapterId }) {
  const empty = { status: 'unchecked', reasons: [], checkedAt: '', runId: '' };
  if (!userId || !workId || !chapterId) return empty;

  const row = await get(
    `SELECT * FROM quality_runs
     WHERE chapter_id = ? AND work_id = ? AND user_id = ?
       AND rules_json LIKE ?
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [chapterId, workId, userId, `%${GATE_RULE_ID}%`]
  ).catch(() => null);
  if (!row) return empty;

  const findings = parseJson(row.findings_json, []);
  return {
    status: row.passed ? 'pass' : 'draft',
    reasons: findings.map((finding) => ({
      checkId: String(finding.ruleId || '').replace(`${GATE_RULE_ID}:`, ''),
      name: finding.ruleName || '',
      severity: finding.severity || 'block',
      detail: finding.detail || finding.evidence || '',
      evidence: finding.evidence ? [{ quote: finding.evidence }] : [],
    })),
    checkedAt: row.created_at,
    runId: row.id,
  };
}

module.exports = {
  GATE_RULE_ID,
  GATE_RULE_NAME,
  evaluateDelivery,
  readDeliveryStatus,
  toReview,
};
