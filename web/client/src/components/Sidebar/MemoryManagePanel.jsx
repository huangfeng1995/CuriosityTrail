import React, { useEffect, useMemo, useState } from 'react';
import {
  Button,
  Checkbox,
  Empty,
  Input,
  Select,
  Modal,
  Spin,
  message,
  Tooltip,
} from 'antd';
import { DeleteOutlined, PlusOutlined, ClearOutlined } from '@ant-design/icons';
import api from '../../api/client';
import {
  summarizeDelete,
  mapError,
  filterSuggestible,
  defaultCheckedSuggestions,
} from './memoryList';

/**
 * 记忆管理面板。
 *
 * 长期记忆有两套账本，作者要分开看：
 *   - 台账（memories）：通用偏好与有来源的记忆，可删，删了落墓碑；
 *   - AI 自动记忆块（memory_chunks）：AI 真正召回的原文/事实块，看得到才能剔得掉。
 *
 * 「删除台账」会连带挡掉召回块里同一份内容：删掉的那条不会再进写手的记忆参考。
 * 但块本身不删，仍可在下面「AI 自动记忆」里看到（标为已剔除）并撤销。
 * 剔除是永久且可撤销的；删除台账不可撤销。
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

const TYPE_TEXT = {
  chapter: '章节',
  character: '人物卡',
  setting: '设定卡',
  conv_manual: '对话·手动记入',
  conv_fact: '对话·抽取事实',
  conv_raw: '对话·原文',
};

const CHUNK_PAGE = 50;

/** 统一错误提示：中文可读，并带稳定定位点给 E2E/人工核对。 */
function showError(err, fallback) {
  message.error(<span data-testid="memory-error">{mapError(err, fallback)}</span>);
}

/** 选中的块用 ref 四元组做 key：展示 id 不是稳定主键，不能拿来当身份。 */
function chunkKey(item) {
  const ref = (item && item.ref) || {};
  return [ref.sourceType, ref.sourceId, ref.chunkNo, ref.contentHash].join('|');
}

export default function MemoryManagePanel({ workId, chapters = [] }) {
  // ---- 台账 ----
  const [items, setItems] = useState([]);
  const [scope, setScope] = useState('');
  const [chapterFilter, setChapterFilter] = useState('');
  const [status, setStatus] = useState('');
  const [selected, setSelected] = useState([]);
  const [draft, setDraft] = useState('');
  const [draftScope, setDraftScope] = useState('general');
  const [loading, setLoading] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // ---- AI 自动记忆块 ----
  const [chunks, setChunks] = useState([]);
  const [chunkTotal, setChunkTotal] = useState(0);
  const [chunkOffset, setChunkOffset] = useState(0);
  const [chunkLoading, setChunkLoading] = useState(false);
  const [chunkError, setChunkError] = useState('');
  const [chunkSelected, setChunkSelected] = useState([]);
  const [showExcluded, setShowExcluded] = useState(false);
  const [excludeBusy, setExcludeBusy] = useState(false);

  // ---- AI 建议 ----
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [suggestChecked, setSuggestChecked] = useState([]);
  const [suggestBusy, setSuggestBusy] = useState(false);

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
      showError(e, '记忆加载失败');
    } finally {
      setLoading(false);
    }
  };

  const loadChunks = async (offset = 0) => {
    if (!workId) return;
    setChunkLoading(true);
    setChunkError('');
    try {
      const params = new URLSearchParams({
        workId,
        limit: String(CHUNK_PAGE),
        offset: String(offset),
      });
      if (showExcluded) params.set('includeExcluded', 'true');
      const res = await api.get(`/memories/chunks?${params.toString()}`);
      const rows = Array.isArray(res.data?.items) ? res.data.items : [];
      setChunks(rows);
      setChunkTotal(Number(res.data?.total || 0));
      setChunkOffset(offset);
      setChunkSelected((prev) => prev.filter((key) => rows.some((row) => chunkKey(row) === key)));
    } catch (e) {
      setChunks([]);
      setChunkTotal(0);
      setChunkError(mapError(e, 'AI 自动记忆加载失败'));
    } finally {
      setChunkLoading(false);
    }
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workId, scope, chapterFilter, status]);

  useEffect(() => {
    loadChunks(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workId, showExcluded]);

  const invalidCount = useMemo(
    () => items.filter((item) => item.status === 'invalid').length,
    [items]
  );

  const chunkGroups = useMemo(() => {
    const groups = new Map();
    for (const item of chunks) {
      const ref = item.ref || {};
      const key = `${ref.sourceType}:${ref.sourceId}`;
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          label: item.label || TYPE_TEXT[ref.sourceType] || '记忆块',
          items: [],
        });
      }
      groups.get(key).items.push(item);
    }
    return [...groups.values()];
  }, [chunks]);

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
      showError(e, '保存失败');
    }
  };

  const removeSelected = () => {
    if (!selected.length || deleting) return;
    const chosen = items.filter((item) => selected.includes(item.id));
    const summary = summarizeDelete(chosen);

    Modal.confirm({
      title: `删除选中的 ${selected.length} 条记忆？`,
      content: (
        <div>
          {summary.text && <p>{summary.text}</p>}
          <p className="ct-hint" style={{ margin: 0 }}>
            删除后同样的内容不会被 AI 重新抽取写回，也会同步从写手的记忆参考里移除。
          </p>
        </div>
      ),
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setDeleting(true);
        try {
          const res = await api.post('/memories/delete', { ids: selected });
          const missing = Number(res.data?.missing || 0);
          const blocked = Number(res.data?.blocked || 0);
          setSelected([]);
          if (missing > 0) {
            message.info(`有 ${missing} 条已不存在，已刷新列表`);
          } else {
            message.success(
              `已删除 ${res.data?.removed ?? chosen.length} 条` +
                (blocked ? `，并同步移出 ${blocked} 个记忆参考块` : '')
            );
          }
          await load();
          await loadChunks(chunkOffset);
        } catch (err) {
          // 失败保持选中，作者可以直接重试
          showError(err, '删除失败，请稍后重试');
        } finally {
          setDeleting(false);
        }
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
        try {
          const res = await api.post('/memories/cleanup-invalid', { workId });
          message.success(`已清理 ${res.data.removed} 条`);
          await load();
        } catch (err) {
          showError(err, '清理失败，请稍后重试');
        }
      },
    });
  };

  // ---- 块剔除 ----
  const toggleChunk = (key, checked) => {
    setChunkSelected((prev) =>
      checked ? [...prev, key] : prev.filter((item) => item !== key)
    );
  };

  const excludeSelectedChunks = () => {
    if (!chunkSelected.length || excludeBusy) return;
    const chosen = chunks.filter((item) => chunkSelected.includes(chunkKey(item)));
    const summary = summarizeDelete(chosen);

    Modal.confirm({
      title: `永久剔除选中的 ${chosen.length} 个记忆块？`,
      content: (
        <div>
          {summary.text && <p>{summary.text}</p>}
          <p className="ct-hint" style={{ margin: 0 }}>
            剔除后 AI 不再召回这些块，可撤销；相邻片段可能仍包含少量重叠文字。
          </p>
        </div>
      ),
      okText: '剔除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        setExcludeBusy(true);
        try {
          const res = await api.post('/memories/exclusions', {
            workId,
            items: chosen.map((item) => ({
              sourceType: item.ref.sourceType,
              sourceId: item.ref.sourceId,
              chunkNo: item.ref.chunkNo,
              contentHash: item.ref.contentHash,
              scope: 'chunk',
            })),
          });
          setChunkSelected([]);
          message.success(`已剔除 ${res.data?.excluded ?? chosen.length} 个记忆块`);
          await loadChunks(chunkOffset);
        } catch (err) {
          showError(err, '剔除失败，请稍后重试');
        } finally {
          setExcludeBusy(false);
        }
      },
    });
  };

  const undoExcludeChunk = async (item) => {
    if (!item.exclusionId) return;
    try {
      await api.delete(`/memories/exclusions/${item.exclusionId}`);
      message.success('已撤销剔除');
      await loadChunks(chunkOffset);
    } catch (err) {
      showError(err, '撤销失败，请稍后重试');
    }
  };

  // ---- AI 建议 ----
  const openSuggestions = async () => {
    if (suggestBusy) return;
    setSuggestBusy(true);
    try {
      const res = await api.post('/memories/suggest-cleanup', {
        workId,
        ...(chapterFilter ? { chapterId: chapterFilter } : {}),
      });
      setSuggestions(filterSuggestible(res.data));
      // 删除必须由作者确认：每次打开都从「一条不勾」开始。
      setSuggestChecked(defaultCheckedSuggestions());
      setSuggestOpen(true);
    } catch (err) {
      showError(err, '暂时找不出可清理的记忆，请稍后重试');
    } finally {
      setSuggestBusy(false);
    }
  };

  const confirmSuggestions = async () => {
    const checked = suggestions.filter((item) => suggestChecked.includes(item.id));
    if (!checked.length) {
      setSuggestOpen(false);
      return;
    }
    setSuggestBusy(true);
    try {
      const noteIds = checked.filter((item) => item.kind !== 'chunk').map((item) => item.id);
      const chunkRefs = checked
        .filter((item) => item.kind === 'chunk' && item.ref)
        .map((item) => ({ ...item.ref, scope: 'chunk' }));
      const skipped = checked.filter((item) => item.kind === 'chunk' && !item.ref);

      if (noteIds.length) await api.post('/memories/delete', { ids: noteIds });
      if (chunkRefs.length) {
        await api.post('/memories/exclusions', { workId, items: chunkRefs });
      }

      const done = checked.length - skipped.length;
      message.success(`已处理 ${done} 条建议`);
      if (skipped.length) {
        message.warning(
          `有 ${skipped.length} 个记忆块缺少定位信息，请在「AI 自动记忆」里手动剔除`
        );
      }
      setSuggestOpen(false);
      setSuggestions([]);
      setSuggestChecked(defaultCheckedSuggestions());
      await load();
      await loadChunks(chunkOffset);
    } catch (err) {
      showError(err, '删除失败，请稍后重试');
    } finally {
      setSuggestBusy(false);
    }
  };

  if (!workId) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先选一个作品" />;
  }

  const pageStart = chunkTotal ? chunkOffset + 1 : 0;
  const pageEnd = Math.min(chunkOffset + CHUNK_PAGE, chunkTotal);

  return (
    <div className="ct-panel">
      <section data-testid="memory-notes-list">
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
                data-testid="memory-delete-selected"
                icon={<DeleteOutlined />}
                disabled={!selected.length || deleting}
                loading={deleting}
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

        <p className="ct-hint ct-memory-notes-tip">
          删除台账会同步挡掉 AI 召回块里的同一份内容；块本身保留，可在下方「AI 自动记忆」查看或撤销。
        </p>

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
      </section>

      <section className="ct-memory-chunks" data-testid="memory-chunks-list">
        <div className="ct-memory-chunks-head">
          <span className="ct-memory-chunks-title">AI 自动记忆（本作品）</span>
          <span className="ct-hint" style={{ margin: 0 }}>
            共 {chunkTotal} 块
          </span>
        </div>
        <p className="ct-hint ct-memory-chunks-tip">
          这些是 AI 真正召回的原文与事实块。剔除 = 永久不再召回，可撤销。
        </p>

        <div className="ct-memory-toolbar">
          <Checkbox
            checked={showExcluded}
            onChange={(e) => setShowExcluded(e.target.checked)}
            aria-label="筛选已剔除的记忆块"
          >
            已剔除
          </Checkbox>
          <div className="ct-memory-toolbar-actions">
            <Button
              size="small"
              danger
              data-testid="memory-exclude-selected"
              disabled={!chunkSelected.length || excludeBusy}
              loading={excludeBusy}
              onClick={excludeSelectedChunks}
            >
              剔除选中{chunkSelected.length ? `（${chunkSelected.length}）` : ''}
            </Button>
            <Button
              size="small"
              data-testid="memory-suggest-open"
              loading={suggestBusy}
              onClick={openSuggestions}
            >
              帮我找出明显没用的
            </Button>
          </div>
        </div>

        {chunkLoading && (
          <div className="ct-memory-chunk-state">
            <Spin size="small" /> 正在加载…
          </div>
        )}

        {!chunkLoading && chunkError && (
          <div className="ct-memory-chunk-state" data-testid="memory-error">
            <span>{chunkError}</span>
            <Button size="small" type="link" onClick={() => loadChunks(chunkOffset)}>
              重试
            </Button>
          </div>
        )}

        {!chunkLoading && !chunkError && chunks.length === 0 && (
          <p className="ct-hint">
            {showExcluded
              ? '还没有被剔除的记忆块。'
              : '还没有 AI 自动记忆块。写作并开启长期记忆后，AI 抽取的原文与事实会出现在这里。'}
          </p>
        )}

        {!chunkLoading &&
          !chunkError &&
          chunkGroups.map((group) => (
            <div key={group.key} className="ct-memory-chunk-group">
              <div className="ct-memory-chunk-group-head">
                <span>{group.label}</span>
                <span className="ct-item-meta">
                  {TYPE_TEXT[(group.items[0].ref || {}).sourceType] || ''}
                </span>
              </div>
              {group.items.map((item) => {
                const key = chunkKey(item);
                return (
                  <div
                    key={key}
                    className={`ct-memory-chunk-item${item.orphan ? ' is-orphan' : ''}`}
                  >
                    <Checkbox
                      data-testid="memory-chunk-select"
                      checked={chunkSelected.includes(key)}
                      onChange={(e) => toggleChunk(key, e.target.checked)}
                      aria-label={`选择记忆块：${item.preview || item.label || key}`}
                    />
                    <div className="ct-memory-chunk-body">
                      <div className="ct-memory-chunk-preview">
                        {item.preview || '（无预览）'}
                      </div>
                      <div className="ct-item-tags">
                        {item.orphan && <span className="ct-badge is-bad">来源已删除</span>}
                        {item.excluded && (
                          <span className="ct-badge is-bad">已剔除</span>
                        )}
                        {item.excluded && item.exclusionId && (
                          <Button
                            size="small"
                            type="link"
                            data-testid="memory-chunk-undo"
                            style={{ paddingInline: 4 }}
                            onClick={() => undoExcludeChunk(item)}
                          >
                            撤销
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

        {chunkTotal > CHUNK_PAGE && (
          <div className="ct-memory-pager">
            <Button
              size="small"
              disabled={chunkOffset <= 0}
              onClick={() => loadChunks(Math.max(0, chunkOffset - CHUNK_PAGE))}
            >
              上一页
            </Button>
            <span className="ct-hint" style={{ margin: 0 }}>
              {pageStart}–{pageEnd} / {chunkTotal}
            </span>
            <Button
              size="small"
              disabled={chunkOffset + CHUNK_PAGE >= chunkTotal}
              onClick={() => loadChunks(chunkOffset + CHUNK_PAGE)}
            >
              下一页
            </Button>
          </div>
        )}
      </section>

      <Modal
        open={suggestOpen}
        title="帮我找出明显没用的"
        onCancel={() => setSuggestOpen(false)}
        footer={null}
        width={560}
      >
        <p className="ct-hint">
          以下只是建议，默认不勾选。勾选后点「确认删除」才会真正删除，取消不做任何事。
        </p>

        {suggestions.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂时没有明显没用的记忆" />
        ) : (
          <div className="ct-suggest-list">
            {suggestions.map((item) => (
              <div key={item.id} className="ct-suggest-item" data-testid="memory-suggest-item">
                <Checkbox
                  checked={suggestChecked.includes(item.id)}
                  onChange={(e) =>
                    setSuggestChecked((prev) =>
                      e.target.checked
                        ? [...prev, item.id]
                        : prev.filter((id) => id !== item.id)
                    )
                  }
                  aria-label={`选择建议：${item.text}`}
                >
                  <div>
                    <div className="ct-suggest-text">{item.text}</div>
                    <div className="ct-suggest-meta">
                      {item.kind === 'chunk'
                        ? '记忆块'
                        : SCOPE_TEXT[item.scope] || '记忆'}
                      {item.reason ? ` · ${item.reason}` : ''}
                      {item.confidence
                        ? ` · 置信度${item.confidence === 'high' ? '高' : '中'}`
                        : ''}
                    </div>
                  </div>
                </Checkbox>
              </div>
            ))}
          </div>
        )}

        <div className="ct-suggest-actions">
          <Button data-testid="memory-suggest-cancel" onClick={() => setSuggestOpen(false)}>
            取消
          </Button>
          <Button
            type="primary"
            danger
            data-testid="memory-suggest-confirm"
            disabled={!suggestChecked.length}
            loading={suggestBusy}
            onClick={confirmSuggestions}
          >
            确认删除{suggestChecked.length ? `（${suggestChecked.length}）` : ''}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
