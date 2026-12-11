'use strict';

/**
 * 从作者自己满意/保留的章节里提炼编排骨架。
 *
 * 替代原来「内置范文 + 作者手动开关」的锚点：
 *   - 不再要求作者维护范文；
 *   - 只取自审通过或已标记完成的章节；
 *   - 只提炼「开场—变化—收束」的骨架，不搬运原句，不套情节。
 *
 * 结果按作品缓存；来源章节没了就自动失效重选。
 */

const { get, run } = require('../../database');
const { chapterBody } = require('../context');
const decisions = require('./decisions');

const MAX_CHARS = 1200;
const MIN_SOURCE_WORDS = 800;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(value, limit) {
  const chars = Array.from(text(value));
  if (chars.length <= limit) return chars.join('');
  return `${chars.slice(0, limit).join('')}…`;
}

function firstSentence(value, limit = 90) {
  const raw = text(value);
  if (!raw) return '';
  const match = raw.match(/^[^。！？!?；;\n]+[。！？!?]?/);
  return clip(match ? match[0] : raw, limit);
}

function parseSummary(raw) {
  try {
    const parsed = JSON.parse(raw || 'null');
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function outlineLines(chapter) {
  return text(chapter && chapter.outline)
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•#\s]+/, '').trim())
    .filter(Boolean)
    .slice(0, 6);
}

function contentSegments(chapter) {
  const body = chapterBody(chapter);
  const paragraphs = body
    .split(/\n{2,}|\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (paragraphs.length >= 3) {
    return [
      paragraphs[0],
      paragraphs[Math.floor(paragraphs.length / 2)],
      paragraphs[paragraphs.length - 1],
    ];
  }
  return [body];
}

/**
 * 用章节大纲/摘要/正文的首、中、尾拼出骨架；不调用模型。
 */
function buildSkeleton(chapter) {
  const summary = parseSummary(chapter.summary);
  const lines = outlineLines(chapter);
  const segments = contentSegments(chapter);

  const opening =
    firstSentence(lines[0] || (summary && summary.progress) || segments[0]) ||
    '先把这一章的具体目标摆出来。';
  const middle =
    firstSentence(lines[1] || (summary && summary.open_threads) || segments[1]) ||
    '中段让处境、关系或信息发生一次不可逆的变化。';
  const ending =
    firstSentence(lines[lines.length - 1] || segments[2] || segments[segments.length - 1]) ||
    '收在一个正在发生的动作或具体未解问题上。';

  const body = [
    `【作者满意章节的编排骨架 · 第 ${chapter.seq || '?'} 章《${chapter.title || ''}》】`,
    `来源：作者自己保留的章节（自审通过或已标记完成），只学编排，不抄句子、不套情节。`,
    `1. 开场：${opening}`,
    `2. 中段：${middle}`,
    `3. 收束：${ending}`,
  ].join('\n');

  return clip(body, MAX_CHARS);
}

async function pickSatisfiedChapter(workId) {
  if (!workId) return null;
  return get(
    `SELECT c.*, q.created_at AS quality_at
       FROM chapters c
       LEFT JOIN quality_runs q
         ON q.chapter_id = c.id AND q.passed = 1
      WHERE c.work_id = ?
        AND COALESCE(c.word_count, 0) >= ?
        AND (c.status = 'completed' OR q.id IS NOT NULL)
      ORDER BY CASE WHEN c.status = 'completed' THEN 0 ELSE 1 END,
               COALESCE(q.created_at, '') DESC,
               c.seq DESC
      LIMIT 1`,
    [workId, MIN_SOURCE_WORDS]
  );
}

async function readCached(workId) {
  if (!workId) return null;
  return get('SELECT * FROM work_anchor_skeletons WHERE work_id = ?', [workId]);
}

async function refresh({ userId = '', workId, force = false } = {}) {
  if (!workId) return null;
  const cached = await readCached(workId);
  if (cached && !force) {
    const source = await get('SELECT id FROM chapters WHERE id = ? AND work_id = ?', [
      cached.source_chapter_id,
      workId,
    ]);
    if (source) return cached;
  }

  const chapter = await pickSatisfiedChapter(workId);
  if (!chapter) return null;

  const content = buildSkeleton(chapter);
  const now = new Date().toISOString();
  await run(
    `INSERT INTO work_anchor_skeletons
       (work_id, source_chapter_id, source_title, content, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(work_id) DO UPDATE SET
       source_chapter_id = excluded.source_chapter_id,
       source_title = excluded.source_title,
       content = excluded.content,
       updated_at = excluded.updated_at`,
    [workId, chapter.id, chapter.title || '', content, now, now]
  );

  await decisions.record({
    userId,
    workId,
    chapterId: chapter.id,
    stage: 'skeleton',
    actor: 'editor',
    step: 'auto_skeleton',
    basis: { sourceSeq: chapter.seq, sourceWords: chapter.word_count || 0 },
    decision: { sourceChapterId: chapter.id, chars: Array.from(content).length },
    reason: `从第 ${chapter.seq || '?'} 章提炼编排骨架；只学开场—变化—收束，不抄句子。`,
    model: 'rule-based',
    thinking: 'disabled',
    dedupeKey: `skeleton:${workId}:${chapter.id}`,
  });

  return readCached(workId);
}

async function buildInjection({ workId, userId = '' } = {}) {
  if (!workId) return '';
  const row = await refresh({ workId, userId });
  if (!row || !row.content) return '';
  return [
    '## 作者自己的编排骨架（自动提炼）',
    '只对照「开场目标是否具体、中段是否改变变量、收束是否落在具体未解问题上」；' +
      '不要照抄来源章节的句子、情节或人物，本章发生什么以本章事件链为准。',
    row.content,
  ].join('\n');
}

async function getStatus(workId) {
  const row = await refresh({ workId });
  return {
    enabled: Boolean(row && row.content),
    sourceChapterId: row?.source_chapter_id || '',
    sourceTitle: row?.source_title || '',
    chars: row?.content ? Array.from(row.content).length : 0,
    maxChars: MAX_CHARS,
    content: row?.content || '',
  };
}

module.exports = {
  MAX_CHARS,
  MIN_SOURCE_WORDS,
  buildSkeleton,
  pickSatisfiedChapter,
  refresh,
  buildInjection,
  getStatus,
};
