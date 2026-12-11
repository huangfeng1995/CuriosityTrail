import React, { useCallback, useEffect, useState } from 'react';
import {
  Tabs,
  Button,
  Card,
  message,
  Alert,
  Typography,
  Descriptions,
  Modal,
  Select,
  Spin,
} from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import api from '../api/client';
import { useAuth } from '../store/auth';
import { useIsMobile } from '../hooks/useMediaQuery';
import { useSearchParams } from 'react-router-dom';
import WorkInfoPanel from '../components/Sidebar/WorkInfoPanel';
import ProgressPanel from '../components/Sidebar/ProgressPanel';
import EmptyState from '../components/EmptyState';

const { Text } = Typography;

/**
 * 设置页收口后的三块：
 *   作品       —— 作者意图（书名/题材/简介/大纲/目标字数）与进度
 *   工作记录   —— agent 做了什么判断，可标记「这条判断不对」
 *   数据与备份 —— 记忆索引、整库备份
 *
 * 写作质量、写法标准、素材准备、灵感、长期记忆、范文锚点不再让作者调，
 * 分别由守门、编排、资料、灵感、记忆、编辑 agent 自动决定。
 */
export default function SettingsPage() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const initialTab = ['work', 'worklog', 'data'].includes(params.get('tab'))
    ? params.get('tab')
    : 'work';
  const workParam = params.get('work') || '';

  const items = [
    { key: 'work', label: '作品', children: <WorkConfig initialWorkId={workParam} /> },
    { key: 'worklog', label: '工作记录', children: <WorkLog initialWorkId={workParam} /> },
    { key: 'data', label: '数据与备份', children: <DataConfig isAdmin={user?.role === 'admin'} /> },
  ];

  return (
    <div style={{ maxWidth: 860, margin: '0 auto' }}>
      <Tabs defaultActiveKey={initialTab} items={items} />
    </div>
  );
}

/** 作品信息与进度：只保留作者意图类输入。 */
function WorkConfig({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .get('/works')
      .then((res) => {
        if (!alive) return;
        const list = res.data || [];
        setWorks(list);
        setWorkId((prev) =>
          prev && list.some((w) => w.id === prev) ? prev : list[0]?.id || ''
        );
      })
      .catch(() => message.error('作品列表加载失败'))
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (loading) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return (
      <EmptyState
        className="ct-empty-pad"
        text="还没有作品。先到作品列表新建一部，再回来配置它。"
      />
    );
  }

  return (
    <div className="ct-stack-lg">
      <div className="ct-toolbar">
        <span className="ct-toolbar-label">作品</span>
        <Select
          value={workId || undefined}
          onChange={setWorkId}
          style={{ minWidth: 220 }}
          placeholder="选择作品"
          options={works.map((w) => ({ value: w.id, label: w.title }))}
        />
        <span className="ct-field-hint">
          这里只放作者自己的意图；写法、质量、素材这些执行细节由 agent 自动处理。
        </span>
      </div>

      <Card size="small" title="作品信息">
        <div className="ct-field-hint" style={{ marginTop: 0, marginBottom: 12 }}>
          决定 AI 按什么方向写。例：目标字数填 20 万，分章和单章节奏会按 20 万来排。
        </div>
        <WorkInfoPanel workId={workId} onSaved={() => setRefreshToken((n) => n + 1)} />
      </Card>

      <Card size="small" title="进度">
        <ProgressPanel key={`${workId}-${refreshToken}`} workId={workId} />
      </Card>
    </div>
  );
}

const STAGE_LABELS = {
  plan: '编排',
  quality: '守门',
  materials: '备料',
  inspiration: '灵感',
  skeleton: '骨架',
};

const STEP_LABELS = {
  chapter_words_plan: '分章与单章字数',
  writing_policy: '写法口径',
  review_policy: '自审策略',
  self_review: '写后自审',
  auto_prepare: '开写前备料',
  dimension_pick: '灵感方向',
  auto_skeleton: '满意章节骨架',
};

function decisionSummary(decision) {
  if (!decision || typeof decision !== 'object') return '';
  const parts = [];
  if (decision.chapterWords) parts.push(`单章 ${decision.chapterWords} 字`);
  if (decision.maxRounds) parts.push(`${decision.maxRounds} 轮自审`);
  if (decision.strictness) parts.push(decision.strictness === 'strict' ? '严格' : '标准');
  if (decision.dialogueRatioMin) {
    parts.push(`对白 ${decision.dialogueRatioMin}%–${decision.dialogueRatioMax}%`);
  }
  if (decision.sceneTarget) parts.push(`约 ${decision.sceneTarget} 场`);
  if (decision.rounds !== undefined) parts.push(`改了 ${decision.rounds} 轮`);
  if (decision.unresolved !== undefined) parts.push(`${decision.unresolved} 处未解决`);
  if (Array.isArray(decision.actions) && decision.actions.length) {
    parts.push(decision.actions.join(' / '));
  }
  return parts.join(' · ');
}

/**
 * 工作记录：agent 的判断、依据和结果。
 *
 * 只读展示 + 一个「这条判断不对」的反馈。反馈只记录，不打断写作，
 * 也不立刻改历史判断；后续同类判断会由 agent 参考。
 */
function WorkLog({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loadingWorks, setLoadingWorks] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [disputing, setDisputing] = useState('');

  useEffect(() => {
    let alive = true;
    api
      .get('/works')
      .then((res) => {
        if (!alive) return;
        const list = res.data || [];
        setWorks(list);
        setWorkId((prev) =>
          prev && list.some((w) => w.id === prev) ? prev : list[0]?.id || ''
        );
      })
      .catch(() => message.error('作品列表加载失败'))
      .finally(() => {
        if (alive) setLoadingWorks(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const load = useCallback(async () => {
    if (!workId) {
      setRows([]);
      return;
    }
    setLoading(true);
    try {
      const res = await api.get('/decisions', { params: { workId, limit: 60 } });
      setRows(res.data?.decisions || []);
    } catch (e) {
      message.error('工作记录加载失败');
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    load();
  }, [load]);

  const dispute = (row) => {
    if (!row?.id || row.disputedAt || disputing) return;
    Modal.confirm({
      title: '这条判断不对？',
      content: '会记下你的反馈，后续同类判断 agent 会更保守；不会改已经写好的正文。',
      okText: '记下反馈',
      cancelText: '取消',
      onOk: async () => {
        setDisputing(row.id);
        try {
          const res = await api.post(`/decisions/${row.id}/dispute`, {});
          const updated = res.data?.decision;
          setRows((prev) =>
            prev.map((item) => (item.id === row.id ? { ...item, ...updated } : item))
          );
          message.success('已记下，后续同类判断会更保守');
        } catch (e) {
          message.error(e.response?.data?.error || '反馈没记下来');
          throw e;
        } finally {
          setDisputing('');
        }
      },
    });
  };

  if (loadingWorks) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return <EmptyState className="ct-empty-pad" text="还没有作品" />;
  }

  return (
    <div className="ct-stack-lg">
      <div className="ct-toolbar">
        <span className="ct-toolbar-label">作品</span>
        <Select
          value={workId || undefined}
          onChange={setWorkId}
          style={{ minWidth: 220 }}
          placeholder="选择作品"
          options={works.map((w) => ({ value: w.id, label: w.title }))}
        />
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
          刷新
        </Button>
      </div>

      <Card size="small" title="最近判断">
        <div className="ct-field-hint" style={{ marginTop: 0, marginBottom: 12 }}>
          这里记录 agent 在分章、写法、备料、自审时做了什么决定。觉得哪条不对，直接点「这条判断不对」。
        </div>
        {loading && !rows.length ? (
          <div className="ct-loading">
            <Spin />
          </div>
        ) : !rows.length ? (
          <div className="ct-field-hint">还没有判断记录。开始写一章后，这里会自动出现。</div>
        ) : (
          <div className="ct-list">
            {rows.map((row) => {
              const summary = decisionSummary(row.decision);
              return (
                <div
                  key={row.id}
                  className="ct-list-row"
                  style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}
                >
                  <div className="ct-list-title" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                    <span>{STAGE_LABELS[row.stage] || row.stage}</span>
                    <span className="ct-list-meta" style={{ marginTop: 0 }}>
                      {STEP_LABELS[row.step] || row.step}
                    </span>
                    <span className="ct-list-meta" style={{ marginTop: 0 }}>
                      {new Date(row.createdAt).toLocaleString('zh-CN')}
                    </span>
                  </div>
                  {row.reason ? <div className="ct-list-desc">{row.reason}</div> : null}
                  {summary ? (
                    <div className="ct-list-meta" style={{ marginTop: 0 }}>
                      {summary}
                    </div>
                  ) : null}
                  <div
                    className="ct-toolbar"
                    style={{ marginTop: 2, gap: 8, alignItems: 'center' }}
                  >
                    <span className="ct-list-meta" style={{ marginTop: 0 }}>
                      {row.actor} · {row.model || 'rule-based'}
                    </span>
                    {row.disputedAt ? (
                      <span className="ct-field-hint" style={{ marginTop: 0 }}>
                        已记下「这条判断不对」
                      </span>
                    ) : (
                      <Button
                        size="small"
                        type="link"
                        style={{ paddingLeft: 0 }}
                        loading={disputing === row.id}
                        onClick={() => dispute(row)}
                      >
                        这条判断不对
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

/** 数据与备份：记忆索引是数据控制，备份是管理员整库操作。 */
function DataConfig({ isAdmin }) {
  const isMobile = useIsMobile();
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [backups, setBackups] = useState([]);
  const [backupBusy, setBackupBusy] = useState(false);

  const loadMemory = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/memory/status');
      setStatus(res.data);
    } catch (e) {
      message.error('记忆状态获取失败');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadBackups = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const res = await api.get('/export/backups');
      setBackups(res.data || []);
    } catch (e) {
      // 备份列表拿不到不影响手动下载
    }
  }, [isAdmin]);

  useEffect(() => {
    loadMemory();
    loadBackups();
  }, [loadMemory, loadBackups]);

  const rebuild = async () => {
    setRebuilding(true);
    try {
      const res = await api.post('/memory/rebuild', { scope: 'mine' });
      message.success(`已安排重建 ${res.data.scheduled} 个来源，稍后自动完成`);
      loadMemory();
    } catch (e) {
      message.error(e.response?.data?.error || '重建失败');
    } finally {
      setRebuilding(false);
    }
  };

  const createBackup = async () => {
    setBackupBusy(true);
    try {
      const res = await api.post('/export/backups');
      message.success(`已生成备份：${res.data.name}`);
      loadBackups();
    } catch (e) {
      message.error(e.response?.data?.error || '备份失败');
    } finally {
      setBackupBusy(false);
    }
  };

  const stats = status?.stats || {};
  const running = status?.serviceRunning;

  return (
    <div className="ct-stack-lg">
      <Card size="small" title="长期记忆">
        <div className="ct-stack">
          <div className="ct-field-hint" style={{ marginTop: 0 }}>
            agent 会自动从章节、人物卡、设定卡和往期对话里找回与当前写作相关的内容，不需要作者开关。
            这里只做数据维护：看索引是否健康，必要时重建。
          </div>
          {status && !status.enabled ? (
            <Alert
              type="warning"
              showIcon
              message="记忆服务当前处于关闭状态"
              description="需要部署方在服务端启用后才能使用。"
            />
          ) : null}
          {status && status.enabled && !running ? (
            <Alert
              type="warning"
              showIcon
              message="记忆服务没有运行"
              description="AI 会照常工作，只是不会自动回忆前情。"
            />
          ) : null}
          {status && !status.indexConsistent ? (
            <Alert
              type="error"
              showIcon
              message="索引与当前记忆服务不一致"
              description={`${status.consistencyReason}。请点下面的「重建索引」。`}
            />
          ) : null}
          <Descriptions size="small" column={isMobile ? 1 : 2} bordered>
            <Descriptions.Item label="服务状态">
              {status ? (
                <Text type={running ? 'success' : 'danger'}>{running ? '运行中' : '未运行'}</Text>
              ) : (
                '—'
              )}
            </Descriptions.Item>
            <Descriptions.Item label="记忆来源数">{stats.works ?? 0} 部作品</Descriptions.Item>
            <Descriptions.Item label="已建索引">{stats.indexed ?? 0} 块</Descriptions.Item>
            <Descriptions.Item label="待处理">{stats.pending ?? 0} 块</Descriptions.Item>
            <Descriptions.Item label="失败">
              <Text type={stats.failed ? 'danger' : undefined}>{stats.failed ?? 0} 块</Text>
            </Descriptions.Item>
            <Descriptions.Item label="合计">{stats.total ?? 0} 块</Descriptions.Item>
          </Descriptions>
          <div className="ct-toolbar">
            <Button icon={<ReloadOutlined />} onClick={loadMemory} loading={loading}>
              刷新状态
            </Button>
            <Button type="primary" onClick={rebuild} loading={rebuilding} disabled={!running}>
              重建索引
            </Button>
          </div>
        </div>
      </Card>

      {isAdmin ? (
        <Card size="small" title="备份">
          <div className="ct-stack">
            <Alert
              type="info"
              showIcon
              message="服务器每天凌晨 3 点自动备份一次，保留最近 7 份。"
              description="备份包含全部稿件、素材库、人物卡与设定。也可以现在手动生成一份。"
            />
            <div className="ct-toolbar">
              <Button type="primary" loading={backupBusy} onClick={createBackup}>
                立即备份
              </Button>
              <Button href="/api/export/backup">下载完整备份</Button>
              <Button onClick={loadBackups}>刷新列表</Button>
            </div>
            {backups.length === 0 ? (
              <div className="ct-field-hint">还没有定时备份。点「立即备份」会马上生成一份。</div>
            ) : (
              <div className="ct-list">
                {backups.map((b) => (
                  <div key={b.name} className="ct-list-row">
                    <span className="ct-list-title">{b.name}</span>
                    <span className="ct-list-meta">
                      {new Date(b.mtime).toLocaleString('zh-CN')}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Card>
      ) : null}
    </div>
  );
}
