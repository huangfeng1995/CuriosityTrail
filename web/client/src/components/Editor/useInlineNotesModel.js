import { useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '../../store/workspace';
import { pickDraftMessage } from '../Assistant/draftSelection';
import { buildInlineNotes } from './inlineNotes';
import { readChapterReviews } from './noteReviews';

/**
 * 正文批注模型：所有读批注的界面都走这一个 hook。
 *
 * 正文气泡、左栏本章标注、右栏「本轮 N 条批注」读的是同一份
 * buildInlineNotes 结果（同一合并视图、同一状态优先级、同一编号）。
 * 拒绝/已解决/恢复这类本地处理记录也从这里合并进来，避免左栏与正文
 * 各读一份、各说各话。
 */
export default function useInlineNotesModel() {
  const { blocks, messages, chapter } = useWorkspace();
  const [reviewTick, setReviewTick] = useState(0);

  useEffect(() => {
    const onChanged = (event) => {
      const id = event?.detail?.chapterId;
      if (id && chapter?.id && id !== chapter.id) return;
      setReviewTick((n) => n + 1);
    };
    window.addEventListener('ct:note-reviews-changed', onChanged);
    return () => window.removeEventListener('ct:note-reviews-changed', onChanged);
  }, [chapter?.id]);

  const draftMsg = useMemo(
    () => pickDraftMessage(messages, chapter?.id),
    [messages, chapter?.id]
  );

  const localReviews = useMemo(
    () => readChapterReviews(chapter?.id),
    [chapter?.id, reviewTick]
  );

  const model = useMemo(
    () =>
      buildInlineNotes({
        blocks,
        messages,
        // 已写入正文的待定稿不再重复摊在正文里：正文块才是权威。
        // 折叠条仍由 ChapterEditor 按 draftApplied 渲染「已写入」状态。
        staged: draftMsg && !draftMsg.draftApplied ? draftMsg.staged || null : null,
        action: draftMsg && !draftMsg.draftApplied
          ? draftMsg.stagedAction || draftMsg.action || ''
          : '',
        target: draftMsg?.stagedTarget || draftMsg?.target || '',
        chapterMode: draftMsg?.chapterMode || draftMsg?.staged?.chapterMode || '',
        localReviews,
      }),
    [blocks, messages, draftMsg, localReviews]
  );

  return { model, draftMsg };
}
