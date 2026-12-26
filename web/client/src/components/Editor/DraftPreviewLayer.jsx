import React, { useMemo } from 'react';
import { Button, Checkbox } from 'antd';
import { CheckCheck, Maximize2, PenLine, Undo2 } from 'lucide-react';
import { draftStats } from '../Assistant/draftParagraphs';

const TYPE_LABELS = {
  paragraph: '正文',
  dialogue: '对白',
  inner: '独白',
  scene_break: '分场',
};

const KIND_LABELS = {
  quality: '质量',
  change: '改动',
  question: '待确认',
};

/**
 * 中间编辑器的「待定稿预览层」。
 *
 * 写手写完后整章草稿先进这里，而不是挤在右栏：作者不点「应用」也能通读全文，
 * 逐段接受/拒绝，应用后才写进正式正文，放弃则回到生成前。
 *
 * 纯粹的展示与操作层：勾选状态与落笔规则都在 useChapterDraft / draftParagraphs，
 * 这里不另存一份，避免中间与右栏各存一套选择。
 */
export default function DraftPreviewLayer({
  draft,
  applied = false,
  disabled = false,
  chapterLabel = '',
  annotations = [],
  locatedParagraphId = '',
  onToggle,
  onSetAll,
  onApply,
  onRevert,
  onDiscard,
  onRewrite,
  onOpenTaskSheet,
  onOpenAnnotations,
}) {
  const paragraphs = draft && Array.isArray(draft.paragraphs) ? draft.paragraphs : [];
  const stats = useMemo(() => draftStats(draft), [draft]);
  const byParagraph = useMemo(() => {
    const map = new Map();
    (Array.isArray(annotations) ? annotations : []).forEach((item) => {
      const key = item.paragraphId || '';
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    });
    return map;
  }, [annotations]);

  if (!paragraphs.length) return null;

  return (
    <section className="ct-pending" aria-label="待定稿预览">
      <header className="ct-pending-head">
        <div className="ct-pending-head-main">
          <span className="ct-pending-badge">待定稿预览</span>
          <span className="ct-pending-meta">
            {chapterLabel ? `${chapterLabel} · ` : ''}
            {applied
              ? `已写入 ${stats.total} 段`
              : `接受 ${stats.accepted}/${stats.total} 段 · 约 ${stats.chars} 字`}
          </span>
        </div>
        <div className="ct-pending-tools">
          {annotations.length > 0 && (
            <button
              type="button"
              className="ct-pending-tool"
              onClick={() => onOpenAnnotations?.()}
              title="左侧按段落列出质量提示、AI 改动与待确认问题"
            >
              本章标注 {annotations.length}
            </button>
          )}
          {applied ? (
            <>
              <span className="ct-pending-done">
                <CheckCheck size={13} /> 已按接受段写入正文
              </span>
              <Button size="small" icon={<Undo2 size={13} />} onClick={() => onRevert?.()}>
                撤销这次写入
              </Button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="ct-pending-tool"
                disabled={disabled}
                onClick={() => onSetAll?.(true)}
              >
                全接受
              </button>
              <button
                type="button"
                className="ct-pending-tool"
                disabled={disabled}
                onClick={() => onSetAll?.(false)}
              >
                全拒绝
              </button>
              <button
                type="button"
                className="ct-pending-tool is-quiet"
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
        </div>
      </header>

      {!applied && (
        <p className="ct-pending-hint">
          整章草稿先摆在这里，不点「写入正文」不会改动原稿；取消勾选的段落不会写进去。
        </p>
      )}

      {!applied && (
        <ol className="ct-pending-list">
          {paragraphs.map((paragraph, index) => {
            const notes = byParagraph.get(paragraph.id) || [];
            const located = locatedParagraphId === paragraph.id;
            return (
              <li
                key={paragraph.id}
                data-draft-paragraph={paragraph.id}
                className={[
                  'ct-pending-item',
                  paragraph.accepted ? '' : 'is-rejected',
                  located ? 'is-located' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <span className="ct-pending-seq">{index + 1}</span>
                <div className="ct-pending-body">
                  <div className="ct-pending-text">
                    {paragraph.type === 'scene_break' ? '（分场分隔）' : paragraph.text}
                  </div>
                  {notes.length > 0 && (
                    <div className="ct-pending-notes">
                      {notes.map((note) => (
                        <span
                          key={note.id}
                          className={`ct-pending-note is-${note.kind}`}
                          title={note.detail || note.title}
                        >
                          {KIND_LABELS[note.kind] || '标注'}·{note.title}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="ct-pending-side">
                  <span className={`ct-draft-type ct-draft-type-${paragraph.type}`}>
                    {TYPE_LABELS[paragraph.type] || '正文'}
                  </span>
                  {onRewrite && paragraph.type !== 'scene_break' && (
                    <button
                      type="button"
                      className="ct-pending-rewrite"
                      disabled={disabled}
                      onClick={() => onRewrite?.(paragraph)}
                      title="只让写手重写这一段，其余段落不动"
                    >
                      <PenLine size={11} /> 重写这段
                    </button>
                  )}
                  <Checkbox
                    className="ct-pending-check"
                    checked={paragraph.accepted}
                    disabled={disabled}
                    onChange={() => onToggle?.(paragraph.id)}
                    title={paragraph.accepted ? '取消这一段' : '接受这一段'}
                  />
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {!applied && onOpenTaskSheet && (
        <div className="ct-pending-foot">
          <button type="button" className="ct-pending-tool" onClick={() => onOpenTaskSheet?.()}>
            <Maximize2 size={11} /> 改任务书再写
          </button>
        </div>
      )}
    </section>
  );
}
