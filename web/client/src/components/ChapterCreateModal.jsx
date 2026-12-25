import React, { useEffect, useState } from 'react';
import { Button, Input, Modal, Select, message } from 'antd';
import api from '../api/client';
import { useWorkspace } from '../store/workspace';
import {
  PERSPECTIVE_OPTIONS,
  buildChapterPayload,
  defaultChapterCard,
} from './createForms';

/**
 * 建章卡。
 *
 * 原先点「新建章节」就直接落一个「第 N 章」空章，作者面对的是一张白纸；
 * 现在先给一张卡：标题预填「第 N 章」、一句大纲、视角（默认沿用上一章）。
 * 主按钮「建章并开写」建完直接打开任务书，次按钮「先建空章」只落标题。
 *
 * @param {Object} props
 * @param {boolean} props.open
 * @param {string} props.workId
 * @param {Array} [props.chapters] 作品下的章节（算下一章序号与上一章视角）
 * @param {Function} [props.onClose]
 */
export default function ChapterCreateModal({ open, workId, chapters, onClose }) {
  const { loadWork, loadChapter } = useWorkspace();
  const [card, setCard] = useState(() => defaultChapterCard({ chapters, workId }));
  // 正在建哪一种：'write'（建章并开写）/ 'blank'（先建空章）
  const [saving, setSaving] = useState('');

  useEffect(() => {
    if (!open) return;
    setCard(defaultChapterCard({ chapters, workId }));
    setSaving('');
    // chapters 只在打开时取一次：建章过程中列表刷新会把作者正在改的标题冲掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, workId]);

  const setField = (key, value) => setCard((prev) => ({ ...prev, [key]: value }));

  const create = async (mode) => {
    if (!workId || saving) return;
    const payload = buildChapterPayload({
      title: card.title,
      perspective: card.perspective,
      outline: card.outline,
      // 先建空章不带大纲，也不展开任务书。
      withOutline: mode === 'write',
    });
    setSaving(mode);
    try {
      const res = await api.post(`/works/${workId}/chapters`, payload);
      await loadWork(workId);
      await loadChapter(res.data.id);
      onClose?.();
      if (mode === 'write') {
        // 右栏据此展开任务书（Workspace 负责把右栏露出来）。
        window.dispatchEvent(new CustomEvent('ct:open-task-sheet'));
      }
    } catch (e) {
      message.error(e.response?.data?.error || '创建章节失败');
    } finally {
      setSaving('');
    }
  };

  return (
    <Modal
      open={open}
      title="新建章节"
      onCancel={() => {
        if (!saving) onClose?.();
      }}
      closable={!saving}
      maskClosable={!saving}
      destroyOnClose
      footer={
        <div className="ct-modal-foot">
          <Button key="blank" onClick={() => create('blank')} loading={saving === 'blank'}>
            先建空章
          </Button>
          <span className="ct-modal-foot-right">
            <Button
              key="write"
              type="primary"
              onClick={() => create('write')}
              loading={saving === 'write'}
            >
              建章并开写
            </Button>
          </span>
        </div>
      }
    >
      <div className="ct-card-field">
        <label className="ct-card-label" htmlFor="ct-chapter-card-title">
          标题
        </label>
        <Input
          id="ct-chapter-card-title"
          autoFocus
          value={card.title}
          onChange={(e) => setField('title', e.target.value)}
          placeholder="例：第 3 章"
        />
      </div>

      <div className="ct-card-field">
        <label className="ct-card-label" htmlFor="ct-chapter-card-outline">
          这一章发生什么
          <span className="ct-card-optional">一句话就够，可后补</span>
        </label>
        <Input.TextArea
          id="ct-chapter-card-outline"
          value={card.outline}
          onChange={(e) => setField('outline', e.target.value)}
          autoSize={{ minRows: 2, maxRows: 4 }}
          placeholder="例：主角第一次被允许进祠堂，却被告知只能站在门外"
        />
      </div>

      <div className="ct-card-field">
        <label className="ct-card-label" htmlFor="ct-chapter-card-perspective">
          视角
        </label>
        <Select
          id="ct-chapter-card-perspective"
          value={card.perspective}
          onChange={(value) => setField('perspective', value)}
          options={PERSPECTIVE_OPTIONS.map((item) => ({ label: item, value: item }))}
          style={{ width: '100%' }}
        />
      </div>
    </Modal>
  );
}
