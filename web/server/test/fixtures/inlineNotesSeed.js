'use strict';

/**
 * 正文批注的造数契约（后端单测与 Playwright globalSetup 共用一份）。
 *
 * 为什么放在 server/test/fixtures 而不是 e2e 目录：
 * 这份数据的形状必须与「真 critic 链路」写进 messages.payload.findings 的
 * 形状完全一致，形状的出处是服务端 normalizeAction。放在服务端测试资产里，
 * 后端用例可以直接 require 它做逐字段比对；Playwright 的 globalSetup 再引用
 * 同一个对象直写临时库，两边就不会各写一份、慢慢走样。
 *
 * 约束（与客户端 inlineNotes 的定位规则对齐）：
 *   · 每条 finding 的 quote 必须是目标块里逐字存在的句子，且不少于 6 字；
 *   · blockId 必须是真实正文块 id，不能出现 draft:pN 这类合成 id；
 *   · 锚定句只出现在一个块里，避免落成「多处命中 → 未定位」。
 */

/** 造数用的章节标题：换一个名字便于在自测里认出这条会话。 */
const SEED_CHAPTER_TITLE = '第一章 雨夜（批注造数）';

/** 正文块：中间那句是批注锚点，首尾两块用来断言「其他块完全不变」。 */
const SEED_BLOCKS = [
  {
    id: 'blk-rain-1',
    type: 'paragraph',
    content: '雨夜的巷子很窄，两边的墙挤过来，只留一线天。',
  },
  {
    id: 'blk-rain-2',
    type: 'paragraph',
    content: '陈默把伞收了，雨水顺着伞骨往下淌，在青石板上砸出一串细响。',
  },
  {
    id: 'blk-rain-3',
    type: 'paragraph',
    content: '巷口的路灯忽明忽暗，把他的影子拉长又压短。',
  },
];

/** 锚定原句：逐字来自 blk-rain-2，不含句末句号。 */
const SEED_ANCHOR_QUOTE = '雨水顺着伞骨往下淌，在青石板上砸出一串细响';

/**
 * 假模型对「接受这一处」的改写结果。
 *
 * 不带句末句号：替换区间只到原句最后一个字，句号留在正文里，
 * 避免出现「轻响。。」这种重复标点。
 */
const SEED_REPLACEMENT = '雨水顺着伞骨往下淌，在青石板上溅起一串轻响';

/** 一条审稿意见。字段集合 = normalizeAction 的 findings 产出（含 blockId）。 */
const SEED_FINDINGS = [
  {
    id: 'f-rain-1',
    quote: SEED_ANCHOR_QUOTE,
    text: '「砸出」太重，雨声应当是轻的。',
    suggestion: '换成「溅起」，收一点力度',
    severity: 'advice',
    blockId: 'blk-rain-2',
  },
];

/** 助手消息本体（不含 payload 里的 citations 等空字段）。 */
const SEED_MESSAGE = {
  role: 'assistant',
  roleKey: 'critic',
  action: 'comment',
  content: '问题清单：\n1. 第二段雨声用词偏重。',
  reason: '第二段用词偏重',
};

/**
 * messages.payload：与 critic 真实落库的 payload 同形。
 * findings 深拷贝，避免调用方改到共享常量。
 */
function buildSeedPayload() {
  return {
    action: SEED_MESSAGE.action,
    content: SEED_MESSAGE.content,
    reason: SEED_MESSAGE.reason,
    citations: [],
    findings: SEED_FINDINGS.map((finding) => ({ ...finding })),
  };
}

module.exports = {
  SEED_CHAPTER_TITLE,
  SEED_BLOCKS,
  SEED_ANCHOR_QUOTE,
  SEED_REPLACEMENT,
  SEED_FINDINGS,
  SEED_MESSAGE,
  buildSeedPayload,
};
