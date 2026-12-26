/**
 * 角色交接卡：一次完整回复结束后，建议下一步交给哪个角色。
 *
 * 只给建议，不自动发请求：点交接卡只切角色，并把当前章与选中的意见
 * 预填进输入框，作者确认后才发送。
 *
 * 纯函数，前端单测直接覆盖。
 */

export const ROLE_NAMES = {
  writer: '写手',
  editor: '编辑',
  critic: '审稿人',
  inspiler: '灵感师',
  researcher: '资料员',
};

/** 审稿人给出硬伤时，下一步该交给编辑去改；只有建议时交给写手。 */
function fromCritic(findings) {
  const list = Array.isArray(findings) ? findings : [];
  const hard = list.filter((finding) => finding && finding.severity === 'hard');
  if (hard.length) {
    return {
      roleKey: 'editor',
      reason: `这次有 ${hard.length} 条硬伤，交给编辑逐条改，改完再由写手接续`,
    };
  }
  return {
    roleKey: 'writer',
    reason: '意见都是建议级，交给写手按意见润色一版',
  };
}

/**
 * 计算一条完整回复的交接建议。
 *
 * @param {Object} message 助手消息
 * @param {Object} [options]
 * @param {Array} [options.findings] 这条消息的审稿意见
 * @returns {{roleKey: string, roleName: string, reason: string}|null}
 */
export function handoffFor(message, options = {}) {
  if (!message || message.role !== 'assistant') return null;
  // 只有完整回复才给交接卡：流式中的消息还没有服务端 id。
  if (!message.serverMessageId) return null;
  if (!String(message.content || '').trim() && message.action === 'none') return null;
  // 计划暂停是在等作者做选择，不是一轮结束，不叠加交接卡。
  if (message.planPause) return null;

  const roleKey = message.roleKey || 'writer';
  let next;
  switch (roleKey) {
    case 'writer':
      next = {
        roleKey: 'critic',
        reason: '写完先让审稿人挑硬伤，再决定改不改',
      };
      break;
    case 'critic':
      next = fromCritic(options.findings || message.findings);
      break;
    case 'editor':
      next = {
        roleKey: 'writer',
        reason: '改完这一段，交给写手接着往下写',
      };
      break;
    case 'researcher':
      next = {
        roleKey: 'writer',
        reason: '资料齐了，让写手把可用的事实写进正文',
      };
      break;
    case 'inspiler':
      next = {
        roleKey: 'writer',
        reason: '把灵感交给写手，先试写一段看看',
      };
      break;
    default:
      next = { roleKey: 'writer', reason: '交给写手继续推进这一章' };
  }

  if (!ROLE_NAMES[next.roleKey]) return null;
  return {
    roleKey: next.roleKey,
    roleName: ROLE_NAMES[next.roleKey],
    reason: next.reason,
  };
}

/** 交接卡上「会带过去什么」的一行说明。 */
export function handoffContext({ chapter, finding } = {}) {
  const bits = [];
  if (chapter) {
    bits.push(chapter.seq ? `第 ${chapter.seq} 章` : chapter.title || '当前章');
  }
  if (finding && (finding.quote || finding.text)) bits.push('选中的意见');
  return bits;
}

/** 章节称呼：标题本身已经带「第 N 章」时不再套一层。 */
function chapterLabelOf(chapter) {
  const rawTitle = String((chapter && chapter.title) || '').trim();
  if (rawTitle) {
    if (/^第\s*\S+\s*章/.test(rawTitle)) return rawTitle;
    if (chapter.seq) return `第 ${chapter.seq} 章「${rawTitle}」`;
    return rawTitle;
  }
  return chapter && chapter.seq ? `第 ${chapter.seq} 章` : '当前章';
}

function clip(value, max) {
  const body = String(value === undefined || value === null ? '' : value).trim();
  return body.length > max ? `${body.slice(0, max)}…` : body;
}

/** 「必须保留」允许是数组或分号/换行分隔的字符串。 */
function keepList(value) {
  if (Array.isArray(value)) return value.map((item) => clip(item, 80)).filter(Boolean);
  return String(value || '')
    .split(/[；;\n]/)
    .map((item) => clip(item, 80))
    .filter(Boolean);
}

/**
 * 点交接卡后预填进输入框的草稿。
 *
 * 只是把上下文摆到作者眼前，作者可以整段改掉再发；
 * 不调用发送，不产生任何请求。
 *
 * 交给写手时不再只写一句「继续」：把这一章的目标、正文最后一段、
 * 选中的审稿意见（问题 / 严重度 / 原句）和必须保留的东西一起带过去。
 * 没有选中意见时至少带章号、本章目标和上一段结尾，写手才知道从哪接。
 */
export function handoffDraft({
  suggestion,
  chapter,
  finding,
  findings,
  lastParagraph,
  goal,
  mustKeep,
  task,
} = {}) {
  if (!suggestion) return '';
  const label = chapterLabelOf(chapter);
  const goalText = clip(goal || (chapter && chapter.outline) || (task && task.what), 200);
  const last = clip(lastParagraph, 220);
  const keep = keepList((task && task.mustKeep) || mustKeep);

  const list = (Array.isArray(findings) ? findings : []).filter(
    (item) => item && (String(item.text || '').trim() || String(item.quote || '').trim())
  );
  const selected =
    finding && (String(finding.text || '').trim() || String(finding.quote || '').trim())
      ? finding
      : null;
  // 选中的那条排在最前：作者点的是它，写手就该先看到它。
  const ordered = selected
    ? [selected, ...list.filter((item) => !selected.key || item.key !== selected.key)]
    : list;

  const lines = [];
  if (ordered.length) {
    lines.push(`承接${label}的审稿意见，请逐条处理：`);
    if (goalText) lines.push(`本章目标：${goalText}`);
    if (last) lines.push(`正文最后一段：「${last}」`);
    lines.push('要改的地方：');
    ordered.forEach((item, index) => {
      const flag = item.severity === 'hard' ? '硬伤' : '建议';
      const problem = clip(item.text, 500) || '按原句标出的地方改';
      lines.push(`${index + 1}. [${flag}] ${problem}`);
      const quote = clip(item.quote, 200);
      if (quote) lines.push(`   原句「${quote}」`);
      const advice = clip(item.suggestion, 200);
      if (advice && advice !== problem) lines.push(`   怎么改：${advice}`);
      else lines.push('   怎么改：按这条意见处理这一段，其余段落保持不动。');
    });
    lines.push('只改这几处，其余段落保持不动。');
  } else {
    lines.push(`承接${label}继续往下写。`);
    if (goalText) lines.push(`本章目标：${goalText}`);
    if (last) lines.push(`正文最后一段：「${last}」`);
    lines.push('从最后一段接着写，不要重开场、不要复述前文；人称与口吻保持一致。');
  }

  if (keep.length) lines.push(`必须保留：${keep.join('；')}`);
  return lines.join('\n');
}
