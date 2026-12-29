import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Input, Button, Spin, Dropdown, Modal, App as AntApp } from 'antd';
import { SendOutlined, ClearOutlined, LoadingOutlined } from '@ant-design/icons';
import { History, MoreHorizontal, Plus } from 'lucide-react';
import { useWorkspace } from '../../store/workspace';
import { streamPost } from '../../api/sse';
import api from '../../api/client';
import { createBlock, chapterText } from '../Editor/blocks';
import { assessRewrite } from '../Editor/writebackGuard';
import { changesBetweenBlocks, recordAiChanges } from '../Editor/aiLedger';
import { planApply } from './applyPlan';
import {
  createDraft,
  toggleParagraph,
  setAllAccepted,
  applyDraftToBlocks,
} from './draftParagraphs';
import ChapterTaskSheet from './ChapterTaskSheet';
import ChapterKickoff from './ChapterKickoff';
import InspirationSuggestions from '../Sidebar/InspirationSuggestions';
import { mapError } from '../Sidebar/memoryList';
import { emptyKickoffState } from './kickoffQuestions';
import DraftFullScreen from './DraftFullScreen';
import GenerationResumeCard from './GenerationResumeCard';
import ResearchPanel from './ResearchPanel';
import {
  appendMustKeep,
  factConstraint,
  insertionIndex,
} from './researchItems';
import { handoffDraft } from './handoff';
import { forgetPendingDraft } from './useChapterDraft';
import {
  emptyChapterTask,
  autofillChapterTask,
  isTaskReady,
  taskToMessage,
  taskPayload,
} from './chapterTaskForm';
import {
  scanAdoptedBlock,
  dismissProposalsFrom,
  markBlockScanned,
  dropBlockScan,
} from './proposalScan';
import { collectCriticFindings, sendAdoptionBatch } from './findings';
import { isIgnored, submitFindingReview } from './findingReview';
import {
  clearChapterConversation,
  mapConversationMessages,
} from './conversationStore';
import { restoreChapterConversation } from './conversationRestore';
import { createConversationBinding } from './conversationBinder';
import { pendingActions } from './pendingActions';
import {
  enqueue,
  dequeue,
  peek,
  clearQueue,
  headBelongsTo,
  summarize,
} from './pendingQueue';
import { useIsNarrow } from '../../hooks/useMediaQuery';
import useInlineNotesModel from '../Editor/useInlineNotesModel';
import RoleTabs from './RoleTabs';
import MessageList from './MessageList';
import RecapReference from './RecapReference';
import HistoryPanel from './HistoryPanel';
import EmptyState from '../EmptyState';

const CLEARED_FINDINGS_STORAGE_KEY = 'ct:cleared-findings';

function readClearedFindingKeys() {
  try {
    const raw = JSON.parse(localStorage.getItem(CLEARED_FINDINGS_STORAGE_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw : []);
  } catch {
    return new Set();
  }
}

/**
 * AI 侧边栏。
 *
 * 与 AI 的对话走 SSE：token 实时上屏，模型给出结构化 action 后，
 * 由用户在 ActionCard 上点「应用到正文」才真的写进稿子——AI 不该擅自改稿。
 */
export default function AssistantSidebar() {
  const {
    work,
    chapter,
    chapters,
    chapterEpoch,
    blocks,
    roleKey,
    conversationId,
    messages,
    sending,
    streaming,
    notice,
    dispatch,
    updateBlock,
    insertBlock,
    removeBlock,
    setBlocks,
    replaceBlocks,
  } = useWorkspace();

  const [roles, setRoles] = useState([]);
  const [input, setInput] = useState('');
  // 本章任务书：写作台的开写入口。按章保存在 localStorage，
  // 切章自动带出本章大纲/上一章人物/作品字数口径。
  const [task, setTask] = useState(() => emptyChapterTask());
  // 任务书的展开状态。平时由作者自己点开收起；建章卡点「建章并开写」时
  // 由 ct:open-task-sheet 事件摊开，作者接着填「这一章要发生什么」。
  const [taskSheetOpen, setTaskSheetOpen] = useState(false);
  // 空章第一屏（我先写 / 三问）用的人物卡。
  const [characters, setCharacters] = useState([]);
  // 三问的答案与进度由侧栏持有：从「回开工卡」「回任务书」退回来时答案不丢，
  // 切章也会按章恢复（存 localStorage，与任务书同一套口径）。
  const [kickoff, setKickoff] = useState(() => emptyKickoffState(null));
  // 从后续环节退回开工卡时用弹窗展示，不把已经生成的对话清掉。
  const [kickoffModalOpen, setKickoffModalOpen] = useState(false);
  // 这一章已有正文时，第二次整章生成先问覆盖还是续写。
  const [modePrompt, setModePrompt] = useState(null);
  // 作者选了「我先写」的章节 id：这一章上不再摆开写入口，
  // 换章或正文有内容后自然也不再出现。
  const [kickoffOffFor, setKickoffOffFor] = useState('');
  // 待定稿全屏预览：只记打开的是哪条消息（id），不复制一份待定稿进 state，
  // 否则全屏和右栏卡片会各存一份勾选，写进正文时对不上。
  const [draftFullFor, setDraftFullFor] = useState('');
  // 资料员现场查：一次查完的结果面板。null 表示没查过/已关闭。
  // 只存这一次的结果，切章或关闭即丢弃，不进对话历史。
  const [research, setResearch] = useState(null);
  const [researchSaved, setResearchSaved] = useState([]);
  const researchSeqRef = useRef(0);
  // 中断进度：切章、以及每次生成结束（done/error）后重拉一次。
  const [resumeTick, setResumeTick] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyCloseTimerRef = useRef(null);
  const openHistory = useCallback(() => {
    clearTimeout(historyCloseTimerRef.current);
    setHistoryOpen(true);
  }, []);
  const scheduleCloseHistory = useCallback(() => {
    clearTimeout(historyCloseTimerRef.current);
    historyCloseTimerRef.current = setTimeout(() => setHistoryOpen(false), 180);
  }, []);
  const isNarrow = useIsNarrow();
  // 右栏只读这一份批注模型：一行计数与跳转，逐条处理在正文气泡里。
  const { model: inlineModel } = useInlineNotesModel();
  const notesByMessage = useMemo(() => {
    const map = new Map();
    (inlineModel.notes || []).forEach((note) => {
      const key = String(note.messageId || '');
      if (!key) return;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(note);
    });
    return map;
  }, [inlineModel]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const abortRef = useRef(null);
  const listRef = useRef(null);
  // 交接卡切完角色要把光标放进输入框：草稿已预填，作者接着改。
  const inputRef = useRef(null);
  // 停止按钮的三态：idle（可停）→ stopping（正在中断）→ stopped（已停，短暂显示）。
  // 中断是瞬间完成的，只在 sending 上做二元切换的话，作者点下去只会看到
  // 按钮"啪"地变回发送，看不出到底停没停。
  const [stopPhase, setStopPhase] = useState('idle');
  const stopTimerRef = useRef(null);
  // 流式累加器：token 回调闭包里的 streaming 永远是旧值，必须用 ref 累
  const streamBufRef = useRef('');
  // 工具过程累积器。事件回调闭包里的 msg 永远是旧快照，
  // 直接读 msg.toolTrace 会丢掉前面几次调用——必须用 ref 累。
  const toolTraceRef = useRef([]);
  // 长期记忆由 agent 自动决定：写作时默认带回前情，不再让作者调开关。
  const useMemory = true;
  const [activeFindingKey, setActiveFindingKey] = useState('');
  // 已采纳的意见：批量/单条成功后都记在这里，避免重复发给写手
  const [adoptedFindingKeys, setAdoptedFindingKeys] = useState(() => new Set());
  // 筛选是面板级的：切换条固定在消息区上方，不跟着消息滚走。
  const [findingFilter, setFindingFilter] = useState('open');
  // 失效意见由作者手动清除。提升到面板层，固定筛选条的计数和卡片列表
  // 才共用同一份数据，不会出现「条数对不上」。
  const [clearedFindingKeys, setClearedFindingKeys] = useState(readClearedFindingKeys);
  const clearFinding = useCallback((key) => {
    if (!key) return;
    setClearedFindingKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      try {
        localStorage.setItem(CLEARED_FINDINGS_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        /* 本地存储不可用时只丢「刷新后不再出现」这一点 */
      }
      return next;
    });
  }, []);
  // 消息自动滚底时读这份镜像：只在「新消息到达」时判断要不要让位，
  // 不把 activeFindingKey 放进依赖，否则关掉定位条也会把列表拽回底部。
  const activeFindingRef = useRef('');
  const { message: toast, modal } = AntApp.useApp();

  // ---- 分章恢复 ----
  //
  // 对话只存在 reducer 里，离开写作页（路由卸载 / 刷新）就没了。
  // 服务端按作品存会话，消息本身能重新拉；「哪一章对应哪条会话」
  // 记在 localStorage（conversationStore），这里负责切章时换回来。
  //
  // 同一次访问里切走再切回，优先用内存缓存：服务端回放拿不到
  // 本地才有的状态（采纳后的 applied、尚未落库的系统消息），
  // 从缓存恢复才不会把作者刚确认过的卡片重置回未采纳。
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const rolesRef = useRef(roles);
  rolesRef.current = roles;

  const chapterKey =
    work?.id && chapter?.id ? `${work.id}:${chapter.id}` : '';
  const chapterCacheRef = useRef(new Map());
  const currentChapterKeyRef = useRef('');
  // 已经为「哪一章的第几次装载」恢复过。同一章被重新装载时 epoch 会变，
  // 需要再恢复一次；只是重渲染则不会重复拉取。
  const restoredRef = useRef('');
  const restoreSeqRef = useRef(0);
  // 当前展示的是哪一章：done 到达时要据此判断作者有没有切走。
  // store 里的 conversationId 属于「正在看的那一章」，生成中切章后
  // 不能把上一章的会话 id 写进去，否则下一句会接到别人的会话上。
  const activeChapterIdRef = useRef('');
  activeChapterIdRef.current = chapter?.id || '';
  // 这一轮正在给哪一章生成（没有生成时为空）。
  const sendingChapterIdRef = useRef('');
  // ---- 生成中的排队发送 ----
  //
  // 一轮生成要几分钟，期间输入框不再禁用：作者说的话先进队列，
  // 本轮正常结束后按顺序自动发出。只做客户端排队——一次 /chat 是
  // 一条单向 SSE 流，服务端收不到中途输入，所以不做真全双工。
  const [pendingQueue, setPendingQueue] = useState([]);
  const pendingRef = useRef(pendingQueue);
  pendingRef.current = pendingQueue;
  // 上一轮的结局：ok / aborted / failed。只有 ok 才自动发下一条，
  // 中断或出错时把队列交给作者决定，避免一条接一条地失败。
  const roundOutcomeRef = useRef('');
  // 作者点过「停止」后暂时不自动发送，等他在提示条上点「发送」。
  const [flushPaused, setFlushPaused] = useState(false);

  useEffect(() => {
    if (!chapterKey) return undefined;
    // 章节必须属于当前作品。换作品时 work 先到、chapter 还是上一章的，
    // 这中间如果按「新作品 + 旧章」去恢复，会把别的作品的对话绑到旧章上。
    if (chapter.work_id && work.id && chapter.work_id !== work.id) return undefined;

    // 正在生成时不切会话：作者的这一轮回答还在往这条对话里写。
    // 只挡「正在生成的那一章」——作者中途切到别的章，那一章自己的历史
    // 必须立刻恢复，否则要在空栏里干等到这一轮生成结束；
    // 回到正在生成的那一章则继续等 done，避免拉到「只有提问」的半截记录。
    if (sending && sendingChapterIdRef.current === chapter?.id) return undefined;

    const mark = `${chapterKey}:${chapterEpoch || 0}`;
    if (restoredRef.current === mark) return undefined;

    // 先记住刚离开的那一章，切回来时连采纳状态一起还原。
    // 只在确实还留着消息时才缓存：切章时 store 已经先把 messages 清空了，
    // 这里读到的若已是空数组，存下去等于把这一章记成「没有对话」，
    // 切回来会命中这条空缓存、不再去服务端拉，表现为对话丢失。
    if (currentChapterKeyRef.current && messagesRef.current.length > 0) {
      chapterCacheRef.current.set(currentChapterKeyRef.current, {
        conversationId: conversationIdRef.current,
        messages: messagesRef.current,
      });
    }
    currentChapterKeyRef.current = chapterKey;
    restoredRef.current = mark;

    const cached = chapterCacheRef.current.get(chapterKey);
    if (cached) {
      dispatch({
        type: 'conversation/load',
        conversationId: cached.conversationId,
        messages: cached.messages,
        // 另一章还在生成：这是切章带来的恢复，不是生成结束
        keepSending: true,
      });
      return undefined;
    }

    const seq = ++restoreSeqRef.current;
    let alive = true;

    restoreChapterConversation({
      workId: work.id,
      chapterId: chapter.id,
      roles: rolesRef.current,
    }).then((restored) => {
      // 连点两章时只认最后一次；卸载后也不再回写
      if (!alive || seq !== restoreSeqRef.current) return;
      dispatch({
        type: 'conversation/load',
        conversationId: restored.conversationId,
        messages: restored.messages,
        // 同上：别把还在跑的那一轮当作结束
        keepSending: true,
      });
      // 沿用这条对话最后用的角色，接着问不会突然换人设
      if (restored.lastRoleKey) {
        dispatch({ type: 'role/set', roleKey: restored.lastRoleKey });
      }
    });

    return () => {
      alive = false;
    };
  }, [chapterKey, chapterEpoch, sending, work?.id, chapter?.id, dispatch]);

  // 新开/清空对话时，这一章的指针也要作废——否则下次进来又恢复出旧对话
  const forgetChapterConversation = useCallback(() => {
    if (!work?.id || !chapter?.id) return;
    clearChapterConversation(work.id, chapter.id);
    if (chapterKey) chapterCacheRef.current.delete(chapterKey);
  }, [work?.id, chapter?.id, chapterKey]);

  // 角色列表
  useEffect(() => {
    let alive = true;
    fetch('/api/ai/roles', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : []))
      .then((data) => alive && setRoles(Array.isArray(data) ? data : []))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    activeFindingRef.current = activeFindingKey;
  }, [activeFindingKey]);

  // 消息滚动到底。
  // 正在核对某条审稿意见时不抢滚动位置：否则新消息一到，
  // 列表会被拽回底部，作者刚点中的那条又看不见了。
  useEffect(() => {
    if (activeFindingRef.current) return;
    if (listRef.current) {
      listRef.current.scrollTop = listRef.current.scrollHeight;
    }
  }, [messages, streaming]);

  // 滚到待确认的卡片。
  //
  // 专注模式退出时，作者点「去看看」——那时候右栏可能刚展开，
  // 消息列表还停在顶部，看不到那张卡在哪。
  //
  // 用 block: 'start' 而不是 'center'：卡片里是 AI 写的整段正文，
  // 可能比视口还高。居中的话上下都超出屏幕，作者看到的还是读不到重点。
  // 贴顶对齐刚好把「改写 / 续写 / 插入」标签和「应用到正文」按钮露出来。
  //
  // 用 window 事件而不是 props：触发方在 Workspace 的 toast 里，
  // 而 Sidebar 拿不到 Workspace 的局部状态。走事件省一次改造。
  const scrollToPending = useCallback(() => {
    const pending = pendingActions(messages).pop();
    if (!pending) return;
    const el = listRef.current?.querySelector(`[data-msg-id="${pending.id}"]`);
    el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    const onScrollToPending = () => scrollToPending();
    window.addEventListener('ct:scroll-to-pending', onScrollToPending);
    return () => window.removeEventListener('ct:scroll-to-pending', onScrollToPending);
  }, [scrollToPending]);

  const activeRole = roles.find((r) => r.key === roleKey);

  // 审稿意见的锚点按当前正文实时算：作者改稿后位置会变，不落库快照。
  const criticFindings = useMemo(
    () => collectCriticFindings(messages, blocks),
    [messages, blocks]
  );

  const findingsByMessage = useMemo(() => {
    const map = new Map();
    criticFindings.forEach((finding) => {
      if (!map.has(finding.messageId)) map.set(finding.messageId, []);
      map.get(finding.messageId).push(finding);
    });
    return map;
  }, [criticFindings]);

  /** 当前定位的那条意见：交接卡要把它一起带过去。 */
  const activeFinding = useMemo(() => {
    if (!activeFindingKey) return null;
    for (const list of findingsByMessage.values()) {
      const hit = list.find((finding) => finding.key === activeFindingKey);
      if (hit) return hit;
    }
    return null;
  }, [activeFindingKey, findingsByMessage]);

  // 固定筛选条的计数：与卡片列表用同一套过滤规则（清除、已处理、已采纳）。
  const findingStats = useMemo(() => {
    const adopted =
      adoptedFindingKeys instanceof Set
        ? adoptedFindingKeys
        : new Set(Array.isArray(adoptedFindingKeys) ? adoptedFindingKeys : []);
    const visible = criticFindings.filter(
      (finding) => !clearedFindingKeys.has(finding.key) && !finding.handled
    );
    return {
      total: visible.length,
      // 忽略过的不再算待办，但仍留在「已忽略」里可回看理由。
      open: visible.filter((f) => f.status !== 'stale' && !adopted.has(f.key) && !isIgnored(f)).length,
      adopted: visible.filter((f) => adopted.has(f.key) && !isIgnored(f)).length,
      stale: visible.filter((f) => f.status === 'stale' && !isIgnored(f)).length,
      ignored: visible.filter((f) => isIgnored(f)).length,
    };
  }, [criticFindings, clearedFindingKeys, adoptedFindingKeys]);

  /**
   * 发起一次对话。
   *
   * options.excludeRefIds   作者剔除的记忆条目（重新生成时带上）
   * options.replaceMessageId 被替换掉的助手消息（服务端 id）
   * options.reuseAssistantId 复用哪条助手气泡（重新生成时不新建气泡）
   * options.roleKey          本轮强制用的角色（采纳审稿意见时固定为写手）
   */
  const send = useCallback(
    async (text, options = {}) => {
      const {
        excludeRefIds = [],
        replaceMessageId = '',
        reuseAssistantId = '',
        roleKey: sendRoleKey = roleKey,
        resumePlanId = '',
        chosenLabel = '',
        // 自动续发的上一轮排队消息不能清空输入框：作者可能正在打下一句。
        keepInput = false,
        // 本章任务书：只在本轮携带，不进入聊天记录（消息里只有那句提问）。
        chapterTask = null,
        // 中断续跑：让服务端接上次的进度，只补未写完的拍。
        resumeGeneration = false,
        // 第二次整章生成：'overwrite' 覆盖 / 'continue' 续写 / '' 第一次写。
        chapterMode = '',
      } = options;
      const sendRole = roles.find((r) => r.key === sendRoleKey) || activeRole;

      const content = (text ?? input).trim();
      if (!content || sending) return;

      // 新的一轮开始：把上一轮的「已停止」收尾提示收掉。
      if (stopTimerRef.current) clearTimeout(stopTimerRef.current);
      setStopPhase('idle');

      // 重新生成：沿用原来的用户气泡与助手气泡，只换内容。
      // 新建一对气泡会让对话流里出现"同一个问题问了两遍"。
      const isRegen = Boolean(reuseAssistantId);

      // 本轮新插入的用户气泡。服务端回消息 id 时要靠它对上号——
      // 「记入记忆」要的是服务端 id，不是本地这个临时 id。
      let userBubbleId = '';

      if (!isRegen) {
        if (!keepInput) setInput('');
        userBubbleId = `u-${Date.now()}`;
        dispatch({
          type: 'message/add',
          message: {
            id: userBubbleId,
            role: 'user',
            content,
            // 记下这一问出自哪一章：换章后消息仍留在右栏，
            // 但要能认出它属于哪一章
            chapterId: chapter?.id || '',
          },
        });
      }

      const assistantId = isRegen ? reuseAssistantId : `a-${Date.now()}`;
      const assistantMsg = {
        id: assistantId,
        role: 'assistant',
        roleKey: sendRoleKey,
        content: '',
        action: 'none',
        reason: '',
        citations: [],
        findings: [],
        // 角色名只取文字：图标由 RoleMark 按 key 画，服务端 emoji 不参与渲染
        roleLabel: sendRole ? sendRole.name : '',
        applied: false,
        // 规划与章末检查的结构化结果：卡片上用小徽标展示，
        // 不塞进正文，也不改变正文列宽。
        beatCheck: null,
        // 写后质量自检结果：流式返回时由 action 事件补上。
        qualityReview: null,
        planDegraded: '',
        anchorViolations: [],
        // 这一条出自哪一章。换章后消息仍留在右栏，
        // 采纳/撤销要据此判断能不能落进当前章。
        chapterId: chapter?.id || '',
        // 记住这次问了什么：重新生成时要拿它重发
        prompt: content,
        // 这一轮的任务书与生成方式：重新生成 / 只重写这段时沿用，
        // 不能因为重发一次就丢掉作者填的约束。
        chapterTask: chapterTask || null,
        chapterMode: chapterMode || '',
        memoryRefs: [],
        memoryDegraded: false,
        memoryReason: '',
        // 工具过程：AI 自己翻出来的东西，作者要能核对
        toolTrace: [],
        // 关键抉择暂停点（HP12）：拍表已生成、正文未开写时挂出来的选项
        planPause: null,
        chosenLabel: '',
        planAbandoned: false,
        // 消息字段叫 excludedRefIds（已剔除列表），入参叫 excludeRefIds，
        // 这里必须显式赋值：写成简写会引用一个不存在的变量，点发送直接 ReferenceError。
        excludedRefIds: excludeRefIds,
        regenerating: isRegen,
      };

      // 暂停点恢复：气泡上保留「已选：X」，面板由新一轮的 plan_ready 重新决定。
      if (resumePlanId) {
        assistantMsg.chosenLabel = chosenLabel;
        assistantMsg.planPause = null;
        assistantMsg.planAbandoned = false;
      }

      if (isRegen) {
        dispatch({ type: 'message/update', id: assistantId, patch: assistantMsg });
      } else {
        dispatch({ type: 'message/add', message: assistantMsg });
      }
      dispatch({ type: 'sending/set', sending: true });
      dispatch({ type: 'streaming/set', streaming: '' });

      const controller = new AbortController();
      abortRef.current = controller;
      streamBufRef.current = '';
      toolTraceRef.current = [];
      // 记下这一轮在给哪一章生成：作者切走后，别的章的历史该恢复就恢复，
      // 不用在空栏里干等到这一轮结束。
      sendingChapterIdRef.current = chapter?.id || '';
      // 本次请求有没有拿到过实质回复。
      // 流正常结束却没收到 action 事件时，占位消息会一直是空的——
      // 必须兜底给作者一句看得见的话，不能留一个空气泡。
      let gotReply = false;
      let aborted = false;
      // 批量采纳要据此决定「是否标记已采纳」：失败整批都不标
      let failed = false;

      // 指针不能等 done 才写：消息刚出现作者就可能切章、刷新、关页面，
      // 那时流被中断，done 永远到不了，这一章下次进来就是空的。
      // 绑定对象在这里就固定「作品 + 发起的章」，之后作者切到哪一章，
      // 指针也只写回这一章。
      const binding = createConversationBinding({
        workId: work?.id,
        chapterId: chapter?.id,
        conversationId,
      });

      try {
        // 发送前先记下作品现有会话，第一次发问要靠它认出新建的那条
        await binding.start();
        await streamPost(
          '/api/ai/chat',
          {
            message: content,
            workId: work?.id,
            chapterId: chapter?.id,
            roleKey: sendRoleKey,
            conversationId,
            scope: 'chapter',
            blocks,
            useMemory,
            excludeRefIds,
            replaceMessageId,
            resumePlanId,
            // 任务书只在这一轮随请求提交：空任务书不发这个字段，旧链路不变。
            ...(chapterTask ? { chapterTask } : {}),
            ...(resumeGeneration ? { resumeGeneration: true } : {}),
            ...(chapterMode ? { chapterMode } : {}),
          },
          (event) => {
            // 第一个事件到时，服务端的会话行已经建好了：
            // 借这一刻把「本章用的是哪条会话」认下来，别等 done。
            binding.onEvent(event);
            if (event.type === 'token') {
              streamBufRef.current += event.content;
              // 作者可能已经切到别的章：这段正文属于发起的那一章，
              // 不能流进当前章的栏里。
              if (activeChapterIdRef.current === (chapter?.id || '')) {
                dispatch({
                  type: 'streaming/set',
                  streaming: streamBufRef.current,
                });
              }
            } else if (event.type === 'notice') {
              dispatch({ type: 'notice/set', notice: event.content });
            } else if (event.type === 'memory') {
              // 记忆事件在第一个 token 之前到：作者先看到"参考了什么"，
              // 再看到答案。
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  memoryRefs: event.refs || [],
                  memoryDegraded: !!event.degraded,
                  memoryReason: event.reason || '',
                },
              });
            } else if (event.type === 'agent_thinking') {
              // 进入多步循环的信号。作者此刻还看不到任何 token，
              // 没有这个提示就只有一个不动的空占位。
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: { thinking: event.label || '正在判断需要查什么' },
              });
            } else if (event.type === 'tool_start') {
              toolTraceRef.current = [
                ...toolTraceRef.current,
                { tool: event.tool, label: event.label, status: 'running' },
              ];
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: { thinking: '', toolTrace: toolTraceRef.current },
              });
            } else if (event.type === 'tool_done') {
              // tool_done 是把 tool_start 那一条**补全**，不是新增一条。
              // 两次都往后追加的话，过程条里会出现两行「伏笔盘点」——
              // 一行永远停在"正在跑"，作者会以为卡住了。
              const done = {
                tool: event.tool,
                label: event.label,
                status: 'done',
                summary: event.summary || '',
                detail: event.detail || [],
                degraded: !!event.degraded,
                error: event.error || '',
              };
              const idx = toolTraceRef.current.findIndex(
                (t) => t.tool === event.tool && t.status === 'running'
              );
              if (idx >= 0) {
                toolTraceRef.current = toolTraceRef.current.map((t, i) =>
                  i === idx ? done : t
                );
              } else {
                toolTraceRef.current = [...toolTraceRef.current, done];
              }
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: { toolTrace: toolTraceRef.current },
              });
            } else if (event.type === 'action') {
              gotReply = true;
              dispatch({
                type: 'streaming/set',
                streaming: '',
              });
              // 整章起稿先落进「待定稿」：按段落拆开，默认全接受，
              // 作者逐段取舍后才写进正文。改写（replace）仍是整块操作，
              // 不在这里拆段——那是行内改写，不是一章正文。
              const stagedDraft =
                (event.action === 'append' || event.action === 'insert') &&
                sendRoleKey === 'writer'
                  ? createDraft(event.content, { chapterMode })
                  : null;
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  content: event.content,
                  action: event.action,
                  ...(stagedDraft
                    ? {
                        staged: stagedDraft,
                        draftApplied: false,
                        chapterMode,
                        stagedAction: event.action,
                        stagedTarget: event.target || '',
                      }
                    : {}),
                  // target 指向正文里的块 ID，写回时要靠它定位，
                  // 漏了就会写错段落
                  target: event.target,
                  reason: event.reason,
                  citations: event.citations,
                  // 审稿人的结构化锚点。旧后端没有这个字段时保持空数组，
                  // 前端照旧按纯文本渲染。
                  findings: Array.isArray(event.findings) ? event.findings : [],
                  // 节拍覆盖与规划降级：只做结构化徽标，不改正文。
                  beatCheck: event.beatCheck || null,
                  // 写后质量自检结果；未触发时保持 null，卡片不出现。
                  qualityReview: event.qualityReview || null,
                  planDegraded: event.planDegraded || '',
                  // 形态缺口与后台修订：正文照常交付，修订任务在后台跑。
                  shapeShortfall: Array.isArray(event.shapeShortfall)
                    ? event.shapeShortfall
                    : [],
                  shapeRepair: event.shapeRepair || null,
                  // 工具过程的最终态：以 action 事件里的 skills 为准，
                  // 它是落库的同一份数据，重载消息时也能恢复。
                  //
                  // 但必须按技能名**合并**，不能整体替换：
                  // 流式阶段 tool_done 已经写进来的章节明细与失败原因，
                  // 一旦这里换成一份精简列表就被冲掉了，
                  // 作者点开过程条只会看到一行技能名。
                  toolTrace: event.skills && event.skills.length
                    ? event.skills.map((s) => {
                        const prev = toolTraceRef.current.find((t) => t.tool === s.tool) || {};
                        return {
                          ...prev,
                          ...s,
                          // skills 里 detail 为空数组时，保留流式阶段收到的那份
                          detail: s.detail && s.detail.length ? s.detail : (prev.detail || []),
                          error: s.error || prev.error || '',
                          status: 'done',
                        };
                      })
                    : toolTraceRef.current,
                  // 回答已经落地，占位提示要撤掉，否则它会一直挂在气泡上
                  thinking: '',
                },
              });
            } else if (event.type === 'anchor_violation') {
              // 章末锚点检查的冲突列表。单独事件先到，
              // 存到消息上，卡片的「史实冲突」徽标再点开看原句与定位。
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  anchorViolations: Array.isArray(event.violations) ? event.violations : [],
                },
              });
            } else if (event.type === 'plan_review') {
              // 动笔前的计划评审结论。通过时只是一行状态；未通过时紧接着
              // 会来 plan_ready（本轮不开写），面板里的 details 由它带上。
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  planReview: {
                    pass: event.pass !== false,
                    summary: event.summary || '',
                    stats: event.stats || null,
                    replans: Number(event.replans) || 0,
                    findings: Array.isArray(event.findings) ? event.findings : [],
                  },
                },
              });
            } else if (event.type === 'plan_ready') {
              // 拍表已生成、正文还没开写（HP12）：把抉择面板挂在这条气泡上。
              // 必须把 gotReply 置真，否则收尾逻辑会把它当成「没收到回复」，
              // 用一句失败提示盖掉面板。
              gotReply = true;
              dispatch({ type: 'streaming/set', streaming: '' });
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  thinking: '',
                  planPause: {
                    planId: event.planId,
                    beatId: event.beatId || '',
                    goal: event.goal || '',
                    options: Array.isArray(event.options) ? event.options : [],
                    beats: Array.isArray(event.beats) ? event.beats : [],
                    // 计划评审未过时带着完整结论：作者要知道停在哪、为什么停。
                    review: event.review || null,
                  },
                },
              });
              // 编辑区的「事件链」入口同步刷新，作者不用重新展开才能看到。
              window.dispatchEvent(
                new CustomEvent('ct:story-chain-changed', {
                  detail: {
                    chapterId: event.chapterId || chapter?.id || '',
                    planId: event.planId,
                  },
                })
              );
            } else if (event.type === 'story_plan') {
              // 事件链已生成（无论是否停在抉择点）：通知编辑区刷新入口。
              window.dispatchEvent(
                new CustomEvent('ct:story-chain-changed', {
                  detail: {
                    chapterId: event.chapterId || chapter?.id || '',
                    planId: event.planId,
                    source: event.source || '',
                  },
                })
              );
            } else if (event.type === 'done') {
              // 作者在生成中途切去了别的章：这条会话属于发起的章，
              // 不能写进当前章的 store，等切回来按指针恢复即可。
              if (activeChapterIdRef.current === (chapter?.id || '')) {
                dispatch({
                  type: 'conversation/set',
                  conversationId: event.conversationId,
                });
              }
              // 记住这一章用的是哪条会话：刷新或离开再回来据此恢复。
              // 绑定对象固定的是「发起的章」，作者中途切走也不会写错。
              binding.finish(event.conversationId);
              // 记住服务端的助手消息 id：下次重新生成要靠它替换旧回答
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: {
                  serverMessageId: event.messageId || '',
                  regenerating: false,
                  // done 里再带一份冲突列表，避免事件顺序变化时漏掉徽标
                  ...(Array.isArray(event.anchorViolations)
                    ? { anchorViolations: event.anchorViolations }
                    : {}),
                  // 形态缺口与修订任务：事件顺序变化时也不丢面板。
                  ...(Array.isArray(event.shapeShortfall)
                    ? { shapeShortfall: event.shapeShortfall }
                    : {}),
                  ...(event.shapeRepair ? { shapeRepair: event.shapeRepair } : {}),
                },
              });
              // 用户消息的服务端 id 同样要留着：作者可以给自己的提问
              // 点「记入记忆」。重新生成时这条提问是复用的，id 不变。
              if (userBubbleId && event.userMessageId) {
                dispatch({
                  type: 'message/update',
                  id: userBubbleId,
                  patch: { serverMessageId: event.userMessageId },
                });
              }
              // 草稿提案由服务端在 done 之后异步识别落库，这里补两次刷新，
              // 让左栏/右侧待确认区不用等下一次操作才看见。
              // 同时重拉一次中断进度：这一轮如果又中断了，提示要立刻出现；
              // 正常交付时服务端已清行，提示自动消失。
              setResumeTick((tick) => tick + 1);
              window.setTimeout(() => {
                window.dispatchEvent(new CustomEvent('ct:proposals-changed'));
              }, 4000);
              window.setTimeout(() => {
                window.dispatchEvent(new CustomEvent('ct:proposals-changed'));
              }, 10000);
            } else if (event.type === 'error') {
              gotReply = true;
              failed = true;
              dispatch({
                type: 'streaming/set',
                streaming: '',
              });
              const detail = event.message || 'AI 调用失败';
              dispatch({
                type: 'notice/set',
                error: detail,
              });
              dispatch({
                type: 'message/update',
                id: assistantId,
                patch: { content: `调用失败：${detail}`, regenerating: false },
              });
              // 失败也可能是断开在半路：重拉一次中断进度。
              setResumeTick((tick) => tick + 1);
            }
          },
          controller.signal
        );
      } catch (e) {
        if (e.name === 'AbortError') {
          // 作者主动点了「停止」：这不是故障，告诉他停在了哪儿就行。
          aborted = true;
          dispatch({
            type: 'message/update',
            id: assistantId,
            patch: { content: '已停止生成。', regenerating: false },
          });
        } else {
          gotReply = true;
          failed = true;
          dispatch({ type: 'notice/set', error: e.message });
          dispatch({
            type: 'message/update',
            id: assistantId,
            patch: { content: `调用失败：${e.message}`, regenerating: false },
          });
        }
      } finally {
        binding.dispose();
        // 流结束了，但既没收到 action 也没收到 error。
        // 说明连接在中途断掉了——给作者一句话，别留空白气泡。
        if (!gotReply && !aborted) {
          dispatch({
            type: 'message/update',
            id: assistantId,
            patch: { content: '连接中断，没有收到回复，请重试。', regenerating: false },
          });
        }
        dispatch({ type: 'sending/set', sending: false });
        dispatch({ type: 'streaming/set', streaming: '' });
        streamBufRef.current = '';
        sendingChapterIdRef.current = '';
        abortRef.current = null;
        // 记下这一轮的结局，决定排队里的下一条要不要自动发出：
        // 只有正常结束才自动续发；中断/出错时把队列交给作者。
        roundOutcomeRef.current = aborted ? 'aborted' : failed ? 'failed' : 'ok';
        if (aborted && pendingRef.current.length) setFlushPaused(true);
        // 停下来的这一下要留痕：先让「停止中」站住 0.4 秒（中断本身是瞬间的，
        // 不留这一下的话按钮会直接跳回发送，作者看不出点没点到），
        // 再显示「已停止生成」，2.2 秒后自动回到「发送」。
        if (aborted) {
          stopTimerRef.current = setTimeout(() => {
            setStopPhase('stopped');
            stopTimerRef.current = setTimeout(() => setStopPhase('idle'), 2200);
          }, 420);
        } else {
          setStopPhase('idle');
        }
      }

      return !failed && !aborted && gotReply;
    },
    [input, sending, dispatch, work, chapter, roleKey, conversationId, blocks, activeRole, roles, useMemory]
  );

  /**
   * 继续上次中断的整章起稿。
   *
   * 走同一个生成接口，只多带一个 resumeGeneration 标记：
   * 服务端读到进度行后只对剩余拍分组起稿，已有正文作为前文拼接，不从头重写。
   */
  const resumeGeneration = useCallback(() => {
    if (!chapter?.id) return;
    if (sending) {
      toast.info('这一轮生成结束后再继续');
      return;
    }
    // 续跑也是开写路径：任务书的硬约束要跟着这一轮一起提交。
    const payload = taskPayload(task);
    send('接着上次中断的地方写这一章', {
      resumeGeneration: true,
      ...(payload ? { chapterTask: payload } : {}),
    });
    setResumeTick((tick) => tick + 1);
  }, [chapter?.id, sending, send, task, toast]);

  /** 丢弃中断进度：服务端删掉那一行，提示随之消失。 */
  const discardGeneration = useCallback(async () => {
    if (!chapter?.id) return;
    try {
      await api.delete(`/chapters/${chapter.id}/generation`);
      toast.info('已丢弃上次的进度');
    } catch (e) {
      toast.error('丢弃没有生效，请稍后再试');
    } finally {
      setResumeTick((tick) => tick + 1);
    }
  }, [chapter?.id, toast]);

  /**
   * 正文「找茬」统一到右侧审稿面板。
   *
   * 章节头只负责把选中的那段递过来，意见由审稿人角色按同一套 findings 产出：
   * 不再弹一个只能读、不能定位也不能忽略的对话框。
   */
  useEffect(() => {
    const onReviewSelection = (event) => {
      const text = String(event.detail?.text || '').trim();
      if (!text) return;
      if (sending) {
        toast.info('这一轮生成结束后再审这段');
        return;
      }
      dispatch({ type: 'role/set', roleKey: 'critic' });
      send(
        `请以审稿人视角审下面这段，按条列出问题，不要改写：\n「${text}」`,
        { roleKey: 'critic' }
      );
    };
    window.addEventListener('ct:review-selection', onReviewSelection);
    return () => window.removeEventListener('ct:review-selection', onReviewSelection);
  }, [send, sending, dispatch, toast]);

  /**
   * 正文动作条「查资料」：把选中原文交给资料员现场查。
   *
   * 只查一次、只改面板，不改正文也不发对话消息。作者在结果里自己决定
   * 插引用 / 取事实 / 存素材。连续点击时只认最后一次（seq 守卫）。
   */
  useEffect(() => {
    const onResearchSelection = async (event) => {
      const selection = String(event.detail?.text || '').trim();
      if (!selection) return;
      const chapterId = String(event.detail?.chapterId || chapter?.id || '');
      const workId = String(event.detail?.workId || work?.id || '');
      const blockId = String(event.detail?.blockId || '');
      const seq = researchSeqRef.current + 1;
      researchSeqRef.current = seq;

      setResearchSaved([]);
      setResearch({
        loading: true,
        query: selection.slice(0, 60),
        items: [],
        error: '',
        notice: '',
        blockId,
        chapterId,
        workId,
      });
      // 资料员接手：作者能一眼看出这次是谁在查。
      dispatch({ type: 'role/set', roleKey: 'researcher' });

      try {
        const res = await api.post('/research/lookup', { workId, chapterId, selection });
        if (researchSeqRef.current !== seq) return;
        setResearch({
          ...res.data,
          loading: false,
          error: '',
          blockId,
          chapterId,
          workId,
        });
      } catch (e) {
        if (researchSeqRef.current !== seq) return;
        setResearch({
          loading: false,
          query: selection.slice(0, 60),
          items: [],
          error: e.response?.data?.error || '查资料失败，请稍后再试',
          notice: '',
          blockId,
          chapterId,
          workId,
        });
      }
    };
    window.addEventListener('ct:research-selection', onResearchSelection);
    return () => window.removeEventListener('ct:research-selection', onResearchSelection);
  }, [chapter?.id, work?.id, dispatch]);

  /**
   * 插入引用：在选中段之后插一个带来源的引用块。
   *
   * 结果属于另一章时不动笔——否则会把上一章的引用插到当前章里。
   */
  const insertResearchCitation = useCallback(
    (item, block) => {
      if (!block) return;
      if (research?.chapterId && chapter?.id && research.chapterId !== chapter.id) {
        toast.info('这条结果属于另一章，先切回那一章再插入');
        return;
      }
      insertBlock(insertionIndex(blocks, research?.blockId), createBlock('citation', block));
      toast.success('已插入引用，正文里带着来源');
    },
    [blocks, chapter?.id, insertBlock, research, toast]
  );

  /** 只取事实：写进本章任务书的「必须保留」，开写时随 chapterTask 提交。 */
  const useResearchFact = useCallback(
    (item) => {
      const line = factConstraint(item);
      if (!line) return;
      setTask((prev) => ({
        ...prev,
        mustKeep: appendMustKeep(prev.mustKeep, line),
      }));
      toast.success('已写进本章任务书的「必须保留」，开写时会带上');
    },
    [toast]
  );

  /** 存素材：按可信档走素材库同一套机械约束。 */
  const saveResearchMaterial = useCallback(
    async (item, payload) => {
      if (!payload) return;
      try {
        await api.post('/materials', payload);
        setResearchSaved((prev) => [...prev, item.id]);
        toast.success('已存进素材库');
      } catch (e) {
        toast.error(e.response?.data?.error || '存素材失败，请稍后再试');
      }
    },
    [toast]
  );

  /**
   * 角色交接卡：只切角色并把上下文放进输入框，绝不自动发送。
   *
   * 带过去的是当前章 + 当前定位的那条审稿意见；作者可以改掉草稿再发。
   */
  const applyHandoff = useCallback(
    (suggestion, msg) => {
      if (!suggestion) return;
      if (sending) {
        toast.info('这一轮生成结束后再交接');
        return;
      }
      if (msg?.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.info('这条回复出自另一章，先切回那一章再交接');
        return;
      }
      dispatch({ type: 'role/set', roleKey: suggestion.roleKey });
      // 审稿交接带完整上下文：章号、本章目标、正文最后一段、全部意见与必留项。
      // 只写「继续」时写手不知道从哪接，改出来往往重开一段。
      const lastParagraph = [...(blocks || [])]
        .reverse()
        .map((block) => String(block?.content || '').trim())
        .find(Boolean) || '';
      const draft = handoffDraft({
        suggestion,
        chapter,
        finding: activeFinding,
        findings: findingsByMessage.get(msg?.id) || msg?.findings || [],
        lastParagraph,
        goal: chapter?.outline || task.what,
        task,
      });
      setInput((prev) => (prev.trim() ? `${prev.trim()}\n${draft}` : draft));
      window.setTimeout(() => inputRef.current?.focus?.(), 0);
      toast.success(`已切到${suggestion.roleName}，内容已放进输入框，确认后再发送`);
    },
    [activeFinding, chapter, dispatch, sending, toast, findingsByMessage, blocks, task]
  );

  /**
   * 输入区的统一入口：能发就发，正在生成或队列里还压着消息就入队。
   *
   * 不直接调用 send 的理由是 send 在 sending 时直接 return，
   * 那样作者打了字按回车会毫无反应。这里把「排队」显式做出来，
   * 并记住入队时的章节与角色，切章后不会发错地方。
   */
  const submit = useCallback(
    (text) => {
      const content = (text ?? input).trim();
      if (!content) return;
      // 正在生成，或上一轮中断后队列还没清空：一律排到队尾，保持先后顺序。
      if (sending || pendingRef.current.length) {
        setPendingQueue((q) =>
          enqueue(q, {
            text: content,
            roleKey,
            chapterId: chapter?.id || '',
            chapterTitle: chapter?.title || '',
            createdAt: Date.now(),
          })
        );
        if (text === undefined) setInput('');
        return;
      }
      setFlushPaused(false);
      send(content);
    },
    [input, sending, roleKey, chapter?.id, chapter?.title, send]
  );

  /**
   * 本章任务书：切章时带出草稿。
   *
   * 先读本地存过的那一份，再按「本章大纲 / 上一章人物 / 作品字数口径」补空字段。
   * 只依赖章节 id：写作过程中 work 会因自动保存频繁变化，
   * 跟着它重跑会把作者正在敲的内容冲掉。
   */
  useEffect(() => {
    if (!chapter?.id) return;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(`ct:chapter-task:${chapter.id}`) || 'null');
    } catch (e) {
      saved = null;
    }
    setTask(autofillChapterTask({ current: saved, chapter, work }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter?.id]);

  /** 任务书按章留在本地：切走再回来不用重填。 */
  useEffect(() => {
    if (!chapter?.id) return;
    try {
      localStorage.setItem(`ct:chapter-task:${chapter.id}`, JSON.stringify(task));
    } catch (e) {
      // 本地存储写不进去（隐私模式/配额满）不影响开写。
    }
  }, [chapter?.id, task]);

  /** 上一章：后续章的三问要从上一章的未解线索起笔。 */
  const previousChapter = useMemo(() => {
    const list = Array.isArray(work?.chapters) ? work.chapters : [];
    const seq = Number(chapter?.seq);
    if (!Number.isFinite(seq)) return null;
    return list.find((item) => item && Number(item.seq) === seq - 1) || null;
  }, [work?.chapters, chapter?.seq]);

  /** 三问按章恢复：答案与进度一起存，退回上一步不会丢。 */
  useEffect(() => {
    if (!chapter?.id) return;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem(`ct:chapter-kickoff:${chapter.id}`) || 'null');
    } catch (e) {
      saved = null;
    }
    const base = emptyKickoffState(chapter);
    setKickoff(
      saved && typeof saved === 'object'
        ? {
            ...base,
            ...saved,
            answers: { ...base.answers, ...(saved.answers || {}) },
          }
        : base
    );
    // 只跟章节 id：写作过程中 work 频繁变化，不能把作者正在答的题冲掉。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chapter?.id]);

  useEffect(() => {
    if (!chapter?.id) return;
    try {
      localStorage.setItem(`ct:chapter-kickoff:${chapter.id}`, JSON.stringify(kickoff));
    } catch (e) {
      // 存不下不影响这一次开写。
    }
  }, [chapter?.id, kickoff]);

  // 建章卡「建章并开写」：把任务书摊开。监听挂在这里而不是任务书自身，
  // 因为第一册书建第一章时侧栏此前没有章节、任务书还没挂载，
  // 事件必须由一直在的侧栏接住，等章节到位后再带着展开状态渲染。
  useEffect(() => {
    const onOpenTaskSheet = () => setTaskSheetOpen(true);
    window.addEventListener('ct:open-task-sheet', onOpenTaskSheet);
    return () => window.removeEventListener('ct:open-task-sheet', onOpenTaskSheet);
  }, []);

  // 人物卡：三问的第二题从这里出选项（谁最想要、谁最怕）。
  // 卡片一有增删改就重拉一次，作者刚建完人物卡回来问问题时选项才是新的。
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (!work?.id) {
        setCharacters([]);
        return;
      }
      api
        .get('/characters', { params: { workId: work.id } })
        .then((res) => {
          if (alive) setCharacters(Array.isArray(res.data) ? res.data : []);
        })
        .catch(() => {
          if (alive) setCharacters([]);
        });
    };
    load();
    window.addEventListener('ct:cards-changed', load);
    return () => {
      alive = false;
      window.removeEventListener('ct:cards-changed', load);
    };
  }, [work?.id]);

  /**
   * 按任务书开写。
   *
   * 走 send 的正门，但把任务书作为结构化字段一并提交；
   * 任务书只影响这一轮，不进对话历史（消息里只有那一句人话）。
   *
   * 这一章已经有正文时先问「覆盖 / 续写」：第二次整章生成不能默认把
   * 作者写过的内容冲掉，也不能默默接在最后一段后面。
   *
   * @param {Object} [nextTask] 开写前刚补好的任务书（开工卡用）。
   *   此时 state 里的 task 还是旧值，必须直接用它，否则会按旧任务书发请求。
   */
  const commitStart = useCallback(
    (current, chapterMode) => {
      const payload = taskPayload(current);
      if (!payload) return;
      send(taskToMessage(current), {
        chapterTask: payload,
        keepInput: true,
        chapterMode,
      });
    },
    [send]
  );

  const startFromTask = useCallback(
    (nextTask) => {
      const current = nextTask || task;
      if (!chapter?.id) {
        toast.warning('先在左侧选一章');
        return;
      }
      if (!isTaskReady(current)) {
        toast.warning('先填「这一章要发生什么」');
        return;
      }
      if (sending) {
        toast.info('这一轮生成结束后再开写');
        return;
      }
      const hasContent = (blocks || []).some((block) =>
        String(block && block.content ? block.content : '').trim()
      );
      if (hasContent) {
        setModePrompt({ task: current });
        return;
      }
      commitStart(current, '');
    },
    [chapter?.id, task, sending, blocks, toast, commitStart]
  );

  /** 发出队首一条（同章才发）。队列的顺序就是作者说话的先后顺序。 */
  const flushHead = useCallback(() => {
    const q = pendingRef.current;
    const head = peek(q);
    if (!head || sending) return;
    if (!headBelongsTo(q, chapter?.id)) return;
    const { rest } = dequeue(q);
    setPendingQueue(rest);
    setFlushPaused(false);
    send(head.text, { roleKey: head.roleKey, keepInput: true });
  }, [sending, chapter?.id, send]);

  // 本轮正常结束后自动续发下一条；中断、出错、跨章时都不动，等作者决定。
  useEffect(() => {
    if (sending) return;
    if (flushPaused) return;
    if (roundOutcomeRef.current !== 'ok') return;
    if (!pendingRef.current.length) return;
    if (!headBelongsTo(pendingRef.current, chapter?.id)) return;
    // 只消费一次：flushHead 会把 sending 置回 true，避免同一结局重复触发。
    roundOutcomeRef.current = '';
    flushHead();
  }, [sending, flushPaused, chapter?.id, flushHead]);

  /**
   * 撤销一次剔除：删掉服务端排除行，把条目放回面板。
   */
  const undoExcludeMemory = useCallback(
    async (msg, entry) => {
      try {
        if (entry.exclusionId) {
          await api.delete(`/memories/exclusions/${entry.exclusionId}`);
        }
      } catch (err) {
        toast.error(mapError(err, '撤销失败，请稍后重试'));
        return;
      }
      if (msg?.id) {
        // toast 里的「撤销」按钮拿的是点击当时的消息快照；
        // 以 reducer 里的最新状态为准，避免把同一条 ref 放回两次。
        const latest = messagesRef.current?.find((row) => row.id === msg.id) || msg;
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: {
            memoryRefs: [...(latest.memoryRefs || []), entry.ref],
            excludedRefIds: (latest.excludedRefIds || []).filter((id) => id !== entry.refId),
            memoryExclusions: (latest.memoryExclusions || []).filter(
              (row) => row.refId !== entry.refId
            ),
          },
        });
      }
      toast.success('已撤销剔除');
    },
    [dispatch, toast]
  );

  /**
   * 剔除一条记忆（永久）。
   *
   * 以前只是本地标记，刷新 / 下一轮旧记忆又回来了。现在直接写服务端排除表：
   * 成功后立刻从本条消息的 memoryRefs 移除该条，摘要行累计「已剔除 N 条」。
   * 失败必须让作者看见，条目原样保留，不能静默。
   */
  const excludeMemory = useCallback(
    async (msg, ref) => {
      if (!work?.id) {
        toast.error('请先选择作品');
        return;
      }
      const item = {
        sourceType: ref.sourceType,
        sourceId: ref.sourceId,
        scope: 'chunk',
      };
      if (Number.isInteger(ref.chunkNo)) item.chunkNo = ref.chunkNo;
      if (ref.contentHash) item.contentHash = ref.contentHash;

      try {
        const res = await api.post('/memories/exclusions', {
          workId: work.id,
          items: [item],
        });
        const data = res.data || {};
        const excluded = Number(data.excluded || 0);
        const already = Number(data.already || 0);
        const missing = Number(data.missing || 0);
        // 什么都没落库（块查不到）不能当成功：条目留着，让作者看到真实原因。
        if (!excluded && !already) {
          toast.error({
            content: (
              <span data-testid="memory-error">
                {missing ? '这条记忆已经不存在，请刷新后再试' : '剔除失败，请稍后重试'}
              </span>
            ),
          });
          return;
        }
        const entry = {
          refId: ref.id,
          exclusionId: data.ids?.[0] || '',
          ref,
        };

        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: {
            memoryRefs: (msg.memoryRefs || []).filter((row) => row.id !== ref.id),
            excludedRefIds: [...(msg.excludedRefIds || []), ref.id],
            memoryExclusions: [...(msg.memoryExclusions || []), entry],
          },
        });

        toast.success({
          duration: 6,
          content: (
            <span>
              已剔除，之后不会再被 AI 引用
              {entry.exclusionId && (
                <Button
                  type="link"
                  size="small"
                  style={{ paddingInline: 6 }}
                  onClick={() => undoExcludeMemory(msg, entry)}
                >
                  撤销
                </Button>
              )}
            </span>
          ),
        });
      } catch (err) {
        toast.error({
          content: (
            <span data-testid="memory-error">
              {mapError(err, '剔除失败，请稍后重试')}
            </span>
          ),
        });
      }
    },
    [work?.id, dispatch, toast, undoExcludeMemory]
  );

  /**
   * 带着剔除名单重新生成这条回答。
   */
  const regenerate = useCallback(
    (msg) => {
      if (!msg?.prompt || sending) return;
      send(msg.prompt, {
        excludeRefIds: msg.excludedRefIds || [],
        replaceMessageId: msg.serverMessageId || '',
        reuseAssistantId: msg.id,
        // 这一问原本带着任务书 / 覆盖续写口径时，重发一次也要带上，
        // 否则作者一按「重新生成」，硬约束就悄悄消失了。
        ...(msg.chapterTask ? { chapterTask: msg.chapterTask } : {}),
        ...(msg.chapterMode ? { chapterMode: msg.chapterMode } : {}),
      });
    },
    [send, sending]
  );

  /**
   * 关键抉择暂停点（HP12）：作者选定方向后从断点继续。
   *
   * 先把选择写进 chapter_plans，再用同一句话重发一轮。服务端会复用
   * 已落库的拍表（不再规划），只把「本节拍已定」追加到写手 system。
   * optionId 为空表示按原计划放行。
   */
  const decidePlan = useCallback(
    async (msg, optionId) => {
      const pause = msg?.planPause;
      if (!pause || !msg.prompt || !chapter?.id || sending) return;
      try {
        const res = await fetch(
          `/api/chapters/${chapter.id}/plans/${pause.planId}/choose`,
          {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(optionId ? { optionId } : {}),
          }
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || '选择没有生效');
        }
        const chosenLabel = optionId
          ? ((pause.options || []).find((item) => item.id === optionId) || {}).label || ''
          : '';
        send(msg.prompt, {
          reuseAssistantId: msg.id,
          resumePlanId: pause.planId,
          chosenLabel,
        });
      } catch (e) {
        dispatch({ type: 'notice/set', error: e.message });
      }
    },
    [chapter?.id, dispatch, send, sending]
  );

  /**
   * 「改事件链」：展开编辑区的事件链面板。
   *
   * 不在侧栏里再做一套编辑器：作者改结构时需要看着正文和章节树，
   * 编辑区顶部那一条已经有完整的事件链表单。这里只负责把它打开并
   * 定位到当前章；保存后回到侧栏点「按这一版写」即可继续。
   */
  const editPlanChain = useCallback(
    (msg) => {
      const planId = msg?.planPause?.planId || '';
      window.dispatchEvent(
        new CustomEvent('ct:story-chain-changed', {
          detail: { chapterId: chapter?.id || '', planId, open: true },
        })
      );
      toast.info('改完保存，再点「按原计划写」，就会用你改后的版本。');
    },
    [chapter?.id, toast]
  );

  /** 放弃这次规划：不写正文，计划行留档。 */
  const abandonPlan = useCallback(
    async (msg) => {
      const pause = msg?.planPause;
      if (!pause || !chapter?.id || sending) return;
      try {
        const res = await fetch(
          `/api/chapters/${chapter.id}/plans/${pause.planId}/abandon`,
          { method: 'POST', credentials: 'include' }
        );
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || '放弃没有生效');
        }
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { planPause: null, planAbandoned: true },
        });
      } catch (e) {
        dispatch({ type: 'notice/set', error: e.message });
      }
    },
    [chapter?.id, dispatch, sending]
  );

  // ---- 整章待定稿：逐段取舍后再落笔 ----

  /** 勾选/取消一段。只动这条消息上的待定稿，不碰正文。 */
  const toggleDraftParagraph = useCallback(
    (msg, paragraphId) => {
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: toggleParagraph(msg.staged, paragraphId) },
      });
    },
    [dispatch]
  );

  /** 全接受 / 全拒绝。 */
  const setAllDraft = useCallback(
    (msg, accepted) => {
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: setAllAccepted(msg.staged, accepted) },
      });
    },
    [dispatch]
  );

  /**
   * 写入正文：只落被接受的段落，块类型按段落形态保留。
   *
   * 整次写入只记一个撤销点（replaceBlocks），并把写入前的整章块存在消息上，
   * 「撤销这次写入」据此逐字回到生成前。
   */
  const applyDraft = useCallback(
    (msg) => {
      if (!msg.staged || msg.draftApplied) return;
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再写入');
        return;
      }

      const result = applyDraftToBlocks(
        blocks,
        msg.staged,
        msg.stagedAction || msg.action,
        msg.stagedTarget || msg.target,
        // 第二次整章生成时作者选过覆盖：整章以新块替换，不接在旧正文后面。
        msg.chapterMode || ''
      );
      if (!result) {
        toast.warning('至少接受一段再写入');
        return;
      }

      const before = blocks;
      replaceBlocks(result.blocks);
      // 账本：整章写入按「哪几段变了」逐段记账。
      // 基线带的是写入前的整章块——写入之后服务端手里已经是新正文了。
      recordAiChanges({
        chapterId: chapter?.id,
        source: 'chapter',
        baselineBlocks: before,
        changes: changesBetweenBlocks(before, result.blocks).map((item) => ({
          ...item,
          reason: msg.reason || '',
          instruction: '',
        })),
      });
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          applied: true,
          draftApplied: true,
          // 生成前的整章快照：撤销时逐字还原，不靠 diff 反推。
          stagedSnapshot: before,
          snapshot: null,
        },
      });
      toast.success(`已写入 ${result.accepted} 段`);

      // 卡片沉淀：只扫被接受的那部分，拒绝的段落不该产生人物/设定提案。
      const acceptedText = result.blocks
        .filter((block) => result.insertedIds.includes(block.id))
        .map((block) => block.content)
        .filter(Boolean)
        .join('\n\n');
      if (work?.id && chapter?.id && acceptedText) {
        scanAdoptedBlock({
          workId: work.id,
          chapterId: chapter.id,
          blockId: result.insertedIds[0],
          text: acceptedText,
          originRef: msg.id,
        }).then((data) => {
          if (data?.proposals?.length) {
            window.dispatchEvent(new CustomEvent('ct:proposals-changed'));
          }
        });
      }
    },
    [blocks, replaceBlocks, dispatch, toast, work, chapter]
  );

  /** 撤销这次写入：整章块回到生成前的那一份。 */
  const revertDraft = useCallback(
    (msg) => {
      if (!msg.stagedSnapshot) return;
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再撤销');
        return;
      }
      replaceBlocks(msg.stagedSnapshot);
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { applied: false, draftApplied: false },
      });
      toast.info('已撤销，正文回到生成前');
      if (msg.id) dismissProposalsFrom(msg.id);
    },
    [replaceBlocks, dispatch, toast, chapter]
  );

  /**
   * 待定稿「重写这段」：只把这一段退回给写手，其余段落不动。
   *
   * 不直接改正文、也不重新生成整章：作者往往只对一两段不满意，
   * 重写整章会把已经满意的部分一起冲掉。
   */
  const rewriteDraftParagraph = useCallback(
    (msg, paragraph) => {
      const body = String(paragraph?.text || '').trim();
      if (!body) return;
      if (sending) {
        toast.info('这一轮生成结束后再重写');
        return;
      }
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再重写');
        return;
      }
      send(`只重写这一段，其余段落保持不动：\n${body}`, { roleKey: 'writer' });
    },
    [send, sending, toast, chapter?.id]
  );

  // 中间预览层点「重写这段」：事件从编辑区过来，发送逻辑仍留在侧栏，
  // 不把 send 再复制一份到编辑器里。
  useEffect(() => {
    const onRewriteDraftParagraph = (event) => {
      const { msgId, paragraphId } = event?.detail || {};
      const msg = messages.find((item) => item.id === msgId);
      const paragraph = msg?.staged?.paragraphs?.find((item) => item.id === paragraphId);
      if (msg && paragraph) rewriteDraftParagraph(msg, paragraph);
    };
    window.addEventListener('ct:rewrite-draft-paragraph', onRewriteDraftParagraph);
    return () =>
      window.removeEventListener('ct:rewrite-draft-paragraph', onRewriteDraftParagraph);
  }, [messages, rewriteDraftParagraph]);

  /** 待定稿「回生成前」：丢掉这一版待定稿，正文一个字都没动过。 */
  const discardDraft = useCallback(
    (msg) => {
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再操作');
        return;
      }
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { staged: null, draftApplied: false },
      });
      // 右栏的「回生成前」也要清掉本地草稿，刷新后不能又冒出来。
      forgetPendingDraft(chapter?.id, msg.serverMessageId || msg.id);
      toast.info('已回到生成前，正文没有改动');
    },
    [dispatch, toast, chapter?.id]
  );

  /** 待定稿「交给写手」：切到写手并把修改要求放进输入框，不自动发送。 */
  const handoffDraftToWriter = useCallback(
    (msg) => {
      if (sending) {
        toast.info('这一轮生成结束后再交接');
        return;
      }
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，先切回那一章再交接');
        return;
      }
      dispatch({ type: 'role/set', roleKey: 'writer' });
      const draftText = `退回重写这一版待定稿：保留情节，把啰嗦的段落收紧，对白加上潜台词。`;
      setInput((prev) => (prev.trim() ? `${prev.trim()}\n${draftText}` : draftText));
      window.setTimeout(() => inputRef.current?.focus?.(), 0);
      toast.success('已切到写手，要求已放进输入框');
    },
    [chapter?.id, dispatch, sending, toast]
  );

  /** 「改任务书再写」：只把任务书摊开，写不写由作者决定。 */
  const openTaskSheet = useCallback(() => {
    setTaskSheetOpen(true);
  }, []);

  /**
   * 审稿入口：只在审稿人角色下出现，且正文为空时禁用。
   *
   * 空章没有可审的文本，先让作者去写；这里只提示，不发请求。
   */
  const reviewChapter = useCallback(() => {
    if (!chapter?.id) return;
    const hasContent = (blocks || []).some((block) =>
      String(block && block.content ? block.content : '').trim()
    );
    if (!hasContent) {
      toast.info('正文还是空的，先写一段再让审稿人看');
      return;
    }
    if (sending) {
      toast.info('这一轮生成结束后再审');
      return;
    }
    send('请审这一章：按硬伤和建议分层，每条给出正文里的一字不差的原句。', {
      roleKey: 'critic',
    });
  }, [blocks, chapter?.id, send, sending, toast]);

  /**
   * 把 AI 的结构化输出写进正文。
   *
   * 落笔规则放在 applyPlan.js 里：target 可能是块 ID，也可能是原文片段，
   * 还得处理"整章还没有正文"这种情况。这里只负责执行算好的方案。
   *
   * 已经进入「整章待定稿」的回复不走这里：它由 applyDraft 逐段落笔，
   * 两条路径同时可用就会把同一份正文写两遍。
   */
  const applyAction = useCallback(
    (msg) => {
      // 会话跨章保留后，旧章的卡片仍留在右栏。
      // 采纳是按「当前章的 blocks」定位块与落笔的，跨章点下去会写错地方。
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再采纳');
        return;
      }
      const plan = planApply(blocks, msg.action, msg.target, msg.content);

      if (plan.kind === 'error') {
        toast.warning(plan.message);
        return;
      }

      let appliedBlockId = '';
      if (plan.kind === 'replace' || plan.kind === 'append') {
        appliedBlockId = plan.blockId;
        const before = blocks.find((b) => b.id === plan.blockId);
        // 账本：侧栏把 AI 的改写落进某一段，记一条行内改动。
        recordAiChanges({
          chapterId: chapter?.id,
          source: 'inline',
          baselineBlocks: blocks,
          changes: [
            {
              blockId: plan.blockId,
              blockIndex: blocks.findIndex((b) => b.id === plan.blockId),
              before: before ? before.content : '',
              after: plan.text,
              action: 'replace',
              reason: msg.reason || '',
              instruction: '',
            },
          ],
        });
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: {
            applied: true,
            snapshot: { id: plan.blockId, content: before ? before.content : '' },
          },
        });
        updateBlock(plan.blockId, { content: plan.text });
      } else if (plan.kind === 'insert') {
        const block = createBlock('paragraph', { content: plan.text });
        appliedBlockId = block.id;
        // 新插入的一段也要入账：改前为空，还原时整段删掉。
        recordAiChanges({
          chapterId: chapter?.id,
          source: 'inline',
          baselineBlocks: blocks,
          changes: [
            {
              blockId: block.id,
              blockIndex: plan.index,
              before: '',
              after: plan.text,
              action: 'insert',
              reason: msg.reason || '',
              instruction: '',
            },
          ],
        });
        insertBlock(plan.index, block);
        // 记下新块的 id：撤销时要把整块删掉，而不是只清空内容
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { applied: true, snapshot: { id: block.id, inserted: true } },
        });
      }

      toast.success('已写入正文');

      // 卡片沉淀：正文落地后异步识别这一段里的新人物/新设定/新情节。
      // 不 await、不报错——识别失败绝不能打断写作。
      // originRef 记下这条消息：撤销时按它把这一轮还没确认的提案一起作废。
      if (work?.id && chapter?.id && plan.text) {
        scanAdoptedBlock({
          workId: work.id,
          chapterId: chapter.id,
          blockId: appliedBlockId,
          text: plan.text,
          originRef: msg.id,
        }).then((data) => {
          if (data?.proposals?.length) {
            // 待确认只在左栏面板顶部显示：广播一次让角标与面板重拉，
            // 不再靠侧栏里的一份本地刷新令牌。
            window.dispatchEvent(new CustomEvent('ct:proposals-changed'));
          }
        });
      }
    },
    [blocks, updateBlock, insertBlock, dispatch, toast, work, chapter]
  );

  /**
   * 撤销一次应用：把被改的块退回原样。
   * 插入的新块要整个删掉——只清空内容的话，正文里会多出一个空段。
   */
  const revertAction = useCallback(
    (msg) => {
      // 整章待定稿写入的撤销走整章快照：它的 snapshot 是整组块，
      // 不能按单块更新处理（会把整章的块覆盖成一段）。
      if (msg.staged && msg.draftApplied) {
        revertDraft(msg);
        return;
      }
      if (!msg.snapshot) return;
      // 同采纳：撤销动的是块，块属于哪一章必须与消息一致，
      // 否则会在当前章里删掉/覆盖一个同 id 的无关块。
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再撤销');
        return;
      }

      if (msg.snapshot.inserted) {
        removeBlock(msg.snapshot.id);
        // 整块删掉，扫描基线也一并丢掉
        dropBlockScan(chapter?.id, msg.snapshot.id);
      } else {
        updateBlock(msg.snapshot.id, { content: msg.snapshot.content });
        // 正文退回原样：这段的扫描基线也退回去，保存时不会把旧文再识别一遍
        markBlockScanned(chapter?.id, msg.snapshot.id, msg.snapshot.content);
      }
      dispatch({ type: 'message/update', id: msg.id, patch: { applied: false } });
      toast.info('已撤销');

      // 撤销连带作废：这一轮采纳产生的、还没确认的提案不能再被确认成卡。
      // 已经确认过的不回滚——作者是看着原句点的确认，撤稿不代表那条设定不成立。
      // dismissProposalsFrom 会等这一轮识别落地再作废：识别要几秒，
      // 直接发出去会「作废 0 条」，几秒后提案又冒出来。
      if (msg.id) {
        // dismissProposalsFrom 完成后自己广播 ct:proposals-changed，
        // 左栏角标与面板会跟着重拉，这里不再单独记刷新令牌。
        dismissProposalsFrom(msg.id);
      }
    },
    [updateBlock, removeBlock, dispatch, toast, chapter, revertDraft]
  );

  /**
   * 后台形态修补的轮询。
   *
   * 修补任务跑在服务端（done 之后 SSE 已经关闭），前端只能按章拉状态。
   * 只轮询「这条消息上还有 pending/running」的章；最多 3 分钟，拿到终态即停。
   * 作者关页面或切章不影响服务端任务，回来时从消息 payload 恢复当前状态。
   */
  const shapeRepairPendingKey = useMemo(
    () =>
      messages
        .filter(
          (m) =>
            m.shapeRepair &&
            ['pending', 'running'].includes(m.shapeRepair.status) &&
            (!m.chapterId || m.chapterId === chapter?.id)
        )
        .map((m) => `${m.id}:${m.shapeRepair.id}:${m.shapeRepair.status}`)
        .join('|'),
    [messages, chapter?.id]
  );

  useEffect(() => {
    if (!chapter?.id || !shapeRepairPendingKey) return undefined;
    let stopped = false;
    let timer = null;
    const startedAt = Date.now();

    const tick = async () => {
      if (stopped) return;
      try {
        const res = await fetch(`/api/ai/shape-repairs/${chapter.id}`, {
          credentials: 'include',
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.repair) {
          const repair = data.repair;
          for (const msg of messagesRef.current) {
            if (msg.shapeRepair && msg.shapeRepair.id === repair.id) {
              dispatch({
                type: 'message/update',
                id: msg.id,
                patch: { shapeRepair: repair },
              });
            }
          }
          // 终态（done/failed/cancelled）不再轮询。
          if (!['pending', 'running'].includes(repair.status)) return;
        }
      } catch (e) {
        // 网络抖动下一轮再试；不向作者报错，正文与修订任务都不受影响。
      }
      if (Date.now() - startedAt > 180000) return;
      timer = window.setTimeout(tick, 3000);
    };

    timer = window.setTimeout(tick, 3000);
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [chapter?.id, shapeRepairPendingKey, dispatch]);

  /**
   * 用修订版替换正文。
   *
   * 写回闸复用行内改写的 assessRewrite（60% 下限、段落数骤减拦截）；
   * 段落数一致时逐块替换并保留块类型，不一致时拒绝自动替换，让作者对照后手动改。
   * 正文一改就会防抖保存，服务端保存前自动快照，原稿可在历史版本里找回。
   */
  const applyShapeRepair = useCallback(
    (msg) => {
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条修订属于另一章，切回那一章再替换');
        return;
      }
      const revised = String(msg.shapeRepair?.revisedContent || '').trim();
      if (!revised) {
        toast.warning('修订版还没有生成好');
        return;
      }

      const currentText = chapterText(blocks).trim();
      const guard = currentText ? assessRewrite(currentText, revised) : { ok: true };
      if (!guard.ok) {
        toast.warning(guard.reason);
        return;
      }

      const paragraphs = revised
        .split(/\n+/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (!paragraphs.length) {
        toast.warning('修订版没有正文');
        return;
      }

      const prose = blocks
        .map((block, index) => ({ block, index }))
        .filter(({ block }) => ['paragraph', 'dialogue', 'inner'].includes(block.type || 'paragraph'));

      // 形态修订也是一次 AI 改正文：替换前逐段入账，理由取修补说明。
      const applyRevision = (next) => {
        recordAiChanges({
          chapterId: chapter?.id,
          source: 'quality',
          baselineBlocks: blocks,
          changes: changesBetweenBlocks(blocks, next).map((item) => ({
            ...item,
            reason: msg.shapeRepair.note || '形态修订',
            instruction: '用修订版替换正文',
          })),
        });
        setBlocks(next);
      };

      if (!prose.length) {
        applyRevision(paragraphs.map((text) => createBlock('paragraph', { content: text })));
      } else if (prose.length === paragraphs.length) {
        // 常见情况：一章一段一块，段数与修订版一一对应，逐块换内容、保留块类型。
        const next = blocks.slice();
        prose.forEach(({ block, index }, k) => {
          next[index] = { ...block, content: paragraphs[k] };
        });
        applyRevision(next);
      } else if (prose.length === 1) {
        // 生成结果点「应用」后整章会落进同一个块（块内有换行）。
        // 这时不该因为段数不同就拒绝：整块替换即可，段内换行由修订版提供。
        const next = blocks.slice();
        next[prose[0].index] = { ...prose[0].block, content: paragraphs.join('\n\n') };
        applyRevision(next);
      } else {
        toast.warning('修订版段落数与当前正文不一致，请点「展开对照」逐段核对后手动替换');
        return;
      }

      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { shapeRepair: { ...msg.shapeRepair, applied: true } },
      });
      fetch(`/api/ai/shape-repairs/${msg.shapeRepair.id}/apply`, {
        method: 'POST',
        credentials: 'include',
      }).catch(() => {});
      toast.success('已用修订版替换正文，原稿已存入历史版本');
    },
    [blocks, chapter?.id, dispatch, setBlocks, toast]
  );

  /** 保持原样：修订版丢弃，正文不动。 */
  const keepShapeRepair = useCallback(
    (msg) => {
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { shapeRepair: { ...msg.shapeRepair, dismissed: true } },
      });
      fetch(`/api/ai/shape-repairs/${msg.shapeRepair.id}/dismiss`, {
        method: 'POST',
        credentials: 'include',
      }).catch(() => {});
      toast.info('已保留原稿');
    },
    [dispatch, toast]
  );

  /** 停止后台修补：只取消这一章的任务，正文不受影响。 */
  const cancelShapeRepair = useCallback(
    (msg) => {
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          shapeRepair: {
            ...msg.shapeRepair,
            status: 'cancelled',
            note: '作者已取消修补，正文保持原稿',
          },
        },
      });
      fetch(`/api/ai/shape-repairs/${msg.shapeRepair.id}/cancel`, {
        method: 'POST',
        credentials: 'include',
      }).catch(() => {});
      toast.info('已停止修补，正文保持原稿');
    },
    [dispatch, toast]
  );

  /**
   * 采纳一条或多条意见。
   *
   * 已定位的意见走 /api/ai/inline（短上下文 + 显式选区，不会被聊天历史撑爆），
   * 未定位的全章级建议仍走 /chat。失败时整批都不标记，并给一句人话提示；
   * 成功后把条目标成已采纳，作者不会因为同一条意见被重复发给写手而反复改稿。
   */
  const adoptFindings = useCallback(
    async (findings) => {
      if (sending) {
        window.dispatchEvent(
          new CustomEvent('ct:adopt-result', {
            detail: { ok: false, sent: false, keys: [] },
          })
        );
        return { ok: false, sent: false, keys: [] };
      }

      // inline 通道：已定位的意见直接改写对应块，不带对话历史、不走 agent loop。
      const inlineFn = async (params) => {
        const res = await fetch('/api/ai/inline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify(params),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '请求失败');
        return data;
      };

      const result = await sendAdoptionBatch(send, findings, {
        blocks,
        workId: work?.id,
        chapterId: chapter?.id,
        inlineFn,
      });

      // 把 inline 改写结果落到正文块上。
      // 一批改写只记一个撤销点（replaceBlocks）：作者按一次撤销回到这一批之前。
      const appliedUpdates = [];
      if (result.blockUpdates && result.blockUpdates.length) {
        // 采纳意见 = 质量修订：这也是一次 AI 改正文，同样入账。
        // 理由取这一块上被采纳的那几条意见，作者回头能看懂为什么改。
        const reasonFor = (blockId) =>
          findings
            .filter((finding) => finding && finding.blockId === blockId)
            .map((finding) => finding.detail || finding.title || '')
            .filter(Boolean)
            .join('；');

        let nextBlocks = blocks;
        result.blockUpdates.forEach((update) => {
          const block = nextBlocks.find((b) => b.id === update.blockId);
          if (!block) return;
          const record = (after) =>
            recordAiChanges({
              chapterId: chapter?.id,
              source: 'quality',
              baselineBlocks: blocks,
              changes: [
                {
                  blockId: update.blockId,
                  blockIndex: blocks.findIndex((b) => b.id === update.blockId),
                  before: block.content,
                  after,
                  action: 'replace',
                  reason: reasonFor(update.blockId),
                  instruction: '按审稿意见修改',
                },
              ],
            });

          let nextContent = '';
          if (update.action === 'replace') {
            // 与「应用到正文」同一条闸：模型返回的内容明显短于原段时拒绝覆盖。
            // 采纳意见走的是整块替换，没有这道闸就会把整段吞成一句。
            const guard = assessRewrite(block.content, update.content);
            if (!guard.ok) {
              toast.warning(guard.reason);
              return;
            }
            nextContent = update.content;
          } else if (update.action === 'append') {
            nextContent = block.content + update.content;
          } else {
            return;
          }
          record(nextContent);
          nextBlocks = nextBlocks.map((item) =>
            item.id === update.blockId ? { ...item, content: nextContent } : item
          );
          appliedUpdates.push(update);
        });
        if (appliedUpdates.length) replaceBlocks(nextBlocks);
      }

      // 整批里可能只有一部分块改成功：成功块的批注也要标 handled，
      // 否则「已经改过」的段落仍显示未处理，作者会重复发给写手。
      const succeededBlockIds = new Set(
        appliedUpdates.map((update) => update.blockId)
      );
      const handledFindings = result.ok
        ? findings
        : findings.filter(
            (finding) => finding?.blockId && succeededBlockIds.has(finding.blockId)
          );

      if (handledFindings.length) {
        setAdoptedFindingKeys((prev) => {
          const next = new Set(prev);
          handledFindings.forEach((finding) => next.add(finding.key));
          return next;
        });

        // 已处理的意见要跟着作者走：本地先收起，再回写服务端。
        //
        // 只记在内存里不够——刷新/换设备后「已采纳」一丢，写手改过的
        // 原文又对不上，前端只能把它们重新算成「失效」并长期挂在面板上。
        // 先把 handled 写进消息（视图立即收），再按消息逐条落库。
        const handledByMessage = new Map();
        handledFindings.forEach((finding) => {
          if (!finding?.messageId || !finding?.id) return;
          if (!handledByMessage.has(finding.messageId)) {
            handledByMessage.set(finding.messageId, []);
          }
          handledByMessage.get(finding.messageId).push(finding.id);
        });

        handledByMessage.forEach((ids, messageId) => {
          const msg = messages.find((m) => m.id === messageId);
          if (msg && Array.isArray(msg.findings)) {
            const wanted = new Set(ids.map(String));
            const nextFindings = msg.findings.map((finding) =>
              finding && wanted.has(String(finding.id))
                ? { ...finding, handled: true }
                : finding
            );
            dispatch({
              type: 'message/update',
              id: messageId,
              patch: { findings: nextFindings },
            });
          }

          fetch(`/api/ai/messages/${messageId}/findings/handled`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ ids }),
          }).catch(() => {
            // 回写失败不回滚本地收起：本轮已经改完，先让作者看到结果。
            // 代价是刷新后可能重新出现——那也比「改完了还在催办」要轻。
          });
        });
      }

      if (!result.ok && result.sent) {
        toast.warning('这次只改成了部分，没改成的可以再试一次');
      }

      window.dispatchEvent(
        new CustomEvent('ct:adopt-result', {
          detail: {
            ok: result.ok,
            sent: result.sent,
            keys: handledFindings.map((finding) => finding.key),
          },
        })
      );
      return result;
    },
    [send, sending, toast, blocks, work, chapter, replaceBlocks, messages, dispatch]
  );

  /** 侧栏意见 → 正文：滚到对应块并高亮。 */
  const jumpToFinding = useCallback((finding) => {
    setActiveFindingKey(finding.key);
    window.dispatchEvent(
      new CustomEvent('ct:focus-block', {
        detail: { blockId: finding.blockId, findingKey: finding.key },
      })
    );
  }, []);

  /**
   * 「去改」：打开正文的行内改写，并把这条意见预填成指令。
   *
   * 不直接发请求：预填的指令作者还能改，确认之后才动稿。
   * 句级锚点用 range；只定位到整段的意见选整段。
   */
  const fixFinding = useCallback(
    (finding) => {
      if (!finding?.blockId) return;
      const block = blocks.find((b) => b.id === finding.blockId);
      if (!block) return;
      const start = Number.isFinite(finding.range?.start) ? finding.range.start : 0;
      const end = Number.isFinite(finding.range?.end)
        ? finding.range.end
        : String(block.content || '').length;
      jumpToFinding(finding);
      window.dispatchEvent(
        new CustomEvent('ct:rewrite-finding', {
          detail: {
            blockId: finding.blockId,
            start,
            end,
            instruction: `按审稿意见改：${String(finding.text || '').trim()}`,
          },
        })
      );
    },
    [blocks, jumpToFinding]
  );

  /**
   * 忽略 / 申诉：先落库，再把结果贴回这条消息。
   *
   * 只改本地状态是不够的——刷新后意见会原样回来，等于没忽略。
   */
  const reviewFinding = useCallback(
    async (finding, verdict, reason) => {
      const messageId = finding?.messageId;
      // 刚生成的消息本地是临时 id，落库要用服务端消息 id。
      const serverMessageId = finding?.serverMessageId || messageId;
      const findingId = finding?.id;
      if (!messageId || !findingId) return { ok: false, error: '这条意见缺少标识' };
      if (!serverMessageId || String(serverMessageId).startsWith('a-')) {
        return { ok: false, error: '这条回复还没有存好，稍后再试' };
      }
      try {
        const data = await submitFindingReview({
          messageId: serverMessageId,
          findingId,
          verdict,
          reason,
          chapterId: chapter?.id || '',
        });
        const review = data.review || { verdict, reason, reply: '' };
        const msg = messages.find((m) => m.id === messageId);
        if (msg && Array.isArray(msg.findings)) {
          dispatch({
            type: 'message/update',
            id: messageId,
            patch: {
              findings: msg.findings.map((item) =>
                item && String(item.id) === String(findingId)
                  ? { ...item, review }
                  : item
              ),
            },
          });
        }
        if (verdict === 'ignored') {
          toast.success('已忽略，可在「已忽略」里回看');
        } else if (data.replyError) {
          toast.warning(`申诉已记下：${data.replyError}`);
        } else {
          toast.success('申诉已提交，审稿人已回应');
        }
        return { ok: true };
      } catch (e) {
        return { ok: false, error: e.message || '没记下来，稍后再试' };
      }
    },
    [messages, chapter?.id, dispatch, toast]
  );

  // 正文沟槽 → 侧栏：滚到那条意见并选中。
  //
  // 不调用 scrollIntoView：它会把外层页面一起滚，而且消息卡片很高时
  // 「先滚卡片、再滚行」两次平滑滚动会互相打架，行最后还是可能停在
  // 视口外。这里只算行相对列表面板的偏移，把它放到面板中间。
  useEffect(() => {
    const onFocusFinding = (e) => {
      const detail = e.detail || {};
      setActiveFindingKey(detail.findingKey || '');

      const listEl = listRef.current;
      if (!listEl) return;
      const row = Array.from(listEl.querySelectorAll('[data-finding-key]')).find(
        (el) => el.dataset.findingKey === detail.findingKey
      );
      if (!row) return;

      const listRect = listEl.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const pad = 10;
      const outside =
        rowRect.top < listRect.top + pad || rowRect.bottom > listRect.bottom - pad;
      if (!outside) return;

      const centered =
        listEl.scrollTop +
        (rowRect.top - listRect.top) -
        (listRect.height - rowRect.height) / 2;
      listEl.scrollTo({ top: Math.max(0, centered), behavior: 'smooth' });
    };
    window.addEventListener('ct:focus-finding', onFocusFinding);
    return () => window.removeEventListener('ct:focus-finding', onFocusFinding);
  }, []);

  /**
   * 把一条消息记入长期记忆（手动层）。
   *
   * 手动层是作者明确划的线，权重最高的一层。
   * 这一层是同步写的：作者点了就该立刻知道成没成功，
   * 所以这里等服务端返回再给反馈，不做乐观更新。
   */
  const rememberMessage = useCallback(
    async (msg) => {
      if (!msg?.serverMessageId || msg.remembering) return;

      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { remembering: true },
      });

      try {
        const res = await fetch(`/api/ai/messages/${msg.serverMessageId}/remember`, {
          method: 'POST',
          credentials: 'include',
        });
        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          throw new Error(data.error || '记入失败');
        }

        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { remembering: false, remembered: true },
        });
        toast.success('已记入长期记忆');
      } catch (e) {
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { remembering: false },
        });
        toast.error(e.message || '记入失败');
      }
    },
    [dispatch, toast]
  );

  const clearChat = () => {
    forgetChapterConversation();
    dispatch({ type: 'message/clear' });
  };

  /**
   * 打开一条历史对话。
   *
   * 服务端存的是结构化输出，这里转成消息流要的形状：
   * 重新生成依赖 prompt（这一轮问了什么）与 serverMessageId，
   * 缺了它们，历史里的回答只能看不能重来。
   */
  const openHistoryConversation = useCallback(
    async (id) => {
      if (sending) {
        toast.warning('正在生成回复，等这一轮结束再切换对话');
        return;
      }

      setHistoryLoading(true);
      try {
        const res = await fetch(
          `/api/ai/conversations/${encodeURIComponent(id)}/messages`,
          { credentials: 'include' }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || '加载失败');
        }

        const list = mapConversationMessages(data.messages || [], roles, chapter?.id || '');

        dispatch({ type: 'conversation/load', conversationId: data.id, messages: list });
        // 只是查看旧对话，不改这一章的会话指针：否则作者回来时会以为
        // 刚才那章被换掉了。真正接着这条旧对话发问时，发送流程会再绑定。

        // 沿用这条对话最后用的角色：切回旧对话却换了人设，
        // 接着问下去的回答风格会突然变掉。
        const lastRoleKey = (data.messages || [])
          .map((m) => m.roleKey)
          .filter(Boolean)
          .pop();
        if (lastRoleKey) {
          dispatch({ type: 'role/set', roleKey: lastRoleKey });
        }

        setHistoryOpen(false);
      } catch (e) {
        toast.error(e.message || '加载历史对话失败');
      } finally {
        setHistoryLoading(false);
      }
    },
    [sending, roles, dispatch, toast, work?.id, chapter?.id]
  );

  const startNewConversation = useCallback(() => {
    if (sending) {
      toast.warning('正在生成回复，等这一轮结束再开新对话');
      return;
    }
    forgetChapterConversation();
    dispatch({ type: 'message/clear' });
    // 新对话从空白开始：没发出去的输入与排队一并清掉，
    // 否则刚确认完「新对话」就带着上一轮的字继续发。
    setInput('');
    clearQueue();
    setPendingQueue([]);
    setFlushPaused(false);
    setHistoryOpen(false);
  }, [sending, dispatch, toast, forgetChapterConversation]);

  /**
   * 顶部「新对话」入口。
   *
   * 一点就新建：作品、章节、当前角色都不动，只清掉这一栏的对话；
   * 旧对话仍在服务端历史里，可随时切回，不删除。
   * 但有待定稿没写入、或输入框里还有没发出去的话时，先确认一次——
   * 这两样东西一点就没了，不能静默丢掉。
   */
  const requestNewConversation = useCallback(() => {
    if (sending) {
      toast.warning('正在生成回复，等这一轮结束再开新对话');
      return;
    }
    const hasPendingDraft = messages.some((msg) => msg && msg.staged && !msg.draftApplied);
    const hasUnsent = Boolean(String(input || '').trim()) || pendingQueue.length > 0;
    if (!hasPendingDraft && !hasUnsent) {
      startNewConversation();
      return;
    }
    modal.confirm({
      title: '开始新对话？',
      content: hasPendingDraft
        ? '当前还有没写入正文的待定稿，新对话不会带走它。旧对话可以去历史里切回。'
        : '输入框里还有没发出去的内容，新对话不会带走它。',
      okText: '开始新对话',
      cancelText: '留在这里',
      onOk: startNewConversation,
    });
  }, [messages, input, pendingQueue.length, sending, modal, startNewConversation, toast]);

  const stop = () => {
    // 连点两下没有意义：第一下已经中断了，第二下只会让状态闪一下。
    if (!abortRef.current || stopPhase === 'stopping') return;
    setStopPhase('stopping');
    abortRef.current.abort();
  };

  // 组件卸载时把收尾定时器清掉，避免卸载后 setState。
  useEffect(
    () => () => {
      clearTimeout(stopTimerRef.current);
      clearTimeout(historyCloseTimerRef.current);
    },
    []
  );

  // 排队提示条的文案与按钮：跨章时只提示归属，同章时给「发送」出口。
  const queueInfo = summarize(pendingQueue, chapter?.id);

  // 空章第一屏：正文一个字都没有，这一轮的对话也还没开始。
  // 作者点过「我先写」之后就不再摆出来，免得挡着正文。
  // 入口跟当前角色走：只有写手才给「开写」，审稿人点开是审稿入口（见输入区）。
  const chapterEmpty = !(blocks || []).some((block) =>
    String(block && block.content ? block.content : '').trim()
  );
  const showKickoff =
    Boolean(chapter?.id) &&
    chapterEmpty &&
    !messages.length &&
    !streaming &&
    kickoffOffFor !== chapter.id &&
    roleKey === 'writer';

  // 全屏预览取的是「当前这条消息」的最新状态：写入、撤销之后
  // 全屏里的页脚也跟着变，不需要关掉重开。
  const draftFullMsg = draftFullFor
    ? messages.find((item) => item.id === draftFullFor && item.staged) || null
    : null;

  /**
   * 退回开工卡。
   *
   * 计划评审没过、或作者想换个说法重来时，不必重走三问：
   * 直接摊开开工卡，答案还是刚才那一份；改完点「就按这个写」，
   * 走的是同一个生成流程，对话不会丢。
   */
  const openKickoffCard = useCallback(() => {
    if (!chapter?.id) return;
    setKickoff((prev) => ({ ...prev, phase: 'card' }));
    setKickoffModalOpen(true);
  }, [chapter?.id]);

  if (!chapter) {
    return (
      <EmptyState className="ct-empty-fill" text="先在左侧选一个章节" />
    );
  }

  return (
    <div className="ct-ai">
      {/* 桌面端：历史对话在同一栏内展开，和正文严格分层：
          不向左盖住编辑区，也不改变三栏宽度。窄屏继续走下面的抽屉。 */}
      {!isNarrow && (
        <>
          {!historyOpen && (
            <button
              type="button"
              className="ct-ai-history-rail"
              title="历史对话"
              aria-label="打开历史对话"
              aria-expanded={historyOpen}
              onMouseEnter={openHistory}
              onClick={openHistory}
            >
              <History size={15} />
              <span className="ct-ai-history-rail-label">历史</span>
            </button>
          )}
          {historyOpen && (
            <div
              className="ct-ai-history-layer"
              role="dialog"
              aria-label="历史对话"
              onMouseEnter={openHistory}
              onMouseLeave={scheduleCloseHistory}
            >
              <HistoryPanel
                variant="flyout"
                open={historyOpen}
                onClose={() => setHistoryOpen(false)}
                workId={work?.id}
                currentId={conversationId}
                busy={historyLoading}
                onSelect={openHistoryConversation}
                onNew={startNewConversation}
              />
            </div>
          )}
        </>
      )}

      {/* 右栏顶部：新对话是常用动作，常驻可见，不再埋进「⋯」或历史浮层。
          新建后自动沿用当前作品/章节/角色，旧对话留在历史里可切回。 */}
      <div className="ct-ai-topbar">
        <span className="ct-ai-topbar-title">
          {chapter?.title || '写作助手'}
          {messages.length > 0 && (
            <span className="ct-ai-topbar-count">{messages.length} 条</span>
          )}
        </span>
        <Button
          size="small"
          type="text"
          icon={<Plus size={13} />}
          onClick={requestNewConversation}
          disabled={sending}
          title="新建一条对话，沿用当前作品、章节和角色"
        >
          新对话
        </Button>
      </div>

      <RoleTabs
        roles={roles}
        activeKey={roleKey}
        onChange={(key) => dispatch({ type: 'role/set', roleKey: key })}
      />

      {activeRole?.suggestions?.length > 0 && (
        <div className="ct-ai-suggestions">
          {activeRole.suggestions.map((s) => (
            <button
              key={s}
              onClick={() => submit(s)}
              className="ct-chip"
            >
              {s}
            </button>
          ))}
        </div>
      )}

      {notice && (
        <div className="ct-ai-notice">
          <span className="ct-ai-notice-text">{notice}</span>
          <button
            type="button"
            className="ct-ai-notice-close"
            aria-label="关闭提示"
            onClick={() => dispatch({ type: 'notice/set', notice: '' })}
          >
            ×
          </button>
        </div>
      )}

      {/* 审稿意见不再在右栏铺卡片与筛选条：批注已经写进正文，
          右栏只在每条回复下留一行「本轮 N 条批注在正文」+ 跳转。 */}

      {/* 资料员现场查：结果固定摆在消息区上方，处理完可关。
          与审稿筛选条一样不进滚动流，避免作者往下翻消息时把它滚丢。 */}
      <ResearchPanel
        state={research}
        savedIds={new Set(researchSaved)}
        onClose={() => setResearch(null)}
        onInsertCitation={insertResearchCitation}
        onUseFact={useResearchFact}
        onSaveMaterial={saveResearchMaterial}
      />

      <div ref={listRef} className="ct-ai-scroll">
        {showKickoff ? (
          <ChapterKickoff
            key={chapter.id}
            chapter={chapter}
            previous={previousChapter}
            characters={characters}
            task={task}
            state={kickoff}
            onStateChange={setKickoff}
            onWriteMyself={() => {
              setKickoffOffFor(chapter.id);
              window.dispatchEvent(new CustomEvent('ct:focus-editor'));
            }}
            onStart={(nextTask) => {
              setKickoffOffFor(chapter.id);
              setTask(nextTask);
              startFromTask(nextTask);
            }}
          />
        ) : (
          <MessageList
          messages={messages}
          streaming={streaming}
          sending={sending}
          onApply={applyAction}
          onRevert={revertAction}
          onToggleDraft={toggleDraftParagraph}
          onSetAllDraft={setAllDraft}
          onApplyDraft={applyDraft}
          onRevertDraft={revertDraft}
          onOpenFullDraft={(msg) => setDraftFullFor(msg.id)}
          onRewriteDraftParagraph={rewriteDraftParagraph}
          onDiscardDraft={discardDraft}
          onOpenTaskSheet={openTaskSheet}
          onHandoffDraftWriter={handoffDraftToWriter}
          onExcludeMemory={excludeMemory}
          onRegenerate={regenerate}
          onRemember={rememberMessage}
          findingsByMessage={findingsByMessage}
          notesByMessage={notesByMessage}
          onOpenNote={(note) =>
            note?.noteId &&
            window.dispatchEvent(
              new CustomEvent('ct:focus-note', { detail: { noteId: note.noteId } })
            )
          }
          onOpenDraft={() =>
            window.dispatchEvent(new CustomEvent('ct:focus-draft'))
          }
          chapterSeq={chapter?.seq}
          currentChapterId={chapter?.id || ''}
          activeFindingKey={activeFindingKey}
          adoptedFindingKeys={adoptedFindingKeys}
          findingFilter={findingFilter}
          clearedFindingKeys={clearedFindingKeys}
          onClearFinding={clearFinding}
          onAdoptFindings={adoptFindings}
          onJumpToFinding={jumpToFinding}
          onFixFinding={fixFinding}
          onReviewFinding={reviewFinding}
          onChoosePlan={decidePlan}
          onAbandonPlan={abandonPlan}
          onEditChain={editPlanChain}
          onBackToKickoff={openKickoffCard}
          onDismissSystem={(msg) => dispatch({ type: 'message/remove', id: msg.id })}
          onApplyRepair={applyShapeRepair}
          onKeepRepair={keepShapeRepair}
          onCancelRepair={cancelShapeRepair}
          onHandoff={applyHandoff}
          chapterTitle={chapter?.title || ''}
          workId={work?.id || ''}
        />
        )}
      </div>

      {/* 生成前先让作者知道 AI 记得什么：前情 N 条，点开是清单。 */}
      <RecapReference chapterId={chapter?.id} />

      <div className="ct-ai-input">
        {/* 上次整章生成中断：只有库里留着进度行时才出现 */}
        <GenerationResumeCard
          chapterId={chapter?.id}
          sending={sending}
          refreshKey={resumeTick}
          onResume={resumeGeneration}
          onDiscard={discardGeneration}
        />
        {/* 开写入口跟当前角色走：写手才摊开任务书；审稿人只有一个「审」，
            正文为空时按钮禁用，不发空审请求。
            空章第一屏已经有三问，同一屏不再摆任务书——两张表并排只会让人不知道从哪开始。 */}
        {roleKey === 'writer' && !showKickoff ? (
          // 右栏只留一个紧凑入口：整张任务书放进弹层，平时不占一屏。
          <>
            <button
              type="button"
              className="ct-task-entry"
              disabled={!chapter?.id}
              onClick={() => setTaskSheetOpen(true)}
            >
              本章任务书
              <span className="ct-task-entry-hint">
                {isTaskReady(task) ? '已填写，点开修改' : '点开填这一章要发生什么'}
              </span>
            </button>
            <Modal
              open={taskSheetOpen}
              title="本章任务书"
              footer={null}
              width={520}
              destroyOnClose
              onCancel={() => setTaskSheetOpen(false)}
            >
              <ChapterTaskSheet
                embedded
                task={task}
                onChange={setTask}
                sending={sending}
                disabled={!chapter?.id}
                onStart={(nextTask) => {
                  setTaskSheetOpen(false);
                  startFromTask(nextTask || task);
                }}
              />
            </Modal>
          </>
        ) : roleKey === 'critic' ? (
          <div className="ct-review-entry">
            <span className="ct-review-entry-text">
              {chapterEmpty
                ? '正文还是空的，先让写手写一段再审'
                : '让审稿人审这一章：硬伤展开、建议折叠，每条带原文锚点'}
            </span>
            <Button
              size="small"
              type="primary"
              disabled={chapterEmpty || sending}
              onClick={reviewChapter}
            >
              审
            </Button>
          </div>
        ) : null}
        {/* 灵感师是灵感方向唯一的 AI 入口：只有切到它才出现生成/换一批/忽略。
            左栏的「灵感」只放作者自己存下的便签。 */}
        {roleKey === 'inspiler' ? (
          <InspirationSuggestions
            workId={work?.id}
            chapterId={chapter?.id}
            chapters={chapters || []}
            chapterWordCount={chapter?.word_count || 0}
            onSaved={() => window.dispatchEvent(new CustomEvent('ct:cards-changed'))}
          />
        ) : null}
        {queueInfo && (
          <div className="ct-ai-queue" role="status">
            <span className="ct-ai-queue-text">
              {!queueInfo.inCurrent
                ? `有 ${queueInfo.otherCount} 条排队消息属于《${queueInfo.headTitle || '其他章节'}》`
                : sending
                  ? `已排队 ${queueInfo.count} 条，本轮结束后自动发送`
                  : `已排队 ${queueInfo.count} 条`}
            </span>
            <span className="ct-ai-queue-actions">
              {!sending && queueInfo.inCurrent && (
                <button type="button" className="ct-ai-queue-btn" onClick={flushHead}>
                  发送
                </button>
              )}
              <button
                type="button"
                className="ct-ai-queue-btn"
                onClick={() => {
                  setPendingQueue(clearQueue());
                  setFlushPaused(false);
                }}
              >
                清空
              </button>
            </span>
          </div>
        )}
        <Input.TextArea
          ref={inputRef}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPressEnter={(e) => {
            if (!e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={
            sending
              ? '继续说，本轮结束后自动发送…'
              // 「以写手的身份提问」读起来像是作者要扮演写手；
              // 提问的人是作者，回答的是当前角色。
              : `向${activeRole?.name || 'AI'}提问…`
          }
          autoSize={{ minRows: 2, maxRows: 6 }}
          className="ct-ai-textarea"
        />
        <div className="ct-ai-actions">
          {/* 历史对话与清空都是偶尔用一次的动作，收进「⋯」；
              输入区只留「发送」这一件事常驻可见。 */}
          <Dropdown
            trigger={['click']}
            placement="topLeft"
            menu={{
              items: [
                {
                  key: 'history',
                  icon: <History size={13} />,
                  label: '历史对话',
                  disabled: sending,
                  onClick: () => setHistoryOpen(true),
                },
                {
                  key: 'clear',
                  icon: <ClearOutlined />,
                  label: '清空当前对话',
                  disabled: sending || !messages.length,
                  onClick: clearChat,
                },
              ],
            }}
          >
            <Button
              size="small"
              type="text"
              icon={<MoreHorizontal size={15} />}
              title="更多"
              aria-label="更多对话操作"
            />
          </Dropdown>
          <span style={{ flex: 1 }} />
          {/* 生成中「停止」与「排队」并存：作者可以随时叫停，也可以边说边排。
              两者不互斥，所以不再用一个三元把发送按钮换掉。 */}
          {sending || stopPhase === 'stopping' ? (
            <button
              type="button"
              className="ct-ai-stop"
              onClick={stop}
              disabled={stopPhase === 'stopping'}
              title="停止生成"
              aria-label="停止生成"
            >
              {stopPhase === 'stopping' ? (
                <LoadingOutlined spin className="ct-ai-stop-spin" />
              ) : (
                <span className="ct-ai-stop-glyph" aria-hidden />
              )}
              {stopPhase === 'stopping' ? '停止中' : '停止'}
            </button>
          ) : stopPhase === 'stopped' ? (
            <span className="ct-ai-stopped" role="status">
              已停止生成
            </span>
          ) : null}
          <Button
            type="primary"
            size="small"
            icon={<SendOutlined />}
            onClick={() => submit()}
            disabled={!input.trim()}
            title={sending ? '排队，本轮结束后发送' : '发送'}
          >
            {sending ? '排队' : '发送'}
          </Button>
        </div>
      </div>

      {isNarrow && (
        <HistoryPanel
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          workId={work?.id}
          currentId={conversationId}
          busy={historyLoading}
          onSelect={openHistoryConversation}
          onNew={startNewConversation}
        />
      )}

      {/* 第二次整章生成：先问覆盖还是续写，不默认冲掉作者已经写下的正文。 */}
      <Modal
        open={Boolean(modePrompt)}
        title="这一章已经有正文了"
        footer={null}
        onCancel={() => setModePrompt(null)}
        destroyOnClose
      >
        <p className="ct-mode-prompt-text">
          再按任务书写一次，现有正文要怎么处理？覆盖会整章重写，续写会接在最后一段后面继续。
        </p>
        <div className="ct-mode-prompt-actions">
          <Button onClick={() => setModePrompt(null)}>取消</Button>
          <Button
            onClick={() => {
              const current = modePrompt?.task;
              setModePrompt(null);
              if (current) commitStart(current, 'overwrite');
            }}
          >
            覆盖重写
          </Button>
          <Button
            type="primary"
            onClick={() => {
              const current = modePrompt?.task;
              setModePrompt(null);
              if (current) commitStart(current, 'continue');
            }}
          >
            接着往下写
          </Button>
        </div>
      </Modal>

      {/* 退回开工卡：答案沿用刚才那一份，改完直接按同一份任务书重写。 */}
      <Modal
        open={kickoffModalOpen}
        title="开工卡"
        footer={null}
        onCancel={() => setKickoffModalOpen(false)}
        destroyOnClose
      >
        <ChapterKickoff
          chapter={chapter}
          previous={previousChapter}
          characters={characters}
          task={task}
          state={{ ...kickoff, phase: 'card' }}
          onStateChange={setKickoff}
          onWriteMyself={() => setKickoffModalOpen(false)}
          onStart={(nextTask) => {
            setKickoffModalOpen(false);
            setTask(nextTask);
            startFromTask(nextTask);
          }}
        />
      </Modal>

      {/* 待定稿全屏预览：勾选、写入、撤销都复用右栏卡片那一套回调，
          落笔规则只有一份，不会出现「全屏写一遍、卡片再写一遍」。 */}
      <DraftFullScreen
        open={Boolean(draftFullMsg)}
        draft={draftFullMsg?.staged}
        reason={draftFullMsg?.reason || ''}
        applied={Boolean(draftFullMsg?.draftApplied)}
        disabled={
          Boolean(sending) ||
          Boolean(
            draftFullMsg?.chapterId &&
              chapter?.id &&
              draftFullMsg.chapterId !== chapter.id
          )
        }
        chapterLabel={chapter?.seq ? `第 ${chapter.seq} 章` : ''}
        onClose={() => setDraftFullFor('')}
        onToggle={(paragraphId) => toggleDraftParagraph(draftFullMsg, paragraphId)}
        onApply={() => applyDraft(draftFullMsg)}
        onRevert={() => revertDraft(draftFullMsg)}
      />
    </div>
  );
}
