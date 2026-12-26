import { useCallback, useMemo } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import {
  applyDraftToBlocks,
  draftStats,
  setAllAccepted,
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
        msg.chapterMode || ''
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
      toast.info('已回到生成前，正文没有改动');
    },
    [dispatch, toast, chapter, draftMsg]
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
    apply,
    revert,
    discard,
  };
}
