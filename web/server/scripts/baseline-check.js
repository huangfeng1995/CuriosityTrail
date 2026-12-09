#!/usr/bin/env node
'use strict';

/**
 * 范文验收评分脚本。
 *
 * 用法（在 web/server 目录下）：
 *   node scripts/baseline-check.js <正文文件> --case jian-an-5-wenxian
 *   node scripts/baseline-check.js <正文文件> --case sample
 *   node scripts/baseline-check.js <正文文件> --case <id> --manual A1=pass,A3=fail
 *   node scripts/baseline-check.js <正文文件> --case <id> --review review.json --label 第1轮
 *   node scripts/baseline-check.js <正文文件> --case <id> --h2
 *   node scripts/baseline-check.js <正文文件> --case <id> --chapter-words 8000
 *   node scripts/baseline-check.js --list-cases
 *   node scripts/baseline-check.js --show-case <id>
 *
 * 默认只让「字数、黑名单 + 编排人工项」决定是否达标，句长/对白/专名等
 * 行文代理指标只对照；--h2 严格按设计文档 H.2，把这些也变成门禁。
 *
 * 只收正文：文件里不要放章节标题、JSON、过程日志。
 * 人工项没填完时退出码为 2；有任一不达标为 1；全部达标为 0。
 * 不加「一键全部通过」参数——人工项必须逐条给结论，否则验收没有意义。
 *
 * review.json 用来给人工项留证据，格式：
 *   { "A1": "pass", "B3": { "status": "fail", "note": "第 12 段把建安五年写成建安四年" } }
 * 也可以在外层包一层 { "manual": { ... } }。
 */

const fs = require('fs');
const path = require('path');

const { SAMPLE_PROPER_NOUNS } = require('../services/baseline/profile');
const { listCases, getCase, validateCase } = require('../services/baseline/cases');
const { judge, formatReport, MANUAL_ITEMS } = require('../services/baseline/judge');

function usage() {
  console.log(`用法：
  node scripts/baseline-check.js <正文文件> [--case <考题 id | sample>] [--manual A1=pass,A2=fail] [--review review.json] [--label 轮次名] [--chapter-words 5047] [--h2] [--json]
  node scripts/baseline-check.js --list-cases
  node scripts/baseline-check.js --show-case <id>

人工项编号：${MANUAL_ITEMS.map((item) => item.id).join('、')}
结论只能填 pass（达标）或 fail（不达标）。`);
}

function parseArgs(argv) {
  const args = {
    file: '', caseId: '', manual: {}, review: '', label: '',
    chapterWords: 0,
    json: false, list: false, show: '', help: false, h2: false,
  };
  const take = (index) => argv[index + 1] || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--h2') args.h2 = true;
    else if (arg === '--list-cases') args.list = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--case') {
      args.caseId = take(i);
      i += 1;
    } else if (arg === '--show-case') {
      args.show = take(i);
      i += 1;
    } else if (arg === '--review') {
      args.review = take(i);
      i += 1;
    } else if (arg === '--label') {
      args.label = take(i);
      i += 1;
    } else if (arg === '--chapter-words') {
      args.chapterWords = Number(take(i)) || 0;
      i += 1;
    } else if (arg === '--manual') {
      const raw = take(i);
      i += 1;
      for (const pair of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        const [id, verdict] = pair.split('=').map((s) => (s || '').trim());
        args.manual[id] = verdict;
      }
    } else if (!arg.startsWith('-') && !args.file) {
      args.file = arg;
    }
  }
  return args;
}

function printCaseBrief(item) {
  const lines = [];
  lines.push(`# ${item.title}（${item.id}）`);
  lines.push('');
  lines.push(`题材：${item.genre}　时代：${item.era}`);
  lines.push('');
  lines.push('## 本章要写的事');
  lines.push(item.synopsis);
  lines.push('');
  lines.push('## 作品大纲');
  lines.push(item.outline);
  lines.push('');
  lines.push('## 人物卡');
  for (const character of item.characters) {
    const alias = character.alias ? `（${character.alias}）` : '';
    lines.push(`- ${character.name}${alias}｜${character.role}｜${character.identity}`);
    lines.push(`  动机：${character.goal}`);
    lines.push(`  性情：${character.traits}`);
  }
  lines.push('');
  lines.push('## 不能改的史实/设定');
  for (const anchor of item.anchors) lines.push(`- ${anchor}`);
  lines.push('');
  lines.push('## 可以虚构的空白');
  for (const blank of item.blankAreas) lines.push(`- ${blank}`);
  lines.push('');
  lines.push('## 六拍（event 会发给写手；其余是阅卷参考答案）');
  for (const beat of item.beats) {
    lines.push(`### ${beat.id} ${beat.label}`);
    lines.push(`- 必发事件（给写手）：${beat.event}`);
    lines.push(`- 目标：${beat.goal}`);
    lines.push(`- 阻碍：${beat.obstacle}`);
    lines.push(`- 代价：${beat.cost}`);
    lines.push(`- 信息增量：${beat.infoGain}`);
    if (beat.hook) lines.push(`- 章末钩子：${beat.hook}`);
  }
  lines.push('');
  lines.push('## 给写手的固定指令');
  lines.push(item.prompt);
  lines.push('');
  lines.push('## 专名清单（自动统计密度用，不用贴给写手）');
  for (const category of ['person', 'place', 'office', 'era']) {
    lines.push(`- ${category}：${item.properNouns[category].join('、')}`);
  }
  console.log(lines.join('\n'));
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    usage();
    return 0;
  }

  if (args.list) {
    for (const item of listCases()) {
      const validation = validateCase(item);
      console.log(`${item.id}\t${item.title}\t${validation.ok ? '完整' : `考题有问题：${validation.problems.join('；')}`}`);
    }
    console.log('sample\t范文本身（只用于核对测量口径，不是生成考题）');
    return 0;
  }

  if (args.show) {
    const item = getCase(args.show);
    if (!item) {
      console.error(`没有这套考题：${args.show}`);
      return 1;
    }
    if (args.json) {
      console.log(JSON.stringify(item, null, 2));
    } else {
      printCaseBrief(item);
    }
    return 0;
  }

  if (!args.file) {
    usage();
    return 2;
  }

  const filePath = path.resolve(process.cwd(), args.file);
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    console.error(`读不到正文文件：${filePath}`);
    return 1;
  }

  let properNouns = null;
  if (args.caseId === 'sample') {
    properNouns = SAMPLE_PROPER_NOUNS;
  } else if (args.caseId) {
    const item = getCase(args.caseId);
    if (!item) {
      console.error(`没有这套考题：${args.caseId}（用 --list-cases 查看）`);
      return 1;
    }
    const validation = validateCase(item);
    if (!validation.ok) {
      console.error(`考题本身不完整，先修考题：${validation.problems.join('；')}`);
      return 1;
    }
    properNouns = item.properNouns;
  } else {
    console.error('提醒：没给 --case，专名密度会跳过；要对比范文请指定考题。');
  }

  let manual = { ...args.manual };

  if (args.review) {
    const reviewPath = path.resolve(process.cwd(), args.review);
    let review;
    try {
      review = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
    } catch (error) {
      console.error(`读不到或解析不了人工评审文件：${reviewPath}`);
      return 1;
    }
    const answers = review && review.manual && typeof review.manual === 'object'
      ? review.manual
      : review;
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      console.error('人工评审文件应当是 { "A1": "pass", ... } 这样的对象');
      return 1;
    }
    // 文件里的结论优先于命令行：命令行适合临时补一项，文件是完整记录。
    manual = { ...manual, ...answers };
  }

  for (const [id, answer] of Object.entries(manual)) {
    if (!MANUAL_ITEMS.some((item) => item.id === id)) {
      console.error(`未知人工项：${id}（可选 ${MANUAL_ITEMS.map((item) => item.id).join('、')}）`);
      return 1;
    }
    const verdict = typeof answer === 'string' ? answer : answer && answer.status;
    if (verdict !== 'pass' && verdict !== 'fail') {
      console.error(`人工项 ${id} 的结论只能是 pass 或 fail，实际是「${verdict}」`);
      return 1;
    }
    if (answer && typeof answer === 'object' && answer.note !== undefined && typeof answer.note !== 'string') {
      console.error(`人工项 ${id} 的 note 必须是字符串`);
      return 1;
    }
  }

  const result = judge(text, {
    properNouns,
    manual,
    strictH2: args.h2,
    chapterWords: args.chapterWords || undefined,
  });
  const meta = {
    label: args.label || null,
    file: filePath,
    caseId: args.caseId || null,
    createdAt: new Date().toISOString(),
  };

  if (args.json) {
    console.log(JSON.stringify({ ...meta, ...result }, null, 2));
  } else {
    console.log(`正文：${filePath}`);
    console.log(`考题：${args.caseId || '未指定（专名密度跳过）'}${args.label ? `　轮次：${args.label}` : ''}\n`);
    console.log(formatReport(result).join('\n'));
  }

  if (result.overall === 'pass') return 0;
  if (result.overall === 'fail') return 1;
  return 2;
}

process.exitCode = main();
