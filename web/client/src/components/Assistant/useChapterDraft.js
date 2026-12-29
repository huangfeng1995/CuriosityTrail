import { useCallback, useEffect, useMemo, useRef } from 'react';
import { App as AntApp } from 'antd';
import { useWorkspace } from '../../store/workspace';
import { applyDraftToBlocks, createDraft, normalizeStaged } from './draftParagraphs';
import { changesBetweenBlocks, recordAiChanges } from '../Editor/aiLedger';
import { scanAdoptedBlock } from './proposalScan';

/**
 * 整章写入：生成完直接进正文，撤销收进章节菜单。
 *
 * 写手返回整章（续写 / 插入 / 不带 target 的整章改写）时，不再让作者
 * 逐段勾选再点「写入正文」——正文立即落地，一次写死；作者不满意再去
 * 章节「⋯」菜单里撤销这一次写入，整章逐字回到生成前。
 *
 * 这里是整章写入与撤销的唯一实现：侧栏只负责把「这条回复该写」记下来，
 * 中间编辑器只读 applied 决定菜单项，落笔规则只有一份。
 *
 * 纯函数规则仍在 ./draftParagraphs（拆段、落位、块类型）。
 */

/** 哪些回复算「整章」：写手 + 续写/插入/不带目标的整章改写，且内容非空。 */
export function isChapterWriteMessage(msg) {
  if (!msg || msg.role !== 'assistant') return false;
  if (msg.roleKey !== 'writer') return false;
  if (!String(msg.content || '').trim()) return false;
  const action = msg.action || '';
  if (action === 'append' || action === 'insert') return true;
  if (action === 'replace' && !msg.target) return true;
  return false;
}

/** 一条消息在本地存储里的键：本地临时 id 与服务端 id 都算同一份。 */
function keysOf(msg) {
  return [msg?.id, msg?.serverMessageId]
    .map((key) => String(key || ''))
    .filter(Boolean);
}

/**
 * 写入记录存在浏览器本地。
 *
 * 记录三种事实，刷新后都要能读回来：
 *   - pending：这一轮是作者刚让写手写的，还没落笔（跨章时等切回来再写）；
 *   - writes[key].applied：已经写过（刷新后不再重写，菜单里仍可撤销）；
 *   - writes[key].snapshot：写入前的整章块，撤销时逐字还原。
 *
 * 只按章存；不跨设备、不跨浏览器同步（撤销是本地快照）。
 */
const STORAGE_KEY = 'ct:chapter-writes';

/** 旧版本把待定稿留在本地：首次加载时写一次，然后清掉。 */
const LEGACY_DRAFT_KEYS = ['ct:pending-drafts', 'ct:chapter-draft'];

function readStore() {
  if (typeof window === 'undefined') return {};
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch (e) {
    return {};
  }
}

function writeStore(store) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    /* 存不下只丢「刷新后仍可撤销」，不影响这一次写入 */
  }
}

function readChapterRecord(chapterId) {
  if (!chapterId) return { pending: [], writes: {} };
  const record = readStore()[chapterId];
  if (!record || typeof record !== 'object') return { pending: [], writes: {} };
  return {
    pending: Array.isArray(record.pending) ? record.pending : [],
    writes: record.writes && typeof record.writes === 'object' ? record.writes : {},
  };
}

function saveChapterRecord(chapterId, record) {
  if (!chapterId) return;
  const store = readStore();
  store[chapterId] = record;
  writeStore(store);
}

function overlaps(entryKeys, msg) {
  const wants = keysOf(msg);
  return (entryKeys || []).some((key) => wants.includes(String(key)));
}

function findWrite(record, msg) {
  return Object.values(record.writes || {}).find((entry) =>
    overlaps(entry && entry.keys, msg)
  ) || null;
}

function findPending(record, msg) {
  return (record.pending || []).find((entry) => overlaps(entry && entry.keys, msg)) || null;
}

/**
 * 记下「这条整章回复待写入」。
 *
 * 由侧栏在收到 action / done 时调用：生成发生在这一章，就先挂一笔账；
 * 作者中途切走也没关系——切回来时按这份记录再写一次。
 * 只记标识与落位口径，不复制正文（正文在消息上）。
 */
export function markChapterWritePending(chapterId, msg) {
  if (!chapterId || !msg) return;
  const keys = keysOf(msg);
  if (!keys.length) return;
  const record = readChapterRecord(chapterId);
  // 已经写过 / 已经撤销过的回复不再挂待写；只把新出现的标识并进那一笔，
  // 这样刷新后按服务端 id 也能找到同一份撤销快照。
  const written = findWrite(record, msg);
  if (written) {
    written.keys = [...new Set([...(written.keys || []), ...keys])];
    saveChapterRecord(chapterId, record);
    return;
  }
  const existing = findPending(record, msg);
  const next = {
    keys: [...new Set([...(existing?.keys || []), ...keys])],
    action: msg.action || existing?.action || 'append',
    target: msg.target || existing?.target || '',
    chapterMode: msg.chapterMode || existing?.chapterMode || '',
  };
  record.pending = [
    ...record.pending.filter((entry) => entry !== existing),
    next,
  ];
  saveChapterRecord(chapterId, record);
}

/** 这条回复在这一章已经写过（applied=true）还是被撤销过（applied=false）。 */
export function readChapterWrite(chapterId, msg) {
  if (!chapterId || !msg) return null;
  return findWrite(readChapterRecord(chapterId), msg);
}

/**
 * 旧版待定稿迁移：本地还压着一份没落笔的草稿时，写入一次后清掉。
 *
 * 旧版的「待定稿」是作者已经看过、只差一次点击的正文；新流程没有这一步，
 * 留着它只会变成一份谁也看不见的数据。只迁当前章，写完立即删键。
 */
function migrateLegacyDraft(chapterId) {
  if (typeof window === 'undefined' || !chapterId) return null;
  let saved = null;
  for (const key of LEGACY_DRAFT_KEYS) {
    try {
      const raw = JSON.parse(window.localStorage.getItem(key) || 'null');
      const entry = raw && typeof raw === 'object' ? raw[chapterId] : null;
      if (entry && !saved) saved = entry;
    } catch (e) {
      saved = null;
    }
  }
  // 不管有没有可迁移的草稿，旧键都清掉：新流程不再读它们。
  LEGACY_DRAFT_KEYS.forEach((key) => {
    try {
      const raw = JSON.parse(window.localStorage.getItem(key) || 'null');
      if (!raw || typeof raw !== 'object') return;
      if (Object.prototype.hasOwnProperty.call(raw, chapterId)) {
        delete raw[chapterId];
        window.localStorage.setItem(key, JSON.stringify(raw));
      }
    } catch (e) {
      /* 删不掉只影响这一次迁移 */
    }
  });
  if (!saved || saved.draftApplied) return null;
  const staged = normalizeStaged(saved.staged);
  if (!staged) return null;
  return {
    staged,
    action: saved.stagedAction || 'append',
    target: saved.stagedTarget || '',
    chapterMode: saved.chapterMode || '',
  };
}

export default function useChapterDraft() {
  const { work, chapter, blocks, messages, dispatch, replaceBlocks, saveNow } = useWorkspace();
  const { message: toast } = AntApp.useApp();

  // 落笔要用最新的块：effect 里的闭包可能是上一帧的。
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;
  // 同一条回复只写一次（StrictMode 会重复跑 effect）。
  const writingRef = useRef(new Set());
  const migratedRef = useRef('');

  // 当前章最近一条整章回复：菜单撤销看的是它。
  const latest = useMemo(() => {
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const msg = list[i];
      if (!msg || msg.chapterId !== chapter?.id) continue;
      if (isChapterWriteMessage(msg)) return msg;
    }
    return null;
  }, [messages, chapter?.id]);

  const applied = Boolean(latest?.draftApplied);

  /** 真正落笔：整章一次替换，落笔前存一份整章快照供撤销。 */
  const writeMessage = useCallback(
    (msg, pending) => {
      if (!msg || !chapter?.id) return false;
      if (msg.chapterId && msg.chapterId !== chapter.id) return false;
      const action = pending?.action || msg.action || '';
      const target = pending?.target || msg.target || '';
      const chapterMode = pending?.chapterMode || msg.chapterMode || '';
      const draft = createDraft(msg.content, { chapterMode });
      if (!draft) {
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { writeError: true },
        });
        return false;
      }
      const result = applyDraftToBlocks(
        blocksRef.current,
        draft,
        action,
        target,
        chapterMode
      );
      if (!result) {
        dispatch({
          type: 'message/update',
          id: msg.id,
          patch: { writeError: true },
        });
        return false;
      }

      const before = blocksRef.current;
      replaceBlocks(result.blocks);
      recordAiChanges({
        chapterId: chapter.id,
        source: 'chapter',
        baselineBlocks: before,
        changes: changesBetweenBlocks(before, result.blocks).map((item) => ({
          ...item,
          reason: msg.reason || '',
          instruction: '',
        })),
      });

      // 落笔成功：记下「写过」与生成前的整章快照，同时摘掉待写标记。
      const record = readChapterRecord(chapter.id);
      const keys = [...new Set([...(pending?.keys || []), ...keysOf(msg)])];
      if (pending) {
        record.pending = record.pending.filter((entry) => entry !== pending);
      }
      const existing = findWrite(record, msg);
      if (existing) {
        record.pending = record.pending.filter((entry) => !overlaps(entry.keys, msg));
        existing.applied = true;
        existing.snapshot = before;
        existing.keys = [...new Set([...(existing.keys || []), ...keys])];
      } else {
        record.writes[keys[0]] = { keys, applied: true, snapshot: before };
      }
      saveChapterRecord(chapter.id, record);

      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          applied: true,
          draftApplied: true,
          stagedSnapshot: before,
          writeError: false,
          chapterMode,
        },
      });
      toast.success('已写入正文');

      // 卡片沉淀：正文落地后异步识别这一段里的新人物/新设定/新情节。
      // 不 await、不报错——识别失败绝不能打断写作。
      const acceptedText = result.blocks
        .filter((block) => result.insertedIds.includes(block.id))
        .map((block) => block.content)
        .filter(Boolean)
        .join('\n\n');
      if (work?.id && acceptedText) {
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
      return true;
    },
    [chapter?.id, dispatch, replaceBlocks, toast, work?.id]
  );

  // 生成完直接写：只写「这一轮刚生成、还没落笔」的整章回复。
  //
  // 从服务端回放出来的历史整章回复没有待写记录，不会被当成新稿再写一遍；
  // 作者中途切走时记录还在，切回这一章再写一次。
  useEffect(() => {
    if (!chapter?.id || !latest) return;
    const key = keysOf(latest).join('|');
    if (!key || writingRef.current.has(key)) return;
    if (latest.draftApplied || latest.writeError) return;
    const record = readChapterRecord(chapter.id);
    if (findWrite(record, latest)) return;
    const pending = findPending(record, latest);
    if (!pending) return;
    writingRef.current.add(key);
    const ok = writeMessage(latest, pending);
    if (!ok) {
      // 失败不自动重试：等作者点那条消息下的「重试写入」。
      const next = readChapterRecord(chapter.id);
      next.pending = next.pending.filter((entry) => entry !== pending);
      saveChapterRecord(chapter.id, next);
    }
    writingRef.current.delete(key);
  }, [
    chapter?.id,
    latest,
    latest?.content,
    latest?.draftApplied,
    latest?.writeError,
    writeMessage,
  ]);

  // 旧版待定稿：第一次打开这一章时写一次，然后清掉本地键。
  useEffect(() => {
    if (!chapter?.id || migratedRef.current === chapter.id) return;
    // 正文还没载入时不能迁移，否则会把一整章写进空正文里。
    if (!(blocks || []).length && String(chapter?.content || '').trim()) return;
    migratedRef.current = chapter.id;
    const legacy = migrateLegacyDraft(chapter.id);
    if (!legacy) return;
    const result = applyDraftToBlocks(
      blocksRef.current,
      legacy.staged,
      legacy.action,
      legacy.target,
      legacy.chapterMode
    );
    if (!result) return;
    replaceBlocks(result.blocks);
    toast.info('已把上次没写入的草稿写进正文');
  }, [chapter?.id, chapter?.content, blocks, replaceBlocks, toast]);

  // 刷新 / 切回这一章：把「写过 / 撤销过」从本地记录贴回消息上，
  // 菜单据此决定是否给「撤销这次写入」，自动写入也不会重来一遍。
  useEffect(() => {
    if (!chapter?.id) return;
    const list = Array.isArray(messages) ? messages : [];
    list.forEach((msg) => {
      if (!msg || msg.chapterId !== chapter.id || !isChapterWriteMessage(msg)) return;
      const entry = findWrite(readChapterRecord(chapter.id), msg);
      if (!entry) return;
      const wantApplied = Boolean(entry.applied);
      if (msg.draftApplied === wantApplied && (!wantApplied || msg.stagedSnapshot)) return;
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: {
          applied: wantApplied,
          draftApplied: wantApplied,
          stagedSnapshot: entry.snapshot || null,
        },
      });
    });
  }, [chapter?.id, messages, dispatch]);

  /** 作者点「重试写入」：这一次失败过的整章回复再落一次笔。 */
  const retry = useCallback(
    (msg) => {
      if (!msg || !chapter?.id) return;
      const record = readChapterRecord(chapter.id);
      const pending = findPending(record, msg) || {
        keys: keysOf(msg),
        action: msg.action || 'append',
        target: msg.target || '',
        chapterMode: msg.chapterMode || '',
      };
      // 失败时已把待写标记摘掉了，这里补回去，保证记录与消息一致。
      if (!findPending(record, msg)) {
        record.pending = [...record.pending, pending];
        saveChapterRecord(chapter.id, record);
      }
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { writeError: false },
      });
      writeMessage(msg, pending);
    },
    [chapter?.id, dispatch, writeMessage]
  );

  // 「重试写入」在侧栏的消息里，落笔仍在这里做：只走事件，不复制逻辑。
  useEffect(() => {
    const onRetry = (event) => {
      const messageId = event?.detail?.messageId;
      if (!messageId) return;
      const msg = (Array.isArray(messages) ? messages : []).find(
        (item) => item && item.id === messageId
      );
      if (msg) retry(msg);
    };
    window.addEventListener('ct:retry-chapter-write', onRetry);
    return () => window.removeEventListener('ct:retry-chapter-write', onRetry);
  }, [messages, retry]);

  /** 撤销这次写入：整章块逐字回到生成前，并留下「已撤销」标记。 */
  const revert = useCallback(
    (msg = latest) => {
      if (!msg?.stagedSnapshot) return;
      if (msg.chapterId && chapter?.id && msg.chapterId !== chapter.id) {
        toast.warning('这条回复属于另一章，切回那一章再撤销');
        return;
      }
      replaceBlocks(msg.stagedSnapshot);
      const record = readChapterRecord(chapter.id);
      const entry = findWrite(record, msg);
      if (entry) {
        entry.applied = false;
        entry.snapshot = msg.stagedSnapshot;
        saveChapterRecord(chapter.id, record);
      }
      // 撤销立刻落盘：不等 800ms 防抖，也不指望关页兜底。
      // 撤销后 0ms 刷新时，服务端若还是写入后的正文，页面会把它读回来。
      saveNow(chapter.id, msg.stagedSnapshot);
      dispatch({
        type: 'message/update',
        id: msg.id,
        patch: { applied: false, draftApplied: false },
      });
      toast.info('已撤销，正文回到生成前');
    },
    [chapter?.id, dispatch, latest, replaceBlocks, saveNow, toast]
  );

  return {
    draftMsg: latest,
    applied,
    canRevert: applied,
    retry,
    revert,
  };
}
