import React, { useCallback, useEffect, useState } from 'react';
import {
  Input,
  Button,
  Form,
  Select,
  message,
  Empty,
  Segmented,
  Popconfirm,
} from 'antd';
import {
  PlusOutlined,
  EditOutlined,
  DeleteOutlined,
  ArrowLeftOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import api from '../../api/client';
import PendingProposals from '../Assistant/PendingProposals';

/**
 * 情节卡。
 *
 * 写长篇最怕的不是写不动，是写着写着忘了自己埋过什么。
 * 卡片把关键节点摊开：这一章要发生什么、谁出场、什么伏笔要收。
 *
 * 卡片有两种归属：挂在作品上（全书主线）或挂在某一章上（本章要点）。
 * 这里默认按章节分组显示，作者一眼能看出哪一章还欠着什么。
 */

const KIND_OPTIONS = [
  { value: 'plot', label: '情节' },
  { value: 'character', label: '人物' },
  { value: 'setting', label: '设定' },
  { value: 'conflict', label: '冲突' },
  { value: 'foreshadow', label: '伏笔' },
];

const KIND_LABEL = Object.fromEntries(KIND_OPTIONS.map((o) => [o.value, o.label]));

const STATUS_OPTIONS = [
  { value: 'todo', label: '待写' },
  { value: 'doing', label: '进行中' },
  { value: 'done', label: '已完成' },
];

const STATUS_LABEL = Object.fromEntries(STATUS_OPTIONS.map((o) => [o.value, o.label]));

const STATUS_ORDER = ['todo', 'doing', 'done'];

function normalizeStatus(status) {
  return STATUS_ORDER.includes(status) ? status : 'todo';
}

function nextStatus(status) {
  return STATUS_ORDER[(STATUS_ORDER.indexOf(normalizeStatus(status)) + 1) % STATUS_ORDER.length];
}

export default function PlotCardPanel({ workId, chapters = [], proposals = [] }) {
  const [cards, setCards] = useState([]);
  const [scope, setScope] = useState('chapter');
  const [statusFilter, setStatusFilter] = useState('all');
  const [viewing, setViewing] = useState(null);
  const [editing, setEditing] = useState(null);
  const [form] = Form.useForm();

  const load = useCallback(async () => {
    if (!workId) return;
    try {
      const res = await api.get(`/plot-cards/work/${workId}`);
      setCards(res.data || []);
    } catch (e) {
      message.error('情节卡加载失败');
    }
  }, [workId]);

  useEffect(() => {
    // 换作品时回到列表，不把上一部作品的筛选/详情带过去。
    setStatusFilter('all');
    setViewing(null);
    setEditing(null);
  }, [workId]);

  useEffect(() => {
    load();
    const onCards = () => load();
    window.addEventListener('ct:cards-changed', onCards);
    return () => window.removeEventListener('ct:cards-changed', onCards);
  }, [load]);

  const openEditor = (card) => {
    setViewing(null);
    setEditing(card || {});
    form.resetFields();
    form.setFieldsValue(
      card
        ? {
            title: card.title,
            kind: card.kind,
            status: normalizeStatus(card.status),
            content: card.content || '',
            // 列表接口返回 chapter_id，表单字段是 chapterId。
            chapterId: card.chapter_id || undefined,
          }
        : {
            title: '',
            kind: 'plot',
            status: 'todo',
            content: '',
            chapterId: undefined,
          }
    );
  };

  const closeEditor = () => {
    const card = editing?.id ? cards.find((c) => c.id === editing.id) || editing : null;
    setEditing(null);
    setViewing(card);
  };

  const save = async () => {
    const values = await form.validateFields();
    try {
      if (editing?.id) {
        await api.put(`/plot-cards/${editing.id}`, values);
      } else {
        await api.post(`/plot-cards/work/${workId}`, values);
      }
      setEditing(null);
      setViewing(null);
      message.success('已保存');
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    }
  };

  const remove = async (card) => {
    try {
      await api.delete(`/plot-cards/${card.id}`);
      if (viewing?.id === card.id) setViewing(null);
      setCards((prev) => prev.filter((c) => c.id !== card.id));
      message.success('已删除');
    } catch (e) {
      message.error(e.response?.data?.error || '删除失败');
    }
  };

  /**
   * 点状态标签就切换状态。
   * 卡片是给自己看的进度条，随手一点就能推进，比打开表单改省事。
   */
  const cycleStatus = async (card) => {
    const next = nextStatus(card.status);
    try {
      await api.put(`/plot-cards/${card.id}`, { status: next });
      setCards((prev) =>
        prev.map((c) => (c.id === card.id ? { ...c, status: next } : c))
      );
      setViewing((prev) =>
        prev && prev.id === card.id ? { ...prev, status: next } : prev
      );
    } catch (e) {
      message.error('更新失败');
    }
  };

  /**
   * 正文改过 / 清空后，作者确认这张卡还要用：
   * 清掉「待同步」并放回「待写」，之后重新参与生成。
   */
  const resync = async (card) => {
    try {
      const res = await api.post(`/plot-cards/${card.id}/resync`);
      setCards((prev) => prev.map((c) => (c.id === card.id ? res.data : c)));
      setViewing((prev) => (prev && prev.id === card.id ? res.data : prev));
      message.success('已重新同步，放回待写');
    } catch (e) {
      message.error(e.response?.data?.error || '重新同步失败');
    }
  };

  if (!workId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选一个作品" />;
  }

  const statusCounts = STATUS_OPTIONS.reduce((acc, option) => {
    acc[option.value] = 0;
    return acc;
  }, {});
  cards.forEach((card) => {
    statusCounts[normalizeStatus(card.status)] += 1;
  });

  // 按章节分组：没挂章节的卡片归到“全书”
  const groups = [];
  const loose = cards.filter((c) => !c.chapter_id);
  if (loose.length) groups.push({ key: '__all__', title: '全书', cards: loose });
  for (const ch of chapters) {
    const list = cards.filter((c) => c.chapter_id === ch.id);
    if (list.length) groups.push({ key: ch.id, title: ch.title, cards: list });
  }

  const sourceGroups =
    scope === 'chapter' ? groups : [{ key: '__flat__', title: '全部', cards }];
  // 分组进度按该组全部卡片算；状态筛选只影响列表里露出哪些。
  const shown = sourceGroups
    .map((group) => ({
      ...group,
      cards:
        statusFilter === 'all'
          ? group.cards
          : group.cards.filter((c) => normalizeStatus(c.status) === statusFilter),
      done: group.cards.filter((c) => normalizeStatus(c.status) === 'done').length,
      total: group.cards.length,
    }))
    .filter((group) => group.cards.length > 0);

  const chapterTitleOf = (card) =>
    card.chapter_title ||
    chapters.find((c) => c.id === card.chapter_id)?.title ||
    '全书';

  return (
    <div className="ct-panel">
      {editing ? (
        <div className="ct-plot-editor">
          <button type="button" className="ct-plot-back" onClick={closeEditor}>
            <ArrowLeftOutlined />
            返回
          </button>
          <div className="ct-plot-detail-title">
            {editing?.id ? '编辑情节卡' : '新建情节卡'}
          </div>
          <Form
            form={form}
            layout="vertical"
            size="small"
            requiredMark={false}
            className="ct-plot-form"
          >
            <Form.Item
              name="title"
              label="标题"
              rules={[{ required: true, message: '标题不能为空' }]}
            >
              <Input placeholder="例：陈默在档案室发现第三份验尸报告" />
            </Form.Item>
            <Form.Item name="kind" label="类型">
              <Select options={KIND_OPTIONS} />
            </Form.Item>
            <Form.Item name="status" label="状态">
              <Select options={STATUS_OPTIONS} />
            </Form.Item>
            <Form.Item name="chapterId" label="所属章节" help="不选则算全书级卡片。">
              <Select
                allowClear
                placeholder="全书"
                options={chapters.map((c) => ({ value: c.id, label: c.title }))}
              />
            </Form.Item>
            <Form.Item name="content" label="备注">
              <Input.TextArea rows={4} placeholder="细节、伏笔、注意事项" />
            </Form.Item>
          </Form>
          <div className="ct-plot-editor-actions">
            <Button size="small" onClick={closeEditor}>
              取消
            </Button>
            <Button size="small" type="primary" onClick={save}>
              保存
            </Button>
          </div>
        </div>
      ) : viewing ? (
        <div className="ct-plot-detail">
          <button
            type="button"
            className="ct-plot-back"
            onClick={() => setViewing(null)}
          >
            <ArrowLeftOutlined />
            返回情节列表
          </button>
          <div className="ct-plot-detail-head">
            <h3 className="ct-plot-detail-title">{viewing.title}</h3>
            <button
              type="button"
              className={`ct-status-pill status-${normalizeStatus(viewing.status)}`}
              onClick={() => cycleStatus(viewing)}
              title={`点击切换为「${STATUS_LABEL[nextStatus(viewing.status)]}」`}
            >
              {STATUS_LABEL[normalizeStatus(viewing.status)]}
            </button>
          </div>
          <div className="ct-plot-detail-meta">
            <span className="ct-badge">
              {KIND_LABEL[viewing.kind] || '情节'}
            </span>
            <span>{chapterTitleOf(viewing)}</span>
          </div>
          <div className="ct-plot-detail-content">
            {viewing.content || '暂无备注'}
          </div>
          <div className="ct-plot-detail-actions">
            <Button
              size="small"
              type="primary"
              icon={<EditOutlined />}
              onClick={() => openEditor(viewing)}
            >
              编辑
            </Button>
            <Button size="small" onClick={() => cycleStatus(viewing)}>
              标记为{STATUS_LABEL[nextStatus(viewing.status)]}
            </Button>
            <Popconfirm
              title="删除这张卡片？"
              onConfirm={() => remove(viewing)}
            >
              <Button size="small" danger icon={<DeleteOutlined />}>
                删除
              </Button>
            </Popconfirm>
          </div>
        </div>
      ) : (
        <>
          <PendingProposals
            proposals={proposals}
            heading="待确认情节"
            showKind={false}
            variant="panel"
          />

          <Segmented
            size="small"
            className="ct-scope-seg"
            value={scope}
            onChange={setScope}
            options={[
              { value: 'chapter', label: '按章节' },
              { value: 'all', label: '全部' },
            ]}
          />

          <div className="ct-plot-status-filter" role="group" aria-label="按状态筛选情节卡">
            {['all', ...STATUS_ORDER].map((value) => {
              const label = value === 'all' ? '全部' : STATUS_LABEL[value];
              const count = value === 'all' ? cards.length : statusCounts[value];
              return (
                <button
                  key={value}
                  type="button"
                  className={`ct-status-filter-btn${
                    statusFilter === value ? ' is-active' : ''
                  }`}
                  onClick={() => setStatusFilter(value)}
                  aria-pressed={statusFilter === value}
                >
                  {label}
                  <span className="ct-status-filter-count">{count}</span>
                </button>
              );
            })}
          </div>

          <button type="button" className="ct-add-btn" onClick={() => openEditor(null)}>
            <PlusOutlined />
            新建情节卡
          </button>

          {shown.map((group) => (
            <div key={group.key}>
              <div className="ct-group-label">
                <span>{group.title}</span>
                <span className="ct-group-progress">
                  已完成 {group.done}/{group.total}
                </span>
              </div>
              {group.cards.map((card) => {
                const status = normalizeStatus(card.status);
                return (
                  <div
                    key={card.id}
                    className={`ct-item ct-plot-item${
                      status === 'done' ? ' is-done' : ' is-pending'
                    }`}
                  >
                    <div className="ct-item-head">
                      <button
                        type="button"
                        className="ct-item-main"
                        onClick={() => setViewing(card)}
                        title={`查看「${card.title}」`}
                      >
                        <span className="ct-item-title">{card.title}</span>
                        <span className="ct-item-tags">
                          <span className="ct-badge">
                            {KIND_LABEL[card.kind] || '情节'}
                          </span>
                          {card.stale ? (
                            <span className="ct-badge is-warn" title="正文已删/改过，这张卡默认不再注入">
                              待同步
                            </span>
                          ) : null}
                        </span>
                        {card.content && (
                          <span className="ct-item-note">{card.content}</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className={`ct-status-pill status-${status}`}
                        onClick={() => cycleStatus(card)}
                        title={`点击切换为「${STATUS_LABEL[nextStatus(status)]}」`}
                      >
                        {STATUS_LABEL[status]}
                      </button>
                    </div>
                    <div className="ct-item-actions">
                      {card.stale ? (
                        <button
                          type="button"
                          className="ct-item-act"
                          title="重新同步：清掉待同步并放回待写"
                          aria-label={`重新同步 ${card.title}`}
                          onClick={() => resync(card)}
                        >
                          <ReloadOutlined />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ct-item-act"
                        title="编辑"
                        aria-label={`编辑 ${card.title}`}
                        onClick={() => openEditor(card)}
                      >
                        <EditOutlined />
                      </button>
                      <Popconfirm title="删除这张卡片？" onConfirm={() => remove(card)}>
                        <button
                          type="button"
                          className="ct-item-act is-danger"
                          title="删除"
                          aria-label={`删除 ${card.title}`}
                        >
                          <DeleteOutlined />
                        </button>
                      </Popconfirm>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

          {cards.length === 0 && <p className="ct-hint">还没有情节卡。</p>}
          {cards.length > 0 && shown.length === 0 && (
            <p className="ct-hint">没有符合这个状态的情节卡。</p>
          )}
        </>
      )}
    </div>
  );
}
