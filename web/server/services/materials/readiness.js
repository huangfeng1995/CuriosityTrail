'use strict';

/**
 * 本章素材齐备度体检（只读）。
 *
 * 写作前 agent 要用到四类东西：出场人物这一章想要什么（动机）、他们是谁（设定事实）、
 * 前面埋过什么（伏笔台账）、上一章停在哪（结束状态）。
 * 这里只做机械判定——不调用模型、不写库、不改任何写作行为，
 * 同样的库内容永远得到同样的结论。
 *
 * 每条缺口都标了补法：
 *   fix='agent'  —— agent 能自己从现有材料里整理出来，或直接生成；
 *   fix='author' —— agent 补不了，只能由作者提供（例如上一章还没写）。
 */

const { all, get } = require('../../database');
const { chapterBody } = require('../context');

const CATEGORIES = [
  { key: 'motivation', label: '人物动机' },
  { key: 'setting', label: '设定事实' },
  { key: 'foreshadow', label: '伏笔台账' },
  { key: 'previous', label: '上一章结束状态' },
];

const CATEGORY_LABELS = Object.fromEntries(CATEGORIES.map((item) => [item.key, item.label]));

/**
 * 出场判定只看本章大纲与正文开头。
 * 整章正文都算进来，会把后面才出场的人也算成「本章出场」，
 * 逼着作者提前给所有人补动机。
 */
const CAST_TEXT_LIMIT = 4000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 姓名 + 别名：别名可能是逗号/顿号/竖线分隔的一串。 */
function nameVariants(row) {
  return [text(row && row.name), ...text(row && row.aliases).split(/[，,、|/;；]/)]
    .map((name) => name.trim())
    .filter((name) => name.length >= 2);
}

/** 章节摘要可用：能解析且写了「推进」。 */
function summaryUsable(raw) {
  if (!text(raw)) return false;
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === 'object' && text(parsed.progress));
  } catch (e) {
    return false;
  }
}

/** 素材库里由「素材准备」整理出来的条目都带这个标签，用来判断缺口是否已被备好。 */
const PREP_TAG = 'prep';

/**
 * 一条缺口。
 *
 * targetKind / targetId / field 指向「这条缺口其实是哪张卡片的哪个空字段」：
 * agent 补齐时可以直接提回填建议（待作者确认），而不是绕一圈塞进素材库。
 * 没有对应卡片的缺口（作品还没有人物卡 / 伏笔卡）这三项留空。
 */
function gap(category, what, why, fix = 'agent', subject = '', target = {}) {
  return {
    category,
    categoryLabel: CATEGORY_LABELS[category],
    what,
    why,
    fix,
    subject,
    targetKind: target.targetKind || '',
    targetId: target.targetId || '',
    field: target.field || '',
  };
}

/**
 * 某个缺口是否已经被 agent 备好。
 *
 * 只认「素材准备」整理进来的条目：标签里同时带 prep 与缺口类别，
 * 并且标题里点到了缺口的主体（人物名 / 伏笔卡标题）。没有主体要求的缺口
 * （例如「作品还没有任何设定」）只要有对应类别的条目就算备好。
 *
 * 待确认（有出处）的条目不算备好：作者还没确认，写作检索也拿不到它，
 * 报成「齐备」会让 agent 以为这一章可以放心开写。
 */
function preparedFor(rows, category, subject) {
  const list = Array.isArray(rows) ? rows : [];
  return (
    list.find((row) => {
      const tags = String(row.tags || '')
        .split(/[,，]/)
        .map((item) => item.trim());
      if (!tags.includes(PREP_TAG)) return false;
      if (!tags.includes(category)) return false;
      if (!subject) return true;
      return String(row.title || '').includes(subject);
    }) || null
  );
}

function category(key, { status, checked = 0, note = '', gaps = [] }) {
  return { key, label: CATEGORY_LABELS[key], status, checked, note, gaps };
}

/**
 * 体检一章的素材齐备度。
 *
 * @param {{userId?: string, workId: string, chapterId: string}} params
 * @returns {Promise<Object|null>} 章节不属于该作品时返回 null
 */
async function checkChapterReadiness({ userId = '', workId, chapterId } = {}) {
  if (!workId || !chapterId) return null;

  const chapter = await get('SELECT * FROM chapters WHERE id = ? AND work_id = ?', [
    chapterId,
    workId,
  ]);
  if (!chapter) return null;

  const [characters, settings, foreshadows, previous, preparedRows, pendingFillRows] =
    await Promise.all([
      all('SELECT id, name, aliases, identity, goal FROM characters WHERE work_id = ?', [workId]).catch(
        () => []
      ),
      all('SELECT id, name FROM settings WHERE work_id = ?', [workId]).catch(() => []),
      all(
        `SELECT id, title, content, status FROM plot_cards
         WHERE work_id = ? AND kind = 'foreshadow'`,
        [workId]
      ).catch(() => []),
      get('SELECT * FROM chapters WHERE work_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1', [
        workId,
        chapter.seq,
      ]).catch(() => null),
      userId
        ? all(
            `SELECT id, title, tags FROM materials
             WHERE user_id = ? AND (work_id = ? OR work_id IS NULL OR work_id = '')
               AND status = 'active' AND tags LIKE ?`,
            [userId, workId, `%${PREP_TAG}%`]
          ).catch(() => [])
        : Promise.resolve([]),
      // agent 已经提过回填建议、还没被作者确认的：这类缺口不该再让 agent 跑一遍。
      userId
        ? all(
            `SELECT id, target_kind, target_id, field, title FROM card_fill_proposals
             WHERE user_id = ? AND work_id = ? AND status = 'pending'`,
            [userId, workId]
          ).catch(() => [])
        : Promise.resolve([]),
    ]);

  const outline = text(chapter.outline);
  const body = chapterBody(chapter).slice(0, CAST_TEXT_LIMIT);
  const chapterText = `${outline}\n${body}`.trim();

  // 本章出场人物：人物卡姓名/别名在本章大纲或正文开头出现过。
  const cast = chapterText
    ? (characters || []).filter((row) =>
        nameVariants(row).some((name) => chapterText.includes(name))
      )
    : [];

  const categories = [];

  // ---- 人物动机 ----
  if (!chapterText) {
    categories.push(
      category('motivation', {
        status: 'na',
        note: '这一章还没有大纲和正文，先写一句大纲才知道谁出场',
      })
    );
  } else {
    const gaps = [];
    if (!characters.length) {
      gaps.push(
        gap('motivation', '这部作品还没有人物卡', '没有人物卡，agent 不知道谁是谁、想要什么')
      );
    }
    for (const row of cast) {
      if (!text(row.goal)) {
        gaps.push(
          gap(
            'motivation',
            `${text(row.name)}还没有动机`,
            '人物卡的「目标/动机」是空的，agent 不知道他这一章要什么',
            'agent',
            text(row.name),
            { targetKind: 'character', targetId: row.id, field: 'goal' }
          )
        );
      }
    }
    categories.push(
      category('motivation', {
        status: gaps.length ? 'gap' : 'ready',
        checked: cast.length,
        gaps,
      })
    );
  }

  // ---- 设定事实 ----
  {
    const gaps = [];
    if (!settings.length) {
      gaps.push(
        gap(
          'setting',
          '这部作品还没有任何设定',
          '设定库是空的，agent 写地名、官署、制度、器物时没有依据',
          'agent',
          '',
          { targetKind: 'setting', targetId: '', field: '' }
        )
      );
    }
    if (chapterText) {
      for (const row of cast) {
        if (!text(row.identity)) {
          gaps.push(
            gap(
              'setting',
              `${text(row.name)}还没有身份设定`,
              '人物卡的「身份」是空的，agent 不知道他在故事里是什么身份',
              'agent',
              text(row.name),
              { targetKind: 'character', targetId: row.id, field: 'identity' }
            )
          );
        }
      }
    }
    categories.push(
      category('setting', {
        status: gaps.length ? 'gap' : 'ready',
        checked: (settings || []).length + (chapterText ? cast.length : 0),
        gaps,
      })
    );
  }

  // ---- 伏笔台账 ----
  {
    const gaps = [];
    const open = (foreshadows || []).filter((card) => text(card.status) !== 'done');
    if (!foreshadows.length) {
      gaps.push(
        gap(
          'foreshadow',
          '作品里还没有伏笔卡',
          '没有台账，agent 不知道前面埋过什么、这一章该回收什么'
        )
      );
    }
    for (const card of open) {
      if (!text(card.content)) {
        gaps.push(
          gap(
            'foreshadow',
            `伏笔卡「${text(card.title)}」没写内容`,
            '只有标题，agent 不知道这条伏笔具体指什么',
            'agent',
            text(card.title),
            { targetKind: 'foreshadow', targetId: card.id, field: 'content' }
          )
        );
      }
    }
    categories.push(
      category('foreshadow', {
        status: gaps.length ? 'gap' : 'ready',
        checked: open.length,
        gaps,
      })
    );
  }

  // ---- 上一章结束状态 ----
  if (!previous) {
    categories.push(
      category('previous', { status: 'na', note: '这是第一章，没有上一章' })
    );
  } else {
    const gaps = [];
    const previousTitle = text(previous.title) || '上一章';
    if (!chapterBody(previous).trim()) {
      gaps.push(
        gap(
          'previous',
          `上一章《${previousTitle}》还没有正文`,
          '没有正文，agent 接不上上一章的结尾',
          'author'
        )
      );
    } else if (!summaryUsable(previous.summary)) {
      gaps.push(
        gap(
          'previous',
          `上一章《${previousTitle}》还没有摘要`,
          '没有摘要，agent 不知道上一章停在哪、留了哪些没解的线'
        )
      );
    }
    categories.push(
      category('previous', { status: gaps.length ? 'gap' : 'ready', checked: 1, gaps })
    );
  }

  // 已被「素材准备」备好的缺口不再算缺口：条目可撤，撤了自然回到缺口。
  for (const item of categories) {
    for (const itemGap of item.gaps) {
      if (itemGap.category === 'previous') {
        itemGap.prepared = false;
        itemGap.preparedTitle = '';
        itemGap.pendingFill = false;
        itemGap.pendingFillId = '';
        continue;
      }
      const hit = preparedFor(preparedRows, itemGap.category, itemGap.subject);
      itemGap.prepared = Boolean(hit);
      itemGap.preparedTitle = hit ? text(hit.title) : '';

      // agent 已经提了回填建议、还没确认：缺口仍在（作者没点头），但不该再跑一遍。
      const pending = pendingFillRows.find(
        (row) =>
          row.target_kind === itemGap.targetKind &&
          (row.target_id || '') === (itemGap.targetId || '') &&
          (row.field || '') === (itemGap.field || '')
      );
      itemGap.pendingFill = Boolean(pending);
      itemGap.pendingFillId = pending ? pending.id : '';
    }
    if (item.gaps.length && item.gaps.every((itemGap) => itemGap.prepared)) {
      item.status = 'prepared';
    }
  }

  const gaps = categories.flatMap((item) => item.gaps);
  const uncovered = gaps.filter((item) => !item.prepared);

  return {
    workId,
    chapterId,
    seq: chapter.seq,
    title: chapter.title,
    previousChapterId: previous ? previous.id : '',
    ready: uncovered.length === 0,
    gapCount: uncovered.length,
    preparedCount: gaps.length - uncovered.length,
    // 已提回填建议、等你确认的缺口数
    pendingFillCount: uncovered.filter((item) => item.pendingFill).length,
    categories,
    gaps,
  };
}

module.exports = {
  CATEGORIES,
  CATEGORY_LABELS,
  CAST_TEXT_LIMIT,
  PREP_TAG,
  checkChapterReadiness,
};
