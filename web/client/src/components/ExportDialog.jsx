import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Radio, Checkbox, Alert, Button, Spin, Empty } from 'antd';
import api from '../api/client';
import {
  chaptersInRange,
  planExport,
  qualityMeta,
  volumeOptions,
} from './exportChecklist';

/**
 * 导出前检查。
 *
 * 先让作者看清这次要导什么：范围、每章质量档、格式。
 * 默认只导可交付；勾「包含草稿」才带草稿与未检查的章，并把风险写在脸上。
 * 导出仍走现有 /api/export/work/:id/:format，只是多带一个 chapters= 过滤。
 */

const FORMATS = [
  { key: 'docx', label: 'Word（.docx）' },
  { key: 'markdown', label: 'Markdown（.md）' },
  { key: 'txt', label: '纯文本（.txt）' },
];

export default function ExportDialog({
  open,
  workId,
  currentChapterId = '',
  currentVolume = '',
  onClose,
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [data, setData] = useState(null);
  const [range, setRange] = useState('all');
  const [includeDrafts, setIncludeDrafts] = useState(false);
  const [format, setFormat] = useState('docx');
  const [selectedIds, setSelectedIds] = useState([]);

  useEffect(() => {
    if (!open || !workId) return undefined;
    let alive = true;
    setLoading(true);
    setError('');
    setRange('all');
    setIncludeDrafts(false);
    setFormat('docx');
    api
      .get(`/export/work/${workId}/checklist`)
      .then((res) => {
        if (!alive) return;
        setData(res.data);
        setSelectedIds((res.data.chapters || []).map((chapter) => chapter.id));
      })
      .catch((e) => {
        if (alive) setError(e.response?.data?.error || '读取章节清单失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, workId]);

  const chapters = Array.isArray(data?.chapters) ? data.chapters : [];
  const volumes = useMemo(() => volumeOptions(chapters), [chapters]);

  const inRange = useMemo(
    () =>
      chaptersInRange(chapters, range, {
        currentChapterId,
        currentVolume,
        selectedIds,
      }),
    [chapters, range, currentChapterId, currentVolume, selectedIds]
  );
  const plan = useMemo(() => planExport(inRange, { includeDrafts }), [inRange, includeDrafts]);

  const toggleChapter = (id, checked) => {
    setSelectedIds((prev) =>
      checked ? [...new Set([...prev, id])] : prev.filter((item) => item !== id)
    );
  };

  const doExport = () => {
    if (!plan.ids.length || !workId) return;
    const url = `/api/export/work/${workId}/${format}?chapters=${plan.ids.join(',')}`;
    window.open(url, '_blank');
    onClose?.();
  };

  const formatLabel = FORMATS.find((item) => item.key === format)?.label || format;

  return (
    <Modal
      open={open}
      title="导出前检查"
      onCancel={onClose}
      width={620}
      destroyOnClose
      footer={[
        <Button key="cancel" onClick={onClose}>
          取消
        </Button>,
        <Button
          key="export"
          type="primary"
          disabled={!plan.ids.length || loading || !!error}
          onClick={doExport}
        >
          {plan.ids.length ? `导出 ${plan.ids.length} 章` : '没有可导出的章节'}
        </Button>,
      ]}
    >
      {loading ? (
        <div className="ct-export-loading">
          <Spin size="small" />
          <span>正在读取章节与质量档…</span>
        </div>
      ) : error ? (
        <Alert type="error" showIcon message={error} />
      ) : !chapters.length ? (
        <Empty description="这部作品还没有章节" />
      ) : (
        <div className="ct-export">
          <div className="ct-export-row">
            <span className="ct-export-label">范围</span>
            <Radio.Group
              size="small"
              value={range}
              onChange={(e) => setRange(e.target.value)}
              optionType="button"
              options={[
                { label: '全书', value: 'all' },
                {
                  label: '本卷',
                  value: 'volume',
                  disabled: !currentVolume || !volumes.includes(currentVolume),
                },
                { label: '本章', value: 'chapter', disabled: !currentChapterId },
                { label: '勾选章节', value: 'selected' },
              ]}
            />
          </div>

          <div className="ct-export-list" role="list" aria-label="章节与质量档">
            {chapters.map((chapter) => {
              const meta = qualityMeta(chapter);
              const disabled = range !== 'selected';
              return (
                <label
                  key={chapter.id}
                  className={`ct-export-chapter ${meta.tone}${
                    disabled && !selectedIds.includes(chapter.id) ? ' is-dim' : ''
                  }`}
                >
                  <Checkbox
                    checked={selectedIds.includes(chapter.id)}
                    disabled={disabled}
                    onChange={(e) => toggleChapter(chapter.id, e.target.checked)}
                  />
                  <span className="ct-export-seq">{chapter.seq ? `第 ${chapter.seq} 章` : ''}</span>
                  <span className="ct-export-title">{chapter.title}</span>
                  {chapter.volume ? (
                    <span className="ct-export-volume">{chapter.volume}</span>
                  ) : null}
                  <span className={`ct-export-badge ${meta.tone}`}>{meta.label}</span>
                </label>
              );
            })}
          </div>

          <div className="ct-export-row">
            <Checkbox
              checked={includeDrafts}
              onChange={(e) => setIncludeDrafts(e.target.checked)}
            >
              包含草稿
            </Checkbox>
            <span className="ct-export-hint">默认只导「可交付」的章节</span>
          </div>

          {plan.warning ? (
            <Alert
              type={includeDrafts ? 'warning' : 'info'}
              showIcon
              message={plan.warning}
            />
          ) : null}

          <div className="ct-export-row">
            <span className="ct-export-label">格式</span>
            <Radio.Group
              size="small"
              value={format}
              onChange={(e) => setFormat(e.target.value)}
              optionType="button"
              options={FORMATS.map((item) => ({ label: item.label, value: item.key }))}
            />
          </div>

          <div className="ct-export-summary">
            将导出 <strong>{plan.ids.length}</strong> 章 · {formatLabel}
            {plan.excluded.draft || plan.excluded.unchecked
              ? `（已排除 ${plan.excluded.draft} 章草稿、${plan.excluded.unchecked} 章未检查）`
              : ''}
          </div>
        </div>
      )}
    </Modal>
  );
}
