/**
 * 建书 / 建章卡的纯逻辑。
 *
 * 两个弹窗只负责渲染，默认值、预填与提交字段都在这里，
 * 前端单测能直接覆盖「下一章是第几章」「视角默认跟上一章」这类口径。
 */

/** 上一章没记视角时的兜底值。 */
export const DEFAULT_PERSPECTIVE = '第三人称·主角';

/** 建章卡的视角可选值。作者仍可在任务书里改成任意写法。 */
export const PERSPECTIVE_OPTIONS = [
  '第一人称·主角',
  '第三人称·主角',
  '第三人称·多视角',
  '第三人称·全知',
];

/** 只留这部作品的章节；没给 workId 时按传进来的全量算。 */
function workChapters(chapters, workId) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (!workId) return list.filter(Boolean);
  return list.filter((chapter) => chapter && chapter.work_id === workId);
}

/** 下一章的序号：本章最大序号加一（还没章节就是第 1 章）。 */
export function nextChapterSeq(chapters, workId) {
  return (
    workChapters(chapters, workId).reduce(
      (max, chapter) => Math.max(max, Number(chapter.seq) || 0),
      0
    ) + 1
  );
}

/** 上一章：序号最大的那一章。 */
export function previousChapter(chapters, workId) {
  const list = workChapters(chapters, workId);
  if (!list.length) return null;
  return list.reduce(
    (prev, chapter) => (Number(chapter.seq) > Number(prev.seq) ? chapter : prev),
    list[0]
  );
}

/**
 * 建章卡的初始值。
 *
 * 标题预填「第 N 章」；视角默认沿用上一章，没有上一章就用第三人称·主角。
 */
export function defaultChapterCard({ chapters, workId } = {}) {
  const seq = nextChapterSeq(chapters, workId);
  const prev = previousChapter(chapters, workId);
  const perspective = String((prev && prev.perspective) || '').trim() || DEFAULT_PERSPECTIVE;
  return { title: `第 ${seq} 章`, outline: '', perspective };
}

/**
 * 新建作品的提交字段。
 *
 * 只有书名是必填；题材与预计字数留空就不传，让服务端保持默认值，
 * 与老版本「只传书名」的请求完全一致。
 */
export function buildWorkPayload({ title, genre, targetWords } = {}) {
  const name = String(title ?? '').trim();
  if (!name) return null;
  const payload = { title: name };

  const genreText = String(genre ?? '').trim();
  if (genreText) payload.genre = genreText;

  const words = Number(targetWords);
  if (Number.isFinite(words) && words > 0) payload.targetWords = Math.round(words);

  return payload;
}

/**
 * 建章卡的提交字段。
 *
 * withOutline=false 就是「先建空章」：标题与视角照旧落库，只是不带大纲，
 * 也不打开任务书。标题留空时服务端会按「第 N 章」兜底。
 */
export function buildChapterPayload({ title, outline, perspective, withOutline = true } = {}) {
  const payload = {};

  const name = String(title ?? '').trim();
  if (name) payload.title = name;

  const view = String(perspective ?? '').trim();
  if (view) payload.perspective = view;

  if (withOutline) {
    const text = String(outline ?? '').trim();
    if (text) payload.outline = text;
  }

  return payload;
}
