import React, { useEffect, useMemo, useState } from 'react';
import { Button, Checkbox, Empty, Input, Select, Modal, message, Tooltip } from 'antd';
import { DeleteOutlined, PlusOutlined, ClearOutlined } from '@ant-design/icons';
import api from '../../api/client';

/**
 * 记忆管理面板。
 *
 * 长期记忆分两类：
 *   - 通用：跨作品偏好，删作品也保留；
 *   - 专用：作品 / 章节 / 人物 / 情节相关，必须带来源。
 *
 * 这里给作者的只有三件事：看清有哪些、按作用域/章节筛、批量清掉不再需要的。
 * 删掉的条目会落墓碑，同一条内容不会被下一次抽取原样写回来。
 */

const SCOPES = [
  { value: '', label: '全部作用域' },
  { value: 'general', label: '通用' },
  { value: 'work', label: '作品' },
  { value: 'chapter', label: '章节' },
  { value: 'character', label: '人物' },
  { value: 'plot', label: '情节' },
];

const STATUSES = [
  { value: '', label: '全部状态' },
  { value: 'active', label: '有效' },
  { value: 'invalid', label: '失效' },
];

const SCOPE_TEXT = {
  general: '通用',
  work: '作品',
  chapter: '章节',
  character: '人物',
  plot: '情节',
};

export default function MemoryManagePanel({ workId, chapters = [] }) {
  const [items, setItems] = useState([]);
  const [scope, setScope] = useState('');
  const [chapterFilter, setChapterFilter] = useState('');
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState([]);
  const [draft, setDraft] = useState('');
  const [draftScope, setDraftScope] = useState('general');
  const [loading, setLoading] = useState(false);

  const load = async () => {
    if (!workId) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ workId });
      if (scope) params.set('scope', scope);
      if (chapterFilter) params.set('chapterId', chapterFilter);
      if (status) params.set('status', status);
      const res = await api.get(`/memories?${params.toString()}`);
      setItems(res.data);
      // 列表刷新后，已经不存在的选中项要清掉，避免批量删除报「没选中」
      setSelected((prev) => prev.filter((id) => res.data.some((row) => row.id === id)));
    } catch (e) {
      message.error('记忆加载失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workId, scope, chapterFilter, status]);

  const invalidCount = useMemo(
    () => items.filter((item) => item.status === 'invalid').length,
    [items]
  );

  const toggle = (id, checked) => {
    setSelected((prev) => (checked ? [...prev, id] : prev.filter((item) => item !== id)));
  };

  const addMemory = async () => {
    const text = String(draft || '').trim();
    if (!text) return;
    try {
      await api.post('/memories', { workId, scope: draftScope, text });
      setDraft('');
      message.success('已记住');
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    }
  };

  const removeSelected = () => {
    if (!selected.length) return;
    Modal.confirm({
      title: `删除选中的 ${selected.length} 条记忆？`,
      content: '删除后同样的内容不会被 AI 重新抽取写回。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.post('/memories/delete', { ids: selected });
        setSelected([]);
        message.success('已删除');
        load();
      },
    });
  };

  const cleanupInvalid = () => {
    Modal.confirm({
      title: '清理全部失效记忆？',
      content: '来源已删除或正文已清空的记忆会一并清掉，之后不再出现在列表里。',
      okText: '清理',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const res = await api.post('/memories/cleanup-invalid', { workId });
        message.success(`已清理 ${res.data.removed} 条`);
        load();
      },
    });
  };

  if (!workId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选一个作品" />;
  }

  return (
    <div className="ct-panel">
      <div className="ct-memory-toolbar">
        <Select
          size="small"
          value={scope}
          onChange={setScope}
          options={SCOPES}
          aria-label="按作用域筛选记忆"
        />
        <Select
          size="small"
          value={status}
          onChange={setStatus}
          options={STATUSES}
          aria-label="按状态筛选记忆"
        />
        <Select
          size="small"
          allowClear
          value={chapterFilter || undefined}
          onChange={(value) => setChapterFilter(value || '')}
          placeholder="按章节筛选"
          aria-label="按章节筛选记忆"
          options={chapters.map((chapter) => ({
            value: chapter.id,
            label: `第 ${chapter.seq} 章·${chapter.title}`,
          }))}
        />
      </div>

      <div className="ct-add-row">
        <Input
          size="small"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPressEnter={addMemory}
          placeholder={draftScope === 'general' ? '例如：冷峻白描，不要现代词' : '这部作品要记住的事'}
          aria-label="新增记忆内容"
        />
        <Select
          size="small"
          value={draftScope}
          onChange={setDraftScope}
          options={[
            { value: 'general', label: '通用' },
            { value: 'work', label: '作品' },
          ]}
          aria-label="新增记忆作用域"
        />
        <Button size="small" type="primary" icon={<PlusOutlined />} onClick={addMemory}>
          记住
        </Button>
      </div>

      <div className="ct-memory-toolbar">
        <span className="ct-hint" style={{ margin: 0 }}>
          {items.length} 条{invalidCount ? `，其中 ${invalidCount} 条失效` : ''}
        </span>
        <div className="ct-memory-toolbar-actions">
          <Tooltip title={selected.length ? '' : '先勾选要删除的记忆'}>
            <Button
              size="small"
              danger
              icon={<DeleteOutlined />}
              disabled={!selected.length}
              onClick={removeSelected}
            >
              删除选中
            </Button>
          </Tooltip>
          <Button size="small" icon={<ClearOutlined />} onClick={cleanupInvalid}>
            清理失效
          </Button>
        </div>
      </div>

      {items.map((item) => {
        const checked = selected.includes(item.id);
        return (
          <div
            key={item.id}
            className={`ct-card-item${checked ? ' is-selected' : ''}${
              item.status === 'invalid' ? ' is-invalid' : ''
            }`}
          >
            <div className="ct-item">
              <Checkbox
                checked={checked}
                onChange={(e) => toggle(item.id, e.target.checked)}
                aria-label={`选择记忆：${item.text}`}
              />
              <div className="ct-item-main as-static" style={{ cursor: 'default' }}>
                <span className="ct-item-title" style={{ whiteSpace: 'pre-wrap' }}>
                  {item.text}
                </span>
                <span className="ct-item-tags">
                  <span className="ct-badge">{SCOPE_TEXT[item.scope] || '记忆'}</span>
                  {item.source_label && (
                    <span className="ct-item-meta">{item.source_label}</span>
                  )}
                  {item.status === 'invalid' && (
                    <span className="ct-badge is-bad">
                      失效{item.invalid_reason ? `·${item.invalid_reason}` : ''}
                    </span>
                  )}
                </span>
              </div>
            </div>
          </div>
        );
      })}

      {!loading && items.length === 0 && (
        <p className="ct-hint">还没有记忆。写作时用「记入记忆」，或在上方手动记一条。</p>
      )}
    </div>
  );
}
