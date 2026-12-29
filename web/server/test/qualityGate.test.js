'use strict';

/**
 * 离线质量门禁的回归。
 *
 * 这一组用例不碰数据库、不调模型：
 *   - 每个检查项都能单独复现（解析、字数、黑名单、节拍、重复、数字）；
 *   - 同一份文本连跑两次结果逐项一致；
 *   - 留档运行记录 2026-11-06 必须报出三处时间互斥并判 draft。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { evaluate, checkNumbers, parseNumber } = require('../services/quality/gate');
const { measureText } = require('../services/baseline/profile');
const { parseFrontmatter } = require('../scripts/quality-gate');

const FIXTURE_PATH = path.join(__dirname, 'fixtures/baseline/sample.md');
const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');

const RUN_PATH = path.join(
  __dirname,
  '../../../docs/superpowers/baseline/runs/2026-11-06-v16-brief-handover-once.md'
);

function statusOf(result, id) {
  return result.checks.find((check) => check.id === id);
}

test('数字解析：中文与阿拉伯数字都按同一数值比较', () => {
  assert.strictEqual(parseNumber('十八'), 18);
  assert.strictEqual(parseNumber('十四'), 14);
  assert.strictEqual(parseNumber('二十四'), 24);
  assert.strictEqual(parseNumber('6'), 6);
  assert.strictEqual(parseNumber('几十'), null);
});

test('干净样本 + 匹配的字数目标：判可交付', () => {
  const result = evaluate({ text: fixtureText, chapterWords: 924 });
  assert.strictEqual(result.status, 'pass');
  assert.deepStrictEqual(result.reasons, []);
  for (const check of result.checks) {
    assert.ok(['pass', 'skip'].includes(check.status), `${check.id} 不应失败：${check.detail}`);
  }
});

test('空正文：解析与字数都不通过，判草稿', () => {
  const result = evaluate({ text: '   ', chapterWords: 924 });
  assert.strictEqual(result.status, 'draft');
  assert.strictEqual(statusOf(result, 'input').status, 'fail');
  assert.strictEqual(statusOf(result, 'words').status, 'fail');
});

test('黑名单命中：判草稿并给出词与出处', () => {
  const result = evaluate({
    text: `${fixtureText}\n\n他嘴角勾起，没有再说。`,
    chapterWords: 924,
  });
  assert.strictEqual(result.status, 'draft');
  const check = statusOf(result, 'blacklist');
  assert.strictEqual(check.status, 'fail');
  assert.match(check.detail, /嘴角勾起/);
});

test('节拍覆盖：缺项时判草稿，并列出缺哪一拍', () => {
  const text = '他今年十八岁，父亲站在门口。';
  const brief = {
    items: [
      { id: 'R1', kind: 'mustReveal', text: '主角年龄', keywords: ['十八岁'] },
      { id: 'R2', kind: 'mustPresent', text: '母亲出场', keywords: ['母亲'] },
    ],
  };
  const result = evaluate({ text, brief, chapterWords: 20 });
  assert.strictEqual(statusOf(result, 'beats').status, 'fail');
  assert.deepStrictEqual(statusOf(result, 'beats').coverage.missing, ['R2']);
  assert.strictEqual(result.status, 'draft');
});

test('节拍覆盖：关键词都在时该项通过', () => {
  const text = '他今年十八岁，父亲站在门口。';
  const brief = {
    items: [
      { id: 'R1', kind: 'mustReveal', text: '主角年龄', keywords: ['十八岁'] },
      { id: 'R2', kind: 'mustPresent', text: '父亲出场', keywords: ['父亲'] },
    ],
  };
  const result = evaluate({ text, brief, chapterWords: 20 });
  const check = statusOf(result, 'beats');
  assert.strictEqual(check.status, 'pass');
  assert.strictEqual(check.coverage.covered, 2);
});

test('重复候选：整段重复只提示不拦交付，并逐对追问含义是否相同', () => {
  const paragraph = '他把茶碗推到对方面前，说再等一刻，谁也没有动。';
  const result = evaluate({
    text: `${paragraph}\n\n${paragraph}`,
    chapterWords: measureText(`${paragraph}\n\n${paragraph}`).words,
  });
  const duplicate = statusOf(result, 'duplicate');
  assert.strictEqual(duplicate.status, 'fail');
  assert.strictEqual(duplicate.blocking, false, '重复不能拦交付');
  assert.ok(duplicate.candidates.length >= 1, '应给出疑似重复对');
  assert.match(duplicate.detail, /含义一样吗/);
  assert.strictEqual(result.status, 'pass', '只有重复时仍然可交付');
  assert.ok(result.reasons.every((reason) => reason.severity === 'warn'));
});

test('数字冲突：年龄差、没见年数、这N年三处互斥全部报出', () => {
  const text = [
    '杨平今年十八岁。他是四岁来的温县，在司马家一住十四年。',
    '司马懿笑着说：「你爹把你扔我们家一扔十年，自己躲山里清静。」',
    '十年没见，他爹比记忆里瘦。',
    '司马防说：「这六年，你在我家吃、在我家住。」',
  ].join('\n\n');
  const check = checkNumbers(text);
  assert.strictEqual(check.status, 'fail');
  const spans = check.findings.filter((item) => item.kind === 'yearSpan');
  assert.ok(spans.length >= 3, `应报出至少三处时间互斥，实际 ${spans.length}`);
  assert.match(spans.map((item) => item.detail).join('\n'), /10 年.*14 年/s);
  assert.match(spans.map((item) => item.detail).join('\n'), /6 年.*14 年/s);
});

test('数字冲突：同段人数与物件数量对不上', () => {
  const people = checkNumbers('屋里三个人谁都没动。门一开，又进来两个人。');
  assert.strictEqual(people.status, 'fail');
  assert.ok(people.findings.some((item) => item.kind === 'count'));

  const objects = checkNumbers('院里拴着三匹马，槽边还站着两匹马。');
  assert.strictEqual(objects.status, 'fail');
  assert.ok(objects.findings.some((item) => item.kind === 'count'));
});

test('数字冲突：年号年份差与「这N年」对不上', () => {
  const check = checkNumbers(
    '司马防说：「那年是初平三年，河内乱得厉害。」他顿了顿，又说：「这六年，你在我家吃、在我家住。」后来到了建安四年，杨平十八岁。'
  );
  assert.ok(
    check.findings.some((item) => item.kind === 'eraSpan'),
    '初平三年到建安四年相差 7 年，不该写成这六年'
  );
});

test('数字冲突：交出持有物后不能又写他拿着', () => {
  const check = checkNumbers('张三把玉佩递给李四。后来张三手里还攥着玉佩。');
  assert.ok(check.findings.some((item) => item.kind === 'possession'));
});

test('作者关掉 quantityDate 规则：仍然报出数字冲突，但不拦交付', () => {
  const text = '杨平今年十八岁，四岁来的，一扔十年。';
  const result = evaluate({
    text,
    chapterWords: 20,
    rules: { quantityDate: false },
  });
  const check = statusOf(result, 'numbers');
  assert.strictEqual(check.status, 'fail');
  assert.strictEqual(check.blocking, false);
  assert.strictEqual(result.status, 'pass');
  assert.ok(result.reasons.some((reason) => reason.severity === 'warn'));
});

test('同一份文本连跑两次，结论逐项一致', () => {
  const first = evaluate({ text: fixtureText, chapterWords: 924 });
  const second = evaluate({ text: fixtureText, chapterWords: 924 });
  assert.deepStrictEqual(second, first);
});

test('留档 2026-11-06：必须报出三处时间互斥并判 draft', { skip: !fs.existsSync(RUN_PATH) && '缺少留档运行记录' }, () => {
  const raw = fs.readFileSync(RUN_PATH, 'utf8');
  const { meta, text } = parseFrontmatter(raw);
  const options = { text, brief: meta.plan_brief || null, chapterWords: 0 };

  const first = evaluate(options);
  assert.strictEqual(first.status, 'draft');

  const numbers = statusOf(first, 'numbers');
  assert.strictEqual(numbers.status, 'fail');
  const spans = numbers.findings.filter((item) => item.kind === 'yearSpan');
  assert.strictEqual(spans.length, 3, `应正好报出三处时间互斥：${JSON.stringify(spans)}`);
  assert.deepStrictEqual(
    spans.map((item) => item.detail).sort(),
    [
      '时间跨度对不上：正文说「十年没见」=10 年，按「四岁来的、现在十八岁」应为 14 年',
      '时间跨度对不上：正文说「扔我们家一扔十年」=10 年，按「四岁来的、现在十八岁」应为 14 年',
      '时间跨度对不上：正文说「这六年，你在」=6 年，按「四岁来的、现在十八岁」应为 14 年',
    ].sort()
  );

  const second = evaluate(options);
  assert.deepStrictEqual(second, first, '同一文本两次运行必须逐项一致');
});
