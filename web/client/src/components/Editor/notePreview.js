/**
 * 按批注重写的「先预览、后采用」规则（纯函数）。
 *
 * 评审定稿：句级「重写这一句」与整段级「按批注重写这一段」的结果只预览，
 * 不能自动落笔。预览里点「采用这版」才替换正文，并且一次采用只压一个
 * 撤销点（replaceBlockWithHistory），作者按一次撤销就能回到改前。
 *
 * 这里不碰 React、不碰网络：请求体怎么拼、守卫用哪一套、采用时写哪一块，
 * 都放在纯函数里，组件只负责取数与渲染。
 */

import { assessRewrite, assessLocalRewrite } from './writebackGuard.js';
import { buildNoteRequest, relocateNoteQuote } from './inlineNotes.js';

export const PREVIEW_KIND = {
  SENTENCE: 'sentence',
  BLOCK: 'block',
};

/**
 * 规划一次预览请求。
 *
 * @returns {{ok:boolean, code?:string, reason?:string, kind?:string,
 *   request?:Object, range?:{start:number,end:number}, beforeText?:string,
 *   blockText?:string, blockId?:string}}
 */
export function planNotePreview({ note, item, text, blocks, workId, chapterId }) {
  if (!note || !item) {
    return { ok: false, code: 'NO_ITEM', reason: '这一段的正文还没加载好' };
  }
  if (item.synthetic) {
    return {
      ok: false,
      code: 'DRAFT_TARGET',
      reason: '待定稿段落不能按批注改写，先接受这一段或退回重写',
    };
  }
  const blockText = String(text === undefined || text === null ? '' : text);
  if (!blockText.trim()) {
    return { ok: false, code: 'EMPTY_BLOCK', reason: '这一段的正文还没加载好' };
  }

  // 只定位到整段的意见（引文太短 / 模型只指了块）：整段重写。
  const kind =
    note.precision === 'block' || !String(note.quote || '').trim()
      ? PREVIEW_KIND.BLOCK
      : PREVIEW_KIND.SENTENCE;

  if (kind === PREVIEW_KIND.BLOCK) {
    const request = buildNoteRequest({
      note,
      item,
      blocks,
      workId,
      chapterId,
      anchorText: blockText,
      block: true,
    });
    if (!request) return { ok: false, code: 'DRAFT_TARGET', reason: '这一段不能按批注改写' };
    return {
      ok: true,
      kind,
      request,
      range: { start: 0, end: blockText.length },
      beforeText: blockText,
      blockText,
      blockId: item.id,
    };
  }

  // 句级：先在当前正文里重新定位锚定原句，找不到 / 有多处都失败。
  const located = relocateNoteQuote(blockText, note.quote, {
    type: item.type,
    speaker: item.speaker,
  });
  if (!located.ok) {
    return {
      ok: false,
      code: located.code,
      reason:
        located.code === 'AMBIGUOUS'
          ? '原句在这一段里出现多次，先手动改清楚要改哪一句'
          : '正文里已经找不到这句原话，先手动改',
    };
  }
  const request = buildNoteRequest({
    note,
    item,
    blocks,
    workId,
    chapterId,
    anchorText: located.anchorText,
  });
  if (!request) return { ok: false, code: 'DRAFT_TARGET', reason: '这一段不能按批注改写' };
  return {
    ok: true,
    kind,
    request,
    range: located.range,
    beforeText: located.anchorText,
    blockText,
    blockId: item.id,
  };
}

/** 句级用句级守卫，整段级用段落守卫（都在 writebackGuard 里，同一套口径）。 */
export function assessPreview(kind, beforeText, afterText) {
  return kind === PREVIEW_KIND.BLOCK
    ? assessRewrite(beforeText, afterText, { action: 'rewrite' })
    : assessLocalRewrite(beforeText, afterText);
}

/** 把模型给的这一句/这一段放回整块文本。 */
export function composePreviewText(blockText, range, afterText) {
  const body = String(blockText === undefined || blockText === null ? '' : blockText);
  const start = Math.max(0, Math.min(Number(range?.start) || 0, body.length));
  const end = Math.max(start, Math.min(Number(range?.end) || body.length, body.length));
  return body.slice(0, start) + String(afterText === undefined || afterText === null ? '' : afterText) + body.slice(end);
}

/**
 * 采用一版预览：只替换预览里的那一块正文，一次一个撤销点。
 *
 * 依赖由调用方注入（store 的 replaceBlockWithHistory、AI 改动账本），
 * 这样「采用=一步撤销」可以在 node 单测里用假实现直接验证。
 *
 * @returns {{blockId:string, content:string, before:string, after:string}|null}
 */
export function adoptPreview(preview, deps = {}) {
  if (!preview || !preview.blockId || typeof preview.nextText !== 'string') return null;
  if (!preview.nextText.trim()) return null;

  const change = {
    blockId: preview.blockId,
    blockIndex: Number.isFinite(preview.blockIndex) ? preview.blockIndex : -1,
    before: preview.blockText || '',
    after: preview.nextText,
    action: 'replace',
    reason: '按正文批注改写',
    instruction: '',
  };

  if (typeof deps.recordAiChanges === 'function') {
    deps.recordAiChanges({
      chapterId: deps.chapterId,
      source: 'inline',
      baselineBlocks: deps.blocks || [],
      changes: [change],
    });
  }
  if (typeof deps.replaceBlockWithHistory !== 'function') return null;
  deps.replaceBlockWithHistory(preview.blockId, { content: preview.nextText });
  return change;
}
