#!/usr/bin/env node
'use strict';

/**
 * 用一套考题跑一次完整写作链路，并把正文单独落盘。
 *
 * 用法（在 web/server 目录下）：
 *   node scripts/baseline-run.js --case jian-an-5-wenxian --out /tmp/s1.md
 *   node scripts/baseline-run.js --case jian-an-5-wenxian --dry-run
 *
 * 安全边界：
 *   - 永远使用全新的临时数据库，不碰开发库/线上库；跑完自动删除。
 *   - 不调长期记忆 sidecar，不自动生成卡片/章节摘要，避免额外模型调用。
 *   - 模型配置沿用服务端正常解析顺序（环境变量优先）；只有显式传
 *     --ai-config 时才用指定文件覆盖。不打印密钥。
 *
 * 产出：
 *   - --out 指定的文件里只有正文（与既有 baseline/runs 的约定一致）。
 *   - 过程指标（节拍覆盖、降级、分段信息等）只打印到终端；要留档用 --meta。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

function parseArgs(argv) {
  const args = {
    caseId: '', out: '', meta: '', aiConfig: '', label: '',
    askOut: '', answers: '', askWait: '1800',
    dryRun: false, keepData: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => argv[++i] || '';
    if (arg === '--case') args.caseId = take();
    else if (arg === '--out') args.out = take();
    else if (arg === '--meta') args.meta = take();
    else if (arg === '--ai-config') args.aiConfig = take();
    else if (arg === '--label') args.label = take();
    else if (arg === '--ask-out') args.askOut = take();
    else if (arg === '--answers') args.answers = take();
    else if (arg === '--ask-wait') args.askWait = take();
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--keep-data') args.keepData = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
  }
  return args;
}

function usage() {
  console.log(`用法：
  node scripts/baseline-run.js --case <考题 id> [--out 正文.md] [--meta 过程.json] [--label 第1轮]
  node scripts/baseline-run.js --case <考题 id> --dry-run
  node scripts/baseline-run.js --case <考题 id> --ask-out /tmp/ct-ask-n117.json --answers /tmp/ct-ask-n117.answer.json
  node scripts/baseline-run.js --help

写手提问：跑分时写手若判断信息不足，会把问题写到 --ask-out 指定的文件并停下，
脚本等 --answers 指定的回答文件（JSON，{"answers":[{"id":"Q1","answer":"..."}]}），
读到后代作者回答并续跑同一轮。默认最多等 1800 秒（--ask-wait）。

用 --list-cases 查看考题（baseline-check.js）。`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.caseId) {
    usage();
    return args.help ? 0 : 2;
  }

  // 必须在 require config/database 之前设好 DATA_DIR。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-baseline-run-'));
  process.env.DATA_DIR = dataDir;
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'baseline-run-local-only';
  process.env.SMS_DEV_CODE = '246810';
  process.env.ALLOW_MULTI_INSTANCE = '1';
  process.env.BACKUP_HOUR = '-1';
  process.env.CARD_PROPOSALS_AUTO = 'off';
  process.env.CHAPTER_SUMMARY_AUTO = 'off';
  process.env.MEMORY_ENABLED = 'false';
  // 只在本地跑分进程导出被门禁拦下的候选稿，便于核对误报；不影响正常服务。
  process.env.CT_DUMP_BLOCKED_CANDIDATE = '1';

  const { getCase, validateCase } = require('../services/baseline/cases');
  const item = getCase(args.caseId);
  if (!item) {
    console.error(`没有这套考题：${args.caseId}（先用 baseline-check.js --list-cases 查看）`);
    return 1;
  }
  const validation = validateCase(item);
  if (!validation.ok) {
    console.error(`考题不完整：${validation.problems.join('；')}`);
    return 1;
  }

  if (args.aiConfig) {
    const aiConfigPath = path.resolve(args.aiConfig);
    try {
      const raw = JSON.parse(fs.readFileSync(aiConfigPath, 'utf8'));
      const aiConfig = require('../services/aiConfig');
      aiConfig.updateConfig(raw);
    } catch (error) {
      console.error(`没能读取模型配置：${aiConfigPath}`);
      console.error('请检查文件是否存在、是否为合法的 ai-config.json。');
      return 1;
    }
  }

  const app = require('../app');
  const db = require('../database');
  await db.ready;

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  let cookie = '';

  async function request(requestPath, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    if (options.body) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${requestPath}`, {
      ...options,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    });
    return response;
  }

  async function login() {
    const phone = '13900000002';
    let response = await request('/api/auth/send-code', {
      method: 'POST',
      body: { phone },
    });
    if (!response.ok) throw new Error(`发送验证码失败：${response.status}`);
    response = await request('/api/auth/login', {
      method: 'POST',
      body: { phone, code: process.env.SMS_DEV_CODE },
    });
    if (!response.ok) throw new Error(`登录失败：${response.status}`);
    cookie = (response.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  }

  async function jsonOrThrow(response, label) {
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`${label}失败：${response.status} ${text.slice(0, 300)}`);
    }
    return response.json();
  }

  async function seedWork() {
    const work = await jsonOrThrow(
      await request('/api/works', {
        method: 'POST',
        body: {
          title: `[范文测试] ${item.title} ${args.label || ''}`.trim(),
          genre: item.genre,
          synopsis: item.synopsis,
          outline: item.outline,
          targetWords: 5000,
          // 历史悬疑模板：写作链路的史实锚点注入、章末断言等能力只对它开启。
          // 不传模板时这些机制整段关闭，跑分就测不到真实产品行为。
          template: 'history_thriller',
        },
      }),
      '建作品'
    );

    for (const character of item.characters) {
      await jsonOrThrow(
        await request('/api/characters', {
          method: 'POST',
          body: {
            workId: work.id,
            name: character.name,
            aliases: character.alias || '',
            role: character.role || '',
            identity: character.identity || '',
            personality: character.traits || '',
            goal: character.goal || '',
          },
        }),
        `建人物卡 ${character.name}`
      );
    }

    // 考题里的史实锚点直接以「已确认」状态写进作品锚点库。
    // 之前走的是「设定」接口，context.js 只读 work_anchors，锚点在写作时
    // 完全没生效；这里模拟作者已逐条确认，才能测到注入与写后核对。
    const now = new Date().toISOString();
    for (let index = 0; index < item.anchors.length; index += 1) {
      await db.run(
        `INSERT INTO work_anchors
           (id, work_id, kind, subject, claim, confidence,
            source_title, source_locator, source_quote, rules, immutable,
            source_material_id, status, created_at, modified_at)
         VALUES (?, ?, 'custom', ?, ?, 'inferable',
                 NULL, NULL, '', '[]', 1, '', 'active', ?, ?)`,
        [
          `baseline-anchor-${work.id}-${index + 1}`,
          work.id,
          `考题史实 ${index + 1}`,
          item.anchors[index],
          now,
          now,
        ]
      );
    }

    // 质量自审默认已开启；这里显式写一份完整配置，避免以后默认值调整后
    // 跑分悄悄退化成「没有自审」的对照。
    await jsonOrThrow(
      await request(`/api/works/${work.id}/quality-config`, {
        method: 'PUT',
        body: { enabled: true },
      }),
      '开启质量自审'
    );
    // 篇幅口径同样显式对齐验收（目标 5000 字 ±20%），并保留章末钩子。
    await jsonOrThrow(
      await request(`/api/works/${work.id}/writing-config`, {
        method: 'PUT',
        body: { chapterWords: 5000, strictLengthCap: true },
      }),
      '设置篇幅口径'
    );

    const chapter = await jsonOrThrow(
      await request(`/api/works/${work.id}/chapters`, {
        method: 'POST',
        body: {
          title: item.title,
          outline: `${item.synopsis}\n\n【必须依次发生的事件】\n${item.beats.map((b, i) => `${i + 1}. ${b.event}`).join('\n')}\n\n【可以虚构的空白】\n${item.blankAreas.map((b) => `- ${b}`).join('\n')}`,
        },
      }),
      '建章节'
    );

    return { work, chapter };
  }

  function buildMessage() {
    const characterLines = item.characters
      .map((c) => `- ${c.name}${c.alias ? `（${c.alias}）` : ''}：想要「${c.goal}」；${c.traits}`)
      .join('\n');
    const eventLines = item.beats
      .map((beat, index) => `${index + 1}. ${beat.event}`)
      .join('\n');
    return [
      item.prompt,
      '',
      '时代、地点和局势只通过人物行动、见闻、对话或文书自然交代；题面已有的年号、地名与各方势力至少各落实一处，不要集中解释背景，也不要重复罗列。',
      '真实官制、文书和器物须符合时代；没有把握的验伪流程、印色尺寸、名押制度不要写成朝廷统一规定，只能作为人物自己的观察或怀疑。',
      '',
      `【本章剧情】${item.synopsis}`,
      '',
      '【必须依次发生的事件】',
      eventLines,
      '',
      '【人物与动机】',
      characterLines,
      '',
      '【不能改的史实/设定】',
      ...item.anchors.map((a) => `- ${a}`),
      '',
      '【可以虚构的空白】',
      ...item.blankAreas.map((b) => `- ${b}`),
    ].join('\n');
  }

  /**
   * 解析 SSE。返回最终 action 与关键过程事件。
   * 分段起稿时中间没有 token，正文只在最终 action 里。
   */
  async function runChat(work, chapter, message, extra = {}) {
    const response = await request('/api/ai/chat', {
      method: 'POST',
      body: {
        message,
        workId: work.id,
        chapterId: chapter.id,
        roleKey: 'writer',
        scope: 'chapter',
        useMemory: false,
        retrieval: [],
        ...extra,
      },
    });
    if (!response.ok || !response.body) {
      throw new Error(`写作请求失败：${response.status} ${(await response.text()).slice(0, 300)}`);
    }

    const events = [];
    let buffer = '';
    const decoder = new TextDecoder();

    const handleBlock = (block) => {
      const dataLines = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim());
      if (!dataLines.length) return;
      const payload = dataLines.join('\n');
      if (payload === '[DONE]') return;
      try {
        events.push(JSON.parse(payload));
      } catch (error) {
        // 解析不了的事件不影响正文；保留一行到过程记录里方便排查。
        events.push({ type: 'unparsed', raw: payload.slice(0, 200) });
      }
    };

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        handleBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) handleBlock(buffer);

    const actions = events.filter(
      (event) => event.type === 'action' && typeof event.content === 'string' && event.content.trim()
    );
    const action = actions[actions.length - 1] || null;
    const error = events.find((event) => event.type === 'error');
    const done = events.find((event) => event.type === 'done');

    return { events, action, error, done };
  }

  /**
   * 等回答文件。
   *
   * 跑分时由 agent 代替作者回答：问题落盘后脚本在这里轮询，
   * 回答文件写好（能解析出 answers）就返回，读完即删，避免下一轮读到旧答案。
   */
  async function waitForAnswers(answerPath, timeoutSeconds) {
    const deadline = Date.now() + Math.max(1, Number(timeoutSeconds) || 0) * 1000;
    while (Date.now() < deadline) {
      if (fs.existsSync(answerPath)) {
        try {
          const raw = JSON.parse(fs.readFileSync(answerPath, 'utf8'));
          const answers = Array.isArray(raw) ? raw : raw && raw.answers;
          if (answers && typeof answers === 'object') {
            try {
              fs.rmSync(answerPath, { force: true });
            } catch (error) {
              // 删不掉不影响本轮：答案已经读到内存里了。
            }
            return answers;
          }
        } catch (error) {
          // 文件还没写完，接着等。
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return null;
  }

  let exitCode = 0;
  let meta = null;

  try {
    await login();
    const { work, chapter } = await seedWork();
    const message = buildMessage();

    if (args.dryRun) {
      console.log('dry-run：作品（历史悬疑模板）、人物卡、已确认史实锚点、质量自审、章节均已建好（未调用模型）。');
      console.log(`workId=${work.id} chapterId=${chapter.id}`);
      console.log('\n--- 发给写手的题面（不含六拍答案与专名清单）---\n');
      console.log(message);
    } else {
      const aiConfig = require('../services/aiConfig');
      const { resolveProvider } = require('../services/providers');
      const resolved = resolveProvider(aiConfig.getConfig());
      console.log(
        `模型通道：${resolved.name} / ${aiConfig.getConfig()[resolved.name]?.model || ''} / 密钥尾号 ${String(resolved.provider.apiKey || '').slice(-4) || '无'}`
      );
      console.log('已开始写作，长章可能需要几分钟；过程事件只统计，不打印 token。');
      const startedAt = Date.now();
      let run = await runChat(work, chapter, message);

      // 历史模板会在关键抉择处暂停等作者选。跑分无人值守，自动选择推荐项
      // （没有推荐项就按原计划放行），再带着 planId 续跑同一轮。
      //
      // 写手判断信息不足时会提问：问题落盘，脚本等 agent 代作者回答，
      // 答完带着 planId 续跑同一轮（每章最多问一次）。
      let resumeRounds = 0;
      let askRounds = 0;
      while (!run.action && !run.error) {
        const ask = run.events.find((event) => event.type === 'writer_ask');
        if (ask && ask.planId && askRounds < 1) {
          askRounds += 1;
          const askPath = path.resolve(
            args.askOut || `/tmp/ct-ask-${args.label || item.id}.json`
          );
          fs.mkdirSync(path.dirname(askPath), { recursive: true });
          fs.writeFileSync(
            askPath,
            JSON.stringify(
              {
                caseId: item.id,
                label: args.label || '',
                planId: ask.planId,
                chapterId: chapter.id,
                createdAt: new Date().toISOString(),
                questions: ask.questions || [],
              },
              null,
              2
            ),
            'utf8'
          );
          const answerPath = path.resolve(
            args.answers || askPath.replace(/\.json$/, '.answer.json')
          );
          console.log(`【需要回答】写手提问已落盘：${askPath}`);
          console.log(`等待回答文件：${answerPath}（最多 ${args.askWait}s）`);
          const answers = await waitForAnswers(answerPath, args.askWait);
          if (!answers) {
            console.error('等待回答超时，本轮中止。');
            exitCode = 1;
            break;
          }
          const answerResponse = await request(
            `/api/chapters/${chapter.id}/plans/${ask.planId}/choose`,
            { method: 'POST', body: { answers } }
          );
          await jsonOrThrow(answerResponse, '回答写手提问');
          console.log('已代作者回答写手提问，继续写作。');
          run = await runChat(work, chapter, message, {
            resumePlanId: ask.planId,
            conversationId: (run.done && run.done.conversationId) || undefined,
          });
          continue;
        }

        const ready = run.events.find((event) => event.type === 'plan_ready');
        if (!ready || !ready.planId || resumeRounds >= 3) break;
        resumeRounds += 1;
        const recommended = (ready.options || []).find((option) => option.recommended)
          || (ready.options || [])[0];
        const choiceResponse = await request(
          `/api/chapters/${chapter.id}/plans/${ready.planId}/choose`,
          {
            method: 'POST',
            body: recommended && recommended.id ? { optionId: recommended.id } : {},
          }
        );
        await jsonOrThrow(choiceResponse, `选择节拍暂停项 ${ready.beatId || ''}`);
        console.log(
          `已自动确认节拍抉择 ${ready.beatId || ''}：${(recommended && recommended.label) || '按原计划放行'}`
        );
        run = await runChat(work, chapter, message, {
          resumePlanId: ready.planId,
          conversationId: (run.done && run.done.conversationId) || undefined,
        });
      }

      const { events, action, error, done } = run;
      const elapsedMs = Date.now() - startedAt;

      if (error) {
        console.error(`写作失败：${error.message || error.code || '未知错误'}`);
        exitCode = 1;
      } else if (!action) {
        console.error('没有收到正文 action 事件。');
        exitCode = 1;
      } else {
        const text = action.content.trim();
        if (args.out) {
          const outPath = path.resolve(process.cwd(), args.out);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, `${text}\n`, 'utf8');
          console.log(`正文已写入：${outPath}`);
        } else {
          console.log('\n--- 正文（未指定 --out，直接打印）---\n');
          console.log(text);
        }

        const thinking = events
          .filter((event) => event.type === 'agent_thinking')
          .map((event) => event.label)
          .filter(Boolean);
        meta = {
          caseId: item.id,
          label: args.label || '',
          createdAt: new Date().toISOString(),
          elapsedMs,
          workTitle: work.title,
          chapterId: chapter.id,
          eventCount: events.length,
          thinking,
          stopReason: done && done.stopReason,
          traceId: done && done.traceId,
          planDegraded: action.planDegraded || '',
          beatCheck: action.beatCheck || null,
          segmentInfo: action.segmentInfo || null,
          wordShares: action.wordShares || null,
          shapeShortfall: action.shapeShortfall || null,
          qualityReview: action.qualityReview || null,
          lengthTrim: action.lengthTrim || null,
          parseFailed: Boolean(action.parseFailed),
        };

        console.log(`耗时 ${(elapsedMs / 1000).toFixed(1)}s；stopReason=${meta.stopReason || '未知'}；降级=${meta.planDegraded || '无'}`);
        if (action.beatCheck) {
          console.log(`节拍覆盖：${JSON.stringify(action.beatCheck).slice(0, 500)}`);
        }
        if (args.meta) {
          const metaPath = path.resolve(process.cwd(), args.meta);
          fs.mkdirSync(path.dirname(metaPath), { recursive: true });
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
          console.log(`过程数据：${metaPath}`);
        }
        console.log(`\n下一步：node scripts/baseline-check.js ${args.out || '<正文文件>'} --case ${item.id} --review <人工评审.json>`);
      }
    }
  } catch (error) {
    console.error(error.stack || error.message);
    exitCode = 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try {
      await db.close();
    } catch (error) {
      // 已经关掉时忽略
    }
    if (args.keepData) {
      console.log(`临时数据保留在：${dataDir}`);
    } else {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch (error) {
        // 临时目录清理失败不影响正文结论
      }
    }
  }

  // 某些后台索引/定时器可能还挂着；数据已落盘，显式退出避免脚本卡住。
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
