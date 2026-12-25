/**
 * 角色交接卡：建议规则与预填草稿的单测。
 *
 * 守住三件事：
 *   - 只有完整回复才有交接卡（流式中的消息没有服务端 id）；
 *   - 写手 → 审稿人；审稿人按硬伤决定编辑或写手；
 *   - 预填草稿带上当前章与选中的意见，且不替作者发送。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ROLE_NAMES,
  handoffFor,
  handoffContext,
  handoffDraft,
} from '../src/components/Assistant/handoff.js';

function message(overrides = {}) {
  return {
    id: 'm1',
    role: 'assistant',
    roleKey: 'writer',
    content: '写好了这一章。',
    action: 'comment',
    serverMessageId: 'srv-1',
    chapterId: 'ch1',
    ...overrides,
  };
}

test('五个角色都有中文名', () => {
  assert.deepEqual(Object.keys(ROLE_NAMES).sort(), [
    'critic',
    'editor',
    'inspiler',
    'researcher',
    'writer',
  ]);
});

test('写手完整回复 → 建议审稿人', () => {
  const result = handoffFor(message());
  assert.equal(result.roleKey, 'critic');
  assert.equal(result.roleName, '审稿人');
  assert.ok(result.reason.length > 0);
});

test('流式中的回复没有服务端 id，不给交接卡', () => {
  assert.equal(handoffFor(message({ serverMessageId: '' })), null);
});

test('用户消息与计划暂停不给交接卡', () => {
  assert.equal(handoffFor(message({ role: 'user' })), null);
  assert.equal(handoffFor(message({ planPause: { options: [] } })), null);
});

test('审稿人有硬伤 → 建议编辑；只有建议 → 建议写手', () => {
  const hard = handoffFor(message({ roleKey: 'critic' }), {
    findings: [{ severity: 'hard' }, { severity: 'advice' }],
  });
  assert.equal(hard.roleKey, 'editor');
  assert.match(hard.reason, /硬伤/);

  const soft = handoffFor(message({ roleKey: 'critic' }), {
    findings: [{ severity: 'advice' }],
  });
  assert.equal(soft.roleKey, 'writer');
});

test('编辑 / 灵感师 / 资料员都交回写手', () => {
  for (const roleKey of ['editor', 'inspiler', 'researcher']) {
    const result = handoffFor(message({ roleKey }));
    assert.equal(result.roleKey, 'writer', `${roleKey} 应交给写手`);
  }
});

test('交接卡上说明会带过去的当前章与意见', () => {
  assert.deepEqual(handoffContext({ chapter: { seq: 3, title: '夜行' } }), ['第 3 章']);
  assert.deepEqual(
    handoffContext({ chapter: { seq: 3 }, finding: { quote: '原文一句' } }),
    ['第 3 章', '选中的意见']
  );
});

test('预填草稿带当前章与选中意见，作者还要自己确认发送', () => {
  const suggestion = { roleKey: 'critic', roleName: '审稿人' };
  const plain = handoffDraft({ suggestion, chapter: { seq: 3, title: '夜行' } });
  assert.match(plain, /第 3 章「夜行」/);

  const withFinding = handoffDraft({
    suggestion,
    chapter: { seq: 1, title: '第 1 章 白桦' },
    finding: { quote: '白桦树皮白色' },
  });
  assert.equal(withFinding, '承接第 1 章 白桦的这条意见：「白桦树皮白色」。');
});

test('没有章节时草稿仍然读得通', () => {
  const draft = handoffDraft({ suggestion: { roleKey: 'writer' }, chapter: null });
  assert.equal(draft, '承接当前章，继续。');
});

test('审稿交接带完整意见：逐条列全，不截 80 字', () => {
  const longOpinion =
    '这一段把主角的犹豫写成了三段解释，读者看不到他在做什么；删掉解释，只留他反复摸钥匙的动作，再让他把钥匙放回口袋。';
  const draft = handoffDraft({
    suggestion: { roleKey: 'writer', reason: '照意见改' },
    chapter: { seq: 3, title: '门外' },
    findings: [
      { severity: 'hard', text: longOpinion, quote: '他犹豫了很久，心里想了许多。' },
      { severity: 'advice', text: '章末没有钩子，收得太干净。', quote: '他终于松了口气。' },
    ],
  });
  assert.ok(draft.includes(longOpinion), '长意见必须完整保留');
  assert.ok(draft.includes('[硬伤]'));
  assert.ok(draft.includes('[建议]'));
  assert.ok(draft.includes('原文片段「他犹豫了很久，心里想了许多。」'));
  assert.ok(draft.includes('只改这几处'));
});

test('审稿交接：只有一条选中意见时也引用完整原文', () => {
  const quote = '他站在门口，像是想说什么，又像是早就知道说了也没用，最后只是把手收回去。';
  const draft = handoffDraft({
    suggestion: { roleKey: 'writer', reason: '改这一句' },
    chapter: { seq: 2, title: '第 2 章' },
    finding: { quote },
  });
  assert.ok(draft.includes(quote));
});
