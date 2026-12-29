import React from 'react';

/**
 * AI 写作助手的专属标识：一个钢笔尖。
 *
 * 与顶栏品牌标识同一母题；只保留笔尖轮廓，跟左栏收起条的图标一样
 * 是单色线性图标——收起栏里不再出现第二种颜色。
 * 移动端的 AI 入口仍用它，尺寸沿用 15px 这一档。
 */
export default function AssistantMark({ size = 15, className = '' }) {
  return (
    <svg
      className={`ct-ai-mark ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {/* 笔尖：上宽下收，中缝一直开到笔尖 */}
      <path d="M10.7 22.2 C 8.0 18.9 5.6 15.7 5.6 12.2 C 5.6 9.0 7.5 6.4 10.7 3.6 C 13.9 6.4 15.8 9.0 15.8 12.2 C 15.8 15.7 13.4 18.9 10.7 22.2 Z" />
      <path d="M10.7 13.2 L10.7 21.2" />
    </svg>
  );
}
