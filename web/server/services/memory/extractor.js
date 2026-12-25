'use strict';

/**
 * 对话事实抽取。
 *
 * 每轮对话结束后，AI 会从「作者问了什么 + AI 答了什么」里挑出
 * 值得长期记住的事实（剧情走向、人物决定、设定变更、新出现的专名）。
 *
 * 这一层是记忆库里**信噪比最高**的部分：原始层存的是完整对话，
 * 噪声大、召回时容易捞到无关闲聊；事实层只留"以后还会用到"的结论。
 *
 * 三条原则：
 *
 *  1. **宁缺毋滥。** 挑不出就不写。记忆库宁可少一条，也不能塞满
 *     "作者说继续""好的"这种垃圾——垃圾会挤掉真正重要的召回名额。
 *  2. **抽取失败就整批丢弃。** 模型输出不合格（不是 JSON、条数超限、
 *     内容为空）时，这一轮的事实全部作废，只保留原始层。
 *     半拉子的事实比没有事实更危险：模型会当成真的来用。
 *  3. **绝不阻塞对话。** 抽取是异步的，作者等的是答案，不是记忆。
 */

const aiConfig = require('../aiConfig');
const { resolveProvider } = require('../providers');
const notes = require('./notes');

/** 每轮最多记几条事实。 */
const MAX_FACTS = 5;

/** 单条事实最多多少字。超了说明模型在写总结而不是记事实。 */
const MAX_FACT_LENGTH = 120;

/** 抽取用的系统提示词。 */
const EXTRACT_SYSTEM_PROMPT = [
  '你是一部长篇小说的「记忆管理员」。作者正在和 AI 助手讨论剧情，',
  '你要从这一轮对话里挑出**值得长期记住的内容**，并判断它属于哪一类。',
  '',
  '作用域（scope）：',
  '- general：跨作品的长期写作偏好。例如「冷峻白描」「不要现代词」「每章 5000 字」。',
  '  只有作者明确表达、且与具体作品无关时才选它，不要硬凑。',
  '- work：这部作品的事实、走向、设定变更、人物决定。',
  '- chapter：只对当前这一章有效的指令。',
  '- character：针对某个人物的设定。sourceName 填人物名。',
  '- plot：针对某个情节节点的安排。sourceName 填情节卡标题。',
  '',
  '不要记的：',
  '- 寒暄、闲聊、单纯的写作技巧讨论',
  '- 一次性的、不影响后文的细节',
  '- AI 自己的客套话和免责声明',
  '',
  '判断不了作用域时选 work。每轮最多 5 条，每条一句话不超过 40 字，',
  '用陈述句，脱离上下文也能看懂。',
  '只输出 JSON，不要任何解释文字：',
  '{"memories":[{"text":"...","scope":"general|work|chapter|character|plot","sourceName":""}]}',
  '没有值得记的就输出 {"memories": []}',
].join('\n');

/** 正在进行的抽取任务。测试用它等待。 */
const pending = new Set();

/**
 * 剥掉 markdown 代码块围栏。
 * @param {string} text
 * @returns {string}
 */
function stripFence(text) {
  const fence = String(text || '').match(/```(?:json)?\s*([\s\S]*?)```/);
  return fence ? fence[1].trim() : String(text || '').trim();
}

/**
 * 从模型输出里解析出事实数组。
 *
 * 模型可能给数组、也可能给带 facts 键的对象；都认。
 * 解析不出来返回 null —— 调用方据此判定"整批丢弃"。
 *
 * @param {string} raw 模型输出
 * @returns {string[]|null}
 */
function parseFacts(raw) {
  const text = stripFence(raw);
  if (!text) return null;

  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    // 退而求其次：截取第一对 [ ]
    const start = text.indexOf('[');
    const end = text.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        data = JSON.parse(text.slice(start, end + 1));
      } catch (e2) {
        return null;
      }
    } else {
      return null;
    }
  }

  let list = null;
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object') {
    // 找第一个数组字段
    for (const key of ['facts', 'items', 'list', 'memories', 'result']) {
      if (Array.isArray(data[key])) {
        list = data[key];
        break;
      }
    }
    if (!list) {
      const firstArray = Object.values(data).find((v) => Array.isArray(v));
      list = Array.isArray(firstArray) ? firstArray : null;
    }
  }

  if (!list) return null;

  const facts = list
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const value = item.fact || item.text || item.content || item.value;
        return typeof value === 'string' ? value.trim() : '';
      }
      return '';
    })
    .filter((text) => text.length > 0)
    .map((text) => text.slice(0, MAX_FACT_LENGTH))
    .slice(0, MAX_FACTS);

  return facts;
}

/**
 * 抽取一轮对话里的事实。
 *
 * 失败（没有 provider、请求出错、输出不合格）一律返回 null。
 *
 * @param {object} params
 * @param {string} params.userText 作者说了什么
 * @param {string} params.assistantText AI 答了什么
 * @returns {Promise<string[]|null>}
 */
async function extractFacts({ userText, assistantText }) {
  if (!userText && !assistantText) return null;

  const cfg = aiConfig.getConfig();
  const { provider } = resolveProvider(cfg);

  const result = await provider.chat({
    messages: [
      { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `作者：${String(userText || '').slice(0, 2000)}\n\nAI：${String(assistantText || '').slice(0, 2000)}`,
      },
    ],
    temperature: 0.2,
    thinking: 'disabled',
    jsonOutput: true,
    maxTokens: 800,
  });

  return parseFacts(result && result.content);
}

/**
 * 从模型输出里解析「带作用域的记忆条目」。
 *
 * 兼容两种历史形态：
 *   - 新格式 {"memories":[{"text","scope","sourceName"}]}
 *   - 旧格式 {"facts":["..."]}（纯字符串，作用域留空，交给规则层判断）
 *
 * @param {string} raw
 * @returns {Array<{text: string, scope: string, sourceName: string}>|null}
 */
function parseMemoryItems(raw) {
  const text = stripFence(raw);
  if (!text) return null;

  let data = null;
  try {
    data = JSON.parse(text);
  } catch (e) {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        data = JSON.parse(text.slice(start, end + 1));
      } catch (e2) {
        return null;
      }
    } else {
      return null;
    }
  }

  let list = null;
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object') {
    for (const key of ['memories', 'facts', 'items', 'list', 'result']) {
      if (Array.isArray(data[key])) {
        list = data[key];
        break;
      }
    }
    if (!list) {
      const firstArray = Object.values(data).find((v) => Array.isArray(v));
      list = Array.isArray(firstArray) ? firstArray : null;
    }
  }
  if (!list) return null;

  return list
    .map((item) => {
      if (typeof item === 'string') {
        return { text: item.trim(), scope: '', sourceName: '' };
      }
      if (item && typeof item === 'object') {
        const value = item.text || item.fact || item.content || item.value;
        return {
          text: typeof value === 'string' ? value.trim() : '',
          scope: typeof item.scope === 'string' ? item.scope.trim() : '',
          sourceName:
            typeof item.sourceName === 'string'
              ? item.sourceName.trim()
              : typeof item.source === 'string'
                ? item.source.trim()
                : '',
        };
      }
      return { text: '', scope: '', sourceName: '' };
    })
    .filter((item) => item.text.length > 0)
    .map((item) => ({ ...item, text: item.text.slice(0, MAX_FACT_LENGTH) }))
    .slice(0, MAX_FACTS);
}

/**
 * 抽取一轮对话里的记忆条目（带作用域）。
 *
 * 失败（没有 provider、请求出错、输出不合格）返回 null，
 * 调用方据此走「模型不可用」的保守路径。
 *
 * @param {object} params
 * @param {string} params.userText
 * @param {string} params.assistantText
 * @returns {Promise<Array|null>}
 */
async function extractCandidates({ userText, assistantText }) {
  if (!userText && !assistantText) return null;

  const cfg = aiConfig.getConfig();
  const { provider } = resolveProvider(cfg);

  const result = await provider.chat({
    messages: [
      { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: `作者：${String(userText || '').slice(0, 2000)}\n\nAI：${String(assistantText || '').slice(0, 2000)}`,
      },
    ],
    temperature: 0.2,
    thinking: 'disabled',
    jsonOutput: true,
    maxTokens: 800,
  });

  return parseMemoryItems(result && result.content);
}

/**
 * 异步抽取一轮对话的事实。
 *
 * 立刻返回，抽取在后台跑。作者不该为了"AI 顺便记一下"多等一秒。
 *
 * 模型不可用时保守处理：只留作者写明白的长期偏好（正则），
 * 不从 AI 的回答里推断任何「事实」。
 *
 * @param {object} params
 * @param {string} params.userText
 * @param {string} params.assistantText
 * @param {Function} [params.onItems] 收到 [{text, scope, sourceName}]
 * @param {Function} [params.onFacts] 旧接口：收到纯文本数组
 */
function scheduleExtract({ userText, assistantText, onItems, onFacts }) {
  const task = extractCandidates({ userText, assistantText })
    .then(async (items) => {
      // null = 模型不可用 / 输出不合格：走保守路径。
      // [] = 模型明确说这轮没什么可记的：不补。
      const finalItems = items === null ? notes.conservativeItems(userText) : items;
      if (!finalItems || !finalItems.length) return;

      if (typeof onItems === 'function') {
        await onItems(finalItems);
        return;
      }
      if (typeof onFacts === 'function') {
        await onFacts(finalItems.map((item) => item.text));
      }
    })
    .catch((e) => {
      // 抽取失败不影响任何用户操作：原始层已经入库了
      console.error('对话事实抽取失败：', e.message);
    })
    .finally(() => {
      pending.delete(task);
    });

  pending.add(task);
  return task;
}

/**
 * 等所有抽取任务跑完。测试用。
 * @returns {Promise<void>}
 */
async function whenIdle() {
  while (pending.size) {
    await Promise.allSettled([...pending]);
  }
}

module.exports = {
  MAX_FACTS,
  MAX_FACT_LENGTH,
  EXTRACT_SYSTEM_PROMPT,
  parseFacts,
  parseMemoryItems,
  extractFacts,
  extractCandidates,
  scheduleExtract,
  whenIdle,
};
