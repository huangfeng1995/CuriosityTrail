import React from 'react';
import { Button } from 'antd';
import { CheckCheck, Maximize2, Undo2 } from 'lucide-react';
import { draftStats } from '../Assistant/draftParagraphs';

/**
 * 待定稿折叠条：固定占一行（34px 网格）。
 *
 * 段落本体内联在正文里（DraftPreviewLayer 原先固定在最上方，已废弃）；
 * 这一行只放总状态与整章级动作，不铺开正文，也不压正文列宽。
 */
export default function InlineDraftBar({
  draft,
  applied = false,
  disabled = false,
  chapterLabel = '',
  noteCount = 0,
  onSetAll,
  onApply,
  onRevert,
  onDiscard,
  onOpenTaskSheet,
  onOpenAnnotations,
  onOpenDraft,
}) {
  const stats = React.useMemo(() => draftStats(draft), [draft]);
  if (!stats.total) return null;

  return (
    <div className="ct-inline-bar" role="group" aria-label="待定稿">
      <span className="ct-inline-bar-badge">待定稿</span>
      <span className="ct-inline-bar-meta">
        {chapterLabel ? `${chapterLabel} · ` : ''}
        {applied
          ? `已写入 ${stats.total} 段`
          : `接受 ${stats.accepted}/${stats.total} 段 · 约 ${stats.chars} 字`}
      </span>
      <span className="ct-inline-bar-acts">
        {noteCount > 0 && (
          <button
            type="button"
            className="ct-inline-bar-link"
            onClick={() => onOpenAnnotations?.()}
            title="左侧按段落列出这一章的批注与质量提示"
          >
            批注 {noteCount}
          </button>
        )}
        {applied ? (
          <>
            <span className="ct-inline-bar-done">
              <CheckCheck size={12} /> 已写入
            </span>
            <Button size="small" icon={<Undo2 size={12} />} onClick={() => onRevert?.()}>
              撤销这次写入
            </Button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="ct-inline-bar-link"
              disabled={disabled}
              onClick={() => onSetAll?.(true)}
            >
              全接受
            </button>
            <button
              type="button"
              className="ct-inline-bar-link"
              disabled={disabled}
              onClick={() => onSetAll?.(false)}
            >
              全拒绝
            </button>
            <button
              type="button"
              className="ct-inline-bar-link is-quiet"
              disabled={disabled}
              onClick={() => onDiscard?.()}
              title="丢掉这一版，正文回到生成前"
            >
              放弃
            </button>
            <Button
              type="primary"
              size="small"
              disabled={disabled || stats.accepted === 0}
              onClick={() => onApply?.()}
            >
              写入正文（{stats.accepted} 段）
            </Button>
          </>
        )}
        <button
          type="button"
          className="ct-inline-bar-link"
          onClick={() => onOpenTaskSheet?.()}
          title="改任务书再写"
        >
          <Maximize2 size={11} /> 任务书
        </button>
        {onOpenDraft && (
          <button
            type="button"
            className="ct-inline-bar-link"
            onClick={() => onOpenDraft?.()}
          >
            定位草稿
          </button>
        )}
      </span>
    </div>
  );
}
