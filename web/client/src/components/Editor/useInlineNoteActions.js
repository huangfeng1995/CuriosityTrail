import { useCallback, useMemo, useRef, useState } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import { recordAiChanges } from './aiLedger';
import { assessLocalRewrite } from './writebackGuard';
import { buildNoteRequest, relocateNoteQuote } from './inlineNotes';
import { submitFindingReview, validateReason } from '../Assistant/findingReview';
import { stagedParagraphText } from '../Assistant/draftParagraphs';

/**
 * 正文批注的动作层：接受一处、撤销替换、忽略、申诉。
 *
 * 规则（评审定稿）：
 *   - 落笔前一定用 findQuoteRange 在当前文本里重新定位锚定原句，
 *     找不到或有多处相同句子就失败、批注回到未处理；
 *   - 同一块同一时刻只允许一个在途请求，其他接受按钮禁用；
 *   - 一次接受 = 一个撤销步（replaceBlockWithHistory），待定稿段落走
 *     staged 文本原语，不记 draft:pN 到 AI 改动账本；
 *   - 撤销替换用 afterText 在当前文本重定位，LIFO。
 */
export default function useInlineNoteActions({ model, draftMsg, chapterDraft }) {
  const { blocks, messages, chapter, dispatch, replaceBlockWithHistory } = useWorkspace();
  const { message: toast } = AntApp.useApp();
  const [inFlight, setInFlight] = useState({});
  const undoStackRef = useRef([]);

  const currentTextOf = useCallback(
    (item) => {
      if (!item) return '';
      if (item.synthetic) {
        return stagedParagraphText(draftMsg?.staged, item.draftParagraphId) || '';
      }
      const block = (blocks || []).find((b) => b && b.id === item.blockId);
      return block ? String(block.content || '') : '';
    },
    [blocks, draftMsg]
  );

  const itemOf = useCallback(
    (note) => {
      if (!note) return null;
      return (
        (model?.items || []).find(
          (item) => item.id === note.blockId || item.paragraphId === note.paragraphId
        ) || null
      );
    },
    [model]
  );

  /** 把改好的整段文本写回：真实块走 store 独立撤销步，待定稿走 staged 原语。 */
  const writeText = useCallback(
    (item, beforeText, afterText) => {
      if (!item) return;
      if (item.synthetic) {
        chapterDraft?.editParagraphText?.(item.draftParagraphId, afterText, {
          track: false,
          beforeText,
        });
        return;
      }
      const index = (blocks || []).findIndex((b) => b && b.id === item.blockId);
      recordAiChanges({
        chapterId: chapter?.id,
        source: 'inline',
        baselineBlocks: blocks,
        changes: [
          {
            blockId: item.blockId,
            blockIndex: index,
            before: beforeText,
            after: afterText,
            action: 'replace',
            reason: '按正文批注修改这一句',
            instruction: '',
          },
        ],
      });
      replaceBlockWithHistory(item.blockId, { content: afterText });
    },
    [blocks, chapter?.id, chapterDraft, replaceBlockWithHistory]
  );

  const busyBlocks = useMemo(
    () => new Set(Object.keys(inFlight)),
    [inFlight]
  );

  /**
   * 接受一处批注。
   *
   * @param {Object} note inlineNotes 产出的一条批注
   */
  const accept = useCallback(
    async (note) => {
      if (!note || !note.noteId) return;
      const blockKey = note.blockId || note.paragraphId || '';
      if (!blockKey || inFlight[blockKey]) return;

      const item = itemOf(note);
      const text = currentTextOf(item);
      if (!item || !text) {
        chapterDraft?.setNote?.(note.noteId, {
          status: 'failed',
          error: '这一段的正文还没加载好',
        });
        toast.warning('这一段的正文还没加载好');
        return;
      }

      // 当前文本里重新定位锚定原句：找不到 / 歧义都失败，回未处理。
      const located = relocateNoteQuote(text, note.quote, {
        type: item.type,
        speaker: item.speaker,
      });
      if (!located.ok) {
        const reason =
          located.code === 'AMBIGUOUS'
            ? '原句在这一段里出现多次，先手动改清楚要改哪一句'
            : '正文里已经找不到这句原话，先手动改';
        chapterDraft?.setNote?.(note.noteId, { status: 'failed', error: reason });
        toast.warning(reason);
        return;
      }

      const beforeSentence = located.anchorText;
      const payload = buildNoteRequest({
        note,
        item,
        mergedBlocks: model?.mergedBlocks || [],
        workId: chapter?.work_id,
        chapterId: chapter?.id,
        anchorText: beforeSentence,
      });

      setInFlight((prev) => ({ ...prev, [blockKey]: note.noteId }));
      chapterDraft?.setNote?.(note.noteId, { status: 'rewriting', error: '' });

      try {
        const res = await fetch('/api/ai/inline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(payload),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '请求失败');
        if (data.action !== 'replace' || !data.content) {
          throw new Error('这次没有改出来，原文已保留');
        }

        const afterSentence = String(data.content);
        const guard = assessLocalRewrite(beforeSentence, afterSentence);
        if (!guard.ok) throw new Error(guard.reason || '改写结果不合格，已保留原句');

        const range = located.range;
        const nextText =
          text.slice(0, range.start) + afterSentence + text.slice(range.end);
        writeText(item, text, nextText);

        chapterDraft?.setNote?.(note.noteId, {
          status: 'accepted',
          beforeText: beforeSentence,
          afterText: afterSentence,
          blockId: blockKey,
          at: Date.now(),
          error: '',
        });

        // LIFO：撤销替换时只认自己这一步，不依赖全局 undo。
        undoStackRef.current.push({
          noteId: note.noteId,
          paragraphId: item.paragraphId,
          blockId: blockKey,
          synthetic: item.synthetic,
          draftParagraphId: item.draftParagraphId || '',
          beforeText: beforeSentence,
          afterText: afterSentence,
        });
        if (undoStackRef.current.length > 50) undoStackRef.current.shift();
        toast.success('已改这一处');
      } catch (e) {
        // 失败不写正文，批注回到可重试状态（failed），按钮仍可用。
        chapterDraft?.setNote?.(note.noteId, {
          status: 'failed',
          error: e.message || '这次没有改出来',
        });
        toast.warning(e.message || '这次没有改出来，原文已保留');
      } finally {
        setInFlight((prev) => {
          const next = { ...prev };
          delete next[blockKey];
          return next;
        });
      }
    },
    [
      chapterDraft,
      chapter?.id,
      chapter?.work_id,
      currentTextOf,
      inFlight,
      itemOf,
      model?.mergedBlocks,
      toast,
      writeText,
    ]
  );

  /** 撤销一处替换：用 afterText 在当前文本里重新定位。 */
  const undo = useCallback(
    (note) => {
      if (!note || !note.noteId) return;
      const stack = undoStackRef.current;
      let index = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].noteId === note.noteId) {
          index = i;
          break;
        }
      }
      const entry = index >= 0 ? stack[index] : null;
      const beforeText = entry ? entry.beforeText : note.localNote?.beforeText;
      const afterText = entry ? entry.afterText : note.localNote?.afterText;
      const item = entry
        ? (model?.items || []).find((it) => it.paragraphId === entry.paragraphId) || itemOf(note)
        : itemOf(note);
      if (!beforeText || !afterText || !item) {
        toast.warning('找不到这一步替换，先手动改');
        return;
      }

      const text = currentTextOf(item);
      const located = relocateNoteQuote(text, afterText, {
        type: item.type,
        speaker: item.speaker,
      });
      if (!located.ok) {
        toast.warning('这处替换后面又被改过，不能直接撤销');
        return;
      }
      const range = located.range;
      const nextText =
        text.slice(0, range.start) + beforeText + text.slice(range.end);
      writeText(item, text, nextText);
      if (index >= 0) stack.splice(index, 1);
      chapterDraft?.clearNote?.(note.noteId);
      toast.info('已还原这一处');
    },
    [chapterDraft, currentTextOf, itemOf, model, toast, writeText]
  );

  /** 忽略 / 申诉：复用服务端接口与本地理由校验。 */
  const review = useCallback(
    async (note, verdict, reason) => {
      const error = validateReason(reason, verdict);
      if (error) return { ok: false, error };
      const messageId = note?.messageId;
      const serverMessageId = note?.serverMessageId || messageId;
      const findingId = note?.id;
      if (!messageId || !findingId) return { ok: false, error: '这条批注缺少标识' };
      if (!serverMessageId || String(serverMessageId).startsWith('a-')) {
        return { ok: false, error: '这条回复还没有存好，稍后再试' };
      }
      try {
        const data = await submitFindingReview({
          messageId: serverMessageId,
          findingId,
          verdict,
          reason,
          chapterId: chapter?.id || '',
        });
        const reviewData = data.review || { verdict, reason, reply: '' };
        // 把结果贴回那条消息：刷新前先让正文/左栏看到「已忽略/已申诉」。
        const msg = (messages || []).find((m) => m && m.id === messageId);
        if (msg && Array.isArray(msg.findings)) {
          dispatch({
            type: 'message/update',
            id: messageId,
            patch: {
              findings: msg.findings.map((item) =>
                item && String(item.id) === String(findingId)
                  ? { ...item, review: reviewData }
                  : item
              ),
            },
          });
        }
        if (verdict === 'ignored') toast.success('已忽略，可在左栏「已忽略」里回看');
        else if (data.replyError) toast.warning(`申诉已记下：${data.replyError}`);
        else toast.success('申诉已提交，审稿人已回应');
        return { ok: true, review: reviewData };
      } catch (e) {
        return { ok: false, error: e.message || '没记下来，稍后再试' };
      }
    },
    [chapter?.id, dispatch, messages, toast]
  );

  return { accept, undo, review, busyBlocks };
}
