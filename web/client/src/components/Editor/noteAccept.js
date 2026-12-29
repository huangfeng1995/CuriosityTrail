/**
 * 句级批注「接受这一处」：AI 现场改写并落笔（纯函数 + 一次请求编排）。
 *
 * 与「重写这一句」的区别（评审定稿 v2.1 补充）：
 *   - 接受这一处：点下去就调 /api/ai/inline，只替换锚定的这一句，直接落笔；
 *   - 重写这一句：先出一版预览，作者点「采用这版」才动正文。
 *
 * 请求硬约束：selection 只传锚定原句（逐字，不传整段），blockId 必须是
 * 真实块，blocks 只带当前正文块——`draft:pN` 这种合成 id 永远不出去。
 * 落笔前一定在当前块文本里重新定位；找不到或有多处相同句子都按失败处理。
 */

import { assessLocalRewrite } from './writebackGuard.js';
import { composePreviewText } from './notePreview.js';
import { relocateNoteQuote } from './inlineNotes.js';

/** 句级改写必须明确「只输出这一句」，避免模型把整段复述回来。 */
export const ACCEPT_INSTRUCTION_TAIL =
  '只输出替换这一句的正文，不要重复上下文，不要解释。';

/** 错误码 → 人话。服务端与本地守卫共用一张表。 */
export const ACCEPT_ERROR_TEXT = {
  NOT_FOUND: '正文里已经找不到这句原话，先手动改',
  AMBIGUOUS: '原句在这一段里出现多次，先手动改清楚要改哪一句',
  DRAFT_TARGET: '待定稿段落不能按批注改写，先接受这一段或退回重写',
  NOT_SENTENCE: '这条批注只定位到整段，用「按批注重写这一段」先看预览',
  NO_ITEM: '这一段的正文还没加载好',
  EMPTY_BLOCK: '这一段的正文还没加载好',
  AI_EMPTY_SELECTION: '选区是空的，刷新页面后再试',
  INLINE_BLOCK_NOT_FOUND: '这一段刚被改过，刷新页面后再试',
  AI_EMPTY_RESULT: '这次没有改出来，原文已保留',
  EMPTY_RESULT: '这次没有改出来，原文已保留',
  LOCAL_EMPTY: '这次没改出内容，原句保留',
  LOCAL_SHRUNK: '改出来的句子太短，原句保留',
  LOCAL_EXPANDED: '改出来的内容超出这一句，原句保留',
  LOCAL_MULTILINE: '改出来的内容带了换行，原句保留',
  LOCAL_ECHO: '改出来的和原句一样，原句保留',
  NETWORK: '网络没连上，稍后再试',
  HTTP: '服务没有接住这次改写，稍后再试',
  // 模型服务侧：https://…/web/server/routes/ai.js 里会以 code 返回这些值。
  AI_PROVIDER_ERROR: '模型服务暂时不可用，请稍后重试',
  AI_UNAVAILABLE: '模型服务暂时不可用，请稍后重试',
  AI_TIMEOUT: '这次等太久了，模型服务没有及时回应，请稍后重试',
  AI_ABORTED: '这次请求被中止了，请再试一次',
  AI_TRUNCATED: '模型这次没写完，结果已丢弃，请重试',
  AI_EMPTY_RESPONSE: '模型这次没有返回内容，请重试',
  AI_NO_BODY: '模型这次没有给出正文，请重试',
  AI_SHRUNK: '改出来的比原句短太多，已保留原句',
  AI_CONTENT_FILTER: '这一段被模型的安全策略拦下了，换一种改法再试',
  AI_REASONING_ONLY: '模型只给了思考过程、没给正文，请重试',
  AI_CONFIG_ERROR: '模型还没配置好，请在设置里检查后再试',
  AI_RATE_LIMITED: '请求太频繁了，歇一会儿再试',
  DEFAULT: '这次没有改出来，原文已保留，请稍后重试',
};

/** 只要不是中文，就不要把原始英文错误抛给作者。 */
function hasCJK(value) {
  return /[\u4e00-\u9fa5]/.test(String(value || ''));
}

/**
 * 错误码 → 中文提示。
 *
 * 优先用错误码查表；查不到时，只有 fallback 本身是中文才采用，
 * 否则一律回落到通用中文文案——英文原始错误（如 fetch failed、
 * upstream 502）绝不能出现在作者眼前。
 */
export function friendlyErrorMessage(code, fallback) {
  const key = String(code || '').trim();
  if (key && ACCEPT_ERROR_TEXT[key]) return ACCEPT_ERROR_TEXT[key];
  const text = String(fallback || '').trim();
  if (text && hasCJK(text)) return text;
  return ACCEPT_ERROR_TEXT.DEFAULT;
}

export function acceptErrorMessage(code, fallback) {
  return friendlyErrorMessage(code, fallback);
}

/** 指令：批注原因 + 建议改法 + 只输出这一句。 */
export function buildAcceptInstruction(note) {
  const reason = String(note?.text || '').trim();
  const suggestion = String(note?.suggestion || '').trim();
  return [
    `批注：${reason || '按这条意见改这一句'}`,
    `建议改法：${suggestion || '按批注本身改，保持原意。'}`,
    ACCEPT_INSTRUCTION_TAIL,
  ].join('\n');
}

/** 只留真实正文块：合成段落绝不能进请求体。 */
export function realBlocksOf(blocks) {
  return (Array.isArray(blocks) ? blocks : []).filter(
    (block) => block && block.id && !String(block.id).startsWith('draft:')
  );
}

/**
 * 规划「接受这一处」的请求。
 *
 * @returns {{ok:boolean, code?:string, reason?:string, request?:Object,
 *   range?:{start:number,end:number}, beforeText?:string, blockText?:string,
 *   blockId?:string}}
 */
export function planNoteAccept({ note, item, text, blocks, workId, chapterId }) {
  if (!note || !item) {
    return { ok: false, code: 'NO_ITEM', reason: acceptErrorMessage('NO_ITEM') };
  }
  if (item.synthetic) {
    return { ok: false, code: 'DRAFT_TARGET', reason: acceptErrorMessage('DRAFT_TARGET') };
  }
  const blockText = String(text === undefined || text === null ? '' : text);
  if (!blockText.trim()) {
    return { ok: false, code: 'EMPTY_BLOCK', reason: acceptErrorMessage('EMPTY_BLOCK') };
  }
  // 只定位到整段的意见走预览入口，不在这里整段覆盖。
  if (note.precision === 'block' || !String(note.quote || '').trim()) {
    return { ok: false, code: 'NOT_SENTENCE', reason: acceptErrorMessage('NOT_SENTENCE') };
  }

  const located = relocateNoteQuote(blockText, note.quote, {
    type: item.type,
    speaker: item.speaker,
  });
  if (!located.ok) {
    return { ok: false, code: located.code, reason: acceptErrorMessage(located.code) };
  }

  return {
    ok: true,
    blockId: item.id,
    blockText,
    range: located.range,
    beforeText: located.anchorText,
    request: {
      action: 'rewrite',
      instruction: buildAcceptInstruction(note),
      selection: located.anchorText,
      blockId: item.id,
      blocks: realBlocksOf(blocks),
      workId: workId || '',
      chapterId: chapterId || '',
      roleKey: 'editor',
      useMemory: false,
    },
  };
}

/** 同一块同一时刻只允许一个「接受这一处」在途。 */
export function isBlockBusy(inFlight, blockKey) {
  return Boolean(blockKey && inFlight && inFlight[blockKey]);
}

/**
 * 正在「接受这一处」的那条批注 id。
 *
 * 有值就说明应该显示「正在改这一句…」并禁用整章「写入正文」；
 * 预览请求（mode=preview）不算，预览不落笔。
 */
export function acceptingNoteId(inFlight) {
  const hit = Object.values(inFlight || {}).find(
    (entry) => entry && entry.mode === 'accept'
  );
  return hit ? hit.noteId || '' : '';
}

/**
 * 执行一次「接受这一处」。
 *
 * 所有副作用经由注入的 fetchFn / write 完成，因此可以在 node 单测里
 * 覆盖请求体、失败/重试、落笔前重定位这些行为，不需要渲染组件。
 *
 * @param {Object} params
 * @param {Function} params.getText 读当前块文本（每次调用现读，落笔前再读一次）
 * @param {Function} params.fetchFn (request) => Promise<{ok, status, data}>
 * @param {Function} params.write  成功后才调用：写正文 + 记状态
 * @returns {Promise<{ok:boolean, code?:string, error?:string}>}
 */
export async function runNoteAccept({
  note,
  item,
  blocks,
  workId,
  chapterId,
  getText,
  fetchFn,
  write,
}) {
  const plan = planNoteAccept({
    note,
    item,
    text: typeof getText === 'function' ? getText() : '',
    blocks,
    workId,
    chapterId,
  });
  if (!plan.ok) return { ok: false, code: plan.code, error: plan.reason };

  let response = null;
  try {
    response = await fetchFn(plan.request);
  } catch (e) {
    return { ok: false, code: 'NETWORK', error: acceptErrorMessage('NETWORK') };
  }
  const data = (response && response.data) || {};
  if (!response || !response.ok) {
    const code = data.code || 'HTTP';
    return {
      ok: false,
      code,
      error: acceptErrorMessage(code, data.error || ''),
    };
  }
  if (data.action !== 'replace' || !String(data.content || '').trim()) {
    return { ok: false, code: 'EMPTY_RESULT', error: acceptErrorMessage('EMPTY_RESULT') };
  }

  const afterText = String(data.content);
  const guard = assessLocalRewrite(plan.beforeText, afterText);
  if (!guard.ok) {
    return { ok: false, code: guard.code, error: acceptErrorMessage(guard.code, guard.reason) };
  }

  // 落笔前再读一次当前正文并重新定位：请求期间作者可能已经改过这一段。
  // 对不上就失败、正文不动，把决定权交回作者。
  const liveText = String(typeof getText === 'function' ? getText() : '');
  const relocated = relocateNoteQuote(liveText, plan.beforeText);
  if (!relocated.ok) {
    return {
      ok: false,
      code: relocated.code,
      error: acceptErrorMessage(relocated.code),
    };
  }

  const nextText = composePreviewText(liveText, relocated.range, afterText);
  if (typeof write === 'function') {
    write({
      blockId: plan.blockId,
      blockText: liveText,
      nextText,
      beforeText: plan.beforeText,
      afterText,
      range: relocated.range,
    });
  }
  return { ok: true, code: 'OK', beforeText: plan.beforeText, afterText, nextText };
}
