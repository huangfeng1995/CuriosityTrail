/**
 * 正文批注的唯一数据源（纯函数）。
 *
 * 正文气泡、左栏「本章标注」、右栏「本轮 N 条批注」都只能读这里的结果：
 * 同一份合并视图、同一套状态优先级、同一套编号。任何一处自己再算一遍，
 * 就会出现「正文说第 2 条、右栏说第 3 条」这类对不上的毛病。
 *
 * 合并视图 = 真实正文块 + 待定稿段落（合成 id `draft:pN`），
 * 落位顺序完全复用 Editor/draftPlacement 的规则。
 *
 * 但**批注只锚定已落正文的真实块**：待定稿还没写进正文，拿它当改写目标
 * 会改一段作者还没接受的文字。合并视图只用来排序、编号，以及把只对得上
 * 待定稿的意见显示成「质量提示」（可忽略/拒绝，不提供改写）。
 */

import {
  collectCriticFindings,
  findQuoteRangeUnique,
  stripSpeakerPrefix,
} from '../Assistant/findings.js';
import {
  draftBlockId,
  normalizeStaged,
} from '../Assistant/draftParagraphs.js';
import { planDraftPlacement } from './draftPlacement.js';
import { reviewKeyOf } from './noteReviews.js';

/** 批注状态。open 之后可能被接受/拒绝，也可能一次请求里临时 rewriting/failed。 */
export const NOTE_STATUS = {
  OPEN: 'open',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  RESOLVED: 'resolved',
  IGNORED: 'ignored',
  HANDLED: 'handled',
  REWRITING: 'rewriting',
  FAILED: 'failed',
  STALE: 'stale',
  UNLOCATED: 'unlocated',
};

/** 归档状态：不占正文编号，但必须能在左栏找到。 */
export const ARCHIVE_STATUS = new Set([
  NOTE_STATUS.STALE,
  NOTE_STATUS.IGNORED,
  NOTE_STATUS.REJECTED,
  NOTE_STATUS.RESOLVED,
  NOTE_STATUS.HANDLED,
  NOTE_STATUS.UNLOCATED,
]);

/** 仍然待处理的状态：编号只发给这些。 */
export function isNoteOpen(status) {
  return (
    status === NOTE_STATUS.OPEN ||
    status === NOTE_STATUS.FAILED ||
    status === NOTE_STATUS.REWRITING
  );
}

function text(value) {
  return String(value === undefined || value === null ? '' : value);
}

/**
 * 一条意见的唯一键：同一条消息里的同一个 finding 只算一条。
 *
 * 同一份意见会被算两遍（真实块一次、合并视图一次），合并时按这个键去重；
 * 用 messageId + findingId 而不是带下标的 key，避免两处下标不同就当成两条。
 */
function findingIdentity(finding) {
  const message = text(finding?.serverMessageId || finding?.messageId);
  const id = text(finding?.id || finding?.key);
  if (!message || !id) return text(finding?.key);
  return `${message}:${id}`;
}

function blockItem(block, index, archived) {
  return {
    id: block.id,
    blockId: block.id,
    paragraphId: block.id,
    synthetic: false,
    origin: 'block',
    type: block.type || 'paragraph',
    speaker: block.speaker || '',
    text: text(block.content),
    accepted: true,
    archived: Boolean(archived),
    index,
    block,
  };
}

function draftItem(paragraph, index, plan) {
  return {
    id: draftBlockId(paragraph.id),
    blockId: draftBlockId(paragraph.id),
    paragraphId: draftBlockId(paragraph.id),
    draftParagraphId: paragraph.id,
    synthetic: true,
    origin: 'draft',
    type: paragraph.type || 'paragraph',
    speaker: paragraph.speaker || '',
    text: text(paragraph.text),
    accepted: paragraph.accepted !== false,
    archived: false,
    index,
    paragraph,
    // 覆盖模式下旧块会被替换：正文预览把这一点显式画出来。
    replaces: plan.overwrite ? plan.base.length : 0,
  };
}

/**
 * 合并视图：真实块 + 待定稿段落，按真正落笔后的顺序排。
 *
 * - append：块之后；
 * - insert：按 target 解析出的位置插入；
 * - overwrite：待定稿在前，旧块标 archived（正文里淡出，批注进归档）；
 * - 只有空占位段的章节：占位段不显示，待定稿直接占正文位置。
 */
export function buildMergedView(blocks, staged, action, target, chapterMode = '') {
  const list = (Array.isArray(blocks) ? blocks : []).filter((block) => block && block.id);
  const draft = normalizeStaged(staged);
  const paragraphs = draft ? draft.paragraphs : [];
  const plan = planDraftPlacement(list, action, target, chapterMode);

  if (plan.placeholderOnly && !paragraphs.length) {
    return { items: [], mergedBlocks: [], plan, draft };
  }

  const items = [];
  if (plan.overwrite) {
    paragraphs.forEach((paragraph, i) => items.push(draftItem(paragraph, i, plan)));
    list.forEach((block, i) => items.push(blockItem(block, paragraphs.length + i, true)));
  } else if (plan.placeholderOnly) {
    paragraphs.forEach((paragraph, i) => items.push(draftItem(paragraph, i, plan)));
  } else {
    const at = Math.max(0, Math.min(plan.insertAt, list.length));
    list.slice(0, at).forEach((block, i) => items.push(blockItem(block, i, false)));
    paragraphs.forEach((paragraph, i) =>
      items.push(draftItem(paragraph, at + i, plan))
    );
    list.slice(at).forEach((block, i) => items.push(blockItem(block, at + paragraphs.length + i, false)));
  }

  // 合成块必须带稳定 id 与 content：locateFindings 要按它算区间，
  // 接受批注时也要把它作为 blocks 上下文发回服务端。
  const mergedBlocks = items.map((item) =>
    item.synthetic
      ? {
          id: item.id,
          type: item.type,
          content: item.text,
          ...(item.speaker ? { speaker: item.speaker } : {}),
        }
      : item.block
  );

  return { items, mergedBlocks, plan, draft };
}

/**
 * 接受过的那一处，原句已经被替换：「重定位原句」必然失败。
 *
 * 这时不能把批注丢掉（作者还要撤销），要用本地记下的 afterText 在
 * **同一块**里重新定位改后的句子。找不到说明这一段后来又被手工改过，
 * 批注保留但标成「定位不到」，进左栏「已处理」并提示用 ⌘Z。
 */
function reviveAcceptedFinding(finding, realBlocks, localReviews) {
  const reviewKey = reviewKeyOf(finding);
  const local = reviewKey && localReviews ? localReviews[reviewKey] : null;
  if (!local || local.status !== 'accepted' || !local.blockId) return finding;

  const block = realBlocks.find((item) => item.id === local.blockId);
  if (!block) return { ...finding, acceptedLost: true };

  const afterText = String(local.afterText || '');
  if (!afterText.trim()) return { ...finding, acceptedLost: true };

  const hit = findQuoteRangeUnique(String(block.content || ''), afterText);
  if (!hit.range || hit.ambiguous) return { ...finding, acceptedLost: true };

  return {
    ...finding,
    status: 'located',
    precision: 'quote',
    blockId: block.id,
    index: realBlocks.indexOf(block),
    paragraphLabel: realBlocks.indexOf(block) + 1,
    range: hit.range,
    acceptedRevived: true,
  };
}

/** 状态优先级：本地 note > 本地处理记录 > payload.handled > review.verdict > locate.status。 */
export function resolveNoteStatus(finding, localNote, localReview) {
  if (localNote && localNote.status) return localNote.status;
  if (localReview && localReview.status) return localReview.status;
  if (finding && finding.handled) return NOTE_STATUS.HANDLED;
  const verdict = finding && finding.review && finding.review.verdict;
  if (verdict === 'ignored') return NOTE_STATUS.IGNORED;
  if (verdict === 'rejected') return NOTE_STATUS.REJECTED;
  if (verdict === 'resolved') return NOTE_STATUS.RESOLVED;
  if (finding && finding.status === 'located') return NOTE_STATUS.OPEN;
  if (finding && finding.status === 'stale') return NOTE_STATUS.STALE;
  return NOTE_STATUS.UNLOCATED;
}

/** 一条 finding → 正文批注。 */
function toNote(finding, view, stagedNotes, localReviews) {
  const item = view.items.find((entry) => entry.id === finding.blockId) || null;
  const noteId = finding.key;
  const localNote = stagedNotes[noteId] || null;
  const reviewKey = reviewKeyOf(finding);
  const localReview = (reviewKey && localReviews && localReviews[reviewKey]) || null;
  let status = resolveNoteStatus(finding, localNote, localReview);
  let reason = finding.reason || '';
  let archived = false;

  // 覆盖模式下旧块会被整批替换：它们的批注必须进归档，不能留成待办。
  if (item && item.archived) {
    status = NOTE_STATUS.STALE;
    reason = 'overwritten';
    archived = true;
  }
  if (ARCHIVE_STATUS.has(status)) archived = true;
  // 已接受但 afterText 也定位不到：正文里没有落点，只能进左栏「已处理」回看。
  const lost = status === NOTE_STATUS.ACCEPTED && !item;

  return {
    ...finding,
    noteId,
    reviewKey,
    status,
    archived,
    reason,
    localNote,
    localReview,
    lost,
    lostHint: lost ? '无法自动定位，撤销请用 ⌘Z' : '',
    revived: Boolean(finding.acceptedRevived),
    // 已采用的替换：刷新后仍能拿 afterText 重新定位，撤销替换不必依赖全局 undo。
    beforeText: (localReview && localReview.beforeText) || (localNote && localNote.beforeText) || '',
    afterText: (localReview && localReview.afterText) || (localNote && localNote.afterText) || '',
    // 合成段落上的批注只是质量提示：不占编号，也不提供改写按钮。
    draftHint: Boolean(item && item.synthetic),
    // 改法：服务端可能没给，界面要能区分「没给」与「给了空的」。
    suggestion: text(finding.suggestion).trim(),
    paragraphId: item ? item.paragraphId : '',
    blockId: item ? item.id : finding.blockId || '',
    paragraphIndex: item ? item.index : -1,
    marker: 0,
  };
}

/** 按正文顺序给「已定位且未处理」的批注编号。 */
function assignMarkers(notes) {
  const order = (note) =>
    note.paragraphIndex < 0 ? Number.MAX_SAFE_INTEGER : note.paragraphIndex;
  const position = (note) =>
    Number.isFinite(note.range?.start) ? note.range.start : Number.MAX_SAFE_INTEGER;
  const numbered = notes
    .filter(
      (note) =>
        !note.draftHint &&
        isNoteOpen(note.status) &&
        note.paragraphIndex >= 0 &&
        note.status !== NOTE_STATUS.STALE &&
        note.status !== NOTE_STATUS.UNLOCATED
    )
    .sort(
      (a, b) =>
        order(a) - order(b) ||
        position(a) - position(b) ||
        String(a.key).localeCompare(String(b.key))
    );

  const markers = new Map();
  numbered.forEach((note, i) => markers.set(note.noteId, i + 1));
  return notes.map((note) => ({ ...note, marker: markers.get(note.noteId) || 0 }));
}

/** 按段落分组的批注。 */
export function notesByParagraph(notes) {
  const map = new Map();
  (Array.isArray(notes) ? notes : []).forEach((note) => {
    if (!note || !note.paragraphId) return;
    if (!map.has(note.paragraphId)) map.set(note.paragraphId, []);
    map.get(note.paragraphId).push(note);
  });
  return map;
}

/**
 * 构建整份正文批注模型。
 *
 * @param {Object} params
 * @param {Array} params.blocks 当前真实块
 * @param {Array} params.messages 当前对话消息（critic / editor 的 findings）
 * @param {Object} [params.staged] 待定稿（含 notes / version）
 * @param {string} [params.action] append | insert | replace
 * @param {string} [params.target]
 * @param {string} [params.chapterMode]
 * @param {Object} [params.localReviews] 本地的拒绝/已解决记录（键见 noteReviews）
 */
export function buildInlineNotes({
  blocks,
  messages,
  staged,
  action = '',
  target = '',
  chapterMode = '',
  localReviews = null,
} = {}) {
  const view = buildMergedView(blocks, staged, action, target, chapterMode);
  const draft = view.draft;
  const stagedNotes = (draft && draft.notes) || {};

  // 真实块的批注按真实正文定位：合并视图里有合成段落时，
  // 同一句话可能在待定稿里也出现一次，按合并视图算会平白变成「多处命中」。
  const realBlocks = (Array.isArray(blocks) ? blocks : []).filter((block) => block && block.id);
  const realFindings = realBlocks.length ? collectCriticFindings(messages, realBlocks) : [];
  const locatedReal = new Set(
    realFindings
      .filter((finding) => finding.status === 'located')
      .map((finding) => findingIdentity(finding))
  );

  // 只对得上待定稿的意见：显示成待定稿段落的质量提示，不当改写目标。
  const hintFindings = view.mergedBlocks.length
    ? collectCriticFindings(messages, view.mergedBlocks).filter(
        (finding) =>
          finding.status === 'located' &&
          String(finding.blockId || '').startsWith('draft:') &&
          !locatedReal.has(findingIdentity(finding))
      )
    : [];

  // 一条意见只能归一个分类：已经在待定稿上作为「草稿提示」呈现的，
  // 不再拿真实块那一次的 stale 结果重复进「已失效」归档。
  const hintKeys = new Set(hintFindings.map((finding) => findingIdentity(finding)));
  const realKept = realFindings.filter(
    (finding) => !hintKeys.has(findingIdentity(finding))
  );

  // 最后再按 messageId + findingId 去重一次，防止任何来源重复。
  const seen = new Set();
  const uniqueFindings = [
    ...realKept.map((finding) => reviveAcceptedFinding(finding, realBlocks, localReviews)),
    ...hintFindings,
  ].filter((finding) => {
    const key = findingIdentity(finding);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  let notes = uniqueFindings.map((finding) =>
    toNote(finding, view, stagedNotes, localReviews)
  );
  notes = assignMarkers(notes);
  notes.sort(
    (a, b) =>
      (a.paragraphIndex < 0 ? Number.MAX_SAFE_INTEGER : a.paragraphIndex) -
        (b.paragraphIndex < 0 ? Number.MAX_SAFE_INTEGER : b.paragraphIndex) ||
      (a.range?.start ?? Number.MAX_SAFE_INTEGER) -
        (b.range?.start ?? Number.MAX_SAFE_INTEGER)
  );

  const groups = view.items.map((item) => ({
    ...item,
    notes: notes.filter((note) => note.paragraphId === item.paragraphId),
  }));

  const byParagraph = notesByParagraph(notes);
  const archive = (status) => notes.filter((note) => note.archived && note.status === status);

  return {
    view,
    items: view.items,
    mergedBlocks: view.mergedBlocks,
    plan: view.plan,
    draft,
    notes,
    groups,
    notesByParagraph: byParagraph,
    archives: {
      stale: archive(NOTE_STATUS.STALE),
      ignored: archive(NOTE_STATUS.IGNORED),
      rejected: archive(NOTE_STATUS.REJECTED),
      resolved: archive(NOTE_STATUS.RESOLVED),
      handled: archive(NOTE_STATUS.HANDLED),
      unlocated: archive(NOTE_STATUS.UNLOCATED),
      // 已接受、但改后的句子也定位不到：不能静默消失，进左栏回看。
      lost: notes.filter(
        (note) => note.status === NOTE_STATUS.ACCEPTED && !note.paragraphId
      ),
    },
    counts: {
      total: notes.length,
      open: notes.filter((note) => note.marker > 0 && isNoteOpen(note.status)).length,
      located: notes.filter((note) => note.paragraphIndex >= 0 && !note.draftHint).length,
      archived: notes.filter((note) => note.archived).length,
      accepted: notes.filter((note) => note.status === NOTE_STATUS.ACCEPTED).length,
      draftHints: notes.filter((note) => note.draftHint).length,
    },
    version: draft ? draft.version : 0,
  };
}

/**
 * 在当前文本里重新定位批注锚定的原句。
 *
 * 找不到或有多处相同句子都算失败：这时宁可让作者手动改，
 * 也不能拿旧区间去覆盖一段已经变了的文字。
 */
export function relocateNoteQuote(textValue, quote, options = {}) {
  const body = text(textValue);
  const raw = text(quote);
  if (!body || !raw) return { ok: false, code: 'NOT_FOUND' };

  const candidates = [raw];
  if (options.type === 'dialogue' && options.speaker) {
    const stripped = stripSpeakerPrefix(raw, options.speaker);
    if (stripped && stripped !== raw) candidates.push(stripped);
  }

  for (const candidate of candidates) {
    const hit = findQuoteRangeUnique(body, candidate);
    if (hit.ambiguous) return { ok: false, code: 'AMBIGUOUS' };
    if (hit.range) {
      return {
        ok: true,
        range: hit.range,
        quote: candidate,
        anchorText: body.slice(hit.range.start, hit.range.end),
      };
    }
  }
  return { ok: false, code: 'NOT_FOUND' };
}

/**
 * 按批注重写一段/一句的请求体。
 *
 * selection 只传重新定位后的锚定原句（逐字）；blocks 只传**真实正文块**——
 * 待定稿段落没有落笔，不能作为 inline 的上下文，更不能把 `draft:pN`
 * 这种合成 id 发给写手。
 *
 * @returns {Object|null} 目标不是真实块时返回 null（交由调用方提示）
 */
export function buildNoteRequest({
  note,
  item,
  blocks,
  workId,
  chapterId,
  anchorText,
  block = false,
}) {
  if (!item || item.synthetic || !item.id) return null;
  const head = block ? '按批注重写这一段' : '按批注改这一句';
  const lines = [`${head}：${text(note?.text).trim()}`];
  if (note?.suggestion) lines.push(`改法：${text(note.suggestion).trim()}`);
  return {
    action: 'rewrite',
    instruction: lines.join('\n'),
    selection: text(anchorText),
    blockId: item.id,
    blocks: (Array.isArray(blocks) ? blocks : []).filter(
      (block) => block && block.id && !String(block.id).startsWith('draft:')
    ),
    workId: workId || '',
    chapterId: chapterId || '',
    roleKey: 'editor',
    useMemory: false,
  };
}

/** 右栏「本轮 N 条批注」的计数。 */
export function countOpenNotes(model) {
  return model && model.counts ? model.counts.open : 0;
}

/** 某条消息自己的批注（右栏按轮次显示）。 */
export function notesOfMessage(model, messageId) {
  const id = String(messageId || '');
  if (!id || !model) return [];
  return (model.notes || []).filter((note) => String(note.messageId || '') === id);
}
