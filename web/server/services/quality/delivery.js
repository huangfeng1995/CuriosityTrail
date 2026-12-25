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
const GRADE_RULE_ID = 'deliveryGrade';
const GRADE_RULE_NAME = '质量分级';

/**
 * 质量分级（v1.1）。
 *
 *   draft  未达合格：门禁有硬伤，不能直接交付。
 *   合格   门禁通过：主旨清楚、结构完整、没有废话（现有检查覆盖）。
 *   良好   合格 + 门禁零提示：篇幅、黑名单、重复、拍覆盖、数字都没有问题。
 *   优秀   良好 + 最近一次写后自审一次通过且零问题：模型判过节奏、展示、对白，
 *          不是本地能证明的「惊喜回味」，所以必须有这份证据才升档。
 *
 * 分级只往上加信息，不改变 status：门禁仍然只要求「合格」。
 */
const GRADES = Object.freeze({
  DRAFT: 'draft',
  PASS: '合格',
  GOOD: '良好',
  EXCELLENT: '优秀',
});

/** 写后自审的最近一次结果：升级到「优秀」的证据。没有记录时返回 null。 */
async function readSelfReview({ userId, workId, chapterId }) {
  if (!userId || !workId || !chapterId) return null;
  const row = await get(
    `SELECT passed, rounds, unresolved, fixed FROM quality_runs
      WHERE chapter_id = ? AND work_id = ? AND user_id = ?
        AND rules_json NOT LIKE ?
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [chapterId, workId, userId, `%${GATE_RULE_ID}%`]
  ).catch(() => null);
  if (!row) return null;
  return {
    passed: Boolean(row.passed),
    rounds: Number(row.rounds) || 0,
    unresolved: Number(row.unresolved) || 0,
    fixed: Number(row.fixed) || 0,
  };
}

/** 门禁结果 + 自审证据 → 质量档。 */
function gradeOf(result, selfReview) {
  if (!result || result.status !== 'pass') return GRADES.DRAFT;
  const warnings = Array.isArray(result.reasons) ? result.reasons.length : 0;
  if (warnings > 0) return GRADES.PASS;
  if (
    selfReview &&
    selfReview.passed &&
    selfReview.rounds === 0 &&
    selfReview.unresolved === 0 &&
    selfReview.fixed === 0
  ) {
    return GRADES.EXCELLENT;
  }
  return GRADES.GOOD;
}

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
function toQuality(result, grade) {
  return {
    status: result.status,
    grade: grade || (result.status === 'pass' ? GRADES.PASS : GRADES.DRAFT),
    reasons: result.reasons,
    checkedAt: new Date().toISOString(),
    source: GATE_RULE_ID,
    version: result.version,
  };
}

/** 门禁结果 → quality_runs.recordRun 需要的 review 结构。 */
function toReview(result, grade) {
  return {
    passed: result.status === 'pass',
    rounds: 0,
    rules: [
      {
        id: GATE_RULE_ID,
        name: GATE_RULE_NAME,
        status: result.status === 'pass' ? 'pass' : 'fail',
      },
      // 分级跟门禁记录存在一起：不新建表，读取时按 id 取回。
      { id: GRADE_RULE_ID, name: GRADE_RULE_NAME, status: grade },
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

  // 自审证据只用于「良好 → 优秀」这一档；读不到就停在良好。
  const selfReview = await readSelfReview({ userId, workId, chapterId });
  const grade = gradeOf(result, selfReview);
  const quality = toQuality(result, grade);

  if (chapterId) {
    try {
      const saved = await qualityTrends.recordRun({
        userId,
        workId,
        chapterId,
        messageId,
        review: toReview(result, grade),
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
  const empty = { status: 'unchecked', grade: '', reasons: [], checkedAt: '', runId: '' };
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
  const rules = parseJson(row.rules_json, []);
  const gradeRule = Array.isArray(rules)
    ? rules.find((item) => item && item.id === GRADE_RULE_ID)
    : null;
  const grade =
    (gradeRule && gradeRule.status) || (row.passed ? GRADES.PASS : GRADES.DRAFT);
  return {
    status: row.passed ? 'pass' : 'draft',
    grade,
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
  GRADE_RULE_ID,
  GRADES,
  gradeOf,
  evaluateDelivery,
  readDeliveryStatus,
  toReview,
};
