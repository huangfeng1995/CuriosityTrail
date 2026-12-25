/**
 * 整章待定稿：把一次生成结果按段落拆开，供作者逐段接受/拒绝。
 *
 * 纯函数，不碰 React、不碰 store：拆段与落块规则比组件复杂得多
 * （空行/单换行混排、对白、独白、分场符、说话人前缀），写在组件里既改不动也测不了。
 *
 * 约定：
 *   - 默认全部接受；作者取消勾选的段落不写进正文；
 *   - 块类型按段落形态保留：对白、独白、分场符不会一律压成普通正文；
 *   - 只有被接受的段落才产生块，正文块数 = 接受数。
 */

import { createBlock, parseSpeaker } from '../Editor/blocks.js';

/** 分场符：整段只有分隔符号（——、* * *、＊＊＊、……）。 */
const SCENE_BREAK_RE = /^[\s\-—－–*＊·・.．…⋯]{1,16}$/;

/** 对白：整段被成对引号包住，或以引号开头。 */
const DIALOGUE_START_RE = /^[「『“"‘']/;

/** 独白：整段被括号包住（常见的心理描写写法）。 */
const INNER_RE = /^[（(][\s\S]*[）)]$/;

function text(value) {
  return String(value === undefined || value === null ? '' : value).trim();
}

/**
 * 段落形态判定。
 *
 * 只做能站得住的判断：引号包住的是对白，括号包住的是独白，
 * 整段只有分隔符的是分场。拿不准的一律按正文，不猜。
 */
export function classifyParagraph(raw) {
  const body = text(raw);
  if (!body) return { type: 'paragraph', speaker: '', text: '' };

  if (SCENE_BREAK_RE.test(body) && !/[\u4e00-\u9fa5]/.test(body)) {
    return { type: 'scene_break', speaker: '', text: '' };
  }

  if (INNER_RE.test(body)) {
    return { type: 'inner', speaker: '', text: body };
  }

  if (DIALOGUE_START_RE.test(body)) {
    // 「杨平：……」这种把说话人写在引号里的，说话人仍归到块字段，
    // 否则导出、记忆切块会把名字重复一遍。
    const parsed = parseSpeaker(body);
    return { type: 'dialogue', speaker: parsed.speaker, text: parsed.content };
  }

  // 没有引号但写了「杨平：……」：同样是对白。
  const parsed = parseSpeaker(body);
  if (parsed.speaker) {
    return { type: 'dialogue', speaker: parsed.speaker, text: parsed.content };
  }

  return { type: 'paragraph', speaker: '', text: body };
}

/**
 * 把生成正文拆成段落。
 *
 * 先按空行拆（模型正常按段输出）；整段没有空行时退回单换行拆，
 * 否则整章会变成一个巨大的段，逐段审阅就没法用。
 *
 * @param {string} content 模型给出的正文
 * @returns {Array<{id:string, type:string, speaker:string, text:string, accepted:boolean}>}
 */
export function splitDraftParagraphs(content) {
  const source = String(content || '').replace(/\r\n/g, '\n').trim();
  if (!source) return [];

  let chunks = source.split(/\n\s*\n/).map(text).filter(Boolean);
  if (chunks.length === 1) {
    const byLine = source.split(/\n+/).map(text).filter(Boolean);
    if (byLine.length > 1) chunks = byLine;
  }

  return chunks.map((chunk, index) => {
    const shape = classifyParagraph(chunk);
    return {
      // 段落 id 只用于列表渲染与勾选，不参与落块。
      id: `p${index + 1}`,
      type: shape.type,
      speaker: shape.speaker,
      text: shape.text,
      accepted: true,
    };
  });
}

/** 一次生成结果的待定稿对象。 */
export function createDraft(content) {
  const paragraphs = splitDraftParagraphs(content);
  if (!paragraphs.length) return null;
  return { paragraphs };
}

/** 被接受的段落。 */
export function acceptedParagraphs(draft) {
  const list = draft && Array.isArray(draft.paragraphs) ? draft.paragraphs : [];
  return list.filter((item) => item && item.accepted && (item.text || item.type === 'scene_break'));
}

/** 待定稿统计：总段数、接受段数、接受部分的可读字数（不含空白）。 */
export function draftStats(draft) {
  const list = draft && Array.isArray(draft.paragraphs) ? draft.paragraphs : [];
  const accepted = acceptedParagraphs(draft);
  const chars = accepted.reduce(
    (sum, item) => sum + String(item.text || '').replace(/\s/g, '').length,
    0
  );
  return { total: list.length, accepted: accepted.length, chars };
}

/** 段落 → 块（保留类型与说话人）。 */
export function paragraphToBlock(paragraph) {
  const type = paragraph && paragraph.type ? paragraph.type : 'paragraph';
  if (type === 'dialogue') {
    return createBlock('dialogue', {
      content: text(paragraph.text),
      speaker: text(paragraph.speaker),
    });
  }
  if (type === 'scene_break') {
    return createBlock('scene_break');
  }
  return createBlock(type, { content: text(paragraph.text) });
}

/**
 * 把待定稿落到现有块上。
 *
 * 整章起稿一律以「新块」落地，不把生成内容拼进已有段落：
 * 逐段审阅的前提是每段都能单独接受/拒绝，拼进旧段就再也拆不开了。
 *
 * chapterMode='overwrite' 时（第二次整章生成，作者选了覆盖）以新块替换整章；
 * 其余情况沿用原来的「追加 / 指定位置插入」。
 *
 * @param {Array} blocks 当前章节的块
 * @param {Object} draft 待定稿
 * @param {string} action append | insert
 * @param {string} target 模型给的 target（仅 insert 用来定位插入点）
 * @param {string} [chapterMode] '' | 'overwrite' | 'continue'
 * @returns {{blocks: Array, insertedIds: Array<string>, accepted: number, chars: number}|null}
 *   没有可写段落时返回 null
 */
export function applyDraftToBlocks(blocks, draft, action, target, chapterMode = '') {
  const list = Array.isArray(blocks) ? blocks : [];
  const accepted = acceptedParagraphs(draft);
  if (!accepted.length) return null;

  // 空章里通常有一个占位空段：整章起稿时它不该和新段落一起留在正文里，
  // 否则「块数 = 接受数」永远差一段，作者还得手动删空行。
  // 只清「空的普通正文段」：分场符（内容为空但有类型）不能被顺手删掉。
  // 覆盖模式同理：作者已经确认要整章重写，旧块不再保留。
  const base =
    chapterMode === 'overwrite' ||
    list.every((block) => block && block.type === 'paragraph' && !text(block.content))
      ? []
      : list;
  const newBlocks = accepted.map(paragraphToBlock);
  const at = (() => {
    if (action !== 'insert') return base.length;
    const raw = text(target);
    if (!raw) return base.length;
    const byId = base.findIndex((block) => block && block.id === raw);
    if (byId >= 0) return byId + 1;
    const byText = base.findIndex((block) => block && text(block.content).includes(raw));
    return byText >= 0 ? byText + 1 : base.length;
  })();

  const next = [
    ...base.slice(0, at),
    ...newBlocks,
    ...base.slice(at),
  ];

  const chars = newBlocks.reduce(
    (sum, block) => sum + String(block.content || '').replace(/\s/g, '').length,
    0
  );

  return {
    blocks: next,
    insertedIds: newBlocks.map((block) => block.id),
    accepted: newBlocks.length,
    chars,
  };
}

/** 勾选/取消一段（返回新的待定稿，不改原对象）。 */
export function toggleParagraph(draft, paragraphId) {
  if (!draft || !Array.isArray(draft.paragraphs)) return draft;
  return {
    ...draft,
    paragraphs: draft.paragraphs.map((item) =>
      item.id === paragraphId ? { ...item, accepted: !item.accepted } : item
    ),
  };
}

/** 全部接受 / 全部拒绝。 */
export function setAllAccepted(draft, accepted) {
  if (!draft || !Array.isArray(draft.paragraphs)) return draft;
  return {
    ...draft,
    paragraphs: draft.paragraphs.map((item) => ({ ...item, accepted: Boolean(accepted) })),
  };
}
