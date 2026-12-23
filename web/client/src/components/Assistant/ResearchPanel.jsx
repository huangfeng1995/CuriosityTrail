import React from 'react';
import { Button, Spin } from 'antd';
import { CloseOutlined, LinkOutlined, SearchOutlined } from '@ant-design/icons';
import {
  canUse,
  citationBlock,
  materialPayload,
  trustMeta,
} from './researchItems';

/**
 * 资料员现场查的结果面板。
 *
 * 放在右栏对话区上方，不混进对话消息：这是一次「查完就处理」的临时结果，
 * 作者要么插进正文、要么取成事实约束、要么存进素材库，处理完就能关掉。
 *
 * 每条必须标可信档：
 *   有出处 —— 显示来源标题与链接（站内素材给「素材库」）
 *   可推定 —— 显示推断依据，不挂链接
 *   查不到 —— 明确写没查到，禁用「插入引用 / 只取事实」
 */
export default function ResearchPanel({
  state,
  onClose,
  onInsertCitation,
  onUseFact,
  onSaveMaterial,
  savedIds,
  disabled = false,
}) {
  if (!state) return null;

  const items = Array.isArray(state.items) ? state.items : [];
  const saved = savedIds || new Set();

  return (
    <section className="ct-research" aria-label="资料员现场查">
      <header className="ct-research-head">
        <span className="ct-research-title">
          <SearchOutlined />
          资料员查「{state.query || ''}」
        </span>
        <span className="ct-research-count">
          {state.loading ? '正在查…' : items.length ? `${items.length} 条` : ''}
        </span>
        <button
          type="button"
          className="ct-research-close"
          onClick={onClose}
          aria-label="关闭查资料结果"
          title="关闭"
        >
          <CloseOutlined />
        </button>
      </header>

      {state.loading && (
        <div className="ct-research-loading">
          <Spin size="small" />
          <span>把选中文字交给资料员，正在核对来源…</span>
        </div>
      )}

      {!state.loading && state.error && (
        <div className="ct-research-error" role="alert">
          {state.error}
        </div>
      )}

      {!state.loading && !state.error && state.notice && (
        <div className="ct-research-notice">{state.notice}</div>
      )}

      {!state.loading && !state.error && (
        <div className="ct-research-list">
          {items.map((item) => {
            const meta = trustMeta(item);
            const usable = canUse(item);
            const isSaved = saved.has(item.id);
            const payload = materialPayload(item, { workId: state.workId || '' });
            return (
              <article
                key={item.id || `${item.confidence}-${item.claim}`}
                className={`ct-research-item ${meta.tone}`}
              >
                <div className="ct-research-item-head">
                  <span className={`ct-research-badge ${meta.tone}`}>{meta.label}</span>
                  <span className="ct-research-claim">{item.claim}</span>
                </div>

                {item.confidence === 'sourced' && item.quote && (
                  <blockquote className="ct-research-quote">{item.quote}</blockquote>
                )}

                {item.confidence === 'sourced' && (
                  <div className="ct-research-source">
                    {item.sourceType === 'web' && item.sourceUrl ? (
                      <a href={item.sourceUrl} target="_blank" rel="noreferrer">
                        <LinkOutlined /> {item.sourceTitle || item.sourceUrl}
                      </a>
                    ) : (
                      <span>
                        来源：{item.sourceTitle || '素材库'}
                        {item.materialId ? '（站内素材）' : ''}
                      </span>
                    )}
                  </div>
                )}

                {item.confidence === 'inferable' && (
                  <div className="ct-research-basis">依据：{item.basis || '上下文推定'}</div>
                )}

                {item.confidence === 'missing' && (
                  <div className="ct-research-basis">
                    没查到：{item.basis || '没有可用来源'}
                  </div>
                )}

                <div className="ct-research-acts">
                  <Button
                    size="small"
                    disabled={disabled || !usable}
                    title={usable ? '在正文插入引用块并带来源' : '查不到的条目不能引用'}
                    onClick={() => onInsertCitation(item, citationBlock(item))}
                  >
                    插入引用
                  </Button>
                  <Button
                    size="small"
                    disabled={disabled || !usable}
                    title={usable ? '作为事实约束写进本章任务书' : '查不到的条目不能当事实'}
                    onClick={() => onUseFact(item)}
                  >
                    只取事实
                  </Button>
                  <Button
                    size="small"
                    type={isSaved ? 'default' : 'primary'}
                    ghost={!isSaved}
                    disabled={disabled || isSaved || !payload}
                    onClick={() => onSaveMaterial(item, payload)}
                  >
                    {isSaved ? '已存素材' : '存素材'}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
