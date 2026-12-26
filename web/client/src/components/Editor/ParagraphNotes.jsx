import React, { useState } from 'react';
import { Check, MessageSquareText, RotateCcw, ShieldAlert, X } from 'lucide-react';
import { validateReason } from '../Assistant/findingReview';

const STATUS_LABEL = {
  open: '待处理',
  accepted: '已改',
  rejected: '不改',
  resolved: '已处理',
  ignored: '已忽略',
  handled: '已处理',
  rewriting: '改写中…',
  failed: '没改成',
  stale: '已失效',
  unlocated: '未定位',
};

const SEVERITY_LABEL = { hard: '硬伤', advice: '建议' };

/**
 * 段落下沿的批注气泡。
 *
 * 折叠时只占一行（34px 网格）：几个编号圆点 + 「批注 N」。
 * 展开后气泡只在本段下方，高度取 34px 整数倍、内部滚动，不盖住正文。
 * 忽略/申诉也在这里完成（右栏只保留一行计数与跳转）。
 */
export default function ParagraphNotes({
  notes,
  activeId = '',
  busyBlocks,
  onOpen,
  onAccept,
  onUndo,
  onReview,
  disabled = false,
}) {
  const [form, setForm] = useState({ noteId: '', verdict: '', reason: '', error: '', busy: false });

  if (!Array.isArray(notes) || !notes.length) return null;
  const hasActive = notes.some((note) => note.noteId === activeId);

  const submitReview = async (note, verdict) => {
    if (form.busy) return;
    const error = validateReason(form.reason, verdict);
    if (error) {
      setForm((prev) => ({ ...prev, error }));
      return;
    }
    setForm((prev) => ({ ...prev, busy: true, error: '' }));
    const result = await onReview?.(note, verdict, form.reason.trim());
    setForm((prev) => ({
      ...prev,
      busy: false,
      error: result?.ok ? '' : result?.error || '没记下来，稍后再试',
    }));
  };

  return (
    <div className="ct-inline-notes">
      <div className="ct-inline-note-strip">
        {notes.map((note) => (
          <button
            key={note.noteId}
            type="button"
            data-note-id={note.noteId}
            className={`ct-note-chip is-${note.status}${note.noteId === activeId ? ' is-active' : ''}`}
            onClick={() => onOpen?.(note.noteId === activeId ? '' : note.noteId)}
            title={note.text || '正文批注'}
          >
            <span className="ct-note-chip-mark">
              {note.marker || <MessageSquareText size={10} />}
            </span>
            <span className="ct-note-chip-status">
              {STATUS_LABEL[note.status] || '批注'}
            </span>
          </button>
        ))}
        <span className="ct-note-strip-label">批注 {notes.length}</span>
      </div>

      {hasActive && (
        <div className="ct-inline-note-bubble" role="group" aria-label="正文批注">
          {notes.map((note) => {
            const status = note.status;
            const busy = busyBlocks?.has?.(note.blockId) || status === 'rewriting';
            const canAccept =
              !note.archived &&
              status !== 'accepted' &&
              status !== 'ignored' &&
              status !== 'handled';
            const canUndo = status === 'accepted' && note.localNote?.afterText;
            const formOpen = form.noteId === note.noteId;
            return (
              <div
                key={note.noteId}
                data-note-id={note.noteId}
                className={`ct-note-card is-${status}${note.noteId === activeId ? ' is-active' : ''}`}
              >
                <div className="ct-note-head">
                  <span className={`ct-note-sev is-${note.severity || 'advice'}`}>
                    {SEVERITY_LABEL[note.severity] || '建议'}
                  </span>
                  {note.marker ? <span className="ct-note-num">#{note.marker}</span> : null}
                  <span className={`ct-note-status is-${status}`}>
                    {STATUS_LABEL[status] || status}
                  </span>
                  <span style={{ flex: 1 }} />
                  {onOpen && (
                    <button
                      type="button"
                      className="ct-note-close"
                      onClick={() => onOpen('')}
                      aria-label="收起批注"
                    >
                      ×
                    </button>
                  )}
                </div>

                <div className="ct-note-text">{note.text}</div>
                <div className={`ct-note-suggestion${note.suggestion ? '' : ' is-empty'}`}>
                  {note.suggestion || '未给改法，可手动编辑'}
                </div>
                {note.quote ? (
                  <div className="ct-note-quote" title={note.quote}>
                    原文：{note.quote}
                  </div>
                ) : null}
                {status === 'failed' && note.localNote?.error ? (
                  <div className="ct-note-error">{note.localNote.error}</div>
                ) : null}
                {note.review?.verdict === 'ignored' && note.review?.reason ? (
                  <div className="ct-note-review">已忽略：{note.review.reason}</div>
                ) : null}
                {note.review?.verdict === 'appealed' ? (
                  <div className="ct-note-review">
                    已申诉：{note.review.reason || ''}
                    {note.review.reply ? ` · AI 回应：${note.review.reply}` : ''}
                  </div>
                ) : null}

                <div className="ct-note-acts">
                  {canAccept && (
                    <button
                      type="button"
                      className="ct-note-act is-primary"
                      disabled={disabled || busy}
                      onClick={() => onAccept?.(note)}
                      title="按这条批注改这一句，只动锚定的句子"
                    >
                      <Check size={11} /> {status === 'rewriting' ? '改写中…' : '接受这一处'}
                    </button>
                  )}
                  {canUndo && (
                    <button
                      type="button"
                      className="ct-note-act"
                      disabled={disabled}
                      onClick={() => onUndo?.(note)}
                      title="还原这一处替换"
                    >
                      <RotateCcw size={11} /> 撤销替换
                    </button>
                  )}
                  {!note.archived && status !== 'ignored' && status !== 'handled' && (
                    <>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled}
                        onClick={() =>
                          setForm({ noteId: note.noteId, verdict: 'ignored', reason: '', error: '', busy: false })
                        }
                        title="忽略这一条（需写理由）"
                      >
                        <X size={11} /> 忽略
                      </button>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled}
                        onClick={() =>
                          setForm({ noteId: note.noteId, verdict: 'appealed', reason: '', error: '', busy: false })
                        }
                        title="向审稿人申诉这一条"
                      >
                        <ShieldAlert size={11} /> 申诉
                      </button>
                    </>
                  )}
                </div>

                {formOpen && (
                  <div className="ct-note-form">
                    <textarea
                      value={form.reason}
                      rows={2}
                      placeholder={
                        form.verdict === 'appealed'
                          ? '写下你的申诉理由，审稿人会回应'
                          : '写一句为什么忽略这一条（必填）'
                      }
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, reason: e.target.value, error: '' }))
                      }
                    />
                    {form.error ? <div className="ct-note-form-error">{form.error}</div> : null}
                    <div className="ct-note-form-acts">
                      <button
                        type="button"
                        className="ct-note-act is-primary"
                        disabled={form.busy}
                        onClick={() => submitReview(note, form.verdict)}
                      >
                        {form.busy
                          ? '提交中…'
                          : form.verdict === 'appealed'
                            ? '提交申诉'
                            : '确认忽略'}
                      </button>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={form.busy}
                        onClick={() =>
                          setForm({ noteId: '', verdict: '', reason: '', error: '', busy: false })
                        }
                      >
                        取消
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
