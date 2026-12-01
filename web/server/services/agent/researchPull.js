'use strict';

/**
 * 写手 → 资料员：开写前取材。
 *
 * 写手在动笔前先把「这一章需要哪些具名东西」交给资料员：具名配角、地名/官署、
 * 制度词、道具。资料员只能从已经存在的材料里找——
 * 人物卡、设定、素材、情节卡、本章大纲、作品大纲、上一章——
 * 每一项都要带出处；找不到就明说没有，不许凭空造。
 *
 * 三条硬边界：
 *   1. 取回的专名必须能在地接语料里逐字找到，卡外的名字一律拒绝；
 *   2. 取回的条目落 research_items 表，下一章/重跑同一章直接复用，不重复问；
 *   3. 每章最多一次资料员模型调用；请求本身由 brief 机械生成，不额外花调用。
 */

const crypto = require('crypto');
const { all, run } = require('../../database');
const { parseModelJson } = require('./parse');
const { namedGrounded } = require('./beatPlan');

/** 资料员单次调用上限：和分场 brief 同量级，只做对照与摘录。 */
const RESEARCH_TIMEOUT_MS = 30000;
/** 每章最多一次资料员模型调用。请求由 brief 机械生成，不占调用预算。 */
const MAX_CALLS_PER_CHAPTER = 1;
const MAX_ITEMS = 10;
const MAX_MISSING = 6;

const KINDS = ['person', 'place', 'office', 'institution', 'prop'];
const KIND_LABELS = {
  person: '配角',
  place: '地名',
  office: '官署',
  institution: '制度词',
  prop: '道具',
};
const KIND_ALIASES = {
  person: ['person', '人物', '配角', '角色', '人名'],
  place: ['place', '地点', '地名', '场所'],
  office: ['office', '官署', '官府', '官职', '衙门'],
  institution: ['institution', '制度', '制度词', '规章', '礼制'],
  prop: ['prop', '道具', '器物', '物品', '物件'],
};

/** 允许的出处标签。写进资料员提示词，也用来拒绝「没有出处」的条目。 */
const SOURCES = ['人物卡', '设定', '素材', '情节卡', '本章大纲', '作品大纲', '上一章'];

/** 代词与泛称：不是专名，不能因为出现在材料里就当成可用素材。 */
const GENERIC_NAMES = new Set([
  '主角', '我', '他', '她', '他们', '她们', '我们', '你们',
  '自己', '对方', '众人', '有人', '人们', '父亲', '母亲', '老师',
  '同伴', '少年', '青年', '老人', '女子', '男子', '士兵', '吏卒',
  '御者', '车夫', '管家', '仆人', '随从', '侍从',
]);

const TAG_MARK = '资料员';

const SKIP_LABELS = {
  not_writer_chapter: '仅写手章节调用',
  reused_plan: '复用已有拍表',
  no_outline: '本章没有可用大纲',
  no_brief: '没有生成分场 brief',
  cached_chapter: '复用本章已取素材',
  budget_exhausted: '超出本章资料员调用预算',
  timeout: '资料员超时',
  error: '资料员调用失败',
  invalid: '资料员返回格式不合格',
  no_result: '资料员没有返回可用项',
};

const RESEARCH_PROMPT = `你是资料员，只做「从已有材料里取具名素材」这一件事。

## 输入
作者会给出本章需要补的素材类别（具名配角、地名/官署、制度词、道具）与本章大纲。
你只能使用系统消息里已有的人物卡、设定、素材、情节卡、本章大纲、作品大纲、上一章。

## 铁律
1. 每一项都必须是材料里逐字出现过的专名，不许改写、合并或新造。
2. 每一项必须标出处：人物卡 / 设定 / 素材 / 情节卡 / 本章大纲 / 作品大纲 / 上一章。
3. evidence 必须从对应材料里原样摘一句（不超过 40 字），不得转述成新材料。
4. 找不到就写进 missing，说明缺什么、为什么材料里没有；不要用常识补。
5. 最多 10 项；同一名字只出现一次。泛称（父亲、同伴、那座官署）不算专名。
6. 制度词、官署、道具即使 brief 或大纲已经提到，也要列出并给出处；
   写手第一次出现时要用材料里的全称，不能写成「那件信物」「那座官署」。

## 输出
只输出一个 JSON 对象，不要解释、不要 markdown：
{"items":[{"name":"材料里逐字出现的专名","kind":"person|place|office|institution|prop","source":"人物卡|设定|素材|情节卡|本章大纲|作品大纲|上一章","evidence":"材料原文摘句","useFor":"本章哪一拍/哪个场景可以用"}],
"missing":[{"kind":"person|place|office|institution|prop","what":"缺什么","why":"材料里没有或不足以支撑"}]}`;

function text(value) {
  if (typeof value === 'string') return value.trim();
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/** 与 beatPlan 的实体归一化保持一致：去空白与书名/引号。 */
function normalizeName(value) {
  return String(value == null ? '' : value)
    .replace(/[「」“”《》\s]/g, '')
    .trim();
}

function normalizeKind(value) {
  const probe = text(value).toLowerCase();
  if (!probe) return '';
  for (const kind of KINDS) {
    if (KIND_ALIASES[kind].includes(probe)) return kind;
  }
  return '';
}

/**
 * 写手要素材的请求：由本章 brief 机械生成，不额外调用模型。
 *
 * 把 brief 里的硬项直接摊开，资料员才知道「这一章到底缺什么」，
 * 而不是泛泛地找一堆人物卡里已有的名字。
 */
function buildResearchRequest({ brief, outline, cached } = {}) {
  const lines = [
    '本章开写前向资料员要素材：本章需要的具名配角、地名/官署、制度词、道具。',
    '- 具名配角：人物卡里有名有姓、本章场景用得上的人；',
    '- 地名/官署：设定里的具体地点与官署，第一次出现要用全称；',
    '- 制度词：符传、传诏、征辟、掾属、传车这类有具体名目的制度与器物；',
    '- 道具：材料里有名字的器物。',
    '制度词、官署、道具只要材料里有就列，即使 brief 或大纲已经提到，也要给出处。',
  ];
  const chapterOutline = text(outline);
  if (chapterOutline) lines.push(`本章大纲：${chapterOutline.slice(0, 500)}`);

  const items = brief && Array.isArray(brief.items) ? brief.items : [];
  const groups = [
    ['loss', '本章核心损失/交出物'],
    ['mustPresent', '必须到场的人'],
    ['mustWithhold', '本章必须隐瞒的信息'],
    ['evidence', '物证/制度异常'],
  ];
  for (const [kind, label] of groups) {
    const hits = items.filter((item) => item && item.kind === kind && text(item.text) && item.inferred !== true);
    if (hits.length) lines.push(`${label}：${hits.map((item) => text(item.text)).join('；')}`);
  }

  lines.push('人物与地点优先给上面还没点名的；制度词与道具只要材料里有就列，不按是否已点名筛。');

  // 已经取过的条目直接复用，不让模型每章重复列同一批。
  const known = (Array.isArray(cached) ? cached : [])
    .map((item) => text(item && item.name))
    .filter(Boolean)
    .slice(0, 20);
  if (known.length) {
    lines.push(`已入库可复用（不要重复列，写手会直接看到）：${known.join('、')}`);
  }

  lines.push('只从人物卡、设定、素材、情节卡、本章大纲、作品大纲、上一章里找；每条给出处原文。找不到就明说没有，不要编。');
  return lines.join('\n');
}

/**
 * 校验资料员返回。
 *
 * 只放行「名字在接地语料里 + 出处合法 + 类别合法」的条目；
 * 卡外名字、没标出处、泛称一律拒绝，并留下可给作者看的原因。
 *
 * @param {Object} parsed 资料员 JSON
 * @param {{corpus?: string, cachedNames?: string[]}} options
 * @returns {{items: Array, rejected: Array<{name: string, reason: string}>,
 *            missing: Array<{kind: string, what: string, why: string}>}}
 */
function validateResearchReply(parsed, options = {}) {
  const corpus = String(options.corpus || '');
  const cached = new Set(
    (Array.isArray(options.cachedNames) ? options.cachedNames : [])
      .map((name) => normalizeName(name))
      .filter(Boolean)
  );

  const items = [];
  const rejected = [];
  const seen = new Set();

  const rawItems = parsed && Array.isArray(parsed.items) ? parsed.items : [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const name = text(raw.name || raw.title);
    const probe = normalizeName(name);

    if (!probe || probe.length < 2 || probe.length > 12) {
      rejected.push({ name: name || '（空）', reason: '名字不完整' });
      continue;
    }
    if (GENERIC_NAMES.has(probe)) {
      rejected.push({ name, reason: '泛称不是专名' });
      continue;
    }
    // 已经在缓存里：静默去重，不重复展示也不重复入库。
    if (cached.has(probe)) continue;
    if (seen.has(probe)) continue;

    const kind = normalizeKind(raw.kind);
    if (!kind) {
      rejected.push({ name, reason: '类别不合法' });
      continue;
    }

    const source = text(raw.source);
    if (!SOURCES.includes(source)) {
      rejected.push({ name, reason: '没有标出处' });
      continue;
    }

    // 实体接地：卡外的名字仍然拒绝，资料员不能借取材放开编造。
    if (!namedGrounded(name, corpus, {})) {
      rejected.push({ name, reason: '卡外名字' });
      continue;
    }

    seen.add(probe);
    const evidence = text(raw.evidence);
    // 摘句必须能在材料里逐字找到；找不到就丢掉摘句，不把编的原文当出处。
    const evidenceOk = evidence ? corpus.includes(normalizeName(evidence).slice(0, 40)) : false;
    items.push({
      name,
      kind,
      source,
      evidence: evidenceOk ? evidence.slice(0, 60) : '',
      evidenceVerified: evidenceOk,
      useFor: text(raw.useFor).slice(0, 60),
      cached: false,
    });
    if (items.length >= MAX_ITEMS) break;
  }

  const missing = [];
  const rawMissing = parsed && Array.isArray(parsed.missing) ? parsed.missing : [];
  for (const raw of rawMissing) {
    if (!raw || typeof raw !== 'object') continue;
    const what = text(raw.what || raw.name || raw.text);
    if (!what) continue;
    missing.push({
      kind: normalizeKind(raw.kind) || '',
      what: what.slice(0, 80),
      why: text(raw.why).slice(0, 80),
    });
    if (missing.length >= MAX_MISSING) break;
  }

  return { items, rejected, missing };
}

/**
 * 是否让资料员上场。
 *
 * 只在「写手 + 有大纲 + 有 brief」的章节调用：粗提纲（一行前提）提供不了
 * 场景与因果，资料员只能泛泛找一堆无关名字。复用拍表的轮次也不再调用。
 * 同一章已经取过素材就复用，不重复问。
 */
function researchGate({
  planningEnabled,
  reusedPlan,
  planMode,
  brief,
  cachedForChapter,
  callsUsed = 0,
  maxCalls = MAX_CALLS_PER_CHAPTER,
} = {}) {
  if (!planningEnabled) return { run: false, reason: 'not_writer_chapter' };
  if (reusedPlan) return { run: false, reason: 'reused_plan' };
  if (planMode !== 'outline') return { run: false, reason: 'no_outline' };
  if (!brief || !Array.isArray(brief.items) || !brief.items.length) {
    return { run: false, reason: 'no_brief' };
  }
  if (Array.isArray(cachedForChapter) && cachedForChapter.length) {
    return { run: false, reason: 'cached_chapter' };
  }
  if (callsUsed >= maxCalls) return { run: false, reason: 'budget_exhausted' };
  return { run: true, reason: '' };
}

/**
 * 跑一次资料员。失败一律返回 null，不阻塞写作。
 */
async function generateResearchReply({ provider, systemPrompt, request, options = {} }) {
  try {
    const result = await provider.chat({
      messages: [
        { role: 'system', content: `${systemPrompt}\n\n---\n\n${RESEARCH_PROMPT}` },
        { role: 'user', content: request },
      ],
      ...options,
      jsonOutput: true,
      maxTokens: 1400,
    });
    const raw = String(result.content || '');
    const parsed = parseModelJson(raw);
    if (!parsed) return { parsed: null, raw, reason: 'invalid', usage: result.usage || null };
    return { parsed, raw, reason: '', usage: result.usage || null };
  } catch (err) {
    const aborted = err && (err.code === 'AI_ABORTED' || err.name === 'AbortError');
    const timeout =
      err && (err.code === 'AI_TIMEOUT' || err.name === 'TimeoutError');
    return {
      parsed: null,
      raw: '',
      reason: aborted ? 'aborted' : timeout ? 'timeout' : 'error',
      usage: null,
    };
  }
}

function tagsFor(kind, chapterId) {
  return [TAG_MARK, 'research', `kind:${kind}`, `chapter:${chapterId || ''}`].join(',');
}

function kindFromTags(tags) {
  const hit = String(tags || '')
    .split(',')
    .map((part) => part.trim())
    .find((part) => part.startsWith('kind:'));
  return hit ? normalizeKind(hit.slice(5)) : '';
}

/**
 * 读取这部作品已经取过的素材。
 *
 * all：跨章可复用（先给资料员看，避免重复要同一批）；
 * forChapter：本章已经取过就跳过模型调用。
 */
async function loadCachedResearch({ userId, workId, chapterId } = {}) {
  if (!userId || !workId) return { all: [], forChapter: [] };
  try {
    const rows = await all(
      `SELECT name, kind, source, evidence, use_for, chapter_id
         FROM research_items
        WHERE user_id = ? AND work_id = ?
        ORDER BY created_at ASC, id ASC
        LIMIT 40`,
      [userId, workId]
    );
    const items = rows.map((row) => ({
      name: row.name,
      kind: normalizeKind(row.kind),
      source: row.source || '',
      evidence: row.evidence || '',
      evidenceVerified: Boolean(row.evidence),
      useFor: row.use_for || '',
      chapterId: row.chapter_id || '',
      cached: true,
    }));
    const forChapter = chapterId
      ? items.filter((item) => item.chapterId === chapterId)
      : [];
    return { all: items, forChapter };
  } catch (err) {
    // 老库还没建表时按「没有缓存」处理，不影响本轮写作。
    return { all: [], forChapter: [] };
  }
}

/**
 * 把可用的条目落库。同一作品内同名只保留一条，后一次取到的新出处覆盖旧值。
 *
 * @returns {Promise<number>} 实际写入/更新的条数
 */
async function persistResearchItems({ userId, workId, chapterId, items } = {}) {
  if (!userId || !workId || !Array.isArray(items) || !items.length) return 0;
  let saved = 0;
  const now = new Date().toISOString();
  for (const item of items) {
    const name = text(item && item.name);
    const kind = normalizeKind(item && item.kind);
    if (!name || !kind) continue;
    try {
      await run(
        `INSERT INTO research_items
           (id, user_id, work_id, chapter_id, name, kind, source, evidence, use_for, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, work_id, name) DO UPDATE SET
           chapter_id = excluded.chapter_id,
           kind       = excluded.kind,
           source     = excluded.source,
           evidence   = excluded.evidence,
           use_for    = excluded.use_for,
           created_at = excluded.created_at`,
        [
          crypto.randomUUID(),
          userId,
          workId,
          chapterId || '',
          name,
          kind,
          text(item.source),
          text(item.evidence),
          text(item.useFor),
          now,
        ]
      );
      saved += 1;
    } catch (err) {
      // 单条写失败不影响其它条目：资料员是增强，不是写作的前置条件。
      console.error('[research] 素材落库失败:', err.message);
    }
  }
  return saved;
}

/**
 * 给写手看的素材块。只列通过接地校验的条目；被拒绝的卡外名字不进入正文提示。
 */
function researchWriterBlock(research) {
  if (!research) return '';
  const items = Array.isArray(research.items) ? research.items : [];
  const reusable = Array.isArray(research.reusable) ? research.reusable : [];
  const missing = Array.isArray(research.missing) ? research.missing : [];
  if (!items.length && !reusable.length && !missing.length) return '';

  const lines = [];
  if (items.length) {
    lines.push('## 资料员提供的具名素材（均有出处；本章场景合适就用，不合适不要硬塞）');
    for (const item of items) {
      const parts = [`${KIND_LABELS[item.kind] || '素材'}·${item.name}`];
      const source = item.evidence
        ? `出处：${item.source}（${item.evidence}）`
        : `出处：${item.source}`;
      parts.push(source);
      if (item.useFor) parts.push(`可用于：${item.useFor}`);
      lines.push(`- ${parts.join('｜')}`);
    }
  }
  if (reusable.length) {
    lines.push('## 资料员已入库、可复用的具名素材（有出处；本章合适就用）');
    for (const item of reusable) {
      const parts = [`${KIND_LABELS[item.kind] || '素材'}·${item.name}`];
      parts.push(`出处：${item.source}`);
      if (item.evidence) parts.push(`原文：${item.evidence.slice(0, 40)}`);
      lines.push(`- ${parts.join('｜')}`);
    }
  }
  if (missing.length) {
    lines.push('## 资料员确认没有的（不要编造）');
    for (const item of missing) {
      const kind = KIND_LABELS[item.kind] || '素材';
      lines.push(`- ${kind}·${item.what}${item.why ? `：${item.why}` : ''}`);
    }
  }
  lines.push('第一次出现用全称；清单外不得新增人名、地名、官署或制度词。');
  return lines.join('\n');
}

/**
 * 会话里可见的资料员过程条。
 *
 * 复用现有 ToolPanel：label 写角色，detail 里先放「问」，再放「给了什么」
 * 与「拒绝/没有」。落库进 payload.skills，重载对话也能看到。
 */
function researchToolEntry(research) {
  if (!research) return null;
  const items = Array.isArray(research.items) ? research.items : [];
  const reusable = Array.isArray(research.reusable) ? research.reusable : [];
  const missing = Array.isArray(research.missing) ? research.missing : [];
  const rejected = Array.isArray(research.rejected) ? research.rejected : [];

  let summary;
  const failed = ['timeout', 'error', 'invalid', 'aborted'].includes(research.reason);
  if (failed) {
    summary = SKIP_LABELS[research.reason] || '资料员没有返回';
  } else if (research.cached) {
    summary = `复用本章已有 ${items.length} 项`;
  } else if (research.calls) {
    summary = `${items.length} 项可用 / ${missing.length} 项没有`;
    if (reusable.length) summary += ` / 复用 ${reusable.length} 项`;
    if (rejected.length) summary += ` / 拒绝 ${rejected.length} 项`;
  } else {
    summary = SKIP_LABELS[research.reason] || '未调用';
  }

  const detail = [];
  if (research.request) detail.push({ label: '问', text: research.request });

  for (const item of items) {
    const bits = [`出处：${item.source}`];
    if (item.evidence) bits.push(`原文：${item.evidence}`);
    if (item.useFor) bits.push(`可用于：${item.useFor}`);
    detail.push({
      label: `${KIND_LABELS[item.kind] || '素材'}·${item.name}`,
      text: bits.join('；'),
    });
  }
  if (reusable.length) {
    detail.push({
      label: '复用',
      text: reusable
        .map((item) => `${KIND_LABELS[item.kind] || '素材'}·${item.name}`)
        .join('、'),
    });
  }
  for (const item of missing) {
    detail.push({
      label: `没有·${KIND_LABELS[item.kind] || '素材'}`,
      text: `${item.what}${item.why ? `（${item.why}）` : ''}`,
    });
  }
  for (const item of rejected) {
    detail.push({ label: `拒绝·${item.name}`, text: item.reason });
  }

  return {
    tool: 'researcher',
    label: '资料员：本章素材',
    summary,
    degraded: false,
    detail,
    error: '',
  };
}

/** 只给日志与复盘用的摘要，不含正文。 */
function researchSummary(research) {
  if (!research) return null;
  return {
    calls: research.calls || 0,
    cached: Boolean(research.cached),
    reason: research.reason || '',
    durationMs: research.durationMs || 0,
    items: (research.items || []).map((item) => ({
      name: item.name,
      kind: item.kind,
      source: item.source,
    })),
    reusable: (research.reusable || []).map((item) => item.name),
    missing: (research.missing || []).map((item) => item.what),
    rejected: (research.rejected || []).map((item) => `${item.name}/${item.reason}`),
    usage: research.usage || null,
  };
}

module.exports = {
  RESEARCH_TIMEOUT_MS,
  MAX_CALLS_PER_CHAPTER,
  MAX_ITEMS,
  KINDS,
  KIND_LABELS,
  SOURCES,
  buildResearchRequest,
  validateResearchReply,
  researchGate,
  generateResearchReply,
  loadCachedResearch,
  persistResearchItems,
  researchWriterBlock,
  researchToolEntry,
  researchSummary,
};
