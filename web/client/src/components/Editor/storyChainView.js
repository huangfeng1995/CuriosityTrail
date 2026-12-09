/**
 * 事件链面板的展示与校验规则。
 *
 * 单独抽成纯函数，是为了让「AI 拟的」「已确认」「已过期」这些
 * 作者能看到的状态有测试钉住——它们不是样式细节，而是在告诉作者
 * 这份事件链能不能直接用、下一轮会不会被覆盖。
 */

export const SOURCE_LABELS = Object.freeze({
  draft: 'AI 拟的，可改',
  outline: '按本章大纲拆出的',
  confirmed: '已确认',
});

/** 把接口返回的拍表整理成表单需要的四个字段；内部字段不进 UI。 */
export function buildStoryChainView(payload) {
  const rawBeats = payload?.plan?.beats;
  if (!Array.isArray(rawBeats) || !rawBeats.length) {
    return {
      hasPlan: false,
      beats: [],
      source: '',
      sourceLabel: '',
      reusable: false,
      stale: false,
      summary: '',
    };
  }

  const beats = rawBeats.map((beat, index) => ({
    id: beat?.id || `B${index + 1}`,
    type: beat?.type || '',
    goal: beat?.goal || '',
    obstacle: beat?.obstacle || '',
    cost: beat?.cost || '',
    endHook: beat?.endHook || '',
  }));
  const source = payload.source || (payload.plan.chainSource === 'outline' ? 'outline' : 'draft');

  return {
    hasPlan: true,
    beats,
    source,
    sourceLabel: SOURCE_LABELS[source] || '',
    reusable: payload.reusable !== false,
    stale: payload.reusable === false,
    summary: beats
      .map((beat) => beat.goal)
      .filter(Boolean)
      .slice(0, 2)
      .join(' → '),
  };
}

/**
 * 保存前校验。只要求每拍有目标，且拍数在 4–8 之间——
 * 与服务端 planStore.updateChapterPlan 的边界保持一致。
 *
 * @returns {string} 错误文案；空串表示可以保存
 */
export function validateStoryChain(beats) {
  const rows = Array.isArray(beats) ? beats : [];
  if (rows.length < 4 || rows.length > 8) {
    return '事件链需要 4–8 拍';
  }
  const emptyIndex = rows.findIndex((beat) => !String(beat?.goal || '').trim());
  if (emptyIndex !== -1) {
    return `第 ${emptyIndex + 1} 拍还没有写「要达成什么」`;
  }
  return '';
}
