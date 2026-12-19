'use strict';

/**
 * 本章任务书。
 *
 * 作者在写作台填的「这一章要发生什么 / 谁在场 / 目标字数 / 必须保留 / 禁止」，
 * 比一句自由提问更接近大纲，但又只作用于这一章。这里只做三件事：
 *   1. 把客户端传来的自由结构收成定长、定字段的任务书（超长一律截断）；
 *   2. 拼成一段提示词，交给 brief、规划器与写手共用；
 *   3. 给出目标字数（交给调用方按同一套派生规则重算篇幅）。
 *
 * 不碰数据库、不认识 Express：路由负责读写与落库，这里只做归一化与格式化。
 */

/** 每项上限：任务书是「约束清单」，不是第二份大纲。 */
const MAX_FIELD_CHARS = 400;
/** 目标字数的合理区间：低于它写不出场景，高于它一章装不下。 */
const MIN_TARGET_WORDS = 800;
const MAX_TARGET_WORDS = 12000;

const FIELDS = [
  { key: 'what', label: '要发生什么' },
  { key: 'cast', label: '谁在场 / 视角' },
  { key: 'whenWhere', label: '时间地点' },
  { key: 'mustKeep', label: '必须保留' },
  { key: 'mustAvoid', label: '禁止' },
  { key: 'tone', label: '调性' },
  { key: 'sample', label: '参考样例' },
];

function text(value, max = MAX_FIELD_CHARS) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, max);
}

/**
 * 归一化任务书。
 *
 * 只认白名单字段：客户端多传的、旧版本留下的字段一律丢掉，
 * 免得它们悄悄进提示词。空任务书返回 null——调用方据此完全跳过这一步。
 *
 * @param {*} raw 请求体里的 chapterTask
 * @returns {{what:string, cast:string, targetWords:number, whenWhere:string,
 *            mustKeep:string, mustAvoid:string, tone:string, sample:string}|null}
 */
function normalizeTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const task = {};
  for (const field of FIELDS) {
    task[field.key] = text(raw[field.key]);
  }

  const words = Number(raw.targetWords);
  task.targetWords = Number.isFinite(words)
    ? Math.min(MAX_TARGET_WORDS, Math.max(MIN_TARGET_WORDS, Math.round(words)))
    : 0;

  // 一项内容都没有（也没有目标字数）就是空任务书。
  const hasContent = FIELDS.some((field) => task[field.key]);
  if (!hasContent && !task.targetWords) return null;
  return task;
}

/**
 * 任务书 → 提示词段。
 *
 * 明确写成「作者填写的硬约束」，与模型自己从大纲脑补的内容区分开：
 * 冲突时以任务书为准，写手不得用套路替代。
 *
 * @param {Object|null} task normalizeTask 的结果
 * @returns {string} 空任务书返回空串
 */
function formatTaskBlock(task) {
  if (!task) return '';
  const lines = ['## 本章任务书（作者填写，硬约束）'];
  for (const field of FIELDS) {
    const value = text(task[field.key]);
    if (value) lines.push(`${field.label}：${value}`);
  }
  if (task.targetWords) {
    lines.push(`目标字数：约 ${task.targetWords} 字（本章按这个量级写，不得为凑字数灌水）`);
  }
  if (lines.length === 1) return '';
  lines.push(
    '以上是作者对本章的直接要求：与大纲或拍表冲突时以任务书为准，' +
      '不得新增任务书之外的人物与器物，也不得把「必须保留」的情节删掉。'
  );
  return lines.join('\n');
}

module.exports = {
  normalizeTask,
  formatTaskBlock,
  MIN_TARGET_WORDS,
  MAX_TARGET_WORDS,
  MAX_FIELD_CHARS,
};
