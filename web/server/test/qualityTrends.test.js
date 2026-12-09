'use strict';

/**
 * 质量趋势与反馈沉淀。
 *
 * 覆盖：
 *   1. 自审结果留档：趋势里能看到通过/未通过、最近章节、高频问题；
 *   2. 反馈「别再报这一条 / 这类都别报」后，判定结果被过滤；
 *   3. 撤回后恢复报告；
 *   4. 「有用」只作为正面反馈计数，不产生免报；
 *   5. 别人的作品不能看、不能反馈、不能撤回。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const { setupTempEnv, startServer } = require('./helpers');

const env = setupTempEnv();

const app = require('../app');
const { ready, run, get } = require('../database');
const trends = require('../services/agent/qualityTrends');
const review = require('../services/agent/qualityReview');

let server;
let userId;
let workId;
let otherWorkId;
const now = () => new Date().toISOString();

const RULE = 'emotionAction';

function finding(overrides = {}) {
  const base = {
    ruleId: RULE,
    ruleName: '情绪由动作和物件承担',
    paragraphIndex: 2,
    evidence: '她感到非常伤心。',
    suggestion: '把伤心落到动作或物件上。',
    severity: 'block',
    status: 'open',
  };
  return { ...base, ...overrides, key: review.findingKeyOf({ ...base, ...overrides }) };
}

function fakeReport({ passed = false, findings = [], rules } = {}) {
  return {
    enabled: true,
    rounds: passed ? 0 : 1,
    maxRounds: 2,
    passed,
    rules:
      rules ||
      review.RULE_DEFS.map((rule) => ({
        id: rule.id,
        name: rule.name,
        status: rule.id === RULE && findings.length ? 'fail' : 'pass',
      })),
    findings,
    warnings: [],
    stats: {
      totalFindings: findings.length,
      blockFindings: findings.filter((item) => item.severity === 'block').length,
      warnFindings: 0,
      fixedFindings: 0,
      unresolvedFindings: findings.length,
    },
  };
}

test.before(async () => {
  await ready;
  server = await startServer(app);
  userId = (await get('SELECT id FROM users WHERE phone = ?', [server.phone])).id;

  const stamp = now();
  workId = 'quality-trend-work';
  otherWorkId = 'quality-trend-other';
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '趋势测试', '', '', '', 0, ?, ?)`,
    [workId, userId, stamp, stamp]
  );

  const other = await server.loginAs('13900000003');
  const otherUser = await get('SELECT id FROM users WHERE phone = ?', ['13900000003']);
  await run(
    `INSERT INTO works (id, user_id, title, genre, synopsis, outline, target_words, created_at, modified_at)
     VALUES (?, ?, '别人的作品', '', '', '', 0, ?, ?)`,
    [otherWorkId, otherUser.id, stamp, stamp]
  );
  void other;

  for (const [id, seq, title] of [
    ['qt-ch-1', 1, '第一章'],
    ['qt-ch-2', 2, '第二章'],
    ['qt-ch-3', 3, '第三章'],
  ]) {
    await run(
      `INSERT INTO chapters (id, work_id, title, content, seq, status, word_count, created_at, modified_at)
       VALUES (?, ?, ?, '', ?, 'draft', 0, ?, ?)`,
      [id, workId, title, seq, stamp, stamp]
    );
  }
});

test.after(async () => {
  if (server) await server.close();
  env.cleanup();
});

test('没有记录时如实说明，不画一个 0% 假装质量很差', async () => {
  const result = await trends.getTrends({ userId, workId });
  assert.strictEqual(result.totalRuns, 0);
  assert.strictEqual(result.passRate, null);
  assert.match(result.note, /还没有自审记录/);
});

test('留档后：通过率按「整章是否一次过」算，高频问题按未解决条数排', async () => {
  const open = finding();
  const fixed = finding({
    evidence: '她攥紧了袖口。',
    paragraphIndex: 5,
    status: 'fixed',
  });

  await trends.recordRun({
    userId,
    workId,
    chapterId: 'qt-ch-1',
    messageId: 'm1',
    review: fakeReport({ passed: true, findings: [fixed] }),
  });
  await trends.recordRun({
    userId,
    workId,
    chapterId: 'qt-ch-2',
    messageId: 'm2',
    review: fakeReport({ passed: false, findings: [open] }),
  });
  await trends.recordRun({
    userId,
    workId,
    chapterId: 'qt-ch-3',
    messageId: 'm3',
    review: fakeReport({ passed: false, findings: [open] }),
  });

  const result = await trends.getTrends({ userId, workId });
  assert.strictEqual(result.totalRuns, 3);
  assert.strictEqual(result.passRate, 33);
  assert.strictEqual(result.recent.length, 3);
  // 最近的在最后（按时间正序给前端画趋势），第三章排末尾。
  assert.strictEqual(result.recent[2].chapterSeq, 3);

  assert.strictEqual(result.topRules.length, 1);
  assert.strictEqual(result.topRules[0].ruleId, RULE);
  assert.strictEqual(result.topRules[0].count, 2, '已自动改好的那条不算反复卡住');
  assert.strictEqual(result.topRules[0].chapterCount, 2);
});

test('「别再报这一条」只过滤同规则同摘句的意见，撤回后恢复', async () => {
  const one = finding({ evidence: '她感到非常伤心。' });
  const another = finding({ evidence: '他心里十分愤怒。', paragraphIndex: 4 });
  const mutesBefore = await trends.activeMutes({ userId, workId });
  assert.strictEqual(trends.applyMutes([one, another], mutesBefore).findings.length, 2);

  const submitted = await trends.submitFeedback({
    userId,
    workId,
    ruleId: RULE,
    ruleName: '情绪由动作和物件承担',
    findingKey: one.key,
    evidence: one.evidence,
    verdict: 'irrelevant',
    scope: 'finding',
  });
  assert.strictEqual(submitted.ok, true);

  const mutes = await trends.activeMutes({ userId, workId });
  const filtered = trends.applyMutes([one, another], mutes);
  assert.strictEqual(filtered.findings.length, 1);
  assert.strictEqual(filtered.findings[0].evidence, '他心里十分愤怒。');
  assert.strictEqual(filtered.muted.length, 1);

  const list = await trends.listFeedback({ userId, workId });
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].scope, 'finding');

  const withMute = await trends.getTrends({ userId, workId });
  assert.strictEqual(withMute.feedback.mutedFindings, 1);
  assert.strictEqual(withMute.feedback.mutedFindingItems.length, 1);
  assert.strictEqual(withMute.feedback.mutedFindingItems[0].id, submitted.id);
  assert.match(withMute.feedback.mutedFindingItems[0].evidence, /非常伤心/);

  assert.strictEqual(await trends.revokeFeedback({ userId, id: submitted.id }), true);
  const afterRevoke = await trends.activeMutes({ userId, workId });
  assert.strictEqual(trends.applyMutes([one], afterRevoke).findings.length, 1);
});

test('「这类都别报」按规则整类免报，设置里能看到并撤回', async () => {
  const one = finding();
  const otherRule = finding({ ruleId: 'chapterHook', ruleName: '章末钩子' });

  const submitted = await trends.submitFeedback({
    userId,
    workId,
    ruleId: RULE,
    ruleName: '情绪由动作和物件承担',
    verdict: 'irrelevant',
    scope: 'rule',
  });
  assert.strictEqual(submitted.ok, true);

  const mutes = await trends.activeMutes({ userId, workId });
  const filtered = trends.applyMutes([one, otherRule], mutes);
  assert.strictEqual(filtered.findings.length, 1);
  assert.strictEqual(filtered.findings[0].ruleId, 'chapterHook');

  const result = await trends.getTrends({ userId, workId });
  assert.strictEqual(result.feedback.mutedRules.length, 1);
  assert.strictEqual(result.feedback.mutedRules[0].ruleId, RULE);

  await trends.revokeFeedback({ userId, id: submitted.id });
  const after = await trends.getTrends({ userId, workId });
  assert.strictEqual(after.feedback.mutedRules.length, 0);
});

test('「说得对」只计入有用数，不产生任何免报', async () => {
  const one = finding();
  const submitted = await trends.submitFeedback({
    userId,
    workId,
    ruleId: RULE,
    findingKey: one.key,
    verdict: 'useful',
  });
  assert.strictEqual(submitted.ok, true);

  const mutes = await trends.activeMutes({ userId, workId });
  assert.strictEqual(trends.applyMutes([one], mutes).findings.length, 1);

  const result = await trends.getTrends({ userId, workId });
  assert.ok(result.feedback.useful >= 1);
});

test('缺少指纹时不能「只免报这一条」，避免误杀整类', async () => {
  const result = await trends.submitFeedback({
    userId,
    workId,
    ruleId: RULE,
    verdict: 'irrelevant',
    scope: 'finding',
    findingKey: '',
  });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'finding');
});

test('路由：趋势可读；别人的作品 404；反馈与撤回都校验归属', async () => {
  const mine = await server.request(`/api/quality/trends?workId=${workId}`);
  assert.strictEqual(mine.status, 200);
  const body = await mine.json();
  assert.ok(body.totalRuns >= 3);

  const denied = await server.request(`/api/quality/trends?workId=${otherWorkId}`);
  assert.strictEqual(denied.status, 404);

  const feedbackDenied = await server.request('/api/quality/feedback', {
    method: 'POST',
    body: {
      workId: otherWorkId,
      ruleId: RULE,
      verdict: 'irrelevant',
      scope: 'rule',
    },
  });
  assert.strictEqual(feedbackDenied.status, 404);

  // 别人的反馈 id 不能撤回：先给同一作品插一条别人的反馈。
  const foreignId = crypto.randomUUID();
  const foreignUser = await get('SELECT id FROM users WHERE phone = ?', ['13900000003']);
  const stamp = now();
  await run(
    `INSERT INTO quality_feedback
       (id, user_id, work_id, rule_id, rule_name, finding_key, evidence, verdict, scope, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, '', '', '', 'irrelevant', 'rule', 1, ?, ?)`,
    [foreignId, foreignUser.id, workId, 'chapterHook', stamp, stamp]
  );
  const revoked = await server.request('/api/quality/feedback/revoke', {
    method: 'POST',
    body: { id: foreignId },
  });
  assert.strictEqual(revoked.status, 404);
  const still = await get('SELECT active FROM quality_feedback WHERE id = ?', [foreignId]);
  assert.strictEqual(still.active, 1);

  const badVerdict = await server.request('/api/quality/feedback', {
    method: 'POST',
    body: { workId, ruleId: RULE, verdict: 'whatever' },
  });
  assert.strictEqual(badVerdict.status, 400);
});
