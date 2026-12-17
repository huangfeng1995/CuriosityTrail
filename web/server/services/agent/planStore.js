'use strict';

/**
 * 章节拍表落库与复用（HP11 / P.8.2）。
 *
 * 目标只有一件事：重进同一章或重开写时不要再跑一遍规划。
 *
 * 复用不是无条件读旧行：规划时记下本章大纲与正文的指纹，只有两者都没变
 * 才算「计划仍有效」。正文改过、大纲改过都必须重排，否则写手会拿一份
 * 描述旧稿的节拍表去写新稿。
 *
 * 本模块不调用模型，也不认识 Express，方便单测。
 */

const crypto = require('crypto');
const { get, run } = require('../../database');

/** 只保留最近一次规划；被放弃（abandoned）的行不参与复用。 */
const REUSABLE_STATUSES = new Set(['draft', 'awaiting_choice', 'confirmed']);

function sha1(value) {
  return crypto.createHash('sha1').update(String(value || ''), 'utf8').digest('hex');
}

/**
 * 本章正文指纹。
 *
 * blocks 是正文的权威结构；空数组时退回 content。只做原文哈希，
 * 不做 trim/归一化：作者改了一个标点也应该视为正文变过。
 */
function bodyOf(chapter) {
  if (!chapter) return '';
  const blocks = String(chapter.blocks || '');
  if (blocks && blocks !== '[]') return blocks;
  return String(chapter.content || '');
}

function fingerprintOf(chapter) {
  return {
    outlineHash: sha1(String((chapter && chapter.outline) || '')),
    bodyHash: sha1(bodyOf(chapter)),
  };
}

async function readChapter(workId, chapterId) {
  return get(
    'SELECT outline, content, blocks FROM chapters WHERE id = ? AND work_id = ?',
    [chapterId, workId]
  );
}

/**
 * 读取可复用的拍表。
 *
 * @param {Object} params
 * @param {string} params.workId
 * @param {string} params.chapterId
 * @returns {Promise<{plan: Object, brief: Object|null, row: Object, stale: false}
 *                   | {plan: null, brief: null, row: Object|null, stale: boolean, reason: string}>}
 */
async function loadReusablePlan({ workId, chapterId } = {}) {
  if (!workId || !chapterId) {
    return { plan: null, brief: null, row: null, stale: false, reason: 'no_chapter' };
  }

  const chapter = await readChapter(workId, chapterId);
  if (!chapter) {
    return { plan: null, brief: null, row: null, stale: false, reason: 'no_chapter' };
  }

  const row = await get(
    `SELECT * FROM chapter_plans
     WHERE work_id = ? AND chapter_id = ?
     ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    [workId, chapterId]
  );
  if (!row || !REUSABLE_STATUSES.has(row.status)) {
    return { plan: null, brief: null, row: row || null, stale: false, reason: 'no_plan' };
  }

  const { outlineHash, bodyHash } = fingerprintOf(chapter);
  const outlineChanged = row.outline_hash !== outlineHash;
  const bodyChanged = row.body_hash !== bodyHash;
  if (outlineChanged || bodyChanged) {
    return {
      plan: null,
      brief: null,
      row,
      stale: true,
      reason: outlineChanged && bodyChanged ? 'outline+body_changed'
        : outlineChanged ? 'outline_changed' : 'body_changed',
    };
  }

  let plan = null;
  let brief = null;
  try {
    plan = JSON.parse(row.plan);
  } catch (e) {
    return { plan: null, brief: null, row, stale: true, reason: 'bad_plan_json' };
  }
  if (!plan || !Array.isArray(plan.beats) || !plan.beats.length) {
    return { plan: null, brief: null, row, stale: true, reason: 'empty_plan' };
  }
  if (row.brief) {
    try {
      brief = JSON.parse(row.brief);
    } catch (e) {
      brief = null;
    }
  }

  return { plan, brief, row, stale: false, reason: 'reused' };
}

/**
 * 保存本章最终采用的拍表（同一章只更新最近一行）。
 *
 * 写入时重新取一次指纹：规划期间作者可能改过大纲/正文，存最新的指纹
 * 才能让「下次是否复用」判断的是这一次真正看到的输入。
 */
async function saveChapterPlan({
  workId,
  chapterId,
  plan,
  brief = null,
  status = 'confirmed',
  options = [],
  chosen = null,
} = {}) {
  if (!workId || !chapterId || !plan) return null;

  const chapter = await readChapter(workId, chapterId);
  const { outlineHash, bodyHash } = fingerprintOf(chapter);
  const ts = new Date().toISOString();
  const planJson = JSON.stringify(plan);
  const briefJson = brief ? JSON.stringify(brief) : null;
  const optionsJson = JSON.stringify(Array.isArray(options) ? options : []);

  const existing = await get(
    `SELECT id FROM chapter_plans
     WHERE work_id = ? AND chapter_id = ?
     ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    [workId, chapterId]
  );

  if (existing) {
    await run(
      `UPDATE chapter_plans
       SET plan = ?, brief = ?, status = ?, options = ?, chosen = ?,
           outline_hash = ?, body_hash = ?, updated_at = ?
       WHERE id = ?`,
      [planJson, briefJson, status, optionsJson, chosen, outlineHash, bodyHash, ts, existing.id]
    );
    return existing.id;
  }

  const id = crypto.randomUUID();
  await run(
    `INSERT INTO chapter_plans
       (id, work_id, chapter_id, plan, brief, status, options, chosen,
        outline_hash, body_hash, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      workId,
      chapterId,
      planJson,
      briefJson,
      status,
      optionsJson,
      chosen,
      outlineHash,
      bodyHash,
      ts,
      ts,
    ]
  );
  return id;
}

/**
 * 从拍表里找暂停点（HP12）。
 *
 * 只有「决定」拍、标了 critical、且带 2–3 个选项时才停。
 * 这不是「所有章节都停下来」：没有关键抉择的章照旧一路写完。
 *
 * @param {Object} plan validateBeatPlan 归一化后的拍表
 * @returns {{beatId: string, goal: string, options: Array}|null}
 */
function pausePointOf(plan) {
  if (!plan || !Array.isArray(plan.beats)) return null;
  const beat = plan.beats.find(
    (item) =>
      item &&
      item.type === '决定' &&
      item.critical === true &&
      Array.isArray(item.options) &&
      item.options.length >= 2
  );
  if (!beat) return null;
  return {
    beatId: beat.id,
    goal: beat.goal || '',
    options: beat.options.slice(0, 3).map((option) => ({
      id: String(option.id),
      label: String(option.label),
      consequence: String(option.consequence),
    })),
  };
}

/** 解析库里的 options 列；坏数据按空清单处理，不让暂停面板渲染出半条选项。 */
function parseOptions(raw) {
  try {
    const list = JSON.parse(raw || '[]');
    if (!Array.isArray(list)) return [];
    return list
      .filter((item) => item && item.id && item.label && item.consequence)
      .slice(0, 3)
      .map((item) => ({
        id: String(item.id),
        label: String(item.label),
        consequence: String(item.consequence),
      }));
  } catch (e) {
    return [];
  }
}

function parsePlan(raw) {
  try {
    return JSON.parse(raw || 'null');
  } catch (e) {
    return null;
  }
}

/**
 * 作者选定一个选项，或直接按原计划放行。
 *
 * 不传 optionId（null/''）＝ 放行：状态同样转 confirmed，但不额外追加
 * 「本节拍已定」约束，写手按节拍表原样写。这样作者既能改方向，
 * 也能看一眼就让它往下走。
 *
 * @returns {{planId, status, option}|{error: string, options?: Array}}
 */
async function choosePlanOption({ workId, chapterId, planId, optionId } = {}) {
  if (!workId || !chapterId || !planId) return { error: 'not_found' };
  const row = await get(
    'SELECT * FROM chapter_plans WHERE id = ? AND work_id = ? AND chapter_id = ?',
    [planId, workId, chapterId]
  );
  if (!row) return { error: 'not_found' };
  if (row.status === 'abandoned') return { error: 'abandoned' };

  const options = parseOptions(row.options);
  const wanted = optionId === null || optionId === undefined ? '' : String(optionId);
  let option = null;
  if (wanted) {
    option = options.find((item) => item.id === wanted) || null;
    if (!option) return { error: 'bad_option', options };
  }

  const ts = new Date().toISOString();
  await run(
    "UPDATE chapter_plans SET status = 'confirmed', chosen = ?, updated_at = ? WHERE id = ?",
    [option ? option.id : null, ts, row.id]
  );
  return { planId: row.id, status: 'confirmed', option, options };
}

/**
 * 写手提问落库（信息不足时停一次）。
 *
 * 复用 chapter_plans 这一行：问题写进 plan JSON 的 writerAsk 字段，
 * 状态转 awaiting_choice。指纹不变（正文一个字没动），所以作者答完
 * 重新发起同一轮写作时仍然复用这份拍表，不会重新规划。
 */
async function saveWriterAsk({ workId, chapterId, plan, brief = null, questions = [] } = {}) {
  if (!workId || !chapterId || !plan) return null;
  if (!Array.isArray(questions) || !questions.length) return null;

  const nextPlan = {
    ...plan,
    writerAsk: {
      questions,
      askedAt: new Date().toISOString(),
      answers: null,
    },
  };
  return saveChapterPlan({
    workId,
    chapterId,
    plan: nextPlan,
    brief,
    status: 'awaiting_choice',
    options: [],
    chosen: null,
  });
}

/**
 * 取拍表里的写手提问；没有提问或结构坏了都按「没有」处理。
 *
 * @returns {{questions: Array, answers: Array|null, askedAt: string}|null}
 */
function writerAskOf(plan) {
  const ask = plan && typeof plan === 'object' ? plan.writerAsk : null;
  if (!ask || typeof ask !== 'object') return null;
  if (!Array.isArray(ask.questions) || !ask.questions.length) return null;
  return {
    questions: ask.questions,
    answers: Array.isArray(ask.answers) && ask.answers.length ? ask.answers : null,
    askedAt: String(ask.askedAt || ''),
  };
}

/**
 * 归一化作者的回答。
 *
 * 接受三种形状：[{id, answer}]、[{id, optionId, text}]、{Q1: '...'}。
 * 选项与自由输入同时给时拼成一句：选项原文 + 补充说明。
 *
 * @returns {{answers: Array, missing: string[]}}
 */
function normalizeWriterAnswers(questions, raw) {
  const byId = new Map();
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.entries(raw).map(([id, value]) => ({ id, answer: value }))
      : [];

  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const optionId = String(item.optionId || '').trim();
    const text = String(item.text ?? item.answer ?? '').trim();
    byId.set(id, { optionId, text });
  }

  const answers = [];
  const missing = [];
  for (const question of questions) {
    const id = String(question.id || '');
    const given = byId.get(id);
    const option = given && given.optionId
      ? (question.options || []).find((item) => String(item.id) === given.optionId)
      : null;
    if (given && given.optionId && !option) {
      return { answers: [], missing: [], badOption: id };
    }
    const parts = [];
    if (option) parts.push(String(option.label || '').trim());
    if (given && given.text) parts.push(given.text);
    const answer = parts.filter(Boolean).join('；补充：');
    if (!answer) {
      missing.push(id);
      continue;
    }
    answers.push({ id, question: String(question.question || ''), answer });
  }
  return { answers, missing };
}

/**
 * 作者回答写手的提问。
 *
 * 只改 chapter_plans 这一行：把答案写进 plan JSON 的 writerAsk.answers，
 * 状态转 confirmed。正文由作者紧接着发起的那一轮写作生成，
 * 恢复时答案会作为「作者补充事实」注入写手上下文。
 *
 * @returns {{planId, status, questions, answers}|{error: string, ...}}
 */
async function answerWriterAsk({ workId, chapterId, planId, answers } = {}) {
  if (!workId || !chapterId || !planId) return { error: 'not_found' };
  const row = await get(
    'SELECT * FROM chapter_plans WHERE id = ? AND work_id = ? AND chapter_id = ?',
    [planId, workId, chapterId]
  );
  if (!row) return { error: 'not_found' };
  if (row.status === 'abandoned') return { error: 'abandoned' };

  const plan = parsePlan(row.plan);
  const ask = writerAskOf(plan);
  if (!ask) return { error: 'no_ask' };

  const normalized = normalizeWriterAnswers(ask.questions, answers);
  if (normalized.badOption) {
    return { error: 'bad_option', questionId: normalized.badOption, questions: ask.questions };
  }
  if (normalized.missing.length) {
    return { error: 'incomplete', missing: normalized.missing, questions: ask.questions };
  }

  const nextPlan = {
    ...plan,
    writerAsk: { ...plan.writerAsk, answers: normalized.answers },
  };
  const ts = new Date().toISOString();
  await run(
    "UPDATE chapter_plans SET plan = ?, status = 'confirmed', chosen = NULL, updated_at = ? WHERE id = ?",
    [JSON.stringify(nextPlan), ts, row.id]
  );
  return {
    planId: row.id,
    status: 'confirmed',
    questions: ask.questions,
    answers: normalized.answers,
  };
}

/**
 * 读本章最近一份事件链（供作者查看/修改）。
 *
 * 与 loadReusablePlan 不同：这里不看正文/大纲指纹，也不要求状态可复用。
 * 作者只是想看一眼 AI 拟过的事件链时，即使大纲改过、计划已过期，
 * 也应该能看到最近那一版；是否还能继续用由 `reusable` 字段告诉前端。
 */
async function getChapterPlan({ workId, chapterId } = {}) {
  if (!workId || !chapterId) return { plan: null, row: null, reusable: false };
  const row = await get(
    `SELECT * FROM chapter_plans
     WHERE work_id = ? AND chapter_id = ?
     ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
    [workId, chapterId]
  );
  if (!row) return { plan: null, row: null, reusable: false };

  const plan = parsePlan(row.plan);
  if (!plan || !Array.isArray(plan.beats)) {
    return { plan: null, row, reusable: false, reason: 'bad_plan_json' };
  }

  // 指纹只用于判断「直接写下一章时会不会复用它」，不影响展示。
  const chapter = await readChapter(workId, chapterId);
  const fingerprints = chapter ? fingerprintOf(chapter) : null;
  const reusable =
    Boolean(fingerprints) &&
    REUSABLE_STATUSES.has(row.status) &&
    row.outline_hash === fingerprints.outlineHash &&
    row.body_hash === fingerprints.bodyHash;

  return {
    plan,
    row,
    reusable,
    status: row.status,
    source: plan.chainSource || (plan.planMode === 'outline' ? 'outline' : 'draft'),
    updatedAt: row.updated_at,
  };
}

/**
 * 保存作者亲手改过的事件链。
 *
 * 只接受结构完整的 beats：每拍有 id、目标与事件内容。作者改的是
 * 「这一章先发生什么、后发生什么、每拍要改变什么」，不是替模型补全
 * 规划字段；缺的字段由调用方用现有拍表或默认值补齐。
 *
 * 保存后状态转 confirmed、清空 chosen（旧选项可能已经不适用），
 * 并把正文/大纲指纹更新为当前值：下一轮写作直接复用作者改过的版本，
 * 不会悄悄重新规划覆盖掉他的修改。
 */
async function updateChapterPlan({ workId, chapterId, planId, plan } = {}) {
  if (!workId || !chapterId || !planId) return { error: 'not_found' };
  if (typeof planId !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(planId)) {
    return { error: 'not_found' };
  }
  const row = await get(
    'SELECT * FROM chapter_plans WHERE id = ? AND work_id = ? AND chapter_id = ?',
    [planId, workId, chapterId]
  );
  if (!row) return { error: 'not_found' };
  if (row.status === 'abandoned') return { error: 'abandoned' };

  const current = parsePlan(row.plan) || {};
  const incoming = plan && typeof plan === 'object' ? plan : {};
  const rawBeats = Array.isArray(incoming.beats) ? incoming.beats : null;
  if (!rawBeats || rawBeats.length < 4 || rawBeats.length > 8) {
    return { error: 'bad_beats', message: '事件链需要 4–8 拍' };
  }

  const previousBeats = Array.isArray(current.beats) ? current.beats : [];
  const previousById = new Map(previousBeats.map((beat) => [String(beat.id), beat]));
  const seenIds = new Set();
  const beats = [];
  for (let i = 0; i < rawBeats.length; i += 1) {
    const raw = rawBeats[i] || {};
    const id = String(raw.id || `B${i + 1}`).trim() || `B${i + 1}`;
    if (seenIds.has(id)) {
      return { error: 'bad_beats', message: `第 ${i + 1} 拍的编号重复了` };
    }
    seenIds.add(id);
    const previous = previousById.get(id) || {};
    const goal = String(raw.goal ?? previous.goal ?? '').trim();
    if (!goal) {
      return { error: 'bad_beats', message: `第 ${i + 1} 拍还没有写「这一拍要达成什么」` };
    }
    const paragraphs = Number(raw.paragraphs);
    const wordShare = Number(raw.wordShare);
    beats.push({
      ...previous,
      ...raw,
      id,
      goal,
      function: String(raw.function ?? previous.function ?? '').slice(0, 20),
      obstacle: String(raw.obstacle ?? previous.obstacle ?? '').trim(),
      cost: String(raw.cost ?? previous.cost ?? '').trim(),
      infoGain: String(raw.infoGain ?? previous.infoGain ?? '').trim(),
      endHook: String(raw.endHook ?? previous.endHook ?? '').trim(),
      type: String(raw.type ?? previous.type ?? '行动'),
      paragraphs: Number.isFinite(paragraphs) && paragraphs > 0
        ? Math.round(paragraphs)
        : previous.paragraphs || 10,
      wordShare: Number.isFinite(wordShare) ? wordShare : previous.wordShare || 0,
    });
  }

  // 新增/删除拍之后，旧份额相加不再是 100%，新拍还可能是 0。
  // 这时按各拍段落数重新分摊全章篇幅；只是改文字、拍数没变时，
  // 保留模型/作者原来的轻重分配，不擅自改动。
  const rawCountChanged = rawBeats.length !== previousBeats.length;
  const shareTotal = beats.reduce((sum, beat) => sum + (Number(beat.wordShare) || 0), 0);
  const sharesInvalid = !Number.isFinite(shareTotal) || shareTotal < 95 || shareTotal > 105;
  if (rawCountChanged || sharesInvalid) {
    const weights = beats.map((beat) => Math.max(1, beat.paragraphs || 1));
    const totalWeight = weights.reduce((sum, value) => sum + value, 0);
    let allocated = 0;
    for (let i = 0; i < beats.length; i += 1) {
      if (i === beats.length - 1) {
        beats[i].wordShare = Math.round((100 - allocated) * 10) / 10;
      } else {
        const share = Math.round((weights[i] / totalWeight) * 1000) / 10;
        beats[i].wordShare = share;
        allocated = Math.round((allocated + share) * 10) / 10;
      }
    }
  }

  const nextPlan = {
    ...current,
    ...incoming,
    beats,
    // 作者改过之后，它就是「已确认的事件链」，不再标成 AI 草稿。
    // origin 保留它最初是按大纲拆的还是 AI 起草的，便于排查，不影响展示。
    origin: current.chainSource || current.planMode || 'draft',
    chainSource: 'confirmed',
    revisedByAuthor: true,
    revisedAt: new Date().toISOString(),
  };
  delete nextPlan.functionMissing;
  delete nextPlan.functionReasonMissing;
  delete nextPlan.shareMissing;

  const chapter = await readChapter(workId, chapterId);
  const { outlineHash, bodyHash } = fingerprintOf(chapter);
  const ts = new Date().toISOString();
  await run(
    `UPDATE chapter_plans
     SET plan = ?, status = 'confirmed', chosen = NULL,
         outline_hash = ?, body_hash = ?, updated_at = ?
     WHERE id = ?`,
    [JSON.stringify(nextPlan), outlineHash, bodyHash, ts, row.id]
  );

  return { planId: row.id, status: 'confirmed', plan: nextPlan, updatedAt: ts };
}

/** 作者放弃这次规划：不写正文，计划行留档但不再参与复用。 */
async function abandonChapterPlan({ workId, chapterId, planId } = {}) {
  if (!workId || !chapterId || !planId) return { error: 'not_found' };
  const row = await get(
    'SELECT id FROM chapter_plans WHERE id = ? AND work_id = ? AND chapter_id = ?',
    [planId, workId, chapterId]
  );
  if (!row) return { error: 'not_found' };
  await run(
    "UPDATE chapter_plans SET status = 'abandoned', updated_at = ? WHERE id = ?",
    [new Date().toISOString(), row.id]
  );
  return { planId: row.id, status: 'abandoned' };
}

module.exports = {
  fingerprintOf,
  loadReusablePlan,
  saveChapterPlan,
  pausePointOf,
  parseOptions,
  choosePlanOption,
  // 写手提问：落库、取回、记录作者回答
  saveWriterAsk,
  writerAskOf,
  normalizeWriterAnswers,
  answerWriterAsk,
  getChapterPlan,
  updateChapterPlan,
  abandonChapterPlan,
};
