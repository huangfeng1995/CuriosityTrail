'use strict';

/**
 * 角色注册表。
 *
 * 加载五个角色的默认定义，并叠加用户在设置页做的覆盖。
 * 覆盖存放在 prompt_overrides 表（按角色 key），删除覆盖即回到默认。
 *
 * 覆盖项有四项：提示词、温度、模型、思考开关。
 * 模型与思考留空表示"跟随全局设置"——大多数角色用默认模型就够了，
 * 只有审稿/推理这类角色才需要单独指定更强的模型。
 */

const { all, get, run } = require('../../database');

const DEFINITIONS = [
  require('./writer'),
  require('./editor'),
  require('./critic'),
  require('./inspiler'),
  require('./researcher'),
];

const BY_KEY = new Map(DEFINITIONS.map((r) => [r.key, r]));

/**
 * 读取某个用户的全部提示词覆盖。
 * @param {string} userId
 * @returns {Promise<Map<string, {systemPrompt: string, temperature: number|null, model: string|null, thinking: boolean|null}>>}
 */
async function loadOverrides(userId) {
  if (!userId) return new Map();
  const rows = await all(
    'SELECT id, system_prompt, temperature, model, thinking FROM prompt_overrides WHERE user_id = ?',
    [userId]
  );
  return new Map(
    rows.map((row) => [
      row.id,
      {
        systemPrompt: row.system_prompt,
        temperature: row.temperature,
        model: row.model || null,
        thinking: row.thinking === null || row.thinking === undefined ? null : !!row.thinking,
      },
    ])
  );
}

/**
 * 把覆盖套到默认定义上。
 *
 * 温度 / 模型 / 思考三项都是同一套三态语义：
 *   没有覆盖行        → 用角色自带默认（写手 0.85、审稿人强模型这种角色性格）
 *   有覆盖行且有值    → 用作者指定的值
 *   有覆盖行但为 null → 跟随全局供应商设置
 * 所以不能写成 override?.temperature ?? def.temperature，
 * 那样"显式选跟随全局"会被当成"没设置"给回默认温度。
 *
 * 覆盖行是按角色整行存的：作者改过某个角色的提示词，这一行就存在了，
 * 于是模型与思考开关会被写成 null（跟随全局），温度会写成角色自带值。
 */
function withOverride(def, override) {
  return {
    key: def.key,
    name: def.name,
    icon: def.icon,
    description: def.description,
    color: def.color,
    temperature: override ? override.temperature ?? null : def.temperature ?? null,
    // 空串表示跟随全局
    model: override ? override.model || '' : def.model || '',
    // null 表示跟随全局
    thinking: override ? override.thinking ?? null : def.thinking ?? null,
    // 角色自带输出预算：只有审稿人这类「思考 + 长正文」的角色需要显式给足，
    // 其余为 undefined，由供应商设置里的默认值兜底。
    maxTokens: def.maxTokens,
    suggestions: def.suggestions,
    systemPrompt: override?.systemPrompt ?? def.systemPrompt,
    overridden: Boolean(override),
  };
}

/**
 * 获取生效中的角色列表（含当前用户的覆盖）。
 * @param {string} userId
 * @returns {Promise<Array>}
 */
async function listRoles(userId) {
  const overrides = await loadOverrides(userId);
  return DEFINITIONS.map((def) => withOverride(def, overrides.get(def.key)));
}

/**
 * 获取单个角色的生效定义。
 * @param {string} key
 * @param {string} userId
 */
async function getRole(key, userId) {
  const def = BY_KEY.get(key);
  if (!def) return null;

  const override = userId
    ? await get(
        'SELECT system_prompt, temperature, model, thinking FROM prompt_overrides WHERE id = ? AND user_id = ?',
        [key, userId]
      )
    : null;

  return withOverride(def, override ? {
    systemPrompt: override.system_prompt,
    temperature: override.temperature,
    model: override.model || null,
    thinking: override.thinking === null || override.thinking === undefined ? null : !!override.thinking,
  } : null);
}

/**
 * 保存提示词覆盖。
 * @param {string} key
 * @param {{systemPrompt: string, temperature?: number, model?: string, thinking?: boolean|null}} payload
 * @param {string} userId
 */
async function saveOverride(key, payload, userId) {
  if (!BY_KEY.has(key)) {
    throw new Error(`未知的角色：${key}`);
  }
  if (!userId) {
    throw new Error('缺少用户身份');
  }
  const now = new Date().toISOString();
  await run(
    `INSERT INTO prompt_overrides (user_id, id, system_prompt, temperature, model, thinking, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, id) DO UPDATE SET
       system_prompt = excluded.system_prompt,
       temperature   = excluded.temperature,
       model         = excluded.model,
       thinking      = excluded.thinking,
       updated_at    = excluded.updated_at`,
    [
      userId,
      key,
      payload.systemPrompt,
      payload.temperature ?? null,
      payload.model || null,
      payload.thinking === null || payload.thinking === undefined ? null : (payload.thinking ? 1 : 0),
      now,
    ]
  );
}

/**
 * 删除提示词覆盖，恢复默认。
 * @param {string} key
 * @param {string} userId
 */
async function clearOverride(key, userId) {
  await run('DELETE FROM prompt_overrides WHERE id = ? AND user_id = ?', [key, userId]);
}

/**
 * 获取角色的默认提示词（未叠加覆盖），用于设置页的"恢复默认"。
 */
function getDefaultPrompt(key) {
  const def = BY_KEY.get(key);
  return def ? def.systemPrompt : null;
}

module.exports = {
  listRoles,
  getRole,
  saveOverride,
  clearOverride,
  getDefaultPrompt,
  DEFINITIONS,
};
