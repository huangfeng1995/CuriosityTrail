import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Spin, Tooltip, App as AntApp } from 'antd';
import { Menu, PanelLeft } from 'lucide-react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useWorkspace } from '../store/workspace';
import { useFocus, ENTER_FOCUS_EVENT, EXIT_FOCUS_EVENT } from '../store/focus';
import ChapterEditor from '../components/Editor/ChapterEditor';
import AssistantSidebar from '../components/Assistant/Sidebar';
import AssistantMark from '../components/Assistant/AssistantMark';
import EmptyState from '../components/EmptyState';
import { useHistoryAdvanced } from '../hooks/useHistoryAdvanced';
import Resizer from '../components/Resizer';
import { useIsNarrow } from '../hooks/useMediaQuery';
import useColumnWidths, { LIMITS } from '../hooks/useColumnWidths';
import { panelCollapseSide } from '../utils/shortcuts';
import { pendingActions } from '../components/Assistant/pendingActions';
import WorkTree from '../components/Sidebar/WorkTree';
import CharacterPanel from '../components/Sidebar/CharacterPanel';
import SettingPanel from '../components/Sidebar/SettingPanel';
import InspirationPanel from '../components/Sidebar/InspirationPanel';
import PlotCardPanel from '../components/Sidebar/PlotCardPanel';
import PanelNav from '../components/Sidebar/PanelNav';
import usePendingProposals from '../components/Sidebar/usePendingProposals';
import useRuleIssues, { groupHighIssues } from '../components/Sidebar/ruleIssues';
import api from '../api/client';

/**
 * 三栏工作区。
 *
 * 左：作品章节树 + 资料面板（人物/设定/情节/灵感）
 * 中：块编辑器
 * 右：AI 侧边栏
 *
 * 作品信息与进度是「配置一次」的东西，入口在设置页「作品」（顶栏「⋯」→ 设置），
 * 写作页左栏不再挂这两个面板。
 */
export default function Workspace() {
  const { workId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [historyAdvanced] = useHistoryAdvanced();
  const {
    work,
    chapters,
    chapter,
    messages,
    sending,
    saveStatus,
    loadWork,
    loadChapter,
    dispatch,
  } = useWorkspace();
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  // 左栏四个资料面板。原先的「检查」面板已移除：它与右栏审稿人重复，
  // 规则检查改为后台静默跑，只有高优先级问题时才在章节行点一个圆点。
  // 只认这四个 key——即使旧状态里残留 'check'，也会落回「人物」，
  // 不会渲染出一块空白面板。
  const PANEL_KEYS = ['characters', 'settings', 'plot', 'inspirations'];
  const [panelKey, setPanelKey] = useState('characters');
  const activePanelKey = PANEL_KEYS.includes(panelKey) ? panelKey : 'characters';
  const isMobile = useIsNarrow();
  const { widths, collapsed, setLeft, setRight, reset, toggleLeft, toggleRight } = useColumnWidths();
  const { focusMode, setFocusMode, setCurrentWorkId } = useFocus();
  const { message: toast } = AntApp.useApp();

  // 专注模式是覆盖层，不碰 collapsed。
  // collapsed 是作者平时的折叠偏好（持久化在 localStorage），
  // 专注模式进出不该污染它——退出后作者自己的折叠状态原样回来。
  const hideLeft = focusMode || collapsed.left;
  const hideRight = focusMode || collapsed.right;

  // 「去看看」：展开右栏，再让侧栏滚到那张待确认的卡片。
  const goToPending = useCallback(() => {
    if (collapsed.right) toggleRight();
    window.dispatchEvent(new CustomEvent('ct:scroll-to-pending'));
  }, [collapsed.right, toggleRight]);

  // 进入 / 退出专注模式的提示。
  //
  // 提示放在这里而不是 FocusProvider：判断「有几条 AI 建议还没确认」
  // 需要 messages，而 messages 在 workspace context 里——
  // FocusProvider 包在它外面，读不到。
  useEffect(() => {
    const onEnter = () => {
      setFocusMode(true);
      toast.info('已进入专注模式，Esc 退出', 1.5);
    };

    const onExit = () => {
      const pending = pendingActions(messages);
      if (pending.length > 0) {
        toast.info({
          content: (
            <span>
              AI 有 {pending.length} 条建议还没处理
              <Button size="small" type="link" onClick={goToPending}>
                去看看
              </Button>
            </span>
          ),
          duration: 3,
        });
      } else if (sending) {
        toast.info('AI 还在写，完成后会留在右侧等你确认', 3);
      }
      setFocusMode(false);
    };

    window.addEventListener(ENTER_FOCUS_EVENT, onEnter);
    window.addEventListener(EXIT_FOCUS_EVENT, onExit);
    return () => {
      window.removeEventListener(ENTER_FOCUS_EVENT, onEnter);
      window.removeEventListener(EXIT_FOCUS_EVENT, onExit);
    };
  }, [messages, sending, goToPending, setFocusMode, toast]);

  // 桌面端折叠快捷键：⌘/Ctrl + \ 收右栏，⌘/Ctrl + Shift + \ 收左栏。
  // 移动端是抽屉布局，没有可收的两栏；专注模式里两栏已被盖住，
  // 这时按键不该顺手改掉作者平时的折叠偏好。
  //
  // 判定交给 panelCollapseSide：它用 e.code（而不是 e.key）认反斜杠，
  // Shift+\ 产出的 '|' 也能命中左栏快捷键。
  useEffect(() => {
    if (isMobile || focusMode) return;
    const onKeyDown = (e) => {
      const side = panelCollapseSide(e);
      if (!side) return;
      e.preventDefault();
      if (side === 'left') toggleLeft();
      else toggleRight();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isMobile, focusMode, toggleLeft, toggleRight]);

  // 登记当前作品，让 FocusProvider 能判断「是不是换作品了」。
  //
  // 「换作品就退出专注模式」这个判断放在 FocusProvider 里：
  // 它在路由之上，工作区卸载重挂都不会丢状态。
  // 放在这里用组件内的 ref 记上次作品 id 是没用的——
  // 离开工作区再进来是全新挂载，ref 的初值就是新作品 id，永远「没变过」。
  useEffect(() => {
    setCurrentWorkId(workId || null);
    return () => setCurrentWorkId(null);
  }, [workId, setCurrentWorkId]);

  // 作品加载结果：loading / ready / failed
  //
  // 光看 work 是不是 null 分不清"还在加载"和"加载失败"——两种情况
  // 都渲染成同一个转圈。作品被删、链接里的 id 不对、登录过期，
  // 作者就会一直等下去，还看不到任何原因。
  const [loadState, setLoadState] = useState('loading');
  // 点「重试」时加一，用作重新拉取的触发键
  const [reloadKey, setReloadKey] = useState(0);

  // 作品切换时加载作品与章节
  useEffect(() => {
    if (!workId) return;
    let alive = true;
    setLoadState('loading');
    loadWork(workId).then((loaded) => {
      if (!alive) return;
      setLoadState(loaded ? 'ready' : 'failed');
    });
    return () => {
      alive = false;
    };
  }, [workId, loadWork, reloadKey]);

  // 从待确认列表「定位」过来时带 ?chapter=<id>：只认第一次，
  // 之后作者自己点章节树不能被这个参数拽回去。
  const deepLinkChapter = searchParams.get('chapter');
  const deepLinkApplied = useRef(false);
  useEffect(() => {
    deepLinkApplied.current = false;
  }, [workId]);

  // 作品加载完自动选中第一章
  useEffect(() => {
    if (!workId) return;
    if (!deepLinkApplied.current && deepLinkChapter) {
      if (chapters.some((c) => c.id === deepLinkChapter)) {
        deepLinkApplied.current = true;
        if (chapter?.id !== deepLinkChapter) loadChapter(deepLinkChapter);
        return;
      }
    }
    if (!chapter && chapters.length) {
      loadChapter(chapters[0].id);
    }
  }, [workId, chapters, chapter, loadChapter, deepLinkChapter]);

  // 写作页只留一行知情边界元信息；明细收在设置页「历史悬疑」。
  const [boundaryCount, setBoundaryCount] = useState(0);
  useEffect(() => {
    if (work?.template !== 'history_thriller' || !chapter?.id) {
      setBoundaryCount(0);
      return undefined;
    }
    let alive = true;
    api
      .get(`/pipeline/${work.id}/knowledge/boundary`, { params: { chapterId: chapter.id } })
      .then((res) => {
        if (!alive) return;
        const chars = res.data?.characters || [];
        // 受限 = 还有不知道/半知/怀疑的事实，不是全知
        setBoundaryCount(
          chars.filter(
            (c) =>
              (c.partial?.length || 0) + (c.suspects?.length || 0) + (c.unknown?.length || 0) > 0
          ).length
        );
      })
      .catch(() => {
        if (alive) setBoundaryCount(0);
      });
    return () => {
      alive = false;
    };
  }, [work?.id, work?.template, chapter?.id]);

  // 左栏三个卡片面板的「待确认」共用这一份数据：
  // 角标、面板顶部列表、确认/丢弃后的刷新必须同源，否则会出现
  // 「角标还有、点进去是空的」。
  const { counts: proposalCounts, byKind: proposalsByKind } = usePendingProposals(work?.id);

  // 规则检查在后台静默跑（打开作品、保存成功后各一次）。
  // 只把高优先级结论挂到章节上，变成章节行里的一个小圆点。
  const { issues: ruleIssues } = useRuleIssues(work?.id, saveStatus);
  const chapterIssueMap = useMemo(
    () => groupHighIssues(ruleIssues, chapters),
    [ruleIssues, chapters]
  );

  // 点章节行的小圆点：右栏打开，把这一章的问题作为一条系统提示列出来。
  // 不写入会话历史（系统消息，可关闭），也不占用左栏面板。
  const showChapterIssues = useCallback(
    (chapterId) => {
      const list = chapterIssueMap.get(chapterId);
      if (!list?.length) return;

      if (isMobile) {
        setLeftOpen(false);
        setRightOpen(true);
      } else if (collapsed.right) {
        toggleRight();
      }

      const target = chapters.find((c) => c.id === chapterId);
      const messageId = `rule-check-${chapterId}`;
      // 同一章连点两次不叠加：先移除上一条，再放新的。
      dispatch({ type: 'message/remove', id: messageId });
      dispatch({
        type: 'message/add',
        message: {
          id: messageId,
          role: 'system',
          kind: 'consistency',
          chapterId,
          content: `规则检查：${target?.title || '本章'}有 ${list.length} 条高优先级问题`,
          issues: list.map((issue) => ({
            id: issue.id || issue.title,
            title: issue.title,
            detail: issue.detail || '',
            quote: issue.quote || '',
          })),
        },
      });
    },
    [chapterIssueMap, chapters, isMobile, collapsed.right, toggleRight, dispatch]
  );

  // 当前面板内容。key 变化时用 key 强制重挂载，配合 CSS 做淡入过渡。
  const panelContent = {
    characters: <CharacterPanel workId={work?.id} proposals={proposalsByKind('character')} />,
    settings: <SettingPanel workId={work?.id} proposals={proposalsByKind('setting')} />,
    plot: (
      <PlotCardPanel
        workId={work?.id}
        chapters={chapters}
        proposals={proposalsByKind('plot')}
      />
    ),
    inspirations: (
      <InspirationPanel
        workId={work?.id}
        chapterId={chapter?.id}
        chapters={chapters}
        proposals={proposalsByKind('inspiration')}
      />
    ),
  }[activePanelKey];

  const leftPanel = (
    <div className="ct-left-inner">
      <WorkTree
        currentWorkId={work?.id}
        currentChapterId={chapter?.id}
        issueCounts={chapterIssueMap}
        onShowIssues={showChapterIssues}
      />
      <div className="ct-divider" />
      <PanelNav
        activeKey={activePanelKey}
        onChange={setPanelKey}
        badges={{
          characters: proposalCounts.character,
          settings: proposalCounts.setting,
          plot: proposalCounts.plot,
          inspirations: proposalCounts.inspiration,
        }}
      />
      <div className="ct-panel-body ct-panel-enter" key={activePanelKey}>
        {panelContent}
      </div>
    </div>
  );

  if (!workId) {
    return (
      <EmptyState
        className="ct-empty-fill"
        text="从左侧选一个作品，或新建一个开始写"
        action={
          <Button type="primary" onClick={() => navigate('/works')}>
            查看作品列表
          </Button>
        }
      />
    );
  }

  // 手里还没有这个作品：可能还在加载，也可能加载失败了。
  // 地址栏里的 id 和已加载的作品不一致时，也当没加载——否则从作品 A
  // 点进一个坏链接，页面上还会显示 A 的内容，看不出走错了。
  if (!work || work.id !== workId) {
    // 失败要说清楚为什么。作品被删、链接里的 id 不对、登录过期，
    // 这三种情况都只能等作者自己猜，不如直接给他两个出口。
    if (loadState === 'failed') {
      return (
        <EmptyState
          className="ct-empty-fill"
          text="这个作品打不开：可能已被删除，或链接里的地址不对"
          action={
            <>
              <Button type="primary" onClick={() => setReloadKey((k) => k + 1)}>
                重试
              </Button>
              <Button type="text" onClick={() => navigate('/works')}>
                返回作品列表
              </Button>
            </>
          }
        />
      );
    }

    return (
      <div className="ct-empty-stage">
        <Spin size="large" />
      </div>
    );
  }

  if (isMobile) {
    return (
      <div className="ct-workspace-mobile">
        <div className="ct-mobile-bar">
          <Button
            size="small"
            icon={<Menu size={14} />}
            onClick={() => setLeftOpen(true)}
            aria-label="打开目录与资料"
          >
            目录
          </Button>
          <span className="ct-mobile-title">
            {work.title}
            {chapter ? ` · ${chapter.title}` : ''}
          </span>
          <Button
            size="small"
            icon={<AssistantMark size={14} />}
            onClick={() => setRightOpen(true)}
            aria-label="打开 AI 助手"
          >
            AI 助手
          </Button>
        </div>

        <div className="ct-mobile-editor">
          <ChapterEditor />
        </div>

        <div className="ct-drawer-host" data-open={leftOpen}>
          <div className="ct-drawer-scrim" onClick={() => setLeftOpen(false)} />
          <aside className="ct-drawer ct-drawer-left">
            <div className="ct-drawer-head">
              <span>目录与资料</span>
              <Button type="text" size="small" onClick={() => setLeftOpen(false)}>
                关闭
              </Button>
            </div>
            <div className="ct-drawer-body">{leftPanel}</div>
          </aside>
        </div>

        <div className="ct-drawer-host" data-open={rightOpen}>
          <div className="ct-drawer-scrim" onClick={() => setRightOpen(false)} />
          <aside className="ct-drawer ct-drawer-right">
            <div className="ct-drawer-head">
              <span>AI 助手</span>
              <Button type="text" size="small" onClick={() => setRightOpen(false)}>
                关闭
              </Button>
            </div>
            <div className="ct-drawer-body">
              <AssistantSidebar />
            </div>
          </aside>
        </div>
      </div>
    );
  }

  return (
    <div className={`ct-workspace${focusMode ? ' is-focus' : ''}`}>
      {/*
        三栏一直渲染，用 data-hidden 控制显隐。
        不能用条件渲染（collapsed ? null : <aside>）——那会卸载
        AssistantSidebar，而它挂着 SSE 长连接，一卸载正在生成的 token 就丢了。
        作者正要让 AI 写一章，不能因为他自己进了专注模式把稿子弄丢。
      */}
      <aside
        className="ct-col-left"
        style={{ width: widths.left }}
        data-hidden={hideLeft ? 'true' : undefined}
      >
        {leftPanel}
      </aside>

      <Resizer
        side="left"
        value={widths.left}
        min={LIMITS.left.min}
        max={LIMITS.left.max}
        onChange={setLeft}
        onReset={() => reset('left')}
        onCollapse={toggleLeft}
        hidden={hideLeft}
      />

      {/* 左栏展开条：左栏收起时露出来，贴在编辑区左缘。
          放在左 Resizer 之后、中栏之前，收起后它正好占据左栏的位置，
          不会跑到屏幕最右侧去。

          图标 + Tooltip 两件套：11px 细条加一个 › 字形
          在 1440 宽屏上几乎看不见，作者收起后就找不到回来的路。
          入口必须始终可见，不能只在悬停时才告诉作者这里能点。 */}
      <button
        type="button"
        className="ct-col-toggle is-left"
        data-hidden={!collapsed.left || focusMode ? 'true' : undefined}
        onClick={toggleLeft}
        aria-label="展开左栏（目录与资料）"
      >
        {/* Tooltip 挂在图标上而不是整条按钮上：按钮是通栏高的，
            挂在按钮上提示会出现在屏幕纵向正中，离图标很远。 */}
        <Tooltip title="展开目录与资料（⌘/Ctrl+Shift+\）" placement="right">
          <span className="ct-col-toggle-glyph">
            <PanelLeft size={15} aria-hidden="true" />
          </span>
        </Tooltip>
      </button>

      <main className="ct-col-center">
        {work?.template === 'history_thriller' && historyAdvanced && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              padding: '0 24px',
              fontSize: 12,
              lineHeight: '24px',
              color: 'var(--text-tertiary)',
            }}
          >
            <button
              type="button"
              onClick={() => navigate(`/settings?tab=history&work=${work.id}`)}
              style={{
                background: 'none',
                border: 0,
                padding: 0,
                cursor: 'pointer',
                color: 'inherit',
                fontSize: 'inherit',
              }}
            >
              本章知情边界：{boundaryCount > 0 ? `${boundaryCount} 人受限` : '无受限'} · 设置
            </button>
          </div>
        )}
        <ChapterEditor />
      </main>

      <Resizer
        side="right"
        value={widths.right}
        min={LIMITS.right.min}
        max={LIMITS.right.max}
        onChange={setRight}
        onReset={() => reset('right')}
        onCollapse={toggleRight}
        hidden={hideRight}
      />

      <aside
        className="ct-col-right"
        style={{ width: widths.right }}
        data-hidden={hideRight ? 'true' : undefined}
      >
        <AssistantSidebar />
      </aside>

      {/* 右栏展开条：右栏收起时露出来，贴在编辑区右缘。
          与左栏同一套形态：专属图标 + Tooltip，位置固定在栏顶，
          跟收起按钮同一水平线——收起后不用到处找那个 14px 的细条。
          竖排「AI 助手」已去掉：32px 宽的条里竖排三行字既挤又碎，
          识别靠图标与悬停提示（快捷键写在提示里）。

          专注模式里藏掉：专注模式有顶栏和章节头两个「退出专注」入口，
          不需要再挂一个展开侧栏的条。 */}
      <button
        type="button"
        className="ct-col-toggle is-right"
        data-hidden={!collapsed.right || focusMode ? 'true' : undefined}
        onClick={toggleRight}
        aria-label="展开右栏（AI 助手）"
      >
        <Tooltip title="展开 AI 助手（⌘/Ctrl+\）" placement="left">
          <span className="ct-col-toggle-glyph">
            <AssistantMark size={15} />
          </span>
        </Tooltip>
      </button>
    </div>
  );
}
