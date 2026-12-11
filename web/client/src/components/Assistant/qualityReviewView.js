/**
 * 写后质量自检结果 → 卡片展示结构。
 *
 * 后端给的是结构化判定结果（rules / findings / warnings / passed），
 * 这里是纯函数，只负责翻译成作者看得懂的一句话与可展开的条目，
 * 不出现 JSON、payload、ruleId 这类技术词。
 */
const MAX_ITEMS = 6;

const EMPTY_VIEW = {
  visible: false,
  tone: 'pass',
  headline: '',
  detail: '',
  appliedLabel: '',
  note: '',
  items: [],
};

/** 段落下标 → 「第 N 段」；下标不合法时返回空串，不硬编一个段号。 */
function paragraphLabelOf(index) {
  return Number.isInteger(index) && index >= 0 ? `第 ${index + 1} 段` : '';
}

function severityOf(finding) {
  return finding && finding.severity === 'warn' ? 'warn' : 'fail';
}

function itemOf(finding, forceSeverity) {
  return {
    key: (finding && finding.key) || '',
    ruleId: (finding && finding.ruleId) || '',
    ruleName: (finding && finding.ruleName) || '',
    paragraphLabel: paragraphLabelOf(finding && finding.paragraphIndex),
    evidence: (finding && finding.evidence) || '',
    suggestion: (finding && finding.suggestion) || '',
    severity: forceSeverity || severityOf(finding),
    // 仅用于排序，输出前会去掉。
    _paragraphIndex: finding && finding.paragraphIndex,
  };
}

/** 合并 findings 与 warnings，按「未达标在前、提醒在后」排序并去重。 */
function collectItems(review) {
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const warnings = Array.isArray(review.warnings) ? review.warnings : [];
  const items = [];
  const seen = new Set();

  const push = (finding, forceSeverity) => {
    if (!finding || typeof finding !== 'object') return;
    const key = `${finding.ruleId || ''}::${finding.paragraphIndex}::${finding.evidence || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(itemOf(finding, forceSeverity));
  };

  findings.forEach((finding) => push(finding));
  // warnings 里的条目本身就是提醒；与 findings 重复时由上面的 key 去重。
  warnings.forEach((finding) => push(finding, 'warn'));

  items.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'fail' ? -1 : 1;
    const left = Number.isInteger(a._paragraphIndex)
      ? a._paragraphIndex
      : Number.MAX_SAFE_INTEGER;
    const right = Number.isInteger(b._paragraphIndex)
      ? b._paragraphIndex
      : Number.MAX_SAFE_INTEGER;
    return left - right;
  });

  return items;
}

export function buildQualityView(review) {
  if (!review || typeof review !== 'object' || review.enabled === false) {
    return { ...EMPTY_VIEW, items: [] };
  }

  const rules = Array.isArray(review.rules) ? review.rules : [];
  const warnings = Array.isArray(review.warnings) ? review.warnings : [];
  const allItems = collectItems(review);
  const failCount = allItems.filter((item) => item.severity === 'fail').length;
  const warnCount = allItems.filter((item) => item.severity === 'warn').length;

  let tone = 'pass';
  let headline = '质量自检通过';
  if (review.passed === false) {
    tone = 'fail';
    const count = failCount || warnCount || 1;
    headline = `质量自检：${count} 处未达标`;
  } else if (warnings.length > 0) {
    tone = 'warn';
    headline = `质量自检通过，${warnings.length} 处提醒`;
  } else if (rules.length > 0) {
    headline = `质量自检通过（${rules.length} 项）`;
  }

  const hidden = Math.max(0, allItems.length - MAX_ITEMS);
  const detail = hidden > 0 ? `另有 ${hidden} 处未展开` : '';

  const fixedCount = rules.filter((rule) => rule && rule.status === 'fixed').length;
  const appliedLabel = fixedCount > 0 ? `已自动修改 ${fixedCount} 类问题` : '';
  // agent 的取舍说明：只在后端确实写了 decision.line 时展示，
  // 不在这里根据规则猜一句，避免和真实判定对不上。
  const note =
    review.decision && typeof review.decision.line === 'string'
      ? review.decision.line.trim()
      : '';

  const items = allItems.slice(0, MAX_ITEMS).map(({ _paragraphIndex, ...item }) => item);

  return {
    visible: true,
    tone,
    headline,
    detail,
    appliedLabel,
    note,
    items,
  };
}
