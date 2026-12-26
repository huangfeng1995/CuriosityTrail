/**
 * 本章标注：把「质量提示 / AI 改动 / 待确认问题」按段落归拢。
 *
 * 左栏的「本章标注」只做一件事：让作者按段落看到这一章现在有什么要注意的，
 * 点一条就跳到正文对应段落。数据来自三处，这里统一成同一种结构：
 *   - 审稿意见（findings）：待确认问题，带原文片段与严重度；
 *   - AI 改动账本（changes）：哪一段被改过、改前改后大概是什么；
 *   - 本地质量检查：段落过长、引号没闭合、重复标点这类不依赖模型的问题。
 *
 * 纯函数，不碰 React、不碰网络：面板只负责取数与渲染。
 */

const KIND_ORDER = { question: 0, quality: 1, change: 2 };

const SEVERITY_LABEL = { hard: '硬伤', advice: '建议', soft: '建议' };

function text(value, max = 2000) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);
}

/** 去掉空白与引号，供「原文片段 → 段落」的包含匹配。 */
function normalize(value) {
  return text(value)
    .replace(/\s+/g, '')
    .replace(/[「」『』“”"‘’']/g, '');
}

/** 这段文本在待定稿/正文里的位置。 */
function locateParagraph(paragraphs, quote, fallbackIndex) {
  const needle = normalize(quote);
  if (needle) {
    const probe = needle.slice(0, 18);
    const hit = paragraphs.find((item) => normalize(item.text).includes(probe));
    if (hit) return hit;
  }
  const index = Number(fallbackIndex);
  if (Number.isFinite(index) && index >= 0 && index < paragraphs.length) {
    return paragraphs[index];
  }
  return null;
}

/** 引号是否闭合：中文引号成对出现，数量不等就是没闭合。 */
function quotesUnbalanced(body) {
  const pairs = [
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
  ];
  return pairs.some(([open, close]) => {
    const a = (body.match(new RegExp(open, 'g')) || []).length;
    const b = (body.match(new RegExp(close, 'g')) || []).length;
    return a !== b;
  });
}

/**
 * 段落级质量提示。
 *
 * 只报能站得住的问题，不猜风格；一段最多一条，避免把左栏刷成一堵墙。
 */
export function paragraphQuality(paragraph) {
  const body = text(paragraph && paragraph.text);
  if (!body) return null;
  const chars = body.replace(/\s/g, '').length;
  if (chars > 220) {
    return {
      kindLabel: '段落过长',
      detail: `这一段 ${chars} 字，注意中间拆一口气，别让读者在段落里迷路。`,
    };
  }
  if (quotesUnbalanced(body)) {
    return {
      kindLabel: '引号没闭合',
      detail: '这一段的中文引号数量不成对，成稿前记得补上另一半。',
    };
  }
  if (/([，。！？；])\1/.test(body)) {
    return {
      kindLabel: '标点重复',
      detail: '句子里出现了连续标点，读起来会顿一下。',
    };
  }
  if (!/[。！？…”』」]$/.test(body) && chars > 12) {
    return {
      kindLabel: '段末没落点',
      detail: '这一段结尾没有句末标点，可能漏了半句。',
    };
  }
  return null;
}

/**
 * 把三类来源合成一份按段落分组的标注。
 *
 * @param {Object} params
 * @param {Object} [params.draft] 待定稿（有它就按待定稿段落分组）
 * @param {Array} [params.blocks] 正文块（没有待定稿时按块分组）
 * @param {Array} [params.findings] 审稿意见
 * @param {Array} [params.changes] AI 改动账本
 * @param {number} [params.maxQuality=8] 质量提示最多几条
 * @returns {{annotations: Array, groups: Array, loose: Array, total: number, source: string}}
 */
export function buildChapterAnnotations({
  draft,
  blocks,
  findings,
  changes,
  maxQuality = 8,
} = {}) {
  const draftParagraphs =
    draft && Array.isArray(draft.paragraphs) && draft.paragraphs.length
      ? draft.paragraphs
      : null;

  const source = draftParagraphs ? 'draft' : 'blocks';

  const paragraphs = draftParagraphs
    ? draftParagraphs.map((item, index) => ({
        id: item.id,
        index,
        text: text(item.text),
        type: item.type,
        blockId: '',
      }))
    : (Array.isArray(blocks) ? blocks : [])
        .filter((block) => block && (text(block.content) || block.type === 'scene_break'))
        .map((block, index) => ({
          id: block.id,
          index,
          text: text(block.content),
          type: block.type,
          blockId: block.id,
        }));

  const annotations = [];

  // 0) 待定稿本身：整章草稿还没落笔，这件事必须出现在标注里，
  //    否则一段干净的文字会显示「没有标注」，作者以为左栏坏了。
  if (draftParagraphs && paragraphs.length) {
    annotations.push({
      id: 'draft:pending',
      kind: 'change',
      paragraphId: paragraphs[0].id,
      blockId: '',
      paragraphIndex: 0,
      title: '整章草稿待定稿',
      detail: `共 ${paragraphs.length} 段，接受后才写进正文；点这里回到第一段。`,
    });
  }

  // 1) 待确认问题：审稿意见里还没处理、没失效、没被忽略的。
  (Array.isArray(findings) ? findings : []).forEach((finding) => {
    if (!finding) return;
    if (finding.handled) return;
    if (finding.status === 'stale') return;
    if (finding.review && finding.review.verdict === 'ignored') return;
    const at = locateParagraph(paragraphs, finding.quote, finding.index);
    const severity = SEVERITY_LABEL[finding.severity] || '建议';
    annotations.push({
      id: `finding:${finding.key || finding.id || annotations.length}`,
      kind: 'question',
      paragraphId: at ? at.id : '',
      blockId: at ? at.blockId : '',
      paragraphIndex: at ? at.index : -1,
      title: text(finding.text, 120) || '有一条审稿意见',
      detail: `${severity}${finding.quote ? ` · 原文「${text(finding.quote, 80)}」` : ''}`,
      quote: text(finding.quote, 120),
      severity: finding.severity || 'advice',
    });
  });

  // 2) AI 改动：账本里仍然有效的改动。
  (Array.isArray(changes) ? changes : []).forEach((change) => {
    if (!change) return;
    if (change.status && change.status !== 'active') return;
    const before = text(change.before);
    const after = text(change.after);
    if (!before && !after) return;
    let at = null;
    if (change.blockId) {
      at = paragraphs.find((item) => item.blockId && item.blockId === change.blockId) || null;
    }
    if (!at && after) at = locateParagraph(paragraphs, after, change.blockIndex);
    if (!at && before) at = locateParagraph(paragraphs, before, change.blockIndex);
    const label =
      change.source === 'chapter'
        ? '整章写入'
        : change.source === 'inline'
          ? '行内改写'
          : 'AI 改动';
    annotations.push({
      id: `change:${change.id || `${change.blockId || 'x'}:${annotations.length}`}`,
      kind: 'change',
      paragraphId: at ? at.id : '',
      blockId: at ? at.blockId : change.blockId || '',
      paragraphIndex: at ? at.index : -1,
      title: label,
      detail: before && after ? '这一段被 AI 改过，可在正文的「AI 改动」里回看' : '这一段由 AI 新写入',
      quote: text(after || before, 80),
    });
  });

  // 3) 质量提示：只对当前正在读的那份文本做本地检查。
  let qualityCount = 0;
  paragraphs.forEach((paragraph) => {
    if (qualityCount >= maxQuality) return;
    const issue = paragraphQuality(paragraph);
    if (!issue) return;
    qualityCount += 1;
    annotations.push({
      id: `quality:${paragraph.id}`,
      kind: 'quality',
      paragraphId: paragraph.id,
      blockId: paragraph.blockId,
      paragraphIndex: paragraph.index,
      title: issue.kindLabel,
      detail: issue.detail,
    });
  });

  annotations.sort(
    (a, b) =>
      (a.paragraphIndex < 0 ? 999 : a.paragraphIndex) -
        (b.paragraphIndex < 0 ? 999 : b.paragraphIndex) ||
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
  );

  const groups = paragraphs
    .map((paragraph) => ({
      ...paragraph,
      items: annotations.filter((item) => item.paragraphId === paragraph.id),
    }))
    .filter((group) => group.items.length > 0);

  const loose = annotations.filter((item) => !item.paragraphId);

  return {
    source,
    paragraphs,
    annotations,
    groups,
    loose,
    total: annotations.length,
  };
}

/**
 * 只给左栏「质量提示 + AI 改动」：正文批注已统一由 Editor/inlineNotes 负责，
 * 这里不再重复算一遍审稿意见，避免两处编号/状态各说各话。
 *
 * 参数与 buildChapterAnnotations 相同，只是 findings 固定为空。
 */
export function buildQualityAndChanges({ draft, blocks, changes, maxQuality = 8 } = {}) {
  return buildChapterAnnotations({
    draft,
    blocks,
    findings: [],
    changes,
    maxQuality,
  });
}
