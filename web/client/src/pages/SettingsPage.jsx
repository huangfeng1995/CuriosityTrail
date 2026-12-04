import React, { useCallback, useEffect, useState } from 'react';
import RoleMark from '../components/Assistant/RoleMark';
import {
  Tabs,
  Input,
  Button,
  Card,
  message,
  Space,
  Alert,
  Typography,
  Switch,
  Checkbox,
  Descriptions,
  Modal,
  Select,
  Spin,
  Empty,
} from 'antd';
import {
  SaveOutlined,
  UndoOutlined,
  ReloadOutlined,
} from '@ant-design/icons';
import api from '../api/client';
import { useAuth } from '../store/auth';
import { useIsMobile } from '../hooks/useMediaQuery';
import { useMemoryPref } from '../hooks/useMemoryPref';
import { useSearchParams } from 'react-router-dom';
import HistorySettings from '../components/Pipeline/HistorySettings';
import WorkInfoPanel from '../components/Sidebar/WorkInfoPanel';
import ProgressPanel from '../components/Sidebar/ProgressPanel';
import useInspirationPromptPrefs from '../hooks/useInspirationPromptPrefs';
import {
  DEFAULT_PREFS,
  MAX_PREFS_COUNT,
  MIN_PREFS_COUNT,
} from '../components/Sidebar/inspirationPromptModel';

const { Text, Paragraph } = Typography;
const PROMPT_COUNT_OPTIONS = Array.from(
  { length: MAX_PREFS_COUNT - MIN_PREFS_COUNT + 1 },
  (_, index) => {
    const count = MIN_PREFS_COUNT + index;
    return { value: count, label: `${count} 条` };
  }
);

/**
 * 设置页。
 *
 * 供应商配置、连接状态、模型/温度/深度思考这些参数都是部署期
 * 的运维细节，客户写作用不到，所以设置页里一个不留。
 * 留下的是客户真正需要的：作品信息与进度、调每个 AI 角色的提示词、
 * 长期记忆、历史悬疑模板、以及稿件的备份。
 */
export default function SettingsPage() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  const initialTab = ['prompts', 'inspiration', 'memory', 'history', 'anchor', 'work', 'backup'].includes(
    params.get('tab')
  )
    ? params.get('tab')
    : 'prompts';
  // 作品信息与进度、历史悬疑都按作品取数，`?work=` 让入口能直接落到当前作品
  const workParam = params.get('work') || '';

  const items = [
    { key: 'prompts', label: '角色提示词', children: <PromptConfig /> },
    { key: 'inspiration', label: '灵感提示', children: <InspirationPromptConfig /> },
    { key: 'memory', label: '长期记忆', children: <MemoryConfig /> },
    { key: 'work', label: '作品', children: <WorkConfig initialWorkId={workParam} /> },
    {
      key: 'history',
      label: '历史悬疑',
      children: <HistorySettings initialWorkId={workParam} />,
    },
    { key: 'anchor', label: '范文锚点', children: <AnchorConfig /> },
  ];
  // 备份是整库级别的：下载包里是所有人的稿子，只有管理员能看这个入口
  if (user?.role === 'admin') {
    items.push({ key: 'backup', label: '备份', children: <BackupConfig /> });
  }

  return (
    <div style={{ maxWidth: 860, margin: '0 auto' }}>
      <Tabs defaultActiveKey={initialTab} items={items} />
    </div>
  );
}

/**
 * 设置页里的「作品」分区。
 *
 * 作品信息（书名/题材/简介/大纲/目标字数/模板）和进度都在这里：
 * 都是「配置一次」或「偶尔回看」的东西，不该常驻在写作页左栏。
 */
function WorkConfig({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  // 保存作品信息后递增：目标字数改了，下面的完成度要立刻跟着变
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .get('/works')
      .then((res) => {
        if (!alive) return;
        const list = res.data || [];
        setWorks(list);
        // ?work= 指定的作品不存在（被删了）就退回第一部，不把作者卡在空列表上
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
      <Empty
        image={Empty.PRESENTED_IMAGE_SIMPLE}
        description="还没有作品。先到作品列表新建一部，再回来配置它。"
      />
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>作品</span>
        <Select
          value={workId || undefined}
          onChange={setWorkId}
          style={{ minWidth: 220 }}
          placeholder="选择作品"
          options={works.map((w) => ({ value: w.id, label: w.title }))}
        />
        <span className="ct-hint" style={{ margin: 0 }}>
          作品信息与进度都是配置一次、偶尔回看的东西，所以放在设置里。
        </span>
      </div>

      <Card size="small" title="作品信息">
        <WorkInfoPanel
          workId={workId}
          onSaved={() => setRefreshToken((n) => n + 1)}
        />
      </Card>

      <Card size="small" title="进度">
        <ProgressPanel key={`${workId}-${refreshToken}`} workId={workId} />
      </Card>
    </div>
  );
}

/**
 * 长期记忆设置。
 *
 * 作者在这里能做的只有三件事：开不开、看看索引建得怎么样、重建。
 * 模型名、维度这些是部署期的事，不摆给作者看。
 */
function MemoryConfig() {
  const [enabled, setEnabled] = useMemoryPref();
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);

  const load = useCallback(async () => {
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

  useEffect(() => {
    load();
  }, [load]);

  const rebuild = async () => {
    setRebuilding(true);
    try {
      const res = await api.post('/memory/rebuild', { scope: 'mine' });
      message.success(`已安排重建 ${res.data.scheduled} 个来源，稍后自动完成`);
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '重建失败');
    } finally {
      setRebuilding(false);
    }
  };

  const stats = status?.stats || {};
  const running = status?.serviceRunning;

  return (
    <Card size="small" title="长期记忆">
      <Paragraph type="secondary" style={{ fontSize: 13 }}>
        长期记忆会自动从你的章节、人物卡、设定卡和往期对话里翻出与当前写作相关的内容，
        一起交给 AI。它记的是「这部作品自己的历史」，素材库不在其中。
      </Paragraph>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '10px 0',
          borderTop: '1px solid var(--border-faint)',
          borderBottom: '1px solid var(--border-faint)',
          marginBottom: 16,
        }}
      >
        <div>
          <div style={{ fontSize: 14 }}>在对话中使用长期记忆</div>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
            关掉后 AI 不再自动回忆前情。
          </div>
        </div>
        <Switch checked={enabled} onChange={setEnabled} />
      </div>

      {status && !status.enabled && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="记忆服务当前处于关闭状态"
          description="需要部署方在服务端启用后才能使用。"
        />
      )}

      {status && !running && status.enabled && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="记忆服务没有运行"
          description="AI 会照常工作，只是不会自动回忆前情。"
        />
      )}

      {status && !status.indexConsistent && (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 16 }}
          message="索引与当前记忆服务不一致"
          description={`${status.consistencyReason}。请点下面的「重建索引」。`}
        />
      )}

      <Descriptions size="small" column={2} bordered style={{ marginBottom: 16 }}>
        <Descriptions.Item label="服务状态">
          {status ? (
            <Text type={running ? 'success' : 'danger'}>
              {running ? '运行中' : '未运行'}
            </Text>
          ) : (
            '—'
          )}
        </Descriptions.Item>
        <Descriptions.Item label="记忆来源数">{stats.works ?? 0} 部作品</Descriptions.Item>
        <Descriptions.Item label="已建索引">
          {stats.indexed ?? 0} 块
        </Descriptions.Item>
        <Descriptions.Item label="待处理">
          {stats.pending ?? 0} 块
        </Descriptions.Item>
        <Descriptions.Item label="失败">
          <Text type={stats.failed ? 'danger' : undefined}>{stats.failed ?? 0} 块</Text>
        </Descriptions.Item>
        <Descriptions.Item label="合计">{stats.total ?? 0} 块</Descriptions.Item>
      </Descriptions>

      <Space wrap>
        <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>
          刷新状态
        </Button>
        <Button type="primary" onClick={rebuild} loading={rebuilding} disabled={!running}>
          重建索引
        </Button>
      </Space>

      <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12 }}>
        重建只动索引，不改你的稿子。章节、人物、设定改动后会自动增量更新，
        一般不需要手动重建。
      </Paragraph>
    </Card>
  );
}

/**
 * 范文编排锚点开关。
 *
 * 这里只做三件事：开、关、看来源。锚点内容由服务端内置一份，
 * 作者不编辑、不上传——它只是「好的编排长什么样」的参照。
 * 开启前必须确认一次，撤回时服务端会清空内容。
 */
function AnchorConfig() {
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/anchor');
      setStatus(res.data);
    } catch (e) {
      message.error('锚点状态获取失败');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const enable = () => {
    Modal.confirm({
      title: '启用范文编排锚点？',
      content:
        '会把一段精选的范文编排示范注入写手上下文，紧挨节拍表。它只参照编排方式，不照抄句子。可以随时撤回，撤回后内容会被清空。',
      okText: '确认启用',
      cancelText: '取消',
      onOk: async () => {
        setBusy(true);
        try {
          const res = await api.post('/anchor', { confirmed: true });
          setStatus(res.data);
          message.success('已启用');
        } catch (e) {
          message.error(e.response?.data?.error || '启用失败');
          throw e;
        } finally {
          setBusy(false);
        }
      },
    });
  };

  const withdraw = async () => {
    setBusy(true);
    try {
      const res = await api.delete('/anchor');
      setStatus(res.data);
      message.success('已撤回，锚点内容已清空');
    } catch (e) {
      message.error(e.response?.data?.error || '撤回失败');
    } finally {
      setBusy(false);
    }
  };

  const onToggle = (checked) => {
    if (checked) enable();
    else withdraw();
  };

  return (
    <Card size="small" title="范文编排锚点">
      <Paragraph type="secondary" style={{ fontSize: 13 }}>
        从基线范文里按节拍挑出的编排示范。它示范「怎么编排」——目标如何受阻、
        变量怎么变、章末怎么留钩子——不是给模型抄的句子。默认关闭。
      </Paragraph>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '10px 0',
          borderTop: '1px solid var(--border-faint)',
          borderBottom: '1px solid var(--border-faint)',
          marginBottom: 16,
        }}
      >
        <div>
          <div style={{ fontSize: 14 }}>注入范文锚点</div>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
            开启需要确认一次；撤回后锚点内容会被清空，不能静默残留。
          </div>
        </div>
        <Switch checked={Boolean(status?.enabled)} loading={busy} onChange={onToggle} />
      </div>

      {status?.enabled ? (
        <Descriptions size="small" column={2} bordered>
          <Descriptions.Item label="来源">
            {status.source?.file || '—'}
          </Descriptions.Item>
          <Descriptions.Item label="范文篇幅">
            {status.source
              ? `${status.source.paragraphs} 段 / ${status.source.chars} 字 / ${status.source.beats} 拍`
              : '—'}
          </Descriptions.Item>
          <Descriptions.Item label="锚点字数">
            {status.chars} / {status.maxChars}
          </Descriptions.Item>
          <Descriptions.Item label="确认时间">
            {status.confirmedAt
              ? new Date(status.confirmedAt).toLocaleString('zh-CN')
              : '—'}
          </Descriptions.Item>
        </Descriptions>
      ) : status?.withdrawnAt ? (
        <Alert
          type="info"
          showIcon
          message={`上次撤回：${new Date(status.withdrawnAt).toLocaleString('zh-CN')}`}
          description="锚点内容已清空，当前不会注入写手。"
        />
      ) : (
        <Alert
          type="warning"
          showIcon
          message="尚未启用"
          description="默认不注入。开启并确认后才会把锚点交给写手。"
        />
      )}
    </Card>
  );
}

/**
 * 角色提示词编辑。
 *
 * 客户可以按自己的喜好微调每个 AI 角色的默认提示词（写手、编辑、
 * 审稿人、灵感师、资料员）。模型、温度、深度思考这些参数不暴露，
 * 由服务端统一配置。
 */
function PromptConfig() {
  const [roles, setRoles] = useState([]);
  const [activeKey, setActiveKey] = useState('writer');
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  // 把某个角色的当前提示词搬进编辑区
  const fill = (role) => {
    if (!role) return;
    setDraft(role.systemPrompt);
  };

  const load = async () => {
    try {
      const res = await api.get('/ai/roles');
      setRoles(res.data);
      fill(res.data.find((r) => r.key === activeKey));
    } catch (e) {
      message.error('角色加载失败');
    }
  };

  useEffect(() => {
    load();
  }, []);

  const select = (key) => {
    setActiveKey(key);
    fill(roles.find((r) => r.key === key));
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.post(`/ai/prompts/${activeKey}`, {
        systemPrompt: draft,
      });
      message.success('已保存');
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const restore = async () => {
    try {
      await api.delete(`/ai/prompts/${activeKey}`);
      message.success('已恢复默认');
      load();
    } catch (e) {
      message.error('恢复失败');
    }
  };

  const active = roles.find((r) => r.key === activeKey);

  return (
    <Card size="small">
      <div className="ct-role-picker">
        {roles.map((r) => (
          <button
            key={r.key}
            type="button"
            className={`ct-role-pick${r.key === activeKey ? ' is-active' : ''}`}
            onClick={() => select(r.key)}
          >
            <span className="ct-role-pick-icon" aria-hidden="true">
              <RoleMark roleKey={r.key} size={15} />
            </span>
            <span className="ct-role-pick-name">{r.name}</span>
            {r.overridden ? <span className="ct-role-pick-dot" title="已自定义" /> : null}
          </button>
        ))}
      </div>

      {active && (
        <Paragraph type="secondary" style={{ fontSize: 13 }}>
          {active.description}
        </Paragraph>
      )}

      <Input.TextArea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        rows={20}
        style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5, lineHeight: 1.7 }}
      />

      <Space style={{ marginTop: 12 }}>
        <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={save}>
          保存
        </Button>
        <Button icon={<UndoOutlined />} onClick={restore}>
          恢复默认
        </Button>
      </Space>
    </Card>
  );
}

/**
 * 灵感方向配置。
 *
 * 写作页只留一个提示块，维度和自动生成这些「配置一次」的东西放这里。
 * 偏好存在 localStorage，与长期记忆开关一致。
 */
function InspirationPromptConfig() {
  const { prefs, save, reset } = useInspirationPromptPrefs();
  const [options, setOptions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState(prefs);

  useEffect(() => {
    setDraft(prefs);
  }, [prefs]);

  useEffect(() => {
    let alive = true;
    api
      .get('/inspirations/suggestions/options')
      .then((res) => {
        if (alive) setOptions(res.data?.dimensions || []);
      })
      .catch(() => {
        message.error('灵感维度加载失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const allKeys = options.map((dimension) => dimension.key);
  const checked = draft.dimensions || allKeys;

  const toggleDimensions = (next) => {
    if (!next.length) {
      message.warning('至少保留一个维度');
      return;
    }
    setDraft((prev) => ({ ...prev, dimensions: next }));
  };

  const onSave = () => {
    const dimensions = (draft.dimensions || allKeys).filter(
      (key) => !allKeys.length || allKeys.includes(key)
    );
    if (!dimensions.length) {
      message.warning('至少保留一个维度');
      return;
    }
    save({ ...draft, dimensions });
    message.success('已保存');
  };

  const onReset = () => {
    const next = { ...DEFAULT_PREFS };
    setDraft(next);
    reset();
    message.success('已恢复默认');
  };

  return (
    <Card size="small">
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <div>
          <Paragraph type="secondary" style={{ fontSize: 13, marginBottom: 10 }}>
            写作页「灵感」面板顶部的方向提示。关掉后只保留原来的灵感列表与脑图。
          </Paragraph>
          <Space>
            <Switch
              checked={draft.enabled}
              onChange={(enabled) => setDraft((prev) => ({ ...prev, enabled }))}
            />
            <Text>在灵感面板显示方向提示</Text>
          </Space>
        </div>

        <div>
          <Text strong>启用维度</Text>
          {loading ? (
            <div className="ct-loading">
              <Spin />
            </div>
          ) : (
            <div style={{ marginTop: 8 }}>
              <Checkbox.Group
                value={checked}
                onChange={toggleDimensions}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
                  gap: 10,
                }}
              >
                {options.map((dimension) => (
                  <Checkbox key={dimension.key} value={dimension.key}>
                    <span>{dimension.label}</span>
                    <span
                      style={{
                        display: 'block',
                        color: 'var(--text-tertiary)',
                        fontSize: 12,
                        lineHeight: 1.5,
                      }}
                    >
                      {dimension.description}
                    </span>
                  </Checkbox>
                ))}
              </Checkbox.Group>
            </div>
          )}
        </div>

        <div>
          <Text strong>每次最多给几条</Text>
          <div style={{ marginTop: 8 }}>
            <Select
              value={draft.count}
              onChange={(count) => setDraft((prev) => ({ ...prev, count }))}
              style={{ width: 120 }}
              options={PROMPT_COUNT_OPTIONS}
            />
          </div>
          <Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
            是所有维度合计，宁可少而准。
          </Paragraph>
        </div>

        <div>
          <Space>
            <Switch
              checked={draft.auto}
              onChange={(auto) => setDraft((prev) => ({ ...prev, auto }))}
            />
            <Text>打开灵感面板时自动生成一组</Text>
          </Space>
        </div>

        <Space>
          <Button
            type="primary"
            icon={<SaveOutlined />}
            onClick={onSave}
            disabled={loading}
          >
            保存
          </Button>
          <Button icon={<UndoOutlined />} onClick={onReset}>
            恢复默认
          </Button>
        </Space>
      </Space>
    </Card>
  );
}

function BackupConfig() {
  const isMobile = useIsMobile();
  const [backups, setBackups] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      const res = await api.get('/export/backups');
      setBackups(res.data || []);
    } catch (e) {
      // 备份列表拿不到不影响手动下载
    }
  };

  useEffect(() => {
    load();
  }, []);

  const createNow = async () => {
    setBusy(true);
    try {
      const res = await api.post('/export/backups');
      message.success(`已生成备份：${res.data.name}`);
      load();
    } catch (e) {
      message.error(e.response?.data?.error || '备份失败');
    } finally {
      setBusy(false);
    }
  };

  const formatSize = (bytes) => {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let i = 0;
    while (value >= 1024 && i < units.length - 1) {
      value /= 1024;
      i += 1;
    }
    return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  };

  return (
    <Card size="small" title="备份">
      <Alert
        type="info"
        showIcon
        style={{ marginBottom: 16 }}
        message="服务器每天凌晨 3 点自动备份一次，保留最近 7 份。"
        description="备份包含全部稿件、素材库、人物卡与设定。也可以现在手动生成一份，或直接下载完整备份到本地。"
      />

      <Space wrap style={{ marginBottom: 16 }}>
        <Button type="primary" loading={busy} onClick={createNow}>
          立即备份
        </Button>
        <Button href="/api/export/backup">下载完整备份</Button>
        <Button onClick={load}>刷新列表</Button>
      </Space>

      {backups.length === 0 ? (
        <Paragraph type="secondary" style={{ fontSize: 13 }}>
          还没有定时备份。点「立即备份」会马上生成一份。
        </Paragraph>
      ) : (
        <div style={{ fontSize: 13 }}>
          {backups.map((b) => (
            <div
              key={b.name}
              style={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
                padding: '5px 0',
                borderBottom: '1px solid var(--border-faint)',
              }}
            >
              <Text style={{ flex: 1, minWidth: 0, wordBreak: 'break-all' }}>{b.name}</Text>
              <Text type="secondary" style={{ fontSize: 12 }}>
                {formatSize(b.size)}
              </Text>
              <Text
                type="secondary"
                style={{ fontSize: 12, width: isMobile ? '100%' : 160, textAlign: 'right' }}
              >
                {new Date(b.mtime).toLocaleString('zh-CN')}
              </Text>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}
