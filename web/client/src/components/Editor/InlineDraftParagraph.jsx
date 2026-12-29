import React, { useEffect, useState } from 'react';
import { Check, PencilLine, PenLine, X } from 'lucide-react';

const TYPE_LABELS = {
  paragraph: '正文',
  dialogue: '对白',
  inner: '独白',
  scene_break: '分场',
};

/**
 * 内联在正文里的待定稿段落。
 *
 * 只读渲染（可逐段接受/放弃/让写手重写，或手动编辑），虚线标出「待定稿」，
 * 与真实正文共用同一套 34px 格线；不再在正文上方另起一块预览面板。
 */
export default function InlineDraftParagraph({
  paragraph,
  disabled = false,
  located = false,
  onToggle,
  onRewrite,
  onEditText,
  onUndoEdit,
}) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(paragraph?.text || '');

  useEffect(() => {
    setValue(paragraph?.text || '');
  }, [paragraph?.text]);

  const rejected = paragraph?.accepted === false;
  const sceneBreak = paragraph?.type === 'scene_break';

  const commit = () => {
    setEditing(false);
    const next = value;
    if (String(next) === String(paragraph?.text || '')) return;
    onEditText?.(next);
  };

  return (
    <div
      data-draft-paragraph={paragraph.id}
      className={[
        'ct-inline-draft',
        rejected ? 'is-rejected' : '',
        located ? 'is-located' : '',
        sceneBreak ? 'is-scene-break' : '',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span className="ct-inline-draft-tag">待定稿</span>

      {editing ? (
        <textarea
          className="ct-inline-draft-input"
          value={value}
          rows={Math.max(2, Math.ceil((value.length || 1) / 34))}
          autoFocus
          onChange={(e) => setValue(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              commit();
            }
            if (e.key === 'Escape') {
              setValue(paragraph?.text || '');
              setEditing(false);
            }
          }}
          aria-label="编辑待定稿段落"
        />
      ) : (
        <div className="ct-inline-draft-text">
          {sceneBreak ? '（分场分隔）' : paragraph.text || '（空段）'}
        </div>
      )}

      <div className="ct-inline-draft-side">
        <span className={`ct-draft-type ct-draft-type-${paragraph.type}`}>
          {TYPE_LABELS[paragraph.type] || '正文'}
        </span>
        <div className="ct-inline-draft-acts">
          <button
            type="button"
            className={`ct-inline-act${paragraph.accepted !== false ? ' is-on' : ''}`}
            disabled={disabled}
            onClick={() => onToggle?.(true)}
            title="接受这一段，写入正文时带上"
          >
            <Check size={11} /> {paragraph.accepted !== false ? '已接受' : '接受这一段'}
          </button>
          <button
            type="button"
            className={`ct-inline-act${rejected ? ' is-on' : ''}`}
            disabled={disabled}
            onClick={() => onToggle?.(false)}
            title="放弃这一段，写入正文时跳过"
          >
            <X size={11} /> {rejected ? '已放弃' : '放弃这一段'}
          </button>
          <button
            type="button"
            className="ct-inline-act"
            disabled={disabled || sceneBreak}
            onClick={() => onRewrite?.(paragraph)}
            title="把这一段退回给写手重写，其余段落不动；不改正文"
          >
            <PenLine size={11} /> 退回重写这一段
          </button>
          <button
            type="button"
            className="ct-inline-act"
            disabled={disabled || sceneBreak}
            onClick={() => setEditing((v) => !v)}
            title="直接改这一段（可撤销）"
          >
            <PencilLine size={11} /> {editing ? '完成' : '手动编辑'}
          </button>
          {onUndoEdit && (
            <button
              type="button"
              className="ct-inline-act is-quiet"
              onClick={() => onUndoEdit?.()}
              title="撤销最近一次手动编辑"
            >
              撤销编辑
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
