'use strict';

/**
 * AI 路由。
 *
 *   POST /api/ai/chat      侧边栏对话，SSE 流式
 *   POST /api/ai/inline    行内操作，非流式，返回结构化 JSON
 *   GET  /api/ai/roles     角色列表（含用户覆盖后的实际提示词）
 *   POST /api/ai/prompts/:roleKey  保存提示词覆盖
 *   DELETE /api/ai/prompts/:roleKey 恢复默认
 *   POST /api/ai/messages/:messageId/remember  把一条消息记入长期记忆
 *   POST /api/ai/messages/:messageId/findings/handled  标记审稿意见已处理
 *   GET  /api/ai/conversations            历史对话列表
 *   GET  /api/ai/conversations/:id/messages  一条历史对话的消息
 */

const express = require('express');
const crypto = require('crypto');
const { all, get, run } = require('../database');
const aiConfig = require('../services/aiConfig');
const { resolveProvider } = require('../services/providers');
const {
  assembleContext,
  trimHistory,
} = require('../services/context');
const roles = require('../services/roles');
const styleService = require('../services/style');
const localSearch = require('../services/search/local');
const webSearch = require('../services/search/deepseekSearch');
const { ownedWork } = require('../services/scope');
const { countWords } = require('../services/wordCount');
const memory = require('../services/memory/retriever');
const memoryClient = require('../services/memory/client');
const indexer = require('../services/memory/indexer');
const memoryConv = require('../services/memory/conversation');
const memoryNotes = require('../services/memory/notes');
const memorySources = require('../services/memory/sources');
const plotCards = require('../services/plotCards');
const cardProposalService = require('../services/cards/proposals');
const { parseModelJson } = require('../services/agent/parse');
const { runAgentLoop } = require('../services/agent/loop');
const {
  generateBeatPlan,
  checkBeatCoverage,
  formatBeatPlan,
  buildRewriteInstruction,
  reconcilePlanTargets,
  beatBadge,
  checkWordShares,
  DANGER_TYPE,
  groundCorpus,
} = require('../services/agent/beatPlan');
const planBrief = require('../services/agent/planBrief');
const planReview = require('../services/agent/planReview');
const chapterTaskService = require('../services/agent/chapterTask');
const researchPull = require('../services/agent/researchPull');
const historyVerify = require('../services/agent/historyVerify');
const planStore = require('../services/agent/planStore');
const generationProgress = require('../services/agent/generationProgress');
const backgroundFacts = require('../services/pipeline/backgroundFacts');
const referenceAnchor = require('../services/agent/referenceAnchor');
const segmentWriter = require('../services/agent/segmentWriter');
const shapeRepairCore = require('../services/agent/shapeRepair');
const shapeRepairTasks = require('../services/agent/shapeRepairTasks');
const { checkAnchors } = require('../services/pipeline/anchorCheck');
const knowledgeScan = require('../services/pipeline/knowledgeScan');
const { buildPlanGrounding } = require('../services/agent/planGrounding');
const { auditDraft } = require('../services/agent/draftAudit');
const {
  RULE_DEFS,
  evaluateDeterministic,
  evaluateAnchors,
  buildJudgePrompt,
  normalizeModelFindings,
  mergeFindings,
  buildRevisionInstruction,
  applyRevisions,
  summarize,
} = require('../services/agent/qualityReview');
const { parseWorkConfig } = require('../services/agent/qualityConfig');
const qualityTrends = require('../services/agent/qualityTrends');
const qualityDelivery = require('../services/quality/delivery');
const decisions = require('../services/agent/decisions');
const policyMode = require('../services/agent/policyMode');
// 按作品的写法配置：形态检查的阈值整轮只解析一次，所有调用点共用同一份 profile。
const writingConfig = require('../services/agent/writingConfig');
const qualityPolicy = require('../services/agent/qualityPolicy');
const writingPolicy = require('../services/agent/writingPolicy');
const { resolveShapeProfile, DEFAULT_PROFILE: DEFAULT_SHAPE_PROFILE } = require('../services/agent/shapeProfile');

const router = express.Router();

/** 分场 brief 上限：只做清单，不写正文，30s 足够 */
const BRIEF_TIMEOUT_MS = 30000;
/** 资料员取材上限：只做对照与摘录，30s 足够；超时即跳过，不阻塞写作 */
const RESEARCH_TIMEOUT_MS = 30000;
/** 资料员取材开关：默认开。设为 off 可跑同代码的「无取材」对照。 */
const RESEARCH_PULL_ENABLED = process.env.RESEARCH_PULL !== 'off';
/** 规划步上限：超时即降级直写，不重试 */
const PLAN_TIMEOUT_MS = 45000;
/**
 * 写手单次输出预算。
 *
 * 基线 5000 字长章实测约 3500 tokens；思考模式还要从同一份预算里扣
 * reasoning，4096 会把正文挤空，8192 也没有余量，所以按 10000 给足。
 * 若上游存在更低的硬上限，会在这里报错，由部署侧顶到实际上限。
 */
const WRITER_MAX_TOKENS = 10000;
/** 单次起稿/重写的上限：按 10000 tokens 的生成时间留出余量（未分段时用） */
const WRITE_TIMEOUT_MS = 150000;
/** 分段起稿的单次调用上限。一组约 1300–1800 字，实测 15–30s，90s 留足余量 */
const SEGMENT_CALL_TIMEOUT_MS = 90000;
/** 覆盖自检上限：超时按「未自检」交付，不阻塞。正文 5000 字实测约 1.4s */
const CHECK_TIMEOUT_MS = 30000;
/**
 * 整轮预算。
 *
 * 最坏路径：规划 45s + 分段起稿 8 次 × 90s + 全局自检 30s
 * + 分组重写后的复核 30s = 825s，再留 15s 给上下文装配与落库，取 840s。
 * 8 次是硬上限（3 组起稿 + 3 次续写 + 2 次分组重写），
 * 超过就降级交付，不会无限重试。
 * 重写门槛要求剩余预算 ≥ 待重写组数 × 90s + 一次复核（30s），
 * 否则宁可保留当前稿，不半路开一个注定跑不完的重写。
 */
const ROUND_BUDGET_MS = 840000;
/** 写后质量自审：模型判定一次的上限。超时按「模型层跳过」交付。 */
const QUALITY_JUDGE_TIMEOUT_MS = 45000;
/** 写后质量自审：单轮定点改写的上限。失败保留现有正文，不阻塞交付。 */
const QUALITY_REVISE_TIMEOUT_MS = 90000;
/**
 * 动笔前的计划评审：模型判定一次的上限。
 *
 * 只读计划、不写正文，30s 足够；超时按「只做确定性检查」继续，
 * 不把整轮写作拖死，但结果里会明写语义层没跑成。
 */
const PLAN_REVIEW_TIMEOUT_MS = 30000;
/** 计划评审未过时自动重排的次数上限：只给一次，避免陷入重排循环。 */
const PLAN_REVIEW_REPLAN_LIMIT = 1;
/**
 * 自动重排前至少要剩下的整轮预算。
 *
 * 重排一次 + 复审一次最坏 75s，再给正文留 150s 起稿与 30s 自检；
 * 预算不够时不再重排，直接把问题交给作者决定。
 */
const PLAN_REVIEW_REPLAN_RESERVE_MS = 180000;

/**
 * 把模型给的字段转成可显示的文本。
 *
 * 模型不总是听话：content 有时是数组（分段写），有时是对象，
 * 还有时干脆给个数字。只接受 string 的话，这些情况会一律变成空串——
 * 作者看到的就是一个什么都没有的空白框。
 * 所以这里做兜底：数组按行拼，象取文本值，其余转字符串。
 */
function toText(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';

  if (Array.isArray(value)) {
    return value
      .map((item) => toText(item))
      .filter(Boolean)
      .join('\n');
  }

  if (typeof value === 'object') {
    // 常见的 { text: '...' } / { content: '...' } 形状
    for (const key of ['text', 'content', 'value']) {
      if (typeof value[key] === 'string') return value[key];
    }
    try {
      return JSON.stringify(value);
    } catch (e) {
      return '';
    }
  }

  return String(value);
}

/**
 * 安全读取异常信息。
 *
 * 中止路径抛的是 DOMException（AbortError），它的 message 只有 getter：
 * 严格模式下 `err.message = ...` 会抛 TypeError，把 catch 块本身打断、
 * 变成未捕获异常让进程退出。所以一律不改原对象，只取一份局部字符串；
 * err 还可能压根不是对象（throw null），取值也要走安全版本。
 */
function errorText(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message) return err.message;
  try {
    return String(err);
  } catch (e) {
    return '';
  }
}

/**
 * 上一章 mainType 与实体接地都在 services/agent/planGrounding.js 里。
 * 路由只调用 buildPlanGrounding，不在这里做查询与判定。
 */

/**
 * 从历史里剔掉被中断的那一轮。
 *
 * 中断时把半截正文留在库里，是为了让作者刷新后还能看到写了一半的内容；
 * 但这些内容不能回到写作上下文——续写、重写、扩写会把它当成完整前文，
 * 越写越歪。
 *
 * 先按状态剔：中断的那一轮，提问和半截回答都标成 interrupted，一起剔掉。
 * 只剔助手那条会留下一条没人回答的提问，模型会以为上一轮没发生过，
 * 顺着原问题再答一遍。
 *
 * 再剔「问了没人答」的孤立提问：作者对着半截稿点重新生成、结果那次也断了，
 * 两版回答都是半截，剔完之后那条提问就没人答了。留着它同样会让模型
 * 顺着旧问题再答一遍。
 *
 * @param {Array<{role: string, content: string, status?: string}>} rows
 */
function dropInterruptedTurns(rows) {
  const kept = rows.filter((row) => row.status !== 'interrupted');

  // 找出哪些提问后面还有回答
  const answered = new Set();
  let pending = null;
  for (const row of kept) {
    if (row.role === 'user') {
      pending = row;
      continue;
    }
    if (pending) {
      answered.add(pending);
      pending = null;
    }
  }

  return kept.filter((row) => row.role !== 'user' || answered.has(row));
}

/**
 * 从模型原文里取出「正文」。
 *
 * 正常完成时，正文来自 payload.content（解析后的 content 字段）。
 * 中断时 JSON 没写完，parseModelJson 解析不出来，
 * 而模型原文外面还包着协议外壳（{"action":...,"content":"..."}）。
 * 直接存原文，作者刷新后看到的是半截 JSON，不是半截正文。
 *
 * 所以这里做两级兜底：
 *   ① 整段能解析 → 取 content；
 *   ② 解析不了 → 在半截 JSON 里把 content 字段的字符串值抠出来
 *      （容忍尾部没闭合、转义没写完）；
 *   ③ 压根不是 JSON（模型直接吐纯文本）→ 原文就是正文。
 *
 * @param {string} raw 模型原文
 * @returns {string}
 */
function extractPartialContent(raw) {
  const text = String(raw || '');
  if (!text.trim()) return '';

  const parsed = parseModelJson(text);
  if (parsed && typeof parsed.content === 'string' && parsed.content.trim()) {
    return parsed.content.trim();
  }

  // 半截 JSON：在 content 键之后抠出字符串字面量
  const keyMatch = /"content"\s*:\s*"/.exec(text);
  if (keyMatch) {
    const start = keyMatch.index + keyMatch[0].length;
    let out = '';
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];

      if (ch === '\\') {
        const next = text[i + 1];
        // 尾部被截断的转义：没有下一个字符可转义，这一段作废
        if (next === undefined) break;
        if (next === 'n') out += '\n';
        else if (next === 't') out += '\t';
        else if (next === 'r') out += '\r';
        else if (next === 'u') {
          const hex = text.slice(i + 2, i + 6);
          // 半个 \u 转义（后面被截断）：当成没写完，丢掉
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else out += next;
        i += 1;
        continue;
      }

      // 字符串正常结束
      if (ch === '"') break;
      out += ch;
    }
    if (out.trim()) return out.trim();
  }

  // 不是 JSON 形态：原文就是正文
  return text.trim();
}

/**
 * findings 里「建议改法方向」的长度上限。
 *
 * 一句话方向，不是成品替换句：超过这个长度的多半是模型把整段改写塞了进来，
 * 截断比让它撑破批注气泡好。
 */
const SUGGESTION_LIMIT = 60;

/**
 * 归一化结构化输出，确保字段齐全且类型正确。
 */
function normalizeAction(payload) {
  if (!payload || typeof payload !== 'object') {
    return { action: 'none', content: '', reason: '', citations: [], findings: [] };
  }

  const validActions = ['replace', 'append', 'insert', 'comment', 'none', 'call_tool'];
  let action = validActions.includes(payload.action) ? payload.action : 'none';

  const content = toText(payload.content);
  const reason = toText(payload.reason);
  const target = toText(payload.target);

  const citations = Array.isArray(payload.citations)
    ? payload.citations
        .filter((c) => c && (c.title || c.snippet || c.url))
        .map((c) => ({
          source: String(c.source || '未知来源'),
          title: String(c.title || ''),
          snippet: String(c.snippet || ''),
          url: String(c.url || ''),
          // 站内素材的 id：前端靠它跳回素材详情
          materialId: c.materialId ? String(c.materialId) : '',
          // PDF 素材的页码：作者要能核对"出自第几页"
          page: Number(c.page) || 0,
        }))
    : [];

  // action=none 但有内容时，按对话回复处理
  if (action === 'none' && !content) {
    action = 'none';
  }

  // 工具调用摘要。技能执行结果由 loop.js 收集，通过 payload.skills 传进来。
  // 这一列必须在白名单里，否则会被静默丢弃——不报错，只是数据不见了。
  //
  // detail（读了哪些章、命中了哪些词）与 error（失败原因）也要带上：
  // 只留 label/summary 的话，回答落地后过程条就只剩一行字，
  // 作者没法再核对「这次到底读了哪些章」。
  const skills = Array.isArray(payload.skills)
    ? payload.skills.map((s) => ({
        tool: String(s.tool || ''),
        label: String(s.label || ''),
        summary: String(s.summary || ''),
        degraded: Boolean(s.degraded),
        detail: Array.isArray(s.detail)
          ? s.detail
              .filter((d) => d && (d.label || d.text))
              .map((d) => ({ label: String(d.label || ''), text: String(d.text || '') }))
          : [],
        error: String(s.error || ''),
      }))
    : [];

  // 审稿意见的结构化锚点。只做最小校验：quote 必填且不少于 6 字，text 必填；
  // 真实匹配由前端按当前正文实时做，这里不判断块是否存在。
  //
  // suggestion 是「建议改法方向」，一句话、不超过 60 字，不给成品替换句。
  // 它是可选展示项：缺失就置空串（不丢条目，旧消息/旧模型输出照样能用），
  // 超长按 60 字截断（模型偶尔会把整句改写塞进来，不能让它撑爆气泡）。
  const findings = Array.isArray(payload.findings)
    ? payload.findings
        .map((f, i) => {
          if (!f || typeof f !== 'object') return null;
          const quote = toText(f.quote).trim();
          const text = toText(f.text || f.content).trim();
          if (!quote || !text || quote.replace(/\s+/g, '').length < 6) return null;
          const id = toText(f.id).trim() || `f${i + 1}`;
          const blockId = toText(f.blockId).trim();
          const suggestion = toText(f.suggestion).trim().slice(0, SUGGESTION_LIMIT);
          // 硬伤 / 建议分层：硬伤是逻辑、设定、事实层面的错，建议是风格与节奏。
          // 模型没标或标了别的值时按建议处理——宁可让作者少看一条「必须改」，
          // 也不能把可选的润色冒充成硬伤。
          const severity = f.severity === 'hard' ? 'hard' : 'advice';
          return blockId
            ? { id, quote, text, suggestion, blockId, severity }
            : { id, quote, text, suggestion, severity };
        })
        .filter(Boolean)
    : [];

  return { action, target, content, reason, citations, skills, findings };
}

/**
 * 解析角色最终实际生效的模型与思考状态。
 *
 * 角色级值有三种来源：角色自带默认、作者显式覆盖、跟随全局。
 * 设置页必须显示"最终用的是哪个"，否则作者看到"跟随全局设置"，
 * 根本猜不到实际跑的是哪套参数。
 *
 * 另外要算出温度到底生不生效：DeepSeek 思考模式下会忽略 temperature
 * （官方明确说明：设了不报错，但也没有任何效果）。
 * 前端据此把温度滑块置灰，避免作者调了半天发现毫无变化。
 */
function decorateRole(role, cfg, activeProvider) {
  const deepseek = cfg.deepseek || {};
  const globalThinking = deepseek.thinking === true;
  const globalModel = deepseek.model || 'deepseek-flash';

  // null / '' 表示跟随全局
  const thinking = role.thinking === null || role.thinking === undefined
    ? globalThinking
    : role.thinking;
  const model = role.model || globalModel;

  return {
    ...role,
    effectiveModel: model,
    effectiveThinking: thinking,
    // 只有实际用的 provider 是 DeepSeek 且开着思考时，温度才会失效。
    // 降级到 Ollama / OpenAI 兼容服务时它们没有思考模式，温度照常生效。
    temperatureEffective: !(activeProvider === 'deepseek' && thinking),
    // 全局基线也一起返回：作者在设置页改下拉框时需要实时重算，
    // 光给"已保存状态"的解析结果不够。
    globalThinking,
    globalModel,
    provider: activeProvider,
  };
}

/**
 * 模型没给出内容时，给作者一句能照着做的话。
 *
 * 这里必须区分四类失败，否则作者只会干等着重复重试：
 *   - 被长度上限截断：思考模式最常见，reasoning 计入 max_tokens，
 *     预算被思考吃光，正文一个字都没轮到。该做的是换个更短的说法再试。
 *   - 内容审核拦下：模型照常计费但一个字都不返回。
 *   - 只思考没正文：模型有 reasoning，但没写正文。
 *   - 上游真空响应：既没有正文，也没有思考内容——是供应商侧的空白完成。
 *
 * 措辞只说作者做得到的事。调大输出上限、关掉深度思考是部署期的运维动作，
 * 设置页里并没有这些开关——让作者去"设置里找"只会让他更困惑。
 *
 * @returns {{code: string, message: string}}
 */
function describeEmptyReply(result = {}, reasoning = '') {
  if (result.finishReason === 'length') {
    return {
      code: 'AI_TRUNCATED',
      message: '这次输出被长度上限截断了，正文没写完。可以把要求说得更短一点再试。',
    };
  }
  if (result.finishReason === 'content_filter') {
    return {
      code: 'AI_CONTENT_FILTER',
      message:
        '这段内容可能触发了模型的内容审核，没能给出正文。可以换个说法，或先把可能敏感的段落改一改再试。',
    };
  }
  if (reasoning && reasoning.trim()) {
    return {
      code: 'AI_REASONING_ONLY',
      message: '模型这次只做了思考，没有给出正文。请再试一次，或把要求说得更具体些。',
    };
  }
  return {
    code: 'AI_EMPTY_RESPONSE',
    message:
      '上游返回了空响应：既没有正文，也没有思考内容。请再试一次；如果连续出现，说明供应商这一轮不稳定。',
  };
}

/**
 * 取得或创建会话。会话按用户隔离：别人的 conversationId 直接当作不存在。
 */
async function ensureConversation(conversationId, workId, title, userId) {
  if (conversationId) {
    const existing = await get('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [
      conversationId,
      userId,
    ]);
    if (existing) return existing;
  }

  // 会话挂作品时必须确认作品属于本人，否则会把别人的 work_id 写进自己的会话
  const work = await ownedWork(workId, userId);

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await run(
    'INSERT INTO conversations (id, user_id, work_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, userId, work ? work.id : null, title || '新对话', now, now]
  );
  return get('SELECT * FROM conversations WHERE id = ? AND user_id = ?', [id, userId]);
}

// ---------------------------------------------------------------------------
// 站内素材检索
// ---------------------------------------------------------------------------

/**
 * 作者明确表达"找/查/搜"意图的信号词。
 * 资料员角色不需要信号——它的本职就是检索。
 */
const SEARCH_INTENT = [
  '找找', '查找', '搜', '搜索', '查一下', '查查', '有没有', '有吗',
  '素材', '资料', '参考', '出处', '来源', '原文', '典故', '引用',
];

/**
 * 作者明确要"外部资料"的信号词。
 * 站内素材是作者自己的东西，联网是查世界上的事实，两者不能混为一谈。
 */
const WEB_INTENT = [
  '上网', '网上', '联网', '外网', '外部', '外部资料', '外部信息',
  '百度', '维基', '百科', '谷歌', 'google', 'wiki', 'wikipedia',
  '网上查', '上网查', '查一下网上',
];

/**
 * 判断这次提问是否需要检索素材库。
 */
function needsRetrieval(roleKey, message) {
  if (roleKey === 'researcher') return true;
  return SEARCH_INTENT.some((word) => message.includes(word));
}

/**
 * 作者明确要"原文/全文"的信号词。
 * search 返回的 summary 只有几百字，正文细节要 fetch 才有。
 */
const FETCH_INTENT = ['原文', '全文', '完整版', '完整内容', '详细内容', '详细点', '具体内容'];

/**
 * 判断是否要联网检索。
 * 资料员默认要联网——它的本职是"查资料"，站内没有就该往外找。
 */
function needsWebSearch(roleKey, message) {
  if (roleKey === 'researcher') return true;
  return WEB_INTENT.some((word) => message.toLowerCase().includes(word));
}

/**
 * 判断是否要抓取网页正文。
 */
function needsWebFetch(message) {
  return FETCH_INTENT.some((word) => message.includes(word));
}

/**
 * 检索素材库与外部资料，归一化成上下文装配器认识的片段格式。
 *
 * 站内检索是纯关键词匹配，召回的是"候选"——真正相关的片段由模型二次筛选，
 * 所以这里放宽召回、限制条数，把判断权交给模型。
 *
 * @returns {Promise<{fragments: Array, notices: Array<string>}>}
 *   fragments 是喂给模型的参考资料，notices 是给作者看的提示
 *   （比如"联网检索没配 key，这次只用了站内素材"）
 */
async function runRetrieval(roleKey, message, existing, userId) {
  if (!needsRetrieval(roleKey, message)) {
    return { fragments: existing, notices: [] };
  }

  const fragments = [];
  const notices = [];

  let results = await localSearch.searchLoose(message, { limit: 4, userId });

  // "素材库里有什么能用的"这类问法没有具体检索目标，关键词必然零命中。
  // 这时候给模型最近更新的几条，让它自己去判断哪条用得上。
  if (!results.length && localSearch.isGenericQuery(message)) {
    results = await localSearch.recent(4, userId);
  }

  for (const r of results) {
    fragments.push({
      kind: 'local',
      title: r.title,
      snippet: r.snippet,
      source: r.source,
      sourceUrl: r.sourceUrl,
      materialId: r.id,
      page: r.page || 0,
    });
  }

  // 联网检索。作者明确要外部资料时无条件查；
  // 资料员角色在站内没查到东西时也往外找——本地没有就该上网。
  if (needsWebSearch(roleKey, message) || (roleKey === 'researcher' && !results.length)) {
    const web = await webSearch.search(message, {
      oriQuestion: message,
      count: 4,
    });
    if (web.ok) {
      const webFragments = web.items.map((item) => ({
        kind: 'web',
        title: item.title,
        snippet: item.snippet,
        source: '网页',
        sourceUrl: item.url,
        materialId: '',
        page: 0,
      }));

      // 作者要"原文/全文"时，把最相关的那条网页正文抓下来换掉摘要
      if (webFragments.length && needsWebFetch(message)) {
        const fetched = await webSearch.fetchPage(webFragments[0].sourceUrl);
        if (fetched.ok && fetched.content) {
          webFragments[0].snippet = fetched.content;
        }
      }

      fragments.push(...webFragments);
    } else if (web.reason) {
      // 联网不可用（没配 key / 请求失败）要告诉作者，不能默默少给资料
      notices.push(web.reason);
    }
  }

  if (!fragments.length) return { fragments: existing, notices };

  // 调用方已经带了片段（用户手动指定的），以手动的为准
  return { fragments: existing.length ? existing : fragments, notices };
}

/**
 * 把检索到的素材补进引用列表。
 *
 * 模型自己写的 citations 只覆盖它"用到了"的部分，但作者需要知道
 * "系统查到了哪些、查到了什么"。这里把检索到的素材一并附上，
 * 保证每条素材都带可点开的来源。
 */
function mergeCitations(modelCitations, fragments) {
  const list = Array.isArray(modelCitations) ? [...modelCitations] : [];
  const seen = new Set(list.map((c) => c.materialId || c.url || c.title));

  for (const fragment of fragments) {
    if (!fragment) continue;
    // 站内素材有 materialId，联网结果只有 url，两者都是有效来源
    const key = fragment.materialId || fragment.sourceUrl;
    if (!key) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      source: fragment.source || '素材库',
      title: fragment.title,
      snippet: fragment.snippet,
      url: fragment.sourceUrl || '',
      materialId: fragment.materialId || '',
      page: fragment.page || 0,
    });
  }
  return list;
}

// ---------------------------------------------------------------------------
// 长期记忆召回
// ---------------------------------------------------------------------------

/**
 * 取当前章的尾部正文，作为召回查询的一部分。
 *
 * 只用作者这一句指令做查询太窄——"继续写"这种指令没有任何语义，
 * 拿它去检索什么也召不回来。当前章末尾才是"作者正在写什么"的真实信号。
 *
 * @param {string} chapterId
 * @param {string} userId
 * @param {Array} [blocks] 编辑中未保存的块，优先于已存正文
 * @returns {Promise<string>}
 */
async function getChapterTail(chapterId, userId, blocks) {
  if (Array.isArray(blocks) && blocks.length) {
    const text = blocks
      .filter((b) => b && b.content)
      .map((b) => b.content)
      .join('\n\n');
    if (text) return text.slice(-1500);
  }

  if (!chapterId || !userId) return '';

  const chapter = await get(
    `SELECT c.content, c.blocks FROM chapters c
     JOIN works w ON w.id = c.work_id
     WHERE c.id = ? AND w.user_id = ?`,
    [chapterId, userId]
  );
  if (!chapter) return '';

  let text = chapter.content || '';
  try {
    const parsed = JSON.parse(chapter.blocks || '[]');
    if (Array.isArray(parsed) && parsed.length) {
      text = parsed
        .filter((b) => b && b.content)
        .map((b) => b.content)
        .join('\n\n');
    }
  } catch (e) {
    // blocks 不是合法 JSON 就退回 content
  }

  return text.slice(-1500);
}

/**
 * 召回长期记忆。
 *
 * 任何一步失败都只返回空结果——记忆是加分项，不是必需品。
 *
 * @param {object} params
 * @returns {Promise<{refs: Array, degraded: boolean, reason: string, code: string}>}
 */
async function recallMemory(params) {
  const {
    req,
    workId,
    chapterId,
    blocks,
    instruction,
    useMemory,
    excludeRefIds,
    excludeSourceKeys,
    scope = 'chat',
  } = params;

  if (!useMemory || !workId) {
    return { refs: [], degraded: false, reason: '', code: '' };
  }

  try {
    // 换了 embedding 模型还没重建索引时，旧向量维度对不上，
    // 混用会得到"看起来正常但全是错的"结果——直接不召回。
    const consistency = await indexer.checkMetaConsistency(req.userId);
    if (!consistency.ok) {
      console.warn(
        '[memory] recall skipped code=MEMORY_INDEX_MISMATCH scope=%s',
        scope
      );
      return {
        refs: [],
        degraded: true,
        reason: consistency.reason,
        code: 'MEMORY_INDEX_MISMATCH',
      };
    }

    const chapterTail = await getChapterTail(chapterId, req.userId, blocks);
    const query = memory.buildQueryText({ chapterTail, instruction });

    const result = await memory.retrieve({
      userId: req.userId,
      workId,
      query,
      // 当前章的正文已经全量注进上下文了，召回它没有意义。
      excludeChapterId: chapterId || '',
      excludeRefIds: Array.isArray(excludeRefIds) ? excludeRefIds : [],
      excludeSourceKeys: Array.isArray(excludeSourceKeys) ? excludeSourceKeys : [],
      scope,
    });

    // 记忆失败只进日志，带稳定 code：作者界面上一个字都不能出现。
    // 这里不打印 query/正文，避免把作者内容写进日志。
    if (result.degraded) {
      console.warn(
        '[memory] recall degraded code=%s scope=%s',
        result.code || 'MEMORY_UNAVAILABLE',
        scope
      );
    }
    return result;
  } catch (e) {
    const code = memoryClient.codeOf ? memoryClient.codeOf(e) : 'MEMORY_ERROR';
    console.warn('[memory] recall failed code=%s scope=%s', code, scope);
    return { refs: [], degraded: true, reason: '记忆召回失败', code };
  }
}

// ---------------------------------------------------------------------------
// POST /api/ai/chat —— 侧边栏对话，SSE
// ---------------------------------------------------------------------------
router.post('/chat', async (req, res) => {
  const {
    message,
    workId,
    chapterId,
    roleKey = 'writer',
    conversationId,
    scope = 'chapter',
    blocks,
    useMemory = true,
    excludeRefIds = [],
    replaceMessageId = '',
    resumePlanId = '',
    chapterTask = null,
    // 中断续跑：作者在写作台点「继续生成」时为 true。
    resumeGeneration = false,
    // 第二次整章生成：作者选「覆盖」或「续写」。空串表示第一次写这一章。
    chapterMode = '',
  } = req.body || {};
  let retrieval = Array.isArray(req.body?.retrieval) ? req.body.retrieval : [];

  if (!message || !String(message).trim()) {
    return res.status(400).json({ error: '消息内容不能为空' });
  }

  // 本章任务书：写作台里作者填的硬约束（要发生什么/谁在场/目标字数/禁止…）。
  // 归一化后拼成一段提示词，brief、规划器与写手共用；目标字数只影响这一轮，
  // 不改作品配置。空任务书完全不改变原有链路。
  const task = chapterTaskService.normalizeTask(chapterTask);
  // 第二次整章生成：作者在写作台选过「覆盖」或「续写」。
  // 只影响这一轮的写作口径，不新增协议字段，也不改 action 语义。
  const modeBlock =
    chapterMode === 'overwrite'
      ? '## 本次生成方式\n作者选择覆盖：请从头重写整章，现有正文只作参考，不要沿用旧句。'
      : chapterMode === 'continue'
        ? '## 本次生成方式\n作者选择续写：请接着现有正文往下写，不要重复已经写过的内容，也不要从开头重来。'
        : '';
  const taskBlock = [chapterTaskService.formatTaskBlock(task), modeBlock]
    .filter(Boolean)
    .join('\n\n');

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const send = (event) => {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  // 客户端断开（关页面、点取消）时立刻中止模型调用，不让它在后台空转烧 token。
  // 再兜一个整轮上限：模型卡住时，作者至少能收到一条明确的错误。
  //
  // 为什么按 420s 算：一轮可能包含多次模型调用（技能循环最多 4 步），
  // 长文起稿还要再叠一次缺拍重写。按「规划 45 + 起稿 150 + 自检 30 +
  // 重写 150 + 复核 30」的最坏路径留 15s 余量，见 ROUND_BUDGET_MS。
  // provider 的单次调用超时（180s）在下面一层，两层一起兜底。
  const clientAbort = new AbortController();
  const roundSignal = AbortSignal.any([clientAbort.signal, AbortSignal.timeout(ROUND_BUDGET_MS)]);
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      clientAbort.abort();
    }
  });

  // 本次新插入的用户消息。失败时要把它清掉，
  // 否则历史里会留下"作者问了、但没人答"的记录，污染下一轮的上下文。
  //
  // 重新生成时上一版的提问会被复用（既不删也不重建），这时它是 null——
  // 复用的那条是原稿的一部分，不能删。
  let insertedUserMessageId = null;

  // 重新生成时：被替换掉的上一版回答，以及复用的上一版提问。
  let replacedMessage = null;
  let reusedUserMessage = null;

  let conversation = null;

  // 已经流式推给前端的正文。
  //
  // 声明在 try 外面：客户端断开时 catch 要把它落成一条「中断」消息。
  // 分段起稿不往外推 token，这里始终是空串——那种情况作者一个字都没看到，
  // 没有东西可保留。
  let fullText = '';

  // 本次调用的追踪 id：日志和 done 事件都用它，排查时能把两边对上
  const traceId = crypto.randomUUID();

  // 被摘掉的旧回答。失败时要原样放回去。
  let removedRows = [];

  const restoreRemoved = async () => {
    for (const row of removedRows) {
      await run(
        `INSERT INTO messages (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          row.id,
          row.conversation_id,
          row.role,
          row.content,
          row.role_key,
          row.action,
          row.payload,
          row.citations,
          row.created_at,
          // 放回去的可能是被中断的半截回答，状态要原样保留，
          // 不能因为走了一次恢复就把它当成正常完成。
          row.status || 'complete',
        ]
      ).catch(() => {});
    }
  };

  /**
   * 客户端断开时收尾：把已经流出去的半截正文落成一条「中断」消息。
   *
   * 只保存真正推给作者看过的部分（fullText）。没推过 token 的轮次
   * （分段起稿、技能前置轮）这里是空串，返回 null——那种情况作者一个字
   * 都没看到，没有正文可留，但提问仍然保留（见下面 markUserInterrupted）。
   *
   * 这条消息不进记忆库，也不参与后续写作上下文与字数/段落校验：
   * 它只是给作者看的一份「断在哪儿」的凭据，不是完整回答。
   *
   * @returns {Promise<{messageId: string, chars: number}|null>}
   */
  const persistInterrupted = async () => {
    const partial = extractPartialContent(fullText);
    if (!partial || !conversation) return null;

    const messageId = crypto.randomUUID();
    const now = new Date().toISOString();
    const payload = {
      action: 'none',
      content: partial,
      reason: '这次输出被中断了，下面是断开前已经写出的部分。',
      interrupted: true,
    };

    await run(
      `INSERT INTO messages
         (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'interrupted')`,
      [
        messageId,
        conversation.id,
        'assistant',
        partial,
        roleKey,
        'none',
        JSON.stringify(payload),
        '[]',
        now,
      ]
    );
    await run('UPDATE conversations SET updated_at = ? WHERE id = ?', [now, conversation.id]);

    return { messageId, chars: partial.length };
  };

  /**
   * 把本轮的用户消息标成「中断」。
   *
   * 为什么要标：这条提问在库里要留着（作者刷新后还能看到自己问过什么），
   * 但不能进下一轮的写作上下文——一条没人回答的提问会让模型以为上一轮
   * 没发生过，顺着旧问题再答一遍。标了状态，剔的时候按状态一把清掉，
   * 不用靠「谁紧挨着谁」去猜。
   *
   * 重新生成时复用的那条提问不动：它属于上一轮，上一轮的回答还在。
   */
  const markUserInterrupted = async () => {
    if (!insertedUserMessageId) return;
    await run("UPDATE messages SET status = 'interrupted' WHERE id = ?", [
      insertedUserMessageId,
    ]).catch(() => {});
  };

  try {
    // 站内素材检索 + 联网检索：资料员角色总会搜；其他角色在作者明确要"找/查"时也搜。
    // 检索结果既进上下文，也作为引用的兜底来源。
    const { fragments: searched, notices } = await runRetrieval(
      roleKey,
      String(message),
      retrieval,
      req.userId
    );
    if (searched.length) {
      retrieval = searched;
    }

    // 长期记忆召回。失败或超时都只是少一段上下文，不能影响这次对话。
    //
    // 重新生成时，上一版回答的记忆要整条排掉：
    // 作者要的是另一个答案，不是让模型在旧答案的记忆上继续写。
    // 对话三层都以消息 id 为来源 id，所以三个键都排掉。
    const excludeSourceKeys = replaceMessageId
      ? ['conv_raw', 'conv_fact', 'conv_manual'].map((type) => `${type}:${replaceMessageId}`)
      : [];

    // 重新生成：上一版回答抽出来的通用记忆要跟着作废，否则它会继续常驻注入。
    //
    // **同步 await，先于本轮生成**：异步回收的话，本轮上下文里还会带着它，
    // 作者会看到「刚删掉的记忆又被用了」。回收只删「这条消息派生的、
    // 没有别的来源」的 extract 行，不写墓碑（作者没删，只是换了个答案）。
    if (replaceMessageId) {
      try {
        await memoryNotes.reclaimBySource({
          userId: req.userId,
          sourceId: replaceMessageId,
        });
      } catch (e) {
        // 回收失败不能挡住这次生成：下一轮重新生成还会再试一次
        console.error(`重新生成回收记忆失败 code=MEMORY_RECLAIM_FAILED：${e.message || e}`);
      }
    }

    const memoryResult = await recallMemory({
      req,
      workId,
      chapterId,
      blocks,
      instruction: String(message),
      useMemory,
      excludeRefIds,
      excludeSourceKeys,
      scope: 'chat',
    });

    // 生成侧的情节卡：本章卡 + 全书级卡。只给写手；没有卡时是空数组，
    // 上下文装配与规划都原样走旧链路，不多一次模型调用。
    const plotCardRows = roleKey === 'writer' && workId && chapterId
      ? await plotCards.listForContext(workId, chapterId).catch(() => [])
      : [];
    if (plotCardRows.length) {
      console.log(
        JSON.stringify({
          event: 'ai_plot_cards',
          traceId,
          userId: req.userId,
          chapterId,
          count: plotCardRows.length,
          ids: plotCardRows.map((card) => card.id),
        })
      );
    }

    // 上下文参数留一份：规划成功后要用同一份快照 + 节拍表重建，
    // 让本章知情边界看到「本章计划揭示的事实」。
    const contextParams = {
      workId,
      chapterId,
      roleKey,
      scope,
      retrieval,
      memoryRefs: memoryResult.refs,
      blocks,
      userId: req.userId,
      // 同一份卡片既进上下文，也进实体接地语料，避免两处口径分叉。
      plotCards: plotCardRows,
      // 作者本轮原话：空章没有正文可匹配时，靠它把点名的人物卡/设定挑进来。
      // 协议没变——用的仍是已有的 message 字段，只是多传一层给上下文装配。
      intent: String(message),
    };
    const { messages, meta } = await assembleContext(contextParams);

    conversation = await ensureConversation(conversationId, workId, undefined, req.userId);
    const now = new Date().toISOString();

    // 重新生成：把上一版回答从历史里摘掉。
    //
    // 不摘的话，模型会在上下文里同时看到"上一版回答"和"同一个提问"，
    // 它多半顺着上一版继续写，而不是重新回答——作者剔除记忆后想看的
    // 是另一个答案，而不是旧答案的续写。
    //
    // 只摘回答，**保留那一轮的提问**：作者可能对提问点过「记入记忆」，
    // 手动层是按消息 id 锚定的，把这行删掉再新建一条新 id 的，
    // 作者手动记下的东西就指空了。
    //
    // 先删后插，失败时再把删掉的行原样写回去：一次失败的重生成
    // 不该把作者之前已经拿到的好答案弄丢。
    if (replaceMessageId) {
      const old = await get(
        'SELECT * FROM messages WHERE id = ? AND conversation_id = ?',
        [replaceMessageId, conversation.id]
      );
      if (old) {
        replacedMessage = old;

        // 同一轮里在它之前的用户提问——复用它，不删
        const prevUser = await get(
          `SELECT * FROM messages
           WHERE conversation_id = ? AND role = 'user'
             AND rowid <= (SELECT rowid FROM messages WHERE id = ?)
           ORDER BY rowid DESC LIMIT 1`,
          [conversation.id, replaceMessageId]
        );
        reusedUserMessage = prevUser || null;

        removedRows = [old];
        for (const row of removedRows) {
          await run('DELETE FROM messages WHERE id = ?', [row.id]);
        }
      }
    }

    // 暂停点恢复（HP12）：沿用暂停那一轮留下的提问，不再插入新的一条。
    //
    // 复用条件同时要求「内容完全一致」：作者在暂停后换了说法，就按新指令
    // 正常插入——计划仍会被复用，但上下文里不能拿旧问题冒充这一次的提问。
    if (!reusedUserMessage && resumePlanId) {
      const prevUser = await get(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND role = 'user'
         ORDER BY rowid DESC LIMIT 1`,
        [conversation.id]
      );
      if (prevUser && String(prevUser.content) === String(message)) {
        reusedUserMessage = prevUser;
      }
    }

    // 历史消息
    // 重新生成时，复用的那行提问还在库里，但它要作为"这一轮的问题"
    // 出现在最后，所以先从历史里剔掉。
    const history = reusedUserMessage
      ? await all(
          `SELECT role, content, status FROM messages
           WHERE conversation_id = ? AND id != ?
           ORDER BY created_at, rowid`,
          [conversation.id, reusedUserMessage.id]
        )
      : await all(
          'SELECT role, content, status FROM messages WHERE conversation_id = ? ORDER BY created_at, rowid',
          [conversation.id]
        );

    // 历史可能很长。超出预算时只保留最近一段，并从 user 消息开始——
    // 从 assistant 开头截断，模型会看到"没有提问的回答"，顺着它继续写。
    //
    // 被中断的那一轮整轮剔掉：半截正文进了上下文，续写/重写/扩写
    // 会把它当完整前文接着写；只剔助手那条则会留下一条没人回答的提问。
    const historyTrim = trimHistory(dropInterruptedTurns(history));

    // 保存用户消息
    // id 记下来：这次调用失败时要把它删掉，否则历史里会留下一条
    // "作者问了、但没有任何回答"的孤立消息，污染下一轮的上下文。
    //
    // 重新生成时上一版的提问还在，而且就是同一个问题——不新建一条。
    if (!reusedUserMessage) {
      insertedUserMessageId = crypto.randomUUID();
      await run(
        "INSERT INTO messages (id, conversation_id, role, content, role_key, created_at, status) VALUES (?, ?, ?, ?, ?, ?, 'complete')",
        [insertedUserMessageId, conversation.id, 'user', String(message), roleKey, now]
      );

      // 用第一句话当会话标题。历史列表里一屏都是「新对话」的话，
      // 作者只能逐条点开去找，等于没有历史。
      if (!conversation.title || conversation.title === '新对话') {
        const title = makePreview(message).slice(0, 24);
        if (title) {
          await run('UPDATE conversations SET title = ? WHERE id = ?', [title, conversation.id]);
          conversation.title = title;
        }
      }
    }

    const chatMessages = [
      ...messages,
      ...historyTrim.rows.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: String(message) },
    ];

    // 省掉的历史要明说：不说的话模型会以为对话刚刚开始，
    // 作者谈过的事它一概装作没听过。
    // 重建上下文时这段说明要补回去（见节拍规划成功后的 refresh）。
    const historyOmittedNote =
      historyTrim.omitted > 0 && messages.length
        ? `\n\n（说明：更早的 ${historyTrim.omitted} 条历史消息因长度限制已省略。）`
        : '';
    if (historyOmittedNote) {
      messages[0].content += historyOmittedNote;
    }

    const aiCfg = aiConfig.getConfig();
    const { provider, name, degraded, reason } = resolveProvider(aiCfg);

    if (degraded) {
      send({ type: 'notice', content: reason });
    }
    // 检索过程中的提示（比如联网检索没配 key）
    for (const notice of notices) {
      send({ type: 'notice', content: notice });
    }

    // 记忆事件必须在第一个 token 之前发。
    // 前端要先把"本次参考了哪几条记忆"显示出来，
    // 迟了就会和已经流出来的正文混在一起，作者分不清哪段是记忆。
    send({
      type: 'memory',
      refs: memoryResult.refs.map((ref) => ({
        // 仅展示用的拼接串，**不是稳定主键**；前端不得解析它。
        // 剔除请求请用 sourceType / sourceId / chunkNo / contentHash。
        id: ref.id,
        sourceType: ref.sourceType,
        label: ref.label,
        preview: ref.preview,
        score: ref.score,
        sourceId: ref.sourceId,
        messageId: ref.messageId,
        chunkNo: ref.chunkNo,
        contentHash: ref.contentHash,
      })),
      degraded: memoryResult.degraded,
      // 只给诊断码，不给人类可读原因：记忆失败不向作者显示任何提示。
      code: memoryResult.code || '',
    });

    const role = await roles.getRole(roleKey, req.userId);

    // 角色模型只在 DeepSeek 下生效——其他 provider 用的是自己配置的模型名，
    // 硬套 DeepSeek 的模型名会直接报"模型不存在"。
    // 不提示的话，作者会以为设置已经生效，实际用的是默认模型。
    if (role && role.model && name !== 'deepseek') {
      send({
        type: 'notice',
        content: `角色模型「${role.model}」仅在 DeepSeek 下生效，当前使用的是 ${name} 的默认模型。`,
      });
    }

    const startedAt = Date.now();

    // 流式输出（fullText 在 try 外声明，见上）

    // 进入循环之前先告诉作者"正在判断"。
    // 第一轮模型调用的 token 全被缓冲不下发（见 loop.js），
    // 没有这个信号，作者从发问到看到任何反馈之间只有一个不动的空占位。
    send({ type: 'agent_thinking', label: '正在判断需要查什么' });

    // ---- 按作品的写法配置解析形态阈值 ----
    //
    // 整轮只读一次库：规划器、6 处 auditDraft 与各处 segmentWriter 调用共用
    // 同一份 profile，不能每个调用点各读一次。必须在规划之前读——规划器分派
    // 篇幅与段数用的也是这份配置，否则会出现「按旧标准分拍、按新标准验收」。
    // workId 为空（没有作品）时跳过，用默认 profile。
    //
    // 读库失败或配置写坏（非空但不是合法 JSON）一律回落默认并记一条日志：
    // 写法配置只是「作者的偏好」，绝不能因为它把整轮对话拖成 500。
    let shapeProfile = DEFAULT_SHAPE_PROFILE;
    let styleDialogueTarget = null;
    let targetWordsPlan = null;
    if (workId) {
      try {
        const writingRow = await get(
          'SELECT writing_config, target_words, outline FROM works WHERE id = ? AND user_id = ?',
          [workId, req.userId]
        );
        const rawWritingConfig = writingRow ? writingRow.writing_config : '';
        let writingConfigValue = writingConfig.normalizeConfig(rawWritingConfig);
        // P0：让全书目标字数真正参与「分几章、单章多少字」。
        // 只对「从未保存过写法配置」的作品生效；作者显式存过 writing_config
        // 时保留原值，避免这次改动把老作品的单章字数悄悄换掉。
        // POLICY_MODE=legacy 可一键退回收编前的行为。
        if (!policyMode.isLegacy()) {
          const applied = writingConfig.applyTargetWordsToConfig(rawWritingConfig, {
            targetWords: writingRow ? writingRow.target_words : 0,
            outline: writingRow ? writingRow.outline : '',
          });
          writingConfigValue = applied.config;
          targetWordsPlan = applied.plan;
        }
        // P2：单章字数、段均、对白比例由编排 agent 按目标字数和题材直接定。
        // legacy 时保持作者原配置。
        const writingDecision = writingPolicy.decide({
          config: writingConfigValue,
          plan: targetWordsPlan,
          genre: writingRow ? writingRow.genre : '',
          legacy: policyMode.isLegacy(),
        });
        writingConfigValue = {
          ...writingDecision.config,
          sceneTarget: writingDecision.sceneTarget,
        };
        // 文风卡与写法检查无法同时满足时，让形态检查让路：
        // 否则写手会同时收到两个相反的指令，改到哪边都不合格。
        // 只放宽发生冲突的那一项，其余阈值保持作者的设置。
        try {
          const effectiveStyle = await styleService.resolveEffectiveStyle(req.userId, workId);
          const relaxed = writingConfig.relaxConfigForStyle(writingConfigValue, effectiveStyle);
          if (relaxed.waived.length) {
            console.info('[ai] 文风卡与写法检查冲突，以下检查本轮让路:', relaxed.waived.join(', '));
            writingConfigValue = relaxed.config;
          }
          if (Number.isFinite(relaxed.dialogueTarget)) {
            styleDialogueTarget = relaxed.dialogueTarget;
          }
        } catch (styleErr) {
          // 文风卡读取失败不影响写作，也不改变写法配置。
          console.error('[ai] 读取文风卡失败（忽略冲突检查）:', styleErr.message);
        }
        // 本章任务书写了目标字数：按同一套派生规则重算篇幅，
        // 只作用于这一轮，不改作品的写法配置。
        if (task && task.targetWords) {
          writingConfigValue = { ...writingConfigValue, chapterWords: task.targetWords };
        }
        shapeProfile = resolveShapeProfile(writingConfigValue);
        if (Number.isFinite(styleDialogueTarget)) {
          shapeProfile = Object.freeze({ ...shapeProfile, styleDialogueTarget });
        }
        if (targetWordsPlan) {
          const fromOutline = targetWordsPlan.source === 'outline';
          const reason = fromOutline
            ? `大纲写了 ${targetWordsPlan.outlineChapters} 章，全书目标 ${targetWordsPlan.targetWords} 字，单章按 ${targetWordsPlan.chapterWords} 字分配。`
            : `全书目标 ${targetWordsPlan.targetWords} 字，按每章约 ${targetWordsPlan.defaultChapterWords} 字估 ${targetWordsPlan.plannedChapters} 章，单章定为 ${targetWordsPlan.chapterWords} 字。`;
          await decisions.record({
            userId: req.userId,
            workId,
            chapterId: chapterId || '',
            stage: 'plan',
            actor: 'planner',
            step: 'chapter_words_plan',
            basis: {
              targetWords: targetWordsPlan.targetWords,
              outlineChapters: targetWordsPlan.outlineChapters,
              defaultChapterWords: targetWordsPlan.defaultChapterWords,
              source: targetWordsPlan.source,
              policyMode: policyMode.mode(),
            },
            decision: {
              chapterWords: targetWordsPlan.chapterWords,
              plannedChapters: targetWordsPlan.plannedChapters,
              changed: targetWordsPlan.changed === true,
            },
            reason,
            model: role && role.model ? role.model : (aiConfig.getConfig().deepseek?.model || ''),
            thinking: 'disabled',
            dedupeKey: `plan:${workId}:${chapterId || ''}:${targetWordsPlan.chapterWords}:${targetWordsPlan.plannedChapters}`,
          });
        }
        if (writingDecision.source === 'planner') {
          await decisions.record({
            userId: req.userId,
            workId,
            chapterId: chapterId || '',
            stage: 'plan',
            actor: 'planner',
            step: 'writing_policy',
            basis: {
              genre: writingRow ? writingRow.genre : '',
              targetWords: writingRow ? writingRow.target_words : 0,
              source: targetWordsPlan ? targetWordsPlan.source : 'custom',
            },
            decision: {
              chapterWords: writingDecision.config.chapterWords,
              paragraphMean: writingDecision.config.paragraphMean,
              dialogueRatioMin: writingDecision.config.dialogueRatioMin,
              dialogueRatioMax: writingDecision.config.dialogueRatioMax,
              sceneTarget: writingDecision.sceneTarget,
            },
            reason: writingDecision.reason,
            model: 'rule-based',
            thinking: 'disabled',
            dedupeKey:
              `writing:${workId}:${chapterId || ''}:` +
              `${writingDecision.config.chapterWords}:${writingDecision.config.dialogueRatioMin}:` +
              `${writingDecision.config.dialogueRatioMax}:${writingDecision.sceneTarget}`,
          });
        }
        // 非空但不是合法对象：配置被写坏了。与「从未配置」（空串，回落默认）区分开，
        // 只记日志，不拦这一轮。
        if (
          typeof rawWritingConfig === 'string' &&
          rawWritingConfig.trim() !== '' &&
          !writingConfig.parseWorkConfig(rawWritingConfig).customized
        ) {
          console.error('[ai] 写法配置非法（已回落默认形态标准）:', String(rawWritingConfig).slice(0, 80));
        }
      } catch (err) {
        shapeProfile = DEFAULT_SHAPE_PROFILE;
        console.error('[ai] 读取写法配置失败（已回落默认形态标准）:', err.message);
      }
    }

    // ---- 节拍规划（写手起稿前） ----
    //
    // 只对「写手 + 具体章节」生效：其它角色（审稿、资料）不需要节拍表，
    // 没有章节的闲聊也没法规划。
    //
    // 规划失败一律降级直写：它只是增强，不能因为规划挂了就让整轮失败。
    const planningEnabled = roleKey === 'writer' && Boolean(chapterId);
    let beatPlan = null;
    let planDegraded = '';
    // 非空表示本轮直接复用了已落库的拍表：不跑 brief、不跑规划模型调用。
    let reusedPlan = null;
    let brief = null;
    let briefCoverageResult = null;
    // 计划评审结果：动笔前的五个维度判定（规则层 + 模型层）。
    // 非空且 pass=false 时本轮不开写，转成暂停点交给作者。
    let planReviewResult = null;
    // 评审触发的自动重排次数（与 brief 缺口的重排分开计数）。
    let planReviewReplans = 0;
    // 本轮是否复用已落库的拍表：评审失败时要用它决定「重排」还是「停」。
    let reusedPlanRowId = '';
    // 写手 → 资料员：本章取到的具名素材与调用记账。
    let research = null;
    let researchCalls = 0;
    let researchSkipReason = '';
    // 动笔前的史实查证：只产出待确认锚点，不进本轮写作上下文。
    let historyVerifyResult = null;
    let historyVerifySkipReason = '';
    let backgroundFactRows = [];
    // 人物卡里的姓名/别名：分段起稿的前情账本要用它区分「在场人物」与道具。
    let planCharacterNames = [];
    // HP12 暂停点：本轮要么停下来等作者选（pausePlan），要么带着已选的约束写（chosenOption）。
    let pausePlan = null;
    let chosenOption = null;
    // 本轮用的拍表 id（中断续跑要按它取回同一份计划；也是进度行的来源标记）。
    let generationPlanId = '';
    // 中断续跑读到的那一行进度；null 表示这一轮是普通一轮。
    let resumeState = null;

    if (resumeGeneration && chapterId) {
      try {
        resumeState = await generationProgress.load(chapterId);
      } catch (err) {
        console.error('[ai] 读取中断进度失败（按普通一轮处理）:', errorText(err));
      }
      // 没有进度行（已交付/已丢弃/从没写过）：如实说一句，然后当普通一轮。
      // 不能静默当成续跑——那样写手会从第一拍开始，和作者点「继续」的预期不符。
      if (!resumeState || !resumeState.completedBeats.length) {
        resumeState = null;
        send({ type: 'notice', content: '这一章没有可接着写的进度，已按普通一轮开始。' });
      }
    }

    if (planningEnabled) {
      send({ type: 'agent_thinking', label: '正在规划本章节拍' });
      const planStartedAt = Date.now();
      try {
        // 规划用同一份上下文快照，但不注入整章正文：
        // 把原文再塞一遍，模型会把改写任务当成"润色"，而不是重新编排。
        const planContext = await assembleContext({
          workId,
          chapterId,
          roleKey,
          scope,
          retrieval,
          memoryRefs: memoryResult.refs,
          blocks,
          userId: req.userId,
          includeChapterBody: false,
        });

        // ---- 规划模式与实体接地 ----
        //
        // 有本章大纲时，节拍表服从大纲自己的场景与因果；没有大纲时由 AI
        // 起草事件链，并在开写前作为「AI 拟的」方案交给作者过目、修改。
        // 两种模式都不套范文六类功能与固定篇幅配比。无论哪种模式，都把
        // 「可用实体」交给规划器；有大纲时还做硬校验：拍里出现的人名/物名/
        // 道具必须在资料里有出处。
        //
        // 材料读取与模式判定收在 services/agent/planGrounding.js：这里只取结果，
        // 不在本文件里改上下文、发事件或落库。
        const {
          planGround,
          planCharacterNames: groundedNames,
          planMode,
          pipelineEnabled,
          allowedBeatTypes,
          previousMainType,
        } = await buildPlanGrounding({
          workId,
          chapterId,
          userId: req.userId,
          message,
          plotCards: plotCardRows,
        });
        planCharacterNames = groundedNames;

        // ---- 复用已落库的拍表（HP11）----
        //
        // 同一章的大纲与正文都没变时，直接采用上一次的拍表与 brief，
        // 省掉 brief + 规划 + 重排的全部模型调用。指纹对不上（正文或大纲
        // 改过）就当作过期，照常重排；旧行保留在库里，便于排查。
        try {
          const reusable = await planStore.loadReusablePlan({ workId, chapterId });
          // 上次评审没过、作者也没放行的计划不再复用：作者这一轮往往是来补充
          // 材料的，复用旧计划等于把他的补充挡在规划之外，评审只会再用同样的
          // 理由停一次。按新指令重新规划，评审也会按新计划重跑。
          const reusableReview = reusable && reusable.plan ? reusable.plan.planReview : null;
          const reviewBlocksReuse = Boolean(
            reusableReview && reusableReview.pass === false && reusableReview.accepted !== true
          );
          if (reviewBlocksReuse) {
            console.log(
              JSON.stringify({
                event: 'ai_plan_reuse_blocked',
                traceId,
                userId: req.userId,
                chapterId,
                reason: 'plan_review_failed',
                blocks: reusableReview.stats ? reusableReview.stats.blocks : 0,
              })
            );
          }
          if (reusable && reusable.plan && !reviewBlocksReuse) {
            reusedPlan = reusable.plan;
            beatPlan = reusable.plan;
            brief = reusable.brief || null;
            reusedPlanRowId = (reusable.row && reusable.row.id) || '';
            planDegraded = 'reused';
            send({ type: 'agent_thinking', label: '复用本章已有节拍表' });

            // 暂停点的对账：库里这一行是什么状态，决定本轮停还是写。
            //   awaiting_choice → 再停一次（作者回来还没选，不替他做主）
            //   confirmed + chosen → 带着「本节拍已定」约束写
            //   confirmed 无 chosen → 作者放行过，按原计划写
            //
            // 暂停点是模板能力：关掉 template 的作品不读这一行状态，
            // 与 P.3.2「写入侧同样先读 works.template，未启用直接 return」一致。
            if (pipelineEnabled) {
              const row = reusable.row || {};
              const options = planStore.parseOptions(row.options);
              const pause = planStore.pausePointOf(reusable.plan);
              if (row.status === 'awaiting_choice') {
                if (pause || options.length) {
                  pausePlan = {
                    planId: row.id,
                    beatId: pause ? pause.beatId : '',
                    goal: pause ? pause.goal : '',
                    options: options.length ? options : pause.options,
                  };
                }
              } else if (row.chosen) {
                chosenOption = options.find((item) => item.id === String(row.chosen)) || null;
              }
            }
          } else if (reusable && reusable.stale) {
            console.log(
              JSON.stringify({
                event: 'ai_plan_stale',
                traceId,
                userId: req.userId,
                chapterId,
                reason: reusable.reason,
              })
            );
          }
        } catch (err) {
          console.error('[ai] 读取已落库拍表失败，按重新规划处理:', err.message);
        }

        // ---- 分场 brief（先于节拍规划）----
        //
        // 粗提纲只能排进提纲里已有的东西：没写「交弓/托付」，规划器就排不出。
        // 这里先把「本章必须发生的动作」补成分场级清单，再交给规划器硬覆盖。
        // 失败一律回落到无 brief 的旧链路，不因为多一步而拖挂整轮。
        let briefSystemPrompt = '';
        // 背景事实要在「复用拍表」的恢复轮次里也加载：HP14 的暂停点正好落在
        // 规划后，恢复时若跳过这条查询，mustReveal 会误判成「尚未入库」，
        // 第二章起的背景自检等于没跑。
        backgroundFactRows = await all(
          `SELECT * FROM story_facts
           WHERE work_id = ? AND fact_type = 'background'
           ORDER BY created_at ASC, id ASC`,
          [workId]
        ).catch(() => []);
        if (!reusedPlan) {
          briefSystemPrompt = planContext.messages[0].content;
          // 任务书放在 brief 之前：brief 与规划器都要按作者的直接要求排，
          // 不能让模型自己从大纲里猜「这一章要发生什么」。
          if (taskBlock) {
            briefSystemPrompt = `${briefSystemPrompt}\n\n---\n\n${taskBlock}`;
          }
          try {
          const missingMaterials = await all(
            `SELECT title FROM materials
             WHERE user_id = ? AND (work_id = ? OR work_id IS NULL OR work_id = '')
               AND status != 'retracted' AND confidence = 'missing'
             ORDER BY created_at DESC, id DESC LIMIT 10`,
            [req.userId, workId]
          ).catch(() => []);

          if (missingMaterials.length) {
            briefSystemPrompt +=
              `\n\n---\n\n## 本章素材缺口（confidence=missing，只能作为背景线索，不得当作有出处的事实引用）\n` +
              missingMaterials.map((row) => `- ${row.title}`).join('\n');
          }

          if (backgroundFactRows.length) {
            briefSystemPrompt +=
              `\n\n---\n\n## 已入库的主角背景事实（本章按拍交代；更早章节已交代过的不再重复）\n` +
              backgroundFactRows.map((row) => `- ${row.content}`).join('\n');
          }

          send({ type: 'agent_thinking', label: '正在整理本章必须发生的动作' });
          const briefOut = await planBrief.generatePlanBrief({
            provider,
            systemPrompt: briefSystemPrompt,
            instruction: String(message),
            options: {
              temperature: role?.temperature,
              model: role?.model && name === 'deepseek' ? role.model : undefined,
              thinking: role?.thinking === null || role?.thinking === undefined
                ? undefined
                : (role.thinking ? 'enabled' : 'disabled'),
              signal: AbortSignal.any([roundSignal, AbortSignal.timeout(BRIEF_TIMEOUT_MS)]),
            },
          });

          // 背景事实是确定性 mustReveal：模型没给、漏给，也不能从 brief 里漏掉。
          brief = backgroundFacts.mergeIntoBrief(briefOut.brief, backgroundFactRows);

          // 托付关系是确定性 mustPresent(handover)：人物卡/设定里登记过寄养、托付、
          // 拜师、代养，告别拍就必须让托付人本人在场并留下一句可引用的话。
          try {
            const [characterCards, settingRows] = await Promise.all([
              all(
                `SELECT name, role, identity, relations FROM characters
                 WHERE work_id = ? ORDER BY created_at ASC, id ASC`,
                [workId]
              ),
              all(
                `SELECT name, category, content FROM settings
                 WHERE work_id = ? ORDER BY created_at ASC, id ASC`,
                [workId]
              ),
            ]);
            brief = planBrief.mergeHandoverIntoBrief(brief, {
              characters: characterCards,
              settings: settingRows,
            });
            // 全章不变项：人物卡/设定/背景事实里能确定的数值先落地，
            // 模型给的寄养起始年龄留作 inferred 补充，避免同一事实前后两个数。
            brief = planBrief.mergeInvariants(
              brief,
              planBrief.deriveInvariants({
                characters: characterCards,
                settings: settingRows,
                facts: backgroundFactRows,
              })
            );
            // 对手兜底：模型标了 none，但输入里写了传车/父命/官威这类外部压力时，
            // 从输入里取一个写进 brief；确实没有才保留 none 并说明缺什么素材。
            brief = planBrief.mergeDerivedOpponent(brief, {
              instruction: String(message),
              settings: settingRows,
              facts: backgroundFactRows,
            });
          } catch (err) {
            console.error('[ai] 托付关系并入 brief 失败，沿用原 brief:', err.message);
          }

          if (brief && brief.items.length) {
            briefSystemPrompt = `${briefSystemPrompt}\n\n---\n\n${planBrief.formatPlanBrief(brief)}`;
          }
          // brief 已经原样拼进规划提示词，里面的器物/动作就是规划器的给定输入。
          // 接地语料必须同步包含它，否则规划器照着 brief 写出的实体反而被判「无出处」。
          planGround.brief = brief;

          // ---- 写手 → 资料员：开写前取材 ----
          //
          // 写手先问这一章缺哪些具名东西（配角、地名/官署、制度词、道具），
          // 资料员只从已有材料里取，每条带出处；找不到就明说没有。
          // 预算：每章最多 1 次资料员模型调用，请求由 brief 机械生成（不占调用）；
          // 复用拍表、没有大纲、本章已取过素材都不再调用。
          if (brief && brief.items.length && !roundSignal.aborted) {
            const researchStartedAt = Date.now();
            try {
              const cached = await researchPull.loadCachedResearch({
                userId: req.userId,
                workId,
                chapterId,
              });
              const gate = researchPull.researchGate({
                planningEnabled: planningEnabled && RESEARCH_PULL_ENABLED,
                reusedPlan: false,
                planMode,
                brief,
                cachedForChapter: cached.forChapter,
              });

              if (!gate.run && gate.reason !== 'cached_chapter') {
                researchSkipReason = gate.reason;
              } else {
                const request = researchPull.buildResearchRequest({
                  brief,
                  outline: planGround.outline,
                  cached: cached.all,
                });

                let outcome = null;
                let reason = '';
                let usage = null;

                if (gate.run) {
                  researchCalls = 1;
                  send({ type: 'tool_start', tool: 'researcher', label: '资料员：本章素材' });
                  send({ type: 'agent_thinking', label: '资料员正在核对本章素材出处' });
                  const reply = await researchPull.generateResearchReply({
                    provider,
                    systemPrompt: planContext.messages[0].content,
                    request,
                    options: {
                      temperature: 0.3,
                      model: role?.model && name === 'deepseek' ? role.model : undefined,
                      thinking: 'disabled',
                      signal: AbortSignal.any([
                        roundSignal,
                        AbortSignal.timeout(RESEARCH_TIMEOUT_MS),
                      ]),
                    },
                  });
                  reason = reply.reason || '';
                  usage = reply.usage || null;
                  if (reply.parsed) {
                    outcome = researchPull.validateResearchReply(reply.parsed, {
                      corpus: groundCorpus(planGround),
                      cachedNames: cached.all.map((item) => item.name),
                    });
                  }
                } else {
                  // 同一章重跑：直接复用上次落库的条目，0 次模型调用。
                  outcome = { items: cached.forChapter, rejected: [], missing: [] };
                }

                const freshItems = outcome ? outcome.items : [];
                const freshNames = new Set(freshItems.map((item) => item.name));
                research = {
                  request,
                  items: freshItems,
                  // 往章取过、本章没重新列出的条目继续复用，避免每章重问同一批。
                  reusable: gate.reason === 'cached_chapter'
                    ? []
                    : cached.all
                        .filter((item) => !freshNames.has(item.name))
                        .slice(0, 8),
                  missing: outcome ? outcome.missing : [],
                  rejected: outcome ? outcome.rejected : [],
                  calls: researchCalls,
                  cached: gate.reason === 'cached_chapter',
                  reason: outcome ? reason : (reason || 'no_result'),
                  durationMs: Date.now() - researchStartedAt,
                  usage,
                };

                // 本章重跑直接命中的缓存已经在库里，不再重复写。
                if (outcome && outcome.items.length && !research.cached) {
                  research.saved = await researchPull.persistResearchItems({
                    userId: req.userId,
                    workId,
                    chapterId,
                    items: outcome.items,
                  });
                }
                // 新取到的与往章可复用的都交给规划器/写手；
                // 只有「没有」没有可用名字时不必占提示词。
                if (research.items.length || research.reusable.length) {
                  const block = researchPull.researchWriterBlock(research);
                  if (block) briefSystemPrompt += `\n\n---\n\n${block}`;
                }

                research.toolEntry = researchPull.researchToolEntry(research);
                if (research.toolEntry) send({ type: 'tool_done', ...research.toolEntry });

                console.log(
                  JSON.stringify({
                    event: 'ai_research',
                    traceId,
                    userId: req.userId,
                    role: roleKey,
                    chapterId,
                    ...researchPull.researchSummary(research),
                  })
                );
              }
            } catch (err) {
              console.error('[ai] 资料员取材失败，按已有材料写作:', err.message);
              researchSkipReason = 'error';
            }
          }

          console.log(
            JSON.stringify({
              event: 'ai_brief',
              traceId,
              userId: req.userId,
              role: roleKey,
              ok: Boolean(brief),
              reason: brief ? '' : (briefOut.reason || 'empty'),
              items: brief ? brief.items.length : 0,
              hard: brief ? brief.items.filter((item) => !item.inferred).length : 0,
              errors: (briefOut.errors || []).slice(0, 6),
              usage: briefOut.usage || null,
            })
          );
        } catch (err) {
          console.error('分场 brief 失败，沿用无 brief 链路：', err.message);
        }
        }

        // ---- 动笔前的史实查证 ----
        //
        // 历史类作品、或作者这一轮明确要求核实史实时才跑；其余整段跳过。
        // 放在复用拍表的分支之外：作者临时起意要核实史实时，即使这一轮
        // 复用已有拍表也要查。
        // 产出只落成「待确认」锚点：作者确认之前，写作上下文一个字都不会变。
        // 默认不联网；只有作者明确说联网/上网查才检索外部资料。
        if (!roundSignal.aborted) {
          const verifyStartedAt = Date.now();
          try {
            const workRow = await get(
              'SELECT genre, template, synopsis, outline FROM works WHERE id = ? AND user_id = ?',
              [workId, req.userId]
            );
            const gate = historyVerify.verifyGate({
              work: workRow || {},
              chapterOutline: planGround.outline,
              message,
            });

            if (!gate.run) {
              historyVerifySkipReason = gate.reason;
            } else {
              send({ type: 'tool_start', tool: 'history_verify', label: '史实查证' });
              send({
                type: 'agent_thinking',
                label: gate.online ? '正在联网核对本章史实' : '正在列出本章需要核实的史实',
              });

              let retrieved = [];
              let onlineReason = '';
              if (gate.online) {
                const query = historyVerify.buildSearchQuery({
                  chapterOutline: planGround.outline,
                  missing: research ? research.missing : [],
                });
                if (query) {
                  const web = await webSearch.search(query, {
                    oriQuestion: String(message || ''),
                    count: 4,
                  });
                  if (web.ok) retrieved = web.items;
                  else onlineReason = web.reason || '联网检索不可用';
                }
              }

              let existingAnchors = [];
              try {
                existingAnchors = await all(
                  'SELECT subject, claim FROM work_anchors WHERE work_id = ?',
                  [workId]
                );
              } catch (err) {
                console.error('[ai] 查证读取已有锚点失败（按无重复处理）:', err.message);
              }

              const prompt = historyVerify.buildVerifyPrompt({
                chapterOutline: planGround.outline,
                retrieved,
                existing: existingAnchors,
              });
              const reply = await historyVerify.generateVerifyReply({
                provider,
                prompt,
                options: {
                  temperature: 0.2,
                  model: role?.model && name === 'deepseek' ? role.model : undefined,
                  thinking: 'disabled',
                  signal: AbortSignal.any([
                    roundSignal,
                    AbortSignal.timeout(historyVerify.VERIFY_TIMEOUT_MS),
                  ]),
                },
              });

              const claims = reply.parsed ? historyVerify.parseVerifyReply(reply.parsed) : [];
              const anchors = historyVerify.gradeClaims({ claims, retrieved });
              const persisted = await historyVerify.persistPendingAnchors({
                workId,
                anchors,
              });

              historyVerifyResult = {
                run: true,
                reason: reply.reason || '',
                online: gate.online,
                onlineReason,
                calls: 1,
                durationMs: Date.now() - verifyStartedAt,
                created: persisted.created,
                skipped: persisted.skipped,
                anchors,
                usage: reply.usage || null,
              };

              const entry = historyVerify.verifyToolEntry(historyVerifyResult);
              if (entry) send({ type: 'tool_done', ...entry });

              console.log(
                JSON.stringify({
                  event: 'ai_research_verify',
                  traceId,
                  userId: req.userId,
                  role: roleKey,
                  chapterId,
                  ...historyVerify.verifySummary(historyVerifyResult),
                })
              );
            }
          } catch (err) {
            // 查证只是增强：挂了不挡写作，也不改本轮上下文。
            console.error('[ai] 史实查证失败（已跳过）:', err.message);
            historyVerifySkipReason = 'error';
          }
        }

        const makePlanOptions = () => ({
          temperature: role?.temperature,
          model: role?.model && name === 'deepseek' ? role.model : undefined,
          thinking: role?.thinking === null || role?.thinking === undefined
            ? undefined
            : (role.thinking ? 'enabled' : 'disabled'),
          // 45s 硬顶；取消信号一路沿用，作者断开时规划立刻停。
          signal: AbortSignal.any([roundSignal, AbortSignal.timeout(PLAN_TIMEOUT_MS)]),
        });

        let planOut;
        if (reusedPlan) {
          planOut = { plan: reusedPlan, raw: '', errors: [], reason: 'reused', usage: null };
        } else {
          planOut = await generateBeatPlan({
            provider,
            systemPrompt: briefSystemPrompt,
            instruction: String(message),
            options: makePlanOptions(),
            planMode,
            ground: planGround,
            allowedTypes: allowedBeatTypes,
            previousMainType,
            profile: shapeProfile,
          });
        }

        const planMs = Date.now() - planStartedAt;
        if (planOut.plan) {
          beatPlan = planOut.plan;
          // 复用旧拍表时，事件链保持不变，但篇幅/段数/对白目标要按作者
          // 当前的写法配置重新折算；新规划的表这一步是幂等的。
          beatPlan = reconcilePlanTargets(beatPlan, shapeProfile);
          const planNotes = [];
          // 大纲模式下把 brief 的核心 loss 固定到 B1，避免第 1 组被写成
          // 上山准备/收猎物/政治议论，核心选择却没有落点。
          if (planMode === 'outline' && brief) {
            const forced = planBrief.forceOpeningLoss(beatPlan, brief);
            if (forced) planNotes.push(`opening_loss_forced:${forced.id}`);
          }
          if (!reusedPlan && beatPlan.salvaged) {
            // R4：结构校验失败时按「最接近合法」的版本交付，但必须记账缺什么。
            planNotes.push(
              `plan_salvaged:${(planOut.errors || []).slice(0, 3).join('；') || '结构不合格'}`
            );
          }

          // 一次算清所有规划缺口：brief 硬项、开场压力。
          // 没有「功能拍缺哪一类」这回事了——事件链按本章自己的因果排，
          // 不再要求凑齐某篇范文的六类功能。
          const evaluatePlanGaps = (plan) => {
            const coverage = brief ? planBrief.briefCoverage(brief, plan) : null;
            // 开场压力检查只在有分场清单时适用；它认第一拍，不再要求
            // function=opening 这个固定标签。
            const opp = brief ? planBrief.openingOpponentCoverage(brief, plan) : null;
            const oppMissing = opp && opp.status === 'missing' ? opp : null;
            const score =
              (oppMissing ? 3 : 0) +
              (coverage ? coverage.missing.length : 0);
            return { coverage, oppMissing, score };
          };

          let gap = evaluatePlanGaps(beatPlan);
          let best = { plan: beatPlan, gap };
          let replans = 0;

          // brief 硬项缺失：只重排一次。开场压力单独留给第二次，
          // 避免一次重排把已经合格的拍全部推翻。
          const briefMissing = gap.coverage
            ? gap.coverage.missing.filter((item) => item.slot !== 'opening')
            : [];
          if (!reusedPlan && briefMissing.length && replans < 2 && !roundSignal.aborted) {
            const parts = [
              planBrief.buildReplanInstruction(
                planBrief.partitionCoverage(beatPlan, { missing: briefMissing })
              ),
            ];
            send({ type: 'agent_thinking', label: '正在按分场清单补齐事件链' });
            const replanOut = await generateBeatPlan({
              provider,
              systemPrompt: briefSystemPrompt,
              instruction: `${String(message)}\n\n${parts.join('\n\n')}`,
              options: makePlanOptions(),
              planMode,
              ground: planGround,
              allowedTypes: allowedBeatTypes,
              previousMainType,
              profile: shapeProfile,
            }).catch((err) => {
              console.error('按功能拍/brief 重排失败，保留第一版节拍表：', err.message);
              return { plan: null, errors: [] };
            });
            if (replanOut.plan) {
              replans += 1;
              const nextGap = evaluatePlanGaps(replanOut.plan);
              if (nextGap.score < best.gap.score) best = { plan: replanOut.plan, gap: nextGap };
              beatPlan = best.plan;
              gap = best.gap;
            }
          }

          // R2：对手没落进开场拍时，只重排开场一次，其余拍要求原样保留。
          // 有大纲时不套 opening 功能拍，这条重排不适用。
          if (!reusedPlan && planMode !== 'outline' && gap.oppMissing && replans < 2 && !roundSignal.aborted) {
            send({ type: 'agent_thinking', label: '正在把外部对手落进开场拍' });
            const replanOut = await generateBeatPlan({
              provider,
              systemPrompt: briefSystemPrompt,
              instruction:
                `${String(message)}\n\n` +
                planBrief.buildOpeningReplanInstruction({
                  opponents: gap.oppMissing.opponents,
                  openingBeatId: gap.oppMissing.openingBeatId,
                }),
              options: makePlanOptions(),
              planMode,
              ground: planGround,
              allowedTypes: allowedBeatTypes,
              previousMainType,
              profile: shapeProfile,
            }).catch((err) => {
              console.error('开场对手重排失败，保留当前节拍表：', err.message);
              return { plan: null, errors: [] };
            });
            if (replanOut.plan) {
              replans += 1;
              const nextGap = evaluatePlanGaps(replanOut.plan);
              // 只接受缺口更少的版本：修对手把其余事件改坏的，不要。
              if (nextGap.score < best.gap.score) best = { plan: replanOut.plan, gap: nextGap };
              beatPlan = best.plan;
              gap = best.gap;
            }
          }

          // 两次重排用完仍有缺口：按最接近合法的版本交付，缺口写进 plan_degraded。
          beatPlan = best.plan;
          gap = best.gap;

          // brief 落位：重排之后的拍表可能把托付留在章末钩子里，按 slot 做一次
          // 确定性落位（只改目标拍的目标文案，不新增人物、不改写手提示词）。
          // 收成闭包是因为评审触发重排后还要再跑一次同一套落位与覆盖核对。
          const applyBriefPlacement = (plan) => {
            if (!brief) return { plan, coverage: null };
            const placed = planBrief.placeHandoverInPlan(plan, evaluatePlanGaps(plan).coverage);
            const coverage = planBrief.briefCoverage(brief, placed.plan);
            // 交付拍号写回 brief：写手指令和重复自检都要具体到第几拍。
            brief.handoverBeat = planBrief.handoverBeatId(brief, placed.plan);
            return { plan: placed.plan, coverage };
          };

          const placement = applyBriefPlacement(beatPlan);
          beatPlan = placement.plan;
          briefCoverageResult = placement.coverage;
          gap = evaluatePlanGaps(beatPlan);

          // ---- 动笔前的计划评审 ----
          //
          // 正文还没写：这一章有没有真正的冲突、选择有没有代价、动机成不成立、
          // 信息释放有没有节奏、章末钩子是否具体。规则层本地判（0 次调用），
          // 语义层走模型；提示词独立于写手，只给它计划与人物卡/设定/上一章摘要。
          //
          // 不通过不硬写：
          //   1. 新规划的计划先自动重排一次，按评审问题改；只接受阻断更少的版本；
          //   2. 仍不通过就停下来，计划落成 draft，发 plan_ready 让作者改事件链、
          //      补充材料，或明确「已知风险仍按这版写」；
          //   3. 复用旧拍表时，已通过（或作者已放行）的不重复评审；没审过或
          //      上次没过且作者没放行的才重审。
          if (!roundSignal.aborted && process.env.PLAN_REVIEW !== 'off') {
            const previousReview = beatPlan && beatPlan.planReview;
            const needReview = reusedPlan
              ? !previousReview ||
                (previousReview.pass === false && previousReview.accepted !== true)
              : true;

            if (needReview) {
              const reviewContext = planReview.pickContext(planContext.messages[0].content);
              const runReview = (plan) =>
                planReview.reviewPlan({
                  provider,
                  plan,
                  brief,
                  context: reviewContext,
                  options: {
                    temperature: 0.2,
                    model: role?.model && name === 'deepseek' ? role.model : undefined,
                    thinking: 'disabled',
                    signal: AbortSignal.any([
                      roundSignal,
                      AbortSignal.timeout(PLAN_REVIEW_TIMEOUT_MS),
                    ]),
                  },
                });

              send({
                type: 'agent_thinking',
                label: '正在评审本章计划（主旨/主角/目标/冲突升级/代价/动机/节奏/钩子）',
              });
              planReviewResult = await runReview(beatPlan).catch((err) => {
                console.error('[ai] 计划评审失败（按规则层结论继续）:', err.message);
                return null;
              });

              if (planReviewResult) {
                const budgetLeft = ROUND_BUDGET_MS - (Date.now() - startedAt);
                if (
                  !planReviewResult.pass &&
                  !reusedPlan &&
                  planReviewReplans < PLAN_REVIEW_REPLAN_LIMIT &&
                  budgetLeft > PLAN_REVIEW_REPLAN_RESERVE_MS &&
                  !roundSignal.aborted
                ) {
                  send({ type: 'agent_thinking', label: '计划评审未过，正在按问题重排一次' });
                  const replanOut = await generateBeatPlan({
                    provider,
                    systemPrompt: briefSystemPrompt,
                    instruction:
                      `${String(message)}\n\n` +
                      planReview.buildReplanInstruction(planReviewResult),
                    options: makePlanOptions(),
                    planMode,
                    ground: planGround,
                    allowedTypes: allowedBeatTypes,
                    previousMainType,
                    profile: shapeProfile,
                  }).catch((err) => {
                    console.error('按计划评审重排失败，保留当前节拍表：', err.message);
                    return { plan: null, errors: [] };
                  });

                  if (replanOut.plan) {
                    planReviewReplans += 1;
                    let nextPlan = reconcilePlanTargets(replanOut.plan, shapeProfile);
                    if (planMode === 'outline' && brief) {
                      planBrief.forceOpeningLoss(nextPlan, brief);
                    }
                    const nextPlacement = applyBriefPlacement(nextPlan);
                    nextPlan = nextPlacement.plan;
                    const nextReview = await runReview(nextPlan).catch(() => null);
                    // 只接受阻断更少的版本：重排把已经合格的情节一起改坏的，不要。
                    if (nextReview && nextReview.stats.blocks < planReviewResult.stats.blocks) {
                      beatPlan = nextPlan;
                      briefCoverageResult = nextPlacement.coverage;
                      gap = evaluatePlanGaps(beatPlan);
                      planReviewResult = nextReview;
                      // 旧的 salvaged 标记属于上一版拍表，换成新版本的。
                      for (let i = planNotes.length - 1; i >= 0; i -= 1) {
                        if (planNotes[i].startsWith('plan_salvaged:')) planNotes.splice(i, 1);
                      }
                      if (nextPlan.salvaged) {
                        planNotes.push(
                          `plan_salvaged:${
                            (replanOut.errors || []).slice(0, 3).join('；') || '结构不合格'
                          }`
                        );
                      }
                    }
                  }
                }

                // 评审结论随计划走：复用同一份计划时不必再花一次模型调用。
                beatPlan.planReview = planReviewResult;
                // 复用轮次不改写整行（避免刷新时间戳），但审过的结论要落回去，
                // 否则下一轮会为同一份没变过的计划再审一次。
                if (reusedPlan && reusedPlanRowId && planReviewResult.pass) {
                  try {
                    await planStore.savePlanReview({
                      planId: reusedPlanRowId,
                      review: planReviewResult,
                    });
                  } catch (err) {
                    console.error('[ai] 计划评审结论落库失败（不影响本轮写作）:', err.message);
                  }
                }
                console.log(
                  JSON.stringify({
                    event: 'ai_plan_review',
                    traceId,
                    userId: req.userId,
                    role: roleKey,
                    chapterId,
                    pass: planReviewResult.pass,
                    blocks: planReviewResult.stats.blocks,
                    warns: planReviewResult.stats.warns,
                    model: planReviewResult.stats.model,
                    replans: planReviewReplans,
                    findings: planReviewResult.findings
                      .slice(0, 8)
                      .map((finding) => `${finding.dimension}${finding.beatId ? `@${finding.beatId}` : ''}`),
                  })
                );
                send({
                  type: 'plan_review',
                  chapterId,
                  pass: planReviewResult.pass,
                  summary: planReviewResult.summary,
                  findings: planReviewResult.findings.slice(0, 12),
                  stats: planReviewResult.stats,
                  replans: planReviewReplans,
                });
              }
            }
          }

          const degradedParts = planNotes.slice();
          // 无大纲兜底时，把「资料里找不到出处」的实体记成警告；有大纲时
          // 无出处实体会在规划阶段被拒绝，不会走到这里。
          if (Array.isArray(beatPlan.groundingWarnings) && beatPlan.groundingWarnings.length) {
            degradedParts.push(
              `ungrounded:${beatPlan.groundingWarnings.slice(0, 5).join('、')}`
            );
          }
          if (gap.oppMissing) {
            const who = gap.oppMissing.opponents.map((item) => item.text).join('；');
            degradedParts.push(
              `opponent:unplaced:${who || '对手未登记'}/${gap.oppMissing.openingBeatId || '开场拍'}`
            );
          }
          // 悬念没有落位就没有自检目标：0 条 MW 与「MW 归不到拍」都要写明，
          // 不能只留 0 条违规让读者以为检查过且干净。
          const withholdNote = planBrief.withholdDegradedNote(briefCoverageResult);
          if (withholdNote) degradedParts.push(withholdNote);
          if (briefCoverageResult && briefCoverageResult.missing.length) {
            degradedParts.push(
              `brief_missing:${briefCoverageResult.missing
                .slice(0, 3)
                .map((item) => {
                  const parts = Array.isArray(item.missingParts) && item.missingParts.length
                    ? `/${item.missingParts.join('、')}`
                    : '';
                  return item.slot
                    ? `${item.kind}/${item.slot}${parts}/${item.text}`
                    : `${item.kind}/${item.text}`;
                })
                .join('|')}`
            );
          }
          // 计划评审的结论进 plan_degraded：通过但带提醒与未通过都要能复盘。
          if (planReviewResult) {
            if (!planReviewResult.pass) {
              degradedParts.push(
                `plan_review_failed:${planReviewResult.findings
                  .filter((finding) => finding.severity === 'block')
                  .slice(0, 4)
                  .map((finding) => `${finding.dimension}${finding.beatId ? `@${finding.beatId}` : ''}`)
                  .join('、')}`
              );
            } else if (planReviewResult.stats.warns) {
              degradedParts.push(`plan_review_warn:${planReviewResult.stats.warns}`);
            }
            if (planReviewResult.stats.model === 'failed') {
              degradedParts.push('plan_review_model:failed');
            }
          }
          planDegraded = [reusedPlan ? 'reused' : '', degradedParts.join('|')]
            .filter(Boolean)
            .join('|');

          // 写前缺拍提示：只在规划轮发一次，走临时 notice，不进会话历史。
          // 缺项不能只写日志——作者看不到，写手也不会补。
          if (!reusedPlan && briefCoverageResult && briefCoverageResult.missing.length) {
            send({
              type: 'notice',
              content: planBrief.briefMissingNotice(briefCoverageResult.missing),
            });
          }

          // 落库最终采用的拍表与 brief。放在重排与 brief 落位之后，
          // 存的是写手真正会看到的那一版；复用轮次不重写，避免无谓刷新时间戳。
          //
          // 有暂停点时状态写 awaiting_choice 并把选项一起存下来：
          // 断流、关页面后靠这一行恢复，不重新规划、也不替作者选。
          //
          // 计划评审没过时状态写 draft：这一版还不能拿去写，但必须留档，
          // 作者要在「本章事件链」里看到它、改它。
          const freshPause = pipelineEnabled ? planStore.pausePointOf(beatPlan) : null;
          const reviewBlocked = Boolean(planReviewResult && !planReviewResult.pass);
          let effectivePlanId = reusedPlan ? reusedPlanRowId : '';
          if (!reusedPlan) {
            try {
              const savedPlanId = await planStore.saveChapterPlan({
                workId,
                chapterId,
                plan: beatPlan,
                brief,
                status: reviewBlocked ? 'draft' : freshPause ? 'awaiting_choice' : 'confirmed',
                options: freshPause ? freshPause.options : [],
              });
              effectivePlanId = savedPlanId;
              // 事件链已落库：编辑区顶部入口据此显示「AI 拟的，可改」。
              // 这只是一条同步信号，不替代正文 action，也不进会话历史。
              send({
                type: 'story_plan',
                planId: savedPlanId,
                chapterId,
                source: beatPlan.chainSource || planMode,
              });
              // 没有本章大纲时，必须让作者知道这版事件链是 AI 拟的、
              // 不是他自己的大纲，也不是某篇范文的固定套路。
              // 不额外停下等确认：写作页保持简单，作者想改随时能在
              // 章节「⋯ → 本章事件链」里改，再按改后的版本重写。
              if (!freshPause && !reviewBlocked && beatPlan.chainSource === 'draft') {
                send({
                  type: 'notice',
                  content:
                    '本章没有大纲，事件链由 AI 起草，不是固定套路。' +
                    '想调整先后顺序或每拍目标，可在章节「⋯ → 本章事件链」里修改；' +
                    '保存后重新生成，就会按你的版本写。',
                });
              }
              if (freshPause) {
                pausePlan = {
                  planId: savedPlanId,
                  beatId: freshPause.beatId,
                  goal: freshPause.goal,
                  options: freshPause.options,
                };
              }
            } catch (err) {
              // 落库失败就不停：暂停点依赖 planId 恢复，没有行就没法续。
              console.error('[ai] 拍表落库失败，本轮照常写作:', err.message);
            }
          }

          // 计划评审没过：不管有没有关键抉择暂停点，本轮都不开写。
          // 没有 planId 就没法恢复（保存失败），此时按「不写 + 说明」处理，
          // 不退回直写——那正是这道门禁要拦住的情况。
          // 中断续跑用的拍表 id：进度行按它记录，继续时才能确认读的是同一份计划。
          generationPlanId = effectivePlanId;
          if (reviewBlocked) {
            pausePlan = {
              planId: effectivePlanId,
              beatId: freshPause ? freshPause.beatId : '',
              goal: freshPause ? freshPause.goal : '',
              options: freshPause ? freshPause.options : [],
              review: planReviewResult,
            };
          }

          // 把「本章计划揭示的事实」真正接进知情边界。
          //
          // 初版上下文是在规划之前装配的，那时没有 beatPlan，边界只能按
          // 「未规划模式」限 1 条。规划成功后用同一份快照 + beatPlan 重建一次，
          // 规划命中的 facts 才会进入「本章允许揭示」。
          //
          // 重建失败只回落到初版（保守上限），绝不能因此丢掉已经成功的节拍表。
          try {
            const plannedContext = await assembleContext({ ...contextParams, beatPlan });
            chatMessages[0].content = plannedContext.messages[0].content;
            meta.knowledgeCount = plannedContext.meta.knowledgeCount;
            if (historyOmittedNote) chatMessages[0].content += historyOmittedNote;
          } catch (err) {
            console.error('[ai] 节拍表接入知情边界失败，沿用未规划边界:', err.message);
          }

          // 拼进写手请求：system 末尾、技能清单之前。
          chatMessages[0].content += `\n\n---\n\n${formatBeatPlan(beatPlan, shapeProfile)}`;
          // brief 放在节拍表之后：先给「必须发生什么」，再给「拆成哪几拍」。
          if (brief) {
            chatMessages[0].content += `\n\n---\n\n${planBrief.formatPlanBrief(brief)}`;
          }
          // 作者已在暂停点选定方向：放在最后，压过节拍表里的原计划。
          // 放行（chosen 为空）不追加任何东西，写手按原计划写。
          if (chosenOption) {
            chatMessages[0].content +=
              `\n\n---\n\n## 本节拍已定（作者选定，硬约束）\n` +
              `${chosenOption.label}；后果：${chosenOption.consequence}\n` +
              '这一拍按作者的选择写，不得改回其他选项，也不得把未选的选项写进正文。';
          }
        } else {
          planDegraded = planOut.reason || 'failed';
        }

        // 资料员取到的素材也交给写手：放在节拍表与 brief 之后，
        // 写手先知道「必须发生什么」，再知道「有哪些有出处的名字可用」。
        if (research) {
          const researchText = researchPull.researchWriterBlock(research);
          if (researchText) chatMessages[0].content += `\n\n---\n\n${researchText}`;
          // 取材失败要让复盘看得到；没有大纲/无 brief 属于正常跳过，不记降级。
          if (research.reason && research.reason !== 'aborted') {
            planDegraded = [planDegraded, `researcher:${research.reason}`]
              .filter(Boolean)
              .join('|');
          }
        }

        console.log(
          JSON.stringify({
            event: 'ai_plan',
            traceId,
            userId: req.userId,
            role: roleKey,
            ok: Boolean(beatPlan),
            reason: planDegraded,
            durationMs: planMs,
            beats: beatPlan ? beatPlan.beats.length : 0,
            paragraphs: beatPlan ? beatPlan.totalParagraphs : 0,
            briefOk: Boolean(brief),
            briefItems: brief ? brief.items.length : 0,
            briefOpponent: briefCoverageResult ? briefCoverageResult.opponent : 'absent',
            briefHandover: briefCoverageResult ? briefCoverageResult.handover : 'absent',
            briefMissing: briefCoverageResult ? briefCoverageResult.missing.map((x) => x.id) : [],
            plotCards: plotCardRows.length,
            pipeline: pipelineEnabled,
            reused: Boolean(reusedPlan),
            researchCalls,
            researchBudget: researchPull.MAX_CALLS_PER_CHAPTER,
            researchItems: research ? research.items.length : 0,
            researchRejected: research ? research.rejected.length : 0,
            researchMissing: research ? research.missing.length : 0,
            researchSkip: research ? research.reason : researchSkipReason,
            previousMainType,
            dangerBeats: beatPlan
              ? beatPlan.beats.filter((beat) => beat.type === DANGER_TYPE).map((beat) => beat.id)
              : [],
            errors: (planOut.errors || []).slice(0, 6),
            usage: planOut.usage || null,
          })
        );

        if (!beatPlan && !roundSignal.aborted) {
          // 作者要看得见"这一轮没有规划"：否则他只会觉得这次写得松散，
          // 却不知道是规划环节降级了。
          send({ type: 'notice', content: '本章节拍规划没有成功，这一轮按直写处理（未规划）。' });
        }

        // ---- 关键抉择暂停点（HP12）/ 计划评审未过 ----
        //
        // 有暂停点时本轮到此为止：不调用写手、不落助手消息。
        // 计划行已经按 awaiting_choice（或评审未过时 draft）落库，
        // 作者选完再发起同一轮写作，走的是计划复用（0 次规划调用）而不是整章重跑。
        if (pausePlan && !roundSignal.aborted) {
          send({
            type: 'plan_ready',
            planId: pausePlan.planId,
            chapterId,
            beatId: pausePlan.beatId,
            goal: pausePlan.goal,
            options: pausePlan.options,
            // 整份拍表一并给出：作者要「看一眼」的就是它。
            beats: (beatPlan && beatPlan.beats) || [],
            chapterGoal: (beatPlan && beatPlan.chapterGoal) || '',
            // 计划评审未过时一并给出结论：作者要知道停在哪、为什么停。
            ...(pausePlan.review ? { review: pausePlan.review } : {}),
          });
          send({
            type: 'done',
            conversationId: conversation.id,
            userMessageId: insertedUserMessageId || (reusedUserMessage && reusedUserMessage.id) || '',
            provider: name,
            stopReason: pausePlan.review ? 'plan_review_failed' : 'plan_paused',
            traceId,
          });
          console.log(
            JSON.stringify({
              event: 'ai_plan_paused',
              traceId,
              userId: req.userId,
              chapterId,
              planId: pausePlan.planId,
              beatId: pausePlan.beatId,
              options: pausePlan.options.length,
              reason: pausePlan.review ? 'plan_review_failed' : 'plan_paused',
              reviewBlocks: pausePlan.review ? pausePlan.review.stats.blocks : 0,
            })
          );
          return;
        }
      } catch (err) {
        // 规划出意外（含取消）都不该挡住写作。
        planDegraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
        console.error('节拍规划失败：', err.message);
      }
    }

    // ---- 本章任务书（作者填写） ----
    //
    // 放在拍表、brief 与暂停点约束之后：作者在这里写的要求最具体，
    // 冲突时以它为准。没有任务书时一个字符都不加，旧链路完全不变。
    if (taskBlock) {
      chatMessages[0].content += `\n\n---\n\n${taskBlock}`;
      console.log(
        JSON.stringify({
          event: 'ai_chapter_task',
          traceId,
          userId: req.userId,
          role: roleKey,
          chapterId,
          fields: Object.keys(task || {}).filter((key) => task[key]),
          targetWords: task ? task.targetWords : 0,
        })
      );
    }

    // ---- 范文编排锚点（作者授权后） ----
    //
    // 位置紧挨节拍表：先告诉模型「这一章要发生什么」，再给一段
    // 「好的编排长什么样」的参照。默认不注入；作者开启并确认后才会返回内容，
    // 撤回时内容已被清空，这里拿到的就是空串。
    if (planningEnabled) {
      const anchorBlock = await referenceAnchor.buildInjection(req.userId, workId);
      if (anchorBlock) {
        chatMessages[0].content += `\n\n---\n\n${anchorBlock}`;
        console.log(
          JSON.stringify({
            event: 'ai_anchor',
            traceId,
            userId: req.userId,
            role: roleKey,
            chars: Array.from(anchorBlock).length,
          })
        );
      }
    }

    // 本轮检索台账：webSearch 每查一次记一条，saveMaterials 据此判断
    // origin='web' 的素材有没有可核的来源。只活在这一次请求里。
    const searchLedger = [];

    const runChat = (messagesForRound = chatMessages, overrides = {}, hooks = {}) =>
      runAgentLoop({
        provider,
        messages: messagesForRound,
        options: {
          temperature: role?.temperature,
          // 角色模型只在 DeepSeek 下生效——别的 provider 用的是自己的模型名，
          // 硬套 DeepSeek 的模型名会直接报"模型不存在"。
          model: role?.model && name === 'deepseek' ? role.model : undefined,
          thinking: role?.thinking === null || role?.thinking === undefined
            ? undefined
            : (role.thinking ? 'enabled' : 'disabled'),
          // 写手预算：5000 字长章约 3500 tokens，思考还会额外占用同一份
          // max_tokens，10000 才能把正文完整写完。
          maxTokens: WRITER_MAX_TOKENS,
          // 取消/超时信号一路传到 provider：客户端断开时请求立刻停掉
          signal: roundSignal,
          // 重试时可以覆盖：关 JSON 模式 / 关思考，见下面的空回复重试
          ...overrides,
        },
        ctx: {
          userId: req.userId,
          workId: conversation.work_id,
          // 当前章节：技能要检查「这一章写得符不符合文风」时需要它。
          chapterId: chapterId || '',
          providerName: name,
          degraded,
          role: roleKey,
          signal: roundSignal,
          // 作者这一轮的原始问句，联网检索用它理解意图
          originalQuestion: String(message || ''),
          // 素材工具的检索台账（数组引用，技能往里追加）
          searchLedger,
        },
        onToken: (token) => {
          // 分段起稿时不往外推 token：各段的正文要等全部写完再拼成整章，
          // 中途先推出去的话，续写或分组重写会让作者看到一份前后矛盾的稿子。
          if (hooks.suppressTokens) return;
          fullText += token;
          send({ type: 'token', content: token });
        },
        onToolStart: ({ tool, label }) => {
          if (hooks.suppressTokens) return;
          send({ type: 'tool_start', tool, label });
        },
        onToolDone: ({ tool, result }) => {
          if (hooks.suppressTokens) return;
          // 工具调用的记账由 loop.js 负责，这里只负责把事件推给前端。
          // 两处都记一份的话，字段形状会慢慢分叉（失败项带不带 error、
          // 摘要里要不要带明细），改一处漏一处就是静默丢数据。
          send({
            type: 'tool_done',
            tool,
            label: result.label || tool,
            summary: result.summary || '',
            detail: result.detail || [],
            degraded: Boolean(result.degraded),
          });
        },
        onToolError: ({ tool, error }) => {
          if (hooks.suppressTokens) return;
          send({ type: 'tool_done', tool, label: tool, summary: '', detail: [], degraded: false, error });
        },
      });

    // 未分段时的单次上限：一次写太久会把整轮预算吃光，
    // 到点仍然中止并由上层保留已有结果。
    const writeSignal = () => AbortSignal.any([roundSignal, AbortSignal.timeout(WRITE_TIMEOUT_MS)]);
    // 分段起稿时每次调用各自计时：一组超时只丢这一组，不连坐整章。
    const segmentSignal = () =>
      AbortSignal.any([roundSignal, AbortSignal.timeout(SEGMENT_CALL_TIMEOUT_MS)]);

    let finalResult;
    let segmented = null;
    let segmentRun = null;
    let isEmptyReply = false;

    // ---- 中断续跑：只补没写完的拍 ----
    //
    // 上一次整章起稿在分段途中断开时，库里留着一行进度（已完成的拍 + 部分正文）。
    // 继续时以那份正文为前文，只对剩余拍分组起稿，不从头重写；
    // 拍都写完了就一组都不调，直接拿已有正文走后面的自检与交付。
    let draftPlan = beatPlan;
    let resumeBase = '';
    if (resumeState) {
      if (!beatPlan) {
        // 计划取不回来（被清掉或大纲改过）：这次做不到「只补剩余」，
        // 如实告诉作者，并按普通一轮重新规划，不偷偷改写成全章重跑。
        send({ type: 'notice', content: '上次的计划已失效，这一轮从规划重新开始。' });
        await generationProgress.clear(chapterId).catch(() => {});
        resumeState = null;
      } else {
        const doneBeats = new Set(resumeState.completedBeats);
        const remainingBeats = beatPlan.beats.filter((beat) => !doneBeats.has(beat.id));
        resumeBase = resumeState.partialText || '';
        draftPlan = { ...beatPlan, beats: remainingBeats };
        send({
          type: 'resume_state',
          chapterId,
          // 让作者看到「接着哪儿写」，而不是以为又从第一句开始了。
          totalBeats: beatPlan.beats.length,
          completedBeats: doneBeats.size,
          remainingBeats: remainingBeats.map((beat) => beat.id),
          partialChars: countWords(resumeBase),
        });
      }
    }

    if (planningEnabled && beatPlan) {
      // ---- 分段起稿 ----
      //
      // 每组一次模型调用。每组都带完整节拍表、已写正文尾部和
      // 本组段数/字数目标；只有最后一组允许收束并埋章末钩子。
      send({ type: 'agent_thinking', label: '正在按节拍分组起稿' });

      segmentRun = async ({ instruction }) => {
        const result = await runChat(
          [...chatMessages, { role: 'user', content: instruction }],
          { signal: segmentSignal() },
          { suppressTokens: true }
        );

        const segmentParsed = result.parsed;
        let content = '';
        // 扩写按逐拍返回（beats[].paragraphs），这里拼成正文供长度统计与落库。
        if (Array.isArray(segmentParsed?.beats)) {
          content = segmentParsed.beats
            .flatMap((beat) => (Array.isArray(beat?.paragraphs) ? beat.paragraphs : []))
            .map((paragraph) => String(paragraph || '').trim())
            .filter(Boolean)
            .join('\n\n');
        }
        if (!content && segmentParsed && typeof segmentParsed.content === 'string') {
          content = segmentParsed.content;
        } else if (!segmentParsed) {
          // 和单次起稿同一条回退规则：没按 JSON 返回时，原文就是正文。
          content = String(result.raw || '');
        }

        return {
          content: String(content || '').trim(),
          action: segmentParsed?.action,
          parsed: segmentParsed,
          finishReason: result.finishReason,
          usage: result.usage,
        };
      };

      const segmentStartedAt = Date.now();
      segmented = await segmentWriter.draftInSegments({
        plan: draftPlan,
        // 续跑时把上次已写的正文当作前文：拼接、尾段衔接、去重都按它来，
        // 这样「只补剩余」不会和已有正文接不上，也不会重复开头。
        existingBody: resumeBase,
        brief,
        // 前情账本用它识别人物；没有人物卡时退回空数组，账本仍会给出事件与道具。
        characters: planCharacterNames,
        profile: shapeProfile,
        runSegment: segmentRun,
        // 起稿只拿预算表里的 4 次：3 组初稿 + 最多 1 次续写。
        // 续写是最低优先级，剩余的 4 次留给重写与扩写。
        maxCalls: segmentWriter.SEGMENT_CALL_BUDGET.draft,
        log: (entry) => {
          console.log(
            JSON.stringify({
              event: 'ai_segment',
              traceId,
              userId: req.userId,
              role: roleKey,
              ...entry,
            })
          );
        },
        progress: ({ phase, index, total, beatIds }) => {
          const label =
            phase === 'continue'
              ? `第 ${index + 1}/${total} 组写短了，正在续写`
              : `正在写第 ${index + 1}/${total} 组（${beatIds.join('、')}）`;
          send({ type: 'agent_thinking', label });
        },
        // 每组定稿就把进度落库：断线/刷新时「已写到哪、写了什么」都在库里，
        // 不依赖客户端有没有收到 token。写库失败只记日志，不能挡住写作。
        onGroupDone: ({ index, total, beatIds, text: groupText }) => {
          if (!chapterId || !workId) return;
          const done = new Set(resumeState ? resumeState.completedBeats : []);
          beatIds.forEach((id) => done.add(id));
          const partialText = [resumeBase, groupText].filter(Boolean).join('\n\n');
          generationProgress
            .save({
              chapterId,
              workId,
              status: generationProgress.STATUS.RUNNING,
              planId: generationPlanId,
              completedBeats: [...done],
              totalBeats: beatPlan.beats.length,
              groupsDone: index + 1,
              groupsTotal: total,
              partialText,
            })
            .catch((err) => {
              console.error('[ai] 起稿进度落库失败（不影响写作）:', errorText(err));
            });
        },
      });

      console.log(
        JSON.stringify({
          event: 'ai_segment_done',
          traceId,
          userId: req.userId,
          role: roleKey,
          groups: segmented.groups.length,
          calls: segmented.callCount,
          continuations: segmented.continuations,
          degraded: segmented.degraded,
          paragraphs: segmentWriter.splitParagraphs(segmented.content).length,
          chars: countWords(segmented.content),
          // 起稿当场收段的记账：合并了多少次、哪几拍合不动。
          draftTrimmed: segmented.draftTrimmed || 0,
          draftOverflow: segmented.draftOverflow || [],
          // 前情账本注入次数与拼接后检出的连续性问题（重复描写 / 时间倒序）。
          ledgerGroups: segmented.ledgerGroups || 0,
          continuityIssues: segmented.continuityIssues || [],
          originalChars: segmented.originalChars,
          truncated: segmented.truncated,

          durationMs: Date.now() - segmentStartedAt,
          usage: segmented.usage,
        })
      );

      // 把分段结果包装成和单次起稿一样的形状，后面的自检、重写、落库
      // 全部走同一套逻辑，不再维护第二条分发路径。
      finalResult = {
        parsed: {
          action: segmented.action,
          content: segmented.content,
          reason: `分段起稿（${segmented.groups.length} 组 / ${segmented.callCount} 次调用）`,
          citations: [],
        },
        raw: '',
        reasoning: '',
        toolCalls: [],
        stopReason: 'final',
        finishReason: segmented.finishReason,
        usage: segmented.usage,
      };
    } else {
      finalResult = await runChat(chatMessages, { signal: writeSignal() });

      // 空回复重试一次。
      //
      // DeepSeek 的 JSON 模式偶尔会给出一次完全空白的完成：finish_reason 是 stop、
      // 用量照常计费，正文一个字都没有。也可能是流在第一个正文 token 之前就被掐断。
      // 这两种情况重发一次通常就好了；让作者自己反复点重试，等于把服务端的不稳定
      // 转嫁给他。只在「一个字都没上屏」时重试——已经推给前端的 token 不能重来。
      isEmptyReply =
        !String(finalResult.raw || '').trim() &&
        !finalResult.parsed &&
        !fullText.trim();

      if (isEmptyReply) {
        console.log(
          JSON.stringify({
            event: 'ai_empty',
            traceId,
            userId: req.userId,
            provider: name,
            role: roleKey,
            finishReason: finalResult.finishReason || '',
            usage: finalResult.usage,
          })
        );

        // 重试时压掉较老的历史，并在最后一条消息后补一句提醒。
        //
        // 复现实验（同一段对话、同样的提问）：
        //   完整历史 + JSON 模式 → 稳定返回两三千个空格和换行，一个字正文都没有；
        //   只留最近几轮      → 正常返回 JSON。
        // 所以原样重发没有意义，必须换掉"让模型退化成空白"的那个条件。
        const retryMessages = (() => {
          const hasSystem = chatMessages[0] && chatMessages[0].role === 'system';
          const system = hasSystem ? [chatMessages[0]] : [];
          const rest = hasSystem ? chatMessages.slice(1) : [...chatMessages];
          const recent = rest.slice(-RETRY_HISTORY_KEEP);
          const last = recent[recent.length - 1];
          if (last) {
            recent[recent.length - 1] = {
              ...last,
              content:
                String(last.content || '') +
                '\n\n（上一次没有返回任何内容。这一次不要输出 JSON，直接用纯文本写出完整正文，不要解释。）',
            };
          }
          return [...system, ...recent];
        })();

        finalResult = await runChat(retryMessages, {
          // 关键：换掉"让模型退化成空白"的条件，而不是原样重发。
          // 实测长历史 + response_format=json_object 会稳定返回几千个空格；
          // 第二次关掉 JSON 模式，模型按纯文本输出，正文才拿得回来。
          jsonOutput: false,
          // 思考同样会吃 token 预算，重试时关掉，把预算留给正文。
          ...(role?.thinking ? { thinking: 'disabled' } : {}),
          signal: writeSignal(),
        });
      }
    }

    // 结构化运行记录：一次对话一行，方便排查"为什么慢 / 为什么停"。
    // 只记元信息，不落对话正文。
    console.log(
      JSON.stringify({
        event: 'ai_chat',
        traceId,
        userId: req.userId,
        provider: name,
        role: roleKey,
        durationMs: Date.now() - startedAt,
        stopReason: finalResult.stopReason,
        finishReason: finalResult.finishReason || '',
        retried: isEmptyReply,
        segmented: Boolean(segmented),
        segmentCalls: segmented ? segmented.callCount : 0,
        rawLength: String(finalResult.raw || '').length,
        reasoningLength: String(finalResult.reasoning || '').length,
        tools: finalResult.toolCalls.map((t) => t.tool),
        usage: finalResult.usage,
      })
    );

    const rawText = finalResult.raw || fullText;
    const parsed = finalResult.parsed;

    /**
     * 把一轮模型结果转成可下发的 payload。
     *
     * 抽成函数是因为缺拍重写后要用同一套规则重新算一遍：
     * 解析失败回退原文、正文为空时用 reason 顶上——两条路必须一致，
     * 否则重写稿可能绕过回退逻辑，变成空气泡。
     */
    const buildPayload = (result, raw) => {
      const p = normalizeAction({ ...(result.parsed || {}), skills: result.toolCalls });

      // 模型没给 JSON 时，把原文当正文下发。
      //
      // 不能丢：这段文本是作者唯一能拿回的东西。标成 append 并带上
      // parseFailed，前端才会给出「应用到正文」按钮；reason 说明这是
      // 格式失败后的原文回退，避免作者以为模型正常完成了改写。
      if (!result.parsed && String(raw || '').trim()) {
        p.action = 'append';
        p.content = String(raw).trim();
        p.reason = '模型没有按约定格式返回，已把原始文本当作正文；确认无误后点「应用到正文」。';
        p.parseFailed = true;
      }

      // 模型给了 JSON，但正文是空的（常见于 action='none' 的空回复）。
      // 它至少给了理由——把理由当正文显示，总好过让作者对着一片空白。
      if (!p.content.trim() && p.reason.trim()) {
        p.action = 'comment';
        p.content = p.reason.trim();
      }

      return p;
    };

    let payload = buildPayload(finalResult, rawText);

    // ---- 节拍覆盖自检 ----
    //
    // 只在「规划成功 + 真的产出了正文」时跑：
    //   - comment/none 是讨论，不是正文，自检没有意义；
    //   - parseFailed 的原文回退可能只是半段文本，按节拍判会误报；
    //   - 被截断的正文没有自检价值（缺的一定缺）。
    //
    // 自检失败/超时一律交付当前稿，不让作者为一轮「检查」再等一次失败。
    let beatCheck = null;
    let beatCheckError = '';
    let wordSharesReport = null;
    let beatRewrite = false;
    let beatRewriteFailed = false;
    // 因形态问题被 85% 守卫回滚的重写组：交付门禁据此决定阻断还是放行。
    let rewriteReverts = [];

    const isProse = ['replace', 'append', 'insert'].includes(payload.action) && !payload.parseFailed;

    if (beatPlan && isProse && payload.content.trim()) {
      if (finalResult.finishReason === 'length') {
        beatCheckError = 'truncated';
      } else {
        const elapsed = Date.now() - startedAt;
        // 自检本身要跑得完才值得发起；装不下就按「未自检」交付。
        if (ROUND_BUDGET_MS - elapsed < CHECK_TIMEOUT_MS) {
          beatCheckError = 'time_budget';
        } else {
          send({ type: 'agent_thinking', label: '正在检查节拍覆盖' });
          const checkStartedAt = Date.now();
          const checkOut = await checkBeatCoverage({
            provider,
            plan: beatPlan,
            body: payload.content,
            options: {
              signal: AbortSignal.any([roundSignal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
            },
          });
          const checkMs = Date.now() - checkStartedAt;
          beatCheck = checkOut.coverage;
          beatCheckError = beatCheck ? '' : (checkOut.reason || 'failed');

          console.log(
            JSON.stringify({
              event: 'ai_beat_check',
              traceId,
              userId: req.userId,
              ok: Boolean(beatCheck),
              reason: beatCheckError,
              durationMs: checkMs,
              planned: beatPlan.beats.length,
              covered: beatCheck ? beatCheck.covered.length : 0,
              missing: beatCheck ? beatCheck.missing : [],
              weak: beatCheck ? beatCheck.weak.map((w) => w.id) : [],
              hookPresent: beatCheck ? beatCheck.hookPresent : null,
              chapterGoalMet: beatCheck ? beatCheck.chapterGoalMet : null,
              handoverDuplicated: beatCheck ? (beatCheck.handoverDuplicated || []) : [],
              rewrote: false,
              usage: checkOut.usage || null,
            })
          );
        }
      }
    }

    // ---- 背景事实自检（主角首次出场章）----
    //
    // 背景事实（年龄/籍贯/寄养原因）不在正文里，写手不会凭空写。
    // 首次出场章逐项核对；缺项触发一次重写，仍缺只打徽标，不拦交付。
    let revealCheck = { applicable: false, total: 0, covered: 0, missing: [], protagonist: null };

    const loadRevealCheck = async (body) => {
      if (!beatPlan || !isProse || !String(body || '').trim()) return revealCheck;
      try {
        const chapterRow = await get(
          'SELECT seq, outline FROM chapters WHERE id = ? AND work_id = ?',
          [chapterId, workId]
        );
        if (!chapterRow) return revealCheck;
        const characterRows = await all(
          'SELECT name, aliases, role FROM characters WHERE work_id = ? ORDER BY created_at ASC, id ASC',
          [workId]
        );
        const prior = await all(
          'SELECT content FROM chapters WHERE work_id = ? AND seq < ? ORDER BY seq ASC',
          [workId, chapterRow.seq]
        );
        revealCheck = backgroundFacts.mustRevealForChapter({
          facts: backgroundFactRows,
          characters: characterRows,
          chapterText: `${chapterRow.outline || ''}\n${String(message)}`,
          body,
          // 按拍释放：有节拍表与 brief 时，每条背景事实只在 revealAt 之后才允许说；
          // 更早出现即判「底牌提前释放」，交给下面的重写删掉。
          plan: beatPlan,
          brief,
        });
      } catch (err) {
        console.error('背景事实自检失败：', err.message);
      }
      return revealCheck;
    };

    await loadRevealCheck(payload.content);
    // 拼接后的连续性检查：重复描写与时间倒序。只点名问题组，交给下面的重写。
    if (segmented) {
      segmented.continuityIssues = segmentWriter.detectContinuityIssues({ groups: segmented.groups });
      console.log(
        JSON.stringify({
          event: 'ai_segment_continuity',
          traceId,
          userId: req.userId,
          issues: segmented.continuityIssues.map((issue) => ({
            group: issue.group + 1,
            beatIds: issue.beatIds,
            kind: issue.kind,
            against: issue.against + 1,
          })),
        })
      );
    }
    if (beatCheck && segmented) beatCheck.continuityIssues = segmented.continuityIssues;
    // 全章连续性检测（HP14 修复二）：组边界只能看到后一组的前两段，同一组内部
    // 整场戏重演、时间倒回去都报不出来。这里按整章扫描：重复对白、整段重演、
    // 时间词单调性、人物/地点/动作三元组。阻断项进下面的重写，重写后仍在的
    // 由交付前门禁拒绝落库。
    let chapterContinuity = beatPlan && isProse
      ? segmentWriter.detectChapterContinuityIssues({
          plan: beatPlan,
          body: payload.content,
          characters: planCharacterNames,
        })
      : { issues: [], blocking: [], warnings: [] };
    if (beatCheck) {
      beatCheck.chapterContinuityIssues = chapterContinuity.issues;
      beatCheck.chapterContinuityWarnings = chapterContinuity.warnings;
    }
    console.log(
      JSON.stringify({
        event: 'ai_chapter_continuity',
        traceId,
        userId: req.userId,
        issues: chapterContinuity.issues.map((issue) => ({
          kind: issue.kind,
          blocking: issue.blocking,
          beatIds: issue.beatIds,
          against: Number(issue.against) + 1,
          paragraph: Number(issue.paragraph) + 1,
        })),
      })
    );
    // 写后确定性审查集中在 draftAudit：交付记账、悬念、不变项、篇幅、形态。
    // 这里只把结果挂到 beatCheck 上，并算出后续重写要用的拍号。
    const audit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
    const handoverDup = audit.handover;
    if (beatCheck) beatCheck.handoverDuplicated = handoverDup.beatIds;
    // 交付记账：计划指定的拍必须等于正文实际交付所在拍，不一致不能静默。
    if (beatCheck) {
      const designated = brief && brief.handoverBeat
        ? String(brief.handoverBeat)
        : planBrief.handoverBeatId(brief, beatPlan);
      const actual = handoverDup.evidence.length ? handoverDup.evidence[0].id : '';
      // 对外交付拍号以正文实际交付为准；计划偏差另记 mismatch，不静默。
      beatCheck.handoverBeatId = actual || designated;
      beatCheck.handoverBeatMismatch = designated && actual && designated !== actual
        ? { designated, actual }
        : null;
    }
    let withholdCheck = audit.withhold;
    if (beatCheck) {
      beatCheck.mustWithholdViolations = withholdCheck.violations;
      // 没有映射目标≠检查通过：unmapped 必须显式带出，不能只给 0 条违规。
      beatCheck.mustWithholdUnmapped = withholdCheck.unmapped || [];
      beatCheck.mustWithholdPassed = withholdCheck.passed === true;
    }
    const withholdIds = withholdCheck.violations.map((v) => v.id);
    let invariantCheck = audit.invariant;
    const invariantConflicts = invariantCheck.violations;
    const invariantIds = invariantCheck.beatIds;
    if (beatCheck) beatCheck.invariantConflicts = invariantConflicts;
    if (beatPlan) {
      wordSharesReport = audit.wordShares;
      // R3：wordShares 永远给实值数组（每拍目标区间/实际/是否命中），
      // 即使功能拍没排齐也不留空；是否适用由 wordShareApplicable 单独标。
      if (beatCheck) {
        beatCheck.wordShares = wordSharesReport.beats;
        beatCheck.wordRoleShares = wordSharesReport.roleShares;
        beatCheck.wordShareApplicable = wordSharesReport.applicable;
        beatCheck.wordShareReason = wordSharesReport.reason || '';
        beatCheck.wordShareOutOfRange = wordSharesReport.outOfRange;
        beatCheck.wordShareMissing = wordSharesReport.shareMissing || [];
      }
    }
    let shapeCheck = audit.shape;
    const shapeDelivery = audit.shapeDelivery;
    const shapeIds = audit.shapeIds;
    if (beatCheck) {
      beatCheck.shapeViolations = shapeCheck.violations;
      beatCheck.shapeBeatIds = shapeCheck.beatIds;
      beatCheck.shapeDelivery = shapeDelivery;
      beatCheck.shapeMeasure = segmentWriter.SHAPE_MEASURE;
      beatCheck.paragraphCount = shapeCheck.totalParagraphs;
      beatCheck.avgParagraphChars = shapeCheck.avgChars;
      beatCheck.shapeQuality = shapeCheck.quality;
    }
    const revealAllMissing = revealCheck.applicable ? revealCheck.missing : [];
    // 「背景事实尚未入库」不是写手能补的：只报给作者（beatCheck + 徽标），
    // 不发起重写，否则等于逼写手编造年龄/籍贯。
    const revealMissing = revealAllMissing.filter((item) => !item.notIngested);
    // 底牌提前释放：某条背景信息出现在 revealAt 之前的拍，删掉解释、留到指定拍。
    const revealPremature = revealCheck.applicable ? (revealCheck.premature || []) : [];
    const revealTargetIds = [
      ...revealMissing.map((item) => item.revealBeat),
      ...revealPremature.map((item) => item.actualBeat),
    ].filter(Boolean);
    if (beatCheck) {
      beatCheck.mustRevealPremature = revealPremature;
      beatCheck.mustRevealMissing = revealAllMissing;
    }

    // 缺拍重写：最多一次。
    //
    // 重写失败、超时或客户已断开都不丢第一版——作者已经有一份能用的稿子，
    // 不能为了补两拍把它换成一句错误。
    //
    // 只有剩余预算装得下「一次重写 + 一次复核」才发起：否则重写跑到一半
    // 就会被整轮上限掐断，第一版也没了，等于双输。
    // 只有覆盖报告真的指出缺拍/weak 才进重写；全覆盖时不打 skip 日志，
    // 否则每一轮成功起稿都会多一条无意义的 ai_segment_rewrite_skip。
    // 连续性问题（重复描写 / 时间倒序）也进入同一轮重写：只点名问题组，
    // 与缺拍/形态问题共用 2 次重写配额与 85% 回滚记账。
    const chapterContinuityIds = chapterContinuity.blocking.flatMap((issue) => issue.beatIds || []);
    const continuityIds = segmented
      ? [
          ...new Set([
            ...(segmented.continuityIssues || []).flatMap((issue) => issue.beatIds || []),
            ...chapterContinuityIds,
          ]),
        ]
      : chapterContinuityIds;
    const segmentedMissingIds = beatCheck
      ? [
          ...beatCheck.missing,
          ...beatCheck.weak.map((w) => w.id),
          ...(beatCheck.handoverDuplicated || []),
          ...withholdIds,
          ...invariantIds,
          ...shapeIds,
          ...continuityIds,
          ...revealTargetIds,
        ]
      : [...withholdIds, ...invariantIds, ...shapeIds, ...revealTargetIds];
    if (
      segmented &&
      beatPlan &&
      beatCheck &&
      (segmentedMissingIds.length || revealMissing.length || revealPremature.length) &&
      !roundSignal.aborted
    ) {
      // 分段起稿的缺拍重写：只换掉缺拍所在的组，其他组原样保留。
      // 整章重来等于把已经合格的部分再洗一遍，调用次数也会立刻顶到上限。
      // 只为补背景事实时没有「缺拍组」，强制重写第一组并带上本组原有节拍。
      const factsOnly = !segmentedMissingIds.length && Boolean(revealMissing.length);
      const missingIds = segmentedMissingIds;
      const affected = factsOnly
        ? segmented.groups.slice(0, 1)
        : segmentWriter.groupsForIds(segmented.groups, missingIds);
      const remainingMs = ROUND_BUDGET_MS - (Date.now() - startedAt);
      const neededMs = affected.length * SEGMENT_CALL_TIMEOUT_MS + CHECK_TIMEOUT_MS;

      // 显式预算表：重写只能用自己的 2 次，且必须给扩写留住 2 次。
      // 旧逻辑让重写吃剩余预算，线上把最后的 2 次全用在形态重写上，
      // 扩写一次都没跑。这里按类别切死，剩余额度不再先到先得。
      const shortShotsBeforeRewrite = beatPlan && wordSharesReport
        ? segmentWriter.findShortShots(beatPlan, wordSharesReport, undefined, shapeProfile)
        : [];
      const expandReserve = shortShotsBeforeRewrite.length
        ? segmentWriter.SEGMENT_CALL_BUDGET.expand
        : 0;
      const rewriteMaxCalls = Math.min(
        segmentWriter.MAX_SEGMENT_CALLS - expandReserve,
        segmented.callCount + segmentWriter.SEGMENT_CALL_BUDGET.rewrite
      );

      if (!affected.length) {
        console.log(
          JSON.stringify({
            event: 'ai_segment_rewrite_skip',
            traceId,
            userId: req.userId,
            reason: 'no_group',
            missing: missingIds,
          })
        );
      } else if (remainingMs < neededMs) {
        console.log(
          JSON.stringify({
            event: 'ai_segment_rewrite_skip',
            traceId,
            userId: req.userId,
            reason: 'time_budget',
            groups: affected.map((g) => g.index + 1),
            remainingMs,
            neededMs,
          })
        );
      } else {
        send({
          type: 'agent_thinking',
          label: `正在重写缺少节拍的组：${affected.map((g) => g.index + 1).join('、')}`,
        });

        try {
          const rewriteStartedAt = Date.now();
          const rewrite = await segmentWriter.rewriteMissingGroups({
            plan: beatPlan,
            groups: segmented.groups,
            // 续跑时前面那段是上次已经写好的正文：重写只处理本次的组，
            // 不传 existingBody 会把已有正文从成品里丢掉。
            existingBody: resumeBase,
            coverage: beatCheck,
            brief,
            mustReveal: revealMissing.map((fact) =>
              fact.revealBeat
                ? `${fact.content}（最早 ${fact.revealBeat} 拍才允许说；之前禁止解释）`
                : fact.content
            ),
            mustRevealIds: revealMissing.map((fact) => fact.revealBeat).filter(Boolean),
            prematureReveal: revealPremature,
            mustWithholdIds: withholdIds,
            invariantConflicts,
            // 作者关掉形态检查时，形态违规不参与重写：
            // 缺拍、禁写、托付等其它驱动照旧，只有「形态」这一类被跳过。
            shapeViolations: shapeProfile.enabled ? shapeCheck.violations : [],
            // 形态类问题优先保住至少一组：比喻/短句所在组常排在缺拍与揭示组之后，
            // 不预留配额就永远轮不到（轮 1 比喻 2.37，上限 2.1）。
            priorityIds: shapeProfile.enabled ? shapeIds : [],
            profile: shapeProfile,
            continuityIssues: [
              ...(segmented.continuityIssues || []),
              ...(chapterContinuity.blocking || []),
            ],
            runSegment: segmentRun,
            maxCalls: rewriteMaxCalls,
            callCount: segmented.callCount,
            log: (entry) => {
              console.log(
                JSON.stringify({
                  event: 'ai_segment',
                  traceId,
                  userId: req.userId,
                  role: roleKey,
                  ...entry,
                })
              );
            },
            progress: ({ index, total, beatIds }) => {
              send({
                type: 'agent_thinking',
                label: `正在重写第 ${index + 1}/${total} 组（${beatIds.join('、')}）`,
              });
            },
          });

          if (rewrite.content.trim()) {
            payload.content = rewrite.content;
            finalResult.parsed.content = rewrite.content;
            finalResult.finishReason = rewrite.finishReason || finalResult.finishReason;
            finalResult.usage = segmentWriter.usageSum([
              ...segmented.calls,
              ...rewrite.calls,
            ]);

            segmented = {
              ...segmented,
              groups: rewrite.groups,
              calls: [...segmented.calls, ...rewrite.calls],
              callCount: rewrite.callCount,
              degraded: rewrite.degraded || segmented.degraded,
              // 预算归因：重写如果是因为配额/总上限停下，必须把类别带出去。
              budgetExhaustedBy: rewrite.budgetExhaustedBy || segmented.budgetExhaustedBy || '',
              skippedGroups: [
                ...(segmented.skippedGroups || []),
                ...(rewrite.skippedGroups || []),
              ],
              // 重写后重新跑一次连续性检查：仍存在就如实留在 beatCheck 里。
              continuityIssues: segmentWriter.detectContinuityIssues({ groups: rewrite.groups }),

              truncated: rewrite.truncated,
              originalChars: rewrite.originalChars,
              chars: rewrite.chars,
            };
            // 重写后复检全章：仍存在就如实留在 beatCheck 里，交付前再拦一次。
            chapterContinuity = beatPlan && isProse
              ? segmentWriter.detectChapterContinuityIssues({
                  plan: beatPlan,
                  body: payload.content,
                  characters: planCharacterNames,
                })
              : { issues: [], blocking: [], warnings: [] };
            if (beatCheck) {
              beatCheck.continuityIssues = segmented.continuityIssues;
              beatCheck.chapterContinuityIssues = chapterContinuity.issues;
              beatCheck.chapterContinuityWarnings = chapterContinuity.warnings;
            }

            beatRewrite = rewrite.rewroteGroups > 0;
            rewriteReverts = Array.isArray(rewrite.rewriteReverted) ? rewrite.rewriteReverted : [];
            if (rewrite.degraded || rewrite.failedGroups.length) beatRewriteFailed = true;

            console.log(
              JSON.stringify({
                event: 'ai_segment_rewrite',
                traceId,
                userId: req.userId,
                durationMs: Date.now() - rewriteStartedAt,
                groups: affected.map((g) => g.index + 1),
                rewroteGroups: rewrite.rewroteGroups,
                callCount: rewrite.callCount,
                degraded: rewrite.degraded,
                finishReason: rewrite.finishReason || '',
                contentLength: rewrite.content.length,
                rewriteAllocation: rewrite.rewriteAllocation || null,
                rewriteReverted: rewrite.rewriteReverted || [],
                groupDeltas: rewrite.groupDeltas || [],
                continuityIssues: segmented.continuityIssues || [],
                usage: segmentWriter.usageSum(rewrite.calls),
              })
            );

            // 重写后必须再判一次：只按旧报告交付，「仍缺哪几拍」就是猜的。
            const recheckStartedAt = Date.now();
            const recheckOut = await checkBeatCoverage({
              provider,
              plan: beatPlan,
              body: payload.content,
              options: {
                signal: AbortSignal.any([roundSignal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
              },
            });
            const recheckMs = Date.now() - recheckStartedAt;

            if (recheckOut.coverage) {
              beatCheck = recheckOut.coverage;
              beatCheckError = '';
              // 复检换了一个新对象：连续性与全章检测结果要挂回去，否则最终 payload 里丢掉。
              beatCheck.continuityIssues = segmented.continuityIssues || [];
              beatCheck.chapterContinuityIssues = chapterContinuity.issues;
              beatCheck.chapterContinuityWarnings = chapterContinuity.warnings;
            } else {
              beatCheckError = 'recheck';
            }
            await loadRevealCheck(payload.content);
            // 重写后按新正文重算：确定性检查统一走 draftAudit，各站只挂自己需要的字段。
            const recheckAudit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
            const recheckDup = recheckAudit.handover;
            if (beatCheck) beatCheck.handoverDuplicated = recheckDup.beatIds;
            if (beatCheck) {
              const designated = brief && brief.handoverBeat
                ? String(brief.handoverBeat)
                : planBrief.handoverBeatId(brief, beatPlan);
              const actual = recheckDup.evidence.length ? recheckDup.evidence[0].id : '';
              beatCheck.handoverBeatId = actual || designated;
              beatCheck.handoverBeatMismatch = designated && actual && designated !== actual
                ? { designated, actual }
                : null;
            }
            // 重写后再判一次：仍违规就交付当前稿，只打徽标，不无限重写。
            withholdCheck = recheckAudit.withhold;
            if (beatCheck) {
              beatCheck.mustWithholdViolations = withholdCheck.violations;
              // 没有映射目标≠检查通过：unmapped 必须显式带出，不能只给 0 条违规。
              beatCheck.mustWithholdUnmapped = withholdCheck.unmapped || [];
              beatCheck.mustWithholdPassed = withholdCheck.passed === true;
            }
            invariantCheck = recheckAudit.invariant;
            if (beatCheck) {
              beatCheck.invariantConflicts = invariantCheck.violations;
              const wordShares = recheckAudit.wordShares;
              wordSharesReport = wordShares;
              beatCheck.wordShares = wordShares.beats;
              beatCheck.wordRoleShares = wordShares.roleShares;
              beatCheck.wordShareApplicable = wordShares.applicable;
              beatCheck.wordShareReason = wordShares.reason || '';
              beatCheck.wordShareOutOfRange = wordShares.outOfRange;
              beatCheck.wordShareMissing = wordShares.shareMissing || [];
              shapeCheck = recheckAudit.shape;
              beatCheck.shapeViolations = shapeCheck.violations;
              beatCheck.shapeBeatIds = shapeCheck.beatIds;
              beatCheck.paragraphCount = shapeCheck.totalParagraphs;
              beatCheck.avgParagraphChars = shapeCheck.avgChars;
              beatCheck.shapeQuality = shapeCheck.quality;
              // 回滚的组必须显式带出（组/拍/前后字数/差值/原因），不能静默吃掉一次重写。
              // 回滚后正文就是原稿，下面的形态与禁写复检都按这份原稿重算——
              // 原有违规照旧报出，不因为「这次重写被回滚」就记成通过。
              if ((rewrite.rewriteReverted || []).length) {
                beatCheck.rewriteReverted = rewrite.rewriteReverted;
              }
              if ((rewrite.groupDeltas || []).length) {
                beatCheck.rewriteGroupDeltas = rewrite.groupDeltas;
              }
            }

            console.log(
              JSON.stringify({
                event: 'ai_beat_check',
                traceId,
                userId: req.userId,
                ok: Boolean(recheckOut.coverage),
                reason: recheckOut.reason || '',
                durationMs: recheckMs,
                planned: beatPlan.beats.length,
                missing: recheckOut.coverage ? recheckOut.coverage.missing : beatCheck.missing,
                weak: recheckOut.coverage ? recheckOut.coverage.weak.map((w) => w.id) : [],
                hookPresent: recheckOut.coverage ? recheckOut.coverage.hookPresent : null,
                chapterGoalMet: recheckOut.coverage ? recheckOut.coverage.chapterGoalMet : null,
                handoverDuplicated: beatCheck ? (beatCheck.handoverDuplicated || []) : [],
                handoverBeatMismatch: beatCheck ? beatCheck.handoverBeatMismatch : null,
                mustWithholdViolations: withholdCheck.violations.map((v) => v.id),
                mustWithholdUnmapped: withholdCheck.unmapped || [],
                mustWithholdPassed: withholdCheck.passed === true,
                invariantConflicts: invariantCheck.violations.map((v) => `${v.beatId}:${v.label}:${v.actual}`),
                continuityIssues: segmented.continuityIssues || [],
                wordShareOutOfRange: beatCheck ? beatCheck.wordShareOutOfRange : [],
                rewrote: true,
                usage: recheckOut.usage || null,
              })
            );
          } else {
            beatRewriteFailed = true;
          }
        } catch (err) {
          beatRewriteFailed = true;
          console.error('分段重写失败：', err.message);
        }
      }
    } else if (
      beatPlan &&
      beatCheck &&
      (beatCheck.missing.length ||
        (beatCheck.handoverDuplicated || []).length ||
        withholdIds.length ||
        invariantIds.length ||
        revealMissing.length) &&
      !roundSignal.aborted &&
      ROUND_BUDGET_MS - (Date.now() - startedAt) >= WRITE_TIMEOUT_MS + CHECK_TIMEOUT_MS
    ) {
      send({
        type: 'agent_thinking',
        label: `正在补写缺少的节拍：${beatCheck.missing.join('、') || revealMissing.map((x) => x.content).join('、')}`,
      });

      try {
        const rewriteStartedAt = Date.now();
        const rewriteInstruction = buildRewriteInstruction(
          beatPlan,
          beatCheck,
          revealMissing.map((fact) => fact.content),
          {
            handoverBeat: brief && brief.handoverBeat ? brief.handoverBeat : '',
            mustWithholdIds: withholdIds,
            invariantConflicts,
          }
        );
        const rewriteResult = await runChat(
          [
            ...chatMessages,
            { role: 'user', content: rewriteInstruction },
          ],
          { signal: writeSignal() }
        );
        const rewritePayload = buildPayload(rewriteResult, rewriteResult.raw || '');

        if (rewritePayload.content.trim()) {
          finalResult = rewriteResult;
          payload = rewritePayload;
          beatRewrite = true;

          console.log(
            JSON.stringify({
              event: 'ai_beat_rewrite',
              traceId,
              userId: req.userId,
              durationMs: Date.now() - rewriteStartedAt,
              finishReason: rewriteResult.finishReason || '',
              contentLength: payload.content.length,
              usage: rewriteResult.usage || null,
            })
          );

          // 重写后必须再判一次：不复判就只能按旧报告交付，
          // 「仍缺哪几拍」也就成了猜的。
          const recheckStartedAt = Date.now();
          const recheckOut = await checkBeatCoverage({
            provider,
            plan: beatPlan,
            body: payload.content,
            options: {
              signal: AbortSignal.any([roundSignal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
            },
          });
          const recheckMs = Date.now() - recheckStartedAt;

          if (recheckOut.coverage) {
            beatCheck = recheckOut.coverage;
            beatCheckError = '';
          } else {
            beatCheckError = 'recheck';
          }
          await loadRevealCheck(payload.content);
          const recheckAudit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
          const recheckDup = recheckAudit.handover;
          if (beatCheck) beatCheck.handoverDuplicated = recheckDup.beatIds;
          if (beatCheck) {
            const designated = brief && brief.handoverBeat
              ? String(brief.handoverBeat)
              : planBrief.handoverBeatId(brief, beatPlan);
            const actual = recheckDup.evidence.length ? recheckDup.evidence[0].id : '';
            beatCheck.handoverBeatId = actual || designated;
            beatCheck.handoverBeatMismatch = designated && actual && designated !== actual
              ? { designated, actual }
              : null;
          }
          withholdCheck = recheckAudit.withhold;
          if (beatCheck) {
            beatCheck.mustWithholdViolations = withholdCheck.violations;
            // 没有映射目标≠检查通过：unmapped 必须显式带出，不能只给 0 条违规。
            beatCheck.mustWithholdUnmapped = withholdCheck.unmapped || [];
            beatCheck.mustWithholdPassed = withholdCheck.passed === true;
          }
          invariantCheck = recheckAudit.invariant;
          if (beatCheck) {
            beatCheck.invariantConflicts = invariantCheck.violations;
            const wordShares = recheckAudit.wordShares;
            wordSharesReport = wordShares;
            beatCheck.wordShares = wordShares.beats;
            beatCheck.wordRoleShares = wordShares.roleShares;
            beatCheck.wordShareApplicable = wordShares.applicable;
            beatCheck.wordShareReason = wordShares.reason || '';
            beatCheck.wordShareOutOfRange = wordShares.outOfRange;
            beatCheck.wordShareMissing = wordShares.shareMissing || [];
            shapeCheck = recheckAudit.shape;
            beatCheck.shapeViolations = shapeCheck.violations;
            beatCheck.shapeBeatIds = shapeCheck.beatIds;
            beatCheck.paragraphCount = shapeCheck.totalParagraphs;
            beatCheck.avgParagraphChars = shapeCheck.avgChars;
            beatCheck.shapeQuality = shapeCheck.quality;
          }

          console.log(
            JSON.stringify({
              event: 'ai_beat_check',
              traceId,
              userId: req.userId,
              ok: Boolean(recheckOut.coverage),
              reason: recheckOut.reason || '',
              durationMs: recheckMs,
              planned: beatPlan.beats.length,
              missing: recheckOut.coverage ? recheckOut.coverage.missing : beatCheck.missing,
              weak: recheckOut.coverage ? recheckOut.coverage.weak.map((w) => w.id) : [],
              hookPresent: recheckOut.coverage ? recheckOut.coverage.hookPresent : null,
              chapterGoalMet: recheckOut.coverage ? recheckOut.coverage.chapterGoalMet : null,
              handoverDuplicated: beatCheck ? (beatCheck.handoverDuplicated || []) : [],
              handoverBeatMismatch: beatCheck ? beatCheck.handoverBeatMismatch : null,
              mustWithholdViolations: withholdCheck.violations.map((v) => v.id),
              mustWithholdUnmapped: withholdCheck.unmapped || [],
              mustWithholdPassed: withholdCheck.passed === true,
              invariantConflicts: invariantCheck.violations.map((v) => `${v.beatId}:${v.label}:${v.actual}`),
              wordShareOutOfRange: beatCheck ? beatCheck.wordShareOutOfRange : [],
              rewrote: true,
              usage: recheckOut.usage || null,
            })
          );
        }
      } catch (err) {
        // 重写失败就保留第一版。作者至少拿到了一稿，而不是一条报错。
        beatRewriteFailed = true;
        console.error('缺拍重写失败：', err.message);
      }
    }

    // ---- S2 篇幅扩写：组写完后按拍统计纯汉字，不足目标 85% 只扩写一次 ----
    let shotExpand = null;
    if (
      segmented
      && beatPlan
      && beatCheck
      && wordSharesReport
      && Array.isArray(wordSharesReport.beats)
      && wordSharesReport.beats.length
      && !roundSignal.aborted
    ) {
      // 目标必须是该拍的计划汉字数（targetChars），不是 wordShare 百分比：
      // B3 的 30 表示 30%，拿它乘 0.85 永远小于实际字数，扩写会判不触发。
      const shortShotRows = segmentWriter.findShortShots(
        beatPlan,
        wordSharesReport,
        undefined,
        shapeProfile
      );
      // 全章不足范文实测的 5047 个 countWords 时即使每拍都「刚好达标」也要真跑扩写：
      // 旧逻辑只按单拍 85% 触发，4735 字可以一拍都不扩，最后靠起稿定输赢。
      const chapterShotRows = segmentWriter.findChapterDeficitShots(
        beatPlan,
        wordSharesReport,
        shapeProfile.chapterWords,
        shapeProfile
      );
      const shotMap = new Map();
      for (const shot of [...shortShotRows, ...chapterShotRows]) shotMap.set(shot.id, shot);
      const shortShots = [...shotMap.values()];
      const affectedGroups = segmentWriter.groupsForIds(segmented.groups, shortShots.map((shot) => shot.id));
      const remainingMs = ROUND_BUDGET_MS - (Date.now() - startedAt);
      const cheapest = affectedGroups.length * SEGMENT_CALL_TIMEOUT_MS + CHECK_TIMEOUT_MS;

      if (shortShots.length && affectedGroups.length && remainingMs >= cheapest) {
        const chapterChars = Number(wordSharesReport.countTotal) || Number(wordSharesReport.total) || 0;
        send({
          type: 'agent_thinking',
          label:
            chapterChars < shapeProfile.chapterWords
              ? `全章 ${chapterChars} 字低于 ${shapeProfile.chapterWords}，正在扩写第 ${shortShots
                  .map((shot) => shot.id)
                  .join('、')} 拍`
              : `第 ${shortShots.map((shot) => shot.id).join('、')} 拍篇幅不足，正在扩写细节`,
        });
        try {
          const expandStartedAt = Date.now();
          const expandedBody = await segmentWriter.expandMissingBeats({
            plan: beatPlan,
            groups: segmented.groups,
            // 续跑时扩写也只补本次的组，已有正文要一起拼回去。
            existingBody: resumeBase,
            expandShots: shortShots,
            profile: shapeProfile,
            runSegment: segmentRun,
            // 扩写替换会移动拍区间：同一轮内按新正文重算一次，补上刚掉线的拍。
            measureShots: (content) => checkWordShares(beatPlan, content),
            maxCalls: segmentWriter.MAX_SEGMENT_CALLS,
            callCount: segmented.callCount,
            log: (entry) => {
              console.log(
                JSON.stringify({
                  event: 'ai_segment',
                  traceId,
                  userId: req.userId,
                  role: roleKey,
                  ...entry,
                })
              );
            },
            progress: ({ index, total, beatIds }) => {
              send({
                type: 'agent_thinking',
                label: `正在扩写第 ${index + 1}/${total} 组（${beatIds.join('、')}）`,
              });
            },
          });

          if (expandedBody.degraded) {
            // 扩写一次都没轮到时也要留痕，否则卡片只看到上一步的「到上限」。
            segmented = {
              ...segmented,
              degraded: expandedBody.degraded || segmented.degraded,
              budgetExhaustedBy:
                expandedBody.budgetExhaustedBy || segmented.budgetExhaustedBy || '',
              skippedGroups: [
                ...(segmented.skippedGroups || []),
                ...(expandedBody.skippedGroups || []),
              ],
            };
          }

          if (expandedBody.content.trim()) {
            payload.content = expandedBody.content;
            finalResult.parsed.content = expandedBody.content;
            finalResult.usage = segmentWriter.usageSum([...segmented.calls, ...expandedBody.calls]);
            segmented = {
              ...segmented,
              groups: expandedBody.groups,
              calls: [...segmented.calls, ...expandedBody.calls],
              callCount: expandedBody.callCount,
              // 预算归因：扩写被挡下时记明是扩写自己用尽了额度，
              // 不能沿用上一步的 degraded 让卡片误报成「分段起稿」。
              degraded: expandedBody.degraded || segmented.degraded,
              budgetExhaustedBy:
                expandedBody.budgetExhaustedBy || segmented.budgetExhaustedBy || '',
              truncated: expandedBody.truncated,
              chars: expandedBody.chars,
              originalChars: expandedBody.originalChars,
            };

            // 扩写只补细节，但段落形态/份额/悬念/不变量都要按新正文重算。
            const expandAudit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
            const sharesAfter = expandAudit.wordShares;
            wordSharesReport = sharesAfter;
            beatCheck.wordShares = sharesAfter.beats;
            beatCheck.wordRoleShares = sharesAfter.roleShares;
            beatCheck.wordShareApplicable = sharesAfter.applicable;
            beatCheck.wordShareReason = sharesAfter.reason || '';
            beatCheck.wordShareOutOfRange = sharesAfter.outOfRange;
            beatCheck.wordShareMissing = sharesAfter.shareMissing || [];
            shapeCheck = expandAudit.shape;
            beatCheck.shapeViolations = shapeCheck.violations;
            beatCheck.shapeBeatIds = shapeCheck.beatIds;
            beatCheck.paragraphCount = shapeCheck.totalParagraphs;
            beatCheck.avgParagraphChars = shapeCheck.avgChars;
            beatCheck.shapeQuality = shapeCheck.quality;
            withholdCheck = expandAudit.withhold;
            beatCheck.mustWithholdViolations = withholdCheck.violations;
            beatCheck.mustWithholdUnmapped = withholdCheck.unmapped || [];
            beatCheck.mustWithholdPassed = withholdCheck.passed === true;
            invariantCheck = expandAudit.invariant;
            beatCheck.invariantConflicts = invariantCheck.violations;
            const expandDup = expandAudit.handover;
            beatCheck.handoverDuplicated = expandDup.beatIds;
            beatCheck.handoverBeatId = (expandDup.evidence.length ? expandDup.evidence[0].id : '')
              || (brief && brief.handoverBeat ? String(brief.handoverBeat) : planBrief.handoverBeatId(brief, beatPlan));

            // 0 次调用不是「扩写过」：只改记账，不改正文，也不打 shotExpanded。
            shotExpand = expandedBody.calls.length
              ? {
                  groups: expandedBody.expanded,
                  supplement: expandedBody.supplement,
                  unconverged: expandedBody.unconverged,
                  rejected: expandedBody.expandRejected,
                  ineffective: expandedBody.expandIneffective || [],
                  before: shortShots,
                  after: segmentWriter
                    .shotCharStats(beatPlan, sharesAfter)
                    .filter((shot) =>
                      [...shortShots, ...(expandedBody.supplement || [])].some(
                        (item) => item.id === shot.id
                      )
                    ),
                }
              : null;

            console.log(
              JSON.stringify({
                event: 'ai_shot_expand',
                traceId,
                userId: req.userId,
                durationMs: Date.now() - expandStartedAt,
                shots: shortShots,
                expandedGroups: expandedBody.expanded,
                supplement: expandedBody.supplement,
                unconverged: expandedBody.unconverged,
                expandRejected: expandedBody.expandRejected,
                expandIneffective: expandedBody.expandIneffective || [],
                refundedCalls: expandedBody.refundedCalls || 0,
                microPatched: expandedBody.microPatched || [],
                contentLength: payload.content.length,
                degraded: expandedBody.degraded || '',
                finishReason: expandedBody.finishReason || '',
              })
            );
          }
        } catch (err) {
          if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
          console.error('篇幅扩写失败：', err.message);
        }
      }
    }

    // 扩写后仍不足 85% 的拍：交付，但必须把差距写进 beatCheck，不能静默。
    if (beatCheck && wordSharesReport && Array.isArray(wordSharesReport.beats) && wordSharesReport.beats.length) {
      const expandedIds = shotExpand
        ? [...shotExpand.before, ...(shotExpand.supplement || [])].map((shot) => shot.id)
        : [];
      beatCheck.underFilledShots = segmentWriter.underFilledShots(
        beatPlan,
        wordSharesReport,
        expandedIds,
        shapeProfile
      );
      beatCheck.shotExpanded = Boolean(shotExpand);
      beatCheck.chapterChars = Number(wordSharesReport.countTotal) || 0;
      beatCheck.chapterFloor = shapeProfile.chapterWords;
    }

    // 对白下限兜底：扩写只补叙述，会把对白占比进一步稀释。
    //
    // 轮 2 实测 7.85%（下限 14.4%）：形态判定确实触发过一次重写，但重写
    // 发生在扩写之前，扩写之后没有任何兜底，最终就按低对白交付了。
    // 这里在交付前按最终正文再判一次：仍有缺口且还有调用额度，就再补一轮，
    // 并把「补没补上」写进 ai_dialogue_gate 与 beatCheck，不能静默。
    if (segmented && beatPlan && beatCheck && shapeCheck && shapeProfile.enabled && !roundSignal.aborted) {
      const quality = shapeCheck.quality || {};
      const minRatio = Number((quality.limits || {}).dialogueRatioMin) || 0;
      const beforeRatio = Number(quality.dialogueRatio) || 0;
      let afterRatio = beforeRatio;
      let action = 'ok';
      let attempts = 0;
      let topUpCalls = 0;
      let topUpGroups = [];

      // 最多补两轮：一轮通常补不够（轮 2 差 6.5pp ≈ 360 字），
      // 但也不能无上限——每轮都是整组重写，最多两次后如实报缺口。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const lowRow = (shapeCheck.violations || []).find((row) => row.kind === 'dialogue_low') || null;
        if (!lowRow) break;
        const remainingCalls = segmentWriter.MAX_SEGMENT_CALLS - (segmented.callCount || 0);
        const remainingMs = ROUND_BUDGET_MS - (Date.now() - startedAt);
        if (remainingCalls <= 0 || remainingMs < SEGMENT_CALL_TIMEOUT_MS + CHECK_TIMEOUT_MS) {
          action = attempts ? 'partial_budget' : 'no_budget';
          break;
        }
        // 所有低于下限的拍一起补；只补最差一拍，全章比例回不来。
        const priorityIds = Array.isArray(lowRow.beatIds) && lowRow.beatIds.length
          ? lowRow.beatIds
          : [lowRow.beatId];
        action = 'rewrite';
        attempts += 1;
        try {
          send({
            type: 'agent_thinking',
            label: `对白占比 ${afterRatio}%（下限 ${minRatio}%），第 ${attempt + 1} 次补对白`,
          });
          const topUp = await segmentWriter.rewriteMissingGroups({
            plan: beatPlan,
            groups: segmented.groups,
            // 同上：续跑时补对白也不能把上次写好的那一段丢掉。
            existingBody: resumeBase,
            // 只补对白：把覆盖类问题清零，避免这次兜底又被缺拍/揭示占用配额。
            coverage: { ...beatCheck, missing: [], weak: [], handoverDuplicated: [] },
            shapeViolations: [lowRow],
            priorityIds,
            profile: shapeProfile,
            runSegment: segmentRun,
            maxCalls: segmentWriter.MAX_SEGMENT_CALLS,
            callCount: segmented.callCount,
            log: (entry) => {
              console.log(
                JSON.stringify({
                  event: 'ai_segment',
                  traceId,
                  userId: req.userId,
                  role: roleKey,
                  ...entry,
                })
              );
            },
            progress: ({ index, total, beatIds }) => {
              send({
                type: 'agent_thinking',
                label: `正在补对白（第 ${index + 1}/${total} 组：${beatIds.join('、')}）`,
              });
            },
          });
          topUpCalls += topUp.calls.length;
          rewriteReverts = rewriteReverts.concat(
            Array.isArray(topUp.rewriteReverted) ? topUp.rewriteReverted : []
          );
          topUpGroups = [...new Set([...topUpGroups, ...priorityIds])];
          if (!topUp.content.trim()) {
            action = 'rewrite_empty';
            break;
          }
          payload.content = topUp.content;
          finalResult.parsed.content = topUp.content;
          finalResult.usage = segmentWriter.usageSum([...segmented.calls, ...topUp.calls]);
          segmented = {
            ...segmented,
            groups: topUp.groups,
            calls: [...segmented.calls, ...topUp.calls],
            callCount: topUp.callCount,
            degraded: topUp.degraded || segmented.degraded,
            budgetExhaustedBy: topUp.budgetExhaustedBy || segmented.budgetExhaustedBy || '',
            skippedGroups: [...(segmented.skippedGroups || []), ...(topUp.skippedGroups || [])],
            truncated: topUp.truncated,
            originalChars: topUp.originalChars,
            chars: topUp.chars,
          };
          const topAudit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
          shapeCheck = topAudit.shape;
          beatCheck.shapeViolations = shapeCheck.violations;
          beatCheck.shapeBeatIds = shapeCheck.beatIds;
          beatCheck.paragraphCount = shapeCheck.totalParagraphs;
          beatCheck.avgParagraphChars = shapeCheck.avgChars;
          beatCheck.shapeQuality = shapeCheck.quality;
          afterRatio = Number((shapeCheck.quality || {}).dialogueRatio) || 0;
        } catch (err) {
          action = 'error';
          if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
          console.error('补对白重写失败：', err.message);
          break;
        }
      }

      const finalLow = (shapeCheck.violations || []).find((row) => row.kind === 'dialogue_low') || null;
      const met = !finalLow;
      const callsLeft = segmentWriter.MAX_SEGMENT_CALLS - (segmented.callCount || 0);
      beatCheck.dialogueGate = {
        before: beforeRatio,
        after: afterRatio,
        min: minRatio,
        met,
        action,
        attempts,
        calls: topUpCalls,
        groups: topUpGroups,
        remainingCalls: callsLeft,
      };
      beatCheck.dialogueShortfall = met
        ? null
        : {
            ratio: afterRatio,
            min: minRatio,
            deficitChars: Number(finalLow.deficitChars) || 0,
          };
      console.log(
        JSON.stringify({
          event: 'ai_dialogue_gate',
          traceId,
          userId: req.userId,
          before: beforeRatio,
          after: afterRatio,
          min: minRatio,
          met,
          action,
          attempts,
          calls: topUpCalls,
          groups: topUpGroups,
          remainingCalls: callsLeft,
        })
      );
    }

    // 编排结果必须以作者看得见的方式落地：reason 前挂一个徽标，
    // 前端不用改也能显示；日志里另有 ai_beat_check 供复盘。
    // 没有规划就没有「编排」可言，此时不能挂「未自检」——那会让作者
    // 以为检查跑过且失败了，而真相是这一轮根本没规划。
    const revealBadge = revealCheck.applicable
      ? backgroundFacts.mustRevealBadge(revealCheck.missing)
      : '';
    // background 与 mustWithhold 撞同一条信息时按 mustWithhold 优先：
    // 事实不进本章 mustReveal，但必须让作者在 beatCheck 里看见这条冲突。
    if (beatCheck && Array.isArray(revealCheck.withheld) && revealCheck.withheld.length) {
      beatCheck.backgroundWithheld = revealCheck.withheld;
    }
    if (revealCheck.applicable) {
      console.log(
        JSON.stringify({
          event: 'ai_must_reveal',
          traceId,
          userId: req.userId,
          protagonist: revealCheck.protagonist ? revealCheck.protagonist.name : '',
          total: revealCheck.total,
          covered: revealCheck.covered,
          missing: revealCheck.missing.map((item) => item.content),
          withheld: (revealCheck.withheld || []).map((item) => item.content),
          rewrote: beatRewrite,
        })
      );
    }

    // 悬念自检徽标：重写后仍有违规才挂，说明这一拍仍把制度结论讲完了。
    // 没有任何 MW 项时只报「未设置禁写目标」——不能把 0 条违规说成通过。
    const withholdBadge = withholdCheck.violations.length
      ? `【悬念自检：第${withholdCheck.violations
          .map((v) => String(v.id).replace(/^B/i, ''))
          .join('、')}拍解释掉制度悬念】`
      : (withholdCheck.applicable && withholdCheck.total === 0
          ? '【悬念自检：未设置禁写目标】'
          : '');
    if (withholdCheck.applicable) {
      console.log(
        JSON.stringify({
          event: 'ai_must_withhold',
          traceId,
          userId: req.userId,
          total: withholdCheck.total,
          violations: withholdCheck.violations.map((v) => ({
            beat: v.id,
            terms: v.terms,
            sentence: v.sentence,
            paragraph: v.paragraph,
            paragraphIndex: v.paragraphIndex,
          })),
          unmapped: withholdCheck.unmapped || [],
          passed: withholdCheck.passed === true,
          rewrote: beatRewrite,
        })
      );
    }

    // 一致性徽标：重写后仍有矛盾数值才挂，附上哪个不变项、写成了什么。
    const invariantBadge = invariantCheck.violations.length
      ? `【一致性自检：第${invariantCheck.violations
          .map((v) => `${String(v.beatId).replace(/^B/i, '')}拍${v.label}写成${v.actual}`)
          .join('、')}】`
      : '';
    if (invariantCheck.applicable) {
      console.log(
        JSON.stringify({
          event: 'ai_invariant_check',
          traceId,
          userId: req.userId,
          total: invariantCheck.total,
          violations: invariantCheck.violations.map((v) => ({
            beat: v.beatId,
            key: v.key,
            expected: v.expected,
            actual: v.actual,
            sentence: v.sentence,
          })),
          rewrote: beatRewrite,
        })
      );
    }

    const shapeGateProse =
      ['replace', 'append', 'insert'].includes(payload.action) && !payload.parseFailed;

    // 短句过多时先做无损修补：整组重写一旦砍字超过 15% 就被 85% 守卫回滚，
    // 缺口原样留下。按句边界合并两个相邻短句既不改词、不删信息，也不动段数。
    let shapeRepair = null;
    if (beatPlan && shapeGateProse && shapeProfile.enabled && shapeCheck && shapeCheck.applicable) {
      const beforeDelivery = segmentWriter.evaluateShapeDelivery(shapeCheck, shapeProfile);
      if (beforeDelivery.blocking.some((row) => row.kind === 'short_sentence')) {
        const repaired = segmentWriter.repairShortSentences(
          payload.content,
          undefined,
          40,
          false,
          shapeProfile
        );
        if (repaired.merged > 0) {
          payload.content = repaired.text;
          finalResult.parsed.content = repaired.text;
          const repairedAudit = auditDraft({ plan: beatPlan, brief, text: payload.content, profile: shapeProfile });
          shapeCheck = repairedAudit.shape;
          beatCheck.shapeViolations = shapeCheck.violations;
          beatCheck.shapeBeatIds = shapeCheck.beatIds;
          beatCheck.paragraphCount = shapeCheck.totalParagraphs;
          beatCheck.avgParagraphChars = shapeCheck.avgChars;
          beatCheck.shapeQuality = shapeCheck.quality;
          const afterDelivery = segmentWriter.evaluateShapeDelivery(shapeCheck, shapeProfile);
          shapeRepair = {
            merged: repaired.merged,
            before: (beforeDelivery.quality || {}).shortSentenceRatio,
            after: (afterDelivery.quality || {}).shortSentenceRatio,
            passed: afterDelivery.passed,
          };
          beatCheck.shapeRepair = shapeRepair;
          console.log(
            JSON.stringify({
              event: 'ai_shape_repair',
              traceId,
              userId: req.userId,
              ...shapeRepair,
            })
          );
        }
      }
    }

    // ---- 写后质量自审自改 ----
    //
    // 只在写手产出正文、且作品没有关掉质量自审时跑（默认开启）。
    // 任何一个前提不满足就整段跳过：不读库、不调模型，payload 不出现
    // qualityReview 字段，交付行为与接入前完全一致。
    //
    // 自审自身（读配置、判定、改写）出错一律不阻塞交付：作者先拿到正文，
    // 质量检查只是附加价值，不能反过来变成新的失败点。
    const qualityProse =
      roleKey === 'writer' &&
      ['replace', 'append', 'insert'].includes(payload.action) &&
      countWords(payload.content) >= 200 &&
      Boolean(workId);

    // 自审记录在消息落库之前产生，先暂存，等拿到助手消息 id 再写趋势表。
    let qualityRunPending = null;

    if (qualityProse) {
      try {
        const qRow = await get(
          'SELECT quality_config FROM works WHERE id = ? AND user_id = ?',
          [workId, req.userId]
        );
        if (!qRow) {
          throw new Error('未找到该作品的质量自审配置');
        }
        const rawQuality = qRow.quality_config;
        const parsedQuality = parseWorkConfig(rawQuality);
        // P1：轮次、严格度、规则、数量日期处理全部交给守门 agent。
        // 只有 legacy 才继续读作者旧配置；配置写坏也只影响 legacy，不影响新逻辑。
        const qualityDecision = qualityPolicy.decide({
          config: parsedQuality.config,
          contentWords: countWords(payload.content),
          legacy: policyMode.isLegacy(),
        });
        const qConfig = qualityDecision.config;
        const configInvalid =
          policyMode.isLegacy() &&
          typeof rawQuality === 'string' &&
          rawQuality.trim() !== '' &&
          !parsedQuality.customized;
        if (configInvalid) {
          console.error('[ai] 质量自审配置非法（已跳过）:', String(rawQuality).slice(0, 80));
        }
        if (!configInvalid && qConfig && qConfig.enabled) {
          if (qualityDecision.source === 'gatekeeper') {
            await decisions.record({
              userId: req.userId,
              workId,
              chapterId: chapterId || '',
              stage: 'quality',
              actor: 'gatekeeper',
              step: 'review_policy',
              basis: {
                contentWords: countWords(payload.content),
                legacy: false,
              },
              decision: {
                maxRounds: qConfig.maxRounds,
                strictness: qConfig.strictness,
                quantityDateMustFix: qConfig.quantityDateMustFix,
                allowEditUserText: qConfig.allowEditUserText,
                deliverOnFail: qConfig.deliverOnFail,
              },
              reason: qualityDecision.reason,
              model: 'rule-based',
              thinking: 'disabled',
              dedupeKey: `quality-policy:${workId}:${chapterId || ''}:${qConfig.maxRounds}:${qConfig.strictness}`,
            });
          }
          const activeRules = RULE_DEFS.map((rule) => rule.id).filter(
            (id) => qConfig.rules && qConfig.rules[id] === true
          );
          const strictness = qConfig.strictness;
          const maxRounds = Math.min(3, Math.max(1, Number(qConfig.maxRounds) || 1));
          // 严格度映射：warn 只有 strict 才值得为它动正文。
          const needsFix = (finding) =>
            finding.severity === 'block' ||
            (strictness === 'strict' && finding.severity === 'warn');

          if (!activeRules.length) {
            payload.qualityReview = summarize({
              findings: [],
              rounds: 0,
              maxRounds,
              rules: activeRules,
              applied: [],
            });
            qualityRunPending = payload.qualityReview;
          } else {
            // 判定上下文：本章目标、大纲、本章未回收伏笔、已确认的史实设定。读不到按空处理。
            let outline = '';
            let foreshadowTerms = [];
            let chapterSeq = null;
            if (chapterId) {
              try {
                const chapterRow = await get(
                  'SELECT outline, seq FROM chapters WHERE id = ? AND work_id = ?',
                  [chapterId, workId]
                );
                if (chapterRow && chapterRow.outline) outline = String(chapterRow.outline);
                if (chapterRow && chapterRow.seq !== undefined) chapterSeq = chapterRow.seq;
              } catch (err) {
                console.error('[ai] 质量自审读取章节大纲失败（已跳过）:', err.message);
              }
              try {
                const foreRows = await all(
                  `SELECT title FROM plot_cards
                    WHERE work_id = ? AND chapter_id = ? AND kind = 'foreshadow'
                      AND (status IS NULL OR status != 'done')`,
                  [workId, chapterId]
                );
                foreshadowTerms = foreRows
                  .map((row) => String((row && row.title) || '').trim())
                  .filter(Boolean);
              } catch (err) {
                console.error('[ai] 质量自审读取伏笔失败（已跳过）:', err.message);
              }
            }

            // 只取作者已确认的锚点：待确认的草稿不能反过来约束写作。
            let activeAnchors = [];
            try {
              activeAnchors = await all(
                `SELECT * FROM work_anchors
                  WHERE work_id = ? AND status = 'active'
                  ORDER BY created_at ASC, id ASC`,
                [workId]
              );
            } catch (err) {
              console.error('[ai] 质量自审读取史实锚点失败（按无锚点继续）:', err.message);
            }

            // OOC 判定只看三组变量能不能解释人物行为，所以要把人物卡带上。
            // buildJudgePrompt 只挑正文里出现过的角色，整部作品几十张卡也不会全塞进提示词。
            let characterCards = [];
            try {
              characterCards = await all('SELECT * FROM characters WHERE work_id = ?', [workId]);
            } catch (err) {
              console.error('[ai] 质量自审读取人物卡失败（按无人物卡继续）:', err.message);
            }

            const judgeContext = {
              chapterGoal: (beatPlan && beatPlan.chapterGoal) || '',
              outline,
              foreshadowTerms,
              concretenessFloor: undefined,
              anchors: activeAnchors,
              characters: characterCards,
            };
            const activeSet = new Set(activeRules);
            // 作者把「数量/日期矛盾」调成必须改时，把这类意见提到 block，
            // 后面的改写循环与展示口径都不需要再分叉。
            const mustFixQuantityDate = qConfig.quantityDateMustFix === true;
            const withSeverityPolicy = (list) =>
              mustFixQuantityDate
                ? list.map((finding) =>
                    finding.ruleId === 'quantityDate' && finding.severity === 'warn'
                      ? { ...finding, severity: 'block' }
                      : finding
                  )
                : list;

          // 作者「别再报」的偏好：在判定之后、决定改写之前过滤。
          // 读失败按「没有免报」处理，不能因为偏好库的问题跳过自审。
          let qualityMutes = { rules: {}, findings: new Map() };
          try {
            qualityMutes = await qualityTrends.activeMutes({ userId: req.userId, workId });
          } catch (err) {
            console.error('[ai] 读取质量反馈偏好失败（按无免报继续）:', err.message);
          }

            // 判定调用：关 JSON 模式，让模型输出纯 JSON 文本再自己解析。
            // suppressTokens 保证中间判定文字不会漏到作者界面。
            const judgeOnce = async (text) => {
              const prompt = buildJudgePrompt({
                text,
                rules: activeRules,
                context: judgeContext,
              });
              const result = await runChat(
                [{ role: 'user', content: prompt }],
                {
                  temperature: 0.2,
                  jsonOutput: false,
                  thinking: 'disabled',
                  signal: AbortSignal.any([
                    roundSignal,
                    AbortSignal.timeout(QUALITY_JUDGE_TIMEOUT_MS),
                  ]),
                },
                { suppressTokens: true }
              );
              return parseModelJson(result.raw);
            };

            const reviseOnce = async (instruction) => {
              const result = await runChat(
                [{ role: 'user', content: instruction }],
                {
                  temperature: 0.4,
                  jsonOutput: false,
                  thinking: 'disabled',
                  signal: AbortSignal.any([
                    roundSignal,
                    AbortSignal.timeout(QUALITY_REVISE_TIMEOUT_MS),
                  ]),
                },
                { suppressTokens: true }
              );
              return parseModelJson(result.raw);
            };

            // 确定性判定 + 模型判定。模型层失败只跳过模型层，确定性结论保留。
            //
            // 返回值里的 modelOk 是「模型这一层这次给了可信结论吗」：
            // 调用抛错或输出解析不出 {"findings":[...]} 时都是 false。
            // 复查不可信时不能当成「全部通过」，调用方要沿用上一轮的未解决项。
            const evaluateOnce = async (text) => {
              const detFindings = evaluateDeterministic({ text, context: judgeContext }).findings.filter(
                (finding) => activeSet.has(finding.ruleId)
              );
              // 锚点断言是本地可执行的规则，命中即冲突，不花模型调用。
              const anchorFindings = activeSet.has('factAnchor')
                ? evaluateAnchors({ text, anchors: activeAnchors, chapterSeq })
                : [];
              let modelFindings = [];
              let modelOk = false;
              try {
                const raw = await judgeOnce(text);
                const normalized = normalizeModelFindings(raw, {
                  text,
                  rules: activeRules,
                });
                modelFindings = normalized.findings;
                modelOk = normalized.parsed;
              } catch (err) {
                console.error('[ai] 质量自审判定调用失败（已跳过模型层）:', err.message);
              }
              return {
                modelOk,
                findings: qualityTrends.applyMutes(
                  withSeverityPolicy(
                    mergeFindings([...detFindings, ...anchorFindings], modelFindings)
                  ),
                  qualityMutes
                ).findings,
              };
            };

            // allowEditUserText=false：先取本次写作前的正文。若某条改写的
            // 原始段落逐字出现在旧正文里，说明这一段是作者手写或已确认的，
            // 拒绝这次改写（reason=user_text），不碰作者的文字。
            let priorText = null;
            if (qConfig.allowEditUserText === false && chapterId) {
              try {
                const priorRow = await get('SELECT content FROM chapters WHERE id = ?', [chapterId]);
                if (priorRow && typeof priorRow.content === 'string') {
                  priorText = priorRow.content;
                }
              } catch (err) {
                console.error('[ai] 读取写作前正文失败（跳过用户正文保护）:', err.message);
              }
            }

            let text = String(payload.content);
            const initialStartedAt = Date.now();
            // 初判不可信（模型输出解析不了）时，模型层的结论是「未知」：
            // 确定性层照常生效，但不据此收口成「通过」，交给后面的交付判断。
            const initialPass = await evaluateOnce(text);
            let findings = initialPass.findings;
            let actionable = findings.filter(needsFix);
            let recheckUnknown = false;
            // 初判结果单独留一份：下面的 findings 会被逐轮改写覆盖，
            // 决策日志里的「一开始有几条、其中几条要改」必须读这一刻的值。
            const initialEvaluation = { findings: [...findings] };
            const seenFindings = new Map();
            const seenRules = new Set();
            const record = (list) => {
              for (const finding of list) {
                seenFindings.set(`${finding.ruleId}::${finding.paragraphIndex}`, finding);
                seenRules.add(finding.ruleId);
              }
            };
            // 记录全部 findings（含 warn）：standard 严格度下 warn 虽然不触发
            // 改写，但作者仍需要看到「提醒」，不能在这里被丢掉。
            record(findings);
            console.log(
              JSON.stringify({
                event: 'ai_quality_review',
                traceId,
                userId: req.userId,
                chapterId: chapterId || '',
                round: 0,
                applied: 0,
                rejected: 0,
                unresolved: actionable.length,
                durationMs: Date.now() - initialStartedAt,
              })
            );

            let rounds = 0;
            while (actionable.length && rounds < maxRounds) {
              rounds += 1;
              const roundStartedAt = Date.now();
              const instruction = buildRevisionInstruction({
                findings: actionable,
                text,
                round: rounds,
                rules: activeRules,
              });

              let revisions = [];
              try {
                const revised = await reviseOnce(instruction);
                revisions = revised && Array.isArray(revised.revisions) ? revised.revisions : [];
              } catch (err) {
                console.error('[ai] 质量自审改写调用失败（保留现有正文）:', err.message);
                revisions = [];
              }

              let applied = 0;
              const rejected = [];
              if (revisions.length) {
                let usable = revisions;
                if (priorText) {
                  const paragraphs = segmentWriter.splitParagraphs(text);
                  usable = [];
                  for (const revision of revisions) {
                    const index = revision && revision.paragraphIndex;
                    const original = Number.isInteger(index) ? paragraphs[index] : '';
                    if (typeof original === 'string' && original && priorText.includes(original)) {
                      rejected.push({ paragraphIndex: index, reason: 'user_text' });
                    } else {
                      usable.push(revision);
                    }
                  }
                }
                if (usable.length) {
                  // block 段落允许 ±30%，与 buildRevisionInstruction 的约束一致。
                  const appliedOut = applyRevisions(text, usable, { maxDelta: 0.3 });
                  if (appliedOut.applied > 0) {
                    text = appliedOut.text;
                    payload.content = text;
                    if (finalResult.parsed) finalResult.parsed.content = text;
                  }
                  applied = appliedOut.applied;
                  if (Array.isArray(appliedOut.rejected)) rejected.push(...appliedOut.rejected);
                }
              }

              // 改写后重跑判定：修好的不再出现，新引入的问题也会被抓到。
              //
              // 复查不可信（模型输出解析不了 / 调用抛错）时只能判「未知」：
              // 保留这一轮未解决的 findings，不改判成已修复，也不清空。
              // 否则「复查没读到」会被当成「复查通过」，把硬伤记成已修好。
              if (applied > 0) {
                const recheck = await evaluateOnce(text);
                if (recheck.modelOk) {
                  findings = recheck.findings;
                  actionable = findings.filter(needsFix);
                  record(findings);
                } else {
                  recheckUnknown = true;
                  console.error(
                    '[ai] 质量自审复查不可信（保留未解决项）: 模型输出无法解析'
                  );
                }
              }

              console.log(
                JSON.stringify({
                  event: 'ai_quality_review',
                  traceId,
                  userId: req.userId,
                  chapterId: chapterId || '',
                  round: rounds,
                  applied,
                  rejected: rejected.length,
                  unresolved: actionable.length,
                  // 复查不可信时 unresolved 沿用上一轮，必须让这一位能看出来。
                  recheckUnknown,
                  durationMs: Date.now() - roundStartedAt,
                })
              );

              if (!actionable.length || applied === 0) break;
            }

            // 只有整条规则都修好才记进 applied：summarize 按 ruleId 判定
            // 「是否已修复」，同一规则还有未解决项时不能提前标成 fixed。
            const unresolvedRuleIds = new Set(actionable.map((finding) => finding.ruleId));
            const appliedRuleIds = [...seenRules].filter((id) => !unresolvedRuleIds.has(id));
            const review = summarize({
              findings: [...seenFindings.values()],
              rounds,
              maxRounds,
              rules: activeRules,
              applied: appliedRuleIds,
            });
            review.passed = actionable.length === 0;

            // warn 级问题不拦住交付，但也不能悄悄丢掉：只含 warn 的规则
            // 从「未达标」降为「提醒」，并单列到 warnings 里给作者看。
            // 有任何一条 block 的规则仍是 fail，避免把「硬伤」说成提醒。
            const warnOnlyRuleIds = new Set();
            for (const rule of review.rules) {
              if (rule.status !== 'fail') continue;
              const ruleFindings = review.findings.filter(
                (finding) => finding.ruleId === rule.id
              );
              if (
                ruleFindings.length &&
                ruleFindings.every((finding) => finding.severity === 'warn')
              ) {
                warnOnlyRuleIds.add(rule.id);
              }
            }
            if (warnOnlyRuleIds.size) {
              review.rules = review.rules.map((rule) =>
                warnOnlyRuleIds.has(rule.id) ? { ...rule, status: 'warn' } : rule
              );
            }
            review.warnings = review.findings
              .filter((finding) => warnOnlyRuleIds.has(finding.ruleId))
              .map((finding) => ({
                key: finding.key,
                ruleId: finding.ruleId,
                ruleName: finding.ruleName,
                paragraphIndex: finding.paragraphIndex,
                evidence: finding.evidence,
                suggestion: finding.suggestion,
              }));

            // 先把快照留在内存里：消息 id 要到后面才生成。
            // 记录失败由 recordRun 自己吞掉，不影响交付。
            qualityRunPending = review;

            // P0：把 agent 的取舍翻成一句作者能看懂的话。
            // 判断全部来自已有结果，不额外调用模型，也不改变任何判定。
            const reviewFindings = review.findings || [];
            const quantityAdjusted =
              mustFixQuantityDate &&
              reviewFindings.some((finding) => finding.ruleId === 'quantityDate');
            const appliedCount = (review.stats && review.stats.fixedFindings) || 0;

            const decisionClauses = [];
            if (quantityAdjusted) {
              decisionClauses.push('数量和日期对不上，我按更严的标准处理了');
            }
            if (actionable.length) {
              if (rounds > 1) {
                decisionClauses.push('前面几轮没改完，这轮判断需要再改一次');
              }
              if (rounds > 0 && rounds >= maxRounds) {
                decisionClauses.push(
                  `改满 ${rounds} 轮仍有 ${actionable.length} 处未解决`
                );
              } else if (rounds > 0) {
                decisionClauses.push(
                  `第 ${rounds} 轮没改出可用结果，仍有 ${actionable.length} 处`
                );
              } else {
                decisionClauses.push(`仍有 ${actionable.length} 处未解决`);
              }
              decisionClauses.push('已照常交付');
            } else if (rounds > 0) {
              if (rounds > 1) {
                decisionClauses.push('前面几轮没改完，这轮判断需要再改一次');
              }
              decisionClauses.push(`第 ${rounds} 轮改了 ${appliedCount} 处，复查通过`);
            }

            const decisionLine = decisionClauses.length
              ? `${decisionClauses.join('；')}。`
              : '';
            const decisionCode = actionable.length
              ? rounds >= maxRounds
                ? 'deliver_after_max_rounds'
                : 'deliver_with_open_items'
              : rounds > 0
                ? 'rewrote_then_passed'
                : 'accepted';
            if (!policyMode.isLegacy() && decisionLine) {
              review.decision = { code: decisionCode, line: decisionLine };
            }

            if (!policyMode.isLegacy()) {
              const actions = [];
              if (quantityAdjusted) actions.push('promote_severity');
              if (rounds > 0) actions.push('rewrite_round');
              if (actionable.length) actions.push('deliver_with_open');
              else if (rounds > 0) actions.push('accept_after_rewrite');
              else actions.push('accept');
              await decisions.record({
                userId: req.userId,
                workId,
                chapterId: chapterId || '',
                stage: 'quality',
                actor: 'gatekeeper',
                step: 'self_review',
                basis: {
                  activeRules,
                  strictness,
                  maxRounds,
                  initialFindings: initialEvaluation.findings.length,
                  initialActionable: initialEvaluation.findings.filter(needsFix).length,
                  quantityAdjusted,
                  deliverOnFail: qConfig.deliverOnFail !== false,
                },
                decision: {
                  code: decisionCode,
                  actions,
                  rounds,
                  applied: appliedCount,
                  unresolved: actionable.length,
                  passed: review.passed === true,
                },
                reason: decisionLine || '首轮判定通过，未改写。',
                model: role && role.model ? role.model : (aiConfig.getConfig().deepseek?.model || ''),
                thinking: 'disabled',
              });
            }

            if (review.passed) {
              payload.qualityReview = review;
            } else if (qConfig.deliverOnFail === false) {
              // 到轮数上限仍有未解决项且作者选择「不合格不交付」：
              // 下发可见错误后直接结束，不写消息表、不发 action/done。
              send({
                type: 'error',
                content: `这一稿有 ${actionable.length} 处没过质量自检，已拦下。可以让我再改一次，或调整写作质量设置。`,
              });
              res.end();
              return;
            } else {
              payload.qualityReview = review;
            }
          }
        }
      } catch (err) {
        // 自审自身失败不阻塞交付：正文原样下发，不设 qualityReview。
        console.error('[ai] 质量自审失败（已跳过，不影响交付）:', err.message);
      }
    }

    // ---- 交付前篇幅对齐：先定点压缩，压不动再从中段删，末段永远保留 ----
    //
    // 写作中途只做 7000 字跑飞兜底（见 normalizeChapterShape），严格上限
    // （默认 6056，与验收门禁一致）留到整轮结束再处理：否则中途删掉的段落
    // 会让后面的扩写、重写和事实核对都无法补救。
    //
    // 只在超出上限时多调用一次模型；正常篇幅不增加任何请求。
    let lengthTrim = null;
    if (
      shapeGateProse &&
      shapeProfile.enabled &&
      shapeProfile.strictLengthCap !== false &&
      countWords(payload.content) > shapeProfile.maxChapterChars
    ) {
      const beforeChars = countWords(payload.content);
      let compressionCalls = 0;
      let compressionApplied = 0;
      let compressionRejected = 0;

      try {
        const plan = segmentWriter.buildLengthCompressionInstruction(
          payload.content,
          shapeProfile
        );
        if (plan) {
          try {
            compressionCalls = 1;
            const result = await runChat(
              [{ role: 'user', content: plan.instruction }],
              {
                temperature: 0.3,
                jsonOutput: false,
                thinking: 'disabled',
                signal: AbortSignal.any([
                  roundSignal,
                  AbortSignal.timeout(QUALITY_REVISE_TIMEOUT_MS),
                ]),
              },
              { suppressTokens: true }
            );
            const parsed = parseModelJson(result.raw);
            const revisions = parsed && Array.isArray(parsed.revisions)
              ? parsed.revisions
              : [];
            const allowed = new Set(plan.targets.map((row) => row.index));
            const paragraphs = segmentWriter.splitParagraphs(payload.content);
            const usable = [];
            for (const revision of revisions) {
              const index = revision && revision.paragraphIndex;
              if (!Number.isInteger(index) || !allowed.has(index)) {
                compressionRejected += 1;
                continue;
              }
              const next = typeof revision.text === 'string' ? revision.text.trim() : '';
              const originalWords = countWords(paragraphs[index] || '');
              const nextWords = countWords(next);
              // 只接受「确实变短、且没有砍到原文三成以下」的改写：
              // 压缩不能把事件和信息整段删掉。
              if (
                !next ||
                /[\r\n]/.test(next) ||
                nextWords >= originalWords ||
                nextWords < originalWords * 0.3
              ) {
                compressionRejected += 1;
                continue;
              }
              usable.push(revision);
            }
            if (usable.length) {
              // 上面已按更严的方向筛过，这里把字数变化上限放到 70%，
              // 让「压到原文 35%–65%」的合法改写都能通过。
              const appliedOut = applyRevisions(payload.content, usable, { maxDelta: 0.7 });
              compressionApplied = appliedOut.applied;
              compressionRejected += appliedOut.rejected.length;
              if (appliedOut.applied > 0) {
                payload.content = appliedOut.text;
                if (finalResult.parsed) finalResult.parsed.content = appliedOut.text;
              }
            }
          } catch (err) {
            // 压缩失败不阻塞交付：下面还有硬删兜底。
            console.error('[ai] 篇幅定点压缩调用失败（回落段落删除）:', err.message);
          }
        }

        const afterCompressionChars = countWords(payload.content);
        let hardTrimmed = false;
        let removedParagraphs = 0;
        if (afterCompressionChars > shapeProfile.maxChapterChars) {
          // 压缩后仍超限（或没有可压缩段落）：保留末段，从末段之前向前删。
          const capped = segmentWriter.trimToChars(
            payload.content,
            shapeProfile.maxChapterChars
          );
          if (capped.trimmed) {
            payload.content = capped.text;
            if (finalResult.parsed) finalResult.parsed.content = capped.text;
            hardTrimmed = true;
            removedParagraphs = capped.removedParagraphs;
          }
        }

        const afterChars = countWords(payload.content);
        lengthTrim = {
          cap: shapeProfile.maxChapterChars,
          beforeChars,
          afterChars,
          compressionCalls,
          compressionApplied,
          compressionRejected,
          hardTrimmed,
          removedParagraphs,
          keptLast: true,
        };
        console.log(
          JSON.stringify({
            event: 'ai_length_trim',
            traceId,
            userId: req.userId,
            chapterId: chapterId || '',
            ...lengthTrim,
          })
        );
      } catch (err) {
        console.error('[ai] 交付前篇幅对齐失败（保留当前正文）:', err.message);
      }
    }

    // 段落形态徽标：重写后仍不合规才挂，避免把「查过且合格」写成打扰。
    // profile.enabled=false 时 evaluateShapeDelivery 不产生 blocking，徽标自然为空。
    // 篇幅对齐会删/改段落，这里用最终正文重算一次，避免拿旧检查结果误报。
    if (lengthTrim) {
      try {
        const finalAudit = auditDraft({
          plan: beatPlan,
          brief,
          text: payload.content,
          profile: shapeProfile,
        });
        shapeCheck = finalAudit.shape;
        if (beatCheck) {
          beatCheck.shapeViolations = shapeCheck.violations;
          beatCheck.shapeBeatIds = shapeCheck.beatIds;
          beatCheck.paragraphCount = shapeCheck.totalParagraphs;
          beatCheck.avgParagraphChars = shapeCheck.avgChars;
          beatCheck.shapeQuality = shapeCheck.quality;
        }
      } catch (err) {
        console.error('[ai] 篇幅对齐后重算形态失败（沿用原检查）:', err.message);
      }
    }
    const finalShapeDelivery = segmentWriter.evaluateShapeDelivery(shapeCheck, shapeProfile);
    if (beatCheck && shapeCheck) {
      beatCheck.shapeSummary = shapeCheck.summary;
      beatCheck.shapeDelivery = finalShapeDelivery;
      beatCheck.shapeMeasure = segmentWriter.SHAPE_MEASURE;
    }
    // 徽标只报仍然拦下的违规；段数因压缩而略超、分布仍合规的，记在
    // beatCheck.shapeDelivery.distribution 里，不打扰作者。
    const shapeBeatIds = [
      ...new Set(finalShapeDelivery.blocking.map((row) => row.beatId).filter(Boolean)),
    ];
    const shapeBadge = shapeCheck.applicable && finalShapeDelivery.blocking.length
      ? `【段落自检：第${shapeBeatIds
          .map((id) => String(id).replace(/^B/i, ''))
          .join('、')}拍段落分布不合规（${finalShapeDelivery.blocking.length} 条；目标=纯汉字、段长=含标点）】`
      : '';
    if (shapeCheck.applicable) {
      console.log(
        JSON.stringify({
          event: 'ai_paragraph_shape',
          traceId,
          userId: req.userId,
          paragraphs: shapeCheck.totalParagraphs,
          avgChars: shapeCheck.avgChars,
          summary: shapeCheck.summary,
          measure: segmentWriter.SHAPE_MEASURE,
          hardBlocked: finalShapeDelivery.hardBlocked,
          distributionOk: finalShapeDelivery.distributionOk,
          styleOk: finalShapeDelivery.styleOk,
          passed: finalShapeDelivery.passed,
          buckets: finalShapeDelivery.buckets,
          stats: finalShapeDelivery.stats,
          distribution: finalShapeDelivery.distribution,
          blocking: finalShapeDelivery.blocking.length,
          beatIds: shapeCheck.beatIds,
          violations: shapeCheck.violations.map((row) => ({
            beat: row.beatId,
            kind: row.kind,
            chars: row.chars,
            sample: row.sample,
          })),
          rewrote: beatRewrite,
        })
      );
    }

    // 调用预算记账：按类别统计实际消耗，并记明哪一类把预算用掉。
    // 旧交付只写「达到上限」，看不出是重写吃光了扩写的份额。
    let callBudget = null;
    if (segmented) {
      callBudget = segmentWriter.summarizeCallBudget(segmented.calls, {
        limit: segmentWriter.MAX_SEGMENT_CALLS,
        exhaustedBy: segmented.budgetExhaustedBy || '',
        skippedGroups: segmented.skippedGroups || [],
        continuationSkipped: segmented.continuationSkipped || 0,
      });
      if (beatCheck) beatCheck.callBudget = callBudget;
      console.log(
        JSON.stringify({
          event: 'ai_segment_budget',
          traceId,
          userId: req.userId,
          measure: segmentWriter.SHAPE_MEASURE,
          ...callBudget,
        })
      );
      const labels = { initial: '起稿', continuation: '续写', rewrite: '重写', expand: '扩写' };
      const parts = Object.keys(labels)
        .filter((kind) => callBudget.byKind[kind])
        .map((kind) => `${labels[kind]} ${callBudget.byKind[kind]}`);
      payload.reason = `分段起稿（${segmented.groups.length} 组 / ${callBudget.used} 次调用：${parts.join('、')}；目标=纯汉字、段长=含标点）`;
    }

    const badge = beatPlan
      ? beatBadge({
          coverage: beatCheck,
          checkError: beatCheckError,
          rewrote: beatRewrite,
          rewriteFailed: beatRewriteFailed,
          truncated: finalResult.finishReason === 'length',
        })
      : '';
    const segmentBadge = segmented
      ? segmentWriter.segmentBadge(segmented.degraded, segmented.budgetExhaustedBy)
      : '';
    const truncationBadge = lengthTrim && lengthTrim.hardTrimmed
      ? `【篇幅超过上限 ${lengthTrim.cap} 字：已压缩并删去 ${lengthTrim.removedParagraphs} 段，章末段落保留】`
      : lengthTrim && lengthTrim.compressionApplied > 0
        ? `【篇幅超过上限 ${lengthTrim.cap} 字：已定点压缩，未删段落】`
        : segmented && segmented.truncated
          ? `【字数安全上限 ${shapeProfile.runawayMaxChars || segmentWriter.MAX_CHAPTER_CHARS}：已截去末段之前的部分段落，章末保留】`
          : '';
    const shotBadge =
      beatCheck && beatCheck.underFilledShots && beatCheck.underFilledShots.length
        ? beatCheck.underFilledShots.map((shot) => shot.note).join('')
        : '';
    if (
      segmentBadge ||
      truncationBadge ||
      badge ||
      revealBadge ||
      withholdBadge ||
      invariantBadge ||
      shapeBadge ||
      shotBadge
    ) {
      payload.reason = [
        segmentBadge,
        truncationBadge,
        badge,
        revealBadge,
        withholdBadge,
        invariantBadge,
        shapeBadge,
        shotBadge,
        payload.reason,
      ]
        .filter(Boolean)
        .join(' ');
    }
    payload.beatCheck = beatCheck
      ? {
          ...beatCheck,
          mustRevealMissing: revealCheck.applicable ? revealCheck.missing : [],
        }
      : null;
    // 篇幅对齐明细：压缩了几段、是否回落硬删、删了几段，供复盘核对。
    payload.lengthTrim = lengthTrim;
    payload.mustReveal = {
      applicable: revealCheck.applicable,
      protagonist: revealCheck.protagonist ? revealCheck.protagonist.name : null,
      total: revealCheck.total,
      covered: revealCheck.covered,
      missing: revealCheck.missing,
      // 底牌提前释放：早于 revealAt 出现的条目与所在拍，供复盘对照。
      premature: revealCheck.premature || [],
    };
    // 分场 brief 与硬覆盖结果：给前端复盘用，不改变正文。
    payload.planBrief = brief
      ? { items: brief.items.slice(0, 12), dropped: (brief.dropped || []).slice(0, 5) }
      : null;
    // 动笔前的计划评审结论：通过的提醒与未通过的阻断项都随消息留档。
    // 正文已经写出来的轮次里，这份结论说明「这版计划当初是怎么过的门」。
    payload.planReview = planReviewResult
      ? {
          pass: planReviewResult.pass,
          summary: planReviewResult.summary,
          stats: planReviewResult.stats,
          findings: planReviewResult.findings.slice(0, 12),
          replans: planReviewReplans,
        }
      : null;
    payload.briefCoverage = briefCoverageResult;
    // 最终交付使用的节拍表（可能是重排后的版本，不是第一次生成的）：
    // 复盘时按它核对功能分类、对手落位与交付拍号。
    payload.beatPlan = beatPlan
      ? {
          totalParagraphs: beatPlan.totalParagraphs,
          functionCovered: beatPlan.functionCovered || [],
          functionMissing: beatPlan.functionMissing || [],
          functionReasonMissing: beatPlan.functionReasonMissing || [],
          shareMissing: beatPlan.shareMissing || [],
          salvaged: Boolean(beatPlan.salvaged),
          beats: beatPlan.beats.map((beat) => ({
            id: beat.id,
            function: beat.function || '',
            functionReason: beat.functionReason || '',
            type: beat.type,
            paragraphs: beat.paragraphs,
            wordShare: beat.wordShare,
            targetChars: beat.targetChars || null,
          })),
        }
      : null;
    // R3：篇幅配比实值（每拍目标区间/实际/是否命中）+ 功能汇总。
    payload.wordShares = wordSharesReport
      ? {
          applicable: wordSharesReport.applicable,
          total: wordSharesReport.total,
          beats: wordSharesReport.beats,
          roleShares: wordSharesReport.roleShares,
          outOfRange: wordSharesReport.outOfRange,
          missing: wordSharesReport.shareMissing || [],
          reason: wordSharesReport.reason || '',
        }
      : { applicable: false, total: 0, beats: [], roleShares: [], outOfRange: [], missing: [] };
    if (planDegraded) payload.planDegraded = planDegraded;
    if (segmented) {
      payload.segmentInfo = {
        groups: segmented.groups.length,
        calls: segmented.callCount,
        continuations: segmented.continuations,
        degraded: segmented.degraded || '',

        truncated: Boolean(segmented.truncated),
        originalChars: segmented.originalChars || 0,
        chars: segmented.chars || 0,
      };
    }

    // 模型一个字都没给。
    //
    // 这时候绝不能像平常那样下发 action='none' + content=''：
    // 前端会把它渲染成一个空白的圆角框，作者既看不到内容也看不到原因，
    // 只能对着一片空白反复重试。改成明确的错误事件，让作者知道发生了什么、
    // 下一步该做什么。
    //
    // 三类空回复要分开报，否则作者只会干等着重复重试：
    //   1. 模型返回了有效 JSON（通常是 action=none）——模型有回应，只是没正文。
    //      常见于指令不明确（如"根据上面建议重写"但没说改哪段）。
    //   2. 模型只做了思考没写正文（reasoning 非空）。
    //   3. 真空响应（既无 JSON 也无思考）。
    if (!payload.content.trim()) {
      const reasoning = (finalResult.reasoning || '').trim();
      let code;
      let reason;
      if (parsed) {
        // 模型返回了有效 JSON（通常是 action=none），只是没正文。
        // 报"模型没有返回内容"会误导作者——模型有回应，只是无事可做或指令不明确。
        code = 'AI_NO_BODY';
        reason =
          'AI 没能给出可写入的正文（可能是指令不够明确）。请说明要改写哪段、改成什么样，再试一次。';
      } else {
        // 无有效 JSON：按 finishReason / reasoning 分成
        // 被截断 / 内容审核 / 只思考无正文 / 真空响应四类。
        ({ code, message: reason } = describeEmptyReply(
          { finishReason: finalResult.finishReason },
          reasoning
        ));
      }

      // 这一轮到底收到了什么，必须留下证据。
      // 只记"空回复"没法定位：可能是真的一字未收、可能是一堆空白字符、
      // 也可能是 JSON 解析成功但字段名不对。三条路的修法完全不同。
      // 只截前 40 个字符，够看出字符种类，又不至于把正文写进日志。
      const rawForLog = String(rawText || '');
      const headCodes = Array.from(rawForLog.slice(0, 40))
        .map((c) => c.codePointAt(0))
        .join(',');
      console.log(
        JSON.stringify({
          event: 'ai_empty_final',
          traceId,
          userId: req.userId,
          role: roleKey,
          code,
          finishReason: finalResult.finishReason || '',
          retried: isEmptyReply,
          rawLength: rawForLog.length,
          trimmedLength: rawForLog.trim().length,
          parsed: Boolean(parsed),
          parsedKeys: parsed ? Object.keys(parsed).slice(0, 10) : [],
          contentLength: String(payload.content || '').length,
          reasonLength: String(payload.reason || '').length,
          reasoningLength: reasoning.length,
          headCodes,
          usage: finalResult.usage,
        })
      );

      // 重试过一次还是空：告诉作者这不是他的问题，也省得他反复点。
      // 不说明的话，"请再试一次"等于让他继续撞同一堵墙。
      // 第二次已经换成纯文本模式了，所以这里要说清"换了条件仍失败"，
      // 否则作者会以为是同一套请求又跑了一遍。
      if (isEmptyReply) {
        reason = `已自动重试一次（第二次改为纯文本输出），仍然没有拿到正文。${reason}`;
      }

      // 这次调用没产生任何回复，别把孤零零的用户消息留在历史里——
      // 它会在下一轮被当成"作者问了但没人答"的上下文塞给模型。
      //
      // 重新生成时那条提问是复用来的，不是这一轮插的，删了就把原稿弄坏了。
      if (insertedUserMessageId) {
        await run('DELETE FROM messages WHERE id = ?', [insertedUserMessageId]);
      }

      // 重生成失败：把上一版问答放回去，作者至少还留着上一个答案
      await restoreRemoved();

      send({ type: 'error', code, message: reason });
      send({
        type: 'done',
        conversationId: conversation.id,
        provider: name,
        stopReason: finalResult.stopReason,
        traceId,
      });
      return;
    }

    // 检索到的素材补进引用：作者要看到"查到了什么、从哪来的"
    payload.citations = mergeCitations(payload.citations, retrieval);

    // ---- 章末锚点断言（本地，0 token） ----
    //
    // 只对正文类 action + 模板启用时执行；断言失败只记日志，
    // 正文照常交付——正史冲突的修法可能是「改设定」而不是「改这一句」，
    // 自动重写会把作者带偏，阻塞交付更不行。
    let anchorViolations = [];
    const generatedProse =
      ['replace', 'append', 'insert'].includes(payload.action) && !payload.parseFailed;

    // 具名密度诊断（非阻断）：规划排了哪些名字、正文里真的用了几次。
    // 专名密度写手补不了，只能核对「规划层的具名安排有没有落到正文」；
    // 不设门槛，避免为凑密度逼写手硬塞人名。
    let namedPresence = null;
    if (beatPlan && generatedProse && String(payload.content || '').trim()) {
      const plannedNames = [
        ...(beatPlan.namedCast || []).map((row) => ({ name: row.name, kind: 'person' })),
        ...(beatPlan.namedPlaces || []).map((row) => ({ name: row.name, kind: row.kind || 'place' })),
      ].filter((row) => row && row.name);
      if (plannedNames.length) {
        const bodyText = String(payload.content);
        const rows = plannedNames.map((row) => ({
          name: row.name,
          kind: row.kind,
          count: bodyText.split(row.name).length - 1,
        }));
        namedPresence = {
          planned: rows.length,
          present: rows.filter((row) => row.count > 0).length,
          missing: rows.filter((row) => row.count === 0).map((row) => row.name),
          rows,
        };
        console.log(
          JSON.stringify({
            event: 'ai_named_presence',
            traceId,
            userId: req.userId,
            ...namedPresence,
          })
        );
      }
    }
    payload.namedPresence = namedPresence;
    if (payload.beatCheck) payload.beatCheck.namedPresence = namedPresence;

    if (meta.pipeline && generatedProse && chapterId && payload.content.trim()) {
      const anchorCheckStartedAt = Date.now();
      try {
        const chapterRow = await get(
          'SELECT seq FROM chapters WHERE id = ? AND work_id = ?',
          [chapterId, workId]
        );
        if (chapterRow) {
          const anchors = await all(
            `SELECT * FROM work_anchors
             WHERE work_id = ? AND status = 'active'
             ORDER BY created_at ASC, id ASC`,
            [workId]
          );
          // 新生成的正文没有对应的块 id，用一个空 blockId 作为整段正文的标记；
          // offset 相对 payload.content，能直接 slice 回原句。
          const hits = checkAnchors(anchors, chapterRow.seq, [
            { id: '', content: payload.content },
          ]);

          const anchorById = new Map(anchors.map((a) => [a.id, a]));
          for (const hit of hits) {
            const anchor = anchorById.get(hit.anchorId) || {};
            // block 级 = 有出处 + 不可变；其余可被作者有意 dismiss
            const severity =
              anchor.confidence === 'sourced' && anchor.immutable === 1 ? 'block' : 'warn';
            const violation = {
              anchorId: hit.anchorId,
              ruleType: hit.ruleType,
              quote: hit.quote,
              offset: hit.offset,
              blockId: hit.blockId,
              severity,
            };
            anchorViolations.push(violation);

            await run(
              `INSERT INTO anchor_violations
                 (id, work_id, chapter_id, anchor_id, rule_type, severity,
                  quote, offset_start, detail, dismissed, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
              [
                crypto.randomUUID(),
                workId,
                chapterId,
                hit.anchorId,
                hit.ruleType,
                severity,
                hit.quote,
                hit.offset,
                String(anchor.claim || ''),
                new Date().toISOString(),
              ]
            );
          }

          if (anchorViolations.length) {
            send({ type: 'anchor_violation', violations: anchorViolations });
          }

          console.log(
            JSON.stringify({
              event: 'ai_anchor_check',
              traceId,
              userId: req.userId,
              workId,
              chapterSeq: chapterRow.seq,
              anchors: anchors.length,
              violations: anchorViolations.length,
              durationMs: Date.now() - anchorCheckStartedAt,
            })
          );
        }
      } catch (err) {
        // 与节拍自检同一种容错：断言挂了不挡正文，也不弹错误。
        console.error('[ai] 锚点断言失败（已跳过）:', err.message);
      }
    }

    // ---- 形态不合格：先交付，后台再修 ----
    //
    // 形态不合格、针对形态的重写又被 85% 守卫回滚时，不再拦下整章：
    // 当前稿照常交付并落库，同时记下不达标项（哪项、实测值、上限/下限、差多少），
    // 交给后台按「不砍字」策略修一版；修好后在消息里给原文/修订版对照，
    // 作者点「用修订版」才替换正文。
    //
    // 阈值一个不动、85% 守卫也不取消；段数 ±2 这类结构偏差仍只挂徽标，
    // 因为修补不改段落数，不该拿它当修补目标。
    // 作者关掉形态检查（enforceShape=false）时不做后台修补：
    // blockingShape 本来就是空的，这里再显式拦一道，避免以后加新触发条件时被绕过。
    const blockingShape = shapeProfile.enabled
      ? finalShapeDelivery.blocking.filter((row) => row.kind !== 'count')
      : [];
    // 只认「因为形态问题被回滚」的重写：覆盖类重写缩水回滚与形态无关。
    const shapeReverts = rewriteReverts.filter(
      (row) => Array.isArray(row.shapeProblems) && row.shapeProblems.length
    );
    const shapeShortfall = shapeRepairCore.shortfallRows(finalShapeDelivery);
    payload.shapeShortfall = shapeShortfall;
    const shouldShapeRepair = Boolean(
      shapeProfile.enabled &&
      beatPlan && generatedProse && chapterId && workId && blockingShape.length && shapeReverts.length
    );
    const shapeRepairId = shouldShapeRepair ? crypto.randomUUID() : '';

    // ---- 交付前全章连续性门禁（HP14 修复二）----
    //
    // 重写后仍检出整段重演、复读对白或时间倒序，就不落库：
    // 宁可报错让作者重试，也不把「同一场戏写两遍」的稿子交付。
    // 重写后正文可能又被扩写/续写改过，所以这里按最终正文再扫一次。
    if (beatPlan && generatedProse && payload.content.trim()) {
      chapterContinuity = segmentWriter.detectChapterContinuityIssues({
        plan: beatPlan,
        body: payload.content,
        characters: planCharacterNames,
      });
      if (payload.beatCheck) {
        payload.beatCheck.chapterContinuityIssues = chapterContinuity.issues;
        payload.beatCheck.chapterContinuityWarnings = chapterContinuity.warnings;
      }
      if (chapterContinuity.blocking.length) {
        const labels = {
          repeat_quote: '复读对白',
          repeat_paragraph: '整段重演',
          timeline: '时间倒序',
        };
        const detail = chapterContinuity.blocking
          .slice(0, 3)
          .map(
            (issue) =>
              `${labels[issue.kind] || issue.kind}（第 ${Number(issue.against) + 1} 段 → 第 ${Number(issue.paragraph) + 1} 段）`
          )
          .join('；');
        console.log(
          JSON.stringify({
            event: 'ai_chapter_continuity_blocked',
            traceId,
            userId: req.userId,
            issues: chapterContinuity.blocking.map((issue) => ({
              kind: issue.kind,
              beatIds: issue.beatIds,
              against: Number(issue.against) + 1,
              paragraph: Number(issue.paragraph) + 1,
            })),
          })
        );
        send({
          type: 'error',
          code: 'CHAPTER_CONTINUITY',
          message: `本章仍有重演或时间倒序：${detail}。这一版没有保存，请重试。`,
        });
        send({
          type: 'done',
          conversationId: conversation.id,
          provider: name,
          stopReason: finalResult.stopReason,
          traceId,
        });
        // 没交付就不能留下孤立的提问，也不能让重新生成前的那一版消失。
        if (insertedUserMessageId) {
          await run('DELETE FROM messages WHERE id = ?', [insertedUserMessageId]).catch(() => {});
        }
        await restoreRemoved();
        return;
      }
    }

    // 章末冲突随消息落库：重载旧对话时「史实冲突」徽标仍可点开看原句。
    payload.anchorViolations = anchorViolations;

    // 保存助手消息
    const messageId = crypto.randomUUID();

    // ---- 交付质量门禁（确定性，本地） ----
    //
    // 只对真正要落进章节的正文跑一次。硬伤未过一律标 draft，
    // 但正文照常交付：这里不替作者拦稿，只把「这一稿还不能当完成」说清楚。
    // 门禁自身失败不影响交付，payload 不出现 qualityGate 字段。
    //
    // 只认整章交付：写手返回 replace，或 append/insert 的篇幅已经接近半章。
    // 续写一小段时按整章字数判会误报，那种片段不进门禁。
    const gateTargetWords = shapeProfile ? Number(shapeProfile.chapterWords) || 0 : 0;
    const gateContentWords = countWords(payload.content);
    const gateProse =
      roleKey === 'writer' &&
      generatedProse &&
      Boolean(chapterId) &&
      String(payload.content || '').trim() &&
      (payload.action === 'replace' ||
        gateContentWords >= Math.round((gateTargetWords || 5047) * 0.5));

    if (gateProse) {
      try {
        const qualityGate = await qualityDelivery.evaluateDelivery({
          userId: req.userId,
          workId,
          chapterId,
          messageId,
          text: payload.content,
          brief,
          chapterWords: shapeProfile ? shapeProfile.chapterWords : 0,
        });
        payload.qualityGate = qualityGate;
        console.log(
          JSON.stringify({
            event: 'ai_quality_gate',
            traceId,
            userId: req.userId,
            chapterId,
            status: qualityGate.status,
            reasons: qualityGate.reasons.length,
          })
        );
      } catch (err) {
        console.error('[ai] 质量门禁失败（已跳过，不影响交付）:', errorText(err));
      }
    }

    // 先登记修补任务，再写消息：payload 里要带上任务 id 与缺口，
    // 前端收到 action/done 就能立刻显示「后台修订中」。
    // 唯一索引兜底「同章同时只允许一个任务」：插入失败就跳过修补，
    // 正文与缺口照样交付，不因修补登记失败反过来影响写作。
    if (shapeRepairId) {
      try {
        const nowIso = new Date().toISOString();
        await run(
          `INSERT INTO shape_repairs
             (id, user_id, work_id, chapter_id, message_id, status, shortfall,
              original_chars, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
          [
            shapeRepairId,
            req.userId,
            workId,
            chapterId,
            messageId,
            JSON.stringify(shapeShortfall),
            countWords(payload.content),
            nowIso,
            nowIso,
          ]
        );
        payload.shapeRepair = {
          id: shapeRepairId,
          status: 'pending',
          shortfall: shapeShortfall,
          revisedContent: '',
          applied: false,
          dismissed: false,
          rounds: 0,
          calls: 0,
          durationMs: 0,
          note: '',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        // 到这里正文才真正要落库；更早打日志会把「连续性情阻断」误报成交付。
        console.log(
          JSON.stringify({
            event: 'ai_shape_deliver_with_repair',
            traceId,
            userId: req.userId,
            chapterId,
            messageId,
            repairId: shapeRepairId,
            shortfall: shapeShortfall,
            reverted: shapeReverts.map((row) => ({
              group: row.group,
              ratio: row.ratio,
              reason: row.reason,
            })),
            localRepair: shapeRepair,
          })
        );
      } catch (err) {
        console.error('[ai] 形态修补任务登记失败（已跳过修补）:', errorText(err));
      }
    }

    // 资料员取材结果随消息落库：
    //   - payload.skills 里放过程条，重载对话仍能看到「问了什么、给了什么」；
    //   - payload.research 留结构化复盘（调用数、耗时、拒绝项）。
    // 放在最后一次重写之后，避免中途替换 payload 时把这块冲掉。
    if (research) {
      payload.research = {
        calls: research.calls,
        cached: Boolean(research.cached),
        reason: research.reason || '',
        durationMs: research.durationMs || 0,
        saved: research.saved || 0,
        items: research.items.map((item) => ({
          name: item.name,
          kind: item.kind,
          source: item.source,
          evidence: item.evidence,
          useFor: item.useFor,
        })),
        reusable: (research.reusable || []).map((item) => ({
          name: item.name,
          kind: item.kind,
          source: item.source,
        })),
        missing: research.missing,
        rejected: research.rejected,
      };
      const entry = research.toolEntry || researchPull.researchToolEntry(research);
      if (entry) {
        payload.skills = Array.isArray(payload.skills) ? [...payload.skills, entry] : [entry];
      }
    }

    // 自审结果留档：刷新后仍能在设置里看到趋势。
    // 必须在消息落库之前拿到 runId：它会一起存进消息 payload，
    // 这样历史消息刷新后仍能对具体意见提交反馈。
    if (qualityRunPending) {
      const savedRun = await qualityTrends.recordRun({
        userId: req.userId,
        workId,
        chapterId,
        messageId,
        review: qualityRunPending,
      });
      if (savedRun && payload.qualityReview && typeof payload.qualityReview === 'object') {
        payload.qualityReview.runId = savedRun.id;
      }
    }

    await run(
      `INSERT INTO messages (id, conversation_id, role, content, role_key, action, payload, citations, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'complete')`,
      [
        messageId,
        conversation.id,
        'assistant',
        payload.content,
        roleKey,
        payload.action,
        JSON.stringify(payload),
        JSON.stringify(payload.citations),
        new Date().toISOString(),
      ]
    );
    await run(
      'UPDATE conversations SET updated_at = ? WHERE id = ?',
      [new Date().toISOString(), conversation.id]
    );

    // 这一轮对话进记忆库：原始层立刻入库，事实层后台抽。
    // 记忆写不进去也不该影响对话本身。
    memoryConv.rememberTurn({
      userId: req.userId,
      workId: conversation.work_id,
      conversationId: conversation.id,
      messageId,
      userText: String(message),
      assistantText: payload.content,
      chapterId: chapterId || '',
    });

    // 重新生成：上一版回答的消息行已经摘掉了，它留在记忆库里的三层也得清。
    // 不清的话，下次召回会把"上一版回答"的原文翻出来——
    // 而那条回答作者早就不要了。
    if (replacedMessage) {
      memoryConv.forgetMessage({ userId: req.userId, messageId: replacedMessage.id });
    }

    // 这一轮已经产出可交付的正文：中断进度到此为止。
    // 不清的话，作者刷新后会看到「上次生成中断」，但半截稿已经被这份正文取代了。
    await generationProgress.clear(chapterId).catch(() => {});

    send({
      type: 'action',
      action: payload.action,
      target: payload.target,
      content: payload.content,
      reason: payload.reason,
      citations: payload.citations,
      skills: payload.skills,
      // 审稿意见的结构化锚点（块 ID / 原文片段）。没有时为 []。
      findings: payload.findings || [],
      // 模型没按 JSON 契约返回、原文被当作正文回退时为 true。
      // 前端可据此提示作者「这是原文，不是模型正常生成的改写」。
      parseFailed: Boolean(payload.parseFailed),
      // 节拍覆盖报告（未跑或失败时为 null）与规划降级原因。
      // reason 里的徽标是给作者看的短句，这两个字段留给后续复盘/前端展示。
      beatCheck: payload.beatCheck || null,
      planDegraded: payload.planDegraded || '',
      planBrief: payload.planBrief || null,
      // 计划评审结论：前端据此在气泡上显示「计划评审」一行（通过/提醒/阻断）。
      planReview: payload.planReview || null,
      beatPlan: payload.beatPlan || null,
      // 资料员取材：调用数、耗时、可用项与拒绝项（前端可只用于复盘）。
      research: payload.research || null,
      wordShares: payload.wordShares || null,
      briefCoverage: payload.briefCoverage || null,
      mustReveal: payload.mustReveal || null,
      segmentInfo: payload.segmentInfo || null,
      // 形态缺口与后台修补任务：正文已交付，抢占修状态在消息里更新。
      shapeShortfall,
      shapeRepair: payload.shapeRepair || null,
      // 写后质量自审结果。未触发时不带这个字段，保持与旧版本一致。
      ...(payload.qualityReview ? { qualityReview: payload.qualityReview } : {}),
      // 交付质量状态（pass=可交付 / draft=草稿）与原因列表。未跑门禁时不带。
      ...(payload.qualityGate ? { qualityGate: payload.qualityGate } : {}),
    });
    send({
      type: 'done',
      messageId,
      // 用户消息的服务端 id 也一并带回：前端要靠它才能给"作者自己的提问"
      // 提供「记入记忆」。重新生成时这条提问是复用的，id 不变。
      userMessageId: insertedUserMessageId || (reusedUserMessage && reusedUserMessage.id) || '',
      conversationId: conversation.id,
      provider: name,
      // 这次为什么停：final=正常出结果；前端可据此区分"写完"与"被截断"
      stopReason: finalResult.stopReason,
      traceId,
      // 章末锚点断言结果（未启用模板 / 非正文 / 检查失败时为空数组）。
      // 前端不读也不影响；存在就是为了让「命中了什么」有据可查。
      anchorViolations,
      // 形态缺口与修补任务同样在 done 里带一份：事件顺序变化时不丢面板。
      shapeShortfall,
      shapeRepair: payload.shapeRepair || null,
      // 交付质量状态随 done 再带一份：前端刷新章节徽标时不必等下一次 GET。
      ...(payload.qualityGate ? { qualityGate: payload.qualityGate } : {}),
      // 计划评审结论同样在 done 里带一份：事件顺序变化时不丢提示。
      ...(payload.planReview ? { planReview: payload.planReview } : {}),
    });

    // ---- 后台形态修补（先交付、后台再修）----
    //
    // 不 await：作者已经拿到正文，修补在后台跑；结果只写该章消息，
    // 作者关页面或切章也不会被打断。同章已有任务时服务端会拒绝启动。
    if (shapeRepairId && payload.shapeRepair) {
      shapeRepairTasks.startRepairTask({
        repairId: shapeRepairId,
        chapterId,
        messageId,
        body: payload.content,
        plan: beatPlan,
        blockers: blockingShape,
        namedCast: planCharacterNames,
        profile: shapeProfile,
        provider,
        role,
        name,
        traceId,
      });
    }

    // ---- 生成即记录（B）----
    //
    // 右栏一产出正文，就按消息 id 落「草稿」提案（block_id 为空）。
    // 后台执行，不阻塞 done；作者采纳时 /scan 只补 block_id，不再调识别模型。
    // 同一来源重复触发会按 origin_ref 去重，重新生成只作废上一版草稿 pending。
    if (generatedProse && chapterId && String(payload.content || '').trim()) {
      const draftText = payload.content;
      const draftOriginRef = messageId;
      const replacedOriginRef = replacedMessage ? replacedMessage.id : '';
      setImmediate(() => {
        const startedAt = Date.now();
        cardProposalService
          .createDraftProposals({
            userId: req.userId,
            workId,
            chapterId,
            originRef: draftOriginRef,
            text: draftText,
            replacedOriginRef,
          })
          .then((rows) => {
            if (rows.length) {
              console.log(
                JSON.stringify({
                  event: 'ai_card_proposals_draft',
                  traceId,
                  userId: req.userId,
                  chapterId,
                  count: rows.length,
                  durationMs: Date.now() - startedAt,
                })
              );
            }
          })
          .catch((err) => {
            // 提案是增量能力，失败不能反过来影响正文交付。
            console.error('[ai] 草稿提案识别失败（已跳过）:', errorText(err));
          });
      });
    }

    // ---- 知情扫描（HP7）----
    //
    // 正文交付之后异步触发，不阻塞作者继续写。扫描失败只降级：
    // 本章不更新、下一章继续用旧边界——保守方向，绝不拿猜测改边界。
    if (meta.pipeline && generatedProse && chapterId && payload.content.trim()) {
      const scanText = payload.content;
      setImmediate(() => {
        knowledgeScan
          .scanKnowledge({ workId, chapterId, text: scanText })
          .catch((err) => console.error('[ai] 知情扫描失败（已跳过）:', errorText(err)));
      });
    }
  } catch (err) {
    // 中止路径抛的是 DOMException（AbortError），message 只有 getter：
    // 不能像普通 Error 那样改 err.message（严格模式会抛 TypeError 并从
    // catch 里逃出去，把整个进程带走）。这里一律用局部变量。
    const rawCode = (err && err.code) || '';
    const rawName = (err && err.name) || '';
    const aborted = rawCode === 'AI_ABORTED' || rawName === 'AbortError';
    let errorCode = rawCode || 'AI_PROVIDER_ERROR';
    let errorMessage = errorText(err);

    // 模型反复调用技能却拿不到结果：这句话要说明白，
    // 作者才知道是自己问得太绕，而不是平台坏了。
    if (rawCode === 'MAX_STEPS') {
      errorCode = 'AI_MAX_STEPS';
      errorMessage = '这次没能查完：模型反复调用技能但没有拿到结果。请换个说法再问一次。';
    } else if (rawCode === 'AI_TIMEOUT' || rawName === 'TimeoutError') {
      // 整轮超时上限到了，或流式读取中途被中止时，抛的是 DOMException，
      // message 是英文（"The operation was aborted due to timeout"）。
      // 原样透给作者既看不懂，还会让他以为平台坏了。
      errorCode = 'AI_TIMEOUT';
      errorMessage = 'AI 这次超时了：等了很久都没有返回完整结果。可以把要求说得短一点，或分几次写。';
    } else if (aborted) {
      errorCode = 'AI_ABORTED';
      errorMessage = '这次请求被中止了，没有拿到完整结果。';
    }

    // 客户端断开（关页面、点取消、连接被重置）不是失败：
    // 作者已经看到了一部分输出，把它留下来，刷新后还能接着看。
    //
    // 判断依据只有 clientGone：它由 res 的 close 事件置位。整轮超时、
    // 单次写超时抛的也是 AbortError，但那时客户端还连着，是真失败，
    // 走下面的错误分支。
    if (clientGone) {
      let kept = null;
      try {
        kept = await persistInterrupted();
      } catch (persistErr) {
        // 半截正文写不进库 = 真失败（写库失败）：按失败回滚，不留半截。
        if (insertedUserMessageId) {
          await run('DELETE FROM messages WHERE id = ?', [insertedUserMessageId]).catch(() => {});
        }
        await restoreRemoved();
        console.error('[ai] 中断消息落库失败，已回滚本轮：', errorText(persistErr));
        res.end();
        return;
      }

      // 提问留着，但标成 interrupted：作者刷新后还能看到自己问过什么，
      // 下一轮装配上下文时这一整轮又被剔掉，不会变成"作者问了没人答"。
      await markUserInterrupted();

      // 整章起稿中途断开：进度行标成 interrupted（进度与半截正文都保留），
      // 作者回到写作台就能看到「上次生成中断」并选择继续或丢弃。
      if (chapterId) {
        await generationProgress.markInterrupted(chapterId).catch((err) => {
          console.error('[ai] 中断进度标记失败:', errorText(err));
        });
      }

      // 重新生成时上一版回答被摘掉了：半截稿不能替代它，原样放回去。
      await restoreRemoved();

      console.info('[ai] 请求已中止（客户端断开）', {
        traceId,
        conversationId: conversation ? conversation.id : '',
        errorCode,
        // 有没有留下可看的半截正文：零输出时只有提问被保留。
        keptChars: kept ? kept.chars : 0,
      });

      // 作者已经断开：没有接收方了，写事件既发不出去也没有意义。
      res.end();
      return;
    }

    // 走到这里的都是真失败：模型报错、上游返回非法、整轮/单次超时、写库失败。
    // 判断依据是「客户端还在，但这一轮拿不到可用结果」，而不是「没有正常结束」——
    // 正常中止在上面的分支已经返回了。
    console.error('AI chat 失败：', errorMessage);

    // 失败的这轮同样不能留下孤立消息。
    // 注意只删用户消息：助手消息此时还没写库，删了也不会丢东西。
    //
    // 重新生成时那条提问是复用来的，删了会把原稿弄坏——不动它。
    if (insertedUserMessageId) {
      await run('DELETE FROM messages WHERE id = ?', [insertedUserMessageId]).catch(() => {});
    }

    // 重生成失败：把上一版问答放回去
    await restoreRemoved();

    send({ type: 'error', code: errorCode, message: errorMessage });
    // 补一个 done：前端靠它同步 conversationId，
    // 缺了这一条，作者下一句话会另起一个会话，前面的对话就断了。
    if (conversation) {
      send({
        type: 'done',
        conversationId: conversation.id,
        stopReason: (err && err.stopReason) || 'error',
        traceId,
      });
    }
  } finally {
    res.end();
  }
});

// ---------------------------------------------------------------------------
// POST /api/ai/messages/:messageId/remember —— 手动记入长期记忆
// ---------------------------------------------------------------------------

/**
 * 作者点「记入记忆」。
 *
 * 手动层是最高权重的一层：作者明确说"这条要记住"，
 * 那不管它看起来多普通都得留下。
 *
 * 这一层同步写——作者点了就该立刻知道成没成功。
 * 丢进后台队列的话，他看到的"已记入"只是一句空话：
 * sidecar 没起来、embedding 报错了，作者毫不知情。
 *
 * 幂等：同一条消息重复点，走的还是同一条来源，
 * 索引器靠内容哈希判断没变就不重复调 embedding。
 */
router.post('/messages/:messageId/remember', async (req, res) => {
  const { messageId } = req.params;

  try {
    // 归属校验在 SQL 里：别人的消息拿不到。
    const row = await memorySources.findMessage(messageId, req.userId);
    if (!row) {
      return res.status(404).json({ error: '消息不存在' });
    }

    // 中断的半截正文不记入长期记忆。
    //
    // 手动层是最高权重的一层，作者点了就得留下——但前提是这条内容成立。
    // 半截正文只是模型写到一半的稿子（可能停在半个词、半个段落），
    // 把它当"作者确认要记住的事实"存进去，之后每次召回都会把它当真，
    // 写作就会顺着半句话往下编。
    //
    // 作者想留这段内容，正确做法是等它写完再记，或者自己抄进灵感速记。
    if (row.status === 'interrupted') {
      return res.status(409).json({
        error: '这次输出被中断了，内容只有半截，不能记入记忆。等它写完再记。',
      });
    }

    const result = await memoryConv.rememberManual({
      userId: req.userId,
      workId: row.work_id,
      conversationId: row.conversation_id,
      messageId,
      content: row.content,
    });

    if (!result.ok) {
      return res.status(502).json({ error: result.error || '记入记忆失败' });
    }

    res.json({ ok: true, messageId });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 审稿意见的已处理标记
//
// 审稿意见原本只存在消息 payload 里，没有任何生命周期字段：
// 作者采纳、写手把原句改掉之后，前端按「原文找不到」重新算成失效，
// 刷新一次「已采纳」的本地状态还会丢，于是失效标记与对账行会一直挂着。
// 这里只补一个 handled 标记：采纳成功后由前端回写，GET 消息时原样带回。
// ---------------------------------------------------------------------------

router.post('/messages/:messageId/findings/handled', async (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];

  try {
    if (!ids.length) {
      return res.status(400).json({ error: '缺少意见 id' });
    }

    // 归属校验写进 SQL：别人的消息一律当作不存在
    const row = await get(
      `SELECT m.id, m.payload
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ? AND c.user_id = ?`,
      [req.params.messageId, req.userId]
    );
    if (!row) {
      return res.status(404).json({ error: '消息不存在' });
    }

    let payload = null;
    try {
      payload = row.payload ? JSON.parse(row.payload) : null;
    } catch (e) {
      payload = null;
    }
    if (!payload || !Array.isArray(payload.findings)) {
      return res.status(404).json({ error: '这条消息没有审稿意见' });
    }

    const wanted = new Set(ids);
    let changed = 0;
    payload.findings = payload.findings.map((finding) => {
      if (!finding || !wanted.has(String(finding.id))) return finding;
      if (finding.handled === true) return finding;
      changed += 1;
      return { ...finding, handled: true };
    });

    if (changed) {
      await run('UPDATE messages SET payload = ? WHERE id = ?', [
        JSON.stringify(payload),
        row.id,
      ]);
    }

    res.json({ ok: true, handled: changed, findings: payload.findings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 审稿意见的忽略 / 申诉
//
// 审稿意见分散在每条助手消息的 payload 里，作者对单条意见的处理
// （忽略、申诉）原先完全没有落点：刷新就丢，忽略过的意见还会原样回来。
// 这里把动作与理由单独记进 finding_reviews，读消息时再贴回 findings。
// ---------------------------------------------------------------------------

// 四种处理方式：
//   ignored  —— 作者不认这一条，不再作为待办出现（要写理由）
//   appealed —— 作者有异议，等 AI 回应（要写理由）
//   rejected —— 作者否掉了这条改法方向（不要求理由，一次点击即可）
//   resolved —— 作者按这条意见改完了（不要求理由）
// 四种状态与 ignored/appealed 存同一张 finding_reviews，刷新不丢。
const FINDING_VERDICTS = new Set(['ignored', 'appealed', 'rejected', 'resolved']);

/** 必须留下理由的两种状态：拒绝/已解决只是打标，不逼作者写字。 */
const VERDICTS_NEED_REASON = new Set(['ignored', 'appealed']);

/** 申诉回应用的提示词：只解释，不改稿。 */
function buildAppealMessages(finding, reason) {
  return [
    {
      role: 'system',
      content:
        '你是严格的文学审稿人。作者对你的一条审稿意见提出了申诉。' +
        '请直接回应他的理由：他说得对就承认并撤回这条意见；仍然成立就用原文证据解释清楚。' +
        '不超过 150 字，不要客套，不要改写正文。',
    },
    {
      role: 'user',
      content: [
        `原文片段：「${finding.quote || ''}」`,
        `你提的意见：${finding.text || ''}`,
        `作者的申诉：${reason}`,
      ].join('\n'),
    },
  ];
}

router.post('/messages/:messageId/findings/review', async (req, res) => {
  const findingId = String(req.body?.findingId || '').trim();
  const verdict = String(req.body?.verdict || '').trim();
  const reason = String(req.body?.reason || '').trim();

  if (!findingId) return res.status(400).json({ error: '缺少意见 id' });
  if (!FINDING_VERDICTS.has(verdict)) {
    return res.status(400).json({ error: '未知的处理方式' });
  }
  // 忽略与申诉都必须留下理由：一句「为什么不认」比一个静默消失的条目有用。
  // 拒绝 / 已解决只是打标（作者已经处理完这一条），quick click 就能完成，不逼他写字。
  if (VERDICTS_NEED_REASON.has(verdict) && !reason) {
    return res.status(400).json({ error: verdict === 'ignored' ? '说说为什么忽略这一条' : '说说你的申诉理由' });
  }
  if (reason.length > 1000) {
    return res.status(400).json({ error: '理由太长了，1000 字以内就好' });
  }

  try {
    // 归属校验写进 SQL：别人的消息一律当作不存在
    const row = await get(
      `SELECT m.id, m.payload
         FROM messages m
         JOIN conversations c ON c.id = m.conversation_id
        WHERE m.id = ? AND c.user_id = ?`,
      [req.params.messageId, req.userId]
    );
    if (!row) return res.status(404).json({ error: '消息不存在' });

    let payload = null;
    try {
      payload = row.payload ? JSON.parse(row.payload) : null;
    } catch (e) {
      payload = null;
    }
    const findings = Array.isArray(payload && payload.findings) ? payload.findings : [];
    const finding = findings.find((item) => item && String(item.id) === findingId);
    if (!finding) return res.status(404).json({ error: '这条意见不存在' });

    // 章节归属只用于后续按章筛选；章节不存在时不阻断处理，记空即可。
    let workId = '';
    let chapterId = '';
    const claimedChapterId = String(req.body?.chapterId || '').trim();
    if (claimedChapterId) {
      const chapter = await get(
        `SELECT c.id, c.work_id
           FROM chapters c
           JOIN works w ON w.id = c.work_id
          WHERE c.id = ? AND w.user_id = ?`,
        [claimedChapterId, req.userId]
      );
      if (chapter) {
        chapterId = chapter.id;
        workId = chapter.work_id;
      }
    }

    // 申诉要当场拿到 AI 的回应。拿不到也照记：作者写的理由不能丢，
    // 只是这一次没有回应，前端会说明原因。
    let reply = '';
    let replyError = '';
    if (verdict === 'appealed') {
      try {
        const { provider } = resolveProvider(aiConfig.getConfig());
        const out = await provider.chat({
          messages: buildAppealMessages(finding, reason),
          temperature: 0.3,
          maxTokens: 400,
        });
        reply = String((out && out.content) || '').trim();
        if (!reply) replyError = 'AI 这次没有给出回应';
      } catch (e) {
        replyError = e.message || 'AI 暂时没有回应';
      }
    }

    const now = new Date().toISOString();
    await run(
      `INSERT INTO finding_reviews
         (id, user_id, work_id, chapter_id, message_id, finding_id,
          verdict, reason, reply, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, finding_id) DO UPDATE SET
         verdict = excluded.verdict,
         reason = excluded.reason,
         reply = excluded.reply,
         work_id = excluded.work_id,
         chapter_id = excluded.chapter_id,
         updated_at = excluded.updated_at`,
      [
        crypto.randomUUID(),
        req.userId,
        workId,
        chapterId,
        row.id,
        findingId,
        verdict,
        reason,
        reply,
        now,
        now,
      ]
    );

    res.json({
      ok: true,
      review: {
        messageId: row.id,
        findingId,
        verdict,
        reason,
        reply,
        updatedAt: now,
      },
      replyError,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ai/conversations —— 历史对话列表
// ---------------------------------------------------------------------------

/** 历史列表里预览文案的长度上限 */
const PREVIEW_LIMIT = 80;

/** 空回复重试时保留多少条最近消息（含本轮提问）。见下面重试处的复现说明 */
const RETRY_HISTORY_KEEP = 5;

/**
 * 只保留有内容的消息预览。
 *
 * 助手消息存的是结构化输出，content 可能是空串、也可能是整段正文；
 * 折成一行并截断，才能在列表里一眼看出这轮聊了什么。
 */
function makePreview(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PREVIEW_LIMIT);
}

router.get('/conversations', async (req, res) => {
  const { workId } = req.query;
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);

  try {
    // 按作品筛选时也要校验归属：不能拿别人的 workId 探出"这里有没有对话"
    if (workId && !(await ownedWork(workId, req.userId))) {
      return res.json([]);
    }

    // 只列有消息的会话：点开就空的会话在历史里没有意义
    const params = workId ? [req.userId, workId, limit] : [req.userId, limit];
    const rows = await all(
      `SELECT c.id, c.work_id, c.title, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
              (SELECT m.content FROM messages m WHERE m.conversation_id = c.id
                ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_content
         FROM conversations c
        WHERE c.user_id = ?
          AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
          ${workId ? 'AND c.work_id = ?' : ''}
        ORDER BY c.updated_at DESC
        LIMIT ?`,
      params
    );

    res.json(
      rows.map((row) => ({
        id: row.id,
        workId: row.work_id,
        title: row.title || '新对话',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        messageCount: row.message_count,
        preview: makePreview(row.last_content),
      }))
    );
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// GET /api/ai/conversations/:id/messages —— 一条历史对话的全部消息
// ---------------------------------------------------------------------------
router.get('/conversations/:id/messages', async (req, res) => {
  try {
    // 归属校验写进 SQL：别人的会话 id 一律当作不存在
    const conversation = await get(
      'SELECT * FROM conversations WHERE id = ? AND user_id = ?',
      [req.params.id, req.userId]
    );
    if (!conversation) {
      return res.status(404).json({ error: '对话不存在' });
    }

    const rows = await all(
      `SELECT id, role, content, role_key, action, payload, citations, created_at, status
         FROM messages
        WHERE conversation_id = ?
        ORDER BY created_at, rowid`,
      [conversation.id]
    );

    // 角色名要显示在气泡上。一次取全表再映射，避免逐条查库。
    const roleList = await roles.listRoles(req.userId);
    const roleMap = new Map(roleList.map((r) => [r.key, r]));

    // 忽略/申诉状态单独落库，读消息时一次取回再贴到对应的意见上：
    // 前端刷新后不用额外请求，「忽略过的不再复活」也不依赖 localStorage。
    const reviewMap = new Map();
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(',');
      const reviewRows = await all(
        `SELECT message_id, finding_id, verdict, reason, reply, updated_at
           FROM finding_reviews
          WHERE user_id = ? AND message_id IN (${placeholders})`,
        [req.userId, ...rows.map((r) => r.id)]
      );
      reviewRows.forEach((review) => {
        reviewMap.set(`${review.message_id}:${review.finding_id}`, {
          verdict: review.verdict,
          reason: review.reason || '',
          reply: review.reply || '',
          updatedAt: review.updated_at,
        });
      });
    }

    /** 把作者对单条意见的忽略/申诉状态贴回 findings。 */
    const decorateFindings = (messageId, findings) => {
      if (!Array.isArray(findings) || !findings.length) return [];
      return findings.map((finding) => {
        const review =
          finding && finding.id
            ? reviewMap.get(`${messageId}:${finding.id}`)
            : null;
        return review ? { ...finding, review } : finding;
      });
    };

    const messages = rows.map((row) => {
      const role = roleMap.get(row.role_key);
      let payload = null;
      if (row.payload) {
        try {
          payload = JSON.parse(row.payload);
        } catch (e) {
          payload = null;
        }
      }

      let citations = [];
      if (row.citations) {
        try {
          const parsed = JSON.parse(row.citations);
          if (Array.isArray(parsed)) citations = parsed;
        } catch (e) {
          citations = [];
        }
      }

      if (row.role === 'user') {
        return {
          id: row.id,
          role: 'user',
          content: row.content,
          roleKey: row.role_key,
          status: row.status || 'complete',
        };
      }

      return {
        id: row.id,
        role: 'assistant',
        content: row.content,
        roleKey: row.role_key,
        // complete：正常完成；interrupted：客户端断开时保留的半截正文。
        // 前端据此给气泡加「已中断」标记，不要把半截稿当完整回答。
        status: row.status || 'complete',
        roleLabel: role ? `${role.icon} ${role.name}` : '',
        action: (payload && payload.action) || row.action || '',
        target: (payload && payload.target) || '',
        reason: (payload && payload.reason) || '',
        citations,
        // 节拍覆盖与规划降级随消息读回：切回旧对话时徽标不能凭空消失
        beatCheck: (payload && payload.beatCheck) || null,
        planDegraded: (payload && payload.planDegraded) || '',
        // 章末冲突随消息读回：切回旧对话时「史实冲突」徽标仍可点开看原句
        anchorViolations: Array.isArray(payload && payload.anchorViolations)
          ? payload.anchorViolations
          : [],
        // 审稿意见的锚点随消息一起读回；旧消息没有这个字段时为空数组。
        // 顺手贴上忽略/申诉状态：刷新后仍然是「已忽略」，申诉回应也还在。
        findings: decorateFindings(
          row.id,
          Array.isArray(payload && payload.findings) ? payload.findings : []
        ),
        // 工具过程落库在 payload.skills 里，重载时一并还原：
        // 作者回到旧对话，仍然能核对当时 AI 现查了什么
        toolTrace: Array.isArray(payload && payload.skills)
          ? payload.skills.map((s) => ({ ...s, status: 'done' }))
          : [],
        // 形态缺口与后台修补：刷新/切章回来仍能看到对照入口。
        shapeShortfall: Array.isArray(payload && payload.shapeShortfall)
          ? payload.shapeShortfall
          : [],
        shapeRepair: (payload && payload.shapeRepair) || null,
        // 写后质量自审：刷新/切章后仍能看到这一稿过了哪些检查。
        qualityReview: (payload && payload.qualityReview) || null,
      };
    });

    res.json({
      id: conversation.id,
      workId: conversation.work_id,
      title: conversation.title || '新对话',
      updatedAt: conversation.updated_at,
      messages,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// 形态后台修补
//
// 后台任务只写数据库，不碰已关闭的 SSE 连接；前端按章轮询第一条。
// 所有查询都带 user_id：别人的修订任务一律当作不存在。
// ---------------------------------------------------------------------------
router.get('/shape-repairs/:chapterId', async (req, res) => {
  try {
    const chapter = await get(
      `SELECT c.id FROM chapters c
         JOIN works w ON w.id = c.work_id
        WHERE c.id = ? AND w.user_id = ?`,
      [req.params.chapterId, req.userId]
    );
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    const repair = await shapeRepairTasks.getRepairByChapter(req.params.chapterId, req.userId);
    res.json({ repair });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/shape-repairs/:id/cancel', async (req, res) => {
  try {
    const repair = await shapeRepairTasks.cancelRepairTask(req.params.id, req.userId);
    if (!repair) return res.status(404).json({ error: '修订任务不存在' });
    res.json({ repair });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/shape-repairs/:id/apply', async (req, res) => {
  try {
    const repair = await shapeRepairTasks.markApplied(req.params.id, req.userId);
    if (!repair) return res.status(404).json({ error: '修订任务不存在' });
    res.json({ repair });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/shape-repairs/:id/dismiss', async (req, res) => {
  try {
    const repair = await shapeRepairTasks.markDismissed(req.params.id, req.userId);
    if (!repair) return res.status(404).json({ error: '修订任务不存在' });
    res.json({ repair });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ai/inline —— 行内操作
// ---------------------------------------------------------------------------

/** 行内操作的单次上限：改一句话，45 秒还没结果就不值得再等。 */
const INLINE_TIMEOUT_DEFAULT_MS = 45000;

/**
 * 行内操作超时（毫秒）。
 *
 * 每次请求现读环境变量，而不是模块加载时定死：注入短超时是测试
 * 验证「超时 → 504」的唯一手段，读一次常量就再也改不动了。
 * 非正数 / 非数字一律回落到默认值——部署脚本里写错也不该把接口卡死。
 */
function inlineTimeoutMs() {
  const raw = Number(process.env.INLINE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : INLINE_TIMEOUT_DEFAULT_MS;
}

router.post('/inline', async (req, res) => {
  const {
    action = 'rewrite',
    selection,
    blocks,
    blockId,
    workId,
    chapterId,
    roleKey = 'editor',
    instruction,
    // 只改一句话不需要召回记忆：作者就在正文里看着这一句。
    // 未显式传 useMemory 时默认 false（传了就按传的走），
    // 省掉一次检索，也避免别章的旧内容把这一句带跑。
    useMemory,
    excludeRefIds = [],
  } = req.body || {};

  if (!selection || !String(selection).trim()) {
    return res.status(400).json({
      code: 'AI_EMPTY_SELECTION',
      error: '选区内容不能为空',
    });
  }

  // blocks 传了就必须能对上 blockId。以前找不到就静默兜到最后一块，
  // 结果「改第 3 段」实际改成了「第 3 段没有任何上下文」——
  // 前后文全错，作者还以为模型读错了稿子。宁可 400 让他刷新页面。
  // 不传 blocks 是合法路径：按库里的章节解析。
  const wantedBlockId = String(blockId || '').trim();
  if (Array.isArray(blocks) && blocks.length && wantedBlockId) {
    const hit = blocks.some((b) => b && String(b.id) === wantedBlockId);
    if (!hit) {
      return res.status(400).json({
        code: 'INLINE_BLOCK_NOT_FOUND',
        error: '当前段落不在提交的正文里（可能已经改动过），刷新页面后再试。',
      });
    }
  }

  const INLINE_ACTIONS = {
    rewrite: '改写这段文字，换一种表达方式，意思保持不变',
    expand: '扩写这段文字，增加细节与描写，保持原意',
    shorten: '缩写这段文字，精简表达，保留核心要点',
    tone: '改变这段文字的语气',
    continue: '在选区后面接着往下写一句',
    critique: '以审稿人视角指出这段的问题，只给建议不要改写',
    colloquialize: '把这段书面语改得自然口语化',
  };

  const actionInstruction = INLINE_ACTIONS[action] || INLINE_ACTIONS.rewrite;

  // 客户端断开（关页面 / 点取消）要把上游请求一起停掉：否则这一轮白白烧一次额度，
  // 作者还只能拿到一句「网络错误」。
  //
  // 挂 res 的 close 而不是 req 的：请求体被 express.json 读完之后，req 的 close
  // 就代表「这个请求收完了」，在路由里再挂会在请求刚开始时就触发，把每一次
  // 正常请求都当场中止。res 的 close 才是「连接没了」：正常收尾时
  // writableEnded 为 true，用这个把正常完成排除掉。
  const abort = new AbortController();
  const onClientGone = () => {
    if (!res.writableEnded) abort.abort();
  };
  res.on('close', onClientGone);

  // 改一句话不该等三分钟：provider 层默认 180s，这里单独收窄，
  // 可用 INLINE_TIMEOUT_MS 覆盖（测试里注短超时用）。
  const inlineSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(inlineTimeoutMs())]);

  try {
    const memoryResult = await recallMemory({
      req,
      workId,
      chapterId,
      blocks,
      instruction: actionInstruction + (instruction ? `。${instruction}` : ''),
      useMemory: useMemory === undefined ? false : Boolean(useMemory),
      excludeRefIds,
      scope: 'inline',
    });

    const { messages } = await assembleContext({
      workId,
      chapterId,
      roleKey,
      selection: String(selection),
      blocks,
      blockId,
      scope: 'inline',
      memoryRefs: memoryResult.refs,
      extraInstruction: actionInstruction + (instruction ? `。${instruction}` : ''),
      userId: req.userId,
    });

    const aiCfg = aiConfig.getConfig();
    const { provider, name, degraded, reason } = resolveProvider(aiCfg);
    const role = await roles.getRole(roleKey, req.userId);

    // 角色模型只在 DeepSeek 下生效，非 DeepSeek 时提示作者（与侧边栏一致）。
    // 合并进 notice 字段：行内操作没有独立的事件通道，多一个字段前端不认识。
    const noticeText = [
      reason,
      role && role.model && name !== 'deepseek'
        ? `角色模型「${role.model}」仅在 DeepSeek 下生效，当前使用的是 ${name} 的默认模型。`
        : '',
    ]
      .filter(Boolean)
      .join('；');

    // 行内操作走 provider.chat（非流式），但上游同样会偶发返回 200 空内容。
    // 与 /chat 路径一致：空回复自动重试一次，并且第二次换掉条件（关 JSON 模式）。
    const callInline = async (msgList, overrides = {}) =>
      provider.chat({
        messages: msgList,
        temperature: role?.temperature,
        model: role?.model && name === 'deepseek' ? role.model : undefined,
        thinking: role?.thinking === null || role?.thinking === undefined
          ? undefined
          : (role.thinking ? 'enabled' : 'disabled'),
        // 审稿人开着思考，reasoning 与正文共用这份预算：按角色自带的 8000 给，
        // 别的角色不传，沿用供应商设置里的默认值。
        maxTokens: role?.maxTokens,
        jsonOutput: true,
        // 超时 + 客户端断开：一路传到 provider 的 fetch，断开即停。
        signal: inlineSignal,
        ...overrides,
      });

    const baseMessages = [...messages, { role: 'user', content: String(selection) }];
    let result = await callInline(baseMessages);

    const isEmpty =
      !String(result.content || '').trim() &&
      !parseModelJson(result.content || '') &&
      !String(result.reasoning || '').trim();

    if (isEmpty) {
      // 原样重发没有意义：让模型退化成空白的条件还在。
      // 第二次关掉 JSON 模式，并要求它直接用纯文本写正文。
      const retryMessages = [...baseMessages];
      const last = retryMessages[retryMessages.length - 1];
      retryMessages[retryMessages.length - 1] = {
        ...last,
        content:
          String(last.content || '') +
          '\n\n（上一次没有返回任何内容。这一次不要输出 JSON，直接用纯文本写出完整正文，不要解释。）',
      };
      result = await callInline(retryMessages, {
        jsonOutput: false,
        ...(role?.thinking ? { thinking: 'disabled' } : {}),
      });
    }

    const rawText = result.content || '';

    // 被长度上限截断的输出一律不返回：它看起来像"改写成功"，
    // 实际只有前半段，写回正文会把整段吞掉（线上就是这么丢的稿子）。
    if (result.finishReason === 'length') {
      return res.status(502).json({
        code: 'AI_TRUNCATED',
        error:
          '这次输出被长度上限截断了，可能只写了一半，已丢弃。把选区缩小一点再试一次。',
      });
    }

    const parsed = parseModelJson(rawText);

    if (!parsed) {
      // 模型没给出任何内容：不能返回空正文，那会让行内工具"改写"成空白段落。
      if (!rawText.trim()) {
        // 四类空回复分开报，否则作者只会干等着重复重试：
        //   1. 被长度截断（finishReason=length）
        //   2. 内容审核拦下（finishReason=content_filter）
        //   3. 只思考无正文（reasoning 非空）
        //   4. 真空响应（既无 content 也无 reasoning）
        const { code, message } = describeEmptyReply(result, result.reasoning);
        return res.status(502).json({
          code,
          error: isEmpty ? `已自动重试一次（第二次改为纯文本输出），仍然没有拿到正文。${message}` : message,
        });
      }
      // 解析失败但拿到了原文：不能丢，也不能谎称改写成功。
      // 作为 append 正文交给作者确认，并标记 parseFailed。
      return res.json({
        action: 'append',
        content: rawText.trim(),
        reason: '模型没有按约定格式返回，已把原始文本当作正文；确认无误后点「应用到正文」。',
        parseFailed: true,
        citations: [],
        provider: name,
        degraded,
        notice: noticeText,
        memoryRefs: memoryResult.refs,
        memoryDegraded: memoryResult.degraded,
      });
    }

    const payload = normalizeAction(parsed);

    // 同理：正文为空就别把它当成一次成功的改写交回去。
    // parsed 存在说明模型返回了有效 JSON（通常是 action=none），
    // 报"模型没有返回内容"会误导作者——模型有回应，只是没正文。
    if (!payload.content.trim()) {
      if (payload.reason.trim()) {
        payload.action = 'comment';
        payload.content = payload.reason.trim();
      } else {
        return res.status(502).json({
          code: 'AI_NO_BODY',
          error:
            'AI 没能给出可写入的正文（可能是指令不够明确）。请说明要改写哪段、改成什么样，再试一次。',
        });
      }
    }

    // 写回前的比例闸（服务端的一半，客户端还有同样一条）：
    // 改写/扩写/换语气/口语化这类动作应当保持原有信息量，
    // 返回的内容不到选区六成时，多半是模型截断或只回了摘要，直接拒收。
    // 缩写与续写本就允许变短/变长，不套这条。
    const KEEP_RATIO_ACTIONS = new Set(['rewrite', 'expand', 'tone', 'colloquialize']);
    if (KEEP_RATIO_ACTIONS.has(action) && payload.action === 'replace') {
      const visible = (s) => String(s || '').replace(/\s/g, '').length;
      const beforeLen = visible(selection);
      const afterLen = visible(payload.content);
      if (beforeLen >= 30 && afterLen < beforeLen * 0.6) {
        return res.status(422).json({
          code: 'AI_SHRUNK',
          error: `生成结果只有选区的 ${Math.round((afterLen / beforeLen) * 100)}%，可能被截断，已拒绝写回，原文保留。可以把选区缩小一点再试。`,
        });
      }
    }

    res.json({
      ...payload,
      provider: name,
      degraded,
      notice: noticeText,
      memoryRefs: memoryResult.refs,
      memoryDegraded: memoryResult.degraded,
    });
  } catch (err) {
    // 与 /chat 一致：不改原对象（中止抛的 DOMException 没有 message setter），
    // err 也可能不是对象。
    const rawCode = (err && err.code) || '';
    const rawName = (err && err.name) || '';
    console.error('AI inline 失败：', errorText(err));

    // 与 /chat 一致：超时不能混在 500 里笼统报，前端要能区分。
    if (rawCode === 'AI_TIMEOUT' || rawName === 'TimeoutError') {
      return res.status(504).json({
        code: 'AI_TIMEOUT',
        error: 'AI 这次超时了：等了很久都没有返回结果。可以把选区缩小一点再试。',
      });
    }
    if (rawCode === 'AI_ABORTED' || rawName === 'AbortError') {
      return res.status(499).json({ code: 'AI_ABORTED', error: '这次请求被中止了，没有拿到结果。' });
    }

    res.status(500).json({ error: errorText(err), code: rawCode || 'AI_PROVIDER_ERROR' });
  } finally {
    // 请求收尾必须摘掉监听：连接复用时 res 对象可能还活着，
    // 留着监听会在下一次 close 时误触一次中止。
    res.off('close', onClientGone);
  }
});

// ---------------------------------------------------------------------------
// GET /api/ai/roles
// ---------------------------------------------------------------------------
router.get('/roles', async (req, res) => {
  try {
    const list = await roles.listRoles(req.userId);
    const cfg = aiConfig.getConfig();
    // 用实际生效的 provider，而不是设置页里选的那个：
    // DeepSeek 没配 key 时会降级到 Ollama，而 Ollama 没有思考模式。
    let activeProvider = cfg.provider;
    try {
      activeProvider = resolveProvider(cfg).name;
    } catch (e) {
      // 一个可用 provider 都没有时保持原样，前端只是少显示一条提示
    }
    res.json(list.map((role) => decorateRole(role, cfg, activeProvider)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// POST /api/ai/prompts/:roleKey
// ---------------------------------------------------------------------------
router.post('/prompts/:roleKey', async (req, res) => {
  const { roleKey } = req.params;
  const { systemPrompt, temperature, model, thinking } = req.body || {};

  if (!systemPrompt || !String(systemPrompt).trim()) {
    return res.status(400).json({ error: '提示词不能为空' });
  }

  try {
    await roles.saveOverride(
      roleKey,
      {
        systemPrompt: String(systemPrompt),
        temperature: typeof temperature === 'number' ? temperature : undefined,
        model: typeof model === 'string' ? model.trim() : undefined,
        thinking: typeof thinking === 'boolean' ? thinking : undefined,
      },
      req.userId
    );
    const role = await roles.getRole(roleKey, req.userId);
    res.json(role);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/ai/prompts/:roleKey
// ---------------------------------------------------------------------------
router.delete('/prompts/:roleKey', async (req, res) => {
  try {
    await roles.clearOverride(req.params.roleKey, req.userId);
    const role = await roles.getRole(req.params.roleKey, req.userId);
    res.json(role);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
