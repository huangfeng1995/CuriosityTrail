import React, { useState } from 'react';
import {
  Check,
  CircleCheck,
  MessageSquareText,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { validateReason } from '../Assistant/findingReview';

const STATUS_LABEL = {
  open: '待处理',
  accepted: '已改',
  rejected: '不改',
  resolved: '已解决',
  ignored: '已忽略',
  handled: '已处理',
  rewriting: '改写中…',
  failed: '没改成',
  stale: '已失效',
  unlocated: '未定位',
};

const SEVERITY_LABEL = { hard: '硬伤', advice: '建议' };

/** 这些状态已经归档到左栏「已处理」，正文气泡里不再显示。 */
const HIDDEN_STATUS = new Set(['rejected', 'resolved', 'ignored', 'handled', 'stale', 'unlocated']);

/**
 * 段落下沿的批注气泡。
 *
 * 折叠时只占一行（34px 网格）：几个编号圆点 + 「批注 N」。
 * 展开后气泡只在本段下方，高度取 34px 整数倍、内部滚动，不盖住正文。
 *
 * 改写只出预览，不自动落笔：预览里「采用这版」才替换正文（一次一个撤销步），
 * 「再改一次」重新生成，「关闭」丢掉这一版。
 * 拒绝 / 已解决不改正文、不需要理由；忽略仍必须写一句理由。
 */
export default function ParagraphNotes({
  notes,
  activeId = '',
  busyBlocks,
  acceptingId = '',
  preview = null,
  disabled = false,
  onOpen,
  onAccept,
  onPreview,
  onAdopt,
  onClosePreview,
  onUndo,
  onReview,
}) {
  const [form, setForm] = useState({ noteId: '', verdict: '', reason: '', error: '', busy: false });

  const visible = (Array.isArray(notes) ? notes : []).filter(
    (note) => note && !HIDDEN_STATUS.has(note.status)
  );
  if (!visible.length) return null;
  const hasActive = visible.some((note) => note.noteId === activeId);

  const submitReview = async (note, verdict) => {
    if (form.busy) return;
    const error = validateReason(form.reason, verdict);
    if (error) {
      setForm((prev) => ({ ...prev, error }));
      return;
    }
    setForm((prev) => ({ ...prev, busy: true, error: '' }));
    const result = await onReview?.(note, verdict, form.reason.trim());
    setForm({
      noteId: result?.ok ? '' : form.noteId,
      verdict: result?.ok ? '' : form.verdict,
      reason: result?.ok ? '' : form.reason,
      error: result?.ok ? '' : result?.error || '没记下来，稍后再试',
      busy: false,
    });
  };

  return (
    <div className="ct-inline-notes">
      <div className="ct-inline-note-strip">
        {visible.map((note) => (
          <button
            key={note.noteId}
            type="button"
            data-note-id={note.noteId}
            className={`ct-note-chip is-${note.status}${note.noteId === activeId ? ' is-active' : ''}`}
            onClick={() => onOpen?.(note.noteId === activeId ? '' : note.noteId)}
            title={
              note.status === 'accepted'
                ? '已按这处改过 · 点开可撤销替换'
                : note.text || '正文批注'
            }
          >
            <span className="ct-note-chip-mark">
              {note.marker || <MessageSquareText size={10} />}
            </span>
            <span className="ct-note-chip-status">
              {note.draftHint ? '提示' : STATUS_LABEL[note.status] || '批注'}
            </span>
          </button>
        ))}
        <span className="ct-note-strip-label">批注 {visible.length}</span>
      </div>

      {hasActive && (
        <div className="ct-inline-note-bubble" role="group" aria-label="正文批注">
          {visible.map((note) => {
            const status = note.status;
            const accepting = acceptingId === note.noteId;
            // 同段串行：这一块在途时，本条所有按钮都禁用；别的批注不受影响。
            const busy = accepting || busyBlocks?.has?.(note.blockId) || status === 'rewriting';
            const canAccept =
              !note.draftHint &&
              !note.archived &&
              note.precision !== 'block' &&
              status !== 'accepted' &&
              status !== 'ignored' &&
              status !== 'handled';
            const canRewrite =
              !note.draftHint &&
              !note.archived &&
              status !== 'accepted' &&
              status !== 'ignored' &&
              status !== 'handled';
            const canUndo = status === 'accepted' && note.afterText;
            const formOpen = form.noteId === note.noteId;
            const ownPreview = preview && preview.noteId === note.noteId ? preview : null;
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
                  {note.draftHint ? <span className="ct-note-hint-tag">草稿提示</span> : null}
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
                {status === 'failed' && (note.localNote?.error || note.localReview?.error) ? (
                  <div className="ct-note-error">
                    {note.localNote?.error || note.localReview?.error}
                  </div>
                ) : null}
                {note.draftHint ? (
                  <div className="ct-note-review">
                    这一条只对得上待定稿段落：先接受这一段再看正文，不能直接改写。
                  </div>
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
                      title="AI 现场改写这一句并写进正文，可撤销"
                    >
                      <Check size={11} /> {accepting ? '正在改这一句…' : '接受这一处'}
                    </button>
                  )}
                  {canRewrite && (
                    <button
                      type="button"
                      className="ct-note-act"
                      disabled={disabled || busy}
                      onClick={() => onPreview?.(note)}
                      title={
                        note.precision === 'block'
                          ? '先看一版整段改写预览，不落笔'
                          : '先看一版改写预览，不落笔'
                      }
                    >
                      {busy
                        ? '生成中…'
                        : note.precision === 'block'
                          ? '按批注重写这一段'
                          : '重写这一句'}
                    </button>
                  )}
                  {canUndo && (
                    <button
                      type="button"
                      className="ct-note-act"
                      disabled={disabled || busy}
                      onClick={() => onUndo?.(note)}
                      title="还原这一处替换"
                    >
                      <RotateCcw size={11} /> 撤销替换
                    </button>
                  )}
                  {!note.archived && (
                    <>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled || busy}
                        onClick={() => onReview?.(note, 'rejected', '')}
                        title="不采纳这条意见，正文不变"
                      >
                        <XCircle size={11} /> 拒绝
                      </button>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled || busy}
                        onClick={() => onReview?.(note, 'resolved', '')}
                        title="这条已经处理好了（正文可能已手动改过）"
                      >
                        <CircleCheck size={11} /> 已解决
                      </button>
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled || busy}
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
                        disabled={disabled || busy}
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

                {ownPreview && (
                  <div className={`ct-note-preview${ownPreview.error ? ' is-error' : ''}`}>
                    <div className="ct-note-preview-head">
                      {ownPreview.error
                        ? ownPreview.mode === 'accept'
                          ? '接受这一处没改成'
                          : '这一版没改成'
                        : ownPreview.kind === 'block'
                          ? '整段预览'
                          : '这一句预览'}
                    </div>
                    {ownPreview.error ? (
                      <div className="ct-note-preview-error">{ownPreview.error}</div>
                    ) : (
                      <div className="ct-note-preview-text">
                        {ownPreview.kind === 'block'
                          ? ownPreview.nextText
                          : ownPreview.afterText}
                      </div>
                    )}
                    <div className="ct-note-preview-acts">
                      {ownPreview.error ? (
                        <button
                          type="button"
                          className="ct-note-act is-primary"
                          disabled={disabled || busy}
                          onClick={() =>
                            ownPreview.mode === 'accept'
                              ? onAccept?.(note)
                              : onPreview?.(note)
                          }
                        >
                          重试
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="ct-note-act is-primary"
                            disabled={disabled || busy}
                            onClick={() => onAdopt?.()}
                            title="替换正文，可撤销"
                          >
                            采用这版
                          </button>
                          <button
                            type="button"
                            className="ct-note-act"
                            disabled={disabled || busy}
                            onClick={() => onPreview?.(note)}
                            title="按这条批注再生成一版"
                          >
                            再改一次
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="ct-note-act"
                        disabled={disabled || busy}
                        onClick={() => onClosePreview?.()}
                      >
                        关闭
                      </button>
                    </div>
                  </div>
                )}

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
