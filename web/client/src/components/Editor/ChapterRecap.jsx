import React, { useCallback, useEffect, useState } from 'react';
import { Input, Spin, message } from 'antd';
import { BookOpen } from 'lucide-react';
import api from '../../api/client';
import {
  recapCount,
  recapPlaceholder,
  recapSourceLabel,
} from '../Assistant/recapModel';

/**
 * 跨章前情。
 *
 * 新章顶部一行：上一章摘要、未解线索、在场人物。
 * 这三条来自上一章已落库的摘要，不额外调模型；作者可以再「改一句」，
 * 改后的内容由服务端装配进生成上下文，不是只显示。
 */
export default function ChapterRecap({ chapter }) {
  const chapterId = chapter?.id || '';
  // 首章没有「上一章」：不摆前情，也不给「改一句」占位。
  // 空首章更不该出现一块「暂无前情」的空盒子。
  const isFirst = Number(chapter?.seq) === 1;
  const [recap, setRecap] = useState(null);
  const [note, setNote] = useState('');
  const [savedNote, setSavedNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!chapterId || isFirst) {
      setRecap(null);
      setNote('');
      setSavedNote('');
      return undefined;
    }
    let alive = true;
    setLoading(true);
    api
      .get(`/chapters/${chapterId}/recap`)
      .then((res) => {
        if (!alive) return;
        setRecap(res.data);
        setNote(res.data.note || '');
        setSavedNote(res.data.note || '');
      })
      .catch(() => {
        if (alive) setRecap(null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [chapterId, isFirst]);

  const save = useCallback(async () => {
    if (!chapterId || isFirst) return;
    const next = String(note || '').trim();
    if (next === savedNote) return;
    setSaving(true);
    try {
      const res = await api.put(`/chapters/${chapterId}/recap`, { note: next });
      setRecap(res.data);
      setNote(res.data.note || '');
      setSavedNote(res.data.note || '');
      // 右栏的「这次会参考 N 条」要跟着更新，不用等切章重新拉。
      window.dispatchEvent(
        new CustomEvent('ct:recap-updated', { detail: { chapterId } })
      );
    } catch (e) {
      message.error(e.response?.data?.error || '前情没有保存成功，请稍后再试');
    } finally {
      setSaving(false);
    }
  }, [chapterId, note, savedNote]);

  const items = Array.isArray(recap?.items) ? recap.items : [];
  const count = recapCount(recap);
  const source = recapSourceLabel(recap);

  if (isFirst) return null;

  return (
    <div className={`ct-recap${items.length ? '' : ' is-empty'}`}>
      <div className="ct-recap-head">
        <BookOpen size={13} className="ct-recap-icon" />
        <span className="ct-recap-title">前情</span>
        {source && <span className="ct-recap-source">{source}</span>}
        <span className="ct-recap-count">
          {loading ? '读取中…' : count ? `这次会参考 ${count} 条` : '暂无前情'}
        </span>
      </div>

      {items.length > 0 && (
        <div className="ct-recap-items">
          {items.map((item) => (
            <span key={item.key} className="ct-recap-item">
              <span className="ct-recap-label">{item.label}</span>
              <span className="ct-recap-text" title={item.text}>
                {item.text}
              </span>
            </span>
          ))}
        </div>
      )}

      {!loading && !items.length && (
        <div className="ct-recap-empty">
          上一章还没有摘要。写完上一章会自动生成；也可以直接改一句补上。
        </div>
      )}

      <div className="ct-recap-edit">
        <span className="ct-recap-edit-label">改一句</span>
        <Input
          size="small"
          value={note}
          maxLength={300}
          placeholder={recapPlaceholder(recap)}
          onChange={(e) => setNote(e.target.value)}
          onBlur={save}
          onPressEnter={save}
        />
        {saving && <Spin size="small" />}
      </div>
    </div>
  );
}
