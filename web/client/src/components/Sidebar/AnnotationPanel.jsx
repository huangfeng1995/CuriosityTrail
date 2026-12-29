import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Tooltip } from 'antd';
import { Archive, Crosshair, RefreshCw, StickyNote } from 'lucide-react';
import { useWorkspace } from '../../store/workspace';
import { fetchAiChanges } from '../Editor/aiLedger';
import useInlineNotesModel from '../Editor/useInlineNotesModel';
import { buildQualityAndChanges } from './chapterAnnotations';
import { restoreChapterReview } from '../Editor/noteReviews';

const KIND_META = {
  question: { label: '批注', className: 'is-question' },
  quality: { label: '质量', className: 'is-quality' },
  change: { label: '改动', className: 'is-change' },
};

const ARCHIVE_META = {
  rejected: { label: '已拒绝', hint: '不采纳这条意见，正文没改，可恢复为未处理', restorable: true },
  resolved: { label: '已解决', hint: '这条已经处理好了，可恢复为未处理', restorable: true },
  ignored: { label: '已忽略', hint: '作者明确不要的意见，留在这里可回看理由', restorable: true },
  handled: { label: '已处理', hint: '采纳后回写的意见，可回看', restorable: true },
  lost: {
    label: '已处理',
    hint: '这一处改完后段落又被改过，无法自动定位，撤销请用 ⌘Z',
  },
  stale: { label: '已失效', hint: '原文改过或这一章被覆盖，批注已对不上正文' },
  unlocated: { label: '未定位', hint: '找不到对应段落，只能按整章参考' },
};

/** 归档顺序：先放作者主动处理过的，再放系统判定失效/未定位的。 */
const ARCHIVE_ORDER = ['rejected', 'resolved', 'ignored', 'handled', 'lost', 'stale', 'unlocated'];

const STATUS_LABEL = {
  open: '待处理',
  accepted: '已改',
  rejected: '不改',
  resolved: '已处理',
  failed: '没改成',
  rewriting: '改写中…',
};

/** 段落预览：太长只取开头，作者靠它认段，不靠它在左栏读全章。 */
function preview(text, max = 28) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  return body.length > max ? `${body.slice(0, max)}…` : body || '（空段）';
}

/**
 * 左侧「本章标注」。
 *
 * 正文批注（待确认/已改/没改成）来自 inlineNotes 这一份模型；
 * 质量提示与 AI 改动仍来自 chapterAnnotations。失效、已忽略、未定位
 * 单独归档在底部，不会因为右栏瘦身而消失。
 */
export default function AnnotationPanel() {
  const { chapter, blocks } = useWorkspace();
  const { model } = useInlineNotesModel();
  const [changes, setChanges] = useState([]);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let alive = true;
    setChanges([]);
    if (!chapter?.id) return () => {};
    fetchAiChanges(chapter.id).then((list) => {
      if (alive) setChanges(list);
    });
    return () => {
      alive = false;
    };
  }, [chapter?.id, reloadKey]);

  useEffect(() => {
    const onChanged = (event) => {
      if (event?.detail?.chapterId && event.detail.chapterId !== chapter?.id) return;
      setReloadKey((n) => n + 1);
    };
    window.addEventListener('ct:ai-changes-changed', onChanged);
    return () => window.removeEventListener('ct:ai-changes-changed', onChanged);
  }, [chapter?.id]);

  const qualityModel = useMemo(
    () =>
      buildQualityAndChanges({
        draft: model.draft,
        blocks,
        changes,
      }),
    [model.draft, blocks, changes]
  );

  const noteGroups = useMemo(
    () =>
      model.groups
        .map((group) => ({
          ...group,
          activeNotes: group.notes.filter(
            (note) => note.status === 'open' || note.status === 'failed'
          ),
        }))
        .filter((group) => group.activeNotes.length > 0),
    [model]
  );

  const archiveGroups = useMemo(
    () =>
      ARCHIVE_ORDER.map((key) => ({
        key,
        ...ARCHIVE_META[key],
        items: model.archives[key] || [],
      })),
    [model]
  );

  /** 恢复为未处理：拒绝 / 已解决 / 已忽略 / 已处理都能回到待办。 */
  const restore = useCallback(
    (note) => {
      if (!chapter?.id || !note?.reviewKey) return;
      if (note.status === 'accepted') return;
      restoreChapterReview(chapter.id, note.reviewKey);
    },
    [chapter?.id]
  );

  const locate = useCallback((detail) => {
    if (!detail) return;
    window.dispatchEvent(
      new CustomEvent('ct:locate-annotation', { detail })
    );
  }, []);

  if (!chapter?.id) {
    return <p className="ct-hint">先选一章，再看这一章的标注。</p>;
  }

  const total = noteGroups.reduce((sum, group) => sum + group.activeNotes.length, 0) + qualityModel.total;

  return (
    <div className="ct-annot">
      {/* 面板头两行：一行塞四项时 240px 左栏只剩 0.1px 余量，字数一变就竖排。 */}
      <div className="ct-annot-head">
        <div className="ct-annot-head-row">
          <span className="ct-annot-title">
            <StickyNote size={13} /> 本章标注
          </span>
          <span className="ct-annot-count">{total} 条</span>
        </div>
        <div className="ct-annot-head-row">
          <span className="ct-annot-source">{model.draft ? '按待定稿' : '按正文'}</span>
          <Tooltip title="重新读取 AI 改动账本">
            <button
              type="button"
              className="ct-annot-refresh"
              onClick={() => setReloadKey((n) => n + 1)}
              aria-label="刷新标注"
            >
              <RefreshCw size={12} />
            </button>
          </Tooltip>
        </div>
      </div>

      {total === 0 ? (
        <p className="ct-hint">
          这一章还没有标注。写手生成整章草稿、审稿人给出意见后，这里会按段落列出来。
        </p>
      ) : null}

      {qualityModel.loose.length > 0 && (
        <div className="ct-annot-group">
          <div className="ct-annot-group-head">
            <span className="ct-annot-group-seq">整章</span>
            <span className="ct-annot-group-text">不属于某一段的提示</span>
          </div>
          <ul className="ct-annot-items">
            {qualityModel.loose.map((item) => (
              <li key={item.id} className={`ct-annot-item ${KIND_META[item.kind]?.className || ''}`}>
                <span className="ct-annot-kind">{KIND_META[item.kind]?.label || '标注'}</span>
                <div className="ct-annot-item-body">
                  <div className="ct-annot-item-title">{item.title}</div>
                  {item.detail ? <div className="ct-annot-item-detail">{item.detail}</div> : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {noteGroups.map((group) => (
        <div className="ct-annot-group" key={group.id}>
          <div className="ct-annot-group-head">
            <span className="ct-annot-group-seq">{group.index + 1}</span>
            <span className="ct-annot-group-text">{preview(group.text)}</span>
            <button
              type="button"
              className="ct-annot-locate"
              onClick={() =>
                locate({
                  paragraphId: group.paragraphId,
                  blockId: group.synthetic ? '' : group.blockId,
                  noteId: group.activeNotes[0]?.noteId || '',
                })
              }
              title="定位到这一段"
            >
              <Crosshair size={12} />
            </button>
          </div>
          <ul className="ct-annot-items">
            {group.activeNotes.map((note) => (
              <li
                key={note.noteId}
                className={`ct-annot-item ${KIND_META.question.className}`}
                data-note-id={note.noteId}
              >
                <span className="ct-annot-kind">批注</span>
                <button
                  type="button"
                  className="ct-annot-item-body is-link"
                  onClick={() =>
                    locate({
                      paragraphId: note.paragraphId,
                      blockId: note.blockId,
                      noteId: note.noteId,
                    })
                  }
                >
                  <span className="ct-annot-item-title">
                    {note.marker ? `#${note.marker} ` : ''}
                    {note.text}
                  </span>
                  <span className="ct-annot-item-detail">
                    {STATUS_LABEL[note.status] || '待处理'}
                    {note.suggestion ? ` · 改法：${note.suggestion}` : ' · 未给改法，可手动编辑'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {qualityModel.groups.map((group) => (
        <div className="ct-annot-group" key={group.id}>
          <div className="ct-annot-group-head">
            <span className="ct-annot-group-seq">{group.index + 1}</span>
            <span className="ct-annot-group-text">{preview(group.text)}</span>
            <button
              type="button"
              className="ct-annot-locate"
              onClick={() => locate({ paragraphId: group.id, blockId: group.blockId })}
              title="定位到这一段"
            >
              <Crosshair size={12} />
            </button>
          </div>
          <ul className="ct-annot-items">
            {group.items.map((item) => (
              <li key={item.id} className={`ct-annot-item ${KIND_META[item.kind]?.className || ''}`}>
                <span className="ct-annot-kind">{KIND_META[item.kind]?.label || '标注'}</span>
                <button
                  type="button"
                  className="ct-annot-item-body is-link"
                  onClick={() => locate({ paragraphId: item.paragraphId, blockId: item.blockId })}
                >
                  <span className="ct-annot-item-title">{item.title}</span>
                  {item.detail ? <span className="ct-annot-item-detail">{item.detail}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}

      {archiveGroups.some((group) => group.items.length > 0) && (
        <div className="ct-annot-archive">
          <div className="ct-annot-archive-head">
            <Archive size={12} /> 已处理与归档
          </div>
          {archiveGroups.map((group) =>
            group.items.length ? (
              <div className="ct-annot-group is-archive" key={group.key}>
                <div className="ct-annot-group-head">
                  <span className="ct-annot-group-seq">{group.label}</span>
                  <span className="ct-annot-group-text">
                    {group.items.length} 条 · {group.hint}
                  </span>
                </div>
                <ul className="ct-annot-items">
                  {group.items.map((note) => (
                    <li
                      key={note.noteId}
                      className={`ct-annot-item is-${group.key}`}
                      data-note-id={note.noteId}
                    >
                      <span className="ct-annot-kind">{group.label}</span>
                      <button
                        type="button"
                        className="ct-annot-item-body is-link"
                        onClick={() =>
                          locate({
                            paragraphId: note.paragraphId,
                            blockId: note.blockId,
                            noteId: note.noteId,
                          })
                        }
                        disabled={!note.paragraphId && !note.blockId}
                      >
                        <span className="ct-annot-item-title">{note.text}</span>
                        <span className="ct-annot-item-detail">
                          {note.quote ? `原文：${preview(note.quote, 36)}` : '无原文锚点'}
                          {note.lostHint
                            ? ` · ${note.lostHint}`
                            : note.localReview?.reason
                              ? ` · ${note.localReview.reason}`
                              : note.review?.reason
                                ? ` · ${note.review.reason}`
                                : ''}
                        </span>
                      </button>
                      {group.restorable ? (
                        <button
                          type="button"
                          className="ct-annot-restore"
                          onClick={() => restore(note)}
                          title="恢复为未处理"
                        >
                          恢复
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null
          )}
        </div>
      )}
    </div>
  );
}
