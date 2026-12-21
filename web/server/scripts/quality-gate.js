#!/usr/bin/env node
'use strict';

/**
 * 离线质量门禁。
 *
 * 用法（在 web/server 目录下）：
 *   node scripts/quality-gate.js --file <章节正文.md>
 *   node scripts/quality-gate.js --file <正文.md> --brief <选题简报.json>
 *   node scripts/quality-gate.js --file <正文.md> --chapter-words 5000
 *   node scripts/quality-gate.js --file <留档运行.md> --json /tmp/gate.json
 *
 * 输入可以是纯正文，也可以带 `---` 头信息的留档运行记录：头里的 plan_brief /
 * brief 会被当作选题简报，正文部分才参与检查。
 *
 * 输出：人可读摘要走 stderr，结构化 JSON 走 stdout（--json 额外落一份文件）。
 * 退出码：0 可交付；1 判草稿（有硬伤）；2 参数或输入错误。
 *
 * 全程不调模型、不读网络、不写数据库，同一份输入连跑两次结果逐项一致。
 */

const fs = require('fs');
const path = require('path');

const { evaluate, formatSummary } = require('../services/quality/gate');

const USAGE = `用法：
  node scripts/quality-gate.js --file <正文文件> [--brief <简报.json|JSON 字符串>] [--chapter-words 5047] [--json <输出.json>]

退出码：0 可交付；1 草稿（有硬伤）；2 参数或输入错误。`;

function parseArgs(argv) {
  const args = { file: '', brief: '', chapterWords: 0, json: '', help: false };
  const take = (index) => argv[index + 1] || '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file' || arg === '-f') {
      args.file = take(i);
      i += 1;
    } else if (arg === '--brief') {
      args.brief = take(i);
      i += 1;
    } else if (arg === '--chapter-words') {
      args.chapterWords = Number(take(i)) || 0;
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

function parseScalar(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (text.startsWith('"') || text.startsWith('{') || text.startsWith('[')) {
    try {
      return JSON.parse(text);
    } catch (err) {
      return text;
    }
  }
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

/**
 * 拆分 `---` 头信息与正文。头里的值尽量按 JSON 解析，
 * 这样留档运行记录里的 plan_brief / beat_check 可以直接复用。
 */
function parseFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(raw || ''));
  if (!match) return { meta: {}, text: String(raw || '') };

  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || /^\s/.test(line)) continue;
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    meta[key] = parseScalar(line.slice(index + 1));
  }
  return { meta, text: String(raw || '').slice(match[0].length) };
}

/** --brief 既接受文件路径，也接受内联 JSON。 */
function loadBrief(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (text.startsWith('{') || text.startsWith('[')) {
    return JSON.parse(text);
  }
  return JSON.parse(fs.readFileSync(path.resolve(text), 'utf8'));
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

  const { meta, text } = parseFrontmatter(raw);

  let brief = null;
  if (args.brief) {
    try {
      brief = loadBrief(args.brief);
    } catch (err) {
      process.stderr.write(`选题简报解析失败：${err.message}\n`);
      return 2;
    }
  } else if (meta && typeof meta.plan_brief === 'object' && meta.plan_brief) {
    brief = meta.plan_brief;
  } else if (meta && typeof meta.brief === 'object' && meta.brief) {
    brief = meta.brief;
  }

  const result = evaluate({
    text,
    brief,
    chapterWords: args.chapterWords,
  });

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
  return result.status === 'pass' ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = { parseArgs, parseFrontmatter, loadBrief, main };
