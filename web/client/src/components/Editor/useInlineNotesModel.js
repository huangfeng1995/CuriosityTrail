import { useMemo } from 'react';
import { useWorkspace } from '../../store/workspace';
import { pickDraftMessage } from '../Assistant/draftSelection';
import { buildInlineNotes } from './inlineNotes';

/**
 * 正文批注模型：所有读批注的界面都走这一个 hook。
 *
 * 正文气泡、左栏本章标注、右栏「本轮 N 条批注」读的是同一份
 * buildInlineNotes 结果（同一合并视图、同一状态优先级、同一编号）。
 */
export default function useInlineNotesModel() {
  const { blocks, messages, chapter } = useWorkspace();

  const draftMsg = useMemo(
    () => pickDraftMessage(messages, chapter?.id),
    [messages, chapter?.id]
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
      }),
    [blocks, messages, draftMsg]
  );

  return { model, draftMsg };
}
