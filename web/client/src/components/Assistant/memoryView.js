/**
 * 右栏记忆面板的显示口径。
 *
 * 这几条规则以前散在 JSX 里：面板显不显示、剔除后还剩几条、重新生成能不能点。
 * 抽成纯函数是为了让 node --test 直接钉住边界——剔除全部记忆后
 * 面板不能整块消失，否则「重新生成」入口也跟着没了。
 */

/**
 * 去掉已剔除的条目。
 *
 * @param {Array} refs 本轮召回的 refs
 * @param {Array<string>} excludedIds 已剔除的 ref id 列表
 * @returns {Array}
 */
export function visibleRefs(refs, excludedIds) {
  const list = Array.isArray(refs) ? refs : [];
  const excluded = new Set(Array.isArray(excludedIds) ? excludedIds : []);
  return list.filter((ref) => ref && !excluded.has(ref.id));
}

/**
 * 面板是否还要渲染。
 *
 * 只要还有可见条目，或者已有剔除记录（要显示「已剔除 N 条」摘要），
 * 面板就保留。「重新生成」入口挂在面板里，不能跟着最后一条一起消失。
 *
 * @param {Array} refs
 * @param {Array<string>} excludedIds
 * @returns {boolean}
 */
export function panelVisible(refs, excludedIds) {
  if (visibleRefs(refs, excludedIds).length > 0) return true;
  return Array.isArray(excludedIds) && excludedIds.length > 0;
}

/**
 * 「重新生成」能否点击。
 *
 * 重新生成要拿原提问重发，所以只要求这条消息留着 prompt；
 * 是否剔除过记忆不影响入口可用性。
 *
 * @param {object} msg
 * @returns {boolean}
 */
export function regenerateEnabled(msg) {
  return Boolean(msg && String(msg.prompt || '').trim());
}
