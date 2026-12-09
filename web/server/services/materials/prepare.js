'use strict';

/**
 * 缺口自动补齐：agent 自己把「本章开写前缺的素材」整理进素材库。
 *
 * 边界（与作者约定）：
 *   - 只补体检里标了 fix='agent' 的缺口；需要作者提供的（上一章还没写）不碰；
 *   - 作品现有材料（人物卡、设定、情节卡、本章大纲、作品大纲、上一章结尾、素材库）
 *     推得出来的直接整理成条目；
 *   - 「设定事实」这类要外部资料才能确认的缺口，交给资料员联网查证：
 *     只有本次检索结果里逐字对得上的内容才允许写成有出处，出处对不上一律降级；
 *     没配联网检索时退回「只从作品材料整理」，绝不把模型记忆写成有出处；
 *   - 人物动机、伏笔台账是故事内部的事，网上查不到，不联网（省检索费）；
 *   - 缺口如果就是某张卡片的空字段（人物卡的动机/身份、伏笔卡的内容），
 *     agent 提「回填建议」而不是往素材库塞条目：建议一律待作者确认，
 *     确认前不写卡片、也不算备好；只填空字段，绝不覆盖作者写过的内容；
 *   - 上一章摘要缺口是确定性动作，直接生成摘要，不进素材库。
 *
 * 整理出来的条目全部可撤：撤回后体检立刻回到缺口。
 * 有出处的条目一律待作者批量确认，确认前不进写作检索、也不算备好。
 */

const { all, get } = require('../../database');
const { chapterBody } = require('../context');
const { parseModelJson } = require('../agent/parse');
const deepseekSearch = require('../search/deepseekSearch');
const store = require('./store');
const fills = require('./fills');
const readiness = require('./readiness');
const chapterSummary = require('../summaries/chapterSummary');

/** 单次整理的模型调用超时：只做对照与摘录，不写正文。 */
const PREPARE_TIMEOUT_MS = 60000;
/** 拟检索词的调用超时：只回几个词，不该拖住整次补齐。 */
const QUERY_PLAN_TIMEOUT_MS = 20000;
const MAX_ITEMS = store.MAX_BATCH;
const PREVIOUS_TAIL_LIMIT = 800;

/** 只有「设定事实」值得联网：动机与伏笔是故事内部的事，网上查不到。 */
const SEARCHABLE_CATEGORIES = ['setting'];
/** 单次补齐最多查几次：够用，又不至于点一次按钮花掉一把检索费。 */
const MAX_SEARCH_QUERIES = 3;
/** 每次检索取几条网页。 */
const SEARCH_COUNT = 5;
/** 官方限制检索词不超过 128 字。 */
const MAX_QUERY_CHARS = 128;
/** 给模型看的单条网页摘要上限。 */
const SNIPPET_LIMIT = 600;

const PREPARE_PROMPT = `你是资料整理员，只做一件事：把「本章开写前缺的素材」从已有材料里整理出来。

## 铁律
1. 每一条必须对应下面列出的某个缺口，gap 字段原样照抄缺口原文。
2. 只能使用系统消息里已有的人物卡、设定、情节卡、本章大纲、作品大纲、上一章结尾、素材库。
   不得凭记忆编造，不得改写、合并或新造专名。
3. 材料里推得出来就写 confidence=inferable，此时 provenance 必须为空。
4. 材料里查不到就写 confidence=missing，正文首行必须写「待补：<缺什么>」，provenance 必须为空。
5. 不允许 confidence=sourced：本次没有做外部查证，标了也会被降级。
6. 标题要点名缺口的主体（人物名 / 伏笔卡标题），同一标题只出现一次，最多 ${MAX_ITEMS} 条。
7. evidence 必须从材料里原样摘一句（不超过 40 字），不得转述。
8. 缺口后面标了「可回填到」时，用 fills 提回填建议：targetKind / targetId / field 原样照抄，
   value 写建议填进那个空字段的内容（一两句，不要写「待补」）。
   没标「可回填到」的缺口只能用 items。同一个缺口只出一条，fills 与 items 不许同时出现。

## 输出
只输出一个 JSON 对象，不要解释、不要 markdown：
{"items":[{"gap":"缺口原文","title":"标题","body":"正文","confidence":"inferable|missing","provenance":"","evidence":"材料原文摘句"}],"fills":[{"gap":"缺口原文","targetKind":"character|setting|foreshadow","targetId":"卡片 id","field":"goal|identity|content","title":"目标名","value":"建议写入的内容","category":"","confidence":"inferable","provenance":"","sourceUrl":"","evidence":""}]}`;

/** 联网查证版：允许引用本次检索结果里的网页，出处必须逐字对得上。 */
const PREPARE_PROMPT_WITH_SEARCH = `你是资料整理员，只做一件事：把「本章开写前缺的素材」整理出来，设定事实可以引用本次联网查到的资料。

## 铁律
1. 每一条必须对应下面列出的某个缺口，gap 字段原样照抄缺口原文。
2. 作品材料（人物卡、设定、情节卡、本章大纲、作品大纲、上一章结尾、素材库）里推得出来的，
   写 confidence=inferable，provenance 与 sourceUrl 留空，evidence 从作品材料里原样摘一句。
3. 只有「外部检索结果」里查得到的事实才能写 confidence=sourced：
   provenance 写该网页标题，sourceUrl 写该条 URL，evidence 从该条摘要里原样摘一句（不超过 40 字）。
4. 作品材料与检索结果里都查不到就写 confidence=missing，正文首行必须写「待补：<缺什么>」，
   provenance 与 sourceUrl 留空。
5. 不得凭记忆编造，不得改写、合并或新造专名；检索结果里没有的内容不许写成有出处。
6. 标题要点名缺口的主体（人物名 / 伏笔卡标题），同一标题只出现一次，最多 ${MAX_ITEMS} 条。
7. 缺口后面标了「可回填到」时，用 fills 提回填建议：targetKind / targetId / field 原样照抄，
   value 写建议填进那个空字段的内容（一两句，不要写「待补」）。
   没标「可回填到」的缺口只能用 items。同一个缺口只出一条，fills 与 items 不许同时出现。

## 输出
只输出一个 JSON 对象，不要解释、不要 markdown：
{"items":[{"gap":"缺口原文","title":"标题","body":"正文","confidence":"sourced|inferable|missing","provenance":"","sourceUrl":"","evidence":"原文摘句"}],"fills":[{"gap":"缺口原文","targetKind":"character|setting|foreshadow","targetId":"卡片 id","field":"goal|identity|content","title":"目标名","value":"建议写入的内容","category":"","confidence":"sourced|inferable","provenance":"","sourceUrl":"","evidence":"原文摘句"}]}`;

/** 拟检索词：只回词，不写正文。虚构的人物/设定直接跳过，别白花检索费。 */
const QUERY_PLAN_PROMPT = `你是资料检索员，只做一件事：给「本章开写前缺的设定事实」各拟一个联网检索词。

## 铁律
1. 每个缺口最多一个检索词；检索词必须是查外部资料能查到的东西（人物生平、官职、地名、制度、器物、年代）。
2. 故事里虚构的人物或虚构的设定不要拟检索词：网上查不到，直接跳过这个缺口。
3. 检索词用具体的名词组合，不超过 60 字，不要写成问句。

## 输出
只输出一个 JSON 对象，不要解释、不要 markdown：
{"queries":[{"gap":"缺口原文","query":"检索词"}]}`;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function firstLine(body) {
  return String(body || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
}

/**
 * 给一次模型调用加超时：到点返回 null。
 *
 * 计时器在返回前就清掉，不留挂起的句柄——否则每次补齐都会拖着一个 60 秒的定时器，
 * 进程退出、测试收尾都被它绊住。
 */
function withTimeout(promise, ms) {
  let timer = null;
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  // 超时后迟到的失败不该变成未处理异常：真正的失败在 await 处照样会抛。
  Promise.resolve(promise).catch(() => {});
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 读齐整理能用的材料。
 *
 * 语料同时用于校验模型给的摘句：材料里逐字找不到的摘句一律丢掉，
 * 不把编出来的「原文」当出处。
 */
async function loadPrepareContext({ workId, chapterId }) {
  const chapter = await get('SELECT * FROM chapters WHERE id = ? AND work_id = ?', [
    chapterId,
    workId,
  ]);
  if (!chapter) return null;

  const [work, characters, settings, cards, materials, previous] = await Promise.all([
    get('SELECT title, genre, synopsis, outline FROM works WHERE id = ?', [workId]).catch(() => null),
    all(
      `SELECT name, aliases, role, identity, personality, speech, goal, arc, relations, notes
       FROM characters WHERE work_id = ?`,
      [workId]
    ).catch(() => []),
    all('SELECT name, category, content FROM settings WHERE work_id = ?', [workId]).catch(() => []),
    all(
      `SELECT title, kind, content, status FROM plot_cards
       WHERE work_id = ? ORDER BY seq, created_at LIMIT 40`,
      [workId]
    ).catch(() => []),
    all(
      `SELECT title, body, provenance, confidence, tags FROM materials
       WHERE (work_id = ? OR work_id IS NULL OR work_id = '')
         AND status != 'retracted'
       ORDER BY created_at DESC LIMIT 20`,
      [workId]
    ).catch(() => []),
    get('SELECT * FROM chapters WHERE work_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1', [
      workId,
      chapter.seq,
    ]).catch(() => null),
  ]);

  const previousTail = previous ? chapterBody(previous).slice(-PREVIOUS_TAIL_LIMIT) : '';
  const parts = [
    text(chapter.outline),
    text(work && work.synopsis),
    text(work && work.outline),
    previousTail,
    ...(characters || []).map((row) =>
      [row.name, row.aliases, row.role, row.identity, row.personality, row.speech, row.goal, row.arc, row.relations, row.notes]
        .map(text)
        .filter(Boolean)
        .join(' ')
    ),
    ...(settings || []).map((row) => [row.name, row.category, row.content].map(text).join(' ')),
    ...(cards || []).map((row) => [row.title, row.kind, row.content].map(text).join(' ')),
    ...(materials || []).map((row) => [row.title, row.body].map(text).join(' ')),
  ];

  return {
    chapter,
    work,
    characters: characters || [],
    settings: settings || [],
    cards: cards || [],
    materials: materials || [],
    previousTail,
    corpus: parts.filter(Boolean).join('\n'),
  };
}

/** 整理请求：由体检缺口机械生成，不额外花调用。 */
function buildPrepareRequest({ gaps, context, sources = [] }) {
  const lines = [
    sources.length
      ? '本章开写前缺下面这些素材，请从作品材料与本次检索结果里整理：'
      : '本章开写前缺下面这些素材，请只从已有材料里整理：',
  ];
  for (const item of gaps) {
    lines.push(`- 缺口：${item.what}（${item.categoryLabel}；${item.why}）`);
    if (item.targetKind) {
      const field = item.field ? ` 的 ${item.field} 字段` : '（新建一条设定）';
      lines.push(
        `  可回填到：${item.targetKind} 卡片「${text(item.subject) || '新设定'}」${field}` +
          `（targetKind=${item.targetKind}, targetId=${item.targetId || ''}, field=${item.field || ''}）`
      );
    } else {
      lines.push('  没有对应卡片，只能用 items');
    }
  }
  lines.push('');
  lines.push('可用材料：');
  if (context.work) {
    lines.push(`作品：《${text(context.work.title)}》${text(context.work.genre)}`);
    if (text(context.work.synopsis)) lines.push(`简介：${text(context.work.synopsis).slice(0, 400)}`);
  }
  if (text(context.chapter.outline)) {
    lines.push(`本章大纲：${text(context.chapter.outline).slice(0, 600)}`);
  }
  if (context.previousTail) lines.push(`上一章结尾：${context.previousTail}`);
  if (context.characters.length) {
    lines.push(
      `人物卡：${context.characters
        .map((row) => `${text(row.name)}（${[text(row.role), text(row.identity), text(row.goal)].filter(Boolean).join('／') || '空白'}）`)
        .join('；')}`
    );
  }
  if (context.settings.length) {
    lines.push(`设定：${context.settings.map((row) => text(row.name)).join('、')}`);
  }
  if (context.cards.length) {
    lines.push(`情节卡：${context.cards.map((row) => text(row.title)).join('、')}`);
  }
  if (context.materials.length) {
    lines.push(`素材库已有：${context.materials.map((row) => text(row.title)).join('、')}`);
  }
  if (sources.length) {
    lines.push('');
    lines.push('外部检索结果（本次真实查到的网页，只有这里面的内容能写成有出处）：');
    sources.forEach((src, index) => {
      lines.push(`[${index + 1}] ${src.title || src.url} · ${src.url}`);
      lines.push(`摘要：${String(src.snippet || '').slice(0, SNIPPET_LIMIT)}`);
    });
  }
  lines.push('');
  lines.push('查不到就写 missing（正文首行「待补：<缺什么>」），不要用常识补。');
  return lines.join('\n');
}

/**
 * 校验模型返回。
 *
 * 只放行「对应到具体缺口 + 标题正文齐全」的条目。
 * 有出处的条目必须能在本次检索结果里逐字对上（URL 命中 + 摘句出现在该条摘要里），
 * 对不上一律降级为可推定并清空出处——不让模型把记忆写成查过资料。
 *
 * 回填建议（fills）额外受两条约束：目标卡片与字段必须与缺口给出的一致，
 * 而且同一个缺口只出一条——要么进素材库，要么提回填建议，不许两头占。
 *
 * @param {Object} parsed 模型返回的 JSON
 * @param {{gaps?: Array, corpus?: string, sources?: Array}} options
 */
function validatePrepareReply(parsed, { gaps = [], corpus = '', sources = [] } = {}) {
  const items = [];
  const fills = [];
  const rejected = [];
  const seen = new Set();
  const usedGaps = new Set();
  const gapByWhat = new Map((gaps || []).map((item) => [item.what, item]));
  const sourceByUrl = new Map(
    (sources || [])
      .filter((src) => src && text(src.url))
      .map((src) => [text(src.url), src])
  );

  /** 出处闸门：有出处必须对得上本次检索结果，对不上降级并清空出处。 */
  const checkCitation = (raw) => {
    let confidence = text(raw.confidence);
    let provenance = text(raw.provenance);
    let sourceUrl = text(raw.sourceUrl || raw.source_url);
    let downgraded = false;

    if (confidence === 'sourced') {
      const source = sourceByUrl.get(sourceUrl);
      const evidence = text(raw.evidence);
      const cited =
        Boolean(source) &&
        Boolean(provenance) &&
        Boolean(evidence) &&
        String(source.snippet || '').includes(evidence.slice(0, 40));
      if (!cited) {
        confidence = 'inferable';
        provenance = '';
        sourceUrl = '';
        downgraded = true;
      }
    }
    if (!store.CONFIDENCE_VALUES.includes(confidence)) confidence = 'inferable';
    return { confidence, provenance, sourceUrl, downgraded };
  };

  // ---- 回填建议先过：能直接补到卡片空字段的缺口，优先走回填 ----
  const rawFills = parsed && Array.isArray(parsed.fills) ? parsed.fills : [];
  for (const raw of rawFills) {
    if (!raw || typeof raw !== 'object') continue;

    const gapText = text(raw.gap);
    const target = gapByWhat.get(gapText);
    const title = text(raw.title) || text(target && target.subject) || '（空）';
    if (!target) {
      rejected.push({ title, reason: '不对应任何缺口' });
      continue;
    }
    if (!target.targetKind) {
      rejected.push({ title, reason: '这条缺口没有对应卡片，不能回填' });
      continue;
    }
    if (
      text(raw.targetKind) !== target.targetKind ||
      text(raw.targetId) !== (target.targetId || '') ||
      text(raw.field) !== (target.field || '')
    ) {
      rejected.push({ title, reason: '回填目标与缺口不一致' });
      continue;
    }

    const value = text(raw.value);
    if (!value) {
      rejected.push({ title, reason: '缺少内容' });
      continue;
    }
    if (usedGaps.has(gapText)) continue;

    const citation = checkCitation(raw);
    usedGaps.add(gapText);
    fills.push({
      gap: gapText,
      targetKind: target.targetKind,
      targetId: target.targetId || '',
      field: target.field || '',
      // 名称以缺口主体为准，不让模型把人物名写错。
      title: text(target.subject) || title,
      value,
      category: text(raw.category),
      confidence: citation.confidence === 'missing' ? 'inferable' : citation.confidence,
      provenance: citation.provenance,
      sourceUrl: citation.sourceUrl,
      downgraded: citation.downgraded,
      evidence: text(raw.evidence).slice(0, 60),
    });
  }

  const rawItems = parsed && Array.isArray(parsed.items) ? parsed.items : [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;

    const gapText = text(raw.gap);
    const target = gapByWhat.get(gapText);
    if (!target) {
      rejected.push({ title: text(raw.title) || '（空）', reason: '不对应任何缺口' });
      continue;
    }
    // 这个缺口已经提了回填建议：不再重复往素材库塞一条。
    if (usedGaps.has(gapText)) continue;

    const title = text(raw.title);
    if (!title) {
      rejected.push({ title: '（空）', reason: '缺少标题' });
      continue;
    }
    // 标题必须点到缺口主体，否则体检无法认定这条缺口已被备好。
    if (target.subject && !title.includes(target.subject)) {
      rejected.push({ title, reason: `标题没有点到「${target.subject}」` });
      continue;
    }

    const key = normalizeKey(title);
    if (seen.has(key)) continue;

    let body = text(raw.body);
    if (!body) {
      rejected.push({ title, reason: '缺少正文' });
      continue;
    }

    const citation = checkCitation(raw);
    const confidence = citation.confidence;
    const provenance = citation.provenance;
    const sourceUrl = citation.sourceUrl;
    const origin = confidence === 'sourced' ? 'web' : 'model';
    const evidence = text(raw.evidence);

    if (confidence === 'missing' && !/^待补[：:]/.test(firstLine(body) || '')) {
      body = `待补：${gapText}\n${body}`;
    }

    // 有出处的摘句必须在对应网页摘要里；其余的摘句必须在作品材料里。
    const pool =
      confidence === 'sourced' ? String(sourceByUrl.get(sourceUrl)?.snippet || '') : corpus;
    const evidenceOk = evidence ? pool.includes(evidence.slice(0, 40)) : false;

    seen.add(key);
    usedGaps.add(gapText);
    items.push({
      gap: gapText,
      category: target.category,
      title,
      body,
      confidence,
      downgraded: citation.downgraded,
      provenance,
      sourceUrl,
      origin,
      evidence: evidenceOk ? evidence.slice(0, 60) : '',
      tags: `${readiness.PREP_TAG},${target.category}`,
    });
    if (items.length >= MAX_ITEMS) break;
  }

  return { items, fills, rejected };
}

/**
 * 给「设定事实」缺口拟检索词。
 *
 * 一次小调用，只回几个词。失败或没回就返回空数组：补齐退回「只从作品材料整理」，
 * 不因为拟词失败而整体失败。
 */
async function planSearchQueries({ provider, gaps, context }) {
  if (!gaps.length) return [];

  const lines = ['本章开写前缺下面这些设定事实，请给需要外部资料才能确认的缺口各拟一个检索词：'];
  for (const item of gaps) {
    lines.push(`- 缺口：${item.what}（${item.why}）`);
  }
  lines.push('');
  if (context.work) {
    lines.push(`作品：《${text(context.work.title)}》${text(context.work.genre)}`);
    if (text(context.work.synopsis)) lines.push(`简介：${text(context.work.synopsis).slice(0, 300)}`);
  }
  if (text(context.chapter.outline)) {
    lines.push(`本章大纲：${text(context.chapter.outline).slice(0, 400)}`);
  }
  lines.push('');
  lines.push('虚构的人物、虚构的设定直接跳过，不要拟检索词。');

  let parsed = null;
  try {
    const result = await withTimeout(
      provider.chat({
        messages: [
          { role: 'system', content: QUERY_PLAN_PROMPT },
          { role: 'user', content: lines.join('\n') },
        ],
        temperature: 0.2,
        thinking: 'disabled',
        jsonOutput: true,
        maxTokens: 300,
      }),
      QUERY_PLAN_TIMEOUT_MS
    );
    if (result) parsed = parseModelJson(String(result.content || ''));
  } catch (err) {
    return [];
  }
  if (!parsed || !Array.isArray(parsed.queries)) return [];

  const gapByWhat = new Map(gaps.map((item) => [item.what, item]));
  const queries = [];
  const seen = new Set();
  for (const row of parsed.queries) {
    if (!row || typeof row !== 'object') continue;
    const gapText = text(row.gap);
    const query = text(row.query).slice(0, MAX_QUERY_CHARS);
    if (!gapByWhat.has(gapText) || !query) continue;
    const key = normalizeKey(query);
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push({ gap: gapText, query });
    if (queries.length >= MAX_SEARCH_QUERIES) break;
  }
  return queries;
}

/**
 * 按拟好的检索词联网查证。
 *
 * 台账（ledger）交给素材库做机械校验：origin=web 的条目必须能在台账里找到对应 URL。
 * 单次检索失败只丢这一次，不影响其他检索词。
 */
async function runSearches({ queries }) {
  const ledger = [];
  const sources = [];
  if (!deepseekSearch.available()) {
    return { available: false, ledger, sources };
  }

  for (const item of queries) {
    let result = null;
    try {
      result = await deepseekSearch.search(item.query, {
        count: SEARCH_COUNT,
        oriQuestion: item.gap,
      });
    } catch (err) {
      result = { ok: false, items: [], reason: err.message };
    }
    const hits = result && result.ok && Array.isArray(result.items) ? result.items : [];
    ledger.push({
      query: item.query,
      count: hits.length,
      urls: hits.map((hit) => text(hit.url)).filter(Boolean),
      ok: Boolean(result && result.ok),
      fetched: [],
    });
    for (const hit of hits) {
      const url = text(hit.url);
      if (!url) continue;
      sources.push({
        query: item.query,
        gap: item.gap,
        url,
        title: text(hit.title),
        snippet: String(hit.snippet || '').trim(),
      });
    }
  }
  return { available: true, ledger, sources };
}

/** 跑一次整理调用。失败一律返回 null，不阻塞。 */
async function generatePrepareReply({ provider, request, system = PREPARE_PROMPT }) {
  try {
    const result = await withTimeout(
      provider.chat({
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: request },
        ],
        temperature: 0.2,
        thinking: 'disabled',
        jsonOutput: true,
        maxTokens: 1600,
      }),
      PREPARE_TIMEOUT_MS
    );
    if (!result) return { parsed: null, reason: 'timeout' };
    const raw = String(result.content || '');
    const parsed = parseModelJson(raw);
    if (!parsed) return { parsed: null, reason: 'invalid' };
    return { parsed, reason: '' };
  } catch (err) {
    return { parsed: null, reason: 'error' };
  }
}

/**
 * 对一章执行补齐。
 *
 * @param {{userId: string, workId: string, chapterId: string, provider?: Object}} params
 * @returns {Promise<Object>}
 */
async function runPrepare({ userId, workId, chapterId, provider } = {}) {
  const empty = {
    ok: false,
    reason: '',
    summaryGenerated: false,
    created: [],
    merged: [],
    rejected: [],
    fills: [],
    fillsSkipped: [],
    summary: '',
    searchQueries: 0,
    searchHits: 0,
    searchUnavailable: false,
    pending: 0,
  };
  if (!userId || !workId || !chapterId) return { ...empty, reason: 'missing' };

  const report = await readiness.checkChapterReadiness({ userId, workId, chapterId });
  if (!report) return { ...empty, reason: 'chapter' };

  // 已经提过回填建议、还没被作者确认的缺口不再重跑：等作者点头或丢弃。
  const agentGaps = report.gaps.filter(
    (item) => item.fix === 'agent' && !item.prepared && !item.pendingFill
  );
  if (!agentGaps.length) {
    return { ...empty, ok: true, reason: 'nothing_to_do', report, summary: '没有 agent 能补的缺口' };
  }

  const result = { ...empty, ok: true, report };

  // ---- 上一章摘要：确定性动作，直接生成，不进素材库 ----
  if (agentGaps.some((item) => item.category === 'previous') && report.previousChapterId) {
    try {
      const outcome = await chapterSummary.summarizeChapter({
        userId,
        workId,
        chapterId: report.previousChapterId,
        force: true,
        provider,
      });
      result.summaryGenerated = !outcome.skipped;
      result.summaryReason = outcome.reason || '';
    } catch (err) {
      result.summaryGenerated = false;
      result.summaryReason = 'error';
    }
  }

  // ---- 其余缺口：从现有材料整理成素材条目 ----
  const materialGaps = agentGaps.filter((item) => item.category !== 'previous');
  if (!materialGaps.length) {
    result.summary = result.summaryGenerated
      ? '已补上上一章摘要'
      : '没有可整理进素材库的缺口';
    return result;
  }

  const context = await loadPrepareContext({ workId, chapterId });
  if (!context) return { ...empty, reason: 'chapter' };

  let active = provider;
  if (!active) {
    try {
      // 与章节摘要同一条解析路径：没配模型就明确报「没配模型」，不静默假装补过。
      const aiConfig = require('../aiConfig');
      const { resolveProvider } = require('../providers');
      active = resolveProvider(aiConfig.getConfig()).provider;
    } catch (err) {
      return { ...empty, reason: 'provider', report };
    }
  }

  // ---- 设定事实缺口：先让资料员联网查证 ----
  const searchGaps = materialGaps.filter((item) =>
    SEARCHABLE_CATEGORIES.includes(item.category)
  );
  let search = { available: false, ledger: [], sources: [] };
  if (searchGaps.length) {
    if (!deepseekSearch.available()) {
      // 没配联网检索：如实告诉作者这次只做了推断整理，不假装查过。
      result.searchUnavailable = true;
    } else {
      const queries = await planSearchQueries({ provider: active, gaps: searchGaps, context });
      search = await runSearches({ queries });
      result.searchQueries = queries.length;
      result.searchHits = search.sources.length;
    }
  }

  const request = buildPrepareRequest({
    gaps: materialGaps,
    context,
    sources: search.sources,
  });
  const reply = await generatePrepareReply({
    provider: active,
    request,
    system: search.sources.length ? PREPARE_PROMPT_WITH_SEARCH : PREPARE_PROMPT,
  });
  if (!reply.parsed) {
    return { ...empty, ok: false, reason: reply.reason || 'error', report };
  }

  const validated = validatePrepareReply(reply.parsed, {
    gaps: materialGaps,
    corpus: context.corpus,
    sources: search.sources,
  });
  result.rejected = validated.rejected;

  // ---- 回填建议：只落成待确认，作者点头才写进卡片 ----
  if (validated.fills.length) {
    try {
      const proposed = await fills.createFillProposals({
        userId,
        workId,
        chapterId,
        fills: validated.fills,
      });
      result.fills = proposed.created;
      result.fillsSkipped = proposed.skipped;
      result.downgraded =
        validated.items.filter((item) => item.downgraded).length +
        validated.fills.filter((item) => item.downgraded).length;
    } catch (err) {
      result.fillsSkipped = validated.fills.map((item) => ({
        title: item.title,
        reason: '回填建议没能存下来',
      }));
    }
  }

  if (!validated.items.length) {
    if (result.fills.length) {
      result.summary = `已提 ${result.fills.length} 条回填建议，等你确认后才写进卡片`;
      return result;
    }
    result.reason = 'no_items';
    result.summary = '材料里推不出可用条目，缺口保持原样';
    return result;
  }

  try {
    const saved = await store.saveBatch(
      userId,
      validated.items.map((item) => ({
        title: item.title,
        body: item.body,
        confidence: item.confidence,
        // 出处与 origin 由校验层决定：只有对得上本次检索结果的才带出处、才标 web。
        origin: item.origin,
        provenance: item.provenance,
        sourceUrl: item.sourceUrl,
        tags: item.tags,
        workId,
      })),
      { workId, createdBy: 'agent', ledger: search.ledger }
    );
    result.created = saved.created;
    result.merged = saved.merged;
    result.summary = result.fills.length
      ? `${saved.summary}；另有 ${result.fills.length} 条回填建议等你确认`
      : saved.summary;
    result.downgraded =
      validated.items.filter((item) => item.downgraded).length +
      validated.fills.filter((item) => item.downgraded).length;
    result.pending = saved.created.filter((item) => item.status === 'pending').length;
  } catch (err) {
    return { ...empty, ok: false, reason: 'save', report, rejected: validated.rejected };
  }

  return result;
}

module.exports = {
  PREPARE_TIMEOUT_MS,
  MAX_ITEMS,
  PREPARE_PROMPT,
  PREPARE_PROMPT_WITH_SEARCH,
  SEARCHABLE_CATEGORIES,
  MAX_SEARCH_QUERIES,
  loadPrepareContext,
  buildPrepareRequest,
  validatePrepareReply,
  generatePrepareReply,
  planSearchQueries,
  runSearches,
  runPrepare,
};
