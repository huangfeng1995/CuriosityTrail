/**
 * 本章任务书的字段定义与自动填充。
 *
 * 纯函数：写作台组件只负责渲染，字段口径、自动填充与「开写用哪句话」
 * 都在这里，前端单测能直接覆盖。
 */

/** 表单字段。required 只有一项：这一章要发生什么。 */
export const TASK_FIELDS = [
  {
    key: 'what',
    label: '这一章要发生什么',
    required: true,
    multiline: true,
    placeholder: '例：主角第一次拿到本该属于自己的东西，却被当场按住',
  },
  {
    key: 'cast',
    label: '谁在场 / 视角',
    placeholder: '例：主角、按住他的长辈；第三人称限知，跟主角',
  },
  {
    key: 'targetWords',
    label: '目标字数',
    type: 'number',
    placeholder: '例：3000',
  },
  {
    key: 'whenWhere',
    label: '时间地点',
    placeholder: '例：建安四年冬，温县司马府到城外驿道',
  },
  {
    key: 'mustKeep',
    label: '必须保留',
    placeholder: '例：犀角弓、符传上的北斗七星；不要解释逾制',
  },
  {
    key: 'mustAvoid',
    label: '禁止',
    placeholder: '例：不要雨雪、不要内心总结、不要让主角说出「我知道」',
  },
  {
    key: 'tone',
    label: '调性',
    placeholder: '例：克制、白描，少形容词',
  },
  {
    key: 'sample',
    label: '参考样例',
    placeholder: '可粘贴一段想照着写的文字',
  },
];

/** 默认单章字数：没读到作品配置时按范文量级兜底。 */
export const DEFAULT_TARGET_WORDS = 5000;

/** 空任务书。字数留 0：等自动填充按作品配置给出，避免把 5000 当成作者的选择。 */
export function emptyChapterTask() {
  return {
    what: '',
    cast: '',
    targetWords: 0,
    whenWhere: '',
    mustKeep: '',
    mustAvoid: '',
    tone: '',
    sample: '',
  };
}

function text(value, max = 400) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/\r\n/g, '\n')
    .trim()
    .slice(0, max);
}

/** 上一章摘要里登记过的在场人物（summary 是服务端存的 JSON 字符串）。 */
function summaryCharacters(chapter) {
  if (!chapter || !chapter.summary) return '';
  try {
    const parsed = typeof chapter.summary === 'string'
      ? JSON.parse(chapter.summary)
      : chapter.summary;
    const names = Array.isArray(parsed && parsed.characters) ? parsed.characters : [];
    return names.map((name) => text(name, 20)).filter(Boolean).join('、');
  } catch (e) {
    return '';
  }
}

/** 作品写法配置里的单章字数（author 存过配置时用它的值）。 */
function configuredChapterWords(work) {
  if (!work || !work.writing_config) return 0;
  try {
    const config = typeof work.writing_config === 'string'
      ? JSON.parse(work.writing_config)
      : work.writing_config;
    const words = Number(config && config.chapterWords);
    return Number.isFinite(words) && words > 0 ? Math.round(words) : 0;
  } catch (e) {
    return 0;
  }
}

/**
 * 自动填充。
 *
 * 只填「能从已有数据确定」的项，并且不覆盖作者已经写过的内容：
 *   - 要发生什么 ← 本章大纲；没有大纲时退到作品大纲
 *   - 谁在场/视角 ← 上一章摘要里的人物 + 建章卡记下的本章视角
 *   - 目标字数 ← 作品写法配置；没有就 5000
 *
 * @param {Object} params
 * @param {Object} [params.current] 作者已经填过的任务书
 * @param {Object} [params.chapter] 当前章节行
 * @param {Object} [params.work] 作品行（含 chapters）
 * @returns {Object} 补全后的任务书
 */
export function autofillChapterTask({ current, chapter, work } = {}) {
  const base = { ...emptyChapterTask(), ...(current || {}) };
  const outline = text(chapter && chapter.outline, 400) || text(work && work.outline, 400);
  if (!text(base.what) && outline) base.what = outline;

  const chapters = Array.isArray(work && work.chapters) ? work.chapters : [];
  const seq = Number(chapter && chapter.seq);
  const prev = chapters.find((item) => item && Number(item.seq) === seq - 1);
  if (!text(base.cast)) {
    const names = summaryCharacters(prev);
    // 建章卡里选的视角也带进来：人物在前、视角在后，
    // 与作者自己在「谁在场 / 视角」里手写的顺序一致。
    const perspective = text(chapter && chapter.perspective, 40);
    if (names && perspective) base.cast = `${names}；${perspective}`;
    else if (names) base.cast = names;
    else if (perspective) base.cast = perspective;
  }

  const words = Number(base.targetWords);
  if (!Number.isFinite(words) || words <= 0) {
    base.targetWords = configuredChapterWords(work) || DEFAULT_TARGET_WORDS;
  }
  return base;
}

/**
 * 空章入口：作者在输入框写的那句话就是「这一章要什么」。
 *
 * 先按本章大纲 / 上一章人物 / 作品字数口径补齐其余字段（cast、targetWords），
 * 再用输入覆盖 what——作者刚写的这句优先于大纲，不再让提纲替他决定。
 * 纯函数：输入 → 任务书的映射只有这一份，单测直接覆盖。
 *
 * @param {Object} params
 * @param {Object} [params.task] 当前任务书（作者在任务书里填过的其它字段保留）
 * @param {string} params.prompt 输入框里的要求 / 想法 / 提示词
 * @param {Object} [params.chapter] 当前章节
 * @param {Object} [params.work] 作品行
 * @returns {Object} 可直接交给 startFromTask 的任务书
 */
export function taskFromPrompt({ task, prompt, chapter, work } = {}) {
  const filled = autofillChapterTask({ current: task, chapter, work });
  return { ...filled, what: text(prompt) };
}

/** 必填项是否填了。 */
export function isTaskReady(task) {
  return Boolean(task && text(task.what));
}

/** 折叠状态下的一行摘要。 */
export function summarizeTask(task) {
  const what = text(task && task.what, 60);
  const words = Number(task && task.targetWords) || 0;
  if (!what) return '还没写「这一章要发生什么」';
  return words ? `${what}（约 ${words} 字）` : what;
}

/**
 * 按任务书直接开写时用的那句指令。
 *
 * 任务书本体随请求以结构化字段提交，这里只给一句人话，
 * 让对话流里那条提问读得通、让「重新生成」沿用同一句话。
 */
export function taskToMessage(task) {
  const what = text(task && task.what);
  if (!what) return '';
  return `按本章任务书写这一章：${what}`;
}

/** 提交给服务端的字段（去掉空值，避免把空串也带上）。 */
export function taskPayload(task) {
  if (!task) return null;
  const payload = {};
  for (const field of TASK_FIELDS) {
    if (field.type === 'number') {
      const words = Number(task[field.key]);
      if (Number.isFinite(words) && words > 0) payload[field.key] = Math.round(words);
      continue;
    }
    const value = text(task[field.key]);
    if (value) payload[field.key] = value;
  }
  return Object.keys(payload).length ? payload : null;
}
