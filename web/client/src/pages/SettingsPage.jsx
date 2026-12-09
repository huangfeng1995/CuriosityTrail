import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  InputNumber,
  Descriptions,
  Modal,
  Select,
  Radio,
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
import { useSearchParams, useNavigate } from 'react-router-dom';
import HistorySettings from '../components/Pipeline/HistorySettings';
import WorkInfoPanel from '../components/Sidebar/WorkInfoPanel';
import ProgressPanel from '../components/Sidebar/ProgressPanel';
import useInspirationPromptPrefs from '../hooks/useInspirationPromptPrefs';
import {
  DEFAULT_PREFS,
  MAX_PREFS_COUNT,
  MIN_PREFS_COUNT,
} from '../components/Sidebar/inspirationPromptModel';
import {
  buildReadinessView,
  prepareReceipt,
  FILL_FIELD_LABELS,
  FILL_TARGET_LABELS,
} from '../components/Editor/materialsReadinessView';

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
  const initialTab = [
    'prompts',
    'inspiration',
    'memory',
    'history',
    'quality',
    'writing',
    'materials',
    'anchor',
    'work',
    'backup',
  ].includes(params.get('tab'))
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
    {
      key: 'quality',
      label: '写作质量',
      children: <QualityConfig initialWorkId={workParam} />,
    },
    {
      key: 'writing',
      label: '写法',
      children: <WritingConfig initialWorkId={workParam} />,
    },
    {
      key: 'materials',
      label: '素材准备',
      children: (
        <MaterialsPrep initialWorkId={workParam} initialChapterId={params.get('chapter') || ''} />
      ),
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

/** 十二条质量规则的说明，给作者看「这条到底在管什么」。 */
const QUALITY_RULE_HINTS = {
  singleEvent: '一章只推进一件事：目标、阻碍、结果串成一条线，不插无关支线。',
  beatDelta: '每场戏结束时，人物的处境或关系要比开场时有所变化。',
  infoEscalation: '读者知道的信息要一步步增加，不要一次把底牌全亮出来。',
  evidenceCarry: '关键真相用一件物证或旁人的反应来证明，不靠人物自己说。',
  emotionAction: '写情绪时落到手上的动作或身边的物件，不直接报心情。',
  dialogueDelta: '每一轮对话都要改变点什么，不要互相确认已经知道的信息。',
  concreteness: '用具体的名词、数字和细节撑起世界感，少用笼统的形容。',
  chapterHook: '章末留一个读者想知道答案的具体问题，而不是空泛的悬念。',
  setupPayoff: '埋下的伏笔要在合理篇幅内用上，不要只埋不收。',
  factContinuity: '同一件道具、同一个人物，前面交出去了后面就不能还拿在手里。',
  quantityDate: '同一件事的人数、马匹、日期前后要一致，不能前文四十人后文四十七人。',
  factAnchor: '正文不能和你已确认的史实设定打架；没确认的草稿不参与检查。',
};

const QUALITY_STRICTNESS_OPTIONS = [
  { value: 'loose', label: '宽松' },
  { value: 'standard', label: '标准' },
  { value: 'strict', label: '严格' },
];

/**
 * 写作质量自审设置。
 *
 * 这里只决定「写完要不要审、怎么审」，不显示判定结果。
 * 参数按作品保存，没配置过的作品一律按默认值工作。
 */
function QualityConfig({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loadingWorks, setLoadingWorks] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [payload, setPayload] = useState(null);
  const [config, setConfig] = useState(null);
  const [savedConfig, setSavedConfig] = useState(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [saving, setSaving] = useState(false);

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

  useEffect(() => {
    if (!workId) return undefined;
    let alive = true;
    setLoadingConfig(true);
    api
      .get(`/works/${workId}/quality-config`)
      .then((res) => {
        if (!alive) return;
        setPayload(res.data);
        setConfig(res.data?.config || null);
        setSavedConfig(res.data?.config || null);
      })
      .catch(() => message.error('质量设置加载失败'))
      .finally(() => {
        if (alive) setLoadingConfig(false);
      });
    return () => {
      alive = false;
    };
  }, [workId]);

  const isDirty =
    Boolean(config) &&
    Boolean(savedConfig) &&
    JSON.stringify(config) !== JSON.stringify(savedConfig);

  const update = (patch) => {
    setConfig((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const updateRule = (id, checked) => {
    setConfig((prev) =>
      prev ? { ...prev, rules: { ...prev.rules, [id]: checked } } : prev
    );
  };

  const save = async () => {
    if (!config || !workId) return;
    setSaving(true);
    try {
      const res = await api.put(`/works/${workId}/quality-config`, config);
      setPayload(res.data);
      setConfig(res.data?.config || null);
      setSavedConfig(res.data?.config || null);
      message.success('已保存');
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  if (loadingWorks) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有作品" />;
  }

  const ruleLabels = payload?.ruleLabels || {};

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
          这些设置只对选中的作品生效，换一部作品可以单独调整。
        </span>
      </div>

      <Card size="small" title="写作质量">
        {loadingConfig || !config ? (
          <div className="ct-loading">
            <Spin />
          </div>
        ) : (
          <Space direction="vertical" size={20} style={{ width: '100%' }}>
            <div>
              <Space>
                <Switch
                  checked={config.enabled}
                  onChange={(enabled) => update({ enabled })}
                />
                <Text>写完自动自审并修改</Text>
              </Space>
              <Paragraph
                type="secondary"
                style={{ fontSize: 12, marginTop: 6, marginBottom: 0 }}
              >
                默认开启。开启后，AI 写完会先按下面的标准检查一遍，再把稿子交给你；
                不想要可以随时关掉。
              </Paragraph>
            </div>

            <div>
              <div style={{ fontSize: 14, marginBottom: 8 }}>最多改几轮</div>
              <Select
                value={config.maxRounds}
                onChange={(maxRounds) => update({ maxRounds })}
                style={{ width: 120 }}
                options={[1, 2, 3].map((n) => ({ value: n, label: `${n} 轮` }))}
              />
            </div>

            <div>
              <div style={{ fontSize: 14, marginBottom: 8 }}>判定严格度</div>
              <Radio.Group
                value={config.strictness}
                onChange={(e) => update({ strictness: e.target.value })}
                options={QUALITY_STRICTNESS_OPTIONS}
                optionType="button"
              />
            </div>

            <div>
              <Space>
                <Switch
                  checked={Boolean(config.quantityDateMustFix)}
                  onChange={(quantityDateMustFix) => update({ quantityDateMustFix })}
                />
                <Text>数量和日期对不上也必须改</Text>
              </Space>
              <Paragraph
                type="secondary"
                style={{ fontSize: 12, marginTop: 6, marginBottom: 0 }}
              >
                默认只提醒不改：AI 判不准两个数字说的是不是同一件事，硬改容易把你的数字改错。
              </Paragraph>
            </div>

            <div>
              <div style={{ fontSize: 14, marginBottom: 8 }}>检查哪些问题</div>
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                {Object.keys(ruleLabels).map((id) => (
                  <div
                    key={id}
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      justifyContent: 'space-between',
                      gap: 16,
                      paddingBottom: 10,
                      borderBottom: '1px solid var(--border-faint)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13.5 }}>{ruleLabels[id]}</div>
                      <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
                        {QUALITY_RULE_HINTS[id]}
                      </div>
                    </div>
                    <Switch
                      checked={Boolean(config.rules?.[id])}
                      onChange={(checked) => updateRule(id, checked)}
                    />
                  </div>
                ))}
              </Space>
            </div>

            <div>
              <Space>
                <Switch
                  checked={config.allowEditUserText}
                  onChange={(allowEditUserText) => update({ allowEditUserText })}
                />
                <Text>允许修改我自己写的段落</Text>
              </Space>
              <Paragraph
                type="secondary"
                style={{ fontSize: 12, marginTop: 6, marginBottom: 0 }}
              >
                关闭时只改本次 AI 新写的段落。
              </Paragraph>
            </div>

            <div>
              <Space>
                <Switch
                  checked={config.deliverOnFail}
                  onChange={(deliverOnFail) => update({ deliverOnFail })}
                />
                <Text>改不到合格也照常交付</Text>
              </Space>
              <Paragraph
                type="secondary"
                style={{ fontSize: 12, marginTop: 6, marginBottom: 0 }}
              >
                关闭时会拦住不给正文。
              </Paragraph>
            </div>

            <Space>
              <Button
                type="primary"
                icon={<SaveOutlined />}
                onClick={save}
                loading={saving}
                disabled={!isDirty}
              >
                保存
              </Button>
            </Space>
          </Space>
        )}
      </Card>

      {workId ? <QualityTrendPanel workId={workId} /> : null}
    </div>
  );
}

/**
 * 质量趋势与「别再报」偏好。
 *
 * 数据全部来自已经发生的自审：通过率按「整章一次过」算，
 * 高频问题只数还没改好的；样本只有一两次时如实标次数，不冒充趋势。
 * 这里也是撤回免报的唯一入口：作者点「别再报」之后随时可以反悔。
 */
function QualityTrendPanel({ workId }) {
  const [trends, setTrends] = useState(null);
  const [loading, setLoading] = useState(true);
  const [revoking, setRevoking] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await api.get('/quality/trends', { params: { workId } });
      setTrends(res.data);
    } catch (e) {
      // 趋势是辅助信息：加载失败不打扰作者调质量设置。
      setTrends(null);
    } finally {
      setLoading(false);
    }
  }, [workId]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  const revoke = async (id) => {
    if (!id || revoking) return;
    setRevoking(id);
    try {
      await api.post('/quality/feedback/revoke', { id });
      message.success('已恢复：这类意见以后会照常报告');
      await load();
    } catch (e) {
      message.error(e.response?.data?.error || '撤回失败');
    } finally {
      setRevoking('');
    }
  };

  if (loading) {
    return (
      <Card size="small" title="质量趋势">
        <div className="ct-loading">
          <Spin />
        </div>
      </Card>
    );
  }

  if (!trends) return null;

  const recent = trends.recent || [];
  const mutedRules = trends.feedback?.mutedRules || [];
  const mutedFindingItems = trends.feedback?.mutedFindingItems || [];
  const sample = Number(trends.sampleSize) || 0;

  return (
    <Card size="small" title="质量趋势">
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {trends.totalRuns > 0 ? (
          <>
            <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap' }}>
              <div>
                <div style={{ fontSize: 26, lineHeight: 1.2 }}>
                  {trends.passRate}%
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                  一次通过率（最近 {sample} 次；免报越多越容易通过）
                </div>
              </div>
              <div>
                <div style={{ fontSize: 26, lineHeight: 1.2 }}>{trends.totalRuns}</div>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>累计自审次数</div>
              </div>
              <div>
                <div style={{ fontSize: 26, lineHeight: 1.2 }}>
                  {trends.feedback?.useful || 0}
                </div>
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                  你标记「说得对」的意见
                </div>
              </div>
            </div>

            {trends.topRules?.length ? (
              <div>
                <div style={{ fontSize: 13.5, marginBottom: 8 }}>最常卡住的问题</div>
                {trends.topRules.map((rule) => (
                  <div
                    key={rule.ruleId}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: 12,
                      padding: '5px 0',
                      fontSize: 12.5,
                      borderBottom: '1px solid var(--border-faint)',
                    }}
                  >
                    <span>{rule.ruleName}</span>
                    <span style={{ color: 'var(--text-tertiary)', whiteSpace: 'nowrap' }}>
                      {rule.count} 处 · 涉及 {rule.chapterCount} 章
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
                最近没有反复卡住的未解决问题。
              </Paragraph>
            )}

            <div>
              <div style={{ fontSize: 13.5, marginBottom: 8 }}>最近各章</div>
              {recent.slice(-10).reverse().map((run) => (
                <div
                  key={run.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: '5px 0',
                    fontSize: 12.5,
                    borderBottom: '1px solid var(--border-faint)',
                  }}
                >
                  <span
                    style={{
                      color: run.passed ? 'var(--bamboo)' : 'var(--cinnabar)',
                      minWidth: 52,
                    }}
                  >
                    {run.passed ? '通过' : '未过'}
                  </span>
                  <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    第 {run.chapterSeq || '?'} 章{run.chapterTitle ? `《${run.chapterTitle}》` : ''}
                  </span>
                  <span style={{ color: 'var(--text-tertiary)', whiteSpace: 'nowrap' }}>
                    {run.unresolved ? `${run.unresolved} 处未解决` : '无未解决'}
                    {run.fixed ? ` · 已改 ${run.fixed}` : ''}
                  </span>
                </div>
              ))}
            </div>
          </>
        ) : (
          <Paragraph type="secondary" style={{ fontSize: 12.5, margin: 0 }}>
            {trends.note}
          </Paragraph>
        )}

        <div>
          <div style={{ fontSize: 13.5, marginBottom: 6 }}>不再报告的问题</div>
          {mutedRules.length || mutedFindingItems.length ? (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              {mutedRules.map((rule) => (
                <div
                  key={rule.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    fontSize: 12.5,
                  }}
                >
                  <span>{rule.ruleName}：这一类暂时都不报</span>
                  <Button
                    size="small"
                    type="link"
                    loading={revoking === rule.id}
                    onClick={() => revoke(rule.id)}
                  >
                    恢复报告
                  </Button>
                </div>
              ))}
              {mutedFindingItems.map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    fontSize: 12.5,
                  }}
                >
                  <span style={{ minWidth: 0 }}>
                    {item.ruleName}
                    {item.evidence ? `：“${String(item.evidence).slice(0, 40)}”` : '：这一条'}
                  </span>
                  <Button
                    size="small"
                    type="link"
                    style={{ whiteSpace: 'nowrap' }}
                    loading={revoking === item.id}
                    onClick={() => revoke(item.id)}
                  >
                    恢复这条
                  </Button>
                </div>
              ))}
            </Space>
          ) : (
            <Paragraph type="secondary" style={{ fontSize: 12, margin: 0 }}>
              还没有免报的问题。在自检意见下点「别再报」，可以只免报一条，也可以整类免报；
              随时可以在这里恢复。
            </Paragraph>
          )}
        </div>
      </Space>
    </Card>
  );
}

/** 写法字段分组：顺序与标题只影响展示，字段本身由后端下发。 */
const WRITING_GROUPS = [
  { id: 'length', title: '篇幅' },
  { id: 'paragraph', title: '段落节奏' },
  { id: 'dialogue', title: '对白' },
  { id: 'texture', title: '文字质感' },
];

/**
 * 写法设置：这一章写多长、段落怎么分布、对白与文字质感按什么标准检查。
 *
 * 与「写作质量」分开：质量清单管事件与信息编排，这里管可计量的文字形态。
 * 所有参数按作品保存；没配置过的作品使用默认值，行为与接入前一致。
 */
function WritingConfig({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loadingWorks, setLoadingWorks] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [payload, setPayload] = useState(null);
  const [config, setConfig] = useState(null);
  const [savedConfig, setSavedConfig] = useState(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [saving, setSaving] = useState(false);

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

  const loadConfig = useCallback(async (id) => {
    if (!id) return;
    setLoadingConfig(true);
    try {
      const res = await api.get(`/works/${id}/writing-config`);
      setPayload(res.data);
      setConfig(res.data?.config || null);
      setSavedConfig(res.data?.config || null);
    } catch (e) {
      message.error(e.response?.data?.error || '写法设置加载失败');
    } finally {
      setLoadingConfig(false);
    }
  }, []);

  useEffect(() => {
    if (workId) loadConfig(workId);
  }, [workId, loadConfig]);

  const isDirty =
    Boolean(config) &&
    Boolean(savedConfig) &&
    JSON.stringify(config) !== JSON.stringify(savedConfig);

  const update = (id, value) => {
    setConfig((prev) => (prev ? { ...prev, [id]: value } : prev));
  };

  const save = async () => {
    if (!config || !workId) return;
    setSaving(true);
    try {
      const res = await api.put(`/works/${workId}/writing-config`, config);
      setPayload(res.data);
      setConfig(res.data?.config || null);
      setSavedConfig(res.data?.config || null);
      message.success('已保存，下一次写章生效');
    } catch (e) {
      message.error(e.response?.data?.error || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const restoreDefaults = () => {
    if (!payload?.defaults) return;
    setConfig({ ...payload.defaults });
  };

  if (loadingWorks) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有作品" />;
  }

  const specs = payload?.fieldSpecs || [];
  const conflicts = payload?.styleConflicts || [];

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
          只影响选中的作品。改过之后，下一次写新章节按这套标准分派篇幅、检查正文。
        </span>
      </div>

      {conflicts.length ? (
        <Alert
          type="warning"
          showIcon
          message="写法标准与你的文风卡有冲突"
          description={
            <Space direction="vertical" size={4}>
              {conflicts.map((row) => (
                <div key={row.field}>{row.message}</div>
              ))}
            </Space>
          }
        />
      ) : null}

      <Card size="small" title="写法标准">
        {loadingConfig || !config ? (
          <div className="ct-loading">
            <Spin />
          </div>
        ) : (
          <Space direction="vertical" size={20} style={{ width: '100%' }}>
            {specs
              .filter((spec) => spec.group === 'general')
              .map((spec) => (
                <div key={spec.id}>
                  <Space>
                    <Switch
                      checked={Boolean(config[spec.id])}
                      onChange={(checked) => update(spec.id, checked)}
                    />
                    <Text>{spec.label}</Text>
                  </Space>
                  <Paragraph
                    type="secondary"
                    style={{ fontSize: 12, marginTop: 6, marginBottom: 0 }}
                  >
                    {spec.hint}
                  </Paragraph>
                </div>
              ))}

            {WRITING_GROUPS.map((group) => {
              const rows = specs.filter((spec) => spec.group === group.id);
              if (!rows.length) return null;
              return (
                <div key={group.id}>
                  <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 10 }}>
                    {group.title}
                  </div>
                  <Space direction="vertical" size={14} style={{ width: '100%' }}>
                    {rows.map((spec) => (
                      <div
                        key={spec.id}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: 16,
                          paddingBottom: 10,
                          borderBottom: '1px solid var(--border-faint)',
                        }}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13.5 }}>{spec.label}</div>
                          <div
                            style={{
                              fontSize: 12,
                              color: 'var(--text-tertiary)',
                              marginTop: 2,
                              maxWidth: 520,
                            }}
                          >
                            {spec.hint}
                          </div>
                        </div>
                        <InputNumber
                          value={config[spec.id]}
                          min={spec.min}
                          max={spec.max}
                          step={spec.step}
                          onChange={(value) => {
                            // 清空输入框时先存空串，保存时由后端回落默认值；
                            // 不在这里立刻填回旧值，否则作者没法完整重输。
                            update(spec.id, typeof value === 'number' ? value : '');
                          }}
                          addonAfter={spec.unit || undefined}
                          style={{ width: 150, flex: '0 0 auto' }}
                        />
                      </div>
                    ))}
                  </Space>
                </div>
              );
            })}

            <Space>
              <Button
                type="primary"
                icon={<SaveOutlined />}
                onClick={save}
                loading={saving}
                disabled={!isDirty}
              >
                保存
              </Button>
              <Button icon={<UndoOutlined />} onClick={restoreDefaults} disabled={!isDirty}>
                恢复默认
              </Button>
            </Space>
          </Space>
        )}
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

/**
 * 设置页里的「素材准备」分区。
 *
 * 只做体检：这一章开写前，人物动机、设定事实、伏笔台账、上一章结束状态
 * 这四类素材齐不齐、缺什么、该谁补。体检只读库，不调用模型、不改任何东西；
 * 写作页只在章节头给一行徽标，明细放在这里，不占正文区。
 */
function MaterialsPrep({ initialWorkId, initialChapterId }) {
  const navigate = useNavigate();
  const [works, setWorks] = useState([]);
  const [loadingWorks, setLoadingWorks] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [chapters, setChapters] = useState([]);
  const [chapterId, setChapterId] = useState(initialChapterId || '');
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .get('/works')
      .then((res) => {
        if (!alive) return;
        const list = res.data || [];
        setWorks(list);
        setWorkId((prev) => prev || (list[0] ? list[0].id : ''));
      })
      .catch(() => message.error('作品列表加载失败'))
      .finally(() => {
        if (alive) setLoadingWorks(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!workId) return undefined;
    let alive = true;
    api
      .get(`/works/${workId}/chapters`)
      .then((res) => {
        if (!alive) return;
        const list = res.data || [];
        setChapters(list);
        setChapterId((prev) => {
          if (prev && list.some((item) => item.id === prev)) return prev;
          return list[0] ? list[0].id : '';
        });
      })
      .catch(() => message.error('章节列表加载失败'));
    return () => {
      alive = false;
    };
  }, [workId]);

  useEffect(() => {
    if (!chapterId) {
      setReport(null);
      return undefined;
    }
    let alive = true;
    setLoading(true);
    api
      .get(`/chapters/${chapterId}/materials/readiness`)
      .then((res) => {
        if (alive) setReport(res.data || null);
      })
      .catch(() => {
        if (alive) setReport(null);
        message.error('素材体检失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [chapterId, reloadToken]);

  const view = useMemo(() => buildReadinessView(report), [report]);
  const [preparing, setPreparing] = useState(false);
  const [receipt, setReceipt] = useState(null);
  // 补齐后要重新体检：agent 备好的缺口不该还显示成缺口。
  const [reloadToken, setReloadToken] = useState(0);
  // agent 提的回填建议：确认前不写进卡片。
  const [pendingFills, setPendingFills] = useState([]);
  const [fillBusy, setFillBusy] = useState('');

  const loadFills = useCallback(async () => {
    if (!workId) {
      setPendingFills([]);
      return;
    }
    try {
      const res = await api.get('/card-fills', { params: { workId, status: 'pending' } });
      setPendingFills(res.data?.fills || []);
    } catch (e) {
      setPendingFills([]);
    }
  }, [workId]);

  useEffect(() => {
    loadFills();
  }, [loadFills, reloadToken]);

  const runFillAction = async (action, ids) => {
    if (!ids.length || fillBusy) return;
    setFillBusy(action);
    try {
      const res = await api.post(`/card-fills/${action}`, { ids });
      const skipped = res.data?.skipped || [];
      if (action === 'confirm') {
        const confirmed = Number(res.data?.confirmed) || 0;
        if (skipped.length) {
          message.warning(`写进 ${confirmed} 条；${skipped.length} 条没写进去：${skipped[0].reason}`);
        } else {
          message.success(`已写进 ${confirmed} 条`);
        }
      } else {
        message.success('已丢弃');
      }
      setReloadToken((token) => token + 1);
    } catch (e) {
      message.error(e.response?.data?.error || '操作失败');
    } finally {
      setFillBusy('');
    }
  };

  const runPrepare = async () => {
    if (!chapterId || preparing) return;
    setPreparing(true);
    setReceipt(null);
    try {
      const res = await api.post(`/chapters/${chapterId}/materials/prepare`);
      setReceipt(prepareReceipt(res.data));
      setReloadToken((token) => token + 1);
    } catch (e) {
      setReceipt(prepareReceipt({ ok: false, reason: 'error' }));
    } finally {
      setPreparing(false);
    }
  };

  if (loadingWorks) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有作品" />;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>作品</span>
        <Select
          value={workId || undefined}
          onChange={setWorkId}
          style={{ minWidth: 200 }}
          placeholder="选择作品"
          options={works.map((w) => ({ value: w.id, label: w.title }))}
        />
        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>章节</span>
        <Select
          value={chapterId || undefined}
          onChange={setChapterId}
          style={{ minWidth: 200 }}
          placeholder="选择章节"
          options={chapters.map((c) => ({ value: c.id, label: `第 ${c.seq} 章 ${c.title}` }))}
        />
      </div>

      <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
        体检只读库：不调用模型，也不会改动任何内容。写作页章节头只显示一行徽标，明细在这里。
        补齐时 agent 先从作品现有材料里整理；「设定事实」这类要外部资料才能确认的，会联网查证，
        查到的才标出处，而且要你确认后才进写作检索。查不到就标「待补」，不会凭记忆编出处；
        整理出来的条目随时可撤。缺口如果就是你卡片上的空字段，agent 只提回填建议，
        你确认后才写进去。
      </Paragraph>

      {!chapterId ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="这部作品还没有章节" />
      ) : loading && !report ? (
        <div className="ct-loading">
          <Spin />
        </div>
      ) : (
        <>
          <Alert
            type={view.ready ? 'success' : 'warning'}
            showIcon
            message={
              view.ready
                ? view.preparedCount > 0
                  ? `这一章的素材已备好（${view.preparedCount} 项由 agent 备好，在素材库里，可撤）。`
                  : '这一章的素材齐备，可以直接开写。'
                : `这一章缺 ${view.gapCount} 项：agent 可以自己补 ${view.agentCount} 项，需要你补 ${view.authorCount} 项` +
                  (view.confirmCount ? `，另有 ${view.confirmCount} 项已提回填建议等你确认。` : '。')
            }
          />

          <Space>
            <Button
              type="primary"
              loading={preparing}
              disabled={!view.agentCount}
              onClick={runPrepare}
            >
              让 agent 去补（{view.agentCount} 项）
            </Button>
            <Text type="secondary" style={{ fontSize: 12 }}>
              补完可以在素材库里逐条看、逐条撤；有出处的条目要你确认后才生效。
            </Text>
          </Space>

          {receipt ? (
            <Alert
              type={receipt.tone}
              showIcon
              message={receipt.title}
              description={
                <div style={{ fontSize: 12 }}>
                  {receipt.lines.map((line, index) => (
                    <div key={index} style={{ marginTop: 2 }}>
                      {line}
                    </div>
                  ))}
                  {receipt.tone === 'success' ? (
                    <Button
                      type="link"
                      size="small"
                      style={{ paddingLeft: 0, marginTop: 4 }}
                      onClick={() => navigate('/materials')}
                    >
                      {receipt.action || '去素材库逐条看、可撤'}
                    </Button>
                  ) : null}
                </div>
              }
            />
          ) : null}

          {pendingFills.length ? (
            <Card
              size="small"
              title={`回填建议（${pendingFills.length} 条等你确认）`}
              extra={
                <Button
                  size="small"
                  type="primary"
                  loading={fillBusy === 'confirm'}
                  onClick={() => runFillAction('confirm', pendingFills.map((item) => item.id))}
                >
                  全部确认
                </Button>
              }
            >
              <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
                agent 建议往你卡片上的空字段里填内容。确认前一个字都不会写进去；只填空字段，
                你自己写过的内容不会被覆盖。
              </Paragraph>
              {pendingFills.map((item) => (
                <div
                  key={item.id}
                  style={{ padding: '8px 0', borderTop: '1px solid var(--border-faint)' }}
                >
                  <div style={{ fontSize: 13 }}>
                    {FILL_TARGET_LABELS[item.targetKind] || '卡片'}「{item.title}」
                    {item.field ? `的${FILL_FIELD_LABELS[item.field] || item.field}` : '（新建）'}
                  </div>
                  <div style={{ fontSize: 12.5, marginTop: 4, whiteSpace: 'pre-wrap' }}>
                    {item.value}
                  </div>
                  <div style={{ fontSize: 11.5, marginTop: 4, color: 'var(--text-tertiary)' }}>
                    {item.confidence === 'sourced'
                      ? `有出处：${item.provenance}${item.sourceUrl ? `（${item.sourceUrl}）` : ''}`
                      : '从作品材料推断，没有外部出处'}
                  </div>
                  <Space size={8} style={{ marginTop: 6 }}>
                    <Button
                      size="small"
                      loading={fillBusy === 'confirm'}
                      onClick={() => runFillAction('confirm', [item.id])}
                    >
                      确认写进去
                    </Button>
                    <Button
                      size="small"
                      type="text"
                      loading={fillBusy === 'dismiss'}
                      onClick={() => runFillAction('dismiss', [item.id])}
                    >
                      丢弃
                    </Button>
                  </Space>
                </div>
              ))}
            </Card>
          ) : null}

          {view.categories.map((category) => (
            <Card key={category.key} size="small" title={category.label}>
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginBottom: 6 }}>
                {category.statusLabel}
                {category.checked ? ` · 检查了 ${category.checked} 项` : ''}
              </div>
              {category.note ? (
                <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{category.note}</div>
              ) : null}
              {category.gaps.map((item, index) => (
                <div
                  key={`${category.key}-${index}`}
                  style={{
                    padding: '8px 0',
                    borderTop: '1px solid var(--border-faint)',
                  }}
                >
                  <div style={{ fontSize: 13 }}>{item.what}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 2 }}>
                    {item.why}
                  </div>
                  <div
                    style={{
                      fontSize: 11.5,
                      marginTop: 4,
                      color: item.prepared
                        ? 'var(--bamboo)'
                        : item.pendingFill
                          ? 'var(--cinnabar)'
                          : item.fix === 'author'
                            ? 'var(--cinnabar)'
                            : 'var(--text-quaternary)',
                    }}
                  >
                    {item.prepared
                      ? `已备好：${item.preparedTitle}（在素材库，可撤）`
                      : item.pendingFill
                        ? 'agent 已提回填建议，等你确认'
                        : item.fixLabel}
                  </div>
                </div>
              ))}
            </Card>
          ))}
        </>
      )}
    </div>
  );
}
