import React, { useEffect, useState } from 'react';
import { Button, Form, Input, InputNumber, Modal, message } from 'antd';
import api from '../api/client';
import { buildWorkPayload } from './createForms';

/**
 * 新建作品：分两步问。
 *
 * 第一步只要书名，第二步问题材与预计字数，两项都可以不填直接创建。
 * 作品列表页与左栏作品树共用这一个弹窗，避免两处字段口径不一致。
 *
 * @param {Object} props
 * @param {boolean} props.open
 * @param {Function} [props.onClose]
 * @param {Function} [props.onCreated] 创建成功后拿到作品行
 */
export default function WorkCreateModal({ open, onClose, onCreated }) {
  const [step, setStep] = useState(0);
  const [title, setTitle] = useState('');
  const [genre, setGenre] = useState('');
  const [targetWords, setTargetWords] = useState(null);
  const [saving, setSaving] = useState(false);

  // 每次打开都回到第一步，上一次填了一半的书名不会留到下一次。
  useEffect(() => {
    if (!open) return;
    setStep(0);
    setTitle('');
    setGenre('');
    setTargetWords(null);
    setSaving(false);
  }, [open]);

  const close = () => {
    if (saving) return;
    onClose?.();
  };

  const next = () => {
    if (!title.trim()) {
      message.warning('先写一个书名');
      return;
    }
    setStep(1);
  };

  const submit = async (skip) => {
    const payload = buildWorkPayload(skip ? { title } : { title, genre, targetWords });
    if (!payload) {
      setStep(0);
      message.warning('先写一个书名');
      return;
    }
    setSaving(true);
    try {
      const res = await api.post('/works', payload);
      onCreated?.(res.data);
      onClose?.();
    } catch (e) {
      message.error(e.response?.data?.error || '创建失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      title={step === 0 ? '新建作品' : '再补两句'}
      onCancel={close}
      destroyOnClose
      closable={!saving}
      maskClosable={!saving}
      footer={
        step === 0
          ? [
              <Button key="cancel" onClick={close}>
                取消
              </Button>,
              <Button key="next" type="primary" onClick={next}>
                下一步
              </Button>,
            ]
          : [
              <Button key="back" onClick={() => setStep(0)} disabled={saving}>
                上一步
              </Button>,
              <Button key="skip" onClick={() => submit(true)} loading={saving}>
                跳过
              </Button>,
              <Button key="ok" type="primary" onClick={() => submit(false)} loading={saving}>
                创建作品
              </Button>,
            ]
      }
    >
      {step === 0 ? (
        <>
          <Input
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onPressEnter={next}
            placeholder="书名"
          />
          <p className="ct-form-hint">下一步问题材和预计字数，都可以跳过。</p>
        </>
      ) : (
        <Form layout="vertical" requiredMark={false}>
          <Form.Item label="题材（可选）">
            <Input
              autoFocus
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
              placeholder="悬疑 / 都市 / 玄幻"
            />
          </Form.Item>
          <Form.Item label="预计字数（可选）" help="只是给进度算完成度用的，之后还能改。">
            <InputNumber
              min={0}
              step={10000}
              style={{ width: '100%' }}
              value={targetWords}
              onChange={setTargetWords}
              placeholder="例：300000"
            />
          </Form.Item>
        </Form>
      )}
    </Modal>
  );
}
