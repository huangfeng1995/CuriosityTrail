import { useCallback, useMemo, useRef, useState } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import { recordAiChanges } from './aiLedger';
import { relocateNoteQuote } from './inlineNotes';
import { adoptPreview, assessPreview, composePreviewText, planNotePreview } from './notePreview';
import { submitFindingReview, validateReason } from '../Assistant/findingReview';
import {
  clearChapterReview,
  restoreChapterReview,
  writeChapterReview,
} from './noteReviews';

/**
 * 正文批注的动作层：预览改写、采用这一版、撤销替换、拒绝/已解决/忽略/申诉、恢复未处理。
 *
 * 规则（评审定稿 v2.1）：
 *   - 批注只锚定真实正文块；待定稿段落只出质量提示，不提供改写；
 *   - 「重写这一句 / 按批注重写这一段」只预览，不自动落笔；
 *     点「采用这版」才替换，一次采用 = 一个撤销步（replaceBlockWithHistory）；
 *   - 拒绝 / 已解决不需要理由、正文不变；忽略仍必须写一句理由；
 *   - 落笔前用 findQuoteRange 在当前文本里重新定位锚定原句，
 *     找不到或有多处相同句子就失败、批注回到未处理；
 *   - 同一块同一时刻只允许一个在途请求，其他按钮禁用。
 */
export default function useInlineNoteActions({ model, chapterDraft }) {
  const { blocks, messages, chapter, dispatch, replaceBlockWithHistory } = useWorkspace();
  const { message: toast } = AntApp.useApp();
  const [inFlight, setInFlight] = useState({});
  const [preview, setPreview] = useState(null);
  const undoStackRef = useRef([]);

  const currentTextOf = useCallback(
    (item) => {
      if (!item) return '';
      if (item.synthetic) return '';
      const block = (blocks || []).find((b) => b && b.id === item.blockId);
      return block ? String(block.content || '') : '';
    },
    [blocks]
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

  const busyBlocks = useMemo(() => new Set(Object.keys(inFlight)), [inFlight]);

  const setBusy = useCallback((blockKey, noteId) => {
    setInFlight((prev) => ({ ...prev, [blockKey]: noteId }));
  }, []);

  const clearBusy = useCallback((blockKey) => {
    setInFlight((prev) => {
      const next = { ...prev };
      delete next[blockKey];
      return next;
    });
  }, []);

  /** 记一条本地失败原因：批注仍是未处理，作者可以原地重试。 */
  const markFailed = useCallback(
    (note, error) => {
      if (!note?.reviewKey) return;
      writeChapterReview(chapter?.id, note.reviewKey, { status: 'failed', error });
    },
    [chapter?.id]
  );

  /**
   * 生成一版预览（句级或整段级），只取结果，不写正文。
   */
  const previewNote = useCallback(
    async (note) => {
      if (!note || !note.noteId) return;
      const blockKey = note.blockId || '';
      if (!blockKey || inFlight[blockKey]) return;

      const item = itemOf(note);
      const plan = planNotePreview({
        note,
        item,
        text: currentTextOf(item),
        blocks,
        workId: chapter?.work_id,
        chapterId: chapter?.id,
      });
      if (!plan.ok) {
        markFailed(note, plan.reason);
        toast.warning(plan.reason);
        return;
      }

      setBusy(blockKey, note.noteId);
      try {
        const res = await fetch('/api/ai/inline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(plan.request),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '请求失败');
        if (data.action !== 'replace' || !data.content) {
          throw new Error('这次没有改出来，原文已保留');
        }

        const afterSentence = String(data.content);
        const guard = assessPreview(plan.kind, plan.beforeText, afterSentence);
        if (!guard.ok) throw new Error(guard.reason || '改写结果不合格，已保留原句');

        setPreview({
          noteId: note.noteId,
          reviewKey: note.reviewKey || '',
          blockId: plan.blockId,
          blockIndex: (blocks || []).findIndex((b) => b && b.id === plan.blockId),
          paragraphId: item ? item.paragraphId : '',
          kind: plan.kind,
          beforeText: plan.beforeText,
          blockText: plan.blockText,
          range: plan.range,
          afterText: afterSentence,
          nextText: composePreviewText(plan.blockText, plan.range, afterSentence),
          error: '',
        });
        // 之前失败过的那条批注回到未处理：现在有可采用的版本了。
        if (note.status === 'failed') {
          writeChapterReview(chapter?.id, note.reviewKey, { status: 'open', error: '' });
        }
      } catch (e) {
        // 失败不写正文：预览里说明原因，批注仍是未处理，可以再改一次。
        setPreview({
          noteId: note.noteId,
          reviewKey: note.reviewKey || '',
          blockId: blockKey,
          blockIndex: -1,
          paragraphId: item ? item.paragraphId : '',
          kind: plan.kind,
          beforeText: plan.beforeText,
          blockText: plan.blockText,
          range: plan.range,
          afterText: '',
          nextText: '',
          error: e.message || '这次没有改出来',
        });
      } finally {
        clearBusy(blockKey);
      }
    },
    [
      blocks,
      chapter?.id,
      chapter?.work_id,
      clearBusy,
      currentTextOf,
      inFlight,
      itemOf,
      markFailed,
      setBusy,
      toast,
    ]
  );

  /** 采用当前预览：替换一块正文，一次一个撤销点。 */
  const adopt = useCallback(() => {
    const current = preview;
    if (!current || current.error || !current.nextText) return;

    const change = adoptPreview(current, {
      replaceBlockWithHistory,
      recordAiChanges,
      chapterId: chapter?.id,
      blocks,
    });
    if (!change) {
      toast.warning('这一步没写进正文，稍后再试');
      return;
    }

    if (current.reviewKey) {
      writeChapterReview(chapter?.id, current.reviewKey, {
        status: 'accepted',
        error: '',
        beforeText: current.beforeText,
        afterText: current.afterText,
      });
    }
    // staged 上可能还压着上一次的失败状态，清掉才不会盖住「已改」。
    if (current.noteId) chapterDraft?.clearNote?.(current.noteId);

    undoStackRef.current.push({
      noteId: current.noteId,
      reviewKey: current.reviewKey || '',
      paragraphId: current.paragraphId,
      blockId: current.blockId,
      beforeText: current.beforeText,
      afterText: current.afterText,
    });
    if (undoStackRef.current.length > 50) undoStackRef.current.shift();

    setPreview(null);
    toast.success('已采用这一版');
  }, [blocks, chapter?.id, chapterDraft, preview, recordAiChanges, replaceBlockWithHistory, toast]);

  const closePreview = useCallback(() => setPreview(null), []);

  /** 撤销一处替换：用 afterText 在当前文本里重新定位，LIFO。 */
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
      const beforeText = entry ? entry.beforeText : note.beforeText;
      const afterText = entry ? entry.afterText : note.afterText;
      const item = itemOf(note);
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
      replaceBlockWithHistory(item.blockId, { content: nextText });
      if (index >= 0) stack.splice(index, 1);
      chapterDraft?.clearNote?.(note.noteId);
      restoreChapterReview(chapter?.id, note.reviewKey);
      toast.info('已还原这一处');
    },
    [chapter?.id, chapterDraft, currentTextOf, itemOf, replaceBlockWithHistory, toast]
  );

  /**
   * 拒绝 / 已解决 / 忽略 / 申诉。
   *
   * 拒绝与已解决不改正文、不需要理由，可以直接恢复为未处理；
   * 忽略仍必须写一句理由（与既有口径一致）。
   */
  const review = useCallback(
    async (note, verdict, reason) => {
      const error = validateReason(reason, verdict);
      if (error) return { ok: false, error };
      const key = note?.reviewKey;
      if (!key) return { ok: false, error: '这条批注缺少标识' };

      const messageId = note?.messageId;
      const serverMessageId = note?.serverMessageId || messageId;
      const findingId = note?.id;
      const reasonText = String(reason || '').trim();

      // 拒绝 / 已解决：正文不变，本地立刻生效；服务端目前还没收录这两个
      // verdict，先尽力提交（后端补上后就能落库），失败不影响本地状态。
      if (verdict === 'rejected' || verdict === 'resolved') {
        writeChapterReview(chapter?.id, key, { status: verdict, reason: reasonText });
        if (serverMessageId && findingId && !String(serverMessageId).startsWith('a-')) {
          submitFindingReview({
            messageId: serverMessageId,
            findingId,
            verdict,
            reason: reasonText,
            chapterId: chapter?.id || '',
          }).catch(() => {});
        }
        toast.success(verdict === 'rejected' ? '已记下：这条不改' : '已标为已解决');
        return { ok: true, local: true };
      }

      if (!messageId || !findingId) return { ok: false, error: '这条批注缺少标识' };
      if (!serverMessageId || String(serverMessageId).startsWith('a-')) {
        return { ok: false, error: '这条回复还没有存好，稍后再试' };
      }

      // 忽略先本地落一份，服务端失败时再撤回：作者点完就该看到它离开待办。
      if (verdict === 'ignored') {
        writeChapterReview(chapter?.id, key, { status: 'ignored', reason: reasonText });
      }

      try {
        const data = await submitFindingReview({
          messageId: serverMessageId,
          findingId,
          verdict,
          reason: reasonText,
          chapterId: chapter?.id || '',
        });
        const reviewData = data.review || { verdict, reason: reasonText, reply: '' };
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
        if (verdict === 'ignored') toast.success('已忽略，可在左栏「已处理」里回看');
        else if (data.replyError) toast.warning(`申诉已记下：${data.replyError}`);
        else toast.success('申诉已提交，审稿人已回应');
        return { ok: true, review: reviewData };
      } catch (e) {
        if (verdict === 'ignored') clearChapterReview(chapter?.id, key);
        return { ok: false, error: e.message || '没记下来，稍后再试' };
      }
    },
    [chapter?.id, dispatch, messages, toast]
  );

  /** 恢复为未处理：清掉页面上的本地处理记录，正文不受影响。 */
  const restore = useCallback(
    (note) => {
      if (!note?.reviewKey) return false;
      if (note.status === 'accepted') return false;
      restoreChapterReview(chapter?.id, note.reviewKey);
      chapterDraft?.clearNote?.(note.noteId);
      toast.info('已恢复为未处理');
      return true;
    },
    [chapter?.id, chapterDraft, toast]
  );

  return {
    preview,
    previewNote,
    adopt,
    closePreview,
    undo,
    review,
    restore,
    busyBlocks,
  };
}
