'use strict';

/**
 * 范文测试集与判分回归。
 *
 * 这里钉住三件事：
 *   1. 基线常量必须等于对 sample.md 的真实测量，防止有人悄悄改松及格线；
 *   2. 判分规则按设计文档 H.2：任一 A/B 项不达标即整体不合格，不取平均分，
 *      人工项没填完不能宣布通过；
 *   3. 每套考题本身必须完整（六拍、人物动机、专名清单、史实锚点），
 *      否则用残缺考题跑出来的「不达标」没有意义。
 *
 * 关于范文：`docs/superpowers/baseline/sample.md` 的版权不明，**不进仓库**。
 * 干净 checkout 下这里改用自造样本 test/fixtures/baseline/sample.md 并钉住它的
 * 哈希与实测快照——度量口径一旦漂移，快照会立刻失败；BASELINE 里的及格线本身
 * 一个数都没有动。范文存在时（作者本地）仍然逐项断言 BASELINE 等于它的实测值。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  SAMPLE_PATH,
  BASELINE,
  SAMPLE_PROPER_NOUNS,
  BLACKLIST_GROUPS,
  measureText,
  countProperNouns,
  findBlacklistHits,
} = require('../services/baseline/profile');
const { judge, judgeAuto, MANUAL_ITEMS, formatReport } = require('../services/baseline/judge');
const { listCases, getCase, toWriterBrief, validateCase } = require('../services/baseline/cases');

/**
 * 自造样本：仓库内固定内容，用于在范文缺席时验证度量与判分逻辑。
 * 它与 BASELINE 无关——判分门槛仍按 BASELINE（或显式传入的作品目标字数）计算。
 */
const FIXTURE_PATH = path.join(__dirname, 'fixtures/baseline/sample.md');
const FIXTURE_EXPECTED_PATH = path.join(__dirname, 'fixtures/baseline/sample.expected.json');
const fixtureText = fs.readFileSync(FIXTURE_PATH, 'utf8');
const fixtureWords = measureText(fixtureText).words;

const SAMPLE_AVAILABLE = fs.existsSync(SAMPLE_PATH);
const SAMPLE_SKIP = SAMPLE_AVAILABLE
  ? false
  : '需要 docs/superpowers/baseline/sample.md（版权原因不入库，改用自造样本）';
const sampleText = SAMPLE_AVAILABLE ? fs.readFileSync(SAMPLE_PATH, 'utf8') : '';

/** 把全部人工项填成达标。 */
function allManualPass() {
  return Object.fromEntries(MANUAL_ITEMS.map((item) => [item.id, 'pass']));
}

test('基线常量与范文实测一致（口径漂移会在这里被抓住）', { skip: SAMPLE_SKIP }, () => {
  const measured = measureText(sampleText, { properNouns: SAMPLE_PROPER_NOUNS });

  assert.strictEqual(measured.words, BASELINE.words);
  assert.strictEqual(measured.wordsCjk, BASELINE.wordsCjk);
  assert.strictEqual(measured.paragraphs, BASELINE.paragraphs);
  assert.strictEqual(measured.paragraphMean, BASELINE.paragraphMean);
  assert.strictEqual(measured.paragraphMin, BASELINE.paragraphMin);
  assert.strictEqual(measured.paragraphMax, BASELINE.paragraphMax);
  assert.strictEqual(measured.sentenceAvg, BASELINE.sentenceAvg);
  assert.strictEqual(measured.sentenceMax, BASELINE.sentenceMax);
  assert.strictEqual(measured.sentenceCount, BASELINE.sentenceCount);
  assert.strictEqual(measured.shortSentenceRatio, BASELINE.shortSentenceRatio);
  assert.strictEqual(measured.dialogueRatio, BASELINE.dialogueRatio);
  assert.strictEqual(measured.imageryPerKilo, BASELINE.imageryPerKilo);
  assert.strictEqual(measured.properNounPerKilo, BASELINE.properNounPerKilo);
  assert.strictEqual(measured.properNounDistinct, BASELINE.properNounDistinct);
  assert.strictEqual(measured.blacklistHits.length, 0, '范文自己应当没有黑名单词');
});

test('自造样本的度量快照稳定（干净 checkout 也能跑，口径漂移会失败）', () => {
  const expected = JSON.parse(fs.readFileSync(FIXTURE_EXPECTED_PATH, 'utf8'));
  const hash = crypto.createHash('sha256').update(fixtureText).digest('hex');

  assert.strictEqual(hash, expected.sha256, '样本正文被改过：快照需要同步更新');
  assert.deepStrictEqual(
    measureText(fixtureText),
    expected.measured,
    '度量口径变了：基线判分的及格线也会跟着变，先确认这是有意的'
  );
});

test('黑名单与写手提示词逐字一致，避免两套词表各改各的', () => {
  const writerSource = fs.readFileSync(
    require('path').join(__dirname, '../services/roles/writer.js'),
    'utf8'
  );
  for (const group of BLACKLIST_GROUPS) {
    for (const word of group.words) {
      assert.ok(writerSource.includes(word), `写手提示词里找不到黑名单词：${word}`);
    }
  }
});

test('专名统计最长匹配、不重叠：建安四年不重复计建安', () => {
  const result = countProperNouns('建安四年，杨平与司马懿在温县。', SAMPLE_PROPER_NOUNS);
  assert.strictEqual(result.terms['建安四年'], 1);
  assert.strictEqual(result.terms['建安'], undefined);
  assert.strictEqual(result.terms['杨平'], 1);
  assert.strictEqual(result.terms['司马懿'], 1);
  assert.strictEqual(result.terms['温县'], 1);
});

test('黑名单能定位到具体词与次数', () => {
  const hits = findBlacklistHits('他嘴角勾起一笑，随后悲痛欲绝。嘴角勾起。');
  const smile = hits.find((hit) => hit.word === '嘴角勾起');
  const sad = hits.find((hit) => hit.word === '悲痛欲绝');
  assert.strictEqual(smile.count, 2);
  assert.strictEqual(smile.group, '网文模板脸');
  assert.strictEqual(sad.count, 1);
  assert.strictEqual(findBlacklistHits('正常的一句话').length, 0);
});

test('范文自己判分：自动项全过，人工项填完后整体达标', { skip: SAMPLE_SKIP }, () => {
  const auto = judgeAuto(measureText(sampleText, { properNouns: SAMPLE_PROPER_NOUNS }));
  const failed = auto.filter((item) => item.status === 'fail');
  assert.deepStrictEqual(failed, [], `范文不该有自动项不达标：${failed.map((i) => i.id).join(',')}`);

  const pending = judge(sampleText, { properNouns: SAMPLE_PROPER_NOUNS });
  assert.strictEqual(pending.overall, 'pending');
  assert.ok(pending.manualPendingIds.includes('A1'));

  const passed = judge(sampleText, {
    properNouns: SAMPLE_PROPER_NOUNS,
    manual: allManualPass(),
  });
  assert.strictEqual(passed.overall, 'pass');
  assert.strictEqual(passed.failedAutoIds.length, 0);
  assert.strictEqual(passed.manualPendingIds.length, 0);

  const report = formatReport(passed).join('\n');
  assert.match(report, /达到基线/);
  assert.match(report, /A1 空转段比例/);
});

test('任一人工项不达标即整体不合格，其他项全过也不能平均回来', () => {
  const manual = allManualPass();
  manual.B3 = 'fail';
  const result = judge(fixtureText, {
    properNouns: SAMPLE_PROPER_NOUNS,
    chapterWords: fixtureWords,
    manual,
  });
  assert.strictEqual(result.overall, 'fail');
  assert.deepStrictEqual(result.manualFailedIds, ['B3']);
});

test('自动项不达标同样直接判不合格（黑名单为例）', () => {
  const text = fixtureText.replace('陈砚站起来', '陈砚嘴角勾起，站起来');
  const result = judge(text, {
    properNouns: SAMPLE_PROPER_NOUNS,
    chapterWords: fixtureWords,
    manual: allManualPass(),
  });
  assert.strictEqual(result.overall, 'fail');
  assert.ok(result.failedAutoIds.includes('blacklist'));
  const item = result.auto.find((i) => i.id === 'blacklist');
  assert.match(item.note, /嘴角勾起/);
});

test('没给专名清单时该项跳过：默认只作对照不卡通过', () => {
  const result = judge(fixtureText, { chapterWords: fixtureWords, manual: allManualPass() });
  const noun = result.auto.find((i) => i.id === 'properNounPerKilo');
  assert.strictEqual(noun.status, 'skip');
  assert.ok(result.skippedAutoIds.includes('properNounPerKilo'));
  assert.strictEqual(result.overall, 'pass', '默认模式下专名密度不是门禁');
});

test('严格 H.2 下跳过的专名密度必须补齐，否则不能宣布达标', { skip: SAMPLE_SKIP }, () => {
  const strict = judge(sampleText, { manual: allManualPass(), strictH2: true });
  assert.strictEqual(strict.overall, 'pending');
  assert.ok(strict.blockingSkippedAutoIds.includes('properNounPerKilo'));
});

test('行文代理指标偏离默认只记录不否决，--h2 才按 H.2 卡住', () => {
  // 去掉全部引号：对白占比掉到 0，但字数、黑名单、句子结构基本不变。
  const noDialogue = fixtureText.replace(/[“”「」]/g, '');
  const options = { properNouns: SAMPLE_PROPER_NOUNS, chapterWords: fixtureWords, manual: allManualPass() };

  const loose = judge(noDialogue, options);
  assert.strictEqual(loose.overall, 'pass');
  assert.ok(loose.referenceFailedIds.includes('dialogueRatio'));
  assert.ok(!loose.blockingFailedAutoIds.includes('dialogueRatio'));

  const strict = judge(noDialogue, { ...options, strictH2: true });
  assert.strictEqual(strict.overall, 'fail');
  assert.ok(strict.blockingFailedAutoIds.includes('dialogueRatio'));
});

test('空正文不崩：数值项判不合格，结论为失败', () => {
  const result = judge('', { properNouns: SAMPLE_PROPER_NOUNS, manual: allManualPass() });
  assert.strictEqual(result.measured.words, 0);
  assert.strictEqual(result.overall, 'fail');
  assert.ok(result.failedAutoIds.includes('words'));
});

test('字数区间按作品目标推导：默认 4038–6056，改目标后上下限一起移动', () => {
  const defaultWords = judgeAuto(measureText(''))
    .find((item) => item.id === 'words');
  assert.deepStrictEqual(
    { min: defaultWords.min, max: defaultWords.max },
    { min: 4038, max: 6056 }
  );

  const sized = judgeAuto(measureText(''), { chapterWords: 8000 })
    .find((item) => item.id === 'words');
  assert.strictEqual(sized.min, 6400);
  assert.strictEqual(sized.max, 9600);
  assert.strictEqual(sized.baseline, 8000);
  assert.match(sized.note, /8000/);

  // judge() 透传同一参数：6000 字在默认口径下合格，在目标 4000 的作品里超标。
  const sixThousand = '字'.repeat(6000);
  const defaultVerdict = judge(sixThousand, { manual: allManualPass() });
  assert.ok(!defaultVerdict.failedAutoIds.includes('words'));
  const tight = judge(sixThousand, { chapterWords: 4000, manual: allManualPass() });
  assert.ok(tight.failedAutoIds.includes('words'));
});

test('每套考题结构完整，且能通过 validateCase', () => {
  const cases = listCases();
  assert.ok(cases.length >= 2, '至少应有两套题，避免只会在一个题目上碰运气');
  for (const item of cases) {
    const result = validateCase(item);
    assert.deepStrictEqual(result.problems, [], `考题 ${item.id} 不完整`);
    assert.strictEqual(item.beats.length, BASELINE.beats);
    assert.ok(item.anchors.length > 0);
    assert.ok(item.blankAreas.length > 0);
  }
  assert.ok(getCase(cases[0].id));
  assert.strictEqual(getCase('不存在的题'), null);
});

test('validateCase 能指出残缺考题的问题', () => {
  const result = validateCase({ id: 'broken', beats: [] });
  assert.strictEqual(result.ok, false);
  assert.ok(result.problems.some((p) => p.includes('节拍数')));
  assert.ok(result.problems.some((p) => p.includes('大纲')));
});

test('给写手的题面给必发事件，但不给每拍的编排参考答案与专名清单', () => {
  for (const item of listCases()) {
    const brief = toWriterBrief(item);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(brief, 'beats'), false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(brief, 'properNouns'), false);
    assert.strictEqual(brief.synopsis, item.synopsis);
    assert.strictEqual(brief.characters.length, item.characters.length);
    assert.strictEqual(brief.events.length, item.beats.length);
    assert.deepStrictEqual(
      brief.events.map((e) => e.event),
      item.beats.map((b) => b.event)
    );
    const serialized = JSON.stringify(brief);
    assert.ok(serialized.includes(item.characters[0].goal));
    // 目标/阻碍/代价/信息增量是阅卷参考答案，不能提前发给写手。
    assert.ok(!serialized.includes(item.beats[0].obstacle));
    assert.ok(!serialized.includes(item.beats[0].infoGain));
    assert.ok(!serialized.includes(item.beats[item.beats.length - 1].hook));
  }
});

test('考题的专名清单覆盖全部人物，否则专名密度会静默漏计', () => {
  for (const item of listCases()) {
    const names = new Set(item.properNouns.person);
    for (const character of item.characters) {
      assert.ok(names.has(character.name), `${item.id} 的 ${character.name} 不在清单里`);
    }
  }
});

test('跑分脚本 dry-run：真实接口建齐作品/人物/设定/章节，且不调用模型', async () => {
  const execFileAsync = promisify(execFile);
  const script = path.join(__dirname, '../scripts/baseline-run.js');
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [script, '--case', 'jian-an-5-wenxian', '--dry-run'],
      { timeout: 60000, cwd: path.join(__dirname, '..') }
    );
    const output = `${stdout}\n${stderr}`;
    assert.match(output, /dry-run/);
    assert.match(output, /workId=/);
    assert.match(output, /本章剧情/);
    assert.doesNotMatch(output, /B6 真使随后而至/, '六拍答案不该出现在给写手的题面里');
  } catch (error) {
    assert.fail(`dry-run 失败：${error.stdout || ''}\n${error.stderr || error.message}`);
  }
});
