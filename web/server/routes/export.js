'use strict';

/**
 * 导出与备份。
 *
 *   GET  /api/export/work/:id/txt        导出整部作品为纯文本
 *   GET  /api/export/work/:id/markdown   导出整部作品为 Markdown
 *   GET  /api/export/work/:id/docx       导出整部作品为 DOCX
 *   GET  /api/export/chapter/:id/markdown  导出单章为 Markdown
 *   GET  /api/export/chapter/:id/txt      导出单章为纯文本
 *   GET  /api/export/chapter/:id/docx     导出单章为 DOCX
 *   GET  /api/export/backup              下载全量备份 zip
 *   POST /api/export/restore             从备份 zip 恢复
 *   GET  /api/export/backups             列出定时备份
 *   POST /api/export/backups             立即生成一份备份
 */

const express = require('express');
const path = require('path');
const fs = require('fs');
const archiver = require('archiver');
const AdmZip = require('adm-zip');
const fileUpload = require('express-fileupload');
const config = require('../config');
const { all, get, close: closeDb, reopen: reopenDb } = require('../database');
const docxExport = require('../services/docxExport');
const backup = require('../services/backup');
const qualityDelivery = require('../services/quality/delivery');
const { ownedChapter, isAdmin } = require('../services/scope');

const router = express.Router();

/**
 * 全库备份/恢复只允许管理员。
 *
 * 备份包里是所有人的稿子，不能因为"我登录了"就能下载别人的数据；
 * 恢复更是会整库覆盖，误操作一次全站数据就没了。
 */
function requireAdmin(req, res, next) {
  isAdmin(req.userId)
    .then((ok) => {
      if (!ok) return res.status(403).json({ error: '只有管理员可以操作全库备份' });
      next();
    })
    .catch(next);
}

/**
 * 把章节的 blocks 转成 Markdown 段落列表。
 */
function blocksToParagraphs(chapter) {
  let blocks = [];
  if (chapter.blocks) {
    try {
      const parsed = JSON.parse(chapter.blocks);
      if (Array.isArray(parsed)) blocks = parsed;
    } catch (e) {
      // 解析失败就退回纯文本
    }
  }
  if (!blocks.length) {
    return (chapter.content || '').split(/\n{2,}/).filter(Boolean);
  }
  return blocks
    .filter((b) => b && (b.content || b.type === 'image' || b.type === 'scene_break'))
    .map((b) => {
      if (b.type === 'scene_break') return '---';
      if (b.type === 'dialogue') return b.speaker ? `「${b.content}」——${b.speaker}` : `「${b.content}」`;
      if (b.type === 'setting_ref') return `〔设定：${b.content}〕`;
      if (b.type === 'citation') {
        const source = String(b.source || '').trim();
        return source ? `〔引用：${b.content}〕（来源：${source}）` : `〔引用：${b.content}〕`;
      }
      if (b.type === 'image') {
        const caption = b.content || b.fileName || '插图';
        // 导出的是相对路径，随备份 zip 一起带走
        return b.url ? `![${caption}](${b.url})` : `〔插图：${caption}〕`;
      }
      return b.content;
    });
}

/**
 * 读取当前用户名下作品的全部章节。
 *
 * chapterIds 可选：导出前检查表里作者只勾了一部分章节时，只导这些。
 * 不传（老调用方）仍是整部作品，行为不变。
 */
async function loadWorkChapters(workId, userId, chapterIds = null) {
  const work = await get('SELECT * FROM works WHERE id = ? AND user_id = ?', [
    workId,
    userId,
  ]);
  if (!work) return null;

  let chapters = await all(
    'SELECT * FROM chapters WHERE work_id = ? ORDER BY seq, created_at',
    [workId]
  );
  if (Array.isArray(chapterIds) && chapterIds.length) {
    const wanted = new Set(chapterIds);
    chapters = chapters.filter((chapter) => wanted.has(chapter.id));
  }
  return { work, chapters };
}

/** 把 ?chapters=id1,id2 解析成数组；没传返回 null（= 整部作品）。 */
function parseChapterIds(query) {
  const raw = query && query.chapters;
  if (raw === undefined || raw === null || raw === '') return null;
  return String(raw)
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
}

/**
 * 导出前检查表。
 *
 * 一次返回全书的章节与各自的质量档：
 *   pass      可交付
 *   draft     草稿（质量门禁没过）
 *   unchecked 未检查（没跑过门禁）
 * 前端据此默认只勾可交付，未检查的也标出来，不让作者误以为都是成品。
 */
router.get('/work/:id/checklist', async (req, res) => {
  try {
    const work = await get('SELECT id, title FROM works WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.userId,
    ]);
    if (!work) return res.status(404).json({ error: '作品不存在' });

    const rows = await all(
      `SELECT id, title, seq, volume, word_count, status
         FROM chapters
        WHERE work_id = ?
        ORDER BY seq, created_at`,
      [req.params.id]
    );

    const chapters = [];
    for (const row of rows) {
      const quality = await qualityDelivery
        .readDeliveryStatus({
          userId: req.userId,
          workId: req.params.id,
          chapterId: row.id,
        })
        .catch(() => ({ status: 'unchecked', reasons: [], checkedAt: '' }));
      chapters.push({
        id: row.id,
        title: row.title,
        seq: row.seq,
        volume: row.volume || '',
        wordCount: row.word_count || 0,
        status: row.status || 'draft',
        quality,
      });
    }

    res.json({ work, chapters });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/work/:id/txt', async (req, res) => {
  try {
    const data = await loadWorkChapters(req.params.id, req.userId, parseChapterIds(req.query));
    if (!data) return res.status(404).json({ error: '作品不存在' });

    const { work, chapters } = data;
    const lines = [work.title, '='.repeat(work.title.length), ''];
    if (work.synopsis) lines.push(work.synopsis, '');

    for (const chapter of chapters) {
      lines.push('');
      lines.push(chapter.title);
      lines.push('-'.repeat(chapter.title.length));
      lines.push('');
      lines.push(blocksToParagraphs(chapter).join('\n\n'));
    }

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(work.title)}.txt"`
    );
    res.send(lines.join('\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/work/:id/markdown', async (req, res) => {
  try {
    const data = await loadWorkChapters(req.params.id, req.userId, parseChapterIds(req.query));
    if (!data) return res.status(404).json({ error: '作品不存在' });

    const { work, chapters } = data;
    const lines = [`# ${work.title}`, ''];
    if (work.synopsis) lines.push(`> ${work.synopsis}`, '');
    if (work.outline) lines.push('## 大纲', '', work.outline, '');

    for (const chapter of chapters) {
      lines.push(`## ${chapter.title}`, '');
      lines.push(blocksToParagraphs(chapter).join('\n\n'));
      lines.push('');
    }

    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(work.title)}.md"`
    );
    res.send(lines.join('\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/chapter/:id/markdown', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const body = blocksToParagraphs(chapter).join('\n\n');
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(chapter.title)}.md"`
    );
    res.send(`# ${chapter.title}\n\n${body}\n`);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/chapter/:id/txt', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const body = blocksToParagraphs(chapter).join('\n\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(chapter.title)}.txt"`
    );
    res.send(`${chapter.title}\n\n${body}\n`);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/work/:id/docx', async (req, res) => {
  try {
    const data = await loadWorkChapters(req.params.id, req.userId, parseChapterIds(req.query));
    if (!data) return res.status(404).json({ error: '作品不存在' });

    const buffer = await docxExport.buildWorkDocx(data.work, data.chapters);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(data.work.title)}.docx"`
    );
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/chapter/:id/docx', async (req, res) => {
  try {
    const chapter = await ownedChapter(req.params.id, req.userId);
    if (!chapter) return res.status(404).json({ error: '章节不存在' });

    const buffer = await docxExport.buildChapterDocx(chapter);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(chapter.title)}.docx"`
    );
    res.send(Buffer.from(buffer));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/backup', requireAdmin, async (req, res) => {
  const dataDir = config.dataDir;
  const timestamp = new Date().toISOString().slice(0, 10);

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="curiosity-backup-${timestamp}.zip"`
  );

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.pipe(res);

  const dbPath = path.join(dataDir, 'curiosity.db');
  if (fs.existsSync(dbPath)) {
    archive.file(dbPath, { name: 'curiosity.db' });
  }
  if (fs.existsSync(config.uploadsDir)) {
    archive.directory(config.uploadsDir, 'uploads');
  }
  if (fs.existsSync(config.docsDir)) {
    archive.directory(config.docsDir, 'documents');
  }

  archive.finalize();
});

/**
 * 列出磁盘上的定时备份。
 */
router.get('/backups', requireAdmin, (req, res) => {
  res.json(backup.listBackups());
});

/**
 * 立刻生成一份备份。用于"我现在就要一份"和验证定时备份是否在跑。
 */
router.post('/backups', requireAdmin, async (req, res) => {
  const result = await backup.createBackup('manual');
  if (!result.ok) {
    return res.status(500).json({ error: result.reason });
  }
  res.json({
    ok: true,
    name: path.basename(result.file),
    size: result.size,
    // 异地复制失败要如实告诉作者，不能只报"成功"
    offsite: result.offsite,
  });
});

// 备份恢复会消费 multipart 流，与 multer 冲突，
// 所以它只挂在这一个路由上，不能做全局中间件——
// 否则图片上传（upload.js）和素材导入（materials.js）的 multer 会拿到空流。
// 用临时文件而不是内存缓冲：默认配置下整个 zip 会被读进内存，
// 大备份包能直接把进程内存打爆。落盘后再让 AdmZip 按路径读，
// 内存占用只取决于解压出的内容。
// fileSize 上限也要显式给：express-fileupload 默认不限制大小。
router.post(
  '/restore',
  requireAdmin,
  fileUpload({
    useTempFiles: true,
    tempFileDir: config.tempDir,
    limits: { fileSize: 500 * 1024 * 1024 },
    abortOnLimit: true,
  }),
  async (req, res) => {
    if (!req.files || !req.files.backup) {
      return res.status(400).json({ error: '请选择备份文件' });
    }

    const tempDir = config.tempDir;
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
    const extractDir = path.join(tempDir, 'restore-' + Date.now());

    try {
      const zip = new AdmZip(req.files.backup.tempFilePath);
      zip.extractAllTo(extractDir, true);

    const dbSrc = path.join(extractDir, 'curiosity.db');
    if (fs.existsSync(dbSrc)) {
      // 关连接 → 换文件 → 重开。
      // 连接开着的时候替换库文件，运行中的连接会往旧 inode 上写，
      // 恢复出来的数据等于白恢复。
      await closeDb();
      fs.copyFileSync(dbSrc, path.join(config.dataDir, 'curiosity.db'));
      await reopenDb();
    }

    for (const [sub, target] of [
      ['uploads', config.uploadsDir],
      ['documents', config.docsDir],
    ]) {
      const src = path.join(extractDir, sub);
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(target, { recursive: true });
      for (const file of fs.readdirSync(src)) {
        fs.copyFileSync(path.join(src, file), path.join(target, file));
      }
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: '恢复失败' });
  } finally {
    if (fs.existsSync(extractDir)) {
      fs.rmSync(extractDir, { recursive: true, force: true });
    }
    // useTempFiles 模式下上传的 zip 会留在 tempFileDir，得自己删，
    // 否则每次恢复都往磁盘上留一份几百 MB 的孤儿文件。
    const tmpUpload = req.files?.backup?.tempFilePath;
    if (tmpUpload && fs.existsSync(tmpUpload)) {
      fs.unlinkSync(tmpUpload);
    }
  }
});

module.exports = router;
