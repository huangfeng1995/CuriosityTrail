import { useCallback, useMemo, useRef, useState } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import { recordAiChanges } from './aiLedger';
import { relocateNoteQuote } from './inlineNotes';
import { adoptPreview, assessPreview, composePreviewText, planNotePreview } from './notePreview';
import {
  acceptErrorMessage,
  acceptingNoteId,
  friendlyErrorMessage,
  isBlockBusy,
  runNoteAccept,
} from './noteAccept';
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
export default function useInlineNoteActions({ model }) {
  const { blocks, messages, chapter, dispatch, replaceBlockWithHistory } = useWorkspace();
  const { message: toast } = AntApp.useApp();
  const [inFlight, setInFlight] = useState({});
  // 同步副本：连点两下时 state 还没刷新，靠 ref 才能真正做到同段串行。
  const inFlightRef = useRef({});
  const [preview, setPreview] = useState(null);
  const undoStackRef = useRef([]);
  // 落笔前要读「此刻」的正文：请求返回时拿点击时的快照去覆盖会吞掉中途输入。
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;

  const currentTextOf = useCallback(
    (item) => {
      if (!item) return '';
      if (item.synthetic) return '';
      const block = (blocksRef.current || []).find((b) => b && b.id === item.blockId);
      return block ? String(block.content || '') : '';
    },
    []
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
  // 有没有「接受这一处」在途：有就禁用整章「写入正文」，避免两处同时落笔。
  const acceptingId = useMemo(() => acceptingNoteId(inFlight), [inFlight]);
  const accepting = Boolean(acceptingId);

  const setBusy = useCallback((blockKey, noteId, mode = 'preview') => {
    inFlightRef.current = { ...inFlightRef.current, [blockKey]: { noteId, mode } };
    setInFlight(inFlightRef.current);
  }, []);

  const clearBusy = useCallback((blockKey) => {
    const next = { ...inFlightRef.current };
    delete next[blockKey];
    inFlightRef.current = next;
    setInFlight(next);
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
      if (!blockKey || isBlockBusy(inFlightRef.current, blockKey)) return;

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

      setBusy(blockKey, note.noteId, 'preview');
      try {
        const res = await fetch('/api/ai/inline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(plan.request),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw Object.assign(new Error(friendlyErrorMessage(data.code, data.error)), {
            code: data.code || 'HTTP',
          });
        }
        if (data.action !== 'replace' || !data.content) {
          throw Object.assign(new Error(friendlyErrorMessage('EMPTY_RESULT')), {
            code: 'EMPTY_RESULT',
          });
        }

        const afterSentence = String(data.content);
        const guard = assessPreview(plan.kind, plan.beforeText, afterSentence);
        if (!guard.ok) throw new Error(guard.reason || '改写结果不合格，已保留原句');

        setPreview({
          noteId: note.noteId,
          mode: 'preview',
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
        // 英文原始错误（fetch failed / provider 502）一律换成中文提示。
        setPreview({
          noteId: note.noteId,
          mode: 'preview',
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
          code: e.code || '',
          error: friendlyErrorMessage(e.code, e.message),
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

  /**
   * 接受这一处：AI 现场改写锚定的这一句并直接落笔。
   *
   * 与「重写这一句」的区别：不经过预览，改完就替换正文（一次一个撤销步）。
   * 请求期间本条按钮禁用、整章「写入正文」禁用；失败时正文与待定稿
   * 一个字不动，批注回到未处理，并给出「重试」。
   */
  const accept = useCallback(
    async (note) => {
      if (!note || !note.noteId) return;
      const blockKey = note.blockId || '';
      if (!blockKey || isBlockBusy(inFlightRef.current, blockKey)) return;

      const item = itemOf(note);
      setPreview(null);
      setBusy(blockKey, note.noteId, 'accept');

      try {
        const result = await runNoteAccept({
          note,
          item,
          blocks,
          workId: chapter?.work_id,
          chapterId: chapter?.id,
          // 每次现读：请求返回后落笔前还会再读一次，重新定位锚定原句。
          getText: () => currentTextOf(item),
          fetchFn: async (payload) => {
            const res = await fetch('/api/ai/inline', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'include',
              body: JSON.stringify(payload),
            });
            const data = await res.json().catch(() => ({}));
            return { ok: res.ok, status: res.status, data };
          },
          write: (payload) => {
            const blockIndex = (blocksRef.current || []).findIndex(
              (block) => block && block.id === payload.blockId
            );
            adoptPreview(
              {
                blockId: payload.blockId,
                blockIndex,
                blockText: payload.blockText,
                nextText: payload.nextText,
                beforeText: payload.beforeText,
                afterText: payload.afterText,
              },
              {
                replaceBlockWithHistory,
                recordAiChanges,
                chapterId: chapter?.id,
                blocks: blocksRef.current,
              }
            );
            if (note.reviewKey) {
              // 已处理 + 记下归属块与这一句的前后文：
              // 原句被替换后靠 afterText 在同一块里重新定位，撤销替换仍可达。
              writeChapterReview(chapter?.id, note.reviewKey, {
                status: 'accepted',
                error: '',
                blockId: payload.blockId,
                paragraphId: item ? item.paragraphId : note.paragraphId || payload.blockId,
                beforeText: payload.beforeText,
                afterText: payload.afterText,
              });
            }
            undoStackRef.current.push({
              noteId: note.noteId,
              reviewKey: note.reviewKey || '',
              paragraphId: item ? item.paragraphId : note.paragraphId,
              blockId: payload.blockId,
              beforeText: payload.beforeText,
              afterText: payload.afterText,
            });
            if (undoStackRef.current.length > 50) undoStackRef.current.shift();
          },
        });

        if (!result.ok) {
          // 失败：正文与待定稿都没动，批注回到未处理，错误贴在原地供重试。
          if (note.reviewKey) {
            writeChapterReview(chapter?.id, note.reviewKey, {
              status: 'open',
              error: '',
              blockId: '',
              paragraphId: '',
              beforeText: '',
              afterText: '',
            });
          }
          setPreview({
            noteId: note.noteId,
            mode: 'accept',
            reviewKey: note.reviewKey || '',
            blockId: blockKey,
            paragraphId: item ? item.paragraphId : '',
            code: result.code || '',
            error: acceptErrorMessage(result.code, result.error),
          });
          return;
        }

        setPreview(null);
        toast.success('已按批注改好这一句');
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
      recordAiChanges,
      replaceBlockWithHistory,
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
        blockId: current.blockId || '',
        paragraphId: current.paragraphId || current.blockId || '',
        beforeText: current.beforeText,
        afterText: current.afterText,
      });
    }
    // staged 上可能还压着上一次的失败状态，清掉才不会盖住「已改」。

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
  }, [blocks, chapter?.id, preview, recordAiChanges, replaceBlockWithHistory, toast]);

  const closePreview = useCallback(() => setPreview(null), []);

  /**
   * 撤销一处替换：用 afterText 在当前文本里重新定位，LIFO。
   *
   * 返回是否真的还原了：拒绝一条已改写的批注时要以它成功为前提，
   * 后面又被改过的句子不能假装还原。
   */
  const undo = useCallback(
    (note, options = {}) => {
      if (!note || !note.noteId) return false;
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
        return false;
      }

      const text = currentTextOf(item);
      const located = relocateNoteQuote(text, afterText, {
        type: item.type,
        speaker: item.speaker,
      });
      if (!located.ok) {
        toast.warning('这处替换后面又被改过，不能直接撤销');
        return false;
      }
      const range = located.range;
      const nextText =
        text.slice(0, range.start) + beforeText + text.slice(range.end);
      replaceBlockWithHistory(item.blockId, { content: nextText });
      if (index >= 0) stack.splice(index, 1);
      restoreChapterReview(chapter?.id, note.reviewKey);
      if (!options.silent) toast.info('已还原这一处');
      return true;
    },
    [chapter?.id, currentTextOf, itemOf, replaceBlockWithHistory, toast]
  );

  /**
   * 拒绝 / 已解决 / 忽略 / 申诉。
   *
   * 拒绝与已解决不改正文、不需要理由，可以直接恢复为未处理；
   * 忽略仍必须写一句理由（与既有口径一致）。
   *
   * 拒绝一条「已改写」的批注时先把那一句逐字还原，再标记不改：
   * 作者点拒绝的意思是不采纳，正文里不能留着 AI 改过的句子。
   * 句子后来又被改过、定位不到时宁可报错，也不把「已拒绝」写在改过的正文上。
   */
  const review = useCallback(
    async (note, verdict, reason) => {
      const error = validateReason(reason, verdict);
      if (error) return { ok: false, error };
      const key = note?.reviewKey;
      if (!key) return { ok: false, error: '这条批注缺少标识' };

      if (verdict === 'rejected' && note?.status === 'accepted') {
        const restored = undo(note, { silent: true });
        if (!restored) {
          return {
            ok: false,
            error: '这处替换后面又被改过，不能自动还原原句，请手动改回',
          };
        }
      }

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
        return { ok: false, error: friendlyErrorMessage(e.code, e.message) };
      }
    },
    [chapter?.id, dispatch, messages, toast, undo]
  );

  /** 恢复为未处理：清掉页面上的本地处理记录，正文不受影响。 */
  const restore = useCallback(
    (note) => {
      if (!note?.reviewKey) return false;
      if (note.status === 'accepted') return false;
      restoreChapterReview(chapter?.id, note.reviewKey);
      toast.info('已恢复为未处理');
      return true;
    },
    [chapter?.id, toast]
  );

  return {
    preview,
    accept,
    accepting,
    acceptingId,
    previewNote,
    adopt,
    closePreview,
    undo,
    review,
    restore,
    busyBlocks,
  };
}
