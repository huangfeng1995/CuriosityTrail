#!/usr/bin/env node
'use strict';

/**
 * 离线计划评审核对。
 *
 * 用法（在 web/server 目录下）：
 *   node scripts/plan-review.js --file <留档运行.md>
 *   node scripts/plan-review.js --file <plan.json> [--brief <brief.json>]
 *   node scripts/plan-review.js --file <留档运行.md> --json /tmp/plan-review.json
 *
 * 输入两种：
 *   1. 留档运行记录（带 `---` 头）：头里的 brief_plan 就是当轮最终采用的拍表，
 *      plan_brief 是当轮的分场清单；
 *   2. 单独的拍表 JSON（{chapterGoal, ..., beats:[...]}）。
 *
 * 只跑规则层：不调模型、不读网络、不写数据库。语义层（冲突强度、动机）
 * 需要模型判定，这里如实标成「未跑」，不拿规则结论冒充完整评审。
 *
 * 输出：人可读摘要走 stderr，结构化 JSON 走 stdout（--json 额外落一份文件）。
 * 退出码：0 通过；1 未通过；2 参数或输入错误。
 */

const fs = require('fs');
const path = require('path');

const { reviewDeterministic } = require('../services/agent/planReview');
const { parseFrontmatter } = require('./quality-gate');

const USAGE = `用法：
  node scripts/plan-review.js --file <留档运行.md | plan.json> [--brief <brief.json|JSON>] [--json <输出.json>]

退出码：0 通过；1 未通过；2 参数或输入错误。`;

function parseArgs(argv) {
  const args = { file: '', brief: '', json: '', help: false };
  const take = (index) => argv[index + 1] || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') {
      args.file = take(i);
      i += 1;
    } else if (arg === '--brief') {
      args.brief = take(i);
      i += 1;
    } else if (arg === '--json') {
      args.json = take(i);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (!args.file && !arg.startsWith('-')) {
      args.file = arg;
    }
  }
  return args;
}

function loadJsonArg(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) return JSON.parse(text);
  return JSON.parse(fs.readFileSync(path.resolve(text), 'utf8'));
}

/** 从留档头或裸 JSON 里取拍表；取不到就返回 null，由调用方如实说明。 */
function extractPlan(raw) {
  // 裸 JSON 拍表
  try {
    const parsed = JSON.parse(String(raw || ''));
    if (parsed && Array.isArray(parsed.beats)) return { plan: parsed, brief: null };
  } catch (err) {
    // 不是纯 JSON，按留档运行记录处理
  }

  const { meta } = parseFrontmatter(raw);
  const plan = meta && typeof meta.brief_plan === 'object' ? meta.brief_plan : null;
  const brief = meta && typeof meta.plan_brief === 'object' ? meta.plan_brief : null;
  if (plan && Array.isArray(plan.beats)) return { plan, brief };
  return { plan: null, brief };
}

const DIMENSION_LABELS = {
  conflict: '冲突',
  cost: '代价',
  motivation: '动机',
  infoPacing: '信息节奏',
  hook: '章末钩子',
};

function formatSummary(result) {
  const lines = [];
  lines.push(
    `计划评审（离线·仅规则层）：${result.pass ? '通过' : '未通过'}` +
      `（${result.stats.beats} 拍，阻断 ${result.stats.blocks}，提醒 ${result.stats.warns}）`
  );
  if (!result.findings.length) {
    lines.push('没有发现可确定性判定的问题。');
  }
  for (const finding of result.findings) {
    const level = finding.severity === 'block' ? '阻断' : '提醒';
    const where = finding.beatId ? `（${finding.beatId}）` : '';
    lines.push(
      `- [${level}] ${DIMENSION_LABELS[finding.dimension] || finding.dimension}${where} ${finding.detail}`
    );
    if (finding.suggestion) lines.push(`    改法：${finding.suggestion}`);
  }
  lines.push(
    '语义层（冲突强度、动机是否成立）需要模型判定，离线未跑；本结论只覆盖能本地证伪的部分。'
  );
  return lines.join('\n');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!args.file) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }

  let raw;
  try {
    raw = fs.readFileSync(path.resolve(args.file), 'utf8');
  } catch (err) {
    process.stderr.write(`读不到文件：${args.file}（${err.message}）\n`);
    return 2;
  }

  const extracted = extractPlan(raw);
  if (!extracted.plan) {
    process.stderr.write(
      '这份输入里没有计划数据（既不是拍表 JSON，留档头里也没有 brief_plan）。\n' +
        '计划评审只能审计划，不能拿正文代替。\n'
    );
    return 2;
  }

  let brief = extracted.brief;
  if (args.brief) {
    try {
      brief = loadJsonArg(args.brief);
    } catch (err) {
      process.stderr.write(`分场清单解析失败：${err.message}\n`);
      return 2;
    }
  }

  const result = {
    ...reviewDeterministic({ plan: extracted.plan, brief }),
    source: { file: path.basename(args.file), brief: Boolean(brief) },
  };

  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (args.json) {
    try {
      fs.writeFileSync(path.resolve(args.json), json);
    } catch (err) {
      process.stderr.write(`JSON 写不出去：${args.json}（${err.message}）\n`);
      return 2;
    }
  }

  process.stderr.write(`${formatSummary(result)}\n`);
  process.stdout.write(json);
  return result.pass ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { parseArgs, extractPlan, formatSummary, main };
