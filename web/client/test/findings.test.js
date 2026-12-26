import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIN_QUOTE_LENGTH,
  normalizeQuote,
  findQuoteRange,
  locateFindings,
  collectCriticFindings,
  buildAdoptPrompt,
  dedupeFindings,
  buildBatchAdoptPrompt,
  sendAdoptionBatch,
} from '../src/components/Assistant/findings.js';

/**
 * 审稿意见锚点匹配测试。
 *
 * 覆盖产品约定的四种落点：
 *   - 精确块 ID
 *   - 片段唯一命中
 *   - 多处命中 / 找不到 → 降级为全章建议
 * 另外覆盖归一化、省略号截断、消息收集与采纳指令。
 */

const blocks = [
  { id: 'b1', type: 'paragraph', content: '十点整，雨落下来。林叙把灯芯挑亮。' },
  { id: 'b2', type: 'paragraph', content: '陈默把伞收了，雨水顺着伞骨往下淌。' },
  { id: 'b3', type: 'paragraph', content: '“别动。”他说，“门外有人。”' },
];

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

test('normalizeQuote: 去空白 + 全角标点转半角 + 省略号统一', () => {
  assert.equal(normalizeQuote('十点整，\n雨落下来。'), '十点整,雨落下来.');
  assert.equal(normalizeQuote('“别动……”'), '"别动…"');
});

// ---------------------------------------------------------------------------
// 句级区间
// ---------------------------------------------------------------------------

test('findQuoteRange: 返回原文区间；空白不参与匹配，但会影响下标', () => {
  const content = '十点整，\n雨落下来。 林叙把灯芯挑亮。';
  assert.deepEqual(findQuoteRange(content, '雨落下来。林叙'), { start: 5, end: 13 });
});

test('findQuoteRange: 找不到时返回 null', () => {
  assert.equal(findQuoteRange('完全不相干的一段话', '雨落下来'), null);
});

test('findQuoteRange: 被空格隔开的省略号也能正确映射回原文区间', () => {
  assert.deepEqual(findQuoteRange('他说…… 然后走了。', '他说……然后'), {
    start: 0,
    end: 7,
  });
});

test('locateFindings: 句级定位同时给出段内字符区间', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', blockId: 'b1', quote: '林叙把灯芯挑亮', text: '细节多余。' },
  ]);
  assert.equal(found.precision, 'quote');
  assert.deepEqual(found.range, { start: 9, end: 16 });
});

// ---------------------------------------------------------------------------
// ① 精确块 ID
// ---------------------------------------------------------------------------

test('locateFindings: 块 ID 命中且块内含 quote → 用该块', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', blockId: 'b2', quote: '陈默把伞收了', text: '动作交代太急。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b2');
  assert.equal(found.index, 1);
});

test('locateFindings: 模型报的块 ID 错了，但 quote 全文唯一 → 按片段命中', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', blockId: 'b1', quote: '陈默把伞收了', text: '动作交代太急。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b2');
});

test('locateFindings: 块 ID 不存在时退回片段匹配', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', blockId: 'b9', quote: '林叙把灯芯挑亮', text: '细节多余。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b1');
});

// ---------------------------------------------------------------------------
// ② 片段唯一命中
// ---------------------------------------------------------------------------

test('locateFindings: 只有 quote 时按唯一命中的块落点', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '雨水顺着伞骨往下淌', text: '这句可以更克制。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b2');
});

test('locateFindings: 空白与全角标点不同也能认出来', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '别动。”他说，\n“门外有人', text: '对白拆得太碎。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b3');
});

// ---------------------------------------------------------------------------
// ③ 多处命中 → 未定位
// ---------------------------------------------------------------------------

test('locateFindings: 片段命中多个块 → 未定位（多处命中）', () => {
  const many = [
    { id: 'b1', content: '雨落在窗棂上，他把窗关上。' },
    { id: 'b2', content: '雨落在窗棂上，她把灯吹灭。' },
  ];
  const [found] = locateFindings(many, [
    { id: 'f1', quote: '雨落在窗棂上，', text: '开场重复。' },
  ]);
  assert.equal(found.status, 'unlocated');
  assert.equal(found.reason, 'ambiguous');
  assert.equal(found.blockId, undefined);
});

test('locateFindings: 即使指定了块 ID，全文多处命中也不强行挂', () => {
  const many = [
    { id: 'b1', content: '雨落在窗棂上，他把窗关上。' },
    { id: 'b2', content: '雨落在窗棂上，她把灯吹灭。' },
  ];
  const [found] = locateFindings(many, [
    { id: 'f1', blockId: 'b9', quote: '雨落在窗棂上，', text: '开场重复。' },
  ]);
  assert.equal(found.status, 'unlocated');
  assert.equal(found.reason, 'ambiguous');
});

// ---------------------------------------------------------------------------
// ④ 零命中 → 失效（引文已不在正文里，不再当待办）
// ---------------------------------------------------------------------------

test('locateFindings: 全文找不到 → 失效（未找到）', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '完全不相干的一段话在这里', text: '需要补一段过渡。' },
  ]);
  assert.equal(found.status, 'stale');
  assert.equal(found.reason, 'not_found');
});

test('locateFindings: 指定的块还在但原文已改 → 失效', () => {
  const edited = [{ id: 'b2', content: '陈默把伞收进包里，雨水顺着包带往下淌。' }];
  const [found] = locateFindings(edited, [
    { id: 'f1', blockId: 'b2', quote: '陈默把伞收了', text: '动作交代太急。' },
  ]);
  assert.equal(found.status, 'stale');
  assert.equal(found.reason, 'changed');
  assert.equal(found.blockId, undefined);
  assert.equal(found.range, undefined);
});

test(`locateFindings: 少于 ${MIN_QUOTE_LENGTH} 字的片段不参与匹配`, () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '雨落', text: '太短。' },
  ]);
  assert.equal(found.status, 'unlocated');
  assert.equal(found.reason, 'invalid');
});

// ---------------------------------------------------------------------------
// 省略号截断
// ---------------------------------------------------------------------------

test('locateFindings: 省略号结尾的截断片段按唯一前缀命中', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '陈默把伞收了，雨水顺着伞骨…', text: '后半句像在凑字。' },
  ]);
  assert.equal(found.status, 'located');
  assert.equal(found.blockId, 'b2');
});

test('locateFindings: 省略号前缀多处命中 → 未定位', () => {
  const many = [
    { id: 'b1', content: '陈默把伞收了，雨水顺着伞骨往下淌。' },
    { id: 'b2', content: '陈默把伞收了，雨水顺着伞骨滴进领口。' },
  ];
  const [found] = locateFindings(many, [
    { id: 'f1', quote: '陈默把伞收了，雨水顺着伞骨…', text: '重复。' },
  ]);
  assert.equal(found.status, 'unlocated');
  assert.equal(found.reason, 'ambiguous');
});

test('locateFindings: 省略号前缀找不到 → 失效', () => {
  const [found] = locateFindings(blocks, [
    { id: 'f1', quote: '他推门走进雨里，街上一个人也…', text: '缺少收束。' },
  ]);
  assert.equal(found.status, 'stale');
  assert.equal(found.reason, 'not_found');
});

test('locateFindings: 空 findings / 空 blocks 不报错', () => {
  assert.deepEqual(locateFindings(blocks, []), []);
  assert.deepEqual(locateFindings(blocks, null), []);
  const [found] = locateFindings([], [{ id: 'f1', quote: '雨落下来，他把窗关上', text: '问题。' }]);
  assert.equal(found.status, 'stale');
});

// ---------------------------------------------------------------------------
// 消息收集
// ---------------------------------------------------------------------------

test('collectCriticFindings: 收 critic 与 editor 的 comment，按正文出现顺序编号', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', quote: '林叙把灯芯挑亮', text: '细节多余。' },
        { id: 'f2', quote: '完全不相干的一段话在这里', text: '补过渡。' },
      ],
    },
    {
      id: 'a2',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [{ id: 'f3', quote: '陈默把伞收了', text: '动作太急。' }],
    },
    {
      id: 'a3',
      role: 'assistant',
      roleKey: 'editor',
      action: 'comment',
      findings: [{ id: 'f4', quote: '林叙把灯芯挑亮', text: '不该处理。' }],
    },
    {
      id: 'a4',
      role: 'assistant',
      roleKey: 'critic',
      action: 'replace',
      findings: [{ id: 'f5', quote: '林叙把灯芯挑亮', text: '不是 comment。' }],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  // editor 的 comment 也收（批注式改稿里编辑同样给改法），replace 的不收。
  assert.equal(list.length, 4);
  // 未定位/失效不占号：三条落到正文的意见拿到 1、2、3
  assert.deepEqual(list.map((f) => f.marker), [1, 2, 3, 0]);
  // 按块序：b1（a1 f1）→ b1（a3 f4，同一起点按消息顺序）→ b2 → 未定位
  assert.equal(list[0].messageId, 'a1');
  assert.equal(list[0].status, 'located');
  assert.equal(list[0].blockId, 'b1');
  assert.equal(list[1].messageId, 'a3');
  assert.equal(list[1].status, 'located');
  assert.equal(list[2].messageId, 'a2');
  assert.equal(list[2].status, 'located');
  assert.equal(list[2].blockId, 'b2');
  assert.equal(list[3].messageId, 'a1');
  assert.equal(list[3].status, 'stale');
});

test('collectCriticFindings: 同一段多条意见拿到相邻号码，不重号不跳号', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', blockId: 'b2', quote: '雨水顺着伞骨往下淌', text: '后半句太满。' },
        { id: 'f2', blockId: 'b1', quote: '林叙把灯芯挑亮', text: '细节多余。' },
        { id: 'f3', blockId: 'b1', quote: '十点整，雨落下来', text: '开场太慢。' },
      ],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  assert.deepEqual(list.map((f) => f.marker), [1, 2, 3]);
  // b1 上的两条按原文起点排序，且号码相邻
  assert.deepEqual(
    list.filter((f) => f.blockId === 'b1').map((f) => f.marker),
    [1, 2]
  );
  assert.equal(list[2].blockId, 'b2');
});

test('collectCriticFindings: 旧消息没有 findings 时返回空数组', () => {
  const messages = [
    { id: 'a1', role: 'assistant', roleKey: 'critic', action: 'comment', content: '纯文本建议' },
  ];
  assert.deepEqual(collectCriticFindings(messages, blocks), []);
});

test('collectCriticFindings: 失效意见不占正文编号', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', blockId: 'b2', quote: '这句已经被删掉了', text: '旧意见。' },
        { id: 'f2', blockId: 'b1', quote: '林叙把灯芯挑亮', text: '细节多余。' },
      ],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  assert.deepEqual(
    list.map((f) => f.status),
    ['located', 'stale']
  );
  assert.deepEqual(
    list.map((f) => f.marker),
    [1, 0]
  );
});

test('collectCriticFindings: 已处理意见不占号，保留 handled 供整块收起', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', blockId: 'b2', quote: '陈默把伞收了', text: '已处理。', handled: true },
        { id: 'f2', blockId: 'b1', quote: '林叙把灯芯挑亮', text: '仍待处理。' },
        // 已处理且原文已被改掉：也不该再以「失效」出现在编号里
        { id: 'f3', blockId: 'b2', quote: '这句已经被删掉了', text: '已处理。', handled: true },
      ],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  // 只有 f2 拿号；两条 handled 排在后面且 marker=0
  assert.deepEqual(
    list.map((f) => f.marker),
    [1, 0, 0]
  );
  assert.deepEqual(
    list.map((f) => f.id),
    ['f2', 'f1', 'f3']
  );
  assert.equal(list.filter((f) => f.handled).length, 2);
});

test('collectCriticFindings: 硬伤/建议与忽略状态随意见带出；已忽略不占号', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', blockId: 'b1', quote: '林叙把灯芯挑亮', text: '时间线对不上。', severity: 'hard' },
        { id: 'f2', blockId: 'b2', quote: '陈默把伞收了', text: '措辞可以更克制。', severity: 'advice' },
        {
          id: 'f3',
          blockId: 'b3',
          quote: '门外有人',
          text: '这句我不同意。',
          severity: 'advice',
          review: { verdict: 'ignored', reason: '有意留白' },
        },
        // 没标 severity 的旧意见按建议处理，不升格成硬伤
        { id: 'f4', quote: '十点整，雨落下来', text: '旧意见。' },
      ],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  const byId = new Map(list.map((finding) => [finding.id, finding]));

  assert.equal(byId.get('f1').severity, 'hard');
  assert.equal(byId.get('f2').severity, 'advice');
  assert.equal(byId.get('f4').severity, 'advice');
  assert.equal(byId.get('f3').review.verdict, 'ignored');
  // 已忽略不占正文编号：f4、f1、f2 拿 1、2、3，f3 排在后面且 marker=0
  assert.equal(byId.get('f3').marker, 0);
  assert.deepEqual(
    list.map((f) => f.marker),
    [1, 2, 3, 0]
  );
});

test('collectCriticFindings: 可定位意见带段落标签，供界面替代全局编号', () => {
  const messages = [
    {
      id: 'a1',
      role: 'assistant',
      roleKey: 'critic',
      action: 'comment',
      findings: [
        { id: 'f1', quote: '陈默把伞收了', text: '动作太急。' },
        { id: 'f2', quote: '林叙把灯芯挑亮', text: '细节多余。' },
      ],
    },
  ];

  const list = collectCriticFindings(messages, blocks);
  assert.deepEqual(
    list.map((finding) => finding.paragraphLabel),
    [1, 2]
  );
});

// ---------------------------------------------------------------------------
// 采纳指令
// ---------------------------------------------------------------------------

test('buildAdoptPrompt: 带意见正文、锚定片段与只改这一段', () => {
  const prompt = buildAdoptPrompt({
    text: '动作交代太急。',
    quote: '陈默把伞收了',
  });
  assert.match(prompt, /动作交代太急。/);
  assert.match(prompt, /原文片段「陈默把伞收了」/);
  assert.match(prompt, /只改这一段，其余保持不动。/);
});

// ---------------------------------------------------------------------------
// 批量采纳
// ---------------------------------------------------------------------------

const located = (id, marker, quote, text) => ({
  key: `msg:${id}`,
  marker,
  quote,
  text,
  status: 'located',
  blockId: 'b1',
});

const unlocated = (id, marker, text, quote = '') => ({
  key: `msg:${id}`,
  marker,
  quote,
  text,
  status: 'unlocated',
  reason: 'not_found',
});

/** 假发送器：记录每次调用，便于断言「只发一次」。 */
function makeSender(ok = true) {
  const calls = [];
  const fn = async (prompt, options) => {
    calls.push({ prompt, options });
    return ok;
  };
  return { fn, calls };
}

test('buildBatchAdoptPrompt: 三条意见按勾选顺序逐条列出，各带原文片段', () => {
  const list = [
    located('f3', 3, '他说门外有人', '收尾太拖。'),
    located('f1', 1, '林叙把灯芯挑亮', '细节多余。'),
    located('f2', 2, '陈默把伞收了', '动作太急。'),
  ];

  const prompt = buildBatchAdoptPrompt(list);
  assert.match(prompt, /1\. 意见：收尾太拖。/);
  assert.match(prompt, /2\. 意见：细节多余。/);
  assert.match(prompt, /3\. 意见：动作太急。/);

  const i1 = prompt.indexOf('原文片段「他说门外有人」');
  const i2 = prompt.indexOf('原文片段「林叙把灯芯挑亮」');
  const i3 = prompt.indexOf('原文片段「陈默把伞收了」');
  assert.ok(i1 >= 0 && i1 < i2 && i2 < i3, '原文片段顺序应与勾选顺序一致');

  assert.match(prompt, /只改这几处，其余段落保持不动/);
  assert.match(prompt, /以不破坏前文事实为先/);
});

test('dedupeFindings: 相同片段 + 相同意见只算一条，顺序保留', () => {
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');
  const dup = located('f9', 9, '陈默把伞收了', '动作太急。');
  const other = located('f2', 2, '陈默把伞收了', '这句可以更克制。');
  const list = dedupeFindings([a, dup, other]);

  assert.equal(list.length, 2);
  assert.equal(list[0], a);
  assert.equal(list[1], other);
});

test('buildBatchAdoptPrompt: 重复勾选同一条，请求体里只出现一次', () => {
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');
  const dup = located('f9', 9, '陈默把伞收了', '动作太急。');

  const prompt = buildBatchAdoptPrompt([a, dup]);
  assert.equal(prompt.match(/动作太急。/g).length, 1);
  assert.equal(prompt.match(/原文片段「陈默把伞收了」/g).length, 1);
});

test('buildBatchAdoptPrompt: 同一块多条意见不合并，按勾选顺序分别列出', () => {
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');
  const b = located('f2', 2, '陈默把伞收了', '雨水描写重复。');

  const prompt = buildBatchAdoptPrompt([a, b]);
  const ia = prompt.indexOf('意见：动作太急。');
  const ib = prompt.indexOf('意见：雨水描写重复。');
  assert.ok(ia >= 0 && ib >= 0 && ia < ib);
  assert.equal(prompt.match(/原文片段「陈默把伞收了」/g).length, 2);
});

test('buildBatchAdoptPrompt: 未定位的全章建议带「全章级」标记', () => {
  const prompt = buildBatchAdoptPrompt([
    located('f1', 1, '陈默把伞收了', '动作太急。'),
    unlocated('f2', 2, '整章节奏偏慢，建议压缩铺垫。'),
  ]);

  assert.match(prompt, /（全章级要求，无具体段落锚点）/);
  assert.ok(prompt.indexOf('动作太急。') < prompt.indexOf('全章级要求'));
});

test('sendAdoptionBatch: 三条意见只发一次 /chat，roleKey=writer', async () => {
  const sender = makeSender(true);
  const list = [
    located('f3', 3, '他说门外有人', '收尾太拖。'),
    located('f1', 1, '林叙把灯芯挑亮', '细节多余。'),
    located('f2', 2, '陈默把伞收了', '动作太急。'),
  ];

  const result = await sendAdoptionBatch(sender.fn, list);
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].options.roleKey, 'writer');
  assert.ok(result.ok);
  assert.equal(result.sent, true);
  assert.deepEqual(result.keys, ['msg:f3', 'msg:f1', 'msg:f2']);

  const prompt = sender.calls[0].prompt;
  assert.match(prompt, /收尾太拖。/);
  assert.match(prompt, /细节多余。/);
  assert.match(prompt, /动作太急。/);
  assert.match(prompt, /原文片段「他说门外有人」/);
  assert.match(prompt, /原文片段「林叙把灯芯挑亮」/);
  assert.match(prompt, /原文片段「陈默把伞收了」/);
});

test('sendAdoptionBatch: 重复勾选只发一份，请求体只出现一次', async () => {
  const sender = makeSender(true);
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');

  await sendAdoptionBatch(sender.fn, [a, { ...a, key: 'msg:f9', marker: 9 }]);
  assert.equal(sender.calls.length, 1);
  assert.equal(sender.calls[0].prompt.match(/动作太急。/g).length, 1);
});

test('sendAdoptionBatch: 失败返回 ok=false 且携带 keys（调用方不得标记）', async () => {
  const sender = makeSender(false);
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list);
  assert.equal(sender.calls.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.sent, true);
  assert.deepEqual(result.keys, ['msg:f1']);
});

test('sendAdoptionBatch: 单条采纳仍走一次请求（原路径不坏）', async () => {
  const sender = makeSender(true);
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list);
  assert.equal(sender.calls.length, 1);
  assert.equal(result.ok, true);
  assert.match(sender.calls[0].prompt, /动作太急。/);
  assert.match(sender.calls[0].prompt, /原文片段「陈默把伞收了」/);
});

test('sendAdoptionBatch: 没有勾选任何一条时不发请求', async () => {
  const sender = makeSender(true);

  const result = await sendAdoptionBatch(sender.fn, []);
  assert.equal(sender.calls.length, 0);
  assert.equal(result.ok, false);
  assert.equal(result.sent, false);
  assert.deepEqual(result.keys, []);
});

// ---------------------------------------------------------------------------
// inline 通道（已定位意见走 /api/ai/inline）
// ---------------------------------------------------------------------------

const blocksForInline = [
  { id: 'b1', type: 'paragraph', content: '陈默把伞收了，雨水顺着伞骨往下淌。' },
  { id: 'b2', type: 'paragraph', content: '林叙把灯芯挑亮，火光映在窗纸上。' },
];

/** 假 inline 调用器：记录每次调用，返回预设响应。 */
function makeInlineFn(response) {
  const calls = [];
  const fn = async (params) => {
    calls.push(params);
    return response;
  };
  return { fn, calls };
}

test('sendAdoptionBatch: 已定位意见走 inline，不走 chat', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'replace', content: '改写后的正文' });
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list, {
    blocks: blocksForInline,
    workId: 'w1',
    chapterId: 'c1',
    inlineFn: inline.fn,
  });

  // chat 不应被调用
  assert.equal(sender.calls.length, 0);
  // inline 应被调用一次
  assert.equal(inline.calls.length, 1);
  const call = inline.calls[0];
  assert.equal(call.action, 'rewrite');
  assert.equal(call.blockId, 'b1');
  assert.equal(call.roleKey, 'writer');
  assert.equal(call.workId, 'w1');
  assert.equal(call.chapterId, 'c1');
  assert.equal(call.selection, blocksForInline[0].content);
  assert.match(call.instruction, /动作太急。/);
  // 响应被收集进 blockUpdates
  assert.equal(result.ok, true);
  assert.equal(result.blockUpdates.length, 1);
  assert.equal(result.blockUpdates[0].blockId, 'b1');
  assert.equal(result.blockUpdates[0].content, '改写后的正文');
  assert.equal(result.blockUpdates[0].action, 'replace');
});

test('sendAdoptionBatch: 同一块多条意见合并成一次 inline 调用', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'replace', content: '改写后' });
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');
  const b = { ...located('f2', 2, '雨水顺着伞骨', '雨水描写重复。'), blockId: 'b1' };

  await sendAdoptionBatch(sender.fn, [a, b], {
    blocks: blocksForInline,
    inlineFn: inline.fn,
  });

  assert.equal(inline.calls.length, 1, '同一块只调一次 inline');
  assert.match(inline.calls[0].instruction, /动作太急。/);
  assert.match(inline.calls[0].instruction, /雨水描写重复。/);
});

test('sendAdoptionBatch: 不同块的意见各自调一次 inline', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'replace', content: 'x' });
  const a = located('f1', 1, '陈默把伞收了', '动作太急。');
  const b = { ...located('f2', 2, '林叙把灯芯挑亮', '细节多余。'), blockId: 'b2' };

  await sendAdoptionBatch(sender.fn, [a, b], {
    blocks: blocksForInline,
    inlineFn: inline.fn,
  });

  assert.equal(inline.calls.length, 2);
  assert.equal(inline.calls[0].blockId, 'b1');
  assert.equal(inline.calls[1].blockId, 'b2');
});

test('sendAdoptionBatch: 未定位意见仍走 chat，已定位走 inline', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'replace', content: 'x' });
  const list = [
    located('f1', 1, '陈默把伞收了', '动作太急。'),
    unlocated('f2', 2, '整章节奏偏慢。'),
  ];

  const result = await sendAdoptionBatch(sender.fn, list, {
    blocks: blocksForInline,
    inlineFn: inline.fn,
  });

  assert.equal(inline.calls.length, 1);
  assert.equal(sender.calls.length, 1);
  assert.match(sender.calls[0].prompt, /整章节奏偏慢。/);
  assert.match(sender.calls[0].prompt, /全章级/);
  assert.equal(result.ok, true);
  assert.equal(result.blockUpdates.length, 1);
});

test('sendAdoptionBatch: inline 返回 comment（无正文）时 ok=false', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'comment', content: '我觉得不用改', reason: '没问题' });
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list, {
    blocks: blocksForInline,
    inlineFn: inline.fn,
  });

  assert.equal(result.ok, false);
  assert.equal(result.blockUpdates.length, 0);
});

test('sendAdoptionBatch: inline 抛错时 ok=false', async () => {
  const sender = makeSender(true);
  const inlineFn = async () => {
    throw new Error('网络错误');
  };
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list, {
    blocks: blocksForInline,
    inlineFn,
  });

  assert.equal(result.ok, false);
  assert.equal(result.sent, false);
});

test('sendAdoptionBatch: append 动作也收集进 blockUpdates', async () => {
  const sender = makeSender(true);
  const inline = makeInlineFn({ action: 'append', content: '追加的内容' });
  const list = [located('f1', 1, '陈默把伞收了', '动作太急。')];

  const result = await sendAdoptionBatch(sender.fn, list, {
    blocks: blocksForInline,
    inlineFn: inline.fn,
  });

  assert.equal(result.ok, true);
  assert.equal(result.blockUpdates[0].action, 'append');
  assert.equal(result.blockUpdates[0].content, '追加的内容');
});
