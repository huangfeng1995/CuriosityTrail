'use strict';

/**
 * 灵感方向的选择策略。
 *
 * 作者不再勾维度、调条数。灵感 agent 只做一次轻判断：
 * 从本章大纲/正文和作品大纲里挑 2–3 个最相关的方向，总数固定 3 条。
 */

const DIMENSION_RULES = [
  { key: 'payoff', pattern: /伏笔|回收|线头|没解释|悬念/ },
  { key: 'conflict', pattern: /冲突|对峙|争执|翻脸|逼问|动手/ },
  { key: 'suspense', pattern: /秘密|谁|为什么|真相|隐瞒|钩子/ },
  { key: 'motivation', pattern: /动机|选择|代价|想要|失去|犹豫/ },
  { key: 'world', pattern: /制度|流程|官府|衙门|规矩|时代|器物/ },
  { key: 'image', pattern: /意象|雨|雪|灯|钥匙|镜子|照片|信/ },
];

const FALLBACK = ['motivation', 'conflict', 'suspense'];

function chooseDimensions({ chapter, work } = {}) {
  const text = [
    chapter && chapter.outline,
    chapter && chapter.content,
    work && work.outline,
    work && work.synopsis,
  ]
    .filter(Boolean)
    .join('\n');

  const picked = [];
  for (const rule of DIMENSION_RULES) {
    if (rule.pattern.test(text) && !picked.includes(rule.key)) picked.push(rule.key);
    if (picked.length >= 3) break;
  }
  for (const key of FALLBACK) {
    if (picked.length >= 3) break;
    if (!picked.includes(key)) picked.push(key);
  }
  return picked.slice(0, 3);
}

module.exports = { chooseDimensions, DIMENSION_RULES };
