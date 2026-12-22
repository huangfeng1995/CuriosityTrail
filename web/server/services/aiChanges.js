'use strict';

/**
 * AI 改动账本。
 *
 * AI 改正文的地方有三处：行内改写、整章写入、质量修订。改完之后
 * 作者只能说「好像动过」，说不清动在哪儿——版本历史记的是整章，
 * 撤销栈关掉页面就没了。这里按「一段一次改动」记账：
 *
 *   记一条 —— 章节、来源、段落位置、改前、改后、理由、时间
 *   单条还原 —— 只把这一段退回改前，别处一字不动
 *   整章退回 —— 回到这一章第一次 AI 改动之前
 *
 * 单条还原的边界：那一段之后又被改过时，改后的原文已经对不上，
 * 不能假装还原成功——标成 superseded 并返回 409，让作者改用整章退回。
 *
 * 整章退回的基线不是另存一份正文，而是复用 chapter_versions：
 * 第一次 AI 改动时把当时的整章存成一份快照（手动快照，不会被自动清理），
 * 版本 id 记在 chapters.ai_baseline_version_id。
 */

const crypto = require('crypto');
const { all, get, run } = require('../database');
const versions = require('./versions');
const { countBlockWords } = require('./wordCount');

/** 允许的改动来源。白名单而不是自由字符串：前端拼错时能立刻看出来。 */
const SOURCES = new Set(['inline', 'chapter', 'quality']);

/** 单条改动文本上限：一段正文不会超过这个量级，超了是调用方传错了。 */
const MAX_TEXT = 20000;

const now = () => new Date().toISOString();

function text(value, limit = MAX_TEXT) {
  const raw = value === undefined || value === null ? '' : String(value);
  return raw.length > limit ? raw.slice(0, limit) : raw;
}

function intOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

/**
 * 建（或复用）这一章的「第一次 AI 改动前」基线快照。
 *
 * baselineBlocks 由前端在改正文之前带上来：账本是在改完之后才写的，
 * 服务端手里的正文已经是改动后的了，拿它当基线就永远是「改完再退」。
 *
 * 基线只建一份：已有 ai_baseline_version_id 就直接用。
 * 并发下两个请求可能同时认为没有基线，所以更新时带上 WHERE 空条件，
 * 抢输的一方把自己刚建的快照删掉，不留孤儿版本。
 *
 * @returns {Promise<string>} 基线版本 id（建不出来时为空串）
 */
async function ensureBaseline(chapter, baselineBlocks) {
  if (!chapter) return '';
  if (chapter.ai_baseline_version_id) return chapter.ai_baseline_version_id;
  if (!Array.isArray(baselineBlocks)) return '';

  // manual=1：自动快照有保留额度，基线一旦被清掉，整章退回就再也回不去了。
  const snapshot = await versions.createVersion({
    chapterId: chapter.id,
    workId: chapter.work_id,
    title: chapter.title,
    blocks: baselineBlocks,
    content: versions.deriveContent(baselineBlocks),
    label: 'AI 改动前',
    manual: true,
  });

  const result = await run(
    `UPDATE chapters SET ai_baseline_version_id = ?
     WHERE id = ? AND (ai_baseline_version_id IS NULL OR ai_baseline_version_id = '')`,
    [snapshot.id, chapter.id]
  );
  if (!result || !result.changes) {
    await run('DELETE FROM chapter_versions WHERE id = ?', [snapshot.id]).catch(() => {});
    const fresh = await get('SELECT ai_baseline_version_id FROM chapters WHERE id = ?', [
      chapter.id,
    ]);
    return (fresh && fresh.ai_baseline_version_id) || '';
  }
  return snapshot.id;
}

/**
 * 记一批改动。
 *
 * 一批=一次操作（整章写入会一次改多段，质量修订也可能动多段）。
 * 单段行内改写就是长度 1 的一批。
 *
 * @param {Object} params
 * @param {Object} params.chapter 已校验归属的章节行
 * @param {Array}  params.baselineBlocks 改动前的整章块（建基线用，可省略）
 * @param {Array}  params.changes [{source, action, blockId, blockIndex, before, after, reason, instruction}]
 * @returns {Promise<Array>} 落库后的账目
 */
async function recordChanges({ chapter, baselineBlocks, changes }) {
  if (!chapter) {
    const err = new Error('章节不存在');
    err.status = 404;
    throw err;
  }
  const list = (Array.isArray(changes) ? changes : []).filter((item) => {
    if (!item) return false;
    const before = text(item.before);
    const after = text(item.after);
    // 改前改后一样的不记账：AI 说「保持原样」不是一次改动。
    return before !== after;
  });
  if (!list.length) return [];

  await ensureBaseline(chapter, baselineBlocks);

  const createdAt = now();
  const saved = [];
  for (const item of list) {
    const source = SOURCES.has(item.source) ? item.source : 'inline';
    const id = crypto.randomUUID();
    await run(
      `INSERT INTO ai_changes
         (id, work_id, chapter_id, source, action, block_id, block_index,
          before_text, after_text, reason, instruction, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [
        id,
        chapter.work_id,
        chapter.id,
        source,
        text(item.action, 32) || 'replace',
        text(item.blockId, 80),
        intOrZero(item.blockIndex),
        text(item.before),
        text(item.after),
        text(item.reason, 2000),
        text(item.instruction, 2000),
        createdAt,
      ]
    );
    saved.push(
      await get('SELECT * FROM ai_changes WHERE id = ?', [id])
    );
  }
  return saved;
}

/**
 * 当前正文里这一条还能不能对得上。
 *
 * 只有「改后的原文仍然完整地留在这一段里」才敢单条还原；
 * AI 又改过这一段、或者作者自己动过，都必须报覆盖，不能猜。
 */
function matchInBlock(blockContent, change) {
  const content = String(blockContent || '');
  const after = String(change.after_text || '');
  if (!after) return false;
  return content.includes(after);
}

/**
 * 列出某章账目，最新在前。
 *
 * 顺带标出 restorable / superseded：列表和正文对一次账，
 * 作者点开就知道哪几条还能单条还原，不必点了才被拒。
 */
async function listChanges(chapter) {
  const rows = await all(
    'SELECT * FROM ai_changes WHERE chapter_id = ? ORDER BY created_at DESC, rowid DESC',
    [chapter.id]
  );
  const blocks = versions.parseBlocks(chapter.blocks);
  const byId = new Map(blocks.map((block) => [block.id, block]));

  return rows.map((row) => {
    const block = byId.get(row.block_id);
    const restorable =
      row.status === 'active' && Boolean(block) && matchInBlock(block.content, row);
    return {
      id: row.id,
      chapterId: row.chapter_id,
      source: row.source,
      action: row.action,
      blockId: row.block_id,
      blockIndex: row.block_index,
      before: row.before_text || '',
      after: row.after_text || '',
      reason: row.reason || '',
      instruction: row.instruction || '',
      status: row.status,
      restorable,
      // 有效但已对不上的：正文被后续改动覆盖，只能整章退回。
      superseded:
        row.status === 'superseded' || (row.status === 'active' && !restorable),
      createdAt: row.created_at,
      restoredAt: row.restored_at || '',
    };
  });
}

/** 落库：把改好的块写回章节（不触发记忆索引与写作量统计，账本操作不算写作）。 */
async function writeBlocks(chapter, blocks) {
  const content = versions.deriveContent(blocks);
  await run(
    `UPDATE chapters SET blocks = ?, content = ?, word_count = ?, modified_at = ?
     WHERE id = ?`,
    [JSON.stringify(blocks), content, countBlockWords(blocks), now(), chapter.id]
  );
  return get('SELECT * FROM chapters WHERE id = ?', [chapter.id]);
}

/**
 * 单条还原。
 *
 * 找不到这一条 → 404；这一段已被删或被后续改动覆盖 → 409 + SUPERSEDED。
 * 还原前先留一份自动快照：单条还原本身也可能被作者再撤回。
 *
 * @returns {Promise<{chapter:Object, change:Object}>}
 */
async function restoreChange(chapter, changeId) {
  const change = await get('SELECT * FROM ai_changes WHERE id = ? AND chapter_id = ?', [
    changeId,
    chapter.id,
  ]);
  if (!change) {
    const err = new Error('这条改动记录不存在');
    err.status = 404;
    throw err;
  }
  if (change.status === 'restored') {
    const err = new Error('这条已经还原过');
    err.status = 409;
    err.code = 'ALREADY_RESTORED';
    throw err;
  }
  if (change.status !== 'active') {
    const err = new Error('这条改动已经随整章退回作废');
    err.status = 409;
    err.code = 'SUPERSEDED';
    throw err;
  }

  const blocks = versions.parseBlocks(chapter.blocks);
  const index = blocks.findIndex((block) => block && block.id === change.block_id);
  const block = index >= 0 ? blocks[index] : null;
  const content = block ? String(block.content || '') : '';
  const after = String(change.after_text || '');
  const at = after ? content.indexOf(after) : -1;

  if (!block || at < 0) {
    // 覆盖不是错误使用，是正常演进：标出来，让作者走整章退回。
    await run(
      "UPDATE ai_changes SET status = 'superseded' WHERE id = ? AND status = 'active'",
      [change.id]
    );
    const err = new Error('这一段之后又被改过，不能单条还原');
    err.status = 409;
    err.code = 'SUPERSEDED';
    throw err;
  }

  await versions.autoSnapshot(chapter.id);

  const before = String(change.before_text || '');
  const next = content.slice(0, at) + before + content.slice(at + after.length);
  const nextBlocks = blocks.slice();
  // 整段都是 AI 新写出来的（改前为空）→ 还原就是把这一段删掉，
  // 只清空内容会在正文里留一个空段。
  if (!before.trim() && content.trim() === after.trim()) {
    nextBlocks.splice(index, 1);
  } else {
    nextBlocks[index] = { ...block, content: next };
  }

  // 块序号跟着变化：删除会让后面的段落整体前移。
  const updated = await writeBlocks(chapter, nextBlocks);
  await run("UPDATE ai_changes SET status = 'restored', restored_at = ? WHERE id = ?", [
    now(),
    change.id,
  ]);

  return {
    chapter: updated,
    change: await get('SELECT * FROM ai_changes WHERE id = ?', [change.id]),
  };
}

/**
 * 整章退回：回到第一次 AI 改动之前。
 *
 * 基线快照在第一次 AI 改动时建好；没有基线说明这一章没有 AI 改动过，
 * 不能凭空「退回」到某个状态。
 */
async function rollbackChapter(chapter) {
  if (!chapter.ai_baseline_version_id) {
    const err = new Error('这一章还没有 AI 改动记录');
    err.status = 409;
    err.code = 'NO_BASELINE';
    throw err;
  }
  const version = await versions.getVersion(chapter.id, chapter.ai_baseline_version_id);
  if (!version) {
    const err = new Error('AI 改动前的快照已不存在');
    err.status = 409;
    err.code = 'NO_BASELINE';
    throw err;
  }

  // 当前状态先留档：整章退回本身也要能被撤回一次。
  const restored = await versions.restoreVersion(chapter.id, version.id);
  await run(
    `UPDATE ai_changes SET status = 'rolled_back', restored_at = ?
     WHERE chapter_id = ? AND status IN ('active', 'superseded')`,
    [now(), chapter.id]
  );
  await run("UPDATE chapters SET ai_baseline_version_id = '' WHERE id = ?", [chapter.id]);
  return restored;
}

module.exports = {
  recordChanges,
  listChanges,
  restoreChange,
  rollbackChapter,
  ensureBaseline,
  matchInBlock,
  SOURCES,
};
