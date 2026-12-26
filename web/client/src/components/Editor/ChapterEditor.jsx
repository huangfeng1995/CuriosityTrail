import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button, Space, message, Input, Tooltip, Dropdown, Spin, Popover } from 'antd';
import {
  SaveOutlined,
  UndoOutlined,
  RedoOutlined,
  HistoryOutlined,
  DownloadOutlined,
  MoreOutlined,
  FileTextOutlined,
  NodeIndexOutlined,
  DownOutlined,
} from '@ant-design/icons';
import { Maximize2, Minimize2 } from 'lucide-react';
import { useWorkspace } from '../../store/workspace';
import { useFocus } from '../../store/focus';
import api from '../../api/client';
import { createBlock, countChars } from './blocks';
import { assessRewrite } from './writebackGuard';
import { diffInline, renderDiff } from './inlineDiff';
import { countBlockWords, formatWords } from '../../utils/wordCount';
import { readinessBadge } from './materialsReadinessView';

// 与 services/agent/planGrounding.js 的 MIN_OUTLINE_CHARS_FOR_PLAN 保持一致
const MIN_OUTLINE_CHARS = 40;
import Block from './Block';
import BlockPalette from './BlockPalette';
import BlockToolbar, { ACTIONS as INLINE_ACTIONS } from './BlockToolbar';
import InlineDraftBar from './InlineDraftBar';
import InlineDraftParagraph from './InlineDraftParagraph';
import ParagraphNotes from './ParagraphNotes';
import useInlineNotesModel from './useInlineNotesModel';
import useInlineNoteActions from './useInlineNoteActions';
import useChapterDraft from '../Assistant/useChapterDraft';import ChapterRecap from './ChapterRecap';
import ExportDialog from '../ExportDialog';
import StoryChainPanel from './StoryChainPanel';
import VersionHistoryPanel from './VersionHistoryPanel';
import AiChangeLedger from './AiChangeLedger';
import {
  anchorWords,
  fetchAiChanges,
  recordAiChanges,
  restoreAiChange,
  rollbackAiChanges,
} from './aiLedger';
import EmptyState from '../EmptyState';
import ChapterCreateModal from '../ChapterCreateModal';
import { useIsNarrow } from '../../hooks/useMediaQuery';
import {
  CARD_HIGHLIGHT_EVENT,
  emitCardHighlight,
} from '../Sidebar/useCardOccurrences';

/** querySelector 用的稳定转义：批注 id 里可能有冒号、引号。 */
function cssEscape(value) {
  const raw = String(value || '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(raw);
  }
  return raw.replace(/["\\]/g, '\\$&');
}

// 这些动作的产出是正文，必须直接落笔；找茬不在其中。
const EDIT_ACTIONS = new Set([
  'rewrite',
  'expand',
  'shorten',
  'tone',
  'continue',
  'colloquialize',
]);

// 对照里的差异算法与渲染在 ./inlineDiff 里，章节头与侧栏修订卡片共用一份。
// 这里保留 DIFF_CELL_LIMIT 的说明位置：超长段不逐字标色，只并排显示原文与新版。

// 保存状态对应的提示文案。状态来自 store，与真实落库进度一致。
const SAVE_LABEL = {
  idle: '已保存',
  dirty: '编辑中…',
  saving: '保存中…',
  saved: '已保存',
  error: '保存失败',
};

// 导出格式在「导出前检查」弹窗里选，章节头只留一个入口。

/**
 * 交付质量徽标的原因弹层。
 *
 * 状态来自服务端最近一次交付门禁记录；没有记录时不显示徽标，
 * 不用「可交付」假装已经检查过。
 */
function QualityReasons({ quality }) {
  const reasons = Array.isArray(quality?.reasons) ? quality.reasons : [];
  return (
    <div className="ct-quality-reasons">
      {reasons.length ? (
        <ul>
          {reasons.map((reason, index) => (
            <li key={`${reason.checkId || 'reason'}-${index}`}>
              <b>{reason.name || reason.checkId}</b>：{reason.detail}
            </li>
          ))}
        </ul>
      ) : (
        <p>最近一次交付检查没有硬伤。</p>
      )}
      {quality?.checkedAt ? (
        <p className="ct-quality-time">
          检查时间：{new Date(quality.checkedAt).toLocaleString()}
        </p>
      ) : null}
    </div>
  );
}

/**
 * 章节块编辑器。
 *
 * 数据流：store.blocks 是唯一权威 → 本地编辑即时反映 → 800ms 防抖落库。
 */
export default function ChapterEditor() {
  const {
    chapter,
    blocks,
    selection,
    work,
    chapters,
    updateBlock,
    insertBlock,
    removeBlock,
    convertBlock,
    moveBlock,
    undo,
    redo,
    past,
    future,
    saveStatus,
    dispatch,
    setBlocks,
    renameChapter,
    saveChapterOutline,
  } = useWorkspace();

  const autoPreparedRef = useRef(new Set());

  // 本章待定稿：段落内联在正文里（不再固定铺在最上方），
  // 勾选/写入/撤销与右栏共用同一份逻辑（useChapterDraft）。
  const chapterDraft = useChapterDraft();
  const { draft: pendingDraft, applied: draftApplied } = chapterDraft;
  // 正文批注的唯一数据源：真实块 + 待定稿合成的合并视图、状态与编号。
  // 正文气泡、左栏索引、右栏计数读的都是这一份，不各算一份。
  const { model: inlineModel } = useInlineNotesModel();
  const noteActions = useInlineNoteActions({
    model: inlineModel,
    chapterDraft,
  });
  const [activeNoteId, setActiveNoteId] = useState('');
  // 左栏「本章标注」点一条后，这里负责滚到对应段落并高亮一段时间。
  const [locatedParagraphId, setLocatedParagraphId] = useState('');
  const locateTimerRef = useRef(null);

  useEffect(() => {
    const onLocate = (event) => {
      const detail = event?.detail || {};
      const { paragraphId, blockId, noteId } = detail;
      if (noteId) {
        setActiveNoteId(noteId);
        window.requestAnimationFrame(() => {
          document
            .querySelector(`[data-note-id="${cssEscape(noteId)}"]`)
            ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
      if (paragraphId) {
        setLocatedParagraphId(paragraphId);
        const draftId = paragraphId.startsWith('draft:')
          ? paragraphId.slice('draft:'.length)
          : paragraphId;
        window.requestAnimationFrame(() => {
          const el =
            document.querySelector(`[data-draft-paragraph="${draftId}"]`) ||
            document.querySelector(`[data-block-id="${paragraphId}"]`);
          el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
        clearTimeout(locateTimerRef.current);
        locateTimerRef.current = window.setTimeout(
          () => setLocatedParagraphId(''),
          6000
        );
        return;
      }
      if (blockId) {
        const el = document.querySelector(`[data-block-id="${blockId}"]`);
        el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        setActiveBlockId(blockId);
      }
    };
    window.addEventListener('ct:locate-annotation', onLocate);
    return () => {
      window.removeEventListener('ct:locate-annotation', onLocate);
      clearTimeout(locateTimerRef.current);
    };
  }, []);

  // P4：打开空章节时自动体检一次素材；只补 agent 能补的缺口，不挡写作。
  useEffect(() => {
    const workId = work?.id;
    const chapterId = chapter?.id;
    if (!workId || !chapterId || !chapter.content) return;
    if (autoPreparedRef.current.has(chapterId)) return;
    autoPreparedRef.current.add(chapterId);
    api.post('/materials/auto-prepare', { workId, chapterId }).catch(() => {});
  }, [work?.id, chapter?.id, chapter?.content]);

  // ---- 本章大纲 ----
  // 大纲只走 chapters.outline 一个字段，与正文的防抖保存互不相干；
  // 草稿挂在本地，切章时按 chapter.id 重置，不会把上一章的大纲带过去。
  const [outlineOpen, setOutlineOpen] = useState(false);
  // 事件链是偶尔查看/修改的结构信息，按「写作页保持简单」的要求收进弹窗，
  // 入口放在章节头「⋯」菜单；侧栏的「改事件链」通过事件把它打开。
  const [chainOpen, setChainOpen] = useState(false);
  const [outlineDraft, setOutlineDraft] = useState(() => chapter?.outline || '');
  const [outlineSaving, setOutlineSaving] = useState(false);
  const outlineSavingRef = useRef(false);
  // 异步保存回来时可能已经切章：用 ref 比较，切了就不回填输入框
  const outlineChapterRef = useRef(chapter?.id);
  // 本章素材体检：只读，写作页只给一行徽标；缺什么去设置里看。
  // 大纲决定谁出场，所以大纲落库后要重查一次。
  const [readiness, setReadiness] = useState(null);

  useEffect(() => {
    let alive = true;
    setReadiness(null);
    if (!chapter?.id) return () => {};
    api
      .get(`/chapters/${chapter.id}/materials/readiness`)
      .then((res) => {
        if (alive) setReadiness(res.data || null);
      })
      .catch(() => {
        if (alive) setReadiness(null);
      });
    return () => {
      alive = false;
    };
  }, [chapter?.id, chapter?.outline]);

  const readinessLine = useMemo(() => readinessBadge(readiness), [readiness]);

  useEffect(() => {
    outlineChapterRef.current = chapter?.id;
    setOutlineOpen(false);
    setOutlineDraft(chapter?.outline || '');
    setOutlineSaving(false);
    outlineSavingRef.current = false;
  }, [chapter?.id]);

  // ---- AI 改动账本 ----
  // 换章重拉；侧栏/编辑器写进 AI 结果后广播事件，这里跟着重拉。
  // 拉不到就当没有：账本挂了不该挡住写作。
  useEffect(() => {
    let alive = true;
    setAiChanges([]);
    if (!chapter?.id) return () => {};
    const load = () => {
      fetchAiChanges(chapter.id).then((list) => {
        if (alive) setAiChanges(list);
      });
    };
    load();
    const onChanged = (e) => {
      if (e?.detail?.chapterId && e.detail.chapterId !== chapter.id) return;
      load();
    };
    window.addEventListener('ct:ai-changes-changed', onChanged);
    return () => {
      alive = false;
      window.removeEventListener('ct:ai-changes-changed', onChanged);
    };
  }, [chapter?.id]);

  /** 账本里点「定位」：滚到那一段并标出改后的句子。 */
  const locateAiChange = useCallback((change) => {
    const words = anchorWords(change);
    window.dispatchEvent(
      new CustomEvent(CARD_HIGHLIGHT_EVENT, {
        detail: { blockId: change.blockId, words, label: '这处 AI 改动' },
      })
    );
    setLedgerOpen(false);
  }, []);

  /** 单条还原：只退这一段。被后续改动覆盖时引导整章退回，不假装成功。 */
  const restoreOneAiChange = useCallback(
    async (change) => {
      if (!chapter?.id) return;
      setLedgerBusy(true);
      const result = await restoreAiChange(chapter.id, change.id);
      setLedgerBusy(false);
      if (!result.ok) {
        if (result.code === 'SUPERSEDED') {
          message.warning('这一段之后又被改过，不能单条还原；可用「整章退回」回到第一次 AI 改动前');
        } else {
          message.error(result.error || '还原失败');
        }
        return;
      }
      const next = JSON.parse(result.chapter.blocks || '[]');
      setBlocks(next);
      message.success('已还原这一段');
    },
    [chapter?.id, setBlocks]
  );

  /** 整章退回：回到第一次 AI 改动之前。 */
  const rollbackAiChapter = useCallback(async () => {
    if (!chapter?.id) return;
    setLedgerBusy(true);
    const result = await rollbackAiChanges(chapter.id);
    setLedgerBusy(false);
    if (!result.ok) {
      message.error(result.error || '整章退回失败');
      return;
    }
    setBlocks(JSON.parse(result.chapter.blocks || '[]'));
    message.success('已退回第一次 AI 改动前');
  }, [chapter?.id, setBlocks]);

  const [activeBlockId, setActiveBlockId] = useState(null);
  const [activeFindingKey, setActiveFindingKey] = useState('');
  // 上一次行内改写写在哪儿。保留「再来一次」用，不靠当前选区：
  // 改完正文后选区已失效，若还拿旧偏移量重跑就会改错地方。
  const [lastInline, setLastInline] = useState(null);
  const [retrying, setRetrying] = useState(false);
  // 对照默认折起，作者要看全文再展开；换一次改写就回到折起状态。
  const [compareOpen, setCompareOpen] = useState(false);
  // 同一块意见被反复点击时，key 不变但作者仍然期望「再滚一次」。
  // 用递增序号触发块内的定位副作用，不把滚动逻辑塞进事件回调里。
  const [findingFocusSeq, setFindingFocusSeq] = useState(0);
  // 侧栏悬停只点亮对应句；和「点击定位」分开，避免鼠标一动正文就滚。
  const [hoverFindingKey, setHoverFindingKey] = useState('');
  // 审稿意见「去改」带过来的预填指令与目标区间。
  // 只在这一条意见的原文仍原样选中时显示，作者一换选区就收起。
  const [inlineSeed, setInlineSeed] = useState(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  // AI 改动账本。章节头显示条数，抽屉看明细；数据只在这里存一份，
  // 侧栏改完正文会广播 ct:ai-changes-changed，这里重拉。
  const [aiChanges, setAiChanges] = useState([]);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const [ledgerBusy, setLedgerBusy] = useState(false);
  // 侧栏选了某张人物卡 / 设定卡时，正文里命中的块整块标黄。
  // 纯视图状态：换章、关面板、换作品都靠事件清掉，不落库。
  const [cardHighlight, setCardHighlight] = useState(null);
  const pendingCardBlockRef = useRef(null);
  const editorRef = useRef(null);
  // 新章自动补的那一段：记下是哪一章补过，作者主动删光时不再偷偷加回来。
  const blankChapterRef = useRef('');
  // 段落刚插进 store 时 DOM 还没挂上，等下一次 blocks 更新再聚焦。
  const pendingFocusRef = useRef('');
  // 动作条显示的字数：只报选中的字数。没选中时动作条置灰，不显示数字。
  const selectedChars = countChars(selection?.text || '');
  // 预填指令只在「去改」选中的那一段仍然原样选着时生效；
  // 作者换选区后自动收起，不会拿上一条意见的指令去改别处。
  const seedInstruction =
    inlineSeed &&
    selection &&
    inlineSeed.blockId === selection.blockId &&
    inlineSeed.start === selection.start &&
    inlineSeed.end === selection.end
      ? inlineSeed.instruction
      : '';
  // 放不下三栏时（工作区改成抽屉布局）没有侧栏可藏，专注模式不成立。
  const isNarrow = useIsNarrow();
  const { focusMode, enterFocus, exitFocus } = useFocus();

  // 正文沟槽只挂「仍未处理、仍在正文里定位得到」的批注。
  // 数据来自 inlineModel（唯一数据源），不再自己跑一遍定位。
  const findingsByBlock = useMemo(() => {
    const map = new Map();
    inlineModel.notes.forEach((note) => {
      if (!note.blockId || note.archived) return;
      // 已接受的那一处也要留在正文：原句被替换后靠 afterText 重新定位，
      // 段落左侧的标记就是「已按这处改过 · 撤销替换」的入口。
      const open =
        note.status === 'open' || note.status === 'failed' || note.status === 'rewriting';
      const accepted = note.status === 'accepted' && Boolean(note.range);
      if (!open && !accepted) return;
      const item = { ...note, adopted: note.status === 'accepted' };
      if (!map.has(note.blockId)) map.set(note.blockId, []);
      map.get(note.blockId).push(item);
    });
    return map;
  }, [inlineModel]);

  // 侧栏点一条意见 → 滚到正文对应句并高亮。
  // 滚动交给 Block 里的镜像层：那里才知道句子落在块内第几行。
  useEffect(() => {
    const onFocusBlock = (e) => {
      const detail = e.detail || {};
      setActiveFindingKey(detail.findingKey || '');
      setFindingFocusSeq((n) => n + 1);
    };
    // 侧栏悬停只点亮正文对应句，不触发滚动。
    const onHighlightFinding = (e) => {
      const detail = e.detail || {};
      setHoverFindingKey(detail.findingKey || '');
    };
    window.addEventListener('ct:focus-block', onFocusBlock);
    window.addEventListener('ct:highlight-finding', onHighlightFinding);
    return () => {
      window.removeEventListener('ct:focus-block', onFocusBlock);
      window.removeEventListener('ct:highlight-finding', onHighlightFinding);
    };
  }, []);

  // 右栏「本轮 N 条批注在正文」/ 左栏点一条：滚到对应批注并展开气泡。
  useEffect(() => {
    const scrollToNote = (noteId) => {
      if (!noteId) return;
      setActiveNoteId(noteId);
      window.requestAnimationFrame(() => {
        document
          .querySelector(`[data-note-id="${cssEscape(noteId)}"]`)
          ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    };
    const onFocusNote = (event) => {
      scrollToNote(event?.detail?.noteId || '');
    };
    const onOpenNotes = () => {
      const first =
        inlineModel.notes.find((note) => note.marker > 0) || inlineModel.notes[0];
      if (first) scrollToNote(first.noteId);
    };
    const onFocusDraft = () => {
      document
        .querySelector('[data-draft-paragraph]')
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    window.addEventListener('ct:focus-note', onFocusNote);
    window.addEventListener('ct:open-notes', onOpenNotes);
    window.addEventListener('ct:focus-draft', onFocusDraft);
    return () => {
      window.removeEventListener('ct:focus-note', onFocusNote);
      window.removeEventListener('ct:open-notes', onOpenNotes);
      window.removeEventListener('ct:focus-draft', onFocusDraft);
    };
  }, [inlineModel.notes]);

  // 空章第一屏点「我先写」：把焦点放回正文，别的什么都不做。
  // 这里不新建面板也不落库，作者点完就能直接敲字。
  useEffect(() => {
    const onFocusEditor = () => {
      const target = editorRef.current?.querySelector('textarea');
      target?.focus();
    };
    window.addEventListener('ct:focus-editor', onFocusEditor);
    return () => window.removeEventListener('ct:focus-editor', onFocusEditor);
  }, []);

  /**
   * 侧栏「去改」：把这条意见锚定的原文选起来，并预填改写指令。
   *
   * 只准备入口，不发请求——作者看清指令、确认之后才真的动稿。
   */
  useEffect(() => {
    const onRewriteFinding = (event) => {
      const detail = event.detail || {};
      const block = blocks.find((item) => item.id === detail.blockId);
      if (!block) return;
      const length = String(block.content || '').length;
      const start = Math.max(0, Math.min(Number(detail.start) || 0, length));
      const end = Math.max(start, Math.min(Number(detail.end) || length, length));
      if (end <= start) return;
      dispatch({
        type: 'selection/set',
        selection: {
          blockId: block.id,
          start,
          end,
          text: String(block.content || '').slice(start, end),
        },
      });
      setInlineSeed({
        blockId: block.id,
        start,
        end,
        instruction: String(detail.instruction || ''),
      });
      window.dispatchEvent(
        new CustomEvent('ct:focus-block', { detail: { blockId: block.id } })
      );
    };
    window.addEventListener('ct:rewrite-finding', onRewriteFinding);
    return () => window.removeEventListener('ct:rewrite-finding', onRewriteFinding);
  }, [blocks, dispatch]);

  /** 正文沟槽点序号 → 选中该条意见并让侧栏滚过去。 */  const focusFinding = useCallback((finding) => {
    setActiveFindingKey(finding.key);
    setFindingFocusSeq((n) => n + 1);
    window.dispatchEvent(
      new CustomEvent('ct:focus-finding', {
        detail: { messageId: finding.messageId, findingKey: finding.key },
      })
    );
  }, []);

  // 侧栏选中/取消某张卡片：按命中的词给正文标黄。
  // 事件里带 blockId 时说明作者是从「出现位置」里点了某一章，
  // 要滚到那一块去——但切章是异步的，所以先记下来，等 blocks 到位再滚。
  useEffect(() => {
    const onCardHighlight = (e) => {
      const detail = e.detail || {};
      if (!detail.words || !detail.words.length) {
        setCardHighlight(null);
        pendingCardBlockRef.current = null;
        return;
      }
      setCardHighlight({ words: detail.words, label: detail.label || '' });
      if (detail.blockId) pendingCardBlockRef.current = detail.blockId;
    };
    window.addEventListener(CARD_HIGHLIGHT_EVENT, onCardHighlight);
    return () => window.removeEventListener(CARD_HIGHLIGHT_EVENT, onCardHighlight);
  }, []);

  useEffect(() => {
    const blockId = pendingCardBlockRef.current;
    if (!blockId || !cardHighlight) return;
    pendingCardBlockRef.current = null;
    const el = editorRef.current?.querySelector(`[data-block-id="${blockId}"]`);
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [blocks, cardHighlight]);

  // 当前章命中的块数。块级统计，与正文的标黄粒度保持一致。
  const cardHitBlocks = useMemo(() => {
    if (!cardHighlight?.words?.length) return 0;
    return blocks.filter((block) => {
      if (!block) return false;
      const texts = [block.content, block.speaker].filter((t) => typeof t === 'string' && t);
      return cardHighlight.words.some((w) => w && texts.some((t) => t.includes(w)));
    }).length;
  }, [blocks, cardHighlight]);

  // 选中的块被删掉（删除、撤销、换章）时，选区跟着作废，不留陈旧状态。
  useEffect(() => {
    if (selection && !blocks.some((b) => b.id === selection.blockId)) {
      dispatch({ type: 'selection/set', selection: null });
    }
  }, [blocks, selection, dispatch]);

  // 空章：补一个空段落，让第一屏就是能写的正文，而不是一排"添加内容块"。
  // 只补一次；作者把这一段删掉是明确意图，不再替他加回来。
  useEffect(() => {
    if (!chapter || blocks.length || blankChapterRef.current === chapter.id) return;
    blankChapterRef.current = chapter.id;
    const block = createBlock('paragraph');
    pendingFocusRef.current = block.id;
    insertBlock(0, block);
    setActiveBlockId(block.id);
  }, [chapter, blocks, insertBlock]);

  // 等新段落进了 DOM 再把光标放进去，作者点完入口就能敲第一句。
  useEffect(() => {
    const id = pendingFocusRef.current;
    if (!id) return;
    const el = editorRef.current?.querySelector(`[data-block-id="${id}"] textarea`);
    if (!el) return;
    pendingFocusRef.current = '';
    el.focus();
  }, [blocks]);

  // 点击正文以外的位置收起选区。
  //
  // 工具条固定在章节头里，不在正文滚动器内部：点它时必须单独豁免，
  // 否则 mousedown 会先清空选区，按钮的 click 来不及执行。
  useEffect(() => {
    const onMouseDown = (e) => {
      if (e.target.closest?.('.ct-inline-toolbar')) return;
      if (editorRef.current && !editorRef.current.contains(e.target)) {
        dispatch({ type: 'selection/set', selection: null });
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [dispatch]);

  const handleBlockChange = useCallback(
    (id, patch) => {
      updateBlock(id, patch);
    },
    [updateBlock]
  );

  const handleDelete = useCallback(
    (id) => {
      removeBlock(id);
    },
    [removeBlock]
  );

  const handleMove = useCallback(
    (id, offset) => {
      moveBlock(id, offset);
    },
    [moveBlock]
  );

  const handleConvert = useCallback(
    (id, type) => {
      convertBlock(id, type);
    },
    [convertBlock]
  );

  const handleAdd = useCallback(
    (type, index) => {
      const block = createBlock(type);
      const at = index ?? blocks.length;
      insertBlock(at, block);
      setActiveBlockId(block.id);
    },
    [blocks.length, insertBlock]
  );

  /**
   * 选区上报。除了「选中了哪一段」，还要处理「选区没了」：
   * 光标落回原处、焦点移走时都把状态收回，章节头那条动作栏才不会
   * 挂着上一段的字数继续可用。
   */
  const handleSelect = useCallback(
    (sel) => {
      if (sel) {
        dispatch({ type: 'selection/set', selection: sel });
        return;
      }
      if (selection) dispatch({ type: 'selection/set', selection: null });
    },
    [selection, dispatch]
  );

  /**
   * 行内 AI：拿回结构化结果后写回块内。
   * replace 替换选区，append 追加到块尾，其余按 comment 只展示不改稿。
   *
   * 动作条固定在章节头，不再由它自己关闭；改完稿后这里收起选区，
   * 免得「已选 N 字」还挂着旧偏移量，下一按就作用到错的位置。
   *
   * sel 可以显式传入：「再来一次」要在没有选区的情况下重跑同一个范围。
   */
  const runInline = useCallback(
    async (action, instruction, sel) => {
      const target0 = sel || selection;
      if (!target0 || !chapter) return;
      const target = blocks.find((b) => b.id === target0.blockId);
      if (!target) return;

      // 找茬统一交回右侧审稿面板：这里只把选中的原文递过去，
      // 由审稿人角色按同一套 findings 产出意见，不再弹只读对话框。
      if (action === 'critique') {
        window.dispatchEvent(
          new CustomEvent('ct:review-selection', {
            detail: { text: target0.text, blockId: target0.blockId },
          })
        );
        dispatch({ type: 'selection/set', selection: null });
        return;
      }

      // 查资料：把选中的原文与当前章/作品交给资料员，结果显示在右侧面板。
      // 这里不发 /api/ai/inline——它是一次独立的现场查，不改正文，
      // 作者在结果面板里自己决定插引用、取事实还是存素材。
      if (action === 'research') {
        window.dispatchEvent(
          new CustomEvent('ct:research-selection', {
            detail: {
              text: target0.text,
              blockId: target0.blockId,
              chapterId: chapter.id,
              workId: chapter.work_id,
            },
          })
        );
        dispatch({ type: 'selection/set', selection: null });
        return;
      }

      const post = async (extra) => {
        const res = await fetch('/api/ai/inline', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({
            action,
            instruction: [instruction, extra].filter(Boolean).join('；'),
            selection: target0.text,
            blockId: target0.blockId,
            blocks,
            workId: chapter.work_id,
            chapterId: chapter.id,
            roleKey: action === 'critique' ? 'critic' : 'editor',
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || '请求失败');
        return data;
      };

      try {
        let data = await post('');

        // 模型偶尔不写正文，只回一段说明（action=comment）。
        // 改写类动作要的是直接落笔：自动再要一次，明确不要建议；
        // 还是只给说明就按失败处理——原文不动，也不再弹建议框让作者确认。
        if (
          EDIT_ACTIONS.has(action) &&
          data.action !== 'replace' &&
          data.action !== 'append'
        ) {
          data = await post('直接输出改写后的正文，不要给建议、解释或说明。');
        }

        if (data.action === 'replace' && data.content) {
          const next =
            target.content.slice(0, target0.start) +
            data.content +
            target.content.slice(target0.end);

          // 模型被长度上限截断时只回一句，这里会把整段压成那一句。
          // 缩写是作者明确要求变短，其余动作都要过长度闸。
          const guard = assessRewrite(target.content, next, { action });
          if (!guard.ok) {
            // 被拦下时原文没动，选区也留着，作者可以直接再点一次或缩小选区。
            message.warning(guard.reason);
            return;
          }

          // 先记账再落笔：账本里的基线必须是改动前的整章，
          // 落笔之后再取就已经是改后的正文了。
          recordAiChanges({
            chapterId: chapter.id,
            source: 'inline',
            baselineBlocks: blocks,
            changes: [
              {
                blockId: target.id,
                blockIndex: blocks.findIndex((b) => b.id === target.id),
                before: target.content,
                after: next,
                action: 'replace',
                reason: data.reason || '',
                instruction: instruction || '',
              },
            ],
          });

          updateBlock(target.id, { content: next });
          // 记住写回后的区间、改写前的原句与模式：
          // 「再来一次」只在这段文字仍然原样时出现，「撤回」按原区间精确还原，
          // 不碰作者在别处顺手改的字。
          setLastInline({
            mode: 'replace',
            action,
            instruction,
            blockId: target.id,
            start: target0.start,
            end: target0.start + data.content.length,
            text: data.content,
            beforeText: target0.text,
          });
        } else if (
          data.action === 'append' &&
          data.content &&
          // 模型没按格式返回时服务端也会塞成 append，那种文本只有续写才敢直接落笔。
          (action === 'continue' || !data.parseFailed)
        ) {
          const appended = target.content + data.content;
          recordAiChanges({
            chapterId: chapter.id,
            source: 'inline',
            baselineBlocks: blocks,
            changes: [
              {
                blockId: target.id,
                blockIndex: blocks.findIndex((b) => b.id === target.id),
                before: target.content,
                after: appended,
                action: 'append',
                reason: data.reason || '',
                instruction: instruction || '',
              },
            ],
          });
          updateBlock(target.id, {
            content: target.content + data.content,
          });
          setLastInline({
            mode: 'append',
            action,
            instruction,
            blockId: target.id,
            start: target.content.length,
            end: target.content.length + data.content.length,
            text: data.content,
          });
        } else {
          // 没拿到正文：原文保留，选区留着，作者可以直接再点一次。
          message.warning('这次没有改出来，原文已保留');
          return;
        }

        dispatch({ type: 'selection/set', selection: null });
      } catch (e) {
        message.error(e.message || 'AI 调用失败');
      }
    },
    [blocks, chapter, selection, updateBlock, dispatch]
  );

  // 写回后的那段文字被改动（或块被删）：入口自动失效，避免在别的内容上重跑。
  const retryable = useMemo(() => {
    if (!lastInline) return null;
    const block = blocks.find((b) => b.id === lastInline.blockId);
    if (!block) return null;
    if (block.content.slice(lastInline.start, lastInline.end) !== lastInline.text) return null;
    return lastInline;
  }, [lastInline, blocks]);

  const retryLabel =
    INLINE_ACTIONS.find((a) => a.key === retryable?.action)?.label || '改写';

  // 对照内容：替换类逐字标出删改与新增；续写只展示新增的那一段。
  const inlineDiff = useMemo(() => {
    if (!retryable || retryable.mode === 'append') return null;
    return diffInline(retryable.beforeText || '', retryable.text || '');
  }, [retryable]);

  // 一行放不下才给「展开」，短句不额外挂一个没用的按钮。
  const compareLong =
    !!retryable &&
    Math.max((retryable.beforeText || '').length, (retryable.text || '').length) > 44;

  useEffect(() => {
    setCompareOpen(false);
  }, [lastInline]);

  // 撤回这一步改写：按写回时记下的区间精确还原，不依赖编辑器 undo 栈
  // （跨块写回后那个栈对不上位置）。改法：
  //   replace —— 把区间换回原句；append —— 把追加的那段切掉。
  // 区间外的字一律不碰。撤过一次，撤回与再来一次一起收起。
  const undoInline = useCallback(() => {
    if (!retryable) return;
    const block = blocks.find((b) => b.id === retryable.blockId);
    if (!block) return;
    const { content } = block;
    const next =
      retryable.mode === 'append'
        ? content.slice(0, retryable.start) + content.slice(retryable.end)
        : content.slice(0, retryable.start) +
          retryable.beforeText +
          content.slice(retryable.end);
    updateBlock(block.id, { content: next });
    setLastInline(null);
  }, [retryable, blocks, updateBlock]);

  const retryInline = useCallback(async () => {
    if (!retryable || retrying) return;
    const sel = {
      blockId: retryable.blockId,
      start: retryable.start,
      end: retryable.end,
      text: retryable.text,
    };
    setRetrying(true);
    try {
      await runInline(retryable.action, retryable.instruction, sel);
    } finally {
      setRetrying(false);
    }
  }, [retryable, retrying, runInline]);

  // 换章后上一次改写的位置不再有意义。
  useEffect(() => {
    setLastInline(null);
  }, [chapter?.id]);

  // 撤销/重做快捷键。Cmd+Z 撤销，Cmd+Shift+Z 与 Cmd+Y 重做。
  //
  // 只接管正文里的按键：焦点在 AI 提问框、章节标题、搜索框等输入控件时
  // 放行浏览器原生撤销，否则作者在提问框里按 ⌘Z，撤掉的是小说正文。
  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const target = e.target;
      const inManuscript = !!target?.closest?.('.ct-editor-blocks');
      const isField =
        target?.isContentEditable ||
        /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '');
      if (isField && !inManuscript) return;

      const key = e.key.toLowerCase();
      if (key === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (key === 'y') {
        e.preventDefault();
        redo();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [undo, redo]);

  const handleSaveNow = useCallback(async () => {
    if (!chapter) return;
    try {
      const res = await fetch(`/api/chapters/${chapter.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ blocks }),
      });
      if (!res.ok) throw new Error('保存失败');
      message.success('已保存');
    } catch (e) {
      message.error(e.message);
    }
  }, [blocks, chapter]);

  // 空作品的第一屏：点「新建第一章」先出建章卡，建完直接开写，
  // 不必先去左栏找那行小字。
  const [chapterCardOpen, setChapterCardOpen] = useState(false);

  // 导出前检查：范围 / 质量档 / 格式，先看清再下载。
  const [exportOpen, setExportOpen] = useState(false);

  // ---- 本章大纲入口 ----
  // 40 字是服务端判定「按大纲拆拍」的下限（services/agent/planGrounding.js），
  // 少于它仍按标题和上文推断，所以入口里直接写清「还差多少字」，
  // 避免作者以为填了就算数。
  const savedOutline = chapter?.outline || '';
  const outlineFlat = savedOutline.replace(/\s+/g, ' ').trim();
  const outlineSummary = outlineFlat
    ? `${outlineFlat.slice(0, 20)}${outlineFlat.length > 20 ? '…' : ''}`
    : '';
  const outlineChars = (outlineOpen ? outlineDraft : savedOutline).trim().length;
  const outlineDraftChars = outlineDraft.trim().length;
  const outlineDirty = outlineDraft !== savedOutline;
  const outlineActive = outlineFlat.length >= MIN_OUTLINE_CHARS;

  const commitOutline = useCallback(
    async (text = outlineDraft) => {
      if (!chapter?.id || outlineSavingRef.current) return null;
      const target = String(text ?? '');
      const chapterId = chapter.id;
      if (target === (chapter.outline || '')) return target;
      outlineSavingRef.current = true;
      setOutlineSaving(true);
      const saved = await saveChapterOutline(chapterId, target);
      outlineSavingRef.current = false;
      setOutlineSaving(false);
      if (saved === null) return null;
      // 保存期间如果已经切章，只落库不回填，新章的输入框保持新章内容
      if (outlineChapterRef.current === chapterId) setOutlineDraft(saved);
      return saved;
    },
    [chapter, outlineDraft, saveChapterOutline]
  );

  const saveOutlineNow = useCallback(async () => {
    const saved = await commitOutline();
    if (saved !== null) message.success('大纲已保存');
  }, [commitOutline]);

  // 侧栏「改事件链」发的是跨组件事件：只在当前章匹配时打开弹窗。
  useEffect(() => {
    const handler = (event) => {
      if (!event?.detail?.open) return;
      if (event.detail.chapterId && event.detail.chapterId !== chapter?.id) return;
      setChainOpen(true);
    };
    window.addEventListener('ct:story-chain-changed', handler);
    return () => window.removeEventListener('ct:story-chain-changed', handler);
  }, [chapter?.id]);

  if (!chapter) {
    const hasChapters = (chapters || []).some((c) => c.work_id === work?.id);
    // 一本还没章节的书：第一屏就放一个能点的开始，不必去左栏找那行小字。
    const canCreate = Boolean(work) && !hasChapters;
    return (
      <>
        <EmptyState
          className="ct-empty-fill"
          text={canCreate ? '这本书还没有章节' : '从左侧选择一个章节开始写作'}
          action={
            canCreate ? (
              <Button type="primary" onClick={() => setChapterCardOpen(true)}>
                新建第一章
              </Button>
            ) : null
          }
        />
        {canCreate && (
          <ChapterCreateModal
            open={chapterCardOpen}
            workId={work.id}
            chapters={chapters}
            onClose={() => setChapterCardOpen(false)}
          />
        )}
      </>
    );
  }

  const wordCount = countBlockWords(blocks);

  return (
    <div className="ct-editor">
      {/* 章节头 */}
      <header className="ct-editor-head">
        <div className="ct-editor-head-row">
          <Input
            variant="borderless"
            className="ct-chapter-title"
            defaultValue={chapter.title}
            // 标题是非受控输入（打字时不回写 state，避免每次按键重渲染）。
            // key 里带上标题：从章节树改名后 store 里的标题变了，
            // 这里若不重挂载，屏幕上还是旧字，直到切章才刷新。
            key={`${chapter.id}:${chapter.title}`}
            onBlur={(e) => {
              const title = e.target.value.trim();
              if (!title || title === chapter.title) return;
              // 走 store：章节树与标题栏读同一份状态，改完两边一起变
              renameChapter(chapter.id, title);
            }}
          />

          {/* 交付质量徽标：只有跑过门禁的章节才显示，点开看具体硬伤。
              pass 内再分档：合格不额外标，良好/优秀写成「可交付·良好」。 */}
          {chapter.quality && chapter.quality.status !== 'unchecked' ? (
            (() => {
              const grade = String(chapter.quality.grade || '');
              const label =
                chapter.quality.status === 'pass'
                  ? grade && grade !== '合格'
                    ? `可交付·${grade}`
                    : '可交付'
                  : '草稿';
              return (
                <Popover
                  trigger="click"
                  placement="bottomLeft"
                  title={label}
                  content={<QualityReasons quality={chapter.quality} />}
                >
                  <button
                    type="button"
                    className={`ct-quality is-${chapter.quality.status}`}
                    title="点击查看质量检查原因"
                  >
                    {label}
                  </button>
                </Popover>
              );
            })()
          ) : null}

          {/* AI 改动账本入口：这一章被 AI 改过几处。没改过就不摆这个入口，
              空账本不该占章节头。 */}
          {aiChanges.length ? (
            <Tooltip title="看 AI 改过这一章哪些地方，可单条还原或整章退回">
              <button
                type="button"
                className="ct-ledger-chip"
                onClick={() => setLedgerOpen(true)}
              >
                改动 {aiChanges.length} 处
              </button>
            </Tooltip>
          ) : null}

          <Space size={6} wrap className="ct-editor-tools">
            <span className="ct-wordcount">
              <b className="ct-wordcount-num">{wordCount}</b>{' '}
              <em>字</em>
              {wordCount >= 10000 ? <em>（{formatWords(wordCount)}）</em> : null}
            </span>
            <span className={`ct-save-state is-${saveStatus || 'idle'}`}>
              {SAVE_LABEL[saveStatus] || SAVE_LABEL.idle}
            </span>
            <span className="ct-tool-sep" />
            <Tooltip title="撤销（⌘Z）">
              <Button
                size="small"
                type="text"
                icon={<UndoOutlined />}
                disabled={!past.length}
                onClick={undo}
              />
            </Tooltip>
            <Tooltip title="重做（⌘⇧Z）">
              <Button
                size="small"
                type="text"
                icon={<RedoOutlined />}
                disabled={!future.length}
                onClick={redo}
              />
            </Tooltip>

            {/* 历史版本、保存、导出都是偶尔用一次的动作，收进「⋯」；
                章节头只留「保存态」这行文字常驻，作者随时知道稿子落没落库。 */}
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                items: [
                  {
                    key: 'story-chain',
                    icon: <NodeIndexOutlined />,
                    label: '本章事件链',
                    onClick: () => setChainOpen(true),
                  },
                  {
                    key: 'history',
                    icon: <HistoryOutlined />,
                    label: '历史版本',
                    onClick: () => setHistoryOpen(true),
                  },
                  {
                    key: 'save',
                    icon: <SaveOutlined />,
                    label: '立即保存',
                    onClick: handleSaveNow,
                  },
                  {
                    key: 'export',
                    icon: <DownloadOutlined />,
                    label: '导出…',
                    onClick: () => setExportOpen(true),
                  },
                ],
              }}
            >
              <Button
                size="small"
                type="text"
                icon={<MoreOutlined />}
                title="更多（历史版本 / 保存 / 导出）"
                aria-label="更多章节操作"
              />
            </Dropdown>

            {/* 专注模式入口。
                放在最右：它属于「视图」类动作，跟「编辑」类动作
                （撤销/重做/保存/导出）分开。 */}
            {!isNarrow && (
              <Tooltip title={focusMode ? '退出专注模式（Esc）' : '专注模式（⌘.）'}>
                <Button
                  size="small"
                  type="text"
                  icon={focusMode ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
                  onClick={focusMode ? exitFocus : enterFocus}
                  aria-label={focusMode ? '退出专注模式' : '进入专注模式'}
                />
              </Tooltip>
            )}
          </Space>
        </div>

        {/* 本章大纲：空着时只是一行文字入口，不占空框；
            填过之后收起成「大纲 · 前 20 字」，不用点开也知道这章填过。
            放在章节头下方常驻，因为它直接影响这一章怎么写，
            塞进「⋯」菜单会变成第二个点击才发现的东西。 */}
        <div className="ct-outline">
          <button
            type="button"
            className={`ct-outline-entry${outlineOpen ? ' is-open' : ''}`}
            onClick={() => setOutlineOpen((v) => !v)}
            aria-expanded={outlineOpen}
            title={outlineOpen ? '收起大纲' : outlineFlat ? '展开并编辑本章大纲' : '给这一章填大纲'}
          >
            <FileTextOutlined className="ct-outline-entry-icon" />
            <span className="ct-outline-entry-title">本章大纲</span>
            {outlineFlat ? (
              <span className="ct-outline-entry-summary">{outlineSummary}</span>
            ) : (
              <span className="ct-outline-entry-empty">填写</span>
            )}
            {/* 展开时状态在面板里说，标题行不再重复一遍 */}
            {!outlineOpen && outlineActive ? (
              <span className="ct-outline-entry-mode">按大纲生成</span>
            ) : !outlineOpen && outlineFlat ? (
              <span className="ct-outline-entry-hint">
                再写 {Math.max(0, MIN_OUTLINE_CHARS - outlineChars)} 字启用
              </span>
            ) : null}
            <DownOutlined className={`ct-outline-caret${outlineOpen ? ' is-open' : ''}`} />
          </button>

          {/* 素材体检徽标：只占元信息一行；开写前 agent 会自动补能补的缺口。 */}
          {readinessLine.text ? (
            <span
              className={`ct-readiness is-${readinessLine.tone}`}
              title={readinessLine.title}
            >
              {readinessLine.text}
            </span>
          ) : null}

          {outlineOpen && (
            <div className="ct-outline-panel">
              <Input.TextArea
                value={outlineDraft}
                onChange={(e) => setOutlineDraft(e.target.value)}
                onBlur={() => {
                  if (outlineDraft !== savedOutline) commitOutline(outlineDraft);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    saveOutlineNow();
                  }
                }}
                autoSize={{ minRows: 3, maxRows: 8 }}
                placeholder="这一章要发生什么：谁、在哪、因为什么、走到哪一步结束。"
                aria-label="本章大纲"
              />
              <div className="ct-outline-foot">
                <span className={`ct-outline-mode-hint${outlineActive ? ' is-active' : ''}`}>
                  {outlineActive
                    ? '已启用：写手会按这份大纲拆拍生成，不再只靠标题和上文。'
                    : `写满 ${MIN_OUTLINE_CHARS} 字才会按大纲生成（当前 ${outlineDraftChars} 字）。`}
                  {!outlineActive && outlineDraftChars >= MIN_OUTLINE_CHARS ? '保存后生效。' : ''}
                </span>
                <Space size={6}>
                  <Button
                    size="small"
                    type="primary"
                    loading={outlineSaving}
                    disabled={!outlineDirty}
                    onClick={saveOutlineNow}
                    title="保存（⌘/Ctrl+Enter）"
                  >
                    保存
                  </Button>
                  <Button
                    size="small"
                    type="text"
                    onClick={() => {
                      setOutlineOpen(false);
                      if (outlineDraft !== savedOutline) commitOutline(outlineDraft);
                    }}
                  >
                    收起
                  </Button>
                </Space>
              </div>
            </div>
          )}
        </div>

        {/* 跨章前情：上一章摘要、未解线索、在场人物。
            新章顶部常驻，作者改的那一句会随生成请求带上。 */}
        <ChapterRecap key={chapter.id} chapter={chapter} />

        {/* 动作条固定在章节头：不再跟着光标飘、不压正文。
            没选中文字时连槽位内容一起不渲染；槽位本身保留高度，
            出现/消失时章节头不伸缩，正文第一行不会上下跳。 */}
        <div className="ct-editor-actions">
          {selectedChars > 0 ? (
            <BlockToolbar
              selectedChars={selectedChars}
              seedInstruction={seedInstruction}
              onRun={runInline}
              onClose={() => {
                setInlineSeed(null);
                dispatch({ type: 'selection/set', selection: null });
              }}
            />
          ) : retryable ? (
            /* 改写对照：新版已经落进正文，这里并排留一份原文供比对。
               默认原文/新版各折一行（共两行），长文可展开；
               入口只认写回后那段文字，正文一改或换章就自己消失。 */
            <div className="ct-compare" role="group" aria-label="改写对照">
              <div className="ct-compare-body">
                {retryable.mode !== 'append' && (
                  <div className="ct-compare-row">
                    <span className="ct-compare-tag">原文</span>
                    <span className={`ct-compare-text${compareOpen ? ' is-open' : ''}`}>
                      {inlineDiff
                        ? renderDiff(inlineDiff.beforeSegs, 'del')
                        : retryable.beforeText}
                    </span>
                  </div>
                )}
                <div className="ct-compare-row">
                  <span className="ct-compare-tag is-new">
                    {retryable.mode === 'append' ? '新增' : '新版'}
                  </span>
                  <span className={`ct-compare-text${compareOpen ? ' is-open' : ''}`}>
                    {inlineDiff ? renderDiff(inlineDiff.afterSegs, 'add') : retryable.text}
                  </span>
                </div>
              </div>

              <div className="ct-compare-acts">
                {compareLong && (
                  <button
                    type="button"
                    className="ct-inline-btn is-quiet"
                    onClick={() => setCompareOpen((v) => !v)}
                  >
                    {compareOpen ? '收起' : '展开'}
                  </button>
                )}
                <button
                  type="button"
                  className="ct-inline-btn"
                  onClick={undoInline}
                  title="还原改写前的原文"
                >
                  还原原文
                </button>
                <button
                  type="button"
                  className={`ct-inline-btn${retrying ? ' is-busy' : ''}`}
                  onClick={retryInline}
                  disabled={retrying}
                  title={`再用「${retryLabel}」改一次`}
                >
                  <span className="ct-inline-label">再来一次</span>
                  {retrying && (
                    <span className="ct-inline-loading" aria-hidden="true">
                      <Spin size="small" />
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="ct-inline-btn"
                  onClick={() => setLastInline(null)}
                  title="保留新版，收起对照"
                >
                  用新版
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </header>

      {/* 卡片定位提示条。作者从左侧点了某张卡后，得知道"现在标的是谁、
          本章有没有"，否则正文突然一片黄会让人莫名其妙。 */}
      {cardHighlight && (
        <div className="ct-card-highlight-bar">
          <span>
            正在标出「{cardHighlight.label || cardHighlight.words.join('、')}」
            {cardHitBlocks > 0 && `　本章 ${cardHitBlocks} 段`}
          </span>
          <button
            type="button"
            className="ct-card-highlight-close"
            onClick={() => emitCardHighlight({ words: [] })}
          >
            取消标黄
          </button>
        </div>
      )}

      {/* 正文区。
          格线只画在内容块这一层：块高都是 34px 的整数倍，格线正好收在
          最后一行下面。挂在滚动容器上时，格子会一直铺到容器边缘，
          最后一条被裁在半格中间，就成了一条时有时无、位置随内容浮动的横线。 */}
      <div ref={editorRef} className="ct-editor-scroll">
        <div className="ct-editor-body">
          {/* 待定稿与批注都在正文这一层：折叠条占一行 34px，段落内联，
              气泡只在本段下方展开，不再固定铺在正文上方。 */}
          <div className="ct-editor-blocks ct-ruled">
            {pendingDraft ? (
              <InlineDraftBar
                draft={pendingDraft}
                applied={draftApplied}
                disabled={chapterDraft.disabled || noteActions.accepting}
                chapterLabel={chapter?.seq ? `第 ${chapter.seq} 章` : ''}
                noteCount={inlineModel.counts.open}
                onSetAll={chapterDraft.setAll}
                onApply={chapterDraft.apply}
                onRevert={chapterDraft.revert}
                onDiscard={chapterDraft.discard}
                onOpenTaskSheet={() =>
                  window.dispatchEvent(new CustomEvent('ct:open-task-sheet'))
                }
                onOpenAnnotations={() =>
                  window.dispatchEvent(new CustomEvent('ct:open-annotations'))
                }
                onOpenDraft={() =>
                  document
                    .querySelector('[data-draft-paragraph]')
                    ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
                }
              />
            ) : null}

            {inlineModel.items.map((item, index) => {
              const notes = inlineModel.notesByParagraph.get(item.paragraphId) || [];
              if (item.origin === 'draft') {
                return (
                  <React.Fragment key={item.id}>
                    <InlineDraftParagraph
                      paragraph={item.paragraph}
                      disabled={chapterDraft.disabled}
                      located={locatedParagraphId === item.paragraphId}
                      onToggle={(accepted) =>
                        chapterDraft.setAccepted?.(item.draftParagraphId, accepted)
                      }
                      onRewrite={(paragraph) =>
                        window.dispatchEvent(
                          new CustomEvent('ct:rewrite-draft-paragraph', {
                            detail: {
                              msgId: chapterDraft.draftMsg?.id,
                              paragraphId: paragraph?.id,
                            },
                          })
                        )
                      }
                      onEditText={(next) =>
                        chapterDraft.editParagraphText?.(item.draftParagraphId, next)
                      }
                      onUndoEdit={() => chapterDraft.undoParagraphEdit?.()}
                    />
                    <ParagraphNotes
                      notes={notes}
                      activeId={activeNoteId}
                      busyBlocks={noteActions.busyBlocks}
                      acceptingId={noteActions.acceptingId}
                      preview={noteActions.preview}
                      disabled={chapterDraft.disabled}
                      onOpen={setActiveNoteId}
                      onAccept={noteActions.accept}
                      onPreview={noteActions.previewNote}
                      onAdopt={noteActions.adopt}
                      onClosePreview={noteActions.closePreview}
                      onUndo={noteActions.undo}
                      onReview={noteActions.review}
                    />
                  </React.Fragment>
                );
              }
              return (
                <React.Fragment key={item.id}>
                  <div className={item.archived ? 'ct-inline-archived' : 'ct-inline-block'}>
                    <Block
                      block={item.block}
                      index={index}
                      total={inlineModel.items.length}
                      isActive={activeBlockId === item.blockId}
                      highlightWords={cardHighlight?.words || null}
                      findings={findingsByBlock.get(item.blockId) || []}
                      activeFindingKey={activeFindingKey}
                      highlightFindingKey={hoverFindingKey}
                      focusSeq={findingFocusSeq}
                      onFindingClick={(finding) => {
                        focusFinding(finding);
                        setActiveNoteId(finding.noteId || finding.key);
                      }}
                      onUndoNote={(finding) => noteActions.undo(finding)}
                      onFocus={() => setActiveBlockId(item.blockId)}
                      onChange={(patch) => handleBlockChange(item.blockId, patch)}
                      onSelect={handleSelect}
                      onDelete={() => handleDelete(item.blockId)}
                      onMove={(offset) => handleMove(item.blockId, offset)}
                      onConvert={(id, type) => handleConvert(id, type)}
                    />
                  </div>
                  <ParagraphNotes
                    notes={notes}
                    activeId={activeNoteId}
                    busyBlocks={noteActions.busyBlocks}
                    acceptingId={noteActions.acceptingId}
                    preview={noteActions.preview}
                    disabled={chapterDraft.disabled}
                    onOpen={setActiveNoteId}
                    onAccept={noteActions.accept}
                    onPreview={noteActions.previewNote}
                    onAdopt={noteActions.adopt}
                    onClosePreview={noteActions.closePreview}
                    onUndo={noteActions.undo}
                    onReview={noteActions.review}
                  />
                </React.Fragment>
              );
            })}
          </div>

          <BlockPalette onAdd={(type) => handleAdd(type)} />
        </div>
      </div>

      <StoryChainPanel
        chapterId={chapter.id}
        open={chainOpen}
        onClose={() => setChainOpen(false)}
      />

      <VersionHistoryPanel open={historyOpen} onClose={() => setHistoryOpen(false)} />

      <AiChangeLedger
        open={ledgerOpen}
        changes={aiChanges}
        chapterTitle={chapter.title}
        busy={ledgerBusy}
        onClose={() => setLedgerOpen(false)}
        onLocate={locateAiChange}
        onRestore={restoreOneAiChange}
        onRollback={rollbackAiChapter}
      />

      <ExportDialog
        open={exportOpen}
        workId={chapter.work_id}
        currentChapterId={chapter.id}
        currentVolume={chapter.volume || ''}
        onClose={() => setExportOpen(false)}
      />
    </div>
  );
}
