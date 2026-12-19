'use strict';

/**
 * 质量趋势与反馈沉淀。
 *
 * 两件事：
 *   1. 把每次写后自审的结果留下来，按作品算出通过率、问题最多的规则、
 *      最近每一章的趋势。只存统计快照，不存正文。
 *   2. 记住作者对具体意见的反馈：
 *      · 「说得对」→ 记为有用，设置里能看到哪些规则真正帮上了忙；
 *      · 「别再报」→ 按作品生效，之后同类问题从判定结果里过滤掉。
 *
 * 过滤发生在「判定之后、改写之前」：被作者免报的问题既不会再显示，
 * 也不会触发自动改写。作者随时可以在设置里撤回。
 */

const crypto = require('crypto');
const { all, get, run } = require('../../database');
const review = require('./qualityReview');

const now = () => new Date().toISOString();

/** 趋势里最多返回最近多少次。 */
const MAX_RECENT = 30;
/** 高频问题榜最多列几条。 */
const MAX_TOP_RULES = 5;

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch (err) {
    return fallback;
  }
}

function toRun(row) {
  return {
    id: row.id,
    chapterId: row.chapter_id || '',
    chapterSeq: Number(row.chapter_seq) || 0,
    chapterTitle: row.chapter_title || '',
    messageId: row.message_id || '',
    passed: Boolean(row.passed),
    rounds: Number(row.rounds) || 0,
    totalFindings: Number(row.total_findings) || 0,
    unresolved: Number(row.unresolved) || 0,
    fixed: Number(row.fixed) || 0,
    rules: parseJson(row.rules_json, []),
    createdAt: row.created_at,
  };
}

/**
 * 存一次自审结果。
 *
 * 失败只返回 null，绝不能影响正文交付。
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {string} [params.chapterId]
 * @param {string} [params.messageId]
 * @param {Object} params.review qualityReview.summarize 的结果
 * @returns {Promise<Object|null>}
 */
async function recordRun({ userId, workId, chapterId = '', messageId = '', review: report }) {
  if (!userId || !workId || !report || typeof report !== 'object') return null;

  try {
    let seq = 0;
    let title = '';
    if (chapterId) {
      const chapter = await get(
        'SELECT seq, title FROM chapters WHERE id = ? AND work_id = ?',
        [chapterId, workId]
      );
      if (chapter) {
        seq = Number(chapter.seq) || 0;
        title = chapter.title || '';
      }
    }

    const stats = report.stats || {};
    const findings = (Array.isArray(report.findings) ? report.findings : []).map((item) => ({
      key: item.key || review.findingKeyOf(item),
      ruleId: item.ruleId,
      ruleName: item.ruleName || '',
      paragraphIndex: Number.isInteger(item.paragraphIndex) ? item.paragraphIndex : null,
      evidence: String(item.evidence || '').slice(0, 300),
      // 门禁类记录带完整原因（自审意见没有这个字段时为空串），
      // 前端从历史记录里也要能看清「为什么判草稿」。
      detail: String(item.detail || '').slice(0, 800),
      suggestion: String(item.suggestion || '').slice(0, 500),
      severity: item.severity || '',
      status: item.status || 'open',
    }));

    const id = crypto.randomUUID();
    const createdAt = now();
    await run(
      `INSERT INTO quality_runs
         (id, user_id, work_id, chapter_id, message_id, chapter_seq, chapter_title,
          passed, rounds, total_findings, unresolved, fixed, rules_json, findings_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        userId,
        workId,
        chapterId || null,
        messageId || '',
        seq,
        title,
        report.passed ? 1 : 0,
        Number(report.rounds) || 0,
        Number(stats.totalFindings) || findings.length,
        Number(stats.unresolvedFindings) || 0,
        Number(stats.fixedFindings) || 0,
        JSON.stringify(
          (Array.isArray(report.rules) ? report.rules : []).map((rule) => ({
            id: rule.id,
            name: rule.name,
            status: rule.status,
          }))
        ),
        JSON.stringify(findings),
        createdAt,
      ]
    );

    return { id, createdAt, findings };
  } catch (err) {
    console.error('[quality] 自审记录保存失败（不影响交付）:', err.message);
    return null;
  }
}

/**
 * 当前在生效的免报偏好。
 *
 * @returns {Promise<{rules: Object<string, object>, findings: Map<string, object>}>}
 *   rules: ruleId -> 反馈行；findings: findingKey -> 反馈行
 */
async function activeMutes({ workId, userId }) {
  const rules = {};
  const findings = new Map();
  if (!workId || !userId) return { rules, findings };

  const rows = await all(
    `SELECT * FROM quality_feedback
     WHERE work_id = ? AND user_id = ? AND verdict = 'irrelevant' AND active = 1`,
    [workId, userId]
  ).catch(() => []);

  for (const row of rows) {
    if (row.scope === 'rule') {
      rules[row.rule_id] = row;
    } else if (row.finding_key) {
      findings.set(row.finding_key, row);
    }
  }
  return { rules, findings };
}

/**
 * 按作者偏好过滤判定结果。
 *
 * 必须在「记录 seenFindings / 决定改写」之前调用，否则被免报的问题
 * 仍会触发自动修改，也还是会出现在趋势统计里。
 *
 * @param {Array} findings 判定结果（需有 ruleId / evidence / paragraphIndex）
 * @param {{rules?: Object, findings?: Map}} mutes activeMutes 的结果
 * @returns {{findings: Array, muted: Array}}
 */
function applyMutes(findings, mutes) {
  const source = Array.isArray(findings) ? findings : [];
  const rules = (mutes && mutes.rules) || {};
  const mutedKeys = (mutes && mutes.findings) || new Map();
  const kept = [];
  const muted = [];

  for (const finding of source) {
    if (!finding || !finding.ruleId) continue;
    const key = review.findingKeyOf(finding);
    if (rules[finding.ruleId] || mutedKeys.has(key)) {
      muted.push({ ...finding, key });
      continue;
    }
    kept.push(finding);
  }
  return { findings: kept, muted };
}

/**
 * 提交一条意见的反馈。
 *
 * 「别再报」默认只免报这一条（scope=finding）；
 * 选择「这类都别报」时 scope=rule，整类规则在本作品内免报。
 * 再次提交同类反馈视为更新，不重复堆叠。
 */
async function submitFeedback({
  userId,
  workId,
  runId = '',
  ruleId,
  ruleName = '',
  findingKey = '',
  evidence = '',
  verdict,
  scope = 'finding',
}) {
  if (!userId || !workId) return { ok: false, reason: 'missing' };
  if (!ruleId) return { ok: false, reason: 'rule' };
  if (!['useful', 'irrelevant'].includes(verdict)) return { ok: false, reason: 'verdict' };
  if (!['finding', 'rule'].includes(scope)) scope = 'finding';
  // 「有用」不产生免报，scope 没有意义，统一按 finding 记。
  if (verdict === 'useful') scope = 'finding';
  // 只免报这一条却没有指纹：无法稳定认出同一条，拒绝而不是误杀整类。
  if (verdict === 'irrelevant' && scope === 'finding' && !findingKey) {
    return { ok: false, reason: 'finding' };
  }

  const ts = now();
  const existing = await get(
    `SELECT * FROM quality_feedback
     WHERE user_id = ? AND work_id = ? AND rule_id = ? AND verdict = ?
       AND scope = ? AND finding_key = ?
     ORDER BY created_at DESC LIMIT 1`,
    [userId, workId, ruleId, verdict, scope, findingKey || '']
  ).catch(() => null);

  if (existing) {
    // 同一选择重复点：保持生效，只更新时间。
    await run('UPDATE quality_feedback SET active = 1, updated_at = ? WHERE id = ?', [
      ts,
      existing.id,
    ]);
    return { ok: true, id: existing.id, active: true };
  }

  const id = crypto.randomUUID();
  await run(
    `INSERT INTO quality_feedback
       (id, user_id, work_id, run_id, rule_id, rule_name, finding_key, evidence,
        verdict, scope, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      id,
      userId,
      workId,
      runId || '',
      ruleId,
      ruleName || '',
      findingKey || '',
      String(evidence || '').slice(0, 300),
      verdict,
      scope,
      ts,
      ts,
    ]
  );
  return { ok: true, id, active: true };
}

/** 撤回一条反馈（免报立刻失效，历史行保留）。 */
async function revokeFeedback({ userId, id }) {
  if (!userId || !id) return false;
  const result = await run(
    'UPDATE quality_feedback SET active = 0, updated_at = ? WHERE id = ? AND user_id = ?',
    [now(), id, userId]
  );
  return Boolean(result && result.changes);
}

/**
 * 设置页的反馈与偏好列表。
 * 只返回在生效的；历史撤销记录不占界面。
 */
async function listFeedback({ userId, workId }) {
  if (!userId || !workId) return [];
  const rows = await all(
    `SELECT * FROM quality_feedback
     WHERE user_id = ? AND work_id = ? AND active = 1
     ORDER BY created_at DESC LIMIT 100`,
    [userId, workId]
  );
  return rows.map((row) => ({
    id: row.id,
    runId: row.run_id || '',
    ruleId: row.rule_id,
    ruleName: row.rule_name || row.rule_id,
    findingKey: row.finding_key || '',
    evidence: row.evidence || '',
    verdict: row.verdict,
    scope: row.scope,
    createdAt: row.created_at,
  }));
}

/**
 * 质量趋势。
 *
 * 通过率按「最近 N 次里通过的比例」算，不按规则数平均——
 * 作者关心的是「这一章一次过了没有」，不是九条规则各算半次。
 * 高频问题按未解决条数排，指出最常卡住的是哪一类。
 */
async function getTrends({ userId, workId, limit = MAX_RECENT }) {
  const empty = {
    totalRuns: 0,
    passRate: null,
    recent: [],
    topRules: [],
    feedback: { useful: 0, mutedFindings: 0, mutedRules: [] },
    // 无记录时给一句实话，不画一个 0% 假装质量很差。
    note: '还没有自审记录。开启「写完自动自审并修改」并写出一章后，这里会出现趋势。',
  };
  if (!userId || !workId) return empty;

  const safeLimit = Math.min(MAX_RECENT, Math.max(5, Number(limit) || MAX_RECENT));
  const rows = await all(
    `SELECT * FROM quality_runs WHERE user_id = ? AND work_id = ?
     ORDER BY created_at DESC LIMIT ?`,
    [userId, workId, safeLimit]
  ).catch(() => []);

  const feedbackRows = await all(
    `SELECT * FROM quality_feedback WHERE user_id = ? AND work_id = ? AND active = 1`,
    [userId, workId]
  ).catch(() => []);

  if (!rows.length) {
    return {
      ...empty,
      feedback: summarizeFeedback(feedbackRows),
    };
  }

  const chronological = [...rows].reverse();
  const passed = rows.filter((row) => row.passed).length;

  // 高频问题：只统计未解决的，已自动改好的不算「反复卡住」。
  const byRule = new Map();
  for (const row of rows) {
    const findings = parseJson(row.findings_json, []);
    for (const finding of findings) {
      if (finding.status === 'fixed') continue;
      const ruleId = finding.ruleId || '';
      const entry = byRule.get(ruleId) || {
        ruleId,
        ruleName: finding.ruleName || ruleId,
        count: 0,
        chapters: new Set(),
      };
      entry.count += 1;
      if (row.chapter_seq) entry.chapters.add(row.chapter_seq);
      byRule.set(ruleId, entry);
    }
  }
  const topRules = [...byRule.values()]
    .map((entry) => ({
      ruleId: entry.ruleId,
      ruleName: entry.ruleName,
      count: entry.count,
      chapterCount: entry.chapters.size,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_TOP_RULES);

  return {
    totalRuns: Number(
      (
        await get('SELECT COUNT(*) AS n FROM quality_runs WHERE user_id = ? AND work_id = ?', [
          userId,
          workId,
        ]).catch(() => ({ n: rows.length }))
      ).n
    ),
    // 样本太少时仍如实给比例，但界面会标明次数，避免把 1 次当成趋势。
    passRate: Math.round((passed / rows.length) * 100),
    sampleSize: rows.length,
    recent: chronological.map(toRun),
    topRules,
    feedback: summarizeFeedback(feedbackRows),
    note: '',
  };
}

function summarizeFeedback(rows) {
  const useful = rows.filter((row) => row.verdict === 'useful').length;
  const muted = rows.filter((row) => row.verdict === 'irrelevant');
  const ruleMap = new Map();
  for (const row of muted) {
    if (row.scope !== 'rule') continue;
    if (!ruleMap.has(row.rule_id)) {
      ruleMap.set(row.rule_id, {
        id: row.id,
        ruleId: row.rule_id,
        ruleName: row.rule_name || row.rule_id,
        scope: 'rule',
      });
    }
  }
  // 单条免报也要能在设置里逐条恢复，不能只给一个数字。
  const mutedFindingItems = muted
    .filter((row) => row.scope === 'finding')
    .map((row) => ({
      id: row.id,
      ruleId: row.rule_id,
      ruleName: row.rule_name || row.rule_id,
      evidence: row.evidence || '',
      createdAt: row.created_at,
      scope: 'finding',
    }));
  return {
    useful,
    mutedFindings: mutedFindingItems.length,
    mutedFindingItems,
    mutedRules: [...ruleMap.values()],
  };
}

module.exports = {
  MAX_RECENT,
  recordRun,
  activeMutes,
  applyMutes,
  submitFeedback,
  revokeFeedback,
  listFeedback,
  getTrends,
  toRun,
};
