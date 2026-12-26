'use strict';

/**
 * 章节路由（独立于作品路由，因为章节操作都以 chapterId 为入口）。
 *
 *   GET    /api/chapters/:id            章节详情
 *   PUT    /api/chapters/:id            更新章节（blocks 为权威数据）
 *   POST   /api/chapters/:id/summary    手动重生成章节摘要
 *   POST   /api/chapters/:id/plans/:planId/choose    选定选项或按原计划放行
 *   POST   /api/chapters/:id/plans/:planId/abandon   放弃这次规划
 *   DELETE /api/chapters/:id            删除章节
 */

const express = require('express');
const { all, run } = require('../database');
const { ownedChapter } = require('../services/scope');
const versions = require('../services/versions');
const { countBlockWords, countWords } = require('../services/wordCount');
const progress = require('../services/progress');
const chapterSummary = require('../services/summaries/chapterSummary');
const memory = require('../services/memory/indexer');
const notes = require('../services/memory/notes');
const memoryExclusions = require('../services/memory/exclusions');
const plotCards = require('../services/plotCards');
const planStore = require('../services/agent/planStore');
const readiness = require('../services/materials/readiness');
const prepare = require('../services/materials/prepare');
const qualityDelivery = require('../services/quality/delivery');
const generationProgress = require('../services/agent/generationProgress');
const aiChanges = require('../services/aiChanges');
const chapterRecap = require('../services/agent/chapterRecap');

const router = express.Router();
const now = () => new Date().toISOString();

/**
 * 章节响应附上最近一次交付门禁状态。
 *
 * 状态存在 quality_runs 里（规则 id=deliveryGate），不额外建表；
 * 没有门禁记录时返回 unchecked，前端不显示徽标，而不是假装「已完成」。
 */
async function withQuality(chapter, userId) {
  if (!chapter) return chapter;
  const quality = await qualityDelivery
    .readDeliveryStatus({ userId, workId: chapter.work_id, chapterId: chapter.id })
    .catch(() => null);
  return quality ? { ...chapter, quality } : chapter;
}

/**
 * blocks 为权威数据，同时维护 content 纯文本派生快照。
 */
function deriveContent(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((b) => b && b.content)
    .map((b) => b.content)
    .join('\n\n');
}

/**
 * 整章起稿的中断进度。
 *
 *   GET    /api/chapters/:id/generation   上次没写完的进度（没有则 204）
 *   DELETE /api/chapters/:id/generation   丢弃这份进度
 *
 * 只有整章分段起稿才会留下这一行：每写完一组更新一次，交付或丢弃时删掉。
 * 继续生成走 /api/ai/chat 的 resumeGeneration 标记，不在这里触发模型调用。
 */
router.get('/:id/generation', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    const row = await generationProgress.load(chapter.id);
    if (!row) return res.status(204).end();
    // 已写段落：中断后作者要能看见「现在写到哪一段」，而不只是字数。
    // 分段与正文同一口径（空行分段）；超长只回流前 60 段，前端标明还有多少。
    const paragraphs = String(row.partialText || '')
      .split(/\n\s*\n/)
      .map((item) => item.trim())
      .filter(Boolean);
    res.json({
      chapterId: row.chapterId,
      status: row.status,
      planId: row.planId,
      completedBeats: row.completedBeats,
      totalBeats: row.totalBeats,
      groupsDone: row.groupsDone,
      groupsTotal: row.groupsTotal,
      chars: countWords(row.partialText),
      paragraphs: paragraphs.slice(0, 60),
      paragraphTotal: paragraphs.length,
      truncated: paragraphs.length > 60,
      updatedAt: row.updatedAt,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id/generation', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    await generationProgress.clear(chapter.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * AI 改动账本。
 *
 *   GET  /api/chapters/:id/ai-changes                         列出账目（最新在前）
 *   POST /api/chapters/:id/ai-changes                         记一批改动
 *   POST /api/chapters/:id/ai-changes/:changeId/restore       单条还原
 *   POST /api/chapters/:id/ai-changes/rollback                整章退回第一次 AI 改动前
 *
 * 记账由前端在「把 AI 的结果写进正文」之后调用，改前/改后由前端带上来：
 * 服务端此刻手里的正文已经是改后的，拿它当基线就永远是「改完再退」。
 */
router.get('/:id/ai-changes', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    res.json({ changes: await aiChanges.listChanges(chapter) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/ai-changes', async (req, res) => {
  const { changes, baselineBlocks } = req.body || {};
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const saved = await aiChanges.recordChanges({
      chapter,
      baselineBlocks,
      changes,
    });
    res.json({ changes: saved.map((row) => ({ id: row.id })), recorded: saved.length });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/:id/ai-changes/rollback', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    const restored = await aiChanges.rollbackChapter(chapter);
    res.json({ chapter: restored });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || '' });
  }
});

router.post('/:id/ai-changes/:changeId/restore', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    const result = await aiChanges.restoreChange(chapter, req.params.changeId);
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message, code: err.code || '' });
  }
});

/**
 * 跨章前情。
 *
 *   GET /api/chapters/:id/recap   上一章摘要 / 未解线索 / 在场人物 + 作者改的那一句
 *   PUT /api/chapters/:id/recap   保存作者改的那一句（生成时随上下文带上）
 */
router.get('/:id/recap', async (req, res) => {
  try {
    const recap = await chapterRecap.loadRecap({
      userId: req.userId,
      chapterId: req.params.id,
    });
    if (!recap) return res.status(404).json({ error: '章节不存在' });
    res.json(recap);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id/recap', async (req, res) => {
  try {
    const recap = await chapterRecap.saveNote({
      userId: req.userId,
      chapterId: req.params.id,
      note: req.body?.note,
    });
    if (!recap) return res.status(404).json({ error: '章节不存在' });
    res.json(recap);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });
    res.json(await withQuality(chapter, req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  const { title, volume, status, blocks, content, outline, perspective } = req.body || {};

  try {
    const existing = await ownedChapter(req.params.id, req.userId);
    if (!existing) return res.status(404).json({ error: '章节不存在' });

    // blocks 存在时以 blocks 为准，content 是派生快照
    let nextContent = existing.content;
    let nextBlocks = existing.blocks;
    if (Array.isArray(blocks)) {
      nextBlocks = JSON.stringify(blocks);
      nextContent = deriveContent(blocks);
    } else if (typeof content === 'string') {
      nextContent = content;
    }

    // 内容变了就把旧版本存一份。撤销栈只在浏览器内存里，
    // 关掉页面就没了——这里留的是能跨会话回滚的持久化版本链。
    const contentChanged = nextContent !== existing.content;
    if (contentChanged) {
      await versions.autoSnapshot(req.params.id);
    }

    const nextWordCount = Array.isArray(blocks)
      ? countBlockWords(blocks)
      : countWords(nextContent);

    await run(
      `UPDATE chapters SET title = ?, volume = ?, status = ?, content = ?, blocks = ?,
         outline = ?, perspective = ?, word_count = ?, modified_at = ?
       WHERE id = ?`,
      [
        title !== undefined ? String(title).trim() : existing.title,
        volume !== undefined ? volume : existing.volume,
        status !== undefined ? status : existing.status,
        nextContent,
        nextBlocks,
        outline !== undefined ? outline : existing.outline,
        perspective !== undefined
          ? String(perspective === null ? '' : perspective).slice(0, 80)
          : existing.perspective,
        nextWordCount,
        now(),
        req.params.id,
      ]
    );

    // 记录本次新增字数，供"写作进度"曲线用
    if (contentChanged) {
      // 老数据 word_count 是 0（列是后加的），直接拿来当基数会把
      // 整章字数都算成"本次新增"。基数为 0 且确实有正文时按正文重算。
      const prevWordCount =
        existing.word_count || (existing.content ? countWords(existing.content) : 0);
      await progress.recordWrite({
        workId: existing.work_id,
        chapterId: req.params.id,
        addedWords: nextWordCount - prevWordCount,
      });
    }

    // 只删正文、章节还在：由这段正文派生的情节卡标成「待同步」，
    // 章节级专用记忆一并失效。默认不再注入，作者可以手动重新同步。
    const bodyEmptied =
      contentChanged &&
      !String(nextContent || '').trim() &&
      Boolean(String(existing.content || '').trim());
    if (bodyEmptied) {
      await plotCards.markStaleByChapter(req.params.id);
      await notes.invalidateBySource({
        userId: req.userId,
        sourceType: 'chapter',
        sourceId: req.params.id,
        reason: '章节正文已清空，待重新同步',
      });
      // 正文没了，这块来源的剔除记录也没有可挡的块了
      await memoryExclusions.clearBySource({
        userId: req.userId,
        sourceType: 'chapter',
        sourceId: req.params.id,
      });
      // 台账里的块必须无条件清掉：记忆功能关着时 scheduleIndex 不排队，
      // 只靠它的话「清空正文」会留下一批指向空正文的块，
      // 重新打开记忆后它们又会被召回。
      memory.scheduleRemove({
        userId: req.userId,
        sourceType: 'chapter',
        sourceId: req.params.id,
      });
    }

    // 正文变了就把新内容排进记忆索引（后台异步，不阻塞保存）
    if (contentChanged) {
      memory.scheduleIndex({
        userId: req.userId,
        workId: existing.work_id,
        sourceType: 'chapter',
        sourceId: req.params.id,
      });

      // 排一次章节摘要：服务内部按章去抖、按篇幅阈值判断是否真的调用模型。
      // 失败静默，摘要只服务后续章节的上下文，不能影响保存。
      chapterSummary.scheduleChapterSummary({
        userId: req.userId,
        workId: existing.work_id,
        chapterId: req.params.id,
      });
    }

    res.json(await withQuality(await ownedChapter(req.params.id, req.userId), req.userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 手动重生成章节摘要。
 *
 * 跳过「篇幅变化阈值」，但空章不调用模型。
 * 失败返回 200 + ok:false，作者看到的是可重试的提示，不是服务器错误。
 */
router.post('/:id/summary', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await chapterSummary.summarizeChapter({
      userId: req.userId,
      workId: chapter.work_id,
      chapterId: chapter.id,
      force: true,
    });

    if (!result.summary) {
      return res.json({ ok: false, reason: result.reason || 'failed' });
    }
    res.json({
      ok: true,
      summary: result.summary,
      words: result.words,
      generatedAt: result.generatedAt,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 选定一个选项，或按原计划放行。
 *
 * 只改 chapter_plans 的状态：正文由作者紧接着发起的那一轮写作生成，
 * 服务端在恢复时按 chosen 追加「本节拍已定」约束，不整章重跑规划。
 * 不带 optionId 即放行（chosen 置空）。
 */
router.post('/:id/plans/:planId/choose', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await planStore.choosePlanOption({
      workId: chapter.work_id,
      chapterId: chapter.id,
      planId: req.params.planId,
      optionId: req.body?.optionId ?? null,
    });

    if (result.error === 'not_found') return res.status(404).json({ error: '计划不存在' });
    if (result.error === 'abandoned') {
      return res.status(409).json({ error: '这次规划已放弃，重新写会重新规划' });
    }
    if (result.error === 'bad_option') {
      return res.status(422).json({ error: '选项不存在', options: result.options || [] });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 查看本章最近一份事件链。
 *
 * 没有计划时返回 plan:null，前端显示「还没有拟过事件链」；
 * 有计划但因正文/大纲改动而过期时，仍然返回内容，并标记 reusable:false。
 */
router.get('/:id/plan', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await planStore.getChapterPlan({
      workId: chapter.work_id,
      chapterId: chapter.id,
    });
    if (!result.plan) {
      return res.json({
        plan: null,
        reusable: false,
        status: result.status || '',
        reason: result.reason || '',
      });
    }
    res.json({
      plan: result.plan,
      planId: result.row.id,
      status: result.status,
      source: result.source,
      reusable: result.reusable,
      updatedAt: result.updatedAt,
      options: planStore.parseOptions(result.row.options),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 本章素材齐备度体检（只读）。
 *
 * 只读库、不调用模型、不写任何数据：告诉作者这一章开写前，
 * 人物动机、设定事实、伏笔台账、上一章结束状态这四类素材齐不齐、缺什么。
 */
router.get('/:id/materials/readiness', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const report = await readiness.checkChapterReadiness({
      userId: req.userId,
      workId: chapter.work_id,
      chapterId: chapter.id,
    });
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * 让 agent 把本章缺的素材补齐（作者点一次，不是逐条录入）。
 *
 * 只补体检里标了「agent 可以自己补」的缺口；上一章摘要直接生成，
 * 其余整理进素材库（可撤）。本次不做外部检索，所以不产生有出处的条目。
 */
router.post('/:id/materials/prepare', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await prepare.runPrepare({
      userId: req.userId,
      workId: chapter.work_id,
      chapterId: chapter.id,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

/**
 * 保存作者改过的事件链。
 *
 * 保存即确认：下一轮写作直接按这一版写，不再重新规划覆盖它。
 * 只接受 4–8 拍且每拍有目标；其余字段缺了沿用原拍或留空，
 * 不要求作者理解模型那套 delta / infoGain 结构。
 */
router.put('/:id/plan/:planId', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await planStore.updateChapterPlan({
      workId: chapter.work_id,
      chapterId: chapter.id,
      planId: req.params.planId,
      plan: req.body?.plan,
    });
    if (result.error === 'not_found') return res.status(404).json({ error: '计划不存在' });
    if (result.error === 'abandoned') {
      return res.status(409).json({ error: '这次规划已放弃，请重新生成事件链' });
    }
    if (result.error === 'bad_beats') {
      return res.status(422).json({ error: result.message || '事件链格式不正确' });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/** 放弃这次规划：不写正文，计划行留档但不再参与复用。 */
router.post('/:id/plans/:planId/abandon', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const result = await planStore.abandonChapterPlan({
      workId: chapter.work_id,
      chapterId: chapter.id,
      planId: req.params.planId,
    });
    if (result.error === 'not_found') return res.status(404).json({ error: '计划不存在' });
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    // 章节下的情节卡必须显式删掉：升级库不总开着外键，
    // 只删 chapters 会留下挂在已删章节上的孤儿卡——左侧「情节」还会继续显示它们。
    const cards = await all('SELECT id FROM plot_cards WHERE chapter_id = ?', [req.params.id]);

    await run('DELETE FROM plot_cards WHERE chapter_id = ?', [req.params.id]);
    // 本章的灵感便签不删，退回「未分章」：作者写下的念头不该因为删章一起消失。
    await run('UPDATE inspirations SET chapter_id = NULL WHERE chapter_id = ?', [
      req.params.id,
    ]);
    const result = await run('DELETE FROM chapters WHERE id = ?', [req.params.id]);
    if (!result.changes) return res.status(404).json({ error: '章节不存在' });

    // 挂在章节 / 这些情节卡上的专用记忆标成失效；通用记忆不动。
    await notes.invalidateBySource({
      userId: req.userId,
      sourceType: 'chapter',
      sourceId: req.params.id,
      reason: '章节已删除',
    });
    for (const card of cards) {
      await notes.invalidateBySource({
        userId: req.userId,
        sourceType: 'plot',
        sourceId: card.id,
        reason: '所属章节已删除',
      });
    }

    // 章节没了，它在记忆库里的块也得跟着消失——否则召回会捞到已删的正文
    memory.scheduleRemove({
      userId: req.userId,
      sourceType: 'chapter',
      sourceId: req.params.id,
    });
    // 同步清掉这块来源的剔除记录：排除表不该跟着来源删除一直涨
    await memoryExclusions.clearBySource({
      userId: req.userId,
      sourceType: 'chapter',
      sourceId: req.params.id,
    });

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
