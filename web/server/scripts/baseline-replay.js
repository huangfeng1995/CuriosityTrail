'use strict';

/**
 * 历史稿回放：不发任何模型请求，直接用当前的连续性检测器与前文装配扫一遍正文。
 *
 * 用途：改完检测器或前文装配后，秒级确认「有没有新增误报 / 漏检」，
 * 不必为了验证一条规则先花几分钟生成一章。
 *
 * 用法：
 *   node scripts/baseline-replay.js [--case <id>] [--props 符传,帛卷] <正文文件...>
 *
 * 退出码恒为 0——回放只报告，不判定；正式判分仍然走 baseline-check.js。
 */

const fs = require('fs');
const segmentWriter = require('../services/agent/segmentWriter');
const { getCase } = require('../services/baseline/cases');

function parseArgs(argv) {
  const files = [];
  let caseId = 'jian-an-5-wenxian';
  let props = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--case') {
      caseId = argv[index + 1] || caseId;
      index += 1;
    } else if (arg === '--props') {
      props = String(argv[index + 1] || '')
        .split(',')
        .map((row) => row.trim())
        .filter(Boolean);
      index += 1;
    } else {
      files.push(arg);
    }
  }
  return { files, caseId, props };
}

function paragraphsOf(body) {
  return String(body || '')
    .split(/\n+/)
    .map((row) => row.trim())
    .filter(Boolean);
}

function replayOne(file, item, props) {
  const body = fs.readFileSync(file, 'utf8');
  const paragraphs = paragraphsOf(body);
  const characters = item.characters.map((row) => row.name);
  const plan = { beats: item.beats.map((beat) => ({ id: beat.id, event: beat.event })) };

  const report = segmentWriter.detectChapterContinuityIssues({
    plan,
    body,
    characters,
    era: item.era,
  });
  const blocking = (report.issues || []).filter((issue) => issue.blocking);

  const groups = [
    {
      index: 0,
      beats: item.beats.map((beat) => ({ id: beat.id, entities: beat.entities || [] })),
    },
  ];
  const propNames = props.length
    ? props
    : segmentWriter.collectPropNames(groups, body, characters);
  const context = segmentWriter.buildChapterContext({ text: body, characters, propNames });

  console.log(`\n=== ${file}`);
  console.log(`段落 ${paragraphs.length}；道具 ${propNames.join('、') || '（未指定）'}`);
  console.log(`阻断问题 ${blocking.length} 条`);
  for (const issue of blocking) {
    const where = `P${issue.paragraph + 1}`;
    const against = Number.isInteger(issue.against) ? ` against=P${issue.against + 1}` : '';
    console.log(`  - ${issue.kind}@${where}${against} ${String(issue.evidence || '').slice(0, 40)}`);
  }
  if (context) {
    console.log(
      `前文装配：共 ${context.total} 段，最近原文自 P${context.recentFrom} 起，梗概 ${context.digest.length} 条`
    );
    console.log(
      `  道具：${
        context.props
          .map((row) => `${row.prop}→${row.holder}@P${row.no}(${row.verb})`)
          .join('；') || '（未识别到交接）'
      }`
    );
    console.log(
      `  时间：${context.time ? `${context.time.mark}@P${context.time.no}` : '（未标注）'}`
    );
    console.log(
      `  位置：${context.positions.map((row) => `${row.name}在${row.place}`).join('；') || '（未标注）'}`
    );
  }
  return blocking.length;
}

function main() {
  const { files, caseId, props } = parseArgs(process.argv.slice(2));
  if (!files.length) {
    console.error('用法：node scripts/baseline-replay.js [--case <id>] [--props a,b] <正文文件...>');
    process.exit(2);
  }
  const item = getCase(caseId);
  let total = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) {
      console.error(`找不到文件：${file}`);
      continue;
    }
    total += replayOne(file, item, props);
  }
  console.log(`\n合计阻断问题 ${total} 条`);
}

main();
