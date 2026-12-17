'use strict';

/**
 * 读者审：逐段只问三件事，答不上来就删。
 *
 * 这里验证的是应用规则，不是模型判断力：
 *   - delete 删段，rewrite 换段，keep 不动；
 *   - 末段（章末钩子）不删只可改；
 *   - 改写文本不合规（空、含换行、比原文长太多、含禁写词）一律不采纳；
 *   - 审稿失败或超时不阻塞交付，正文照发；
 *   - 章末必须留一句能说清的未解问题，答不上来只改末段。
 */

const test = require('node:test');
const assert = require('node:assert');

const readerReview = require('../services/agent/readerReview');

const BODY = [
  '甲走进门洞，把符传递过去。',
  '门洞里很暗，墙上挂着旧灯。',
  '乙接过符传，看了很久，没有说话。',
  '乙把符传递还给甲，说这件事他不能答应。',
  '甲站在原地，想了很久。',
].join('\n\n');

const PLAN = {
  beats: [
    {
      id: 'B1',
      type: '行动',
      actor: '甲',
      choice: '递出符传',
      givesUp: '自己的退路',
      newInfo: '乙不接',
    },
  ],
};

function reviewer(reply) {
  return async ({ system }) => {
    if (system === readerReview.HOOK_SYSTEM) {
      return { parsed: reply.hook || { clear: true, question: '乙为什么不答应' } };
    }
    return { parsed: { verdicts: reply.verdicts || [] } };
  };
}

test('答不上「读者多知道了什么」的段被删，重复前文的段也被删', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    runReview: reviewer({
      verdicts: [
        { index: 1, newInfo: '甲递出符传', choice: '甲递出', repeats: false, action: 'keep' },
        { index: 2, newInfo: '', choice: '', repeats: false, action: 'delete', reason: '纯环境' },
        { index: 3, newInfo: '', choice: '', repeats: true, action: 'delete', reason: '重复前文' },
        { index: 4, newInfo: '乙拒绝', choice: '乙递还', repeats: false, action: 'keep' },
      ],
    }),
  });

  assert.ok(!out.text.includes('墙上挂着旧灯'), '空转段必须删掉');
  assert.ok(!out.text.includes('乙接过符传'), '重复前文的段必须删掉');
  assert.match(out.text, /甲走进门洞/);
  assert.match(out.text, /乙把符传递还给甲/);
  assert.deepStrictEqual(out.removed, [1, 2]);
  assert.strictEqual(out.stats.removed, 2);
  assert.strictEqual(out.stats.kept, 2);
});

test('章末钩子不删，只可改', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    runReview: reviewer({
      verdicts: [{ index: 5, newInfo: '', choice: '', repeats: true, action: 'delete' }],
    }),
  });

  assert.ok(out.text.includes('甲站在原地，想了很久。'), '末段不许删');
  assert.deepStrictEqual(out.removed, []);
});

test('改写文本必须是一整段、不比原文长太多、不含禁写词', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    bannedWords: ['禁词'],
    runReview: reviewer({
      verdicts: [
        {
          index: 4,
          newInfo: '乙拒绝',
          choice: '乙递还',
          repeats: false,
          action: 'rewrite',
          text: '乙把符传递还给甲，说这件事他不能答应，甲的退路断了。',
        },
        {
          index: 3,
          newInfo: '乙看了很久',
          choice: '',
          repeats: false,
          action: 'rewrite',
          text: '乙接过符传，看了很久，没有说话。\n\n他其实在等甲先开口。',
        },
        {
          index: 1,
          newInfo: '甲递出符传',
          choice: '甲递出',
          repeats: false,
          action: 'rewrite',
          text: '甲走进门洞，把符传递过去，这是一段含禁词的改写。',
        },
      ],
    }),
  });

  assert.match(out.text, /甲的退路断了/, '合规改写写回正文');
  assert.strictEqual(out.rewritten.length, 1);
  assert.ok(out.text.includes('乙接过符传，看了很久，没有说话。'), '含换行的改写不采纳');
  assert.ok(!out.text.includes('含禁词'), '含禁写词的改写不采纳');
  assert.strictEqual(out.stats.rejected, 2);
});

test('审稿失败或超时不阻塞交付：正文原样发出', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    runReview: async () => {
      const err = new Error('timeout');
      err.code = 'AI_TIMEOUT';
      throw err;
    },
  });

  assert.strictEqual(out.text, BODY);
  assert.strictEqual(out.removed.length, 0);
  assert.strictEqual(out.rewritten.length, 0);
  assert.ok(out.stats.failed > 0);
});

test('章末没留能说清的未解问题：只改末段', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    runReview: reviewer({
      verdicts: [],
      hook: {
        clear: false,
        question: '乙为什么不肯答应',
        text: '甲站在原地，听见门外有人报了一声：司空府来人了。',
      },
    }),
  });

  assert.ok(out.stats.hookRewritten);
  assert.match(out.text, /司空府来人了/);
  assert.ok(!out.text.includes('想了很久'), '原末段被换掉');
  assert.ok(out.text.includes('甲走进门洞'), '前面的段落一个字不动');
});

test('作者原文不动：allowEditUserText=false 时开头的作者段落既不删也不改', async () => {
  const out = await readerReview.reviewChapterByReader({
    text: BODY,
    plan: PLAN,
    protectedParagraphs: 2,
    allowEditUserText: false,
    runReview: reviewer({
      verdicts: [
        { index: 1, newInfo: '', choice: '', repeats: true, action: 'delete' },
        { index: 2, newInfo: '', choice: '', repeats: true, action: 'rewrite', text: '改写后的第二段。' },
        { index: 3, newInfo: '乙看了很久', choice: '乙没说话', repeats: false, action: 'delete' },
      ],
    }),
  });

  assert.ok(out.text.includes('甲走进门洞，把符传递过去。'), '作者原文不删');
  assert.ok(out.text.includes('门洞里很暗，墙上挂着旧灯。'), '作者原文不改');
  assert.ok(!out.text.includes('乙接过符传'), '后面的 AI 段落照常删');
  assert.strictEqual(out.stats.reviewed, 1, '作者段落不送审');
});

test('rewriteProblem 逐条拦下不合规的改写', () => {
  const original = '这是一段比较长的原文，用来测试长度上限是否生效。'.repeat(3);
  assert.strictEqual(readerReview.rewriteProblem('', original, []), 'empty');
  assert.strictEqual(readerReview.rewriteProblem('含\n换行', original, []), 'multiline');
  assert.strictEqual(readerReview.rewriteProblem(original, original, []), 'same');
  assert.strictEqual(readerReview.rewriteProblem(original + original, original, []), 'too_long');
  assert.strictEqual(readerReview.rewriteProblem('含禁词', original, ['禁词']), 'banned_word');
  assert.strictEqual(readerReview.rewriteProblem('更短但合规的改写', original, ['禁词']), '');
});
