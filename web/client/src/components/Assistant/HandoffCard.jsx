import React from 'react';
import { ArrowRight } from 'lucide-react';

/**
 * 角色交接卡。
 *
 * 只在一次完整回复的末尾出现，给一句下一步建议；点「去」只切换角色
 * 并把上下文放进输入框，不自动发请求。作者可以随时关掉这一张。
 */
export default function HandoffCard({
  suggestion,
  context = [],
  onGo,
  onDismiss,
}) {
  if (!suggestion) return null;

  return (
    <div className="ct-handoff" role="group" aria-label="角色交接建议">
      <div className="ct-handoff-main">
        <span className="ct-handoff-title">
          下一步建议：<strong>{suggestion.roleName}</strong>
        </span>
        <span className="ct-handoff-reason">{suggestion.reason}</span>
        {context.length > 0 && (
          <span className="ct-handoff-context">会带上：{context.join(' · ')}</span>
        )}
      </div>
      <div className="ct-handoff-acts">
        <button
          type="button"
          className="ct-handoff-go"
          onClick={() => onGo?.(suggestion)}
        >
          去{suggestion.roleName}
          <ArrowRight size={12} />
        </button>
        <button
          type="button"
          className="ct-handoff-close"
          onClick={onDismiss}
          aria-label="关闭交接建议"
          title="关闭"
        >
          ×
        </button>
      </div>
    </div>
  );
}
