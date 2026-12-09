import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Input, message, Modal, Spin, Tooltip } from 'antd';
import {
  ArrowDownOutlined,
  ArrowUpOutlined,
  DeleteOutlined,
  NodeIndexOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import api from '../../api/client';
import { buildStoryChainView, validateStoryChain, SOURCE_LABELS } from './storyChainView';

/**
 * 本章事件链查看与编辑（弹窗）。
 *
 * 按产品约束，写作页只留一个菜单入口，不常驻展开面板：
 * 事件链是「偶尔看一眼、改结构」的东西，不是写作时一直占版面的配置。
 * 侧栏的「改事件链」与章节「⋯」菜单都能打开它。
 *
 * 只暴露作者真正需要判断的四件事：
 *   这一拍要达成什么 / 遇到什么阻碍 / 付出什么代价 / 结束时留下什么悬念。
 * 段落数、targetChars、delta、entities 这些是给写手与验收用的内部字段，
 * 保存时原样带回，不让作者对着 JSON 改。
 *
 * 保存即确认：下一轮写作直接复用这一版，不会悄悄重新规划覆盖。
 */
export default function StoryChainPanel({ chapterId, open, onClose }) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [data, setData] = useState(null);
  const [beats, setBeats] = useState([]);
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const loadedChapterRef = useRef('');

  const markDirty = (value) => {
    dirtyRef.current = value;
    setDirty(value);
  };

  const load = useCallback(
    async (force = false) => {
      if (!chapterId) return;
      if (!force && loadedChapterRef.current === chapterId) return;
      setLoading(true);
      try {
        const res = await api.get(`/chapters/${chapterId}/plan`);
        const payload = res.data || {};
        const view = buildStoryChainView(payload);
        setData(payload);
        setBeats(view.beats);
        markDirty(false);
        loadedChapterRef.current = chapterId;
      } catch (err) {
        message.error(err.response?.data?.error || '事件链读取失败');
      } finally {
        setLoading(false);
      }
    },
    [chapterId]
  );

  // 每次打开都读最新一版；切章后清空，避免把上一章的事件链带进新章。
  useEffect(() => {
    if (!open) return;
    if (chapterId !== loadedChapterRef.current) {
      setData(null);
      setBeats([]);
      markDirty(false);
    }
    load(true);
  }, [open, chapterId, load]);

  const updateBeat = (index, field, value) => {
    setBeats((rows) => rows.map((row, i) => (i === index ? { ...row, [field]: value } : row)));
    markDirty(true);
  };

  const moveBeat = (index, direction) => {
    const target = index + direction;
    if (target < 0 || target >= beats.length) return;
    setBeats((rows) => {
      const next = rows.slice();
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    markDirty(true);
  };

  const removeBeat = (index) => {
    if (beats.length <= 4) {
      message.info('一章至少保留 4 拍；可以把不需要的那拍改成下一场戏');
      return;
    }
    setBeats((rows) => rows.filter((_, i) => i !== index));
    markDirty(true);
  };

  const addBeat = () => {
    if (beats.length >= 8) {
      message.info('一章最多 8 拍；拍太多会把每场戏切得过碎');
      return;
    }
    let seq = beats.length + 1;
    const used = new Set(beats.map((beat) => String(beat.id)));
    while (used.has(`B${seq}`)) seq += 1;
    setBeats((rows) => [
      ...rows,
      {
        id: `B${seq}`,
        type: '行动',
        goal: '',
        obstacle: '',
        cost: '',
        endHook: '',
      },
    ]);
    markDirty(true);
  };

  const close = () => {
    if (dirty) {
      // 不做静默丢弃：作者改了一半的内容，关闭前给一次明确选择。
      Modal.confirm({
        title: '放弃未保存的事件链修改？',
        content: '关闭后，这次改的内容不会保存。',
        okText: '放弃修改',
        cancelText: '继续编辑',
        onOk: () => {
          markDirty(false);
          onClose?.();
        },
      });
      return;
    }
    onClose?.();
  };

  const save = async () => {
    if (!data?.planId) return;
    const invalid = validateStoryChain(beats);
    if (invalid) {
      message.warning(invalid);
      return;
    }
    setSaving(true);
    try {
      const res = await api.put(`/chapters/${chapterId}/plan/${data.planId}`, {
        plan: { ...data.plan, beats },
      });
      const payload = res.data || {};
      const nextPlan = payload.plan || { ...data.plan, beats };
      setData({
        ...data,
        plan: nextPlan,
        source: nextPlan.chainSource || 'confirmed',
        status: payload.status || 'confirmed',
        reusable: true,
      });
      markDirty(false);
      loadedChapterRef.current = chapterId;
      message.success('事件链已保存，下一轮按这一版写');
      window.dispatchEvent(
        new CustomEvent('ct:story-chain-changed', { detail: { chapterId, saved: true } })
      );
    } catch (err) {
      message.error(err.response?.data?.error || '事件链保存失败');
    } finally {
      setSaving(false);
    }
  };

  const source = data?.source;
  const hasPlan = Boolean(data?.planId && beats.length);

  return (
    <Modal
      open={open}
      onCancel={close}
      width={760}
      title={
        <span className="ct-story-chain-title">
          <NodeIndexOutlined />
          本章事件链
          {hasPlan && SOURCE_LABELS[source] ? (
            <span className="ct-plan-pause-ai-tag">{SOURCE_LABELS[source]}</span>
          ) : null}
        </span>
      }
      footer={
        hasPlan ? (
          <div className="ct-story-chain-modal-foot">
            <span className="ct-outline-mode-hint">
              每拍写多长由作品的写法设置统一换算，不用在这里填字数。
            </span>
            <span className="ct-outline-actions">
              <Button size="small" onClick={close} disabled={saving}>
                关闭
              </Button>
              <Button
                size="small"
                type="primary"
                loading={saving}
                disabled={!dirty}
                onClick={save}
              >
                保存事件链
              </Button>
            </span>
          </div>
        ) : (
          <Button size="small" onClick={close}>
            知道了
          </Button>
        )
      }
    >
      {loading ? (
        <div className="ct-story-chain-loading">
          <Spin size="small" /> 正在读取事件链…
        </div>
      ) : !hasPlan ? (
        <div className="ct-story-chain-empty">
          还没有拟过事件链。直接让 AI 写这一章时，它会先拟一版并在侧栏给你过目；
          你也可以先在「本章大纲」里写清这一章要发生什么。
        </div>
      ) : (
        <>
          <div className="ct-story-chain-note">
            {source === 'draft'
              ? '这版是 AI 在没有本章大纲时拟的，不是固定套路。改完保存，下一轮就按你的版本写。'
              : source === 'outline'
                ? '这版是按你的本章大纲拆出来的。觉得哪一拍不对，直接改。'
                : '这版已经确认。继续改会保存成新的确认版本。'}
            {data?.reusable === false
              ? ' 注意：大纲或正文已经有改动，直接发起写作会重新规划并覆盖这里的内容；先保存一次可固定当前版本。'
              : ''}
          </div>
          <ol className="ct-story-chain-list">
            {beats.map((beat, index) => (
              <li key={beat.id || index} className="ct-story-chain-item">
                <div className="ct-story-chain-item-head">
                  <span className="ct-story-chain-id">第 {index + 1} 拍</span>
                  <span className="ct-story-chain-type">{beat.type}</span>
                  <span className="ct-story-chain-item-tools">
                    <Tooltip title="上移">
                      <Button
                        size="small"
                        type="text"
                        icon={<ArrowUpOutlined />}
                        disabled={index === 0 || saving}
                        onClick={() => moveBeat(index, -1)}
                      />
                    </Tooltip>
                    <Tooltip title="下移">
                      <Button
                        size="small"
                        type="text"
                        icon={<ArrowDownOutlined />}
                        disabled={index === beats.length - 1 || saving}
                        onClick={() => moveBeat(index, 1)}
                      />
                    </Tooltip>
                    <Tooltip title="删除这一拍">
                      <Button
                        size="small"
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        disabled={beats.length <= 4 || saving}
                        onClick={() => removeBeat(index)}
                      />
                    </Tooltip>
                  </span>
                </div>
                <label className="ct-story-chain-field">
                  <span>要达成什么</span>
                  <Input
                    size="small"
                    value={beat.goal}
                    onChange={(e) => updateBeat(index, 'goal', e.target.value)}
                    placeholder="这一拍主角具体要做什么"
                  />
                </label>
                <div className="ct-story-chain-grid">
                  <label className="ct-story-chain-field">
                    <span>阻碍</span>
                    <Input
                      size="small"
                      value={beat.obstacle}
                      onChange={(e) => updateBeat(index, 'obstacle', e.target.value)}
                      placeholder="谁或什么挡住他"
                    />
                  </label>
                  <label className="ct-story-chain-field">
                    <span>代价</span>
                    <Input
                      size="small"
                      value={beat.cost}
                      onChange={(e) => updateBeat(index, 'cost', e.target.value)}
                      placeholder="做成或做不成要付出什么"
                    />
                  </label>
                </div>
                <label className="ct-story-chain-field">
                  <span>拍末悬念</span>
                  <Input
                    size="small"
                    value={beat.endHook}
                    onChange={(e) => updateBeat(index, 'endHook', e.target.value)}
                    placeholder="这一拍结束时，读者还想知道什么"
                  />
                </label>
              </li>
            ))}
          </ol>
          <Button
            className="ct-story-chain-add"
            type="dashed"
            size="small"
            icon={<PlusOutlined />}
            disabled={beats.length >= 8 || saving}
            onClick={addBeat}
          >
            加一拍
          </Button>
        </>
      )}
    </Modal>
  );
}
