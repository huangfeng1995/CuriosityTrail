'use strict';

/**
 * 读者审。
 *
 * 写手按事写完之后，再请一个「只读不写」的审稿人逐段回答三个问题：
 *   1. 读完这一段，读者多知道了什么具体的事？答不上来 → 删。
 *   2. 这一段里谁做了选择、为此放弃了什么？整段没有 → 删，或改成有人做决定。
 *   3. 这一段是不是把前文换个说法再讲一遍？是 → 删。
 *
 * 它不评文笔、不给分数、不看段均对白那些数字——那些数字只做事后诊断。
 * 它只管一件事：这一段该不该留。
 *
 * 纯逻辑 + 注入一次模型调用：不碰数据库、不认识 Express。
 * 任何一批失败或超时都不阻塞交付：那一批原样保留，正文照发。
 */

const { parseModelJson } = require('./parse');
const { countWords } = require('../wordCount');

/** 每批送审的段数：太少了调用爆炸，太多了审稿人开始和稀泥。 */
const BATCH_SIZE = 8;

/** 送审时带上前文多少段：够判断「是不是重复前文」，又不至于把整章塞进去。 */
const EARLIER_LIMIT = 40;

/** 改写后的段落最多比原文长多少倍（再加一个常数容差），超过就当作模型在注水。 */
const REWRITE_MAX_GROWTH = 1.5;
const REWRITE_GROWTH_SLACK = 20;

const REVIEW_SYSTEM = [
  '你是这一章的读者审稿人。你不写正文，只逐段回答三个问题，并给出处理动作。',
  '三个问题：',
  '1. 读完这一段，读者多知道了什么具体的事？答不上来，这一段就该删。',
  '2. 这一段里谁做了选择、为此放弃了什么？整段没有任何人做选择、也没有人为此付出代价，就删掉，或改成有人做决定。',
  '3. 这一段是不是把前文已经写过的内容换个说法再讲一遍？是，就删掉。',
  '动作只有三种：keep（保留）、delete（删掉这一段）、rewrite（换成你给的 text）。',
  '硬规则：',
  '- 不要为了凑数保留空转段落，也不要因为文笔平实就删有信息的段落。',
  '- rewrite 只在「删了会丢信息、但原句啰嗦或重复」时用；text 必须是一整段，不得含换行，不得比原文长。',
  '- 最后一段是章末钩子，不许删，只能 keep 或 rewrite。',
  '- 只输出 JSON：{"verdicts":[{"index":段号,"newInfo":"读者多知道了什么","choice":"谁做了什么选择、放弃了什么","repeats":true或false,"action":"keep或delete或rewrite","text":"改写后的整段","reason":"一句话"}]}',
].join('\n');

const HOOK_SYSTEM = [
  '你是这一章的读者。只判断一件事：读完最后一段，能不能用一句话说清「接下来还没解决的问题是什么」。',
  '只输出 JSON：{"clear":true或false,"question":"那一句话","text":"clear 为 false 时给出的改写后末段","reason":"一句话"}。',
  'text 必须是一整段，不得含换行，不得比原末段长。',
].join('\n');

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((row) => row.trim())
    .filter(Boolean);
}

function text(value) {
  return String(value == null ? '' : value).trim();
}

function numbered(rows) {
  return rows.map((row) => `[${row.index + 1}] ${row.text}`).join('\n\n');
}

/** 节拍表四要素：审稿人靠它判断「读者该新知道什么」「谁该做选择」。 */
function beatLines(plan) {
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];
  if (!beats.length) return '';
  const lines = beats.map(
    (beat) =>
      `- ${beat.id || '？'}【${beat.type || '未标类型'}】` +
      `谁做出选择：${beat.actor || '（未写）'}；做了什么选择：${beat.choice || '（未写）'}；` +
      `为此放弃了什么：${beat.givesUp || '（未写）'}；读者新知道什么：${beat.newInfo || '（未写）'}。`
  );
  return ['## 本章每一拍要写清的事', ...lines].join('\n');
}

/** 改写文本的机械校验：空、含换行、比原文长太多、含禁写词，一律不采纳。 */
function rewriteProblem(candidate, original, bannedWords) {
  const next = text(candidate);
  if (!next) return 'empty';
  if (/[\n\r]/.test(next)) return 'multiline';
  if (next === text(original)) return 'same';
  const limit = Math.max(
    Math.ceil(countWords(original) * REWRITE_MAX_GROWTH),
    countWords(original) + REWRITE_GROWTH_SLACK
  );
  if (countWords(next) > limit) return 'too_long';
  for (const word of bannedWords || []) {
    if (word && next.includes(word)) return 'banned_word';
  }
  return '';
}

function normalizeVerdicts(parsed, batch) {
  const rows = parsed && Array.isArray(parsed.verdicts) ? parsed.verdicts : [];
  const wanted = new Map(batch.map((row) => [row.index, row]));
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const index = Number(row.index) - 1;
    if (!Number.isInteger(index) || !wanted.has(index)) continue;
    const action = text(row.action).toLowerCase();
    out.push({
      index,
      newInfo: text(row.newInfo),
      choice: text(row.choice),
      repeats: row.repeats === true,
      action: action === 'delete' || action === 'rewrite' ? action : 'keep',
      text: text(row.text),
      reason: text(row.reason),
    });
  }
  return out;
}

/**
 * 逐段审一遍正文，并按结论删段或改段。
 *
 * @param {Object} params
 * @param {string} params.text 本章正文
 * @param {string} [params.earlierText] 本章之前的已定稿正文（只用来判断「是否重复前文」）
 * @param {Object} [params.plan] 节拍表；四要素是「读者该新知道什么」的判断依据
 * @param {Function} params.runReview 一次模型调用：({system, user, signal}) => {parsed}
 * @param {AbortSignal} [params.signal]
 * @param {string[]} [params.bannedWords] 改写文本里不许出现的词
 * @param {number} [params.protectedParagraphs] 开头多少段是作者原文；allowEditUserText=false 时不动它们
 * @param {boolean} [params.allowEditUserText] 是否允许删改作者原文
 * @param {boolean} [params.checkHook] 是否检查章末是否留了一句能说清的未解问题
 * @param {Function} [params.log] 每批的结构化日志
 * @returns {Promise<{text: string, removed: number[], rewritten: Object[], stats: Object}>}
 */
async function reviewChapterByReader({
  text: body = '',
  earlierText = '',
  plan = null,
  runReview,
  signal = null,
  bannedWords = [],
  protectedParagraphs = 0,
  allowEditUserText = true,
  checkHook = true,
  log = () => {},
}) {
  const rows = splitParagraphs(body).map((row, index) => ({ index, text: row }));
  const stats = {
    paragraphs: rows.length,
    batches: 0,
    reviewed: 0,
    kept: 0,
    removed: 0,
    rewritten: 0,
    rejected: 0,
    failed: 0,
    hookRewritten: false,
  };
  const removed = [];
  const rewritten = [];
  const untouched = (row) => !allowEditUserText && row.index < protectedParagraphs;

  if (!rows.length || typeof runReview !== 'function') {
    return { text: String(body || ''), removed, rewritten, stats };
  }

  const beats = beatLines(plan);
  const earlierTail = splitParagraphs(earlierText).slice(-EARLIER_LIMIT).join('\n\n');
  const alive = rows.slice();
  const lastIndex = rows.length - 1;

  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    if (signal && signal.aborted) break;
    const batch = rows.slice(start, start + BATCH_SIZE).filter((row) => !untouched(row));
    if (!batch.length) continue;

    const before = rows.slice(0, start);
    const earlier = before
      .map((row) => alive.find((item) => item.index === row.index) || row)
      .slice(-EARLIER_LIMIT);
    const user = [
      beats,
      earlierTail ? `## 本章之前的正文（只用来判断是否重复）\n${earlierTail}` : '',
      earlier.length ? `## 本章前文（已审过，只用来判断是否重复）\n${numbered(earlier)}` : '',
      `## 本批待审段落\n${numbered(batch)}`,
      '逐段给结论。',
    ]
      .filter(Boolean)
      .join('\n\n');

    stats.batches += 1;
    let parsed = null;
    try {
      const result = await runReview({ system: REVIEW_SYSTEM, user, signal });
      parsed = result && result.parsed ? result.parsed : parseModelJson(result && result.content);
    } catch (err) {
      stats.failed += 1;
      log({ event: 'reader_review_failed', batch: stats.batches, reason: err && err.message });
      continue;
    }

    const verdicts = normalizeVerdicts(parsed, batch);
    if (!verdicts.length) {
      stats.failed += 1;
      log({ event: 'reader_review_failed', batch: stats.batches, reason: 'no_verdicts' });
      continue;
    }

    for (const verdict of verdicts) {
      const row = rows[verdict.index];
      stats.reviewed += 1;
      const position = alive.findIndex((item) => item.index === verdict.index);
      if (position < 0) continue;

      if (verdict.action === 'delete') {
        // 章末钩子不删：删了本章就没有结尾。
        if (verdict.index === lastIndex) {
          stats.kept += 1;
          continue;
        }
        alive.splice(position, 1);
        removed.push(verdict.index);
        stats.removed += 1;
        continue;
      }

      if (verdict.action === 'rewrite') {
        const problem = rewriteProblem(verdict.text, row.text, bannedWords);
        if (problem) {
          stats.rejected += 1;
          stats.kept += 1;
          log({ event: 'reader_review_rejected', index: verdict.index + 1, reason: problem });
          continue;
        }
        rewritten.push({ index: verdict.index, before: row.text, after: verdict.text });
        alive[position] = { index: verdict.index, text: verdict.text };
        stats.rewritten += 1;
        continue;
      }

      stats.kept += 1;
    }
    log({
      event: 'reader_review_batch',
      batch: stats.batches,
      reviewed: verdicts.length,
      removed: stats.removed,
      rewritten: stats.rewritten,
    });
  }

  // 章末必须留一句能说清的未解问题：答不上来就只改末段。
  const tail = alive[alive.length - 1];
  if (checkHook && tail && !untouched(tail) && !(signal && signal.aborted)) {
    const user = [
      beats,
      alive.length > 1 ? `## 末段之前的正文\n${numbered(alive.slice(-EARLIER_LIMIT, -1))}` : '',
      `## 末段\n[${tail.index + 1}] ${tail.text}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    try {
      const result = await runReview({ system: HOOK_SYSTEM, user, signal });
      const parsed = result && result.parsed ? result.parsed : parseModelJson(result && result.content);
      if (parsed && parsed.clear === false) {
        const problem = rewriteProblem(parsed.text, tail.text, bannedWords);
        if (problem) {
          stats.rejected += 1;
          log({ event: 'reader_review_rejected', index: tail.index + 1, reason: problem });
        } else {
          rewritten.push({ index: tail.index, before: tail.text, after: text(parsed.text) });
          alive[alive.length - 1] = { index: tail.index, text: text(parsed.text) };
          stats.hookRewritten = true;
          stats.rewritten += 1;
        }
      }
    } catch (err) {
      stats.failed += 1;
      log({ event: 'reader_review_failed', batch: 'hook', reason: err && err.message });
    }
  }

  return {
    text: alive.map((row) => row.text).join('\n\n'),
    removed,
    rewritten,
    stats,
  };
}

module.exports = {
  BATCH_SIZE,
  REVIEW_SYSTEM,
  HOOK_SYSTEM,
  rewriteProblem,
  reviewChapterByReader,
};
