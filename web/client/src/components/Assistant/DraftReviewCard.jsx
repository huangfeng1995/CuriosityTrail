import { Button, Checkbox } from 'antd';
import { CheckCheck, Maximize2, Undo2 } from 'lucide-react';
import { draftStats } from './draftParagraphs';

/** 段落类型标签：作者要能一眼看出哪段是对白、哪段是分场符。 */
const TYPE_LABELS = {
  paragraph: '正文',
  dialogue: '对白',
  inner: '独白',
  scene_break: '分场',
};

/**
 * 整章待定稿：生成结果先落在这里，不直接进正文。
 *
 * 默认全部接受，作者取消勾选的段落不会写进正文；
 * 只有点「写入正文」才会一次性落块（一个撤销点）。
 * 写入后卡片仍在，可整次撤销回生成前的正文。
 */
export default function DraftReviewCard({
  draft,
  applied = false,
  disabled = false,
  onToggle,
  onSetAll,
  onApply,
  onRevert,
  onOpenFull,
  onRewriteParagraph,
  onBackToBefore,
  onOpenTaskSheet,
  onHandoffWriter,
}) {
  if (!draft || !Array.isArray(draft.paragraphs) || !draft.paragraphs.length) return null;
  const stats = draftStats(draft);

  return (
    <div className="ct-draft">
      <div className="ct-draft-head">
        <span className="ct-draft-title">待定稿</span>
        <span className="ct-draft-count">
          接受 {stats.accepted}/{stats.total} 段 · 约 {stats.chars} 字
        </span>
        <div className="ct-draft-bulk">
          {/* 右栏只够扫一眼：整章要读完再决定时，在这里摊成全屏。
              全屏与右栏共用同一份勾选，关掉全屏不会丢选择。 */}
          <button type="button" onClick={() => onOpenFull?.()}>
            <Maximize2 size={11} style={{ marginRight: 3, verticalAlign: -1 }} />
            全屏预览
          </button>
          <button type="button" disabled={applied} onClick={() => onSetAll?.(true)}>
            全接受
          </button>
          <button type="button" disabled={applied} onClick={() => onSetAll?.(false)}>
            全拒绝
          </button>
        </div>
      </div>

      <ul className="ct-draft-list">
        {draft.paragraphs.map((paragraph) => (
          <li
            key={paragraph.id}
            className={`ct-draft-item${paragraph.accepted ? '' : ' is-rejected'}`}
          >
            <Checkbox
              checked={paragraph.accepted}
              disabled={applied || disabled}
              onChange={() => onToggle?.(paragraph.id)}
            />
            <span className={`ct-draft-type ct-draft-type-${paragraph.type}`}>
              {TYPE_LABELS[paragraph.type] || '正文'}
            </span>
            <span className="ct-draft-text">
              {paragraph.type === 'scene_break' ? '（分场分隔）' : paragraph.text}
            </span>
            {!applied && onRewriteParagraph && paragraph.type !== 'scene_break' && (
              <button
                type="button"
                className="ct-draft-rewrite"
                disabled={disabled}
                title="只让写手重写这一段，其余段落不动"
                onClick={() => onRewriteParagraph?.(paragraph)}
              >
                重写这段
              </button>
            )}
          </li>
        ))}
      </ul>

      <div className="ct-draft-foot">
        {applied ? (
          <>
            <span className="ct-draft-done">
              <CheckCheck size={13} /> 已按接受段写入正文
            </span>
            <Button size="small" icon={<Undo2 size={13} />} onClick={() => onRevert?.()}>
              撤销这次写入
            </Button>
            <button
              type="button"
              className="ct-draft-link"
              onClick={() => onOpenTaskSheet?.()}
            >
              改任务书再写
            </button>
          </>
        ) : (
          <>
            <span className="ct-draft-hint">取消勾选的段落不会写进正文</span>
            {onHandoffWriter && (
              <button
                type="button"
                className="ct-draft-link"
                disabled={disabled}
                onClick={() => onHandoffWriter?.()}
              >
                交给写手
              </button>
            )}
            {onOpenTaskSheet && (
              <button
                type="button"
                className="ct-draft-link"
                onClick={() => onOpenTaskSheet?.()}
              >
                改任务书再写
              </button>
            )}
            {onBackToBefore && (
              <button
                type="button"
                className="ct-draft-link"
                disabled={disabled}
                onClick={() => onBackToBefore?.()}
              >
                回生成前
              </button>
            )}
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
      </div>
    </div>
  );
}
