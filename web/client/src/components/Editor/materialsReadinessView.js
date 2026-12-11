/**
 * 本章素材体检的展示规则。
 *
 * 写作页只给一行徽标：齐备 / 缺几项 / 还没法查。
 * 具体缺什么、谁来补，都在设置页「素材准备」里看，不在写作页展开。
 * 抽成纯函数是为了让「一行徽标」这件事有测试钉住：
 * 它不是样式细节，而是在告诉作者这一章能不能直接开写。
 */

/** 四类素材的固定展示顺序，与服务端 readiness.CATEGORIES 一致。 */
export const CATEGORY_ORDER = Object.freeze([
  'motivation',
  'setting',
  'foreshadow',
  'previous',
]);

export const STATUS_LABELS = Object.freeze({
  ready: '齐备',
  gap: '有缺口',
  prepared: '已备好',
  na: '不适用',
});

export const FIX_LABELS = Object.freeze({
  agent: 'agent 可以自己补',
  author: '需要你来补',
});

/** 回填建议写的是卡片上的哪个字段。 */
export const FILL_FIELD_LABELS = Object.freeze({
  goal: '动机',
  identity: '身份',
  content: '内容',
});

/** 回填目标类型的说法。 */
export const FILL_TARGET_LABELS = Object.freeze({
  character: '人物卡',
  setting: '设定',
  foreshadow: '伏笔卡',
});

/** 补齐没成功时给作者看的原因。不暴露技术词。 */
export const PREPARE_REASON_LABELS = Object.freeze({
  nothing_to_do: '没有 agent 能补的缺口',
  provider: '还没配置模型，先把模型配好再来补',
  invalid: 'agent 这次没整理出可用内容，缺口保持原样',
  timeout: 'agent 整理超时了，缺口保持原样',
  error: 'agent 整理失败，缺口保持原样',
  save: '整理结果没能进素材库，缺口保持原样',
  chapter: '章节不存在',
  missing: '缺少必要信息',
});

function gapsOf(category) {
  return Array.isArray(category?.gaps) ? category.gaps : [];
}

/**
 * 写作页的一行徽标。
 *
 * @param {Object} report /materials/readiness 的返回
 * @returns {{text: string, tone: 'ok'|'warn'|'idle', title: string}}
 */
export function readinessBadge(report) {
  if (!report || !Array.isArray(report.categories)) {
    return { text: '', tone: 'idle', title: '' };
  }
  const prepared = Number(report.preparedCount) || 0;
  if (report.ready) {
    if (prepared > 0) {
      return {
        text: `本章素材已备好（${prepared} 项由 agent 备好）`,
        tone: 'ok',
        title: 'agent 整理的条目在素材库里，随时可撤；撤了体检会回到缺口。',
      };
    }
    return {
      text: '本章素材齐备',
      tone: 'ok',
      title: '人物动机、设定事实、伏笔台账、上一章结束状态都齐了，可以直接开写。',
    };
  }
  const count = Number(report.gapCount) || 0;
  const uncovered = (report.gaps || []).filter((item) => !item?.prepared);
  const labels = [
    ...new Set(uncovered.map((item) => item?.categoryLabel).filter(Boolean)),
  ];
  // 只剩「已提回填建议、等你确认」时，别再催作者去补：球在他脚下。
  if (count > 0 && uncovered.length > 0 && uncovered.every((item) => item?.pendingFill)) {
    return {
      text: `本章素材有 ${count} 项等你确认`,
      tone: 'warn',
      title: 'agent 已经提了回填建议，确认后才写进卡片；开写前会自动再体检一次。',
    };
  }
  return {
    text: `本章素材缺 ${count} 项`,
    tone: 'warn',
    title: `缺：${labels.join('、')}。开写前 agent 会自动补能补的部分。`,
  };
}

/**
 * 设置页明细：四类按固定顺序排，缺口按「谁来补」分两组。
 *
 * @param {Object} report
 * @returns {{ready: boolean, gapCount: number, preparedCount: number, categories: Array,
 *            agentCount: number, authorCount: number, confirmCount: number}}
 */
export function buildReadinessView(report) {
  const categories = CATEGORY_ORDER.map((key) => {
    const found = (report?.categories || []).find((item) => item?.key === key);
    return {
      key,
      label: found?.label || '',
      status: found?.status || 'na',
      statusLabel: STATUS_LABELS[found?.status] || STATUS_LABELS.na,
      checked: Number(found?.checked) || 0,
      note: found?.note || '',
      gaps: gapsOf(found).map((item) => ({
        what: item?.what || '',
        why: item?.why || '',
        fix: item?.fix === 'author' ? 'author' : 'agent',
        fixLabel: FIX_LABELS[item?.fix === 'author' ? 'author' : 'agent'],
        prepared: Boolean(item?.prepared),
        preparedTitle: item?.preparedTitle || '',
        pendingFill: Boolean(item?.pendingFill),
      })),
    };
  });

  const allGaps = categories.flatMap((item) => item.gaps);
  return {
    ready: Boolean(report?.ready),
    gapCount: Number(report?.gapCount) || 0,
    preparedCount: allGaps.filter((item) => item.prepared).length,
    categories,
    // 只数还没备好的：已经备好的不该再让 agent 跑一遍。
    // 已提回填建议、等作者确认的也不数：再跑一遍只是重复劳动。
    agentCount: allGaps.filter(
      (item) => item.fix === 'agent' && !item.prepared && !item.pendingFill
    ).length,
    authorCount: allGaps.filter((item) => item.fix === 'author' && !item.prepared).length,
    confirmCount: allGaps.filter((item) => !item.prepared && item.pendingFill).length,
  };
}

/**
 * 补齐回执：告诉作者这次 agent 做了什么、哪些没做成。
 *
 * @param {Object} result /materials/prepare 的返回
 * @returns {{tone: 'success'|'info'|'warning', title: string, lines: string[],
 *            pending: number, action: string}}
 */
export function prepareReceipt(result) {
  if (!result || typeof result !== 'object') {
    return { tone: 'warning', title: '这次没有补成', lines: [], pending: 0, action: '' };
  }

  const lines = [];
  const searched = Number(result.searchQueries) > 0;
  const pending = Number(result.pending) || 0;

  if (result.summaryGenerated) {
    lines.push('已补上上一章摘要');
  }
  if (searched) {
    lines.push(`联网查了 ${result.searchQueries} 次，命中 ${Number(result.searchHits) || 0} 条网页`);
  }
  if (result.searchUnavailable) {
    lines.push('没配联网检索：这次只从作品材料里推断整理，没有查外部资料');
  }
  for (const item of result.created || []) {
    if (item.status === 'pending') {
      lines.push(`入库：${item.title}（有出处，待你确认后才进写作检索）`);
    } else if (item.confidence === 'missing') {
      lines.push(`入库：${item.title}（查不到，已标待补）`);
    } else {
      lines.push(`入库：${item.title}（可推定）`);
    }
  }
  for (const item of result.fills || []) {
    const target = FILL_TARGET_LABELS[item.targetKind] || '卡片';
    const field = item.field ? `的${FILL_FIELD_LABELS[item.field] || item.field}` : '';
    lines.push(`回填建议：${target}「${item.title}」${field}（在下面，确认后才写进去）`);
  }
  for (const item of result.fillsSkipped || []) {
    lines.push(`没提回填建议：${item.title}（${item.reason}）`);
  }
  for (const item of result.merged || []) {
    lines.push(`合并到已有条目：${item.title}`);
  }
  for (const item of result.rejected || []) {
    lines.push(`没采纳：${item.title}（${item.reason}）`);
  }
  if (Number(result.downgraded) > 0) {
    lines.push(
      searched
        ? `有 ${result.downgraded} 条的出处对不上本次检索结果，已按可推定入库`
        : `有 ${result.downgraded} 条自称有出处，这次没做外部查证，已按可推定入库`
    );
  }
  if (pending > 0) {
    lines.push(`还有 ${pending} 条等你确认：确认前 agent 写作时用不到它们`);
  }

  const action = pending > 0 ? `去素材库确认这 ${pending} 条` : '去素材库逐条看、可撤';

  if (!result.ok) {
    return {
      tone: 'warning',
      title: PREPARE_REASON_LABELS[result.reason] || '这次没有补成，缺口保持原样',
      lines,
      pending,
      action,
    };
  }
  if (result.reason === 'nothing_to_do') {
    return { tone: 'info', title: PREPARE_REASON_LABELS.nothing_to_do, lines, pending, action };
  }
  if (!lines.length) {
    return {
      tone: 'info',
      title: result.summary || '这次没有可入库的内容',
      lines,
      pending,
      action,
    };
  }
  return {
    tone: 'success',
    title: result.summary || '已整理进素材库，随时可撤',
    lines,
    pending,
    action,
  };
}
