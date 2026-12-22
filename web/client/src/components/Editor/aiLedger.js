/**
 * AI 改动账本：前端这一侧。
 *
 * 落笔在四个地方：行内改写（编辑器）、整章写入、质量修订（形态修补、
 * 采纳审稿意见）。这四处的共同点是「AI 的结果刚写进正文」，
 * 记账必须紧跟其后，而且要在改之前把整章块带上去当基线——
 * 账本是在改完之后才写的，服务端手里的正文已经是改后的了。
 *
 * 纯逻辑（比对块、统计、文案）放在这里，便于 node --test 直接验；
 * fetch 调用失败一律不抛：记账失败不能把作者刚写进正文的内容搅黄。
 */

export const AI_CHANGE_SOURCES = {
  inline: '行内改写',
  chapter: '整章写入',
  quality: '质量修订',
};

const STATUS_LABELS = {
  active: '有效',
  restored: '已还原',
  superseded: '已被后续改动覆盖',
  rolled_back: '整章退回',
};

/** 来源中文名。 */
export function sourceLabel(source) {
  return AI_CHANGE_SOURCES[source] || 'AI 改动';
}

/** 状态中文名。 */
export function statusLabel(status) {
  return STATUS_LABELS[status] || '有效';
}

/**
 * 比较改前/改后的块，得出「哪几段被改动了」。
 *
 * 只按块 id 比内容：没变的段不进账本，被删掉的段也不进——
 * 账本记的是「AI 往正文里写了什么」，删除是作者的常规编辑，
 * 不该混进 AI 的账里。
 *
 * @param {Array} beforeBlocks 改动前的整章块
 * @param {Array} afterBlocks 改动后的整章块
 * @returns {Array<{blockId:string, blockIndex:number, before:string, after:string, action:string}>}
 */
export function changesBetweenBlocks(beforeBlocks, afterBlocks) {
  const before = new Map(
    (Array.isArray(beforeBlocks) ? beforeBlocks : [])
      .filter((block) => block && block.id)
      .map((block) => [block.id, block])
  );

  const out = [];
  (Array.isArray(afterBlocks) ? afterBlocks : []).forEach((block, index) => {
    if (!block || !block.id) return;
    const prev = before.get(block.id);
    const beforeText = prev ? String(prev.content || '') : '';
    const afterText = String(block.content || '');
    if (prev && beforeText === afterText) return;
    // 新插入的空段不算：空章占位和「加一个空行」不是 AI 改正文。
    if (!prev && !afterText.trim()) return;
    out.push({
      blockId: block.id,
      blockIndex: index,
      before: beforeText,
      after: afterText,
      action: prev ? 'replace' : 'insert',
    });
  });
  return out;
}

/**
 * 账本统计：章节头的「改动 N 处」与抽屉里的分组都用这一份数字。
 */
export function ledgerSummary(changes) {
  const list = Array.isArray(changes) ? changes.filter(Boolean) : [];
  const summary = {
    total: list.length,
    active: 0,
    restored: 0,
    superseded: 0,
    rolledBack: 0,
    restorable: 0,
  };
  list.forEach((item) => {
    if (item.status === 'restored') summary.restored += 1;
    else if (item.status === 'rolled_back') summary.rolledBack += 1;
    else if (item.superseded || item.status === 'superseded') summary.superseded += 1;
    else summary.active += 1;
    if (item.restorable) summary.restorable += 1;
  });
  return summary;
}

/**
 * 账目时间：按本地时区显示「12-22 22:41」，账本是给作者对时间线用的。
 */
export function formatChangeTime(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 定位用的锚点词：优先用改后的原文（它此刻还在正文里），没有就退回改前。
 *
 * 取第一句的前 30 字而不是整段：正文标黄是按行匹配的，
 * 整段里带换行时没有哪一行能包含它，锚点就点不亮了。
 */
export function anchorWords(change) {
  const raw = String((change && change.after) || (change && change.before) || '').trim();
  const firstLine = raw.split(/\n/).map((line) => line.trim()).find(Boolean) || '';
  return firstLine ? [firstLine.slice(0, 30)] : [];
}

function notifyChanged(chapterId) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(
    new CustomEvent('ct:ai-changes-changed', { detail: { chapterId } })
  );
}

/** 拉某章的账目；失败返回空数组，界面不因为账本挂了而打不开。 */
export async function fetchAiChanges(chapterId) {
  if (!chapterId) return [];
  try {
    const res = await fetch(`/api/chapters/${chapterId}/ai-changes`, {
      credentials: 'include',
    });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.changes) ? data.changes : [];
  } catch (e) {
    return [];
  }
}

/**
 * 记一批改动。不等待、不抛错：记账失败不该回滚作者刚看到的正文。
 *
 * @returns {Promise<boolean>} 是否记上了（调用方一般不关心）
 */
export async function recordAiChanges({ chapterId, changes, baselineBlocks, source }) {
  const list = (Array.isArray(changes) ? changes : [])
    .filter((item) => item && item.blockId && item.before !== item.after)
    .map((item) => ({ ...item, source: item.source || source || 'inline' }));
  if (!chapterId || !list.length) return false;

  try {
    const res = await fetch(`/api/chapters/${chapterId}/ai-changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify({
        changes: list,
        baselineBlocks: Array.isArray(baselineBlocks) ? baselineBlocks : undefined,
      }),
    });
    if (!res.ok) return false;
    notifyChanged(chapterId);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 单条还原。
 *
 * @returns {Promise<{ok:boolean, chapter?:Object, error?:string, code?:string}>}
 *   code=SUPERSEDED 表示这一段之后又被改过，调用方要提示并引导整章退回
 */
export async function restoreAiChange(chapterId, changeId) {
  try {
    const res = await fetch(
      `/api/chapters/${chapterId}/ai-changes/${changeId}/restore`,
      { method: 'POST', credentials: 'include' }
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || '还原失败', code: data.code || '' };
    }
    notifyChanged(chapterId);
    return { ok: true, chapter: data.chapter };
  } catch (e) {
    return { ok: false, error: e.message || '还原失败', code: '' };
  }
}

/** 整章退回：回到第一次 AI 改动之前。 */
export async function rollbackAiChanges(chapterId) {
  try {
    const res = await fetch(`/api/chapters/${chapterId}/ai-changes/rollback`, {
      method: 'POST',
      credentials: 'include',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { ok: false, error: data.error || '退回失败', code: data.code || '' };
    }
    notifyChanged(chapterId);
    return { ok: true, chapter: data.chapter };
  } catch (e) {
    return { ok: false, error: e.message || '退回失败', code: '' };
  }
}
