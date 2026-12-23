import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import api from '../../api/client';
import { recapCount, recapReferenceItems } from './recapModel';

/**
 * 生成前的「这次会参考 N 条」。
 *
 * 摆在输入框上方、发送之前：作者一眼能看到 AI 记得什么。
 * 条目来自 /chapters/:id/recap（上一章摘要 / 未解线索 / 在场人物 +
 * 作者改的那一句），与编辑器顶部的前情是同一份数据。
 */
export default function RecapReference({ chapterId }) {
  const [recap, setRecap] = useState(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    if (!chapterId) {
      setRecap(null);
      return;
    }
    api
      .get(`/chapters/${chapterId}/recap`)
      .then((res) => setRecap(res.data))
      .catch(() => setRecap(null));
  }, [chapterId]);

  useEffect(() => {
    load();
    const onChange = (event) => {
      if (!event.detail?.chapterId || event.detail.chapterId === chapterId) load();
    };
    window.addEventListener('ct:recap-updated', onChange);
    return () => window.removeEventListener('ct:recap-updated', onChange);
  }, [chapterId, load]);

  const items = recapReferenceItems(recap);
  const count = recapCount(recap);
  if (!count) return null;

  return (
    <div className="ct-recap-ref">
      <button
        type="button"
        className="ct-recap-ref-line"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={open ? '收起前情清单' : '展开前情清单'}
      >
        <span>
          前情：这次会参考 <strong>{count}</strong> 条
        </span>
        <ChevronDown
          size={11}
          className={`ct-recap-ref-caret${open ? ' is-open' : ''}`}
        />
      </button>
      {open && (
        <ul className="ct-recap-ref-list">
          {items.map((item) => (
            <li key={item.key}>
              <span className="ct-recap-ref-label">{item.label}</span>
              <span className="ct-recap-ref-text">{item.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
