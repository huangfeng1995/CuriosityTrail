/**
 * 审稿意见的硬伤/建议分层与忽略、申诉（纯函数 + 一次请求）。
 *
 * 意见本体来自助手消息 payload.findings；忽略/申诉结果由服务端存进
 * finding_reviews，读消息时贴回 findings[].review。这里只负责：
 *   - 界面上怎么标（硬伤/建议、已忽略/已申诉）
 *   - 默认展开还是折叠
 *   - 提交前把「必须填理由」挡在本地，少一次无效请求
 */

export const SEVERITY_LABEL = {
  hard: '硬伤',
  advice: '建议',
};

export const REVIEW_LABEL = {
  ignored: '已忽略',
  appealed: '已申诉',
};

/** 服务端没标 severity 的旧意见一律当建议。 */
export function severityOf(finding) {
  return finding && finding.severity === 'hard' ? 'hard' : 'advice';
}

export function severityLabel(finding) {
  return SEVERITY_LABEL[severityOf(finding)];
}

/** 硬伤默认展开，建议默认折叠：作者先看必须处理的。 */
export function defaultExpanded(finding) {
  return severityOf(finding) === 'hard';
}

export function reviewOf(finding) {
  const review = finding && finding.review;
  return review && typeof review === 'object' ? review : null;
}

export function isIgnored(finding) {
  return reviewOf(finding)?.verdict === 'ignored';
}

export function isAppealed(finding) {
  return reviewOf(finding)?.verdict === 'appealed';
}

/**
 * 校验理由：忽略和申诉都要写一句，空理由不提交。
 * 拒绝（不采纳）与已解决不需要理由——它们不改正文，也不要求作者解释。
 * @returns {string} 错误文案；空串表示可以提交
 */
export function validateReason(reason, verdict) {
  const text = String(reason || '').trim();
  if (verdict === 'rejected' || verdict === 'resolved' || verdict === 'open') return '';
  if (!text) {
    return verdict === 'appealed' ? '说说你的申诉理由' : '说说为什么忽略这一条';
  }
  if (text.length > 1000) return '理由太长了，1000 字以内就好';
  return '';
}

/** 组装提交体：保持一致的消息/意见 id，方便前端把结果贴回对应条目。 */
export function buildReviewPayload({ messageId, findingId, verdict, reason, chapterId, workId }) {
  return {
    messageId: String(messageId || ''),
    findingId: String(findingId || ''),
    verdict,
    reason: String(reason || '').trim(),
    chapterId: String(chapterId || ''),
    workId: String(workId || ''),
  };
}

/**
 * 提交一条忽略/申诉。
 *
 * 服务端地址按消息 id 走（与 findings/handled 同一条路径族），
 * 归属校验在服务端做，这里不额外判断。
 */
export async function submitFindingReview({ messageId, findingId, verdict, reason, chapterId }) {
  const res = await fetch(
    `/api/ai/messages/${encodeURIComponent(messageId)}/findings/review`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(
        buildReviewPayload({ messageId, findingId, verdict, reason, chapterId })
      ),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '没记下来，稍后再试');
  return data;
}
