import React, { useState } from 'react';
import { Button, Tooltip } from 'antd';
import { ChevronRight, ChevronDown, EyeOff, RotateCcw } from 'lucide-react';
import { panelVisible, visibleRefs } from './memoryView';

/**
 * 长期记忆面板。
 *
 * 记忆是"AI 自己翻出来的旧账"——作者看不见它，就没法判断这次回答
 * 到底参考了什么。所以每次 AI 回复上方都要挂一块：本次参考了哪几条、
 * 来自哪里、内容是什么，并且允许当场剔除某一条后重新生成。
 *
 * 剔除是**永久**的：调服务端排除接口，之后每次召回都不再出现，
 * 但可以撤销（弹窗里点「撤销」）。面板不会因为最后一条被剔除就整块消失——
 * 「重新生成」入口挂在里面，必须一直在。
 */
export default function MemoryPanel({
  refs = [],
  excludedIds = [],
  onExclude,
  onRegenerate,
  regenerating,
}) {
  const [open, setOpen] = useState(false);
  const [pendingRefId, setPendingRefId] = useState('');

  if (!panelVisible(refs, excludedIds)) return null;

  const shown = visibleRefs(refs, excludedIds);
  const excludedCount = Array.isArray(excludedIds) ? excludedIds.length : 0;
  const summary = shown.length
    ? `本次参考了 ${shown.length} 条记忆`
    : '本次使用的记忆已全部剔除';

  const exclude = async (ref) => {
    if (!onExclude || pendingRefId) return;
    setPendingRefId(ref.id);
    try {
      await onExclude(ref);
    } finally {
      setPendingRefId('');
    }
  };

  return (
    <div className="ct-memory" data-testid="memory-panel">
      <button
        type="button"
        className="ct-memory-head"
        onClick={() => setOpen(!open)}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{summary}</span>
        {excludedCount > 0 && (
          <span className="ct-memory-excluded-count" data-testid="memory-excluded-summary">
            已剔除 {excludedCount} 条
          </span>
        )}
      </button>

      {open && (
        <div className="ct-memory-list">
          {shown.map((ref) => (
            <div key={ref.id} className="ct-memory-item">
              <div className="ct-memory-item-head">
                <span className="ct-memory-label">{ref.label}</span>
                {typeof ref.score === 'number' && (
                  <span className="ct-memory-score" title="语义相似度">
                    {(ref.score * 100).toFixed(0)}%
                  </span>
                )}
                {onExclude && (
                  <Tooltip title="永久剔除：之后 AI 不会再引用这条（可撤销）">
                    <button
                      type="button"
                      className="ct-memory-exclude"
                      data-testid="memory-exclude"
                      data-ref-id={ref.id}
                      disabled={!!pendingRefId}
                      onClick={() => exclude(ref)}
                    >
                      <EyeOff size={12} />
                      {pendingRefId === ref.id ? '剔除中…' : '剔除'}
                    </button>
                  </Tooltip>
                )}
              </div>
              {ref.preview && <div className="ct-memory-preview">{ref.preview}</div>}
            </div>
          ))}

          <p className="ct-memory-hint">
            剔除 = 永久不再召回（可撤销）；相邻片段可能仍包含少量重叠文字。
          </p>

          {onRegenerate && (
            <div className="ct-memory-actions">
              <Button
                size="small"
                type="text"
                data-testid="memory-regenerate"
                icon={<RotateCcw size={12} />}
                onClick={onRegenerate}
                loading={regenerating}
              >
                重新生成（不带这些记忆）
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
