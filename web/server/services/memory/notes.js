'use strict';

/**
 * 长期记忆台账（作者可见、可清理）。
 *
 * 和 memory_chunks 的分工：
 *   - memory_chunks 是向量召回的台账，负责「从这部作品的历史里翻出相关片段」；
 *   - memories 是**作者能看见的长期记忆**，负责两类东西：
 *       通用型：跨作品的长期偏好（冷峻白描、不要现代词、每章 5000 字），
 *               work_id 为空，每次生成都常驻注入；
 *       专用型：作品 / 章节 / 人物 / 情节相关的记忆，必须记录来源，
 *               只在来源相关时注入。
 *
 * 三条硬规则：
 *   1. 专用记忆没有来源就不写。来源找不到（已删）直接丢弃，不做降级。
 *   2. 来源删除 / 正文清空时标成 invalid，检索与注入都不再用；通用记忆不受影响。
 *   3. 作者删掉的条目光标墓碑：同一条内容不会再被下一次抽取写回来。
 */

const crypto = require('crypto');
const { all, get, run } = require('../../database');
const tx = require('./transaction');

/** 单条记忆的长度上限。记忆是提示词里的硬约束，不能变成一段小作文。 */
const MAX_TEXT = 240;

/** 注入时的分组条数上限。通用偏好要留足位置，来源记忆按来源各留几条。 */
const LIMITS = {
  general: 12,
  work: 6,
  chapter: 6,
  character: 6,
  plot: 4,
};

const SCOPES = ['general', 'work', 'chapter', 'character', 'plot'];
const SOURCE_TYPES = ['', 'work', 'chapter', 'character', 'plot'];

/** 场景标签。前端筛选与注入段落共用同一套中文。 */
const SCOPE_LABELS = {
  general: '通用',
  work: '作品',
  chapter: '章节',
  character: '人物',
  plot: '情节',
};

/** 寒暄 / 空话，不值得记。 */
const IRRELEVANT_RE = /^(好的|好|嗯|哦|噢|继续|收到|谢谢|可以|行|明白|知道了|没问题)[。！？!?.，,\s]*$/;

/** 一次性细节：这一轮用完就作废，不该进长期记忆。 */
const ONE_OFF_RE = /(刚才|这次|这一回|暂时|临时|先这样|随便写写|试试看|今天先)/;

/** 本章专用：带「本章 / 这一章」的指令属于章节记忆，不是通用偏好。 */
const CHAPTER_RE = /(本章|这一章|这章)/;

/**
 * 通用偏好的强信号。
 *
 * 宁可漏判（落到作品记忆）也不要把作品事实误升成跨作品偏好：
 * 一条错误的通用偏好会污染作者以后写的每一部作品。
 */
const GENERAL_RE =
  /(不要|别用|别再|别出现|必须|一律|统一|始终|通篇|全篇|每章|每节|每次写|保持|禁止|白描|文风|口吻|语感|人称|字数|写作风格|冷峻|克制)/;

/** 规范化：折叠空白、去首尾、截断。 */
function normalizeText(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT);
}

/** 内容指纹。去重与墓碑都用它。 */
function hashText(text) {
  return crypto.createHash('sha1').update(normalizeText(text)).digest('hex');
}

/** 对话原文块里的说话人前缀。墓碑匹配要把它剥掉再比对。 */
const SPEAKER_PREFIX_RE = /^(作者|AI|ai)[：:]\s*/;

/**
 * 读某用户全部墓碑 hash。
 *
 * 墓碑只存 hash、不存原文（隐私与体积考虑），所以历史条目不能直接拿文本比对。
 *
 * @param {object} params
 * @param {string} params.userId
 * @returns {Promise<Set<string>>}
 */
async function tombstoneHashes({ userId }) {
  if (!userId) return new Set();
  const rows = await all('SELECT content_hash FROM memory_tombstones WHERE user_id = ?', [userId]);
  return new Set(rows.map((row) => String(row.content_hash || '')).filter(Boolean));
}

/**
 * 从召回块正文重建「当年被删除的那条」的候选 hash。
 *
 * 为什么历史条目还能匹配：墓碑的 hash 是 normalizeText 后截 240 字，
 * 而手动「记入记忆」的台账文本就是同一段正文的同一份规范化结果。
 * 所以按块类型还原候选文本，再算同一个 hash，就能认出「这条块正是当年删掉的那条」。
 *
 * 局限（如实说明）：自动抽取的通用/专用记忆只落在台账、不进召回块，
 * 删除它们本来就不会漏到召回里；这里覆盖的是手动记入后又被删除的历史内容。
 *
 * @param {object} params
 * @param {string} params.sourceType
 * @param {string} params.content
 * @returns {Set<string>}
 */
function tombstoneCandidates({ sourceType, content }) {
  const hashes = new Set();
  const push = (text) => {
    const clean = normalizeText(text);
    if (clean) hashes.add(hashText(clean));
  };

  const raw = String(content || '');
  if (sourceType === 'conv_manual') {
    // 手动层：块正文就是点「记入记忆」时的那条消息全文。
    push(raw);
    return hashes;
  }
  if (sourceType === 'conv_raw' || sourceType === 'conv_fact') {
    for (const line of raw.split(/\n+/)) {
      push(line);
      // 原文层每一行带「作者：/AI：」前缀，剥掉后才是当时存进台账的正文。
      push(line.replace(SPEAKER_PREFIX_RE, ''));
    }
  }
  return hashes;
}

/**
 * 这个召回块是否命中历史墓碑。
 *
 * @param {object} params
 * @param {string} params.sourceType
 * @param {string} params.content 台账里的块正文（权威值，不用向量库回传的）
 * @param {Set<string>} params.hashes 墓碑 hash 集合
 * @returns {boolean}
 */
function chunkMatchesTombstone({ sourceType, content, hashes }) {
  if (!hashes || !hashes.size) return false;
  for (const hash of tombstoneCandidates({ sourceType, content })) {
    if (hashes.has(hash)) return true;
  }
  return false;
}

/**
 * 规则分类：通用 / 作品 / 章节 / 一次性 / 无关。
 *
 * 模型不可用时靠它保守处理；模型可用时也用它兜底——
 * 模型把「刚才说的那句」标成通用偏好，会被这里拦下来。
 *
 * @param {string} raw
 * @returns {'general'|'work'|'chapter'|'oneoff'|'irrelevant'}
 */
function classifyText(raw) {
  const text = normalizeText(raw);
  if (!text) return 'irrelevant';
  if (IRRELEVANT_RE.test(text)) return 'irrelevant';
  if (CHAPTER_RE.test(text)) return 'chapter';
  if (GENERAL_RE.test(text)) return 'general';
  if (ONE_OFF_RE.test(text)) return 'oneoff';
  return 'work';
}

/**
 * 模型不可用时的保守抽取：只留作者写明白的长期偏好。
 *
 * 不做任何推断——「已确认事实」需要来源才能确认，拿不到模型时宁可少记。
 *
 * @param {string} userText
 * @returns {Array<{text: string, scope: 'general'}>}
 */
function conservativeItems(userText) {
  const sentences = String(userText || '')
    .split(/[。！？!?；;\n]+/)
    .map((line) => normalizeText(line))
    .filter(Boolean);

  const seen = new Set();
  const items = [];
  for (const sentence of sentences) {
    if (classifyText(sentence) !== 'general') continue;
    if (sentence.length < 6) continue;
    if (seen.has(sentence)) continue;
    seen.add(sentence);
    items.push({ text: sentence, scope: 'general', sourceName: '' });
    if (items.length >= 5) break;
  }
  return items;
}

/** 来源是否还在。用来挡掉「明显来自已删内容」的提取结果。 */
async function sourceExists({ userId, workId, sourceType, sourceId }) {
  if (!sourceType || !sourceId) return false;
  if (sourceType === 'work') {
    return Boolean(
      await get('SELECT 1 AS x FROM works WHERE id = ? AND user_id = ?', [sourceId, userId])
    );
  }
  if (sourceType === 'chapter') {
    return Boolean(
      await get(
        `SELECT 1 AS x FROM chapters c JOIN works w ON w.id = c.work_id
         WHERE c.id = ? AND w.user_id = ?`,
        [sourceId, userId]
      )
    );
  }
  if (sourceType === 'character') {
    return Boolean(
      await get(
        `SELECT 1 AS x FROM characters c JOIN works w ON w.id = c.work_id
         WHERE c.id = ? AND w.user_id = ?`,
        [sourceId, userId]
      )
    );
  }
  if (sourceType === 'plot') {
    return Boolean(
      await get(
        `SELECT 1 AS x FROM plot_cards p JOIN works w ON w.id = p.work_id
         WHERE p.id = ? AND w.user_id = ?`,
        [sourceId, userId]
      )
    );
  }
  return false;
}

/**
 * 把模型给的 scope / sourceName 解析成具体来源。
 *
 * 解析不出来返回 null，调用方直接丢弃这一条。
 * 不做「找不到人物就降级成作品记忆」——那条记忆可能来自已经删掉的人物，
 * 降级会让它在别处复活。
 */
function resolveSource({ scope, sourceName }, ctx) {
  const name = String(sourceName || '').trim();

  if (scope === 'general') {
    return { scope: 'general', sourceType: '', sourceId: '' };
  }

  if (scope === 'work') {
    if (!ctx.workId) return null;
    return { scope: 'work', sourceType: 'work', sourceId: ctx.workId };
  }

  if (scope === 'chapter') {
    if (!ctx.chapterId) return null;
    return { scope: 'chapter', sourceType: 'chapter', sourceId: ctx.chapterId };
  }

  if (scope === 'character') {
    if (!name) return null;
    const hit = ctx.characters.find((row) => {
      const aliases = String(row.aliases || '')
        .split(/[,，、;；|/\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      return row.name === name || aliases.includes(name);
    });
    if (!hit) return null;
    return { scope: 'character', sourceType: 'character', sourceId: hit.id };
  }

  if (scope === 'plot') {
    if (!name) return null;
    const hit = ctx.plotCards.find(
      (row) => row.title === name || String(row.title || '').includes(name)
    );
    if (!hit) return null;
    return { scope: 'plot', sourceType: 'plot', sourceId: hit.id };
  }

  return null;
}

/** 这一条是否被作者删过。删过的内容不允许被抽取写回来。 */
async function isTombstoned(userId, hash) {
  const row = await get(
    'SELECT 1 AS x FROM memory_tombstones WHERE user_id = ? AND content_hash = ?',
    [userId, hash]
  );
  return Boolean(row);
}

async function addTombstone(userId, hash) {
  await run(
    'INSERT OR IGNORE INTO memory_tombstones (user_id, content_hash, created_at) VALUES (?, ?, ?)',
    [userId, hash, new Date().toISOString()]
  );
}

/**
 * 记一条记忆来源。
 *
 * 一条记忆可以挂多个来源：同一句偏好可能来自两条不同的回答。
 * 重新生成时只回收「这条消息派生的、且没有别的来源」的记忆，
 * 所以来源必须逐条落库，不能只留一个 message_id 字段。
 *
 * @param {object} params
 * @param {string} params.memoryId
 * @param {string} params.userId
 * @param {string} [params.workId]
 * @param {'message'|'chapter'|'manual'} params.sourceKind
 * @param {string} params.sourceId
 * @param {'extract'|'manual'} params.origin
 */
async function addProvenance({ memoryId, userId, workId = '', sourceKind, sourceId, origin }) {
  if (!memoryId || !userId || !sourceKind || !sourceId) return;
  await run(
    `INSERT OR IGNORE INTO memory_provenance
       (memory_id, user_id, work_id, source_kind, source_id, origin, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [memoryId, userId, workId || '', sourceKind, sourceId, origin, new Date().toISOString()]
  );
}

/**
 * 取一条记忆的 id（按去重键）。
 *
 * `INSERT OR IGNORE` 命中已有行时拿不到 id，但来源还是要记在它身上，
 * 所以按唯一键回查一次。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.workId
 * @param {string} params.scope
 * @param {string} params.sourceType
 * @param {string} params.sourceId
 * @param {string} params.hash
 * @returns {Promise<{id: string, origin: string}|null>}
 */
function findMemoryByKey({ userId, workId, scope, sourceType, sourceId, hash }) {
  return get(
    `SELECT id, origin FROM memories
     WHERE user_id = ? AND IFNULL(work_id, '') = ? AND scope = ?
       AND source_type = ? AND source_id = ? AND content_hash = ?`,
    [userId, scope === 'general' ? '' : workId || '', scope, sourceType, sourceId, hash]
  );
}

/**
 * 批量写入抽取结果。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} [params.workId]
 * @param {string} [params.chapterId]
 * @param {Array<{text: string, scope?: string, sourceName?: string}>} params.items
 * @param {string} [params.origin] manual | extract | rule
 * @param {string} [params.sourceMessageId] 这一轮助手消息 id（来源追踪用）
 * @returns {Promise<{recorded: number, dropped: number, vectorTexts: string[]}>}
 *   vectorTexts 是「作品级、不写台账」的条目：调用方继续走原来的向量事实层。
 */
async function recordItems({
  userId,
  workId = '',
  chapterId = '',
  items,
  origin = 'extract',
  sourceMessageId = '',
}) {
  const list = Array.isArray(items) ? items : [];
  if (!userId || !list.length) return { recorded: 0, dropped: 0, vectorTexts: [] };

  const ctx = {
    workId: workId || '',
    chapterId: chapterId || '',
    characters: [],
    plotCards: [],
  };
  if (workId) {
    const work = await get('SELECT id FROM works WHERE id = ? AND user_id = ?', [workId, userId]);
    if (!work) ctx.workId = '';
    ctx.characters = await all(
      'SELECT id, name, aliases FROM characters WHERE work_id = ?',
      [workId]
    );
    ctx.plotCards = await all(
      'SELECT id, title FROM plot_cards WHERE work_id = ? AND (stale IS NULL OR stale = 0)',
      [workId]
    );
  }

  const ts = new Date().toISOString();
  let recorded = 0;
  let dropped = 0;
  const vectorTexts = [];

  for (const raw of list) {
    const text = normalizeText(raw && raw.text);
    const rule = classifyText(text);
    if (!text || rule === 'irrelevant' || rule === 'oneoff') {
      dropped += 1;
      continue;
    }

    const modelScope = SCOPES.includes(raw && raw.scope) ? raw.scope : '';
    let scope = modelScope || rule;
    // 规则判定为本章、模型却说是通用偏好：信规则，落到章节记忆。
    if (rule === 'chapter' && scope === 'general') scope = 'chapter';

    const resolved = resolveSource(
      { scope, sourceName: raw && (raw.sourceName || raw.source) },
      ctx
    );
    if (!resolved) {
      dropped += 1;
      continue;
    }
    if (
      resolved.sourceType &&
      !(await sourceExists({
        userId,
        workId,
        sourceType: resolved.sourceType,
        sourceId: resolved.sourceId,
      }))
    ) {
      dropped += 1;
      continue;
    }

    const hash = hashText(text);
    if (await isTombstoned(userId, hash)) {
      dropped += 1;
      continue;
    }

    if (resolved.scope === 'work') {
      // 作品级事实继续走向量事实层：台账里再存一份会在上下文里重复出现。
      vectorTexts.push(text);
      continue;
    }

    const memoryId = crypto.randomUUID();
    const result = await run(
      `INSERT OR IGNORE INTO memories
         (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
          status, invalid_reason, origin, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?)`,
      [
        memoryId,
        userId,
        resolved.scope === 'general' ? null : workId || null,
        resolved.scope,
        resolved.sourceType,
        resolved.sourceId,
        text,
        hash,
        origin,
        ts,
        ts,
      ]
    );

    const provOrigin = origin === 'manual' ? 'manual' : 'extract';
    const sameKey = {
      userId,
      workId,
      scope: resolved.scope,
      sourceType: resolved.sourceType,
      sourceId: resolved.sourceId,
      hash,
    };

    if (result.changes) {
      recorded += 1;
      // 新行：来源直接挂在刚生成的 id 上
      if (sourceMessageId) {
        await addProvenance({
          memoryId,
          userId,
          workId,
          sourceKind: 'message',
          sourceId: sourceMessageId,
          origin: provOrigin,
        });
      }
    } else {
      dropped += 1;
      // 命中已有行：内容没变，但「这条记忆是谁带来的」必须补上，
      // 否则重新生成时回收不到它（同一句话来自两条回答就是这种情况）。
      const existing = await findMemoryByKey(sameKey);
      if (existing && sourceMessageId) {
        if (provOrigin === 'manual' && existing.origin !== 'manual') {
          // 作者手动记入过这句：升格成 manual，重新生成不再回收
          await run('UPDATE memories SET origin = ?, updated_at = ? WHERE id = ?', [
            'manual',
            ts,
            existing.id,
          ]);
        }
        await addProvenance({
          memoryId: existing.id,
          userId,
          workId,
          sourceKind: 'message',
          sourceId: sourceMessageId,
          origin: provOrigin,
        });
      }
    }
  }

  return { recorded, dropped, vectorTexts };
}

/**
 * 手动「记入记忆」：只有明确的长期偏好才额外进台账。
 *
 * 其余内容照旧走 conv_manual 向量层——手动记住的东西作者能在对话里看见，
 * 不需要在台账里再列一遍。
 */
async function recordManualMessage({ userId, workId = '', chapterId = '', text, sourceMessageId = '' }) {
  if (classifyText(text) !== 'general') return 0;
  const result = await recordItems({
    userId,
    workId,
    chapterId,
    items: [{ text, scope: 'general' }],
    origin: 'manual',
    sourceMessageId,
  });
  return result.recorded;
}

/**
 * 手动新建一条记忆（管理面板用）。
 *
 * 只接受能校验住来源的写入：通用不要来源，专用必须给来源且来源属于当前用户。
 */
async function createManual({ userId, workId = '', scope, sourceType = '', sourceId = '', text }) {
  const clean = normalizeText(text);
  if (!clean) return { error: '内容不能为空' };
  if (!SCOPES.includes(scope)) return { error: '作用域不合法' };

  if (scope === 'general') {
    const hash = hashText(clean);
    if (await isTombstoned(userId, hash)) return { error: '这条内容已被删除，不能重新添加' };
    const memoryId = crypto.randomUUID();
    const result = await run(
      `INSERT OR IGNORE INTO memories
         (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
          status, invalid_reason, origin, created_at, updated_at)
       VALUES (?, ?, NULL, 'general', '', '', ?, ?, 'active', '', 'manual', ?, ?)`,
      [memoryId, userId, clean, hash, new Date().toISOString(), new Date().toISOString()]
    );
    if (!result.changes) return { error: '这条记忆已经存在' };
    await addProvenance({
      memoryId,
      userId,
      workId: '',
      sourceKind: 'manual',
      sourceId: 'panel',
      origin: 'manual',
    });
    return { ok: true };
  }

  if (!workId) return { error: '缺少作品' };
  if (!SOURCE_TYPES.includes(sourceType) || sourceType === '') {
    return { error: '专用记忆必须记录来源' };
  }
  if (!(await sourceExists({ userId, workId, sourceType, sourceId }))) {
    return { error: '来源不存在或已被删除' };
  }
  if (scope !== sourceType) return { error: '作用域与来源类型必须一致' };

  const hash = hashText(clean);
  if (await isTombstoned(userId, hash)) return { error: '这条内容已被删除，不能重新添加' };
  const ts = new Date().toISOString();
  const memoryId = crypto.randomUUID();
  const result = await run(
    `INSERT OR IGNORE INTO memories
       (id, user_id, work_id, scope, source_type, source_id, text, content_hash,
        status, invalid_reason, origin, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', '', 'manual', ?, ?)`,
    [memoryId, userId, workId, scope, sourceType, sourceId, clean, hash, ts, ts]
  );
  if (!result.changes) return { error: '这条记忆已经存在' };
  await addProvenance({
    memoryId,
    userId,
    workId,
    sourceKind: 'manual',
    sourceId: 'panel',
    origin: 'manual',
  });
  return { ok: true };
}

/** 列表（管理面板）。workId 传入时只给「这部作品 + 通用」，绝不串作品。 */
async function list({ userId, workId = '', scope = '', chapterId = '', status = '' }) {
  let sql = `SELECT m.*,
      CASE m.source_type
        WHEN 'chapter' THEN (SELECT '第 ' || ch.seq || ' 章·' || ch.title FROM chapters ch WHERE ch.id = m.source_id)
        WHEN 'character' THEN (SELECT ch.name FROM characters ch WHERE ch.id = m.source_id)
        WHEN 'plot' THEN (SELECT p.title FROM plot_cards p WHERE p.id = m.source_id)
        WHEN 'work' THEN '整部作品'
        ELSE ''
      END AS source_label
    FROM memories m
    WHERE m.user_id = ?`;
  const params = [userId];

  if (workId) {
    sql += ' AND (m.work_id = ? OR m.work_id IS NULL)';
    params.push(workId);
  }
  if (SCOPES.includes(scope)) {
    sql += ' AND m.scope = ?';
    params.push(scope);
  }
  if (chapterId) {
    sql += " AND m.source_type = 'chapter' AND m.source_id = ?";
    params.push(chapterId);
  }
  if (status === 'active' || status === 'invalid') {
    sql += ' AND m.status = ?';
    params.push(status);
  }

  sql += " ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END, CASE m.scope WHEN 'general' THEN 0 ELSE 1 END, m.updated_at DESC";

  return all(sql, params);
}

/** 注入用：通用偏好 + 与当前章节/人物/情节卡相关的来源记忆。 */
async function loadForContext({ userId, workId = '', chapterId = '', characterIds = [] }) {
  if (!userId) return [];

  const conditions = ["(m.scope = 'general' AND m.status = 'active')"];
  const params = [userId];

  if (workId) {
    const inner = ["m.source_type = 'work'"];
    const innerParams = [];
    if (chapterId) {
      inner.push("(m.source_type = 'chapter' AND m.source_id = ?)");
      innerParams.push(chapterId);
    }
    if (characterIds.length) {
      inner.push(
        `(m.source_type = 'character' AND m.source_id IN (${characterIds.map(() => '?').join(',')}))`
      );
      innerParams.push(...characterIds);
    }
    inner.push(
      `(m.source_type = 'plot' AND EXISTS (
         SELECT 1 FROM plot_cards p
         WHERE p.id = m.source_id AND p.work_id = ?
           AND (p.stale IS NULL OR p.stale = 0)
           AND (p.chapter_id IS NULL OR p.chapter_id = ?)
       ))`
    );
    innerParams.push(workId, chapterId || '');

    conditions.push(`(m.work_id = ? AND m.status = 'active' AND (${inner.join(' OR ')}))`);
    params.push(workId, ...innerParams);
  }

  const rows = await all(
    `SELECT m.*,
        CASE m.source_type
          WHEN 'chapter' THEN (SELECT '第 ' || ch.seq || ' 章·' || ch.title FROM chapters ch WHERE ch.id = m.source_id)
          WHEN 'character' THEN (SELECT ch.name FROM characters ch WHERE ch.id = m.source_id)
          WHEN 'plot' THEN (SELECT p.title FROM plot_cards p WHERE p.id = m.source_id)
          WHEN 'work' THEN '整部作品'
          ELSE ''
        END AS source_label
      FROM memories m
      WHERE m.user_id = ? AND (${conditions.join(' OR ')})
      ORDER BY CASE m.scope WHEN 'general' THEN 0 ELSE 1 END, m.updated_at DESC`,
    params
  );

  const counts = { general: 0, work: 0, chapter: 0, character: 0, plot: 0 };
  const notes = [];
  for (const row of rows) {
    const limit = LIMITS[row.scope] || 0;
    if (!limit) continue;
    if ((counts[row.scope] || 0) >= limit) continue;
    counts[row.scope] += 1;

    let label = SCOPE_LABELS[row.scope] || '记忆';
    if (row.source_label) label = `${label}·${row.source_label}`;
    notes.push({ id: row.id, scope: row.scope, label, text: row.text });
  }
  return notes;
}

/** 渲染成提示词段落；没有条目时返回空串。 */
function formatForContext(notes) {
  if (!Array.isArray(notes) || !notes.length) return '';
  const lines = notes.map((note) => `- 〔${note.label}〕${note.text}`);
  return `## 长期记忆（通用偏好与来源记忆）\n${lines.join('\n')}`;
}

/**
 * 来源没了：把挂在它下面的专用记忆标成 invalid。
 *
 * 不删行：作者还能在管理面板看到「这条因为来源删除已失效」，
 * 需要的话可以手动清理。
 */
async function invalidateBySource({ userId, sourceType, sourceId, reason = '来源已删除' }) {
  if (!userId || !sourceType || !sourceId) return 0;
  const result = await run(
    `UPDATE memories SET status = 'invalid', invalid_reason = ?, updated_at = ?
     WHERE user_id = ? AND source_type = ? AND source_id = ? AND status = 'active'`,
    [reason, new Date().toISOString(), userId, sourceType, sourceId]
  );
  return result.changes || 0;
}

/** 只用于「内容是否出现在块里」的比较：忽略所有空白差异。 */
function compactText(text) {
  return String(text == null ? '' : text).replace(/\s+/g, '');
}

/**
 * 删除台账条目时，把它在对话召回块里的同一份内容一并挡掉。
 *
 * 为什么需要这一步：台账和召回块是两套账。通用偏好 / 来源记忆同时被写进
 * conv_raw、conv_fact、conv_manual 三层的块里；只删台账行、只落墓碑，
 * 召回侧照样能把这些块翻出来，写手的「记忆参考」就会带上刚删掉的内容。
 *
 * 边界（不误删）：
 *   - 只沿着 memory_provenance 的消息来源找块，不做全库文本搜索——
 *     章节正文里恰好有同一句话，那是作者仍在写的内容，不能连带清掉；
 *   - 块内容里必须**真的包含**这条记忆的文本才挡，挡的是同一个声音；
 *   - 只写排除行，不删块、不删向量：作者仍能在「AI 自动记忆」里看到并撤销。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {Array<{id: string, text: string}>} params.rows 即将删除的记忆行
 * @returns {Promise<number>} 新写入的排除行数
 */
async function excludeDerivedChunks({ userId, rows }) {
  const list = Array.isArray(rows) ? rows : [];
  if (!userId || !list.length) return 0;

  let blocked = 0;
  for (const row of list) {
    const text = compactText(row && row.text);
    if (!text) continue;

    // 只有「这一轮对话抽取/手动记入」的记忆才有对应的召回块。
    // 面板手填的记忆没有消息来源，删行即可。
    const provs = await all(
      `SELECT DISTINCT source_id FROM memory_provenance
       WHERE user_id = ? AND memory_id = ? AND source_kind = 'message'`,
      [userId, row.id]
    );
    for (const prov of provs) {
      const messageId = String((prov && prov.source_id) || '');
      if (!messageId) continue;

      const chunks = await all(
        `SELECT work_id, source_type, source_id, chunk_no, content, content_hash
         FROM memory_chunks
         WHERE user_id = ? AND source_id = ?
           AND source_type IN ('conv_raw', 'conv_fact', 'conv_manual')`,
        [userId, messageId]
      );
      for (const chunk of chunks) {
        if (!compactText(chunk.content).includes(text)) continue;
        const result = await run(
          `INSERT OR IGNORE INTO memory_exclusions
             (id, user_id, work_id, scope, source_type, source_id, chunk_no, content_hash,
              reason, origin, created_at)
           VALUES (?, ?, ?, 'chunk', ?, ?, ?, ?, ?, 'cascade', ?)`,
          [
            crypto.randomUUID(),
            userId,
            chunk.work_id,
            chunk.source_type,
            chunk.source_id,
            chunk.chunk_no,
            String(chunk.content_hash || ''),
            '来源记忆已删除',
            new Date().toISOString(),
          ]
        );
        if (result.changes) blocked += 1;
      }
    }
  }
  return blocked;
}

/**
 * 删除若干条：先落墓碑，再挡掉召回块里的同一份内容，最后删来源记录与记忆行。
 *
 * 整批一个 SAVEPOINT：中途任何一条失败就整体回滚。
 * 不回滚的话会留下「墓碑已写、行还在」的半状态——作者看到删不掉，
 * 下次抽取又被墓碑挡住，那条内容就永远卡在那里。
 *
 * 召回块的排除也在同一个事务里：排除写失败时整批回滚并报错，
 * 不能出现「行删了、写手还在引用」这种静默漏网。
 *
 * 删不存在的 id 不算失败，计入 missing。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string[]} params.ids
 * @returns {Promise<{removed: number, missing: number, blocked: number}>}
 */
async function remove({ userId, ids }) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (!userId || !list.length) return { removed: 0, missing: 0, blocked: 0 };

  const placeholders = list.map(() => '?').join(',');
  return tx.inTransaction(async () => {
    const rows = await all(
      `SELECT id, content_hash, text FROM memories
       WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...list]
    );

    for (const row of rows) {
      await addTombstone(userId, row.content_hash);
    }
    // 召回块里的同一份内容也要挡住，否则写手生成时还会把删掉的记忆当参考。
    const blocked = await excludeDerivedChunks({ userId, rows });
    // 来源记录跟着删：记忆行都没了，来源只会成为孤儿行
    await run(
      `DELETE FROM memory_provenance WHERE user_id = ? AND memory_id IN (${placeholders})`,
      [userId, ...list]
    );
    const result = await run(
      `DELETE FROM memories WHERE user_id = ? AND id IN (${placeholders})`,
      [userId, ...list]
    );

    const removed = result.changes || 0;
    return { removed, missing: Math.max(0, list.length - removed), blocked };
  });
}

/**
 * 清理全部失效来源。清理后同样落墓碑。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} [params.workId]
 * @returns {Promise<number>} 清掉的条数
 */
async function cleanupInvalid({ userId, workId = '' }) {
  if (!userId) return 0;

  let where = "user_id = ? AND status = 'invalid'";
  const params = [userId];
  if (workId) {
    where += ' AND (work_id = ? OR work_id IS NULL)';
    params.push(workId);
  }

  return tx.inTransaction(async () => {
    const rows = await all(`SELECT id, content_hash, text FROM memories WHERE ${where}`, params);
    if (!rows.length) return 0;

    for (const row of rows) {
      await addTombstone(userId, row.content_hash);
    }
    // 失效记忆同样是「已删除内容」，召回侧一并挡掉。
    await excludeDerivedChunks({ userId, rows });
    const ids = rows.map((row) => row.id);
    await run(
      `DELETE FROM memory_provenance
       WHERE user_id = ? AND memory_id IN (${ids.map(() => '?').join(',')})`,
      [userId, ...ids]
    );
    const result = await run(`DELETE FROM memories WHERE ${where}`, params);
    return result.changes || 0;
  });
}

/**
 * 回收一条消息派生出来的记忆（重新生成用）。
 *
 * 与「作者删除」完全不同：
 *   1. 查这条消息带来的记忆（memory_provenance）；
 *   2. 删掉这些来源记录；
 *   3. 记忆已经没有任何来源、且 origin='extract' → 删行，**不写墓碑**
 *      （写墓碑会让作者以后重新抽到同一句也被挡住，而这不是作者的删除动作）；
 *   4. origin='manual' 或还有别的来源的记忆保留；
 *   5. 只有带来源记录的记忆参与回收——历史行（v1.5 之前抽取的）没有来源，
 *      不能猜，作者仍可在左栏手动删。
 *
 * @param {object} params
 * @param {string} params.userId
 * @param {string} params.sourceId 消息 id
 * @returns {Promise<{reclaimed: number}>}
 */
async function reclaimBySource({ userId, sourceId }) {
  if (!userId || !sourceId) return { reclaimed: 0 };

  const rows = await all(
    `SELECT DISTINCT memory_id FROM memory_provenance
     WHERE user_id = ? AND source_kind = 'message' AND source_id = ?`,
    [userId, sourceId]
  );
  if (!rows.length) return { reclaimed: 0 };

  return tx.inTransaction(async () => {
    await run(
      `DELETE FROM memory_provenance
       WHERE user_id = ? AND source_kind = 'message' AND source_id = ?`,
      [userId, sourceId]
    );

    let reclaimed = 0;
    for (const row of rows) {
      const left = await get(
        'SELECT COUNT(*) AS n FROM memory_provenance WHERE memory_id = ?',
        [row.memory_id]
      );
      if (left && left.n > 0) continue;

      const memory = await get('SELECT id, origin FROM memories WHERE id = ? AND user_id = ?', [
        row.memory_id,
        userId,
      ]);
      if (!memory || memory.origin !== 'extract') continue;

      await run('DELETE FROM memories WHERE id = ? AND user_id = ?', [row.memory_id, userId]);
      reclaimed += 1;
    }

    return { reclaimed };
  });
}

module.exports = {
  MAX_TEXT,
  LIMITS,
  SCOPES,
  SOURCE_TYPES,
  SCOPE_LABELS,
  normalizeText,
  hashText,
  tombstoneHashes,
  tombstoneCandidates,
  chunkMatchesTombstone,
  classifyText,
  conservativeItems,
  resolveSource,
  sourceExists,
  recordItems,
  recordManualMessage,
  createManual,
  list,
  loadForContext,
  formatForContext,
  invalidateBySource,
  addProvenance,
  remove,
  cleanupInvalid,
  reclaimBySource,
};
