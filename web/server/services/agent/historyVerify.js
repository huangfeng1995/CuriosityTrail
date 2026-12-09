'use strict';

/**
 * 动笔前的史实查证。
 *
 * 只做一件事：把「这一章会用到、且能拿真实史料核对」的说法找出来，
 * 落成待确认锚点，等作者确认。作者不确认，写作上下文一个字都不会变。
 *
 * 什么时候查（由 Agent 判断，不让作者先配开关）：
 *   1. 作品本身是历史类——类型、设定、大纲里出现真实朝代或年号；
 *   2. 作者这一轮明确要求核实/查证史实。
 * 其余情况整段跳过：不多调模型、不联网、不落库，行为与接入前一致。
 *
 * 怎么查：
 *   - 默认不联网：只让模型凭自身知识列出说法，全部按「可推定」落库，没有出处；
 *   - 作者明确说联网/上网查时才检索外部资料，且只有「出处标题 + 定位 +
 *     摘句逐字命中」三项都齐才标「有出处」，其余一律降级。
 *
 * 模型记忆永远不算史实：没出处的说法 immutable=0，作者确认后也只是可改的设定。
 */

const crypto = require('crypto');
const { all, run } = require('../../database');
const { parseModelJson } = require('./parse');

/** 查证单次调用上限：只列说法，不写正文。 */
const VERIFY_TIMEOUT_MS = 30000;
/** 每章最多一次查证调用，与资料员取材预算分开。 */
const MAX_CALLS_PER_CHAPTER = 1;
const MAX_CLAIMS = 6;

const KINDS = ['event', 'person', 'time', 'place', 'office', 'custom'];
const KIND_LABELS = {
  event: '事件',
  person: '人物',
  time: '时间',
  place: '地点',
  office: '官职',
  custom: '其它',
};

/** 类型/模板里的历史题材信号。 */
const HISTORY_GENRE_RE = /(?:历史|古代|正史|演义|考据|朝堂|帝王|将相)/;
/** 真实朝代名。出现即按历史类处理。 */
const DYNASTY_RE =
  /(?:春秋|战国|先秦|秦朝|秦代|西汉|东汉|汉朝|汉代|三国|曹魏|蜀汉|孙吴|西晋|东晋|南北朝|隋朝|隋代|唐朝|唐代|五代|北宋|南宋|宋朝|元朝|元代|明朝|明代|清朝|清代|民国)/;
/** 年号 + 年份：出现即按历史类处理。 */
const ERA_YEAR_RE =
  /(?:建安|黄初|太和|青龙|景初|咸熙|泰始|太康|永嘉|贞观|开元|天宝|元和|建隆|太平兴国|庆历|熙宁|元祐|绍兴|至元|洪武|永乐|宣德|成化|万历|崇祯|顺治|康熙|雍正|乾隆|嘉庆|道光|咸丰|同治|光绪|宣统)[〇零一二三四五六七八九十百\d]+年/;
/** 作者本轮明确要求查证。 */
const ASK_VERIFY_RE = /(?:查证|核实|考证|考据|查一下史实|史实对不对|有没有史料|查史料|史料核对)/;
/** 作者本轮明确要求联网。 */
const ASK_ONLINE_RE = /(?:联网|上网|搜一下|搜索一下|网上查|查网页|外部资料)/;

const SKIP_LABELS = {
  not_history: '不是历史类作品，本轮不查证',
  no_chapter: '没有具体章节，本轮不查证',
  budget_exhausted: '超出本章查证调用预算',
  timeout: '史实查证超时',
  error: '史实查证调用失败',
  invalid: '史实查证返回格式不合格',
  aborted: '史实查证被中止',
};

function str(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

/**
 * 这一轮要不要查证。
 *
 * @param {{work?: Object, chapterOutline?: string, message?: string}} params
 * @returns {{run: boolean, reason: string, online: boolean, historyWork: boolean}}
 */
function verifyGate({ work = {}, chapterOutline = '', message = '' } = {}) {
  const meta = [str(work.genre), str(work.template)].join('\n');
  const body = [str(work.synopsis), str(work.outline), str(chapterOutline)].join('\n');
  const all = `${meta}\n${body}`;
  const historyWork =
    HISTORY_GENRE_RE.test(meta) || DYNASTY_RE.test(all) || ERA_YEAR_RE.test(all);

  const ask = str(message);
  const asked = ASK_VERIFY_RE.test(ask) || ASK_ONLINE_RE.test(ask);
  const online = ASK_ONLINE_RE.test(ask);

  if (asked) return { run: true, reason: 'author_asked', online, historyWork };
  if (historyWork) return { run: true, reason: 'history_work', online: false, historyWork };
  return { run: false, reason: 'not_history', online: false, historyWork };
}

/**
 * 联网检索词：优先本章大纲，其次资料员上报的缺口。
 * 检索端限制 128 字，这里留出余量。
 */
function buildSearchQuery({ chapterOutline = '', missing = [] } = {}) {
  const parts = [];
  const outline = str(chapterOutline).replace(/\s+/g, ' ');
  if (outline) parts.push(outline.slice(0, 80));
  for (const item of Array.isArray(missing) ? missing : []) {
    const what = str(item && item.what);
    if (what) parts.push(what);
  }
  return parts.join(' ').slice(0, 120);
}

/**
 * 查证提示词。
 *
 * @param {{chapterOutline?: string, retrieved?: Array, existing?: Array}} params
 */
function buildVerifyPrompt({ chapterOutline = '', retrieved = [], existing = [] } = {}) {
  const lines = [
    '你是史实查证员。任务：列出「本章会用到、且能拿真实史料核对」的说法，交给作者确认。',
    '',
    '铁律：',
    '1. 只列真实存在的史实：真实朝代、真实人物、真实地名、真实制度、真实事件的时间与因果。',
    '2. 架空虚构、作者自创的设定与人物一律不列。',
    '3. 拿不准的不列，宁可少列；不要为了凑数编说法。',
    '4. 出处只填你确实知道的；没有就留空，不许编造书名、卷次或原文摘句。',
    `5. 最多 ${MAX_CLAIMS} 条；同一件事只列一次。`,
    '',
    `本章大纲：${str(chapterOutline) || '（未提供）'}`,
  ];

  const sources = Array.isArray(retrieved) ? retrieved.filter(Boolean) : [];
  if (sources.length) {
    lines.push('', '外部检索到的资料（只有这里的原文才能当出处）：');
    sources.forEach((item, index) => {
      lines.push(
        `${index + 1}. 标题：${str(item.title)}`,
        `   定位：${str(item.url)}`,
        `   正文：${str(item.snippet)}`
      );
    });
  }

  const known = (Array.isArray(existing) ? existing : [])
    .map((row) => `${str(row && row.subject)}：${str(row && row.claim)}`)
    .filter((row) => row !== '：')
    .slice(0, 20);
  if (known.length) {
    lines.push('', `已有锚点（不要重复列）：${known.join('；')}`);
  }

  lines.push(
    '',
    '只输出一个 JSON 对象，不要解释、不要 markdown：',
    '{"claims":[{"kind":"event|person|time|place|office|custom","subject":"对象","claim":"一句话说法","sourceTitle":"出处标题，没有留空","sourceLocator":"出处定位（卷次或链接），没有留空","sourceQuote":"出处原文摘句，没有留空"}]}'
  );
  return lines.join('\n');
}

/**
 * 清洗查证返回：类别不合法、缺主体或缺说法的条目直接丢弃。
 *
 * @param {*} parsed 模型 JSON
 * @returns {Array<{kind: string, subject: string, claim: string, sourceTitle: string, sourceLocator: string, sourceQuote: string}>}
 */
function parseVerifyReply(parsed) {
  const raw = parsed && Array.isArray(parsed.claims) ? parsed.claims : [];
  const claims = [];
  const seen = new Set();

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const kind = KINDS.includes(item.kind) ? item.kind : '';
    const subject = str(item.subject).slice(0, 20);
    const claim = str(item.claim).slice(0, 120);
    if (!kind || subject.length < 2 || claim.length < 4) continue;

    const key = `${subject}::${claim}`;
    if (seen.has(key)) continue;
    seen.add(key);

    claims.push({
      kind,
      subject,
      claim,
      sourceTitle: str(item.sourceTitle).slice(0, 80),
      sourceLocator: str(item.sourceLocator).slice(0, 120),
      sourceQuote: str(item.sourceQuote).slice(0, 120),
    });
    if (claims.length >= MAX_CLAIMS) break;
  }

  return claims;
}

/**
 * 定级：只有出处标题、定位、摘句三项都齐、且摘句能在检索到的原文里逐字找到，
 * 才算「有出处」；其余一律降级成「可推定」且不可改。
 *
 * @param {{claims?: Array, retrieved?: Array}} params
 * @returns {Array<Object>} 可直接落库的锚点草稿
 */
function gradeClaims({ claims = [], retrieved = [] } = {}) {
  const sources = Array.isArray(retrieved) ? retrieved.filter(Boolean) : [];
  const corpus = sources.map((item) => `${str(item.title)}\n${str(item.snippet)}`).join('\n');
  const titles = new Set(sources.map((item) => str(item.title)).filter(Boolean));

  return (Array.isArray(claims) ? claims : []).map((claim) => {
    const sourceTitle = str(claim.sourceTitle);
    const sourceLocator = str(claim.sourceLocator);
    const sourceQuote = str(claim.sourceQuote);
    const sourced =
      Boolean(sourceTitle) &&
      Boolean(sourceLocator) &&
      Boolean(sourceQuote) &&
      titles.has(sourceTitle) &&
      corpus.includes(sourceQuote);

    return {
      kind: claim.kind,
      subject: str(claim.subject),
      claim: str(claim.claim),
      confidence: sourced ? 'sourced' : 'inferable',
      sourceTitle: sourced ? sourceTitle : '',
      sourceLocator: sourced ? sourceLocator : '',
      sourceQuote: sourced ? sourceQuote : '',
      immutable: sourced ? 1 : 0,
    };
  });
}

/**
 * 落成待确认锚点。
 *
 * 同一作品里主体 + 说法完全相同的条目不重复入库——包括作者已经驳回过的，
 * 驳回过的不该换一轮又弹出来。
 *
 * @returns {Promise<{created: number, skipped: number, anchors: Array}>}
 */
async function persistPendingAnchors({ workId, anchors = [] } = {}) {
  const list = Array.isArray(anchors) ? anchors.filter(Boolean) : [];
  if (!workId || !list.length) return { created: 0, skipped: 0, anchors: [] };

  let existing = [];
  try {
    existing = await all('SELECT subject, claim FROM work_anchors WHERE work_id = ?', [workId]);
  } catch (err) {
    console.error('[verify] 读取已有锚点失败（按无重复处理）:', err.message);
  }
  const seen = new Set(existing.map((row) => `${str(row.subject)}::${str(row.claim)}`));

  const now = new Date().toISOString();
  let created = 0;
  let skipped = 0;
  const saved = [];

  for (const anchor of list) {
    const key = `${str(anchor.subject)}::${str(anchor.claim)}`;
    if (seen.has(key)) {
      skipped += 1;
      continue;
    }
    seen.add(key);
    try {
      await run(
        `INSERT INTO work_anchors
           (id, work_id, kind, subject, claim, confidence, source_title, source_locator,
            source_quote, rules, immutable, source_material_id, status, created_at, modified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, '', 'pending', ?, ?)`,
        [
          crypto.randomUUID(),
          workId,
          anchor.kind,
          str(anchor.subject),
          str(anchor.claim),
          anchor.confidence === 'sourced' ? 'sourced' : 'inferable',
          str(anchor.sourceTitle) || null,
          str(anchor.sourceLocator) || null,
          str(anchor.sourceQuote) || null,
          anchor.immutable ? 1 : 0,
          now,
          now,
        ]
      );
      created += 1;
      saved.push(anchor);
    } catch (err) {
      // 单条写失败不影响其它条目：查证是增强，不是写作的前置条件。
      console.error('[verify] 待确认锚点落库失败:', err.message);
    }
  }

  return { created, skipped, anchors: saved };
}

/**
 * 跑一次查证调用。失败一律返回原因，不阻塞写作。
 */
async function generateVerifyReply({ provider, prompt, options = {} }) {
  try {
    const result = await provider.chat({
      messages: [{ role: 'user', content: prompt }],
      ...options,
      jsonOutput: true,
      maxTokens: 1200,
    });
    const raw = String(result.content || '');
    const parsed = parseModelJson(raw);
    if (!parsed) return { parsed: null, raw, reason: 'invalid', usage: result.usage || null };
    return { parsed, raw, reason: '', usage: result.usage || null };
  } catch (err) {
    const aborted = err && (err.code === 'AI_ABORTED' || err.name === 'AbortError');
    const timeout = err && (err.code === 'AI_TIMEOUT' || err.name === 'TimeoutError');
    return {
      parsed: null,
      raw: '',
      reason: aborted ? 'aborted' : timeout ? 'timeout' : 'error',
      usage: null,
    };
  }
}

/** 会话里可见的查证过程条。 */
function verifyToolEntry(result) {
  if (!result) return null;

  const anchors = Array.isArray(result.anchors) ? result.anchors : [];
  const failed = ['timeout', 'error', 'invalid', 'aborted'].includes(result.reason);
  const sourced = anchors.filter((anchor) => anchor.confidence === 'sourced').length;

  let summary;
  if (failed) {
    summary = SKIP_LABELS[result.reason] || '史实查证没有返回';
  } else if (!anchors.length) {
    summary = '本章没有需要查证的可核验史实';
  } else if (result.online) {
    summary = `联网查证出 ${anchors.length} 条待确认（有出处 ${sourced} 条）`;
  } else {
    summary = `列出 ${anchors.length} 条待确认史实（凭模型记忆，无出处，需你核实）`;
  }

  const detail = [];
  if (result.onlineReason) {
    detail.push({ label: '联网', text: result.onlineReason });
  }
  for (const anchor of anchors) {
    const bits = [anchor.claim];
    bits.push(
      anchor.confidence === 'sourced'
        ? `出处：${anchor.sourceTitle}${anchor.sourceLocator ? ` · ${anchor.sourceLocator}` : ''}`
        : '没有可定位的出处：确认后也只是可改的设定'
    );
    detail.push({
      label: `${KIND_LABELS[anchor.kind] || '史实'}·${anchor.subject}`,
      text: bits.join('；'),
    });
  }
  if (anchors.length) {
    detail.push({
      label: '下一步',
      text: '到「待确认」里逐条确认或驳回；确认之前不会影响写作。',
    });
  }

  return {
    tool: 'history_verify',
    label: '史实查证',
    summary,
    degraded: Boolean(result.online && result.onlineReason),
    detail,
    error: '',
  };
}

/** 只给日志与复盘用的摘要，不含正文。 */
function verifySummary(result) {
  if (!result) return null;
  return {
    run: Boolean(result.run),
    reason: result.reason || '',
    online: Boolean(result.online),
    onlineReason: result.onlineReason || '',
    calls: result.calls || 0,
    durationMs: result.durationMs || 0,
    created: result.created || 0,
    skipped: result.skipped || 0,
    claims: (result.anchors || []).map((anchor) => ({
      subject: anchor.subject,
      kind: anchor.kind,
      confidence: anchor.confidence,
    })),
    usage: result.usage || null,
  };
}

module.exports = {
  VERIFY_TIMEOUT_MS,
  MAX_CALLS_PER_CHAPTER,
  MAX_CLAIMS,
  KINDS,
  KIND_LABELS,
  SKIP_LABELS,
  verifyGate,
  buildSearchQuery,
  buildVerifyPrompt,
  parseVerifyReply,
  gradeClaims,
  persistPendingAnchors,
  generateVerifyReply,
  verifyToolEntry,
  verifySummary,
};
