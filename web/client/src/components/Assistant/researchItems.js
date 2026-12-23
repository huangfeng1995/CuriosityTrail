/**
 * 资料员现场查：结果到界面/正文的纯函数。
 *
 * 可信档的文案、能不能引用、插入的引用块长什么样、存素材时提交什么，
 * 都集中在这里，前端单测直接覆盖，界面组件只负责渲染。
 */

export const TRUST_META = {
  sourced: { label: '有出处', tone: 'is-sourced' },
  inferable: { label: '可推定', tone: 'is-inferable' },
  missing: { label: '查不到', tone: 'is-missing' },
};

export function trustMeta(item) {
  return TRUST_META[item && item.confidence] || TRUST_META.missing;
}

/** 查不到的条目不能插进正文，也不能当事实约束。 */
export function canUse(item) {
  return Boolean(item) && item.confidence !== 'missing' && Boolean(item.claim);
}

/** 正文里那句可引用的文字：优先用核对过的原文摘句。 */
export function quoteOf(item) {
  if (!item) return '';
  return String(item.quote || '').trim() || String(item.claim || '').trim();
}

/**
 * 插入正文的引用块。
 *
 * 有出处：正文放引用原文，来源单独存进块的 source 字段，导出时带来源；
 * 可推定：正文放结论，来源写「据上下文推定」，不冒充出处。
 */
export function citationBlock(item) {
  if (!canUse(item)) return null;
  const content = `「${quoteOf(item)}」`;
  const source = item.confidence === 'sourced'
    ? [item.sourceTitle, item.sourceUrl].filter(Boolean).join(' · ') || '素材库'
    : '据上下文推定，没有现成出处';
  return { type: 'citation', content, source };
}

/** 「只取事实」写进本章任务书的「必须保留」：是约束，不是引文。 */
export function factConstraint(item) {
  if (!canUse(item)) return '';
  const source = item.confidence === 'sourced' && item.sourceTitle
    ? `（出处：${item.sourceTitle}）`
    : '';
  return `事实：${String(item.claim || '').trim()}${source}`;
}

/** 把事实追加进任务书的「必须保留」，已有同样一句就不重复写。 */
export function appendMustKeep(mustKeep, line) {
  const current = String(mustKeep || '').trim();
  const next = String(line || '').trim();
  if (!next) return current;
  if (current.includes(next)) return current;
  return current ? `${current}；${next}` : next;
}

/**
 * 「存素材」提交给 /api/materials 的字段。
 *
 * 保守处理：
 *   - 有出处 → sourced，provenance 用来源标题；
 *   - 可推定 → inferable，不挂出处；
 *   - 查不到 → missing，正文首行写「待补：<缺什么>」，不带出处。
 */
export function materialPayload(item, { workId = '' } = {}) {
  if (!item || !item.claim) return null;
  const claim = String(item.claim).trim();
  const confidence = ['sourced', 'inferable', 'missing'].includes(item.confidence)
    ? item.confidence
    : 'inferable';

  if (confidence === 'missing') {
    return {
      title: claim.slice(0, 40),
      body: `待补：${claim}\n${String(item.basis || '').trim()}`.trim(),
      confidence: 'missing',
      provenance: '',
      source: '资料员现场查',
      workId,
    };
  }

  const body = [item.quote, claim, item.basis].filter(Boolean).join('\n');
  return {
    title: (item.sourceTitle || claim).slice(0, 60),
    body,
    confidence,
    provenance: confidence === 'sourced' ? String(item.sourceTitle || '') : '',
    sourceUrl: confidence === 'sourced' ? String(item.sourceUrl || '') : '',
    source: '资料员现场查',
    workId,
  };
}

/** 引用块插在选中段之后；找不到就追加到章末。 */
export function insertionIndex(blocks, blockId) {
  const list = Array.isArray(blocks) ? blocks : [];
  const index = list.findIndex((block) => block && block.id === blockId);
  return index < 0 ? list.length : index + 1;
}
