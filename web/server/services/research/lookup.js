'use strict';

/**
 * 资料员现场查。
 *
 * 作者在正文里选中一段文字，点「查资料」，把这段文字连同本章/作品上下文
 * 交给资料员，当场给 2–3 条可用内容，每条必须标可信档：
 *
 *   有出处（sourced）   —— 必须能对上一条真实检索结果（站内素材或网页），带来源/链接
 *   可推定（inferable） —— 没有现成出处，写清推断依据，不许挂链接
 *   查不到（missing）   —— 明确说没查到，不许用常识补成「有出处」
 *
 * 三条硬边界：
 *   1. 模型给的 sourced 必须在本次检索结果里对得上，对不上就降级为可推定，
 *      不把模型编的书名/网址当成来源；
 *   2. 摘句必须能在对应检索结果里逐字找到，找不到就丢掉摘句（只留结论）；
 *   3. 没有可用模型时直接报错，不返回伪造的「资料」。
 */

const crypto = require('crypto');
const localSearch = require('../search/local');
const deepseekSearch = require('../search/deepseekSearch');
const { parseModelJson } = require('../agent/parse');

/** 每次最多给几条，与界面「2–3 条」一致 */
const MAX_ITEMS = 3;
/** 交给检索的查询词长度上限 */
const MAX_QUERY_CHARS = 60;
/** 选中原文交给模型的上限，避免整章贴进来 */
const MAX_SELECTION_CHARS = 400;
/** 摘句上限 */
const MAX_QUOTE_CHARS = 160;

const CONFIDENCES = ['sourced', 'inferable', 'missing'];

const CONFIDENCE_LABELS = {
  sourced: '有出处',
  inferable: '可推定',
  missing: '查不到',
};

const CONFIDENCE_ALIASES = {
  sourced: ['sourced', '有出处', '已核实', 'verified'],
  inferable: ['inferable', '可推定', '推断', '推测'],
  missing: ['missing', '查不到', '没有查到', '未找到', 'unknown'],
};

const LOOKUP_PROMPT = `你是资料员。作者在正文里选中了一段文字，要你现场查资料。

## 铁律
1. 只能依据下面提供的「站内素材命中」与「外部检索命中」给出有出处的结论。
   没有对应命中时，不许编造书名、论文、网址或作者。
2. 每条标一个可信档：
   - sourced（有出处）：必须能对上一条给定的命中，sourceTitle 原样照抄，网页给 url，站内素材给 materialId；
   - inferable（可推定）：没有现成出处，必须写 basis 说明推断依据；
   - missing（查不到）：明确说没有查到，basis 写清缺什么。
3. 给 2–3 条；同一件事只出现一次。作者选中一个具体名词时，优先给能直接用于写作的事实/描写。
4. quote 只在有出处时给，且必须是命中内容里的原文片段，不超过 60 字。

## 输出
只输出一个 JSON 对象，不要解释、不要 markdown：
{"items":[{"claim":"这条资料说的是什么（40 字内）","confidence":"sourced|inferable|missing","quote":"命中原文摘句，可空","sourceTitle":"命中标题，可空","url":"网页链接，可空","materialId":"站内素材 id，可空","basis":"推断依据或缺口说明"}]}`;

function text(value, max = 300) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);
}

/**
 * 选中文字压成检索词。
 *
 * 作者可能选了一整句甚至一段，检索不需要那么长；
 * 去掉首尾标点与空白，截前 60 字，保留原意。
 */
function buildQuery(selection) {
  return text(selection, 400)
    .replace(/^[\s「」“”"'《》〈〉，。！？、；：…—-]+/, '')
    .replace(/[\s「」“”"'《》〈〉，。！？、；：…—-]+$/, '')
    .slice(0, MAX_QUERY_CHARS);
}

function normalizeConfidence(value) {
  const probe = text(value, 20).toLowerCase();
  if (!probe) return '';
  for (const confidence of CONFIDENCES) {
    if (CONFIDENCE_ALIASES[confidence].includes(probe)) return confidence;
  }
  return '';
}

/** 检索结果压成给模型看的清单，同时留一份索引供校验来源。 */
function buildEvidence({ internal, external, searchAvailable }) {
  const lines = [];
  const internalById = new Map();
  const externalByUrl = new Map();
  const internalByTitle = new Map();
  const externalByTitle = new Map();

  if (internal.length) {
    lines.push('## 站内素材命中（作者自己的素材库）');
    internal.forEach((item, index) => {
      internalById.set(String(item.id), item);
      internalByTitle.set(text(item.title, 80), item);
      lines.push(
        `- [素材${index + 1}] materialId=${item.id}｜标题：${text(item.title, 60)}｜来源：${text(
          item.source,
          30
        )}｜片段：${text(item.snippet, 240)}`
      );
    });
  } else {
    lines.push('## 站内素材命中\n（没有命中）');
  }

  if (!searchAvailable) {
    lines.push('## 外部检索命中\n（未配置联网检索，本次没有外部来源）');
  } else if (external.length) {
    lines.push('## 外部检索命中');
    external.forEach((item, index) => {
      externalByUrl.set(text(item.url, 500), item);
      externalByTitle.set(text(item.title, 100), item);
      lines.push(
        `- [网页${index + 1}] url=${text(item.url, 300)}｜标题：${text(
          item.title,
          80
        )}｜摘要：${text(item.snippet, 240)}`
      );
    });
  } else {
    lines.push('## 外部检索命中\n（联网检索没有返回结果）');
  }

  return { lines, internalById, internalByTitle, externalByUrl, externalByTitle };
}

/**
 * 校验模型返回。
 *
 * @param {Object} parsed 模型 JSON
 * @param {Object} evidence buildEvidence 的返回值
 * @param {string} query 作者的检索词（没给任何条目时兜底成「查不到」）
 * @returns {{items: Array, downgraded: number}}
 */
function validateLookupReply(parsed, evidence, query) {
  const rawItems = parsed && Array.isArray(parsed.items) ? parsed.items : [];
  const items = [];
  const seen = new Set();
  let downgraded = 0;

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const claim = text(raw.claim || raw.text || raw.content, 200);
    if (!claim) continue;
    const key = claim.replace(/\s/g, '');
    if (seen.has(key)) continue;

    const confidence = normalizeConfidence(raw.confidence) || 'inferable';
    let sourceTitle = '';
    let sourceUrl = '';
    let materialId = '';
    let sourceType = '';
    let quote = '';
    let quoteVerified = false;

    if (confidence === 'sourced') {
      // 逐项核对来源：url → 外部命中，materialId → 站内命中，标题 → 两边都认
      const rawUrl = text(raw.url, 500);
      const rawMaterialId = text(raw.materialId, 80);
      const rawTitle = text(raw.sourceTitle || raw.source, 100);

      let externalHit = rawUrl ? evidence.externalByUrl.get(rawUrl) : null;
      let internalHit = rawMaterialId ? evidence.internalById.get(rawMaterialId) : null;
      if (!externalHit && !internalHit && rawTitle) {
        internalHit = evidence.internalByTitle.get(rawTitle) || null;
        externalHit = evidence.externalByTitle.get(rawTitle) || null;
      }

      if (externalHit) {
        sourceType = 'web';
        sourceTitle = text(externalHit.title, 100);
        sourceUrl = text(externalHit.url, 500);
        const snippet = text(externalHit.snippet, 1200);
        quote = text(raw.quote, MAX_QUOTE_CHARS);
        quoteVerified = Boolean(quote) && snippet.includes(quote);
        if (!quoteVerified) quote = '';
      } else if (internalHit) {
        sourceType = 'material';
        sourceTitle = text(internalHit.title, 100);
        materialId = String(internalHit.id);
        const snippet = text(internalHit.snippet, 1200);
        quote = text(raw.quote, MAX_QUOTE_CHARS);
        quoteVerified = Boolean(quote) && snippet.includes(quote);
        if (!quoteVerified) quote = '';
      }

      // 对不上任何命中：降级为「可推定」，不把编的来源当真
      if (!sourceType) {
        downgraded += 1;
        items.push({
          id: crypto.randomUUID(),
          confidence: 'inferable',
          label: CONFIDENCE_LABELS.inferable,
          claim,
          quote: '',
          quoteVerified: false,
          basis: text(raw.basis, 200) || '模型没有给出可核对的来源，按推断处理',
          sourceTitle: '',
          sourceUrl: '',
          materialId: '',
          sourceType: '',
          downgraded: true,
        });
        seen.add(key);
        if (items.length >= MAX_ITEMS) break;
        continue;
      }
    } else if (confidence === 'missing') {
      items.push({
        id: crypto.randomUUID(),
        confidence,
        label: CONFIDENCE_LABELS[confidence],
        claim,
        quote: '',
        quoteVerified: false,
        basis: text(raw.basis || raw.reason, 200) || '没有查到可靠资料',
        sourceTitle: '',
        sourceUrl: '',
        materialId: '',
        sourceType: '',
      });
      seen.add(key);
      if (items.length >= MAX_ITEMS) break;
      continue;
    } else {
      items.push({
        id: crypto.randomUUID(),
        confidence: 'inferable',
        label: CONFIDENCE_LABELS.inferable,
        claim,
        quote: '',
        quoteVerified: false,
        basis: text(raw.basis || raw.reason, 200) || '依据上下文推定，没有现成出处',
        sourceTitle: '',
        sourceUrl: '',
        materialId: '',
        sourceType: '',
      });
      seen.add(key);
      if (items.length >= MAX_ITEMS) break;
      continue;
    }

    items.push({
      id: crypto.randomUUID(),
      confidence: 'sourced',
      label: CONFIDENCE_LABELS.sourced,
      claim,
      quote,
      quoteVerified,
      basis: text(raw.basis, 200),
      sourceTitle,
      sourceUrl,
      materialId,
      sourceType,
    });
    seen.add(key);
    if (items.length >= MAX_ITEMS) break;
  }

  if (!items.length) {
    items.push({
      id: crypto.randomUUID(),
      confidence: 'missing',
      label: CONFIDENCE_LABELS.missing,
      claim: `没有查到关于「${text(query, 40)}」的可靠资料`,
      quote: '',
      quoteVerified: false,
      basis: '本次检索没有命中可用来源',
      sourceTitle: '',
      sourceUrl: '',
      materialId: '',
      sourceType: '',
    });
  }

  return { items, downgraded };
}

/**
 * 组装给模型看的请求正文。
 */
function buildLookupRequest({ selection, context, evidence, searchAvailable }) {
  const lines = [`作者选中的原文：${text(selection, MAX_SELECTION_CHARS)}`];
  if (context && context.workTitle) lines.push(`作品：${text(context.workTitle, 80)}`);
  if (context && context.workGenre) lines.push(`题材：${text(context.workGenre, 40)}`);
  if (context && context.chapterTitle) lines.push(`本章：${text(context.chapterTitle, 80)}`);
  if (context && context.chapterOutline) {
    lines.push(`本章大纲：${text(context.chapterOutline, 300)}`);
  }
  if (!searchAvailable) {
    lines.push('注意：本次没有配置联网检索，sourced 只能来自站内素材命中。');
  }
  lines.push('', ...evidence.lines);
  lines.push(
    '',
    '请按 2–3 条给出结论。有出处的必须对上上面某一条命中；没有就写可推定或查不到，不要编来源。'
  );
  return lines.join('\n');
}

/**
 * 现场查资料。
 *
 * @param {Object} params
 * @param {string} params.userId
 * @param {string} [params.workId]
 * @param {string} [params.chapterId]
 * @param {string} params.selection 选中的原文
 * @param {Object} [params.context] { workTitle, workGenre, chapterTitle, chapterOutline }
 * @param {Object} params.provider 已解析的 provider
 * @param {Object} [params.role] 资料员角色（提示词/温度/模型）
 * @returns {Promise<Object>}
 */
async function lookup({ userId, workId, chapterId, selection, context, provider, role }) {
  const rawSelection = text(selection, MAX_SELECTION_CHARS);
  if (!rawSelection) {
    return { ok: false, code: 'EMPTY_SELECTION', reason: '先在正文里选中要查的文字' };
  }

  const query = buildQuery(rawSelection) || rawSelection.slice(0, MAX_QUERY_CHARS);

  // 先查作者的素材库：这是最贴合作者风格的来源
  let internal = [];
  if (userId && query) {
    try {
      internal = await localSearch.search(query, { limit: 3, userId });
      if (!internal.length) {
        internal = await localSearch.searchLoose(query, { limit: 3, userId });
      }
    } catch (e) {
      internal = [];
    }
  }

  // 再查外部：没配置 key 时明确不可用，不退回模型记忆
  const searchAvailable = deepseekSearch.available();
  let external = [];
  if (searchAvailable && query) {
    const result = await deepseekSearch.search(query, { count: 4, oriQuestion: rawSelection });
    if (result.ok) external = result.items.slice(0, 4);
  }

  const evidence = buildEvidence({ internal, external, searchAvailable });
  const request = buildLookupRequest({
    selection: rawSelection,
    context,
    evidence,
    searchAvailable,
  });

  let raw = '';
  try {
    const result = await provider.chat({
      messages: [
        {
          role: 'system',
          content: `${(role && role.systemPrompt) || ''}\n\n---\n\n${LOOKUP_PROMPT}`,
        },
        { role: 'user', content: request },
      ],
      temperature: role && typeof role.temperature === 'number' ? role.temperature : 0.3,
      maxTokens: 1200,
      jsonOutput: true,
    });
    raw = String(result.content || '');
  } catch (err) {
    return {
      ok: false,
      code: 'AI_UNAVAILABLE',
      reason: `资料员暂时不可用：${err.message}。没有编造任何来源。`,
    };
  }

  const parsed = parseModelJson(raw);
  if (!parsed) {
    return {
      ok: false,
      code: 'INVALID_REPLY',
      reason: '资料员没有返回可用的结果，这次没有查到。没有编造来源。',
    };
  }

  const { items, downgraded } = validateLookupReply(parsed, evidence, query);

  const notices = [];
  if (!searchAvailable) {
    notices.push('未配置联网检索，本次只依据站内素材与可推定内容，不会给外部链接');
  }
  if (downgraded > 0) {
    notices.push(`${downgraded} 条没有可核对的来源，已降级为「可推定」`);
  }

  return {
    ok: true,
    query,
    selection: rawSelection,
    workId: workId || '',
    chapterId: chapterId || '',
    searchAvailable,
    notice: notices.join('；'),
    items,
    sourceCounts: { internal: internal.length, external: external.length },
  };
}

module.exports = {
  MAX_ITEMS,
  CONFIDENCES,
  CONFIDENCE_LABELS,
  buildQuery,
  validateLookupReply,
  buildLookupRequest,
  lookup,
};
