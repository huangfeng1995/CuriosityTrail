/**
 * 导出前检查：质量档、范围与导出清单的纯函数。
 *
 * 规则只有一份：
 *   - 默认只导「可交付」（quality.status === 'pass'）；
 *   - 勾「包含草稿」才带草稿与未检查的章，并给出明确警告；
 *   - 范围（全书 / 本卷 / 本章 / 勾选）先筛，再套质量过滤。
 */

export const QUALITY_META = {
  pass: { label: '可交付', tone: 'is-pass' },
  draft: { label: '草稿', tone: 'is-draft' },
  unchecked: { label: '未检查', tone: 'is-unchecked' },
};

export function qualityMeta(chapter) {
  const status = chapter && chapter.quality && chapter.quality.status;
  return QUALITY_META[status] || QUALITY_META.unchecked;
}

/** 章节属于哪一卷；空卷统一归到空串。 */
export function volumeOf(chapter) {
  return String((chapter && chapter.volume) || '').trim();
}

/** 本卷选项：去重、按出现顺序。 */
export function volumeOptions(chapters) {
  const seen = new Set();
  const out = [];
  (Array.isArray(chapters) ? chapters : []).forEach((chapter) => {
    const volume = volumeOf(chapter);
    if (!volume || seen.has(volume)) return;
    seen.add(volume);
    out.push(volume);
  });
  return out;
}

/**
 * 按范围筛章节。
 *
 * @param {Array} chapters
 * @param {string} range all | volume | chapter | selected
 * @param {{currentChapterId?: string, currentVolume?: string, selectedIds?: string[]}} options
 */
export function chaptersInRange(chapters, range, options = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (range === 'chapter') {
    return list.filter((chapter) => chapter.id === options.currentChapterId);
  }
  if (range === 'volume') {
    const volume = String(options.currentVolume || '').trim();
    return list.filter((chapter) => volumeOf(chapter) === volume);
  }
  if (range === 'selected') {
    const wanted = new Set(Array.isArray(options.selectedIds) ? options.selectedIds : []);
    return list.filter((chapter) => wanted.has(chapter.id));
  }
  return list.slice();
}

/**
 * 质量过滤 + 警告文案。
 *
 * @returns {{chapters: Array, ids: string[], excluded: {draft: number, unchecked: number},
 *            warning: string}}
 */
export function planExport(chapters, { includeDrafts = false } = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  const draft = list.filter((chapter) => qualityMeta(chapter) === QUALITY_META.draft).length;
  const unchecked = list.filter(
    (chapter) => qualityMeta(chapter) === QUALITY_META.unchecked
  ).length;

  if (!includeDrafts) {
    const kept = list.filter((chapter) => qualityMeta(chapter) === QUALITY_META.pass);
    const bits = [];
    if (draft) bits.push(`${draft} 章草稿`);
    if (unchecked) bits.push(`${unchecked} 章未检查`);
    return {
      chapters: kept,
      ids: kept.map((chapter) => chapter.id),
      excluded: { draft, unchecked },
      warning: bits.length ? `已排除 ${bits.join('、')}；勾「包含草稿」才会带上。` : '',
    };
  }

  const bits = [];
  if (draft) bits.push(`${draft} 章草稿`);
  if (unchecked) bits.push(`${unchecked} 章未检查`);
  return {
    chapters: list,
    ids: list.map((chapter) => chapter.id),
    excluded: { draft: 0, unchecked: 0 },
    warning: bits.length
      ? `这次会带上 ${bits.join('、')}，导出的内容可能还不完整。`
      : '',
  };
}
