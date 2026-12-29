import { useEffect, useMemo, useState } from 'react';
import { useWorkspace } from '../../store/workspace';
import { buildInlineNotes } from './inlineNotes';
import { readChapterReviews } from './noteReviews';

/**
 * 正文批注模型：所有读批注的界面都走这一个 hook。
 *
 * 正文气泡与左栏「已处理」读的是同一份 buildInlineNotes 结果
 * （同一合并视图、同一状态优先级、同一编号）。
 * 拒绝/已解决/恢复这类本地处理记录也从这里合并进来，避免两处各说各话。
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

  const localReviews = useMemo(
    () => readChapterReviews(chapter?.id),
    [chapter?.id, reviewTick]
  );

  const model = useMemo(
    () =>
      buildInlineNotes({
        blocks,
        messages,
        localReviews,
      }),
    [blocks, messages, localReviews]
  );

  return { model };
}
