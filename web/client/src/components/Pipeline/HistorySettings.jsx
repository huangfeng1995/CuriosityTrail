import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  Empty,
  List,
  Select,
  Spin,
  Switch,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import api from '../../api/client';
import AnchorLibrary from './AnchorLibrary';
import PendingQueue from './PendingQueue';
import KnowledgeBoundaryPanel from '../Sidebar/KnowledgeBoundaryPanel';
import { useHistoryAdvanced } from '../../hooks/useHistoryAdvanced';

const PRE_DATA_NOTE =
  '需要素材、锚点、背景事实才有输出：没有素材就没有锚点；背景事实目前没有自动写入路径，知情扫描会跳过，知识矩阵与证据链通常为空。锚点检查与设定压力测试都需要手动触发。';

/**
 * 设定压力测试。
 *
 * 入口只在设置页：它依赖已有设定与章节，且每次都会真实调用一次模型，
 * 不适合放在写作页常驻按钮里。
 */
function PressureTest({ workId }) {
  const [running, setRunning] = useState(false);
  const [risks, setRisks] = useState(null);

  const run = async () => {
    if (!workId) return;
    setRunning(true);
    try {
      const res = await api.post(`/pipeline/${workId}/risks/test`, {});
      const list = Array.isArray(res.data?.risks) ? res.data.risks : [];
      setRisks(list);
      if (res.data?.notice) message.info(res.data.notice);
      message.success(list.length ? `发现 ${list.length} 条可能风险` : '这次没有发现明显风险');
    } catch (e) {
      message.error(e.response?.data?.error || '压力测试失败');
    } finally {
      setRunning(false);
    }
  };

  return (
    <Card
      size="small"
      title="设定压力测试"
      extra={
        <Button size="small" loading={running} disabled={!workId} onClick={run}>
          运行测试
        </Button>
      }
    >
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
        按当前设定与章节检查可能穿帮的地方，结果只作提示，不会自动改稿。
        例：第 8 章写三匹马，第 12 章出现五匹，会被标出来。
      </Typography.Paragraph>
      {risks === null ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          尚未运行。
        </Typography.Text>
      ) : risks.length === 0 ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          这次没有发现明显风险。
        </Typography.Text>
      ) : (
        <List
          size="small"
          dataSource={risks}
          renderItem={(risk) => (
            <List.Item>
              <div>
                <Tag color="orange">{risk.category || '风险'}</Tag>
                {risk.title}
                {risk.earliest_break_chapter ? (
                  <span className="ct-hint"> 最早第 {risk.earliest_break_chapter} 章</span>
                ) : null}
              </div>
            </List.Item>
          )}
        />
      )}
    </Card>
  );
}

/**
 * 设置页里的「历史悬疑」分区。
 *
 * 锚点库、待确认、知情边界都收在这里：写作页不再挂任何常驻面板。
 * 页面本身只做三件事——看、确认、撤回。
 */
export default function HistorySettings({ initialWorkId }) {
  const [works, setWorks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [workId, setWorkId] = useState(initialWorkId || '');
  const [chapters, setChapters] = useState([]);
  const [chapterId, setChapterId] = useState('');
  const [tab, setTab] = useState('anchors');
  const [advanced, setAdvanced] = useHistoryAdvanced();

  useEffect(() => {
    let alive = true;
    api
      .get('/works')
      .then((res) => {
        if (!alive) return;
        const list = (res.data || []).filter((w) => w.template === 'history_thriller');
        setWorks(list);
        if (!initialWorkId && list.length) setWorkId(list[0].id);
      })
      .catch(() => message.error('作品列表加载失败'))
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [initialWorkId]);

  useEffect(() => {
    if (!workId) {
      setChapters([]);
      setChapterId('');
      return;
    }
    let alive = true;
    api
      .get(`/works/${workId}`)
      .then((res) => {
        if (!alive) return;
        const list = res.data?.chapters || [];
        setChapters(list);
        // 默认看最新一章：作者最可能在这里核对边界
        setChapterId((prev) => {
          if (prev && list.some((c) => c.id === prev)) return prev;
          return list.length ? list[list.length - 1].id : '';
        });
      })
      .catch(() => message.error('章节加载失败'));
    return () => {
      alive = false;
    };
  }, [workId]);

  const chapter = useMemo(
    () => chapters.find((c) => c.id === chapterId) || null,
    [chapters, chapterId]
  );

  if (loading) {
    return (
      <div className="ct-loading">
        <Spin />
      </div>
    );
  }

  if (!works.length) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Alert type="info" showIcon message="这些能力依赖前置数据" description={PRE_DATA_NOTE} />
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="还没有启用「历史悬疑」模板的作品。到 设置 → 作品 展开「高级能力：历史悬疑」并设为「历史悬疑」后，锚点库、待确认与知情边界会出现在这里。"
        />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 8 }}>
        <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>作品</span>
        <Select
          value={workId}
          onChange={setWorkId}
          style={{ minWidth: 220 }}
          options={works.map((w) => ({ value: w.id, label: w.title }))}
        />
        <span className="ct-hint" style={{ margin: 0 }}>
          这些内容偶尔配置一次，所以放在设置里；写作页上的入口默认收起。
        </span>
      </div>

      <Alert type="info" showIcon message="这些能力依赖前置数据" description={PRE_DATA_NOTE} />

      <Tabs
        activeKey={tab}
        onChange={setTab}
        items={[
          {
            key: 'anchors',
            label: '锚点库',
            children: (
              <>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
                  已经确认过的史实与出处。例：写到「雍正三年铸炮」，先在这里挂上出处再引用。
                </Typography.Paragraph>
                <AnchorLibrary workId={workId} />
              </>
            ),
          },
          {
            key: 'pending',
            label: '待确认',
            children: (
              <>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
                  AI 新找到、还没经你点头的内容。例：查到一条「年羹尧被贬」的日期，先放这里等你确认。
                </Typography.Paragraph>
                <PendingQueue workId={workId} />
              </>
            ),
          },
          {
            key: 'boundary',
            label: '知情边界',
            children: (
              <div style={{ maxWidth: 640 }}>
                <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }}>
                  每个角色在当前章知道什么、不知道什么。例：第 12 章前，配角不该知道主角的真实身份。
                </Typography.Paragraph>
                <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 8 }}>
                  <span style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>章节</span>
                  <Select
                    value={chapterId}
                    onChange={setChapterId}
                    style={{ minWidth: 240 }}
                    placeholder="选择章节"
                    options={chapters.map((c) => ({
                      value: c.id,
                      label: `第 ${c.seq} 章 · ${c.title || '未命名'}`,
                    }))}
                  />
                </div>
                <KnowledgeBoundaryPanel
                  workId={workId}
                  chapter={chapter}
                  templateEnabled
                />
              </div>
            ),
          },
          {
            key: 'advanced',
            label: '高级能力',
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 720 }}>
                <Alert type="info" showIcon message="这些能力依赖前置数据" description={PRE_DATA_NOTE} />

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    padding: '10px 0',
                    borderTop: '1px solid var(--border-faint)',
                    borderBottom: '1px solid var(--border-faint)',
                  }}
                >
                  <div>
                    <div style={{ fontSize: 14 }}>在素材库与写作页显示高级入口</div>
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                      默认关闭。例：开启后素材页才会出现「升格为史实锚点」，写作页才显示本章知情边界入口。
                    </div>
                  </div>
                  <Switch checked={advanced} onChange={setAdvanced} />
                </div>

                <PressureTest workId={workId} />
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
