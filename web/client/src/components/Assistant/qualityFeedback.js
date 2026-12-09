/**
 * 自审意见反馈的纯前端小工具。
 *
 * 反馈分两种：
 *   useful     这条说得对：只计数，不改变以后的判定；
 *   irrelevant 别再报：默认只免报这一条，也可以选「这类都别报」。
 *
 * 这里只负责生成按钮文案与请求体；真正的请求由组件发出，
 * 便于在 node 测试里验证「没有稳定指纹时不能免报单条」这类约束。
 */

export const FEEDBACK_STATE_LABEL = Object.freeze({
  useful: '已记下：这条有用',
  finding: '已记下：这条不再报',
  rule: '已记下：这类以后不再报',
});

/** 反馈后按钮区显示的话。 */
export function feedbackLabel(verdict, scope) {
  if (verdict === 'useful') return FEEDBACK_STATE_LABEL.useful;
  return scope === 'rule' ? FEEDBACK_STATE_LABEL.rule : FEEDBACK_STATE_LABEL.finding;
}

/**
 * 生成提交给服务端的载荷。
 *
 * @param {Object} params
 * @param {string} params.workId
 * @param {string} [params.runId]
 * @param {Object} params.item buildQualityView 里的一条
 * @param {'useful'|'irrelevant'} params.verdict
 * @param {'finding'|'rule'} [params.scope]
 */
export function buildFeedbackPayload({ workId, runId = '', item, verdict, scope = 'finding' }) {
  return {
    workId,
    runId,
    ruleId: item?.ruleId || '',
    ruleName: item?.ruleName || '',
    findingKey: item?.key || '',
    evidence: item?.evidence || '',
    verdict,
    scope: verdict === 'useful' ? 'finding' : scope,
  };
}

/** 这条意见能不能「只免报这一条」：没有指纹时只能整类免报。 */
export function canMuteSingle(item) {
  return Boolean(item && item.key && item.ruleId);
}

/** 提交结果转成作者看得懂的一句话；失败时给可执行提示。 */
export function feedbackResultMessage(result, verdict, scope) {
  if (result && result.ok) {
    return feedbackLabel(verdict, scope);
  }
  return result?.error || '没记下来，稍后再试一次';
}

/** 调接口；失败抛出，由调用方决定怎么提示。 */
export async function submitQualityFeedback(api, payload) {
  const res = await api.post('/quality/feedback', payload);
  return res.data;
}
