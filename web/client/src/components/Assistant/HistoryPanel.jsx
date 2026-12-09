import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Drawer, Button, Input, Spin } from 'antd';
import { History, Plus, Search, X } from 'lucide-react';
import EmptyState from '../EmptyState';

/**
 * 历史对话。
 *
 * 只负责「列出 / 选中」：消息的加载与状态切换放在侧边栏里做，
 * 这里不碰 workspace，免得一个展示组件掌握会话切换的副作用。
 *
 * variant='drawer' 窄屏抽屉；variant='flyout' 桌面端从右栏左缘浮出。
 * 两种形态共用同一份列表、搜索与分组。
 */
export default function HistoryPanel({
  open,
  onClose,
  workId,
  currentId,
  busy,
  onSelect,
  onNew,
  variant = 'drawer',
}) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    if (!workId) {
      setItems([]);
      return;
    }

    setLoading(true);
    setError('');
    try {
      const res = await fetch(
        `/api/ai/conversations?workId=${encodeURIComponent(workId)}`,
        { credentials: 'include' }
      );
      const data = await res.json().catch(() => []);
      if (!res.ok) {
        throw new Error(data.error || '加载失败');
      }
      setItems(Array.isArray(data) ? data : []);
    } catch (e) {
      setError(e.message || '加载失败');
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [workId]);

  // 每次打开都重新拉：抽屉关着的时候作者还在对话，列表必须是最新的
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const formatTime = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const dayLabel = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '更早';
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diff = Math.round((start - target) / 86400000);
    if (diff <= 0) return '今天';
    if (diff === 1) return '昨天';
    if (diff < 7) return '最近 7 天';
    return '更早';
  };

  const groups = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    const filtered = keyword
      ? items.filter((item) =>
          `${item.title || ''} ${item.preview || ''}`.toLowerCase().includes(keyword)
        )
      : items;
    const order = ['今天', '昨天', '最近 7 天', '更早'];
    const map = new Map();
    filtered.forEach((item) => {
      const label = dayLabel(item.updatedAt || item.createdAt);
      if (!map.has(label)) map.set(label, []);
      map.get(label).push(item);
    });
    return order
      .filter((label) => map.has(label))
      .map((label) => ({ label, items: map.get(label) }));
  }, [items, query]);

  const list =
    loading ? (
      <div className="ct-loading">
        <Spin />
      </div>
    ) : error ? (
      <EmptyState className="ct-empty-pad" text={`加载失败：${error}`} />
    ) : !items.length ? (
      <EmptyState
        className="ct-empty-pad"
        text="还没有历史对话。和 AI 说过的话会出现在这里。"
      />
    ) : !groups.length ? (
      <EmptyState className="ct-empty-pad" text="没有找到匹配的历史对话。" />
    ) : (
      <div className="ct-history-groups">
        {groups.map((group) => (
          <div key={group.label} className="ct-history-group">
            <div className="ct-history-group-label">{group.label}</div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`ct-history-item${item.id === currentId ? ' is-active' : ''}`}
                disabled={busy}
                onClick={() => onSelect(item.id)}
                title={item.title}
              >
                <div className="ct-history-item-head">
                  <span className="ct-history-item-title">{item.title}</span>
                  <span className="ct-history-item-time">
                    {formatTime(item.updatedAt)}
                  </span>
                </div>
                {item.preview && (
                  <div className="ct-history-item-preview">{item.preview}</div>
                )}
                <div className="ct-history-item-meta">{item.messageCount} 条消息</div>
              </button>
            ))}
          </div>
        ))}
      </div>
    );

  const search = (
    <div className="ct-history-search">
      <Search size={13} aria-hidden="true" />
      <Input
        size="small"
        allowClear
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="搜索历史对话"
        aria-label="搜索历史对话"
      />
    </div>
  );

  if (variant === 'flyout') {
    if (!open) return null;
    return (
      <div className="ct-history-flyout">
        <div className="ct-history-flyout-head">
          <span className="ct-history-title">
            <History size={15} />
            历史对话
          </span>
          <div className="ct-history-flyout-actions">
            <Button size="small" icon={<Plus size={13} />} onClick={onNew}>
              新对话
            </Button>
            <Button
              size="small"
              type="text"
              className="ct-icon-btn"
              icon={<X size={14} />}
              onClick={onClose}
              title="关闭历史对话"
              aria-label="关闭历史对话"
            />
          </div>
        </div>
        {search}
        <div className="ct-history-flyout-body">{list}</div>
      </div>
    );
  }

  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={420}
      title={
        <span className="ct-history-title">
          <History size={15} />
          历史对话
        </span>
      }
      extra={
        <Button size="small" icon={<Plus size={13} />} onClick={onNew}>
          新对话
        </Button>
      }
    >
      {search}
      {list}
    </Drawer>
  );
}
