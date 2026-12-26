import React, { useEffect, useState } from 'react';
import { Input, Modal, Form, message, Empty, Tooltip, Button, Select } from 'antd';
import {
  EditOutlined,
  DeleteOutlined,
  CheckOutlined,
  PartitionOutlined,
  PushpinOutlined,
} from '@ant-design/icons';
import api from '../../api/client';
import MindMapModal from './MindMapModal';
import { countNodes, isOutline, linesToOutline, parseOutline, toRoot } from './outlineModel';
import { groupNotes } from './inspirationNotes';

/**
 * 灵感便签面板（左栏）。
 *
 * 这里只放**作者已经存下的便签**：按章归档、可置顶、可删除。
 * AI 生成方向不再放在左栏——它只有一个入口，就是右侧的灵感师。
 *
 * 一条灵感如果写成缩进大纲，就按脑图打开：发散的念头先在树上铺开，
 * 想清楚了可以一键转成设定。
 */
export default function InspirationPanel({ workId, chapterId, chapters = [] }) {
  const [items, setItems] = useState([]);
  const [editing, setEditing] = useState(null);
  // undefined = 关着；null = 新建；对象 = 编辑这一条
  const [mindItem, setMindItem] = useState(undefined);
  const [form] = Form.useForm();
  const textValue = Form.useWatch('text', form) || '';

  // 多行灵感可以就地摊成一层脑图：第一行当中心，其余行当分支。
  const canSpread =
    Boolean(editing?.id) && textValue.split('\n').filter((line) => line.trim()).length >= 2;

  const spreadToMindMap = () => {
    const text = String(form.getFieldValue('text') || '');
    setEditing(null);
    setMindItem({ ...editing, text: linesToOutline(text) });
  };

  const load = async () => {
    if (!workId) return;
    try {
      const res = await api.get(`/inspirations?workId=${encodeURIComponent(workId)}`);
      setItems(res.data);
    } catch (e) {
      message.error('灵感加载失败');
    }
  };

  useEffect(() => {
    load();
    // 待确认区点「留作灵感」后服务端已经写入 inspirations，这里重拉一次
    const onCards = () => load();
    window.addEventListener('ct:cards-changed', onCards);
    return () => window.removeEventListener('ct:cards-changed', onCards);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workId]);

  const openEditor = (item) => {
    setEditing(item || {});
    form.setFieldsValue(
      item || { text: '', tags: '', chapterId: chapterId || undefined }
    );
  };

  const save = async () => {
    const values = await form.validateFields();
    try {
      const payload = {
        text: values.text,
        tags: values.tags,
        chapterId: values.chapterId || undefined,
      };
      if (editing?.id) {
        await api.put(`/inspirations/${editing.id}`, payload);
      } else {
        await api.post('/inspirations', { ...payload, workId });
      }
      setEditing(null);
      message.success('已保存');
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    }
  };

  const remove = (item) => {
    Modal.confirm({
      title: '删除这条灵感？',
      content: '删掉的方向不会再被 AI 当作候选重新提出来。',
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        await api.delete(`/inspirations/${item.id}`);
        load();
      },
    });
  };

  /** 切换「已用」状态。已用的灵感不再注入 AI 上下文。 */
  const toggleConsumed = async (item) => {
    try {
      await api.put(`/inspirations/${item.id}`, { consumed: item.consumed ? 0 : 1 });
      load();
    } catch (e) {
      message.error('更新失败');
    }
  };

  /** 置顶：同一章里排在最前，重新打开仍然有效。 */
  const togglePinned = async (item) => {
    try {
      await api.put(`/inspirations/${item.id}`, { pinned: item.pinned ? 0 : 1 });
      load();
    } catch (e) {
      message.error('置顶失败');
    }
  };

  const renderItem = (item) => {
    const outline = isOutline(item.text);
    const title = outline
      ? item.text.split('\n').find((line) => line.trim())?.trim()
      : item.text;
    const branchCount = outline ? countNodes(toRoot(parseOutline(item.text))) - 1 : 0;
    const openItem = () => (outline ? setMindItem(item) : openEditor(item));

    return (
      <div
        key={item.id}
        className={`ct-item${item.consumed ? ' is-consumed is-done' : ' is-pending'}`}
      >
        <button
          type="button"
          className="ct-item-main"
          onClick={openItem}
          style={outline ? undefined : { whiteSpace: 'pre-wrap' }}
          title={outline ? '打开脑图' : undefined}
        >
          <span className="ct-item-title">{title}</span>
          {outline ? (
            <span className="ct-item-meta">脑图 · {branchCount} 项</span>
          ) : (
            item.tags && <span className="ct-item-meta">{item.tags}</span>
          )}
        </button>
        <div className="ct-item-actions">
          <Tooltip title={item.pinned ? '取消置顶' : '置顶'}>
            <button
              type="button"
              className={`ct-item-act${item.pinned ? ' is-on' : ''}`}
              aria-label={item.pinned ? '取消置顶' : '置顶'}
              onClick={() => togglePinned(item)}
            >
              <PushpinOutlined />
            </button>
          </Tooltip>
          <Tooltip title={item.consumed ? '标记为未用' : '标记为已用'}>
            <button
              type="button"
              className={`ct-item-act${item.consumed ? ' is-on' : ''}`}
              aria-label={item.consumed ? '标记为未用' : '标记为已用'}
              onClick={() => toggleConsumed(item)}
            >
              <CheckOutlined />
            </button>
          </Tooltip>
          <button
            type="button"
            className="ct-item-act"
            title={outline ? '编辑脑图' : '编辑'}
            aria-label={outline ? '编辑脑图' : '编辑灵感'}
            onClick={openItem}
          >
            {outline ? <PartitionOutlined /> : <EditOutlined />}
          </button>
          <button
            type="button"
            className="ct-item-act is-danger"
            title="删除"
            aria-label="删除灵感"
            onClick={() => remove(item)}
          >
            <DeleteOutlined />
          </button>
        </div>
      </div>
    );
  };

  if (!workId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选一个作品" />;
  }

  const groups = groupNotes(items, chapters);

  return (
    <div className="ct-panel">
      <div className="ct-add-row">
        {/* 不用「+」图标：窄栏里一个加号容易被看成孤零零的一横（「一」），
            直接写清动作是什么。 */}
        <button type="button" className="ct-add-btn" onClick={() => openEditor(null)}>
          记一条灵感
        </button>
        <button
          type="button"
          className="ct-add-btn is-plain"
          onClick={() => setMindItem(null)}
          title="用脑图铺开一个想法，想清楚后可以直接转成设定"
        >
          <PartitionOutlined />
          画脑图
        </button>
      </div>

      {groups.map((group) => (
        <div key={group.key} className="ct-insp-note-group">
          <div className="ct-group-label">
            {group.title}（{group.notes.length}）
          </div>
          {group.notes.map(renderItem)}
        </div>
      ))}

      {items.length === 0 && (
        <div className="ct-insp-empty">
          <p className="ct-insp-empty-title">还没有灵感便签</p>
          <p className="ct-hint">
            这里只放你自己记下的便签；想找方向，去右侧找灵感师。
          </p>
        </div>
      )}

      <Modal
        open={!!editing}
        title={editing?.id ? '编辑灵感' : '记一条灵感'}
        okText="保存"
        cancelText="取消"
        width={480}
        onOk={save}
        onCancel={() => setEditing(null)}
        footer={
          <div className="ct-modal-foot">
            {canSpread ? (
              <Button type="text" icon={<PartitionOutlined />} onClick={spreadToMindMap}>
                整理成脑图
              </Button>
            ) : (
              <span />
            )}
            <div className="ct-modal-foot-right">
              <Button onClick={() => setEditing(null)}>取消</Button>
              <Button type="primary" onClick={save}>
                保存
              </Button>
            </div>
          </div>
        }
      >
        <Form form={form} layout="vertical" size="small" requiredMark={false}>
          <Form.Item name="text" label="内容" rules={[{ required: true, message: '内容不能为空' }]}>
            <Input.TextArea
              rows={4}
              placeholder="一个画面、一句对白、一个反转的可能。写多碎都行。"
            />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Input placeholder="用逗号分隔，例如：第二卷，伏笔" />
          </Form.Item>
          <Form.Item name="chapterId" label="归到哪一章" help="不选就归到「未分章」，只属于这部作品。">
            <Select
              allowClear
              placeholder="不选则归到未分章"
              options={chapters.map((chapter) => ({
                value: chapter.id,
                label: `第 ${chapter.seq} 章·${chapter.title}`,
              }))}
            />
          </Form.Item>
        </Form>
      </Modal>

      <MindMapModal
        item={mindItem}
        workId={workId}
        chapterId={chapterId}
        onClose={() => setMindItem(undefined)}
        onSaved={load}
      />
    </div>
  );
}
