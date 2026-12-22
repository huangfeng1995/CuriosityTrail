import { useState } from 'react';
import { Button, Checkbox, Modal } from 'antd';
import { CheckCheck, ChevronDown, ChevronRight, Undo2 } from 'lucide-react';
import { previewSummary, writeLabel } from './draftPreview';

/** 段落类型标签：和右栏待定稿用同一套叫法，作者不用重新认。 */
const TYPE_LABELS = {
  paragraph: '正文',
  dialogue: '对白',
  inner: '独白',
  scene_break: '分场',
};

/**
 * 待定稿全屏预览。
 *
 * 右栏卡片只适合扫一眼，一章几千字在那里读不完。
 * 这里给一屏能整章读完的版面：左边正文逐段勾选，右边是这次生成的 AI 理由，
 * 底部一个「写入 N 段」。
 *
 * 勾选状态不在这里另存一份：开/关都直接改消息上的 staged，
 * 所以关掉全屏再回右栏，勾选结果是一份。
 * 写入与撤销仍走 Sidebar 里原有的 applyDraft / revertDraft，
 * 保证一次写入只记一个撤销点。
 */
export default function DraftFullScreen({
  open,
  draft,
  reason = '',
  applied = false,
  disabled = false,
  chapterLabel = '',
  onClose,
  onToggle,
  onApply,
  onRevert,
}) {
  // 「AI 理由」默认展开：这次为什么要这么写，是作者决定收哪几段的前提。
  const [reasonOpen, setReasonOpen] = useState(true);

  const paragraphs = draft && Array.isArray(draft.paragraphs) ? draft.paragraphs : [];
  const summary = previewSummary(draft);

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={1080}
      centered
      destroyOnClose
      title={
        <span className="ct-draft-full-title">
          待定稿全屏预览
          {chapterLabel ? <em>{chapterLabel}</em> : null}
        </span>
      }
      className="ct-draft-full-modal"
    >
      <div className="ct-draft-full">
        <div className="ct-draft-full-main">
          <div className="ct-draft-full-bar">
            <span className="ct-draft-count">
              共 {summary.total} 段 · 接受 {summary.accepted} 段 · 约 {summary.chars} 字
            </span>
            <span className="ct-draft-hint">读完再决定收哪几段，取消勾选的段落不会写进正文</span>
          </div>

          <ul className="ct-draft-full-list">
            {paragraphs.map((paragraph, index) => (
              <li
                key={paragraph.id}
                className={`ct-draft-full-item${paragraph.accepted ? '' : ' is-rejected'}`}
              >
                <Checkbox
                  checked={paragraph.accepted}
                  disabled={applied || disabled}
                  onChange={() => onToggle?.(paragraph.id)}
                />
                <span className="ct-draft-full-seq">{index + 1}</span>
                <span className="ct-draft-full-body">
                  <span className={`ct-draft-type ct-draft-type-${paragraph.type}`}>
                    {TYPE_LABELS[paragraph.type] || '正文'}
                  </span>
                  {paragraph.type === 'scene_break' ? (
                    <span className="ct-draft-full-text is-scene">（分场分隔）</span>
                  ) : (
                    <span className="ct-draft-full-text">{paragraph.text}</span>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>

        <aside className="ct-draft-full-side">
          <button
            type="button"
            className="ct-draft-full-side-toggle"
            onClick={() => setReasonOpen((prev) => !prev)}
            aria-expanded={reasonOpen}
          >
            {reasonOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            AI 理由
          </button>
          {reasonOpen && (
            <div className="ct-draft-full-reason">
              {reason ? reason : '这次生成没有给出理由。'}
            </div>
          )}
          <div className="ct-draft-full-side-note">
            取消 {summary.rejected} 段
            {summary.rejected > 0 && summary.accepted > 0 ? '，其余照写' : ''}
          </div>
        </aside>
      </div>

      <div className="ct-draft-full-foot">
        {applied ? (
          <>
            <span className="ct-draft-done">
              <CheckCheck size={13} /> 已按接受段写入正文
            </span>
            <Button
              size="small"
              icon={<Undo2 size={13} />}
              onClick={() => onRevert?.()}
              disabled={disabled}
            >
              撤销这次写入
            </Button>
            <Button size="small" type="primary" onClick={onClose}>
              关闭
            </Button>
          </>
        ) : (
          <>
            <span className="ct-draft-hint">写入后可整次撤销</span>
            <Button size="small" onClick={onClose}>
              再看看
            </Button>
            <Button
              type="primary"
              size="small"
              disabled={disabled || summary.accepted === 0}
              onClick={() => onApply?.()}
            >
              {writeLabel(summary)}
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}
