import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Tooltip } from 'antd';
import { Crosshair, RefreshCw, StickyNote } from 'lucide-react';
import { useWorkspace } from '../../store/workspace';
import { collectCriticFindings } from '../Assistant/findings';
import { pickDraftMessage } from '../Assistant/draftSelection';
import { fetchAiChanges } from '../Editor/aiLedger';
import { buildChapterAnnotations } from './chapterAnnotations';

const KIND_META = {
  question: { label: '待确认', className: 'is-question' },
  quality: { label: '质量', className: 'is-quality' },
  change: { label: '改动', className: 'is-change' },
};

/** 段落预览：太长只取开头，作者靠它认段，不靠它在左栏读全章。 */
function preview(text, max = 28) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  return body.length > max ? `${body.slice(0, max)}…` : body || '（空段）';
}

/**
 * 左侧「本章标注」。
 *
 * 按段落列出这一类东西：质量提示、AI 改动、审稿意见里还没处理的问题。
 * 点一条就把中间编辑器滚到对应段落并高亮，正文里也有一道边注。
 *
 * 数据直接取当前工作区的 messages / blocks / 待定稿，切章不需要手动刷新：
 * store 一变这里就重算。
 */
export default function AnnotationPanel() {
  const { chapter, blocks, messages } = useWorkspace();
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

  // 行内改写/整章写入后账本会变：跟着刷新，不要求作者切章重进。
  useEffect(() => {
    const onChanged = (event) => {
      if (event?.detail?.chapterId && event.detail.chapterId !== chapter?.id) return;
      setReloadKey((n) => n + 1);
    };
    window.addEventListener('ct:ai-changes-changed', onChanged);
    return () => window.removeEventListener('ct:ai-changes-changed', onChanged);
  }, [chapter?.id]);

  const findings = useMemo(
    () => collectCriticFindings(messages, blocks),
    [messages, blocks]
  );
  const draftMsg = useMemo(
    () => pickDraftMessage(messages, chapter?.id),
    [messages, chapter?.id]
  );

  const model = useMemo(
    () =>
      buildChapterAnnotations({
        draft: draftMsg?.staged || null,
        blocks,
        findings,
        changes,
      }),
    [draftMsg, blocks, findings, changes]
  );

  const locate = useCallback((item) => {
    if (!item) return;
    window.dispatchEvent(
      new CustomEvent('ct:locate-annotation', {
        detail: {
          annotationId: item.id,
          paragraphId: item.paragraphId,
          blockId: item.blockId,
        },
      })
    );
  }, []);

  if (!chapter?.id) {
    return <p className="ct-hint">先选一章，再看这一章的标注。</p>;
  }

  return (
    <div className="ct-annot">
      {/* 面板头两行：一行塞四项时 240px 左栏只剩 0.1px 余量，字数一变就竖排。 */}
      <div className="ct-annot-head">
        <div className="ct-annot-head-row">
          <span className="ct-annot-title">
            <StickyNote size={13} /> 本章标注
          </span>
          <span className="ct-annot-count">{model.total} 条</span>
        </div>
        <div className="ct-annot-head-row">
          <span className="ct-annot-source">
            {model.source === 'draft' ? '按待定稿' : '按正文'}
          </span>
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

      {model.total === 0 ? (
        <p className="ct-hint">
          这一章还没有标注。写手生成整章草稿、审稿人给出意见后，这里会按段落列出来。
        </p>
      ) : null}

      {model.loose.length > 0 && (
        <div className="ct-annot-group">
          <div className="ct-annot-group-head">
            <span className="ct-annot-group-seq">整章</span>
            <span className="ct-annot-group-text">不属于某一段的意见</span>
          </div>
          <ul className="ct-annot-items">
            {model.loose.map((item) => (
              <li key={item.id} className={`ct-annot-item ${KIND_META[item.kind]?.className || ''}`}>
                <span className="ct-annot-kind">{KIND_META[item.kind]?.label || '标注'}</span>
                <div className="ct-annot-item-body">
                  <div className="ct-annot-item-title">{item.title}</div>
                  {item.detail ? <div className="ct-annot-item-detail">{item.detail}</div> : null}
                </div>
                <button
                  type="button"
                  className="ct-annot-locate"
                  onClick={() => locate(item)}
                  disabled={!item.paragraphId && !item.blockId}
                  title="定位到正文"
                >
                  <Crosshair size={12} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {model.groups.map((group) => (
        <div className="ct-annot-group" key={group.id}>
          <div className="ct-annot-group-head">
            <span className="ct-annot-group-seq">{group.index + 1}</span>
            <span className="ct-annot-group-text">{preview(group.text)}</span>
            <button
              type="button"
              className="ct-annot-locate"
              onClick={() => locate(group.items[0])}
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
                  onClick={() => locate(item)}
                >
                  <span className="ct-annot-item-title">{item.title}</span>
                  {item.detail ? <span className="ct-annot-item-detail">{item.detail}</span> : null}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}
