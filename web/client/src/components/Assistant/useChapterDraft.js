import { useCallback, useEffect, useMemo, useRef } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import {
  applyDraftToBlocks,
  createDraft,
  draftStats,
  normalizeStaged,
  setAllAccepted,
  setStagedNote,
  setStagedParagraphText,
  clearStagedNote,
  stagedParagraphText,
  toggleParagraph,
} from './draftParagraphs';
import { changesBetweenBlocks, recordAiChanges } from '../Editor/aiLedger';
import { dismissProposalsFrom, scanAdoptedBlock } from './proposalScan';
import { draftBelongsTo, pickDraftMessage } from './draftSelection';

export { draftBelongsTo, pickDraftMessage };

/**
 * 本章待定稿：勾选、写入、撤销、放弃。
 *
 * 这套动作原先只活在右侧栏里，导致「正文只有右栏能读」。现在中间编辑器的
 * 待定稿预览层与右栏的紧凑操作条共用这一份逻辑：状态都落在消息上
 * （msg.staged / msg.draftApplied），两处只是同一份数据的两个入口，
 * 不会出现「中间写一遍、右栏再写一遍」。
 *
 * 纯视图状态不放进这里；纯函数规则仍在 ./draftParagraphs 与 ./draftSelection。
 */

/**
 * 未落笔的待定稿存在浏览器本地。
 *
 * 待定稿是客户端状态（消息上的 staged），服务端会话里没有它；
 * 换布局（宽屏 ↔ 窄屏）、刷新页面都会让会话重新从服务端回放，
 * 不存一份的话草稿会凭空消失——作者会以为写手白写了。
 * 只按章存，落笔或放弃后立即清掉。
 */
const DRAFT_STORAGE_KEY = 'ct:pending-drafts';

function readDraftStore() {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    return {};
  }
}

function writeDraftStore(store) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    /* 存不下就只丢「刷新后还在」这一点，不影响本次会话 */
  }
}

/** 被作者放弃的整章回复（按章记 id），避免刷新后又变回待定稿。 */
const DISCARDED_STORAGE_KEY = 'ct:draft-discarded';

function readDiscardedStore() {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(DISCARDED_STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    return {};
  }
}

function writeDiscardedStore(map) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(DISCARDED_STORAGE_KEY, JSON.stringify(map));
  } catch (e) {
    /* 同上：只影响刷新后的判断 */
  }
}

/** 放弃/丢弃这一章的待定稿：本地也删掉，刷新后不该再挂回来。 */
export function forgetPendingDraft(chapterId, messageKey) {
  if (!chapterId) return;
  const store = readDraftStore();
  if (store[chapterId]) {
    delete store[chapterId];
    writeDraftStore(store);
  }
  if (!messageKey) return;
  // 记下被放弃的那条回复：刷新后从服务端回放的整章回复不能又被当成新草稿。
  const map = readDiscardedStore();
  map[chapterId] = [...new Set([...(map[chapterId] || []), messageKey])].slice(-20);
  writeDiscardedStore(map);
}

/** 这条整章回复是不是已经被作者放弃过。 */
export function isChapterReplyDiscarded(chapterId, msg) {
  if (!chapterId || !msg) return false;
  const list = readDiscardedStore()[chapterId] || [];
  return (
    (msg.id && list.includes(msg.id)) ||
    (msg.serverMessageId && list.includes(msg.serverMessageId))
  );
}

/**
 * 记下这次整章生成用的是哪种口径（overwrite / continue / ''）。
 *
 * 服务端消息不存 chapterMode，刷新后从服务端回放时这条信息就丢了，
 * 覆盖生成会被当成 append 落笔。这里按章 + 消息 id 单独记一份，
 * 与待定稿正文分开保存——待定稿被写入/放弃后仍能查到这一轮的口径。
 */
const MODE_STORAGE_KEY = 'ct:draft-modes';

function readModeStore() {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(MODE_STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    return {};
  }
}

function writeModeStore(store) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MODE_STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    /* 同上：只影响刷新后的覆盖口径 */
  }
}

export function rememberDraftMode(chapterId, msg, mode) {
  const value = String(mode || '');
  if (!chapterId || !value || !msg) return;
  const keys = [msg.id, msg.serverMessageId].filter(Boolean).map(String);
  if (!keys.length) return;
  const store = readModeStore();
  const map = store[chapterId] && typeof store[chapterId] === 'object' ? store[chapterId] : {};
  keys.forEach((key) => {
    map[key] = value;
  });
  store[chapterId] = map;
  writeModeStore(store);
}

export function readDraftMode(chapterId, msg) {
  if (!chapterId || !msg) return '';
  const map = readModeStore()[chapterId] || {};
  return map[String(msg.serverMessageId || '')] || map[String(msg.id || '')] || '';
}

export default function useChapterDraft() {
  const {
    work,
    chapter,
    blocks,
    messages,
    sending,
    dispatch,
    replaceBlocks,
  } = useWorkspace();
  const { message: toast } = AntApp.useApp();

  const draftMsg = useMemo(
    () => pickDraftMessage(messages, chapter?.id),
    [messages, chapter?.id]
  );
  const draft = draftMsg?.staged || null;
  const applied = Boolean(draftMsg?.draftApplied);
  const stats = useMemo(() => draftStats(draft), [draft]);
  const disabled = Boolean(sending);
  const blockedByChapter = Boolean(
    draftMsg?.chapterId && chapter?.id && draftMsg.chapterId !== chapter.id
  );

  // 已经为哪一章做过「恢复 / 确认没有可恢复的草稿」。
  const hydratedRef = useRef('');

  // 把本地存的待定稿挂回这一章的消息上。
  //
  // 不能只挂一次：切布局/刷新时右栏会重新从服务端回放会话，
  // messages 被整批替换成「没有 staged」的版本，草稿会跟着消失。
  // 所以只要当前没有待定稿、本地又存着，就再挂一次。
  useEffect(() => {
    if (!chapter?.id) return;
    if (draftMsg) {
      hydratedRef.current = chapter.id;
      return;
    }
    const saved = readDraftStore()[chapter.id];
    const savedStaged = saved ? normalizeStaged(saved.staged) : null;
    if (!savedStaged) {
      // 本地没有草稿（换了浏览器 / 清过缓存）：服务端回放的整章回复
      // 仍应按待定稿进中间，而不是作为一条大卡片留在右栏。
      const list = Array.isArray(messages) ? messages : [];
      const discarded = readDiscardedStore()[chapter.id] || [];
      const candidate = [...list]
        .reverse()
        .find((item) => {
          if (!item || item.role !== 'assistant' || item.staged || item.applied) return false;
          if (discarded.includes(item.id)) return false;
          if (discarded.includes(item.serverMessageId)) return false;
          const content = String(item.content || '').trim();
          if (!content) return false;
          // 整章续写 / 不带目标的整章改写都算整章；行内改写留在原处。
          if (item.action === 'append') return true;
          if (item.action === 'replace' && !item.target) return true;
          return content.length >= 300;
        });
      // 回放时服务端消息里没有 chapterMode：从按章记下的口径表里补回来，
      // 否则覆盖生成会被当成 append 落笔。
      const chapterMode = candidate
        ? candidate.chapterMode || readDraftMode(chapter.id, candidate) || ''
        : '';
      const rebuilt = candidate
        ? createDraft(candidate.content, { chapterMode })
        : null;
      if (rebuilt && rebuilt.paragraphs.length >= 2) {
        dispatch({
          type: 'message/update',
          id: candidate.id,
          patch: {
            staged: normalizeStaged(rebuilt),
            chapterMode,
            stagedAction: candidate.action || 'append',
            stagedTarget: candidate.target || '',
            stagedSnapshot: null,
          },
        });
      }
      hydratedRef.current = chapter.id;
      return;
    }
    const list = Array.isArray(messages) ? messages : [];
    const target =
      (saved.serverMessageId &&
        list.find((item) => item.serverMessageId === saved.serverMessageId)) ||
      list.find((item) => item.id === saved.messageId) ||
      [...list].reverse().find((item) => item.role === 'assistant' && !item.staged);
    if (!target) return;
    dispatch({
      type: 'message/update',
      id: target.id,
      patch: {
        staged: savedStaged,
        draftApplied: !!saved.draftApplied,
        chapterMode: saved.chapterMode || '',
        stagedAction: saved.stagedAction || '',
        stagedTarget: saved.stagedTarget || '',
        stagedSnapshot: saved.stagedSnapshot || null,
      },
    });
    hydratedRef.current = chapter.id;
  }, [chapter?.id, messages, draftMsg, dispatch]);

  // 草稿有变化就写回本地。删除只在「放弃」时做（见 discard / forgetPendingDraft）：
  // 这里若看到空就删，会在会话回放的瞬间把还没挂回来的草稿一起删掉。
  useEffect(() => {
    if (!chapter?.id || hydratedRef.current !== chapter.id) return;
    if (!draftMsg || !draftMsg.staged) return;
    // 记下这一轮的口径（overwrite / continue），刷新回放时要用。
    rememberDraftMode(chapter.id, draftMsg, draftMsg.chapterMode || '');
    const normalized = normalizeStaged(draftMsg.staged);
    const store = readDraftStore();
    store[chapter.id] = {
      messageId: draftMsg.id,
      serverMessageId: draftMsg.serverMessageId || '',
      staged: normalized,
      draftApplied: !!draftMsg.draftApplied,
      chapterMode: draftMsg.chapterMode || '',
      stagedAction: draftMsg.stagedAction || draftMsg.action || '',
      stagedTarget: draftMsg.stagedTarget || draftMsg.target || '',
      stagedSnapshot: draftMsg.stagedSnapshot || null,
    };
    writeDraftStore(store);
  }, [chapter?.id, draftMsg, draftMsg?.staged, draftMsg?.draftApplied]);

  /** 勾选/取消一段。只动这条消息上的待定稿，不碰正文。 */
  const toggle = useCallback(
    (paragraphId, msg = draftMsg) => {
      if (!msg?.staged) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: toggleParagraph(msg.staged, paragraphId) },
      });
    },
    [dispatch, draftMsg]
  );

  /** 全接受 / 全拒绝。 */
  const setAll = useCallback(
    (accepted, msg = draftMsg) => {
      if (!msg?.staged) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: setAllAccepted(msg.staged, accepted) },
      });
    },
    [dispatch, draftMsg]
  );

  /**
   * 写入正文：只落被接受的段落，块类型按段落形态保留。
   *
   * 整次写入只记一个撤销点（replaceBlocks），并把写入前的整章块存在消息上，
   * 「撤销这次写入」据此逐字回到生成前。
   */
  const apply = useCallback(
    (msg = draftMsg) => {
      if (!msg?.staged || msg.draftApplied) return;
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再写入');
        return;
      }

      const result = applyDraftToBlocks(
        blocks,
        msg.staged,
        msg.stagedAction || msg.action,
        msg.stagedTarget || msg.target,
        msg.chapterMode || msg.staged?.chapterMode || ''
      );
      if (!result) {
        toast.warning('至少接受一段再写入');
        return;
      }

      const before = blocks;
      replaceBlocks(result.blocks);
      recordAiChanges({
        chapterId: chapter?.id,
        source: 'chapter',
        baselineBlocks: before,
        changes: changesBetweenBlocks(before, result.blocks).map((item) => ({
          ...item,
          reason: msg.reason || '',
          instruction: '',
        })),
      });
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          applied: true,
          draftApplied: true,
          stagedSnapshot: before,
          snapshot: null,
        },
      });
      toast.success(`已写入 ${result.accepted} 段`);

      const acceptedText = result.blocks
        .filter((block) => result.insertedIds.includes(block.id))
        .map((block) => block.content)
        .filter(Boolean)
        .join('\n\n');
      if (work?.id && chapter?.id && acceptedText) {
        scanAdoptedBlock({
          workId: work.id,
          chapterId: chapter.id,
          blockId: result.insertedIds[0],
          text: acceptedText,
          originRef: msg.id,
        }).then((data) => {
          if (data?.proposals?.length) {
            window.dispatchEvent(new CustomEvent('ct:proposals-changed'));
          }
        });
      }
    },
    [blocks, replaceBlocks, dispatch, toast, work, chapter, draftMsg]
  );

  /** 撤销这次写入：整章块回到生成前的那一份。 */
  const revert = useCallback(
    (msg = draftMsg) => {
      if (!msg?.stagedSnapshot) return;
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再撤销');
        return;
      }
      replaceBlocks(msg.stagedSnapshot);
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { applied: false, draftApplied: false },
      });
      toast.info('已撤销，正文回到生成前');
      if (msg.id) dismissProposalsFrom(msg.id);
    },
    [replaceBlocks, dispatch, toast, chapter, draftMsg]
  );

  /** 放弃这一版待定稿：正文一个字都没动过。 */
  const discard = useCallback(
    (msg = draftMsg) => {
      if (msg?.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再操作');
        return;
      }
      if (!msg) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: null, draftApplied: false },
      });
      // 本地也立刻清掉：刷新后不该把作者已经放弃的草稿再挂回来。
      forgetPendingDraft(chapter?.id, msg.serverMessageId || msg.id);
      toast.info('已回到生成前，正文没有改动');
    },
    [dispatch, toast, chapter, draftMsg]
  );

  /** 明确接受 / 放弃某一段（不是翻转）。 */
  const setAccepted = useCallback(
    (paragraphId, accepted, msg = draftMsg) => {
      if (!msg?.staged) return;
      const normalized = normalizeStaged(msg.staged);
      if (!normalized) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          staged: {
            ...normalized,
            paragraphs: normalized.paragraphs.map((item) =>
              item && item.id === paragraphId
                ? { ...item, accepted: Boolean(accepted) }
                : item
            ),
          },
        },
      });
    },
    [dispatch, draftMsg]
  );

  /** 手动编辑待定稿段落时的撤销栈（只记文本，不碰正文块）。 */
  const paragraphUndoRef = useRef([]);

  /** 记一条批注的本地处理状态（accepted / rejected / rewriting / failed…）。 */
  const setNote = useCallback(
    (noteId, patch, msg = draftMsg) => {
      if (!msg?.staged || !noteId) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: setStagedNote(msg.staged, noteId, patch) },
      });
    },
    [dispatch, draftMsg]
  );

  /** 撤销替换后把批注恢复成未处理。 */
  const clearNote = useCallback(
    (noteId, msg = draftMsg) => {
      if (!msg?.staged || !noteId) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: clearStagedNote(msg.staged, noteId) },
      });
    },
    [dispatch, draftMsg]
  );

  /**
   * 改一段待定稿的文本。
   *
   * 这是「手动编辑」与「接受一处批注」共用的原语：记下 beforeText，
   * 手动编辑可以逐步撤销；批注替换自带 afterText 定位的撤销栈，
   * 传 track=false 避免两套撤销互相打架。
   */
  const editParagraphText = useCallback(
    (paragraphId, nextText, options = {}, msg = draftMsg) => {
      if (!msg?.staged) return null;
      const beforeText = stagedParagraphText(msg.staged, paragraphId);
      if (beforeText === null) return null;
      if (options.track !== false) {
        paragraphUndoRef.current.push({
          messageId: msg.id,
          paragraphId,
          beforeText,
        });
        if (paragraphUndoRef.current.length > 50) paragraphUndoRef.current.shift();
      }
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          staged: setStagedParagraphText(msg.staged, paragraphId, nextText),
        },
      });
      return beforeText;
    },
    [dispatch, draftMsg]
  );

  /** 撤销最近一次手动编辑（LIFO，只撤这一步）。 */
  const undoParagraphEdit = useCallback(
    (msg = draftMsg) => {
      if (!msg?.staged) return null;
      const stack = paragraphUndoRef.current;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].messageId !== msg.id) continue;
        const [entry] = stack.splice(i, 1);
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: {
            staged: setStagedParagraphText(msg.staged, entry.paragraphId, entry.beforeText),
          },
        });
        return entry;
      }
      return null;
    },
    [dispatch, draftMsg]
  );

  return {
    draftMsg,
    draft,
    applied,
    stats,
    disabled,
    blockedByChapter,
    toggle,
    setAll,
    setAccepted,
    apply,
    revert,
    discard,
    setNote,
    clearNote,
    editParagraphText,
    undoParagraphEdit,
  };
}
