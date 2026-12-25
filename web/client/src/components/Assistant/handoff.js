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

/**
 * 点交接卡后预填进输入框的草稿。
 *
 * 只是把上下文摆到作者眼前，作者可以整段改掉再发；
 * 不调用发送，不产生任何请求。
 *
 * 审稿交接给写手时带**完整意见**：逐条列出全部意见正文与原文片段，
 * 不再只截 80 字引文——截断之后写手看不到后半句，改出来只对一半。
 */
export function handoffDraft({ suggestion, chapter, finding, findings } = {}) {
  if (!suggestion) return '';
  const rawTitle = String((chapter && chapter.title) || '').trim();
  // 章节标题本身常常就是「第 1 章 白桦」，不要再套一层「第 1 章」。
  const chapterLabel = rawTitle
    ? /^第\s*\S+\s*章/.test(rawTitle)
      ? rawTitle
      : chapter.seq
        ? `第 ${chapter.seq} 章「${rawTitle}」`
        : rawTitle
    : chapter && chapter.seq
      ? `第 ${chapter.seq} 章`
      : '当前章';

  const list = (Array.isArray(findings) ? findings : []).filter(
    (item) => item && (String(item.text || '').trim() || String(item.quote || '').trim())
  );
  if (list.length) {
    const lines = [`承接${chapterLabel}的审稿意见，请逐条处理：`];
    list.forEach((item, index) => {
      const flag = item.severity === 'hard' ? '硬伤' : '建议';
      lines.push(`${index + 1}. [${flag}] ${String(item.text || '').trim()}`);
      const quote = String(item.quote || '').trim();
      if (quote) lines.push(`   原文片段「${quote}」`);
    });
    lines.push('只改这几处，其余段落保持不动。');
    return lines.join('\n');
  }

  const quote = String((finding && (finding.quote || finding.text)) || '').trim();
  if (quote) {
    return `承接${chapterLabel}的这条意见：「${quote}」。`;
  }
  return `承接${chapterLabel}，继续。`;
}
