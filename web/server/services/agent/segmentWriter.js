'use strict';

/**
 * 分段起稿。
 *
 * 一章不再一次写完：按节拍切成 2–4 拍一组，每组一次调用，写完拼进同一份正文。
 * 这样做的原因很实际——模型在单次调用里写到两三千字就会自己收尾，
 * 预算加到一万也推不动它；只有把「这一章」拆成几次「这一组」，
 * 才写得到长章的量级。
 *
 * 写手拿的是「这一组要写清哪几件事」，不是字数配额：谁做了选择、选了什么、
 * 为此放弃了什么、读者读完新知道了什么。写完就停，篇幅只是软提示。
 *
 * 这里只放纯编排：分组、指令、拼接、收尾检查、调用上限。
 * 真正发请求由 routes/ai.js 注入，测试可以拿假 runSegment 跑完整流程。
 */

const { countWords } = require('../wordCount');
const { briefWriterBlock } = require('./planBrief');
const { measureSentenceLength, measureDialogueRatio, measureImageryDensity } = require('../style/metrics');
// 形态阈值统一从 profile 取：没配置过的作品拿到的就是原来那套硬编码常量。
const { DEFAULT_PROFILE } = require('./shapeProfile');

/** 每组最多写的节拍数（设计上允许 2–4，取 3 让 8 拍的章也有 3 次推进） */
const MAX_BEATS_PER_GROUP = 3;

/**
 * 范文实测的全章字数，只作参考值。
 *
 *   - 5047 个 countWords（含标点），其中纯汉字 4433 个
 *     （docs/superpowers/baseline/measure.py）。
 *
 * 写作链路已经不再按这两个数派活：没有每拍字数目标、没有按字数扩写、
 * 没有按字数压缩。留着它们是因为写作配置与验收仍以范文为标尺。
 */
const SAMPLE_CHAPTER_WORDS = 5047;
const SAMPLE_CHAPTER_CJK = 4433;
const TARGET_CHAPTER_CHARS = SAMPLE_CHAPTER_WORDS;
const TARGET_CHAPTER_CJK = SAMPLE_CHAPTER_CJK;

/** 安全上限：只防跑飞（7000 以上），正常写作不会触发截断。 */
const MAX_CHAPTER_CHARS = 7000;

/** 总调用上限：成本闸门，不随阶段需要临时抬高。 */
const MAX_SEGMENT_CALLS = 8;

/**
 * 显式调用预算表（三类之和 = MAX_SEGMENT_CALLS）。
 *
 * 旧的分配是「先到先得」：起稿每组最多两次（初稿 + 续写），3 组就用掉 6 次，
 * 剩下的 2 次被形态重写吃光，扩写一次都轮不到。线上实测正是这样交付的。
 *
 * 现在按类别切死配额：
 *   - draft 4：3 组初稿 + 1 次余量（某一组失败重试、提问后带答案重跑）。
 *   - reader 2：读者审，起稿后一次、重写后一次。
 *   - rewrite 2：缺拍/禁写/揭示/连续性按拍重写，只保最要紧的两组。
 *
 * 固定优先级：起稿初稿（必写）> 重写（查错）> 读者审（删改空转）。
 */
const SEGMENT_CALL_BUDGET = Object.freeze({
  draft: 4,
  reader: 2,
  rewrite: 2,
});

/** 下一组标志事件的最短匹配长度；太短的名词容易误伤。 */
const BOUNDARY_MIN_MARKER_LENGTH = 6;

/**
 * 开头契约：只对第 1 组生效。
 *
 * 实测 4 轮开头都是「天气/地形 → 走路 → 回忆 → 才做选择」，而范文是
 * 「主角拉满弓 → 射偏 → 同伴收箭」：第一句就把人放进必须马上做决定的动作里。
 * 这里不改全章指标，只约束开头的信息顺序：
 *   - 第一句必须是主角动作，环境只在对动作有影响时出现；
 *   - 先显示能力，再显示心软，避免一开场就写成被动犹豫；
 *   - 选择要早，且同伴/对手的反应要造成可见代价；
 *   - 个人背景最多一段、最多 80 字，且由当下动作或物件触发。
 */
const OPENING_CONTRACT = [
  '## 开头契约（只对第 1 组）',
  '- 第一段第一句必须是主角的具体动作，并且同段内让读者看见他此刻要拿下的具体目标（人、物或决定）和挡在前面的具体阻碍；不要用天气、地形、季节、时辰或背景介绍开头，也不要只写取弓、试弦、听风这类准备动作。',
  '- 前 5 段必须进入本章的核心选择，不能把开头写成赶路、追踪、勘察的流程；赶路或勘察最多占两段，第三段起必须有人做出选择。',
  '- 本章的核心选择拍必须落在第 1 组里写完；如果它在后面的拍，把它提前到前 5 段，不能只写准备和铺垫。',
  '- 先让主角显示一次能力（拉弓、瞄准、追踪判断、处置），再让他做出选择；不要一开场就写成犹豫、被动、被同伴带着走。',
  '- 前 5 段内要完成一次选择，并让同伴或对手的反应造成可见代价：失去或差点失去具体的东西（猎物、箭、面子、决定权），不能只是看一眼或说一句风凉话。',
  '- 前 8 段最多一段个人背景（寄养、年龄、乡籍、旧宅），必须由当下的动作或物件触发，不超过 80 字；其余背景留到第一场戏结束之后。',
  '- 第二个人物最迟第 3 段出场，出场时给姓名与身份；主角第一次出场用姓名。',
  '- 第一场戏结束时留一个具体的新问题或新压力，不要用总结、抒情或「他不知道……」收尾。',
].join('\n');

/** 整段去重时只处理够长的段落，避免把「陈默没动。」这种有意重复也删掉。 */
const MIN_DEDUPE_PARAGRAPH_CHARS = 12;

/** 场景内合并的上限：合并后含标点不超过这个字数。 */
const MERGE_MAX_PARAGRAPH_CHARS = 120;

/** 含直接引语的段落一律不参与合并。 */
const DIRECT_QUOTE_RE = /[「」“”"]/;

/**
 * 段落形态口径，数值全部来自 docs/superpowers/baseline/sample.md 实测，
 * 不要手调，也不要别处另立一套。
 *
 * 这些数只用来做事后诊断（行文代理数值），不进门禁、不触发重写：
 * 段长 = countWords，含标点。范文 45 段里只有 21 段在 80–140，
 * 15 段 40–79、9 段超 140（最长 314）。逐段硬拦会把范文判 24/45 违规，
 * 模型只能收敛成均匀 112，反而丢掉短句/长段的节奏。
 *
 * 范文实测（含标点）：45 段 / 5047 字 / 段均 112.16 / 中位 105 / 最短 23 / 最长 314。
 * 五区间：<40 2 段 4.4%、40–79 13 段 28.9%、80–140 21 段 46.7%、
 * 141–200 4 段 8.9%、>200 5 段 11.1%。
 */
const SHAPE_PARAGRAPH_MIN = 80; // 仅作诊断参考
const SHAPE_PARAGRAPH_MAX = 140; // 同上
const SHAPE_BEAT_TOLERANCE = 2;
const SHAPE_SHORT_RUN = 3;

/** 范文实测基线：分布校验的数值必须从这里取，不许手调。 */
const SAMPLE_TOTAL_PARAGRAPHS = 45;
const SAMPLE_MEAN_CHARS = 112.16;
const SAMPLE_MEDIAN_CHARS = 105;
const SAMPLE_MIN_CHARS = 23;
const SAMPLE_MAX_CHARS = 314;
const SAMPLE_BUCKET_COUNTS = Object.freeze({
  under40: 2,
  '40to79': 13,
  '80to140': 21,
  '141to200': 4,
  over200: 5,
});

/** 五区间：<40、40–79、80–140、141–200、>200。 */
const SHAPE_BUCKETS = Object.freeze([
  { key: 'under40', label: '<40', max: 40 },
  { key: '40to79', label: '40–79', max: 80 },
  { key: '80to140', label: '80–140', max: 141 },
  { key: '141to200', label: '141–200', max: 201 },
  { key: 'over200', label: '>200', max: Infinity },
]);

/** 硬拦只有一条：单段 >320（范文最长 314，留 6 字余量）。 */
const SHAPE_HARD_MAX = 320;
/**
 * 合并上限（含标点）：范文段均 112，单段超过 160 就已经离开主力区间。
 *
 * 起稿收段只能合到 160；再往上不允许靠「粘两段」凑计划段数，
 * 那是把 300 字的段落交付给作者。超出部分走拆段，而不是继续合。
 */
const SHAPE_MERGE_MAX = 160;
/** 段均允许偏离范文 ±15%。 */
const SHAPE_MEAN_TOLERANCE = 0.15;
/** 40–79 段占比允许比范文高 10pp。 */
const SHAPE_FRAGMENT_SLACK = 0.10;
/** 连续 3 段都 <40 才算「碎」。 */
const SHAPE_SHORT_FRAGMENT_MAX = 40;
const SAMPLE_40_79_RATIO = SAMPLE_BUCKET_COUNTS['40to79'] / SAMPLE_TOTAL_PARAGRAPHS;
const SHAPE_40_79_MAX_RATIO = SAMPLE_40_79_RATIO + SHAPE_FRAGMENT_SLACK;
const SHAPE_MEAN_MIN = SAMPLE_MEAN_CHARS * (1 - SHAPE_MEAN_TOLERANCE);
const SHAPE_MEAN_MAX = SAMPLE_MEAN_CHARS * (1 + SHAPE_MEAN_TOLERANCE);

/**
 * 文字质感阈值：全部由范文实测 ×1.5 得出，不手调。
 *
 * 线上实测第二章短句 35.45%、引号片段 108 个（范文 41）、对白占比 31.85%，
 * 三项都远超范文；只查段落长度发现不了「对白被切成一句一引号」。
 * 这里把三项纳入同一份形态自检：超限即点名拍、进入分组重写。
 *
 *   - 短句：范文 171 句、≤12 字占 12.28% → 上限 18.4%；
 *   - 引号片段：范文 41 个 / 5047 字 = 8.12 处/千字 → 上限 12.2；
 *   - 对白占比：范文 17.99% → 上限 27.0%。
 *
 * 只做检出与重写指令，不在正文上改标点或强行并句——那不是修文质。
 */
const SAMPLE_SHORT_SENTENCE_RATIO = 12.28;
const SHORT_SENTENCE_RATIO_LIMIT = Math.round(SAMPLE_SHORT_SENTENCE_RATIO * 1.5 * 10) / 10;
const SHORT_SENTENCE_MAX_CHARS = 12;
const SAMPLE_QUOTE_SPANS_PER_KILO = 8.12;
const QUOTE_SPAN_LIMIT = Math.round(SAMPLE_QUOTE_SPANS_PER_KILO * 1.5 * 10) / 10;
const SAMPLE_DIALOGUE_RATIO = 17.99;
const DIALOGUE_RATIO_LIMIT = Math.round(SAMPLE_DIALOGUE_RATIO * 1.5 * 10) / 10;
/**
 * 对白下限：范文 17.99% 允许 -20%，即 14.4%。
 *
 * 上限保留 +50%（27%）是因为原来的失分是「对白过多」；下限用 20%
 * 与段均 ±15% 同一量级，低于它说明把该由对话承载的交锋写成了概述。
 * 两轮实测 13.62%、7.17% 都低于下限，必须触发补对白重写。
 */
const DIALOGUE_RATIO_MIN = Math.round(SAMPLE_DIALOGUE_RATIO * 0.8 * 10) / 10;

/** 全角引号片段：只认 “…”；「」在别处作为违规单独处理。 */
const QUOTE_SPAN_RE = /“[^“”]*”/g;
/** 同一口径的非全局版本，供 test 使用（全局正则的 lastIndex 会串状态）。 */
const QUOTE_SPAN_TEST_RE = /“[^“”]*”/;

/**
 * 比喻与泛称的密度上限，同样来自范文实测。
 *
 *   - 比喻 1.39 处/千字（measure.py 标记词口径）→ 上限 2.1（×1.5）；
 *   - 匿名特征指代 0 处/千字（sample.md 实测）→ 上限 1.0。
 *     只统计「姓周的/那瘦高的」这类**拿匿名特征当固定人物称谓**的写法；
 *     「有人/对方/那人」是正常叙述，不进来，否则会把环境描写误判成泛称。
 *     线上实测 2.75（13 处，主要是姓周的/那瘦高的反复指代同一批人）。
 *
 * 比喻只压堆叠，不禁止使用；匿名指代要求换成具体人名，首次出现给姓名与身份。
 */
const SAMPLE_IMAGERY_PER_KILO = 1.39;
const IMAGERY_LIMIT = Math.round(SAMPLE_IMAGERY_PER_KILO * 1.5 * 10) / 10;
const SAMPLE_GENERIC_REF_PER_KILO = 0;
const GENERIC_REF_LIMIT = 1;
const GENERIC_REF_RE =
  /姓[^，。！？\s]{1,2}的|那(?:个)?(?:瘦高|穿|年轻|年长|灰袍|高个|矮个|中年|年老|站在)[^，。！？\s]{0,6}的|其中一个|另一个人/g;
const GENERIC_REF_TEST_RE =
  /姓[^，。！？\s]{1,2}的|那(?:个)?(?:瘦高|穿|年轻|年长|灰袍|高个|矮个|中年|年老|站在)[^，。！？\s]{0,6}的|其中一个|另一个人/;

/** 交付与日志里显式写出的口径，避免「目标」和「段长」以后又被混用。 */
const SHAPE_MEASURE = Object.freeze({
  paragraphLength: 'countWords（含标点）',
  shotTarget: '纯汉字（不含标点）',
  judge: '分布校验（非逐段 80–140）',
  quality: '短句≤12字/引号片段/对白占比（阈值=范文实测×1.5）',
  summary: '目标=纯汉字、段长=含标点、判定=分布+文字质感',
});

/** 只用于检出，不做替换：作者交稿后由写手改，不静默改作者文字。 */
const CORNER_QUOTE_RE = /[「」]/;
const DIALOGUE_ONLY_RE = /^[“"][^”"]*[”"][。！？!?…]?$/;

/**
 * 短句无损修补：按句边界合并，而不是整组重写。
 *
 * 整组重写一旦砍字超过 15%，就会被 85% 守卫回滚，缺口原样留下；
 * 短句过多属于「句子切得太碎」，同段内把两个相邻短句用逗号接起来即可，
 * 不改词、不改段、不删信息。合并后必须超过 12 字才算数（否则仍是短句）。
 *
 * @param {string} text
 * @param {number} [targetRatio] 目标短句占比，缺省取 profile 的短句上限（默认 18.4）
 * @param {number} [maxJoined] 合并后单句的长度上限，默认 40；后台修补可用更大值
 * @param {boolean} [allowQuotes] 是否允许合并「半个引语」碎片，默认 false
 * @param {object} [profile] 形态阈值档案
 * @returns {{text: string, merged: number}}
 */
function repairShortSentences(
  text,
  targetRatio,
  maxJoined = 40,
  allowQuotes = false,
  profile = DEFAULT_PROFILE
) {
  // 没显式给目标就跟着 profile 走：作者把短句上限调高之后，修补不该还按 18.4 收口。
  const ratio = Number.isFinite(targetRatio) ? targetRatio : profile.shortSentenceRatioMax;
  const shortMaxChars = profile.shortSentenceMaxChars;
  const source = String(text || '');
  const paragraphs = source.split(/\n+/);
  const before = measureSentenceLength(paragraphs.join('\n\n'));
  if (before.count < 20) return { text: source, merged: 0 };
  const shortRatioOf = (shape) => {
    if (!shape.count) return 0;
    const short = shape.sentences.filter((sentence) => sentence.words <= shortMaxChars).length;
    return (short / shape.count) * 100;
  };
  if (shortRatioOf(before) <= ratio) return { text: source, merged: 0 };

  let merged = 0;
  let stop = false;
  for (let p = 0; p < paragraphs.length && !stop; p += 1) {
    // 每段最多合并 40 次：一段塞 40 句短句已经不正常，超过就该走重写。
    for (let guard = 0; guard < 40; guard += 1) {
      const parts = paragraphs[p].match(/[^。！？!?…]+[。！？!?…]?/g) || [];
      let changed = false;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const left = parts[i];
        const right = parts[i + 1];
        // 起稿阶段不动含引号的句子：对白内部并句会改变说话节奏与说话人归属。
        // 后台修补允许合并「半个引语」碎片（左句以句号结尾且没有闭合引号），
        // 例如 “式样不合。 + ”掾吏说。 → “式样不合，”掾吏说。 只动句边界，不删字。
        if (!allowQuotes && (/[“”「」]/.test(left) || /[“”「」]/.test(right))) continue;
        // 含引号时只合并左句以句号直接收尾的「半个引语」；完整引语以 ” 收尾，不碰。
        if (allowQuotes && /[“”「」]/.test(left) && !/[。！？!?…]+$/.test(left)) continue;
        if (!/[。！？!?…]+$/.test(left)) continue;
        const leftWords = countWords(left);
        if (leftWords > shortMaxChars) continue;
        const joined = `${left.replace(/[。！？!?…]+$/, '，')}${right}`;
        const joinedWords = countWords(joined);
        // 合并后还是短句就没有意义；超过上限又会变成另一个极端。
        if (joinedWords <= shortMaxChars || joinedWords > maxJoined) continue;
        paragraphs[p] = paragraphs[p].replace(left + right, joined);
        merged += 1;
        changed = true;
        break;
      }
      if (!changed) break;
      const current = measureSentenceLength(paragraphs.join('\n\n'));
      if (shortRatioOf(current) <= ratio) {
        stop = true;
        break;
      }
    }
  }
  return { text: paragraphs.join('\n\n'), merged };
}

/**
 * 交付阻断用的形态缺口描述：逐项写清实际值、阈值与差多少。
 *
 * 只写「形态不合规」等于让作者猜；轮 A 的教训是短句 25.11% 被回滚后
 * 仍然原样交付，作者根本不知道差在哪。
 */
const SHAPE_SHORTFALL_LABELS = {
  count: '每拍段数',
  too_long: '单段超长',
  fragment_ratio: '40–79 字短段占比',
  short_run: '连续短段',
  avg: '段均字数',
  dialogue_stack: '对白连续独立成段',
  corner_quote: '角引号「」',
  short_sentence: '短句占比',
  quote_density: '引号片段密度',
  dialogue_ratio: '对白占比',
  dialogue_low: '对白占比',
  imagery_density: '比喻密度',
  generic_reference: '匿名特征指代',
};
function formatShapeShortfall(rows, profile = DEFAULT_PROFILE) {
  // 短段区间的名字跟着 profile 走：作者把段均调大之后，「40–79」就不再是短段。
  const shortBucketLabel = profile.buckets[1].label;
  return (rows || [])
    .map((row) => {
      const label = row.kind === 'fragment_ratio'
        ? `${shortBucketLabel} 字短段占比`
        : (SHAPE_SHORTFALL_LABELS[row.kind] || row.kind);
      if (row.kind === 'count') {
        return `${label} ${row.actual} 段（计划 ${row.expected}，允差 ±${row.tolerance}）`;
      }
      if (row.kind === 'too_long') {
        return `${label} ${row.chars} 字（上限 ${row.limit}，第 ${Number(row.index) + 1} 段）`;
      }
      if (row.kind === 'short_run') {
        return `${label} ${row.run} 段（第 ${Number(row.index) + 1} 段起，允许最多 ${profile.shortRun - 1} 段）`;
      }
      if (row.kind === 'dialogue_stack') {
        return `${label} ${row.run} 段（第 ${Number(row.index) + 1} 段起，允许最多 2 段）`;
      }
      if (row.kind === 'avg') {
        const range = Array.isArray(row.range) ? row.range : [];
        return `${label} ${row.mean} 字（应在 ${range[0]}–${range[1]}）`;
      }
      if (row.kind === 'corner_quote') {
        return `${label}（第 ${Number(row.index) + 1} 段，应改成全角 “”）`;
      }
      if (row.kind === 'fragment_ratio') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%）`;
      }
      if (row.kind === 'short_sentence') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%，多 ${Math.max(0, row.ratio - row.limit).toFixed(1)}pp）`;
      }
      if (row.kind === 'dialogue_ratio') {
        return `${label} ${row.ratio}%（上限 ${row.limit}%，多 ${Math.max(0, row.ratio - row.limit).toFixed(1)}pp）`;
      }
      if (row.kind === 'dialogue_low') {
        return `${label} ${row.ratio}%（下限 ${row.limit}%，差 ${Math.max(
          0,
          row.limit - row.ratio
        ).toFixed(1)}pp，约 ${row.deficitChars || 0} 字引语）`;
      }
      if (row.kind === 'imagery_density' || row.kind === 'quote_density' || row.kind === 'generic_reference') {
        // 密度差值用两位小数：2.14 对 2.1 只多 0.04，保留一位会显示成「多 0.0」。
        return `${label} ${row.perKilo} 处/千字（上限 ${row.limit}，多 ${Math.max(
          0,
          row.perKilo - row.limit
        ).toFixed(2)}）`;
      }
      return label;
    })
    .join('；');
}

/**
 * 场景切换的保守识别：只认开头的时间/地点提示语。
 *
 * 认错方向的代价不对称——漏判最多少合并一处，误判会把两个场景粘在一起。
 * 所以这里只收明确的转场词，不做语义猜测。
 */
const SCENE_SHIFT_RE =
  /^(?:第二天|次日|翌日|隔天|当晚|当天晚上|当天夜里|夜里|半夜|凌晨|清晨|早晨|早上|上午|中午|午后|下午|傍晚|天黑|入夜|半小时后|一小时后|两小时后|几个小时后|几分钟后|过了一会儿|与此同时|同一时间|另一边|镜头一转|回到)/;

/** 中间组禁止的收尾语气。命中就把尾句清掉，不许提前收尾。 */
const CLOSING_RE = /就这样|从此以后|从此|这一天(?:就)?(?:结束|过去)|日子就这样|一切归于平静/;

function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 接回被模型拆成两段的同一个引语句。
 * 只处理「上一段左引号尚未闭合，下一段以右引号开头」的明确碎片；
 * 多段对白、另起一段的新说话人和普通叙述保持原样。
 */
function joinOrphanClosingQuoteParagraphs(text) {
  const paragraphs = splitParagraphs(text);
  const joined = [];
  for (const paragraph of paragraphs) {
    const previous = joined[joined.length - 1] || '';
    const unclosedCurly =
      (previous.match(/“/g) || []).length > (previous.match(/”/g) || []).length;
    const unclosedCorner =
      (previous.match(/「/g) || []).length > (previous.match(/」/g) || []).length;
    if (
      previous &&
      ((/^”/.test(paragraph) && unclosedCurly) || (/^」/.test(paragraph) && unclosedCorner))
    ) {
      joined[joined.length - 1] = previous + paragraph;
    } else {
      joined.push(paragraph);
    }
  }
  return joined.join('\n\n');
}

function tailParagraphs(text, n = 3) {
  const paragraphs = splitParagraphs(text);
  return paragraphs.slice(-n).join('\n\n');
}

function normalizedParagraph(text) {
  return String(text || '').replace(/\s+/g, '').trim();
}

function bigramCounts(normalized) {
  const counts = new Map();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    const gram = normalized.slice(i, i + 2);
    counts.set(gram, (counts.get(gram) || 0) + 1);
  }
  return counts;
}

/**
 * 两段的字符重合度（按二元组、允许重复计数）。
 *
 * 用「重合二元组 / 较短一段的二元组总数」而不是整段是否相等，
 * 这样改几个字、换标点的复述也能被抓住。
 */
function paragraphSimilarity(a, b) {
  const left = normalizedParagraph(a);
  const right = normalizedParagraph(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.length < 2 || right.length < 2) return 0;

  const leftCounts = bigramCounts(left);
  const rightCounts = bigramCounts(right);
  let shared = 0;
  for (const [gram, count] of leftCounts) {
    const other = rightCounts.get(gram) || 0;
    if (other) shared += Math.min(count, other);
  }
  return shared / Math.min(left.length - 1, right.length - 1);
}

/**
 * 从节拍字段里提炼下一组的「标志事件」。
 *
 * 只取够长的完整短语，不做分词：短名词（「照片」「庙祝」）可能是本组也要用的，
 * 拿它们做边界会把正常内容误截掉。
 */
function beatMarkers(beat) {
  const markers = new Set();
  for (const field of ['endHook', 'infoGain', 'goal', 'obstacle', 'cost']) {
    const value = String(beat?.[field] || '').trim();
    if (!value) continue;
    if (value.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(value);
    for (const piece of value.split(/[，。；：、,.;:!?！？\s]+/)) {
      const trimmed = piece.trim();
      if (trimmed.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(trimmed);
    }
  }
  const to = String(beat?.delta?.to || '').trim();
  if (to.length >= BOUNDARY_MIN_MARKER_LENGTH) markers.add(to);
  return [...markers];
}

/** 下一组标志事件在本组正文里第一次出现的位置。 */
function findBoundaryHit(content, group, next) {
  const ownMarkers = new Set(group.beats.flatMap(beatMarkers));
  let hit = null;
  for (const beat of next.beats) {
    for (const marker of beatMarkers(beat)) {
      if (ownMarkers.has(marker)) continue;
      const index = content.indexOf(marker);
      if (index >= 0 && (!hit || index < hit.index)) {
        hit = { index, marker, beatId: beat.id };
      }
    }
  }
  return hit;
}

function paragraphIndexAt(text, charIndex) {
  const paragraphs = splitParagraphs(text);
  let from = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    const start = text.indexOf(paragraphs[i], from);
    if (start < 0) continue;
    const end = start + paragraphs[i].length;
    if (charIndex >= start && charIndex < end) return i;
    from = end;
  }
  return -1;
}

/**
 * 组边界的代码侧硬约束：本组正文一旦写到下一组的标志事件，就在标志事件前截断。
 *
 * 提示词里也会写边界，但模型经常为了写顺把下一组的内容提前写掉；只靠提示词
 * 不可靠。这里按完整段落回退，截断后缺的拍交给覆盖自检去重写。
 */
function enforceGroupBoundary({ content, group, groups }) {
  const text = String(content || '').trim();
  const untouched = {
    content: text,
    boundaryTrimmed: false,
    boundaryConflict: false,
    boundaryMarker: '',
    boundaryBeatId: '',
    boundaryDroppedChars: 0,
  };
  if (!text) return untouched;

  const next = groups.find((g) => g.index === group.index + 1);
  if (!next) return untouched;

  const hit = findBoundaryHit(text, group, next);
  if (!hit) return untouched;

  const paragraphs = splitParagraphs(text);
  const index = paragraphIndexAt(text, hit.index);
  if (index > 0) {
    const kept = paragraphs.slice(0, index).join('\n\n');
    return {
      content: kept,
      boundaryTrimmed: true,
      boundaryConflict: false,
      boundaryMarker: hit.marker,
      boundaryBeatId: hit.beatId,
      boundaryDroppedChars: countWords(text) - countWords(kept),
    };
  }

  // 标志事件落在第一段：保留它前面已经写完整的句子；一句都不剩才算冲突。
  const before = text.slice(0, hit.index);
  const cut = Math.max(
    before.lastIndexOf('。'),
    before.lastIndexOf('！'),
    before.lastIndexOf('？'),
    before.lastIndexOf('”'),
    before.lastIndexOf('」')
  );
  const kept = cut >= 0 ? before.slice(0, cut + 1).trim() : '';
  if (kept) {
    return {
      content: kept,
      boundaryTrimmed: true,
      boundaryConflict: false,
      boundaryMarker: hit.marker,
      boundaryBeatId: hit.beatId,
      boundaryDroppedChars: countWords(text) - countWords(kept),
    };
  }

  return {
    ...untouched,
    boundaryConflict: true,
    boundaryMarker: hit.marker,
    boundaryBeatId: hit.beatId,
  };
}

/**
 * 按节拍分组。组数取 ceil(n/3)，余数分给前面的组，
 * 保证每组 2–4 拍（n≥4 时；n<4 时只有一组）。
 */
function planSegments(plan) {
  const beats = Array.isArray(plan?.beats) ? plan.beats : [];
  if (!beats.length) return [];

  const groupCount = Math.max(1, Math.ceil(beats.length / MAX_BEATS_PER_GROUP));
  const base = Math.floor(beats.length / groupCount);
  const remainder = beats.length % groupCount;

  const groups = [];
  let cursor = 0;
  for (let i = 0; i < groupCount; i += 1) {
    const size = base + (i < remainder ? 1 : 0);
    const slice = beats.slice(cursor, cursor + size);
    cursor += size;
    groups.push({
      index: i,
      isLast: i === groupCount - 1,
      beats: slice,
      beatIds: slice.map((b) => b.id),
      content: '',
      called: false,
    });
  }
  return groups;
}

/**
 * 本组要写清的事。
 *
 * 逐拍列四要素（谁做出选择 / 做了什么选择 / 为此放弃了什么 / 读者新知道什么）
 * 与目标、阻碍、转折、代价、钩子。不带任何字数、段数、对白配额——
 * 写手第一步就知道要交多少字，只会注水。
 */
function beatSummary(beats) {
  return beats
    .map(
      (b) =>
        `${b.id}【${b.type}】谁做出选择：${b.actor || '（未写）'}；做了什么选择：${b.choice || '（未写）'}；` +
        `为此放弃了什么：${b.givesUp || '（未写）'}；读者新知道什么：${b.newInfo || '（未写）'}。` +
        `目标：${b.goal}；阻碍：${b.obstacle}；转折：${b.turn || '（未写）'}；代价：${b.cost}；` +
        (b.requiredEvent ? `【必须真正发生】${b.requiredEvent}；` : '') +
        `变量：${b.delta.variable}从「${b.delta.from}」到「${b.delta.to}」；` +
        `收在小钩子：${b.endHook}`
    )
    .join('\n');
}

/** 把下一组的标志事件写进指令，明确本组只能写到哪里。 */
function buildBoundaryBlock({ group, groups }) {
  const next = groups.find((g) => g.index === group.index + 1);
  if (!next) return '';

  const lastBeat = group.beats[group.beats.length - 1];
  const firstBeat = next.beats[0];
  const forbidden = [firstBeat.endHook, firstBeat.infoGain]
    .map((value) => String(value || '').trim())
    .filter(Boolean);

  return [
    '## 本组硬边界',
    `- 本组最后一拍收在：${lastBeat.endHook}`,
    `- 下一组第一拍是：${firstBeat.goal}；它的标志事件是：${firstBeat.endHook}。`,
    forbidden.length
      ? `- 以下内容属于下一组，本组正文里不得出现：${forbidden.join('；')}。`
      : '',
    '- 写完本组最后一拍的收束动作就停，不要为了写顺把下一组的内容提前写掉。',
  ]
    .filter(Boolean)
    .join('\n');
}

/** 从上一个场景的最后一个动作接续，禁止复述已经写完的内容。 */
function buildHandoffRules({ from = '上一组' } = {}) {
  return [
    '## 接续硬要求',
    '- 不得复述已完成内容：不要重讲刚才的报告、对话或人物背景，不要用总结句回顾。',
    `- 开头第一句必须接着${from}最后一个完整场景的最后一个动作往下写；不要从「回忆」「找灵感」「重新交代」的角度重开。`,
    '- 人物位置也要接续：谁刚才在门楼、门洞、门外或墙根，开头不能不写移动就换到另一处；上下楼、进出门槛、从墙根到门楼，都要有一句可见的动作或转场。',
  ].join('\n');
}

/**
 * 交稿前自检清单。
 *
 * 先问三件事：读者多知道了什么、谁做了选择并为此放弃了什么、这段是不是
 * 把前文换个说法再讲一遍。再加几条查错项（必发事件、引号、人物不瞬移、
 * 道具持有、官制硬边界）。
 *
 * 不核对段均、段数、对白占比这类门槛——那些数字只作为事后诊断，写的时候不追指标。
 */
function buildSelfCheck(group) {
  return [
    '## 交稿前自检（对照这几条，不合格就改）',
    '- 读者多知道了什么：每一段读完后，读者都多知道一件具体的事；答不上来的段，删掉。',
    '- 谁做了选择、为此放弃了什么：每一拍都有人做出选择，并写出他为此放弃的东西；没有选择的拍，删掉或改成有人做决定。',
    '- 是否重复前文：这一段是不是把前文已经写过的内容换个说法再讲一遍？是就删掉，不要靠换词把同一件事留下来。',
    '- 必发事件必须在场景里真正演出来：下令“请他进来”不等于本人已经进门，派人去请不等于人已到场，只写通报“有话要带”也不等于使者已经提出要求；还要接着写实际进入、到场后的交锋或具体要求，以及在场者的反应。',
    '- 对白与动作/叙述合并在同一段，不得连续独立成段；引号统一用全角 “”，禁止使用「」。',
    '- 关键交流用带引号的直接引语，有说话人的动作或神态承接；不要转述成「他说他问我是否」。',
    '- 每次对话都要推动一次变化，不写只为填充的寒暄。父子复核或事后追问时，只补充新问题、新判断和新反应，不要把前文已经写过的纸色、印色、对话经过完整重讲一遍，更不要连续多段重复同一组细节。',
    '- 人物不能瞬移：同一人物上一段还在门楼/门洞/门外/墙根，下一段就换到另一处时，中间必须补一句可见的移动、上下楼、进出或场景转换；谁离开、谁到场也要交代清楚。已经放行或已经进门的人，不能没有离场、换日或转场，又在门外被通报、叩门、引入一次。',
    '- 道具也要接着写：符传、文书、荐书、簿子第一次出现时，要写清是谁递来、从哪里取出；同一件东西的材质（木牍、纸、帛）前后必须一致。最后在谁手里，后面只能由这个人拿着或翻看；已经递还、交回、收入别人怀中的，必须再写一次接过或取回，才能回到原主手里，也不能突然换到旁边某个族人或旁观者袖中。对方尚未递还时，不能提前写他“接回”并收好，下一段又正式递还一次。验看顺序只能按“取出、递交、接过、解帛/展卷、翻看、递还”发生一次；已经展开并问话后，不能无倒叙提示又从头写双手递来、初次接过或第一次展开。若要补看，就直接写仍在当前持有人手中翻到某处。',
    '- 官制硬边界：题面和人物卡没有明确给出的符传材质、折法、印色、印位、名押、职事、边栏、尺寸、发放流程、过亭凭据和适用范围，都不能写成“照例、定数、都该、必须、用不着”的通例。只能写此人对眼前实物的观察，以及“与我见过的某件旧样不同、疑似逾制、需取旧样或向官署核对”；即使后一句说待核对，前一句也不能先把通例坐实。',
    group.isLast
      ? '- 只在最后一段留一个章末钩子，不要展开后续情节。'
      : '- 不准出现收尾语气，不准埋章末钩子。',
  ].join('\n');
}

/**
 * 交付只发生一次的硬约束。
 *
 * 不写抽象句：直接给拍号。包含该拍的组负责交付一次，其他组只保留预备动作。
 */
function handoverOnceRule(brief, group) {
  const beat = brief && typeof brief.handoverBeat === 'string' ? brief.handoverBeat.trim() : '';
  if (!beat) return '';
  const contains = Boolean(group && (group.beatIds || []).includes(beat));
  if (contains) {
    return `本章交付只发生一次，就落在本组的 ${beat} 拍；本组其他拍和后面各组不得重复托付话或重复交割，最多保留递、接、握住手这类预备动作。`;
  }
  return `本章交付只发生一次，已在第 ${beat} 拍完成；本组不要重复托付或重复交割，最多保留递、接、握住手这类预备动作。`;
}

/**
 * 本章不要重复的旧事件。
 *
 * 规划器会列出上一章已经写过的事件（plan.avoidRepeat），但那是给规划器
 * 自己的备忘；写手不看到，就会把同样的场景再演一遍。这里把它变成写手
 * 能执行的硬约束：只许一句话交代后果，不许换说法重讲。
 */
function avoidRepeatBlock(plan) {
  const items = plan && Array.isArray(plan.avoidRepeat)
    ? plan.avoidRepeat.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  if (!items.length) return '';
  return [
    '## 本章不要重复的旧事件（硬约束）',
    ...items.map((item) => `- ${item}`),
    '这些事件上一章已经写过；本章不得重演、不得换个说法再讲一遍，只能一句话交代后果。',
  ].join('\n');
}

/**
 * 前情账本（P2）。
 *
 * 尾三段只能记住「上一组最后写了什么」，记不住已经发生过的事件、用过的道具、
 * 说过的原话和当前时间地点。写手于是在下一组重演同一件事，或者把时间倒回去
 * 重新交代。这里在每组写完后从已写正文与节拍里提炼一份短账本，随下一组指令传入；
 * 尾三段照旧保留，但不再是唯一记忆。
 */
const LEDGER_MAX_EVENTS = 6;
const LEDGER_MAX_PROPS = 8;
const LEDGER_MAX_QUOTES = 3;
const LEDGER_MAX_PERSONS = 6;
const LEDGER_QUOTE_RE = /[“"]([^”"\n]{4,40})[”"]|「([^」\n]{4,40})」/g;

function normalizeEntityName(value) {
  return String(value || '').replace(/\s+/g, '').trim();
}

/** 最近一次明确的时间/地点转场提示语；找不到就返回空串。 */
function latestSceneShift(text) {
  const paragraphs = splitParagraphs(text);
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    if (SCENE_SHIFT_RE.test(paragraphs[i])) return paragraphs[i].slice(0, 24);
  }
  return '';
}

/**
 * 人物位置线索。
 *
 * 只收正文里明确出现的地点词，不做语义推断。同一个词可能既指人所在的位置，
 * 也可能只是他看到的东西，所以账本里措辞为「最后明确写到的位置」，
 * 并要求写手在换位置前补过渡，而不是把它当成不可更改的绝对站位。
 */
const POSITION_HINT_RE =
  /(门楼(?:底下|下|上|平台|垛口)?|门洞(?:里头|里|内|外)?|门槛(?:外头|外|里头|里|内)?|垛口|墙垛|墙根|墙头|城头|城墙(?:上头|上|下)?|院中|院子(?:里)?|值房|屋里|屋内|堂上|堂中|廊下|阶下|阶上|门外|堡门外|楼梯(?:上|下)?|楼下|楼上)/g;

/**
 * 取每个人物在最后一组正文里最后一次明确写出的位置。
 *
 * 归属规则刻意保守：一句话只有一个人物时，句中的地点才算他的；
 * 一句话有多个人物时，只认同一小句里同时出现的人名与地点。
 * 否则「司马朗握着簿子，司马防往墙根看了一眼」会把墙根错记给司马朗。
 */
function lastPositionHints(text, names) {
  const paragraphs = splitParagraphs(text);
  const hints = new Map();
  const placeIn = (value) => {
    POSITION_HINT_RE.lastIndex = 0;
    const matches = [...String(value || '').matchAll(POSITION_HINT_RE)];
    return matches.length ? matches[matches.length - 1][0] : '';
  };

  for (const paragraph of paragraphs) {
    for (const sentence of splitSentences(paragraph)) {
      // 台词里的地点是目的地或提及的场所，不是说话人当前站位；
      // 人名也可能只是被喊到，同样不能作为在场依据。只看引号外的叙述。
      const narration = stripQuotes(sentence);
      const presentNames = names.filter((name) => name && narration.includes(name));
      if (!presentNames.length) continue;
      if (presentNames.length === 1) {
        const place = placeIn(narration);
        if (place) hints.set(presentNames[0], place);
        continue;
      }
      // 多人同句：按逗号/分号拆开，只把同一小句里的地点归给该小句的人物。
      for (const clause of narration.split(/[，,；;：:]/)) {
        const clauseNames = names.filter((name) => name && clause.includes(name));
        if (clauseNames.length !== 1) continue;
        const place = placeIn(clause);
        if (place) hints.set(clauseNames[0], place);
      }
    }
  }
  return [...hints.entries()].map(([name, place]) => ({ name, place }));
}

/** 已写正文里的关键原话：只留全角/半角引号内 4–40 字、去重后的最后三条。 */
function recentQuotes(text) {
  const quotes = [];
  const seen = new Set();
  LEDGER_QUOTE_RE.lastIndex = 0;
  let match;
  while ((match = LEDGER_QUOTE_RE.exec(String(text || '')))) {
    const quote = (match[1] || match[2] || '').trim();
    if (!quote || seen.has(quote)) continue;
    seen.add(quote);
    quotes.push(quote);
  }
  return quotes.slice(-LEDGER_MAX_QUOTES);
}

/**
 * 为下一组生成账本。没有已写组时返回 null（第一组不需要前情）。
 *
 * @param {Object} params
 * @param {Array} params.groups 分组快照（含已写 content）
 * @param {number} params.groupIndex 即将写的组序号
 * @param {string[]} [params.characters] 人物卡里的姓名/别名，用来区分人物与道具
 */
function buildGroupLedger({ groups, groupIndex, characters = [] }) {
  const done = (groups || []).filter((g) => g.index < groupIndex && String(g.content || '').trim());
  if (!done.length) return null;

  const events = done
    .flatMap((group) =>
      group.beats.map((beat) => `${beat.id}：${String(beat.goal || '').trim()}`)
    )
    .filter((line) => normalizedParagraph(line).length > 4)
    .slice(-LEDGER_MAX_EVENTS);

  const names = (characters || [])
    .map(normalizeEntityName)
    .filter((name) => name.length >= 2);
  const nameSet = new Set(names);
  const transcripts = done.map((group) => group.content).join('\n\n');

  // 道具/细节只记「确实在正文里出现过」的拍实体，避免把没写的计划当成已发生。
  const props = [];
  const propSeen = new Set();
  for (const group of done) {
    for (const beat of group.beats) {
      for (const entity of beat.entities || []) {
        const name = normalizeEntityName(entity);
        if (!name || name.length > 16 || nameSet.has(name) || propSeen.has(name)) continue;
        if (!transcripts.includes(name)) continue;
        propSeen.add(name);
        props.push(name);
      }
    }
  }

  const lastGroup = done[done.length - 1];
  const lastText = String(lastGroup.content || '');
  const present = names.filter((name) => lastText.includes(name)).slice(0, LEDGER_MAX_PERSONS);
  // 人物卡没收录、但最后一组确实在写的实体：只收够短的，避免把整句台词当人名。
  const extra = (lastGroup.beats || [])
    .flatMap((beat) => beat.entities || [])
    .map(normalizeEntityName)
    .filter(
      (name) =>
        name.length >= 2 &&
        name.length <= 4 &&
        !present.includes(name) &&
        !propSeen.has(name) &&
        lastText.includes(name)
    )
    .slice(0, Math.max(0, LEDGER_MAX_PERSONS - present.length));

  return {
    events,
    props: props.slice(-LEDGER_MAX_PROPS),
    quotes: recentQuotes(transcripts),
    timePlace: latestSceneShift(transcripts),
    present: [...present, ...extra],
    positions: lastPositionHints(lastText, [...present, ...extra]),
  };
}

/** 账本转成指令块；没有账本就返回空串。 */
function ledgerBlock(ledger) {
  if (!ledger) return '';
  const lines = [
    '## 前情账本（已经发生，不得重演、不得倒回）',
    '- 已完成事件：',
    ...(ledger.events.length ? ledger.events.map((item) => `  - ${item}`) : ['  - （无）']),
    `- 已用过的道具与细节：${ledger.props.length ? ledger.props.join('、') : '（暂无新增）'}`,
  ];
  if (ledger.quotes.length) {
    lines.push('- 说过的关键原话：');
    lines.push(...ledger.quotes.map((quote) => `  - “${quote}”`));
  } else {
    lines.push('- 说过的关键原话：（暂无）');
  }
  lines.push(
    `- 当前时间地点：${ledger.timePlace || '沿用上文，未标注新的时间地点'}`,
    `- 在场人物：${ledger.present.length ? ledger.present.join('、') : '未标注'}`,
    ledger.positions && ledger.positions.length
      ? `- 最后明确写到的人物位置：${ledger.positions
          .map(({ name, place }) => `${name}在${place}`)
          .join('；')}。本组若要让谁换位置、上楼/下楼、进门/出门，必须先用一句动作或转场写清楚他怎么过去，不能直接出现在另一处。`
      : '- 人物位置：上文没有明确的地点线索；本组写到谁移动时，要补一句可见的移动过程。',
    '本组从账本最后的状态接着写；以上内容已经发生，不要重讲，也不要回到更早的时间点。人物没有写移动就仍在原处，道具没有写递交、退还或收起就仍在上一位持有者手中；同一段对白跨段时也要保持这个状态。'
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 前文装配：最近原文 + 更早梗概 + 状态卡
//
// 写手此前只能看到「尾三段」，写后半章时物理上看不到前半章，于是出现
// 「前面已经摸过印，后面说没敢摸」这类矛盾。这里把前文拆成三层：
//   ① 最近原文：照抄最近若干段，保证语气与动作接得上；
//   ② 更早梗概：按信息量挑出的关键句，带段号，够定位又不占满上下文；
//   ③ 状态卡：道具现在在谁手里、时间走到哪一步、人在哪里——由代码从正文
//      解析，不靠模型自觉。
// 三层都只描述已经写下的内容，不引入计划里没写的事实。
// ---------------------------------------------------------------------------

/** 最近原文最多给几段 / 多少字（超出按段截断，至少留一段）。 */
const CONTEXT_RECENT_PARAGRAPHS = 6;
const CONTEXT_RECENT_CHARS = 1500;
/** 更早梗概最多挑几句 / 多少字。 */
const CONTEXT_DIGEST_MAX_LINES = 24;
const CONTEXT_DIGEST_CHARS = 1400;
/** 状态卡最多列几件道具。 */
const CONTEXT_STATE_PROPS = 6;

/** 时辰与更次：只认明确的说法，不做推断。 */
const TIME_MARK_RE =
  /(一更|二更|三更|四更|五更|初更|子时|丑时|寅时|卯时|辰时|巳时|午时|未时|申时|酉时|戌时|亥时|后半夜|前半夜|天亮|天色(?:微亮|发白)|天边泛出?一线白|日头|傍晚|入夜|黄昏)/;

/** 交出：动作之后出现的人才是新持有人。 */
const GIVE_VERB_RE = /(递给|交给|递还|还给|交还|送还|塞给|递到|交到|送到|传到|放回|退回)/;
/** 取得/持有：动作之前最近的人名才是持有人。 */
const TAKE_VERB_RE =
  /(接过|接了|接住|接在手里|取回|拿回|收回|收起|收进|收入|揣进|揣入|拿在|握在|捏在|按在|捧在|托在|提在|挂在|别在|摊在|展开|翻看|验看)/;
/** 梗概打分用：这些词说明这句里有动作或信息。 */
const DIGEST_ACTION_RE = /(问|答|说|道|递|交|还|收|取|写|记|看|验|展|卷|走|来|去|开|关|落|闩|递上|呈|报|传|命|令|喝|笑|停|等)/;
/** 计数用（全局）：一句里动作越多，越可能是关键事实。 */
const DIGEST_ACTION_COUNT_RE = /(问|答|说|道|递|交|还|收|取|写|记|看|验|展|卷|走|来|去|开|关|落|闩|呈|报|传|命|令|喝|笑|停|等|按|摸|触|碰|蘸|翻|合上|展开|卷起)/g;
/** 具体的手上动作：这类句子最容易在后文被否认，优先留在梗概里。 */
const DIGEST_PHYSICAL_RE =
  /(把|将|用|手里|手中|袖中|案上|灯下|指腹|指尖|按了|摸了|摸了|碰了|蘸了|翻了|展开|卷起|合上|收入|收进|揣进)/;

/** 已写正文按非空段落编号（第 1 段起），段号与人工评审口径一致。 */
function numberedParagraphs(text) {
  return splitParagraphs(text).map((row, index) => ({ no: index + 1, text: row }));
}

/** 从分组里收集「确实在正文里出现过」的道具名。 */
function collectPropNames(groups, text, characters = []) {
  const nameSet = new Set((characters || []).map(normalizeEntityName).filter(Boolean));
  const names = [];
  const seen = new Set();
  for (const group of groups || []) {
    for (const beat of group.beats || []) {
      for (const entity of beat.entities || []) {
        const name = normalizeEntityName(entity);
        if (!name || name.length < 2 || name.length > 16) continue;
        if (nameSet.has(name) || seen.has(name)) continue;
        if (!String(text || '').includes(name)) continue;
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

/**
 * 道具持有链：逐句找「谁把某物给了谁 / 谁接过了某物」，取最后一次作为现状。
 *
 * 归属刻意保守：只在同一小句里找动作词前后最近的人名；找不到就记「未写明」，
 * 绝不猜。这样状态卡只会复述正文里真写过的交接。
 */
function propHolding(text, propNames, characters = []) {
  const names = (characters || []).map(normalizeEntityName).filter((name) => name.length >= 2);
  const rows = numberedParagraphs(text);
  const result = new Map();

  for (const prop of propNames) {
    let current = null;
    for (const { no, text: paragraph } of rows) {
      for (const sentence of splitSentences(paragraph)) {
        if (!sentence.includes(prop)) continue;
        const clauses = sentence.split(/[，,；;：:]/);
        for (let index = 0; index < clauses.length; index += 1) {
          const clause = clauses[index];
          if (!clause.includes(prop)) continue;
          const give = clause.match(GIVE_VERB_RE);
          if (give) {
            // 交出：新持有人是动作之后最近的人名。
            // 先看本小句，本小句没有再退到整句（「把帛卷递还过去。杜衡伸手来接」）。
            const scope = clause.slice(give.index + give[0].length);
            const fallback = sentence.slice(sentence.indexOf(clause) + clause.length);
            const receiver =
              nearestName(scope, names, 'forward') || nearestName(fallback, names, 'forward');
            if (receiver) {
              current = { holder: receiver, no, verb: give[0], previous: current };
            }
            continue;
          }
          const take = clause.match(TAKE_VERB_RE);
          if (take) {
            // 取得：持有人是动作之前最近的人名；本小句没有就退到整句里找。
            const scope = clause.slice(0, take.index);
            const clauseStart = sentence.indexOf(clause);
            const fallback = sentence.slice(0, clauseStart);
            const taker =
              nearestName(scope, names, 'backward') || nearestName(fallback, names, 'backward');
            if (taker) {
              current = { holder: taker, no, verb: take[0], previous: current };
            }
          }
        }
      }
    }
    if (current) result.set(prop, current);
  }
  return result;
}

/**
 * 在一小段文字里找离动作最近的人名。
 *
 * forward：动作之后最近的人名（交出后的接收者）；
 * backward：动作之前最近的人名（取得东西的人）。都限制在 12 字内，宁可不认也不乱认。
 */
function nearestName(scope, names, direction) {
  const text = String(scope || '');
  if (!text) return '';
  const hits = names
    .map((name) => ({ name, at: direction === 'forward' ? text.indexOf(name) : text.lastIndexOf(name) }))
    .filter((hit) => hit.at >= 0);
  if (!hits.length) return '';
  if (direction === 'forward') {
    const near = hits.filter((hit) => hit.at <= 12).sort((a, b) => a.at - b.at)[0];
    return near ? near.name : '';
  }
  const near = hits.filter((hit) => text.length - hit.at <= 12).sort((a, b) => b.at - a.at)[0];
  return near ? near.name : '';
}

/** 最后一次明确写到的时辰/更次。 */
function latestTimeMark(text) {
  const rows = numberedParagraphs(text);
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const match = rows[index].text.match(TIME_MARK_RE);
    if (match) return { mark: match[0], no: rows[index].no };
  }
  return null;
}

/**
 * 更早内容的梗概：按信息量挑关键句，带段号。
 *
 * 有人名、有道具、有动作、有对白的句子优先；同一句不重复挑。
 * 挑完按段号排序，保证读起来仍是时间顺序。
 */
function buildEarlierDigest(rows, { characters = [], propNames = [] } = {}) {
  const names = (characters || []).map(normalizeEntityName).filter(Boolean);
  const scored = [];
  for (const { no, text } of rows) {
    const candidates = [];
    for (const sentence of splitSentences(text)) {
      const raw = sentence.trim();
      // 跨段对白被句号切开后，碎片会以右引号或逗号开头，信息量低且读不通。
      if (/^[”」，,、]/.test(raw)) continue;
      const trimmed = raw;
      if (trimmed.length < 8) continue;
      let score = 0;
      for (const name of names) if (trimmed.includes(name)) score += 3;
      for (const prop of propNames) if (trimmed.includes(prop)) score += 2;
      DIGEST_ACTION_COUNT_RE.lastIndex = 0;
      const actions = new Set(trimmed.match(DIGEST_ACTION_COUNT_RE) || []);
      score += Math.min(4, actions.size);
      if (DIGEST_PHYSICAL_RE.test(trimmed)) score += 2;
      if (/[“「]/.test(trimmed)) score += 1;
      if (trimmed.length >= 12 && trimmed.length <= 70) score += 1;
      candidates.push({ no, text: trimmed, score });
    }
    // 一段里最多留两句：同一段常同时有「动作」和「它的后果」，
    // 只留一句就会漏掉后面最容易被否认的那一句。
    candidates.sort((a, b) => b.score - a.score);
    candidates.slice(0, 2).forEach((item, index) => {
      // 第二句要么信息量够，要么是具体的手上动作——后者最容易被后文否认，宁可多留。
      const keep =
        index === 0 ||
        item.score >= 6 ||
        (item.score >= 4 && DIGEST_PHYSICAL_RE.test(item.text));
      if (keep) scored.push(item);
    });
  }

  const picked = [];
  const seen = new Set();
  let chars = 0;
  for (const item of scored.sort((a, b) => b.score - a.score || a.no - b.no)) {
    if (picked.length >= CONTEXT_DIGEST_MAX_LINES) break;
    const key = normalizedParagraph(item.text);
    if (seen.has(key)) continue;
    const line = item.text.length > 70 ? `${item.text.slice(0, 70)}…` : item.text;
    if (chars + line.length > CONTEXT_DIGEST_CHARS) continue;
    seen.add(key);
    picked.push({ no: item.no, text: line });
    chars += line.length;
  }
  return picked.sort((a, b) => a.no - b.no);
}

/**
 * 装配写手可见的前文。
 *
 * @param {Object} params
 * @param {string} params.text 已写正文（按非空段落编号）
 * @param {string[]} [params.characters] 人物名
 * @param {string[]} [params.propNames] 道具名
 * @returns {Object|null} 没有已写正文时返回 null
 */
function buildChapterContext({ text, characters = [], propNames = [] }) {
  const rows = numberedParagraphs(text);
  if (!rows.length) return null;

  // 最近原文：从后往前取，段数与字数双控，至少留一段。
  const recent = [];
  let recentChars = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (recent.length >= CONTEXT_RECENT_PARAGRAPHS) break;
    if (recent.length && recentChars + row.text.length > CONTEXT_RECENT_CHARS) break;
    recent.unshift(row);
    recentChars += row.text.length;
  }
  const recentFrom = recent[0].no;
  const earlier = rows.filter((row) => row.no < recentFrom);

  const names = (characters || []).map(normalizeEntityName).filter((name) => name.length >= 2);
  return {
    total: rows.length,
    recentFrom,
    recentText: recent.map((row) => row.text).join('\n\n'),
    digest: buildEarlierDigest(earlier, { characters: names, propNames }),
    earlierCount: earlier.length,
    props: [...propHolding(text, propNames.slice(0, CONTEXT_STATE_PROPS), names).entries()].map(
      ([prop, state]) => ({ prop, ...state })
    ),
    time: latestTimeMark(text),
    positions: lastPositionHints(text, names),
  };
}

/**
 * 前文装配转成指令块。
 *
 * @param {Object} context buildChapterContext 的结果
 * @param {Object} [options]
 * @param {boolean} [options.includeRaw] 是否附最近原文（重写走隔离，不给原文）
 */
function contextBlock(context, { includeRaw = true } = {}) {
  if (!context) return '';
  const lines = [
    '## 前文装配（下面的段号只给你定位用，绝不要写进正文）',
  ];

  if (context.digest.length) {
    lines.push(
      `### 更早内容梗概（已写 ${context.total} 段，这里只列 ${context.digest.length} 条要点）`,
      ...context.digest.map((item) => `- 〔第${item.no}段〕${item.text}`),
      context.earlierCount > context.digest.length
        ? `- （另有 ${context.earlierCount - context.digest.length} 段未列出；需要细节时按上面的要点推断，不要重讲）`
        : ''
    );
  } else {
    lines.push('### 更早内容梗概（暂无更早内容）');
  }

  if (includeRaw) {
    lines.push('### 最近原文（必须接住，不要重抄）', context.recentText);
  }

  lines.push('### 状态卡（动笔前先核对）');
  lines.push(
    context.props.length
      ? `- 道具：${context.props
          .map(
            (item) =>
              `${item.prop}现在在${item.holder}手里（第${item.no}段「${item.verb}」）` +
              (item.previous ? `，此前由${item.previous.holder}持有（第${item.previous.no}段）` : '')
          )
          .join('；')}。`
      : '- 道具：上文没有写明任何一件道具的交接；本组要让谁拿到东西，必须写清交接动作。'
  );
  lines.push(
    context.time
      ? `- 时间：最后写到的时点是「${context.time.mark}」（第${context.time.no}段）；本组时间只能往前走，不能倒回更早的时辰。`
      : '- 时间：上文没有明确时点；本组若要交代时辰，只能写当前或更晚的时点。'
  );
  lines.push(
    context.positions && context.positions.length
      ? `- 位置：${context.positions.map(({ name, place }) => `${name}在${place}`).join('；')}。`
      : '- 位置：上文没有明确的位置线索；本组写到谁移动，要补一句看得见的移动过程。'
  );
  lines.push(
    '- 铁律：① 道具换手必须写交接动作，没写交接就仍在上一位手里；② 上面已经写过的动作不许在后文否认、改口或说成没做过；③ 没写移动的人仍在原处；④ 更早内容只承接，不重讲。'
  );
  return lines.filter((line) => line !== '').join('\n');
}

/** 重复判定只认够长的整句：短句（「陈默没动。」）可能是有意重复。 */
const MIN_REPEAT_SENTENCE_CHARS = 16;
/** 与上一组尾段相似到这个比例，就算重演了已经写过的动作。 */
const REPEAT_SIMILARITY = 0.7;
/**
 * 后一组开头的倒叙/时间倒回标志。
 *
 * 只认明确的回溯说法；「第二天」「回到办公室」这类正常顺叙与地点转移不算。
 */
const TIME_REVERSAL_RE =
  /^(?:时间(?:回到|倒回)|闪回|倒叙|镜头(?:回到|倒回)|话说|多年(?:前|以前)|几年(?:前|以前)|几天前|前一天|昨天|昨晚|上周|上个月|去年|当年|那时|彼时|小时候|[一二三四五六七八九十百两几\d]+(?:小时|天|日|周|星期|个月|年)前|回到[一二三四五六七八九十百两几\d]+(?:小时|天|日|周|星期|个月|年)前)/;

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？!?…])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/** 组内第 N 段属于哪一拍；映射不出来时退回本组第一拍。 */
function beatIdAtParagraph(group, paragraphIndex) {
  const paragraphs = splitParagraphs(group.content);
  const ranges = beatParagraphRanges(group.beats, paragraphs.length);
  const beatIndex = ranges.findIndex(([from, to]) => paragraphIndex >= from && paragraphIndex < to);
  const beat = beatIndex >= 0 ? group.beats[beatIndex] : group.beats[0];
  return beat ? beat.id : '';
}

/**
 * 拼接后检查两类连续性问题（P2）。
 *
 *   ① 后一组的前两段里，出现与前面任意一组尾段高度相似的整句——已完成的动作被重演。
 *   ② 后一组第一段以倒叙/时间倒回标志开头——回到了前一组之前的时间点。
 *
 * 只返回问题与受影响拍；重写交给现有的 rewriteMissingGroups，不在这里改正文。
 */
function detectContinuityIssues({ groups }) {
  const sorted = [...(groups || [])].sort((a, b) => a.index - b.index);
  const issues = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i];
    const paragraphs = splitParagraphs(next.content);
    if (!paragraphs.length) continue;
    const head = paragraphs.slice(0, 2);
    const earlier = sorted.slice(0, i).map((group) => ({
      index: group.index,
      paragraphs: splitParagraphs(group.content),
    }));

    let repeat = null;
    for (let p = 0; p < head.length && !repeat; p += 1) {
      for (const sentence of splitSentences(head[p])) {
        if (normalizedParagraph(sentence).length < MIN_REPEAT_SENTENCE_CHARS) continue;
        const hit = earlier.find((group) => {
          const matches = group.paragraphs.filter(
            (paragraph) => paragraphSimilarity(sentence, paragraph) >= REPEAT_SIMILARITY
          );
          // 同一句在上一组里反复出现，是环境/套话式的重复描写，不是「动作被重演」；
          // 只认在上一组尾段里只说过一次的整句。
          return matches.length === 1 && group.paragraphs.slice(-3).includes(matches[0]);
        });
        if (hit) {
          repeat = {
            group: next.index,
            beatIds: [beatIdAtParagraph(next, p)].filter(Boolean),
            kind: 'repeat',
            evidence: sentence.slice(0, 60),
            against: hit.index,
          };
          break;
        }
      }
    }
    if (repeat) issues.push(repeat);

    const opening = head[0].trim();
    if (TIME_REVERSAL_RE.test(opening)) {
      issues.push({
        group: next.index,
        beatIds: [(next.beats[0] || {}).id].filter(Boolean),
        kind: 'timeline',
        evidence: opening.slice(0, 40),
        against: sorted[i - 1].index,
      });
    }
  }
  return issues;
}

/**
 * 全章连续性检测（HP14 修复二）。
 *
 * 组边界检查只能看到「下一组开头两段」，同一组内部整场戏重演、
 * 时间倒回去都报不出来（实测第 2 章把「登记 + 接风宴 + 席散」写了两遍，
 * 旧检查返回 0 条）。这里按整章扫描，四条信号：
 *   1. 同一句对白（≥5 字）在相隔 ≥3 段的两处逐字重复；
 *   2. 非相邻段落相似度 ≥0.55（换了措辞的整段重演）；
 *   3. 同一天的场景时间标记倒退 ≥2 档且没有回溯提示（席散 → 当夜）；
 *   4. 人物/地点/动作三元组高度重合（只作警告，不阻断）。
 *
 * 阻断项交给重写；重写后仍在的，由路由拒绝交付。
 */
const CHAPTER_REPEAT_DISTANCE = 3;
const CHAPTER_QUOTE_MIN_CHARS = 5;
const CHAPTER_PARAGRAPH_MIN_CHARS = 60;
const CHAPTER_REPEAT_SIMILARITY = 0.55;
const CHAPTER_TRIPLE_MIN_CHARS = 100;
// 场景时间档位：只比较同一天内的先后，「第二日/次日」视为新的一天。
const TIME_MARKERS = [
  { re: /(清晨|清早|一早|拂晓|天亮)/, rank: 1 },
  { re: /(上午|晌午前)/, rank: 2 },
  { re: /(中午|正午|晌午)/, rank: 3 },
  { re: /(下午|午后|日头偏西|日斜)/, rank: 4 },
  { re: /(傍晚|黄昏|擦黑|日暮|天色将晚)/, rank: 5 },
  { re: /(入夜|当夜|今夜|夜里|掌灯|上灯)/, rank: 6 },
  { re: /(深夜|三更|半夜|子时)/, rank: 7 },
  { re: /(席散|散席|宴散|曲终人散)/, rank: 8 },
];
const DAY_RESET_RE = /(第二日|次日|翌日|隔日|第二天)/;
// 「天亮之前」「拂晓前」说的是尚未到来的时刻，不是场景所在的时间点，不能当时间标记。
const TIME_AHEAD_RE = /(?:清晨|清早|一早|拂晓|天亮)(?:之前|以前|前)/g;
// 夜里的时间档位（入夜起）与跨夜之后最早的两档（清晨、上午）。
const NIGHT_RANK = 6;
const DAWN_MAX_RANK = 2;
const FLASHBACK_HINT_RE =
  /(回想|想起|记忆|原来|早先|此前|先前|数日之前|前一日|前一天|昨日|昨夜|当初|当年|那时|彼时)/;
const QUOTE_RE = /“([^“”]{2,120})”/g;
const PLACE_TOKENS = [
  '屋子', '厅', '廊下', '院子', '门口', '城门', '街上', '府里', '庙里',
  '堂上', '屋里', '案前', '席上', '楼上', '桥头', '林子', '山下', '船上', '马车',
];
const ACTION_TOKENS = [
  '问', '答', '说', '道', '喊', '走', '进', '出', '坐', '站', '看', '听',
  '写', '递', '接', '拿', '放', '推', '拉', '喝', '吃', '笑', '点头', '摇头',
];

function stripQuotes(text) {
  return String(text || '').replace(/“[^“”]*”/g, '');
}

// ---- 入场顺序：已经在场的人，后文又从门外被叩门、引入或求见 ----
//
// 只认叙述里写明的事实，不做语义推断：
//   · 后文入场：某人自己叩门/进门，或被「引/带/领/放/请」进来，或在门外求见；
//   · 前文在场：某人已经进了某处、已在某处之内，或已被引入过；
//   · 中间既没有他的离场，也没有换日、转场或回溯提示。
// 身份优先用人物卡里的姓名；人物卡之外的称呼（皂衣人、老苍头）只在后文用
// 「正是方才那……」指认同一个人时才认，避免把「有人」「那人」当成同一个人。
/** 后文入场与前文在场至少隔一段：相邻两段往往是同一场入场的两步写法。 */
const ENTRY_MIN_DISTANCE = 2;
/** 人物与动作之间最多隔多少字；再远就不算同一个小句里的主谓。 */
const ACT_WINDOW_CHARS = 12;
/** 入场动作：叩门/叫门，或进门、进来、入内。 */
const ENTRY_ACT_RE =
  /(?:叩|敲|叫|喊)门|(?:叩|敲|叫|喊)[^，。；！？、]{0,4}(?:铜环|门环|门扉)(?![房吏丁卒])|(?<!传)(?<!飘)(?<!送)(?<!响)(?<!灌)进来|(?<!前)(?<!正)(?<!侧)(?<!堡)(?<!院)(?<!城)进门|进堡|入院|入内|进屋|进堂|进厅|进了门|进了堡|进了院|进了屋|进了堂|进了厅|进了城|跨进门/g;
/** 在场：已经进了某处、已在某处之内，或正站在堂上/屋里。 */
const INSIDE_ACT_RE =
  /(?:进了(?:堡|门|院|屋|堂|厅|城|门洞)|进来|入内|进门|进堡|入院|进屋|进堂|进厅|跨进门|走进门洞|跨进门洞)|在(?:堡|门|院|屋|堂|厅|城)(?:内|里|中)|在门洞中|在门洞内|在门洞里|(?:站|坐|立|守|候)在[^，。；！？、]{0,6}(?:堂上|厅里|屋里|院内|堡内|门内|案前)|走到(?:灯下|案前|门楼|厅前|阶前)/g;
/** 离场：出门、出堡、离开、回城。 */
const EXIT_ACT_RE =
  /(?:出了|走出|退出|离开|退回|跨出|出堡|出门|出城|出屋|出院|出厅|离去|告辞|回城|回郡城|回营|回驿|回去)/g;
/** 门外求见：人在门外要求进来。 */
const OUTSIDE_RE = /(?:门外|堡外|城外|院外|门口|门洞外)/;
const ARRIVAL_ACT_RE = /(?:求见|候见|叩门|敲门|叫门|喊门)/g;
/**
 * 已经获准进入或已被引入：开门放行、让人进来、被领进来都算。
 * 放行可能写在台词里（「开侧门，只放他一个进来」），所以这条按整段原文扫，
 * 不能像站位那样剥掉引号；否则会漏掉「已下令放人、后文又重新叩门」。
 */
const ADMIT_ACT_RE =
  /(?:开|打开|推开|叫开|吩咐开|命人开)[^。！？!?]{0,10}(?:门|侧门|堡门|正门|城门|角门|耳门)[^。！？!?]{0,18}?(?:放|让|请|引|带|领)[^。！？!?]{0,10}(?:进来|入内|进门|进堡|入院)|(?:放|让|请|引|带|领|送)[^。！？!?]{0,8}(?:进来|入内|进门|进堡|入院)|(?:准|允|许)[^。！？!?]{0,8}(?:进来|入内|进门)/g;
/** 带路动词：它后面的人才是被带进来/送出去的，中间隔着它的人只是带路的。 */
const LEAD_VERB_RE = /[引带领放请让命叫送等待]/;
/** 「正是方才那……」指认的是前文出现过的那个人。 */
const BACKREF_RE =
  /(?:正是|就是|还是|仍是|却是)?(?:方才|刚才|刚刚|先前|适才|此前)那(?:个|位|名)?([\u4e00-\u9fa5]{2,5})/g;
/** 回指里多抓到的动词、代词要截掉：「老苍头引他」只留「老苍头」。 */
const BACKREF_CUT_RE = /[引带领放请让命叫送等待他她它我你进出走站坐立到了来的是在已正又却便就才也都还说问道看听笑喊叩敲]/;
/** 称呼必须以身份词收尾，避免把「使者到了」整串当成一个人。 */
const ROLE_HEAD_RE = /[人使卒吏客官仆民兵将卫差役丁骑僧道医工商农士头]$/;
/** 泛指称呼不算一个具体的人。 */
const BACKREF_GENERIC = new Set([
  '有人', '那人', '这人', '某人', '何人', '众人', '一人', '两人', '几人', '旁人', '别人',
  '他人', '各人', '每人', '多人', '仆人', '下人', '家人', '主人', '夫人', '客人', '官人',
  '差人', '来人', '敌人', '友人', '故人', '古人', '今人', '常人', '能人', '强人', '穷人',
  '富人', '老人', '女人', '男人', '孩子', '里头', '外头', '前头', '上头', '下头', '后头',
  '这头', '那头', '一头', '人等', '人们', '人马', '人手', '人丁', '人口', '人心', '人声',
  '人影', '人言',
]);
/** 后文写明是另一个人时不判重复入场。 */
const OTHER_PERSON_RE = /(?:又一|另一|第二(?:个|名|位|骑|拨)|新来|另派|再派)/;
/** 衣着/甲胄代称：「一身皂衣」在后文可以被回指成「那皂衣人」。 */
const COSTUME_RE = /(?:一身|身着|穿着|披着|穿的是)([\u4e00-\u9fa5]{1,3}?(?:衣|袍|甲|衫|服|盔))/g;

/**
 * 同一个人的不同称呼。配角常没有姓名：前文写「一身皂衣」，
 * 后文写「那皂衣人」；只认完整称呼会漏掉这种回指。
 */
function identityForms(token) {
  const forms = [token];
  // 只给衣着代称去掉「人」字：「皂衣人」↔「皂衣」。
  // 「夫人」「主人」「老人」不能缩成「夫」「主」「老」，否则会到处误认。
  if (/(?:衣|袍|甲|衫|服|盔)人$/.test(token)) forms.push(token.slice(0, -1));
  return [...new Set(forms)].filter(Boolean);
}

function textHasIdentity(text, token) {
  return identityForms(token).some((form) => String(text || '').includes(form));
}

/** 身份归并键：「皂衣人」与「皂衣」视为同一个称呼。 */
function identityKey(token) {
  const value = String(token || '');
  return /(?:衣|袍|甲|衫|服|盔)人$/.test(value) ? value.slice(0, -1) : value;
}

/** 这一段里以衣着代称出现的人，例如「一身皂衣」→「皂衣人」。 */
function costumeActors(text) {
  const rows = [];
  COSTUME_RE.lastIndex = 0;
  for (const match of String(text || '').matchAll(COSTUME_RE)) {
    const costume = match[1] || '';
    if (costume) rows.push(`${costume}人`);
  }
  return rows;
}

/** 复述/追记前文（「说到杜衡进前门洞」「簿上写着他叩门」）不算新发生的入场。 */
const RECAP_ACT_RE =
  /(?:说到|说起|提起|谈到|讲起|回忆|想起|昨夜|昨晚|先前|此前|方才|簿(?:子|上|中)?(?:写|记|载)|写(?:道|着|下|的是)|往下写|逐条写|一条一条写|记(?:道|着|下|为)|上写|追记|补记)/;
/** 否定的放行：「不许放人进来」不是已经放行。 */
const ADMIT_NEGATION_RE = /(?:不许|不得|不准|禁止|不可|不能|未曾|并未|没有)/;
/** 引号范围：放行常写在人物台词里，需要区分说话人与被放行的人。 */
const ENTRY_QUOTE_RE = /“[^“”]*”/g;
const SPEAKER_RE = /([\u4e00-\u9fa5]{2,4})(?:说|道|喊|问|答|吩咐|下令|开口|冷声|低声|高声)/g;

/** 段落按小句切开：冒号也要断，避免把「司马朗说：……」算成他本人进场。 */
function splitClauses(text) {
  return String(text || '')
    .split(/[，。；！？、：:\n]/)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/** 小句连同它所在的整句：追记/复述提示常在更早的小句里（「他写道：……」）。 */
function clauseRows(text) {
  const rows = [];
  for (const sentence of String(text || '').split(/(?<=[。！？!?…])/)) {
    for (const clause of splitClauses(sentence)) rows.push({ sentence, clause });
  }
  return rows;
}

/** 取出一句话里所有动作的位置；正则带 g，每次都要重置 lastIndex。 */
function actPositions(clause, re) {
  re.lastIndex = 0;
  return [...clause.matchAll(re)].map((match) => ({ index: match.index, text: match[0] }));
}

/** 取出整段里所有肯定的放行命令，并标出说话人（如果能从引号外识别）。 */
function admissionActs(raw) {
  const acts = [];
  for (const quote of String(raw || '').matchAll(ENTRY_QUOTE_RE)) {
    const before = String(raw || '').slice(Math.max(0, quote.index - 24), quote.index);
    const speakers = [];
    SPEAKER_RE.lastIndex = 0;
    for (const match of before.matchAll(SPEAKER_RE)) speakers.push(match[1]);
    const speaker = speakers.length ? speakers[speakers.length - 1] : '';
    for (const act of actPositions(quote[0], ADMIT_ACT_RE)) {
      // 只看这个放行短语前最近的几个字：「不许开门放人进来」是否定，
      // 「开侧门，只放他一个进来」前面是肯定命令，不能被「门」字误伤。
      const lead = quote[0].slice(Math.max(0, act.index - 10), act.index);
      if (ADMIT_NEGATION_RE.test(lead)) continue;
      acts.push({ text: act.text, speaker });
    }
  }
  // 引号外的叙述性放行，例如「老苍头把人引了进来」。
  const narration = stripQuotes(raw);
  for (const act of actPositions(narration, ADMIT_ACT_RE)) {
    const lead = narration.slice(Math.max(0, act.index - 10), act.index);
    if (ADMIT_NEGATION_RE.test(lead)) continue;
    acts.push({ text: act.text, speaker: '' });
  }
  return acts;
}

/**
 * 这个动作是不是由该人物发出的：人物出现在动作之前、距离够近，
 * 且中间没有「引/带/领/放/请/让/送」这类带路动词。
 * 「老苍头引司马防进来」里老苍头只是带路的，被带进来的是司马防。
 */
function drivesAct(clause, token, actIndex) {
  let from = clause.indexOf(token);
  while (from >= 0 && from < actIndex) {
    const between = clause.slice(from + token.length, actIndex);
    if (between.length <= ACT_WINDOW_CHARS && !LEAD_VERB_RE.test(between)) return true;
    from = clause.indexOf(token, from + 1);
  }
  return false;
}

/** 「正是方才那……」指认的人：先按人物卡姓名认，再按身份称呼认。 */
function backrefActors(narration, castNames) {
  const rows = [];
  BACKREF_RE.lastIndex = 0;
  for (const match of narration.matchAll(BACKREF_RE)) {
    const raw = match[1] || '';
    const named = castNames.find((name) => raw.startsWith(name));
    if (named) {
      rows.push({ name: named, evidence: match[0] });
      continue;
    }
    const token = raw.split(BACKREF_CUT_RE)[0];
    if (token.length < 2 || !ROLE_HEAD_RE.test(token) || BACKREF_GENERIC.has(token)) continue;
    rows.push({ name: token, evidence: match[0] });
  }
  return rows;
}

/**
 * 放行命令指向谁。台词常常用「他」指代门外的来人，不能把在场的说话人、
 * 开门的老苍头都算成被放行的人；只认同时满足「本段叙述点名」和
 * 「门外/到来/衣着代称」的候选。
 */
function admissionTargets(narration, raw, castNames) {
  const acts = admissionActs(raw);
  const targets = new Map();
  if (!acts.length) return targets;
  const clauses = splitClauses(narration);
  for (const token of castNames) {
    if (!textHasIdentity(narration, token)) continue;
    const looksLikeNewcomer = clauses.some(
      (clause) =>
        textHasIdentity(clause, token) &&
        (OUTSIDE_RE.test(clause) ||
          actPositions(clause, ARRIVAL_ACT_RE).length > 0 ||
          costumeActors(clause).length > 0 ||
          /(?:来了|到了|赶到|下马|一骑|来人|马背上)/.test(clause))
    );
    if (!looksLikeNewcomer) continue;
    const act = acts.find(
      (item) => !item.speaker || identityKey(item.speaker) !== identityKey(token)
    );
    if (act) targets.set(token, act.text);
  }
  return targets;
}

/** 这一段里被写成「入场/获准进入」的身份。raw 用于读台词里的放行命令。 */
function entryActors(narration, castNames, raw = narration) {
  const found = new Map();
  const rows = clauseRows(narration);
  let lastNamed = '';
  for (const { sentence, clause } of rows) {
    // 「说到杜衡进前门洞」「簿上写着他叩门」是在复述或追记，不是此刻又进了一次。
    if (RECAP_ACT_RE.test(sentence)) continue;
    const acts = actPositions(clause, ENTRY_ACT_RE).filter((act) => {
      const lead = clause.slice(Math.max(0, act.index - 6), act.index);
      return !/(?:没|没有|未|未曾|不曾|尚未|还没|并非)$/.test(lead);
    });
    const completedPresence = /(?:已经|早已|业已)[^，。；！？]{0,8}(?:站|坐|立|候)在[^，。；！？]{0,8}(?:门洞|门内|堡内|院中|堂上)/.test(
      clause
    );
    const arrivals = actPositions(clause, ARRIVAL_ACT_RE);
    const outsideAt = clause.search(OUTSIDE_RE);
    const actedNames = [];
    for (const token of castNames) {
      if (found.has(token)) continue;
      let pronounSubject = false;
      // 同句已点名别人时，「他进堡」不能猜成前一个名字；
      // 只承接前一句唯一点名的人，且小句以「他」起头，避免把「看见他进来」
      // 误算成观察者本人入场。
      if (!textHasIdentity(clause, token)) {
        if (
          lastNamed !== token ||
          !/^(?:随后|随即|这时|那时|便|就|又|却|但|但是|而|等)?(?:他|其|此人)/.test(clause)
        ) {
          continue;
        }
        pronounSubject = true;
      }
      const entered = !completedPresence && acts.some(
        (act) => pronounSubject || drivesAct(clause, token, act.index)
      );
      if (entered) actedNames.push(token);
      const askedIn =
        outsideAt >= 0 &&
        arrivals.some(
          (act) => act.index > outsideAt && (pronounSubject || drivesAct(clause, token, act.index))
        );
      if (entered || askedIn) found.set(token, clause);
    }
    // 只按当前小句之前出现的人名更新主语；「司马防进堡……落在司马朗脸上」
    // 不能让句末的司马朗抢走下一小句的「他」。
    const namesBefore = actedNames.length
      ? actedNames
      : castNames.filter(
          (name) => textHasIdentity(clause, name) && clause.indexOf(name) >= 0
        );
    if (namesBefore.length === 1) lastNamed = namesBefore[0];
  }
  // 放行命令可能只出现在台词里，且用「他」指代；只把符合「门外来人」
  // 特征的候选算成被放行的人。
  for (const [name, evidence] of admissionTargets(narration, raw, castNames)) {
    if (!found.has(name)) found.set(name, evidence);
  }
  // 「正是方才那……」指认的人：这一段只要写了入场动作，就算他在入场。
  const hasAct = rows.some(
    ({ sentence }) =>
      !RECAP_ACT_RE.test(sentence) &&
      (actPositions(sentence, ENTRY_ACT_RE).length ||
        actPositions(sentence, ARRIVAL_ACT_RE).length)
  );
  if (hasAct) {
    for (const actor of backrefActors(narration, castNames)) {
      if (!found.has(actor.name)) found.set(actor.name, actor.evidence);
    }
  }
  return [...found.entries()].map(([name, evidence]) => ({ name, evidence }));
}

/** 这一段里，某个身份是否已被写成「在场/已获准进入」。 */
function hasInsideEvidence(narration, token, raw = narration, allNames = [token]) {
  const inside = clauseRows(narration).some(({ sentence, clause }) => {
    if (RECAP_ACT_RE.test(sentence)) return false;
    // 「杜衡的声音传进来」只表示声音到达，不表示人已经进场。
    if (/(?:声音|话音|话声|人声|回话|通报)/.test(clause) && /传进来|进来|传入/.test(clause)) {
      return false;
    }
    const acts = actPositions(clause, INSIDE_ACT_RE);
    if (!acts.length) return false;
    if (textHasIdentity(clause, token)) {
      return acts.some((act) => drivesAct(clause, token, act.index));
    }
    // 同一句先点名、后续小句省略主语：「司马防翻身下马……径直走到灯下」
    // 仍是他到场；但同句有两个人名时不猜省略的是谁。
    const sentenceNames = allNames.filter((name) => textHasIdentity(sentence, name));
    return (
      sentenceNames.length === 1 &&
      identityKey(sentenceNames[0]) === identityKey(token) &&
      /^(?:他|径直|随即|随后|便|就|又|已经)/.test(clause)
    );
  });
  if (inside) return true;
  // 「开侧门，只放他一个进来」之后人未必已经走到案前，但已经获准进入；
  // 后文若无离场或转场又重新叩门，同样是入场顺序矛盾。
  return admissionTargets(narration, raw, [token]).has(token);
}

/** 这一段里，某个身份是否被写成「离场」。 */
function hasExitEvidence(narration, token) {
  return splitClauses(narration).some(
    (clause) =>
      textHasIdentity(clause, token) &&
      actPositions(clause, EXIT_ACT_RE).some((act) => drivesAct(clause, token, act.index))
  );
}

// ---- 道具递接：已经递出/被别人收走的东西，不能无交接又回到原持有人手里 ----
const PROP_RULES = [
  { key: '符传', re: /符传|把符|这符|那符|符角|符背|符面/g },
  { key: '木牍', re: /木牍|木片|竹简/g, asFuZhuan: true },
  { key: '帛卷', re: /帛卷|绢帛|一卷帛|那片绢|这片绢|那帛|这帛|绢符传|接过帛|卷回帛|把帛|把绢|取.*绢/g, asFuZhuan: true },
  { key: '荐书', re: /荐书/g },
  { key: '名帖', re: /名帖|名刺|帖子/g },
  { key: '文书', re: /文书|书信|信件/g },
  { key: '木匣', re: /木匣|匣子/g },
  { key: '夜哨簿', re: /夜哨簿|哨簿|簿子/g },
  { key: '抄录简牍', re: /抄录的简牍|抄录简牍|誊录的简牍|符传抄件|简卷/g },
];
const PROP_GIVE_RE =
  /(?:递还|递回|还回去|还了回去|还给|交还|交给|递给|递上|呈上|交与|送还|递过去|递过来|递出去|递了过去|递了过来|递了出去|往[^，。；！？]{0,8}怀里一塞|塞回[^，。；！？]{0,6}手里|塞了过去)/g;
const PROP_TAKE_RE =
  /(?:接过|接住|接在手里|接了过去|接到手|来接|收回|收好|收起|取回|拿回|拾起|捡起|拿起|拿起来|拿过|取出|摸出|掏出|夺过|揣进|塞进|收入怀中|摊在膝头|摊在膝上|摊在面前)/g;
const PROP_CONTROL_RE =
  /(?:合上|展开|打开|卷起|翻到|翻看|翻开|翻面|翻过来|翻过去|翻了个面|按了按|摩挲|指腹|点在|捏到|捏住|攥住|握着|掂了掂|往袖里收|袖中收|收了收|凑近看|凑近细看|就着灯看|就着光看|转了个方向)/g;
// 明确的随身携带状态。只在已有交接记录时用来发现无交接换手。
const PROP_CARRY_RE =
  /(?:抱在怀里|抱在胸前|搂在怀里|夹在腋下|夹在臂下|托在手里|捧在手里|攥在手里|握在手里|拿在手里|提在手里|怀里抱着|胸前抱着|腋下夹着|手中捧着|手里拿着)/g;
// 「从匣中取出一卷帛」若本小句没写取出的是什么，不能把匣子当成被取出的道具。
const PROP_RETRIEVE_RE = /(?:取出|摸出|掏出|拾起|捡起|拿起|拿起来|拿过)/;
// 明确的再次接收/取回可以闭合上一次交接；单纯「取出/拿过」若没有递交对象，
// 仍可能是原主无交接把东西变了回来。
const PROP_EXPLICIT_RECEIVE_RE = /(?:接过|接住|接在手里|接了过去|接到手|来接|收回|取回|拿回)/;

/** 一句话里提到的道具；本章有符传时，「帛卷/绢帛」视为符传的载体。 */
function propMentions(text, scrollAsFuZhuan) {
  const rows = [];
  for (const rule of PROP_RULES) {
    if (rule.asFuZhuan && !scrollAsFuZhuan) continue;
    rule.re.lastIndex = 0;
    for (const match of String(text || '').matchAll(rule.re)) {
      rows.push({
        key: rule.asFuZhuan && scrollAsFuZhuan ? '符传' : rule.key,
        asFuZhuan: Boolean(rule.asFuZhuan),
        index: match.index,
        text: match[0],
      });
    }
  }
  return rows;
}

/** 最近的人名：用于「A把符传递出，又低头翻」这类省略主语的小句。 */
function nearestNameBefore(clause, names, position) {
  let best = '';
  let bestIndex = -1;
  for (const name of names) {
    const index = clause.lastIndexOf(name, Math.max(0, position));
    if (index > bestIndex) {
      best = name;
      bestIndex = index;
    }
  }
  if (best) return best;
  // 配角可能只在大纲里叫「叔父/族人」，正文却临时起了名字（如司马通）。
  // 只认「司马通把符传……」这种紧贴把字的明确主语，不猜「他」指谁。
  const candidates = [...clause.slice(0, position).matchAll(/([\u4e00-\u9fa5]{2,3})(?=把)/g)];
  const last = candidates[candidates.length - 1];
  if (!last) return '';
  const candidate = last[1];
  if (
    /(?:自己|对方|此人|那人|这人|众人|族人|家人|仆人|来人|有人|一把|同一|这把|那把|最后|随后|随即|然后|接着|当下|此时|此刻|方才|刚才|终于|慢慢|轻轻|随手|顺手|重新|再次|又把|再把|右手|左手|双手|反手|亲手)$/.test(candidate)
  ) {
    return '';
  }
  return candidate;
}

/** 「翻到记符传的那一页」「符传的样子」说的是记录，不是手里那件实物。 */
function isRecordReference(clause, prop) {
  return new RegExp(
    `(?:记|写|画|描|抄|提到|说起).{0,8}${prop}|${prop}.{0,8}(?:那一行|这一行|二字|两个字|的样子|印样|轮廓|呢|吗)`
  ).test(clause);
}

/**
 * 扫描道具持有关系。只认明确写了人名与「把/将」的动作，不猜「他」指谁，
 * 因此会漏掉一部分省略主语的矛盾，但不容易把正常的共同翻看误判成冲突。
 */
function findPropHandoffIssues({ paragraphs, narrations, castNames, beatOf }) {
  const issues = [];
  const scrollAsFuZhuan = paragraphs.some((paragraph) => /符传|把符|这符|那符|符角|符背|符面/.test(paragraph));
  const states = new Map();
  const reported = new Set();

  for (let j = 0; j < narrations.length; j += 1) {
    const narration = narrations[j];
    if (!narration) continue;
    // 同一段里后一句常省略主语（「司马防……他把簿子拿起来」），
    // 所以最近出现的人名要跨句保留；换段后不猜「他」是谁。
    let lastActor = '';
    const sentences = narration.split(/(?<=[。！？!?…])/);
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
      const sentence = sentences[sentenceIndex];
      const previousSentence = sentences[sentenceIndex - 1] || '';
      const previousNames = castNames.filter((name) => previousSentence.includes(name));
      // 只给「他把符传递回去」这类明确的递交句补主语；翻看、收起等动作
      // 仍不跨句猜，避免把同段另一人的动作误接到上一句唯一的人名上。
      const pronounGiveActor = /^\s*[他她]/.test(sentence) && previousNames.length === 1
        ? previousNames[0]
        : '';
      const hasPriorFuZhuanTransfer = [...states.values()].some(
        (state) => state.giveIndex >= 0 || state.transferIndex >= 0
      );
      const sentenceProps = propMentions(sentence, scrollAsFuZhuan);
      if (
        scrollAsFuZhuan &&
        /把(?:那|这)?卷帛/.test(sentence) &&
        !sentenceProps.some((prop) => prop.asFuZhuan)
      ) {
        sentenceProps.push({ key: '符传', asFuZhuan: true, text: '那卷帛' });
      }
      if (!sentenceProps.length) continue;

      for (const clause of splitClauses(sentence)) {
        // 「那卷刚递出来又收回去的符传」是在复述上文，不是本段又发生了一次交接。
        // 若把「收回」当成当前动作，会错误清空上一次交接的接收人。
        if (/(?:刚|方才|刚才|先前|此前)[^，。；！？]{0,16}(?:递出|递过|收回|接过|取出)/.test(clause)) {
          continue;
        }
        const names = castNames.filter((name) => clause.includes(name));
        const localProps = propMentions(clause, scrollAsFuZhuan).filter(
          (prop) =>
            !(
              prop.key === '木匣' &&
              PROP_RETRIEVE_RE.test(clause) &&
              /匣|盒|囊/.test(clause)
            )
        );
        // 「他把那卷帛递回去」是明确的把字递交句；单独出现的「那卷帛」
        // 可能只是被看见，不能因此把围观者当成持有者。
        if (
          scrollAsFuZhuan &&
          /把(?:那|这)?卷帛/.test(clause) &&
          !localProps.some((prop) => prop.asFuZhuan)
        ) {
          localProps.push({ key: '符传', asFuZhuan: true, text: '那卷帛' });
        }
        const give = actPositions(clause, PROP_GIVE_RE)[0];
        const negatedGive =
          give && /(?:没|没有|未|未曾|不曾|并未|并不)[^，。；！？]{0,6}(?:递还|递回|还给|交还|交给|递给|呈上)/.test(clause);
        const take = actPositions(clause, PROP_TAKE_RE)[0];
        // 「把帛放回木牍里」是装入容器，不是把符传递还给对方。
        const containerPack = /(?:放回|装回|收进|纳入)[^，。；！？]{0,10}(?:木牍|匣|套|囊|封套)/.test(clause);
        const carry = actPositions(clause, PROP_CARRY_RE)[0];
        const control = actPositions(clause, PROP_CONTROL_RE)[0];
        const negatedControl =
          control && /(?:没有|没|未|并未|未曾|不曾)[^，。；！？]{0,8}(?:展开|合上|翻开|翻看|卷起)/.test(clause);
        const attemptedReceiveOnly =
          take && /(?:伸手来接|伸手去接|正要接|作势要接)/.test(clause) &&
          !/(?:接过|接住|接到手)/.test(clause);
        // 「把话递回来」「递了个眼神」不是递交道具，即使前半句提到符传，
        // 也不能把这句话并入实物交接状态。
        if (
          /(?:话|话语|回话|口信|消息|一句|眼神|目光|笑意|好意)[^，。；！？]{0,10}(?:递|送|抛|扔|接)/.test(
            clause
          )
        ) {
          continue;
        }
        // 「取出符传，递过来」先取后给，当前小句的主状态变化是递出；
        // 否则取出会把刚清空的交接状态又覆盖成正常持有。
        const primaryKind =
          negatedControl || attemptedReceiveOnly
            ? ''
            : take && !attemptedReceiveOnly && (!give || take.index >= give.index || /接在手里|接过|接住|接到手/.test(clause))
            ? 'take'
            : give && !negatedGive && !containerPack && (!take || give.index >= take.index)
            ? 'give'
            : take
              ? 'take'
              : carry
                ? 'carry'
                : control
                  ? 'control'
                  : '';
        const event =
          primaryKind === 'give'
            ? give
            : primaryKind === 'take'
              ? take
              : primaryKind === 'carry'
                ? carry
                : control;
        const giveActive = primaryKind === 'give';
        const takeActive = primaryKind === 'take';
        // 只把动作之前出现的人名当主语；「交回司马朗手里」的司马朗是接收人。
        const subject = event ? nearestNameBefore(clause, names, event.index) : '';
        if (subject) {
          lastActor = subject;
        } else if (!event && names.length === 1) {
          // 前一小句先点名、后一小句才出现动作（「司马朗把帛卷好，递还给他」）。
          lastActor = names[0];
        }
        if (!event) continue;

        const receivingName = names.find((name) =>
          new RegExp(`${name}[^。！？]{0,16}(?:接过|接了|接住|接到手)`).test(narration)
        );
        const priorHolder = sentenceProps
          .map((prop) => states.get(prop.asFuZhuan ? '符传' : prop.key))
          .map((state) => state && state.holder)
          .find(Boolean) || '';
        const pronounHolder = giveActive && /^\s*他/.test(clause)
          ? (receivingName && priorHolder === receivingName ? '' : priorHolder)
          : '';
        const actor =
          subject || lastActor || pronounHolder ||
          (giveActive && hasPriorFuZhuanTransfer ? pronounGiveActor : '');
        if (!actor) continue;
        // 道具在上一小句、本小句省略（「接过帛，收起」）时沿用整句的道具；
        // 「把帛卷合上」这种明确控制则必须在本小句里出现道具。
        const inherited = !localProps.length && (takeActive || giveActive);
        // 只继承符传/木牍这类当前核验物；句中同时出现的匣子、簿子
        // 往往是放置位置，不是「接过」的宾语。
        const inheritedProps = inherited
          ? sentenceProps.filter((prop) => !['木匣', '文书', '夜哨簿'].includes(prop.key))
          : [];
        const props = localProps.length
          ? localProps
          : inheritedProps.length
            ? inheritedProps
            : inherited
              ? sentenceProps
              : [];
        // 同一句明确在写哨簿时，「木牍」是簿册载体，不是杜衡的符传。
        // 不能把第 1 段老苍头递哨簿与第 9 段杜衡递帛符传连成一条链。
        const ledgerParagraph = /夜哨簿|哨簿|簿子/.test(paragraphs[j]);
        const recentLedger = paragraphs.slice(Math.max(0, j - 2), j).some((row) =>
          /夜哨簿|哨簿|簿子/.test(row));
        const filteredProps = props.filter((prop) => {
          if (prop.key === '夜哨簿') return ledgerParagraph;
          // 哨簿在本段出现时，木牍通常是簿册载体；但明确写到帛、绢符传，
          // 或「从袖中取出那片绢」时，仍要走符传持有链。
          if (
            (ledgerParagraph || (recentLedger && /木牍/.test(clause))) &&
            prop.asFuZhuan &&
            /木牍|木片|竹简/.test(prop.text || '') &&
            !/符传|帛|绢/.test(clause)
          ) {
            return false;
          }
          // 父亲归来后，司马朗从门吏/老苍头处另取夜哨簿再呈递，是独立的
          // 簿册交接；不能沿杜衡已退还的帛卷符传链误报“重复递还”。
          if (
            prop.asFuZhuan &&
            /木牍|夜哨簿|哨簿|簿子/.test(clause) &&
            /从(?:门吏|老苍头|家丁|部曲)手里取过|从(?:门吏|老苍头|家丁|部曲)手中接过/.test(paragraphs[j]) &&
            /双手递上|递给司马防|递与司马防/.test(clause)
          ) {
            return false;
          }
          return true;
        });
        if (!filteredProps.length) continue;

        for (const prop of filteredProps) {
          if (isRecordReference(clause, prop.key)) continue;
          // 「翻到符传那几行」「指着符传那一条」发生在夜哨簿里，
          // 不是把已经退还的符传又拿出来翻看。
          if (
            prop.key === '符传' &&
            /(?:翻到|翻至|读到|念到|写到|记到|指着|点到)[^，。；！？]{0,10}符传[^，。；！？]{0,8}(?:那几行|这几行|那一行|这一行|那一栏|这一栏|那一页|这一页|那一段|这一段|那段|这条|记录)/.test(
              clause
            )
          ) {
            continue;
          }
          if (
            prop.key === '符传' &&
            /木牍/.test(clause) &&
            /(?:一页一页翻|翻到最末一行|麻绳解开|把木牍往怀里一收)/.test(narration) &&
            !/符传|杜衡/.test(narration)
          ) {
            continue;
          }
          // 「符传／木牍／竹简」可能在同一段交替出现，必须共享同一持有状态；
          // 否则前文递出的是符传，后文验看竹简就像换了一件东西。
          const stateKey = prop.asFuZhuan ? '符传' : prop.key;
          const state = states.get(stateKey) || {
            holder: '',
            awayFrom: '',
            giveIndex: -1,
            transferIndex: -1,
            pendingReceive: false,
            shared: false,
          };
          // 后文使者、另一份文书明确带来新的一件时，不能沿用上一位来客的交接链。
          const recentScene = paragraphs.slice(Math.max(0, j - 3), j + 1).join('\n');
          // 有些稿件先写使者取出符传，下一句/下一段才说明「这是另领的一件」。
          // 只看后续紧邻的明确独立声明，不凭「新使者」身份直接放行。
          const followingNewItem = paragraphs.slice(j, j + 2).join('\n');
          const sealedTubeDocument =
            /(?:封了漆的竹筒|封口完整|拆开[^。；！？]{0,12}竹筒|从竹筒[^。；！？]{0,10}(?:取出|抽出)|从腰间印囊里取出|奉司空令[^。]{0,50}(?:帛|文书))/.test(
              paragraphs[j]
            );
          const otherDocument =
            /(?:另一|另一份|另一枚|新的一)[^。；！？]{0,16}(?:符传|帛书|文书)/.test(clause) ||
            // 「那是他出府时另领的一卷，与昨夜杜衡所持并非同一件」是作者
            // 明确切开新旧两件道具；不能因同段出现「符传」就沿旧链误报。
            /(?:另领|另带|另取)[^。；！？]{0,16}(?:一卷|一枚|一份|一件|符传|文书)/.test(followingNewItem) ||
            /与[^。；！？]{0,24}(?:所持|那枚|那卷|那件)[^。；！？]{0,12}(?:并非同一件|不是同一件|并非一物)/.test(followingNewItem) ||
            // 「这一卷是帛的，比昨夜杜衡那一卷窄些」同样是把新旧两件摆在一起比，
            // 明写两件不一样，不能因为都叫符传就沿用上一位的交接链。
            /(?:比|与|和)[^。；！？]{0,16}(?:昨夜|先前|方才|杜衡|那人)[^。；！？]{0,12}(?:那一卷|那卷|那一枚|那件)[^。；！？]{0,16}(?:窄|宽|短|长|薄|厚|不同|不一样|并非)/.test(followingNewItem) ||
            (/司空府使者|另一位使者|门外一人[^。]{0,30}递符传/.test(recentScene) &&
              !recentScene.includes('杜衡') &&
              /符传|帛书|书信/.test(clause)) ||
            // 新使者在前一段刚取出并递上的帛传，是另一件新道具。
            (() => {
              const previous = paragraphs[j - 1] || '';
              return /(?:来人|使者)[^。！？]{0,80}(?:取出|递上|呈上)[^。！？]{0,24}(?:帛传|帛书|文书)/.test(previous) &&
                /那卷帛传|那卷帛书|帛传/.test(clause);
            })() ||
            // 旧符传已退还后，真使者的新文书在同一段由专人送到并转呈。
            // 必须有「新到 + 封泥/漆封」证据，不能把旧物再次取出当成新件。
            /(?:又起了马蹄|另一队|真使者|使者[^。]{0,30}(?:到|送达)|封泥完好|封了漆|漆匣|漆封的木匣|赵俨|西曹掾)/.test(
              recentScene
            ) &&
            /(?:托着|呈上|递上|转呈|接过|取出|展开|掰开|翻开|拆开)/.test(clause) &&
            /(?:封泥|漆|绢书|帛书|司空手书|匣中|文书|木牍)/.test(recentScene);
          const startsNewFuZhuan =
            stateKey === '符传' && j > state.giveIndex &&
            (sealedTubeDocument || otherDocument);
          if (startsNewFuZhuan) {
            state.holder = actor;
            state.awayFrom = '';
            state.giveIndex = -1;
            state.transferIndex = j;
            state.pendingReceive = false;
            // 本句已是新文书的接收/阅读动作，不再用旧符传的 giveIndex
            // 对随后「卷起、收起」等动作做跨物校验。
            continue;
          }
          const key = `${stateKey}|${actor}`;

          if (giveActive && !takeActive) {
            state.shared = /(?:摊在|铺在|放在|摆在)[^，。；！？]{0,8}(?:石阶|案|桌|石墩|地)/.test(clause);
            // 上一次递出后，东西已归对方；原主没有重新接过，不能在下一段
            // 又把同一件道具递一次。同一段里的连续动作不拆成两次交接。
            const explicitReturnReceive = /(?:递回去|递了回去|递回|递还|送还|交还)/.test(clause) &&
              /(?:伸手)?接过|接住|接到手/.test(narration);
            const explicitNamedRecipient = names.some(
              (name) => name !== actor && clause.indexOf(name) > event.index
            );
            const actorRecentlyControlled = paragraphs
              .slice(Math.max(0, j - 6), j)
              .some((row) => row.includes(actor) && /夜哨簿|哨簿|簿子/.test(row) &&
                /取回|翻开|指着|放在|合上|写下|写/.test(row));
            const duplicateGive =
              !explicitReturnReceive &&
              !(explicitNamedRecipient && actorRecentlyControlled) &&
              state.giveIndex >= 0 &&
              j !== state.transferIndex &&
              (state.holder ? state.holder !== actor : state.awayFrom === actor);
            if (duplicateGive && !reported.has(key)) {
              issues.push({
                kind: 'prop_handoff',
                scope: 'chapter',
                beatIds: [beatOf(state.giveIndex), beatOf(j)].filter(Boolean),
                evidence: clause.trim().slice(0, 40),
                against: state.giveIndex,
                paragraph: j,
                prop: prop.key,
                name: actor,
                blocking: true,
              });
              reported.add(key);
              continue;
            }
            const recipient = names
              .filter((name) => name !== actor && clause.indexOf(name) > event.index)
              .sort((a, b) => clause.indexOf(a) - clause.indexOf(b))[0];
            state.holder = recipient || '';
            state.awayFrom = actor;
            state.giveIndex = j;
            state.transferIndex = j;
            // 「递过来」常不在同一句写接收人；下一段由对手正式接过/验看即可闭合。
            state.pendingReceive = !recipient && /递过来|递过去|递回去|递回|递还|还给|交还|递上|呈上/.test(clause);
            // 「把簿子递回给老苍头」已明确接收人，不能因为下一句没再写
            // 「老苍头接过」就把道具视为仍在原主手里。
            if (recipient) state.pendingReceive = false;
          } else if (take) {
            const knownRecipient = state.pendingReceive && state.awayFrom !== actor;
            // 接收人接过、收好或取出都正常；但上一次已经明确递出后，
            // 原主或另一个不是接收人的人再「取出/拿过」，同样是无交接回流。
            const returnedInSameNarration = /(?:递回去|递了回去|递回|递还|送还|交还)/.test(narration) &&
              /(?:伸手)?(?:接过|接了|接住|接到手)/.test(clause);
            const conflict =
              !returnedInSameNarration &&
              !(stateKey === '夜哨簿' && paragraphs.slice(Math.max(0, j - 4), j).some((row) =>
                row.includes(actor) && /(?:取回|接过|拿回)[^。！？]{0,12}夜哨簿|(?:取回|接过|拿回)[^。！？]{0,12}簿子/.test(row)
              )) &&
              !knownRecipient &&
              !state.shared &&
              state.giveIndex >= 0 &&
              j !== state.transferIndex &&
              (state.holder ? state.holder !== actor : state.awayFrom === actor) &&
              !(PROP_EXPLICIT_RECEIVE_RE.test(clause) && state.holder === actor) &&
              !/(?:取回|拿回|收回手中|收回手里)/.test(clause) &&
              !(PROP_RETRIEVE_RE.test(clause) && state.holder === actor);
            if (conflict && !reported.has(key)) {
              issues.push({
                kind: 'prop_handoff',
                scope: 'chapter',
                beatIds: [beatOf(state.giveIndex), beatOf(j)].filter(Boolean),
                evidence: clause.trim().slice(0, 40),
                against: state.giveIndex,
                paragraph: j,
                prop: prop.key,
                name: actor,
                blocking: true,
              });
              reported.add(key);
              if (/(?:摊在|铺在|放在|摆在)[^。！？]{0,12}(?:石阶|案|桌|石墩|地)/.test(narration)) {
                state.shared = true;
              }
              continue;
            }
            // 原持有人自己取回，才算交接闭环；接收人把东西收好后，
            // 原持有人再次无交接翻看仍然是矛盾。
            const returnedToSender = state.awayFrom === actor;
            // 同一句常写成「司马朗递还，杜衡接过」。主动作取「接过」时，
            // 也要把刚刚的递出人记为原持有人，否则下一段原主再翻会漏检。
            const receivedFromOther = !returnedToSender && (
              (give && names.some((name) => name !== actor && clause.indexOf(name) < give.index)) ||
              (state.holder && state.holder !== actor && state.giveIndex >= 0)
            );
            if (receivedFromOther) {
              const giver = give
                ? names
                  .filter((name) => name !== actor && clause.indexOf(name) < give.index)
                  .sort((a, b) => clause.lastIndexOf(b) - clause.lastIndexOf(a))[0]
                : state.holder;
              state.holder = actor;
              state.awayFrom = giver || '';
              state.giveIndex = j;
              state.transferIndex = j;
            } else {
              state.holder = actor;
              state.awayFrom = '';
              state.transferIndex = j;
            }
            state.pendingReceive = false;
            if (/(?:摊在|铺在|放在|摆在)[^。！？]{0,12}(?:石阶|案|桌|石墩|地)/.test(narration)) {
              state.shared = true;
            }
            if (returnedToSender) state.giveIndex = -1;
          } else if (control || carry) {
            // 没发生过明确交接时，不根据「谁在翻」推断道具属于谁；
            // 多人共看一件文书是正常动作，不能据此判矛盾。
            const knownRecipient = state.pendingReceive && state.awayFrom !== actor;
            // 明确「接过/收好」已经建立持有人后，另一人又把同一道具
            // 抱在怀里、夹在腋下，也属于无交接换手；普通翻看不适用这条。
            const hasHoldChain =
              state.giveIndex >= 0 || (Boolean(carry) && Boolean(state.holder) && state.transferIndex >= 0);
            // 同一场验看尚未归还时，「合上，仍捏在自己手里」是继续持有，
            // 不是归还后又无交接取回。
            const retainedWithoutReturn =
              /(?:仍捏在自己手里|仍拿在自己手里|仍握在自己手里|仍在自己手里|没有递还|未曾递还|没有归还|未归还|没有马上还|没有立刻还|并不急着还|暂未归还)/.test(
                narration
              );
            const receivedInSameParagraph = /(?:接过|接住|接到手)[^。！？]{0,24}(?:收进|收入|塞进|放进|拢进|收好)/.test(narration) ||
              /(?:递回去|递了回去|递还|交还)[^。！？]{0,40}(?:接过|接住|接到手)/.test(narration);
            const retainedSameChain = /(?:把|将)[^。！？]{0,16}(?:合上|合起|压在案上|放在案上|搁在案上)/.test(clause) &&
              paragraphs.slice(Math.max(0, j - 3), j).some((row) =>
                row.includes(actor) && /(?:接过|呈上|双手呈上|递给他|翻得|翻开|就着[^。！？]{0,8}(?:灯|天光)|看[^。！？]{0,8}(?:簿|页))/.test(row));
            const conflict =
              !retainedSameChain &&
              !receivedInSameParagraph &&
              !knownRecipient &&
              !state.shared &&
              !retainedWithoutReturn &&
              hasHoldChain &&
              (state.holder ? state.holder !== actor : state.awayFrom === actor);
            if (conflict && j !== state.transferIndex && !reported.has(key)) {
              const against = state.giveIndex >= 0 ? state.giveIndex : state.transferIndex;
              issues.push({
                kind: 'prop_handoff',
                scope: 'chapter',
                beatIds: [beatOf(against), beatOf(j)].filter(Boolean),
                evidence: clause.trim().slice(0, 40),
                against: against >= 0 ? against : Math.max(0, j - 1),
                paragraph: j,
                prop: prop.key,
                name: actor,
                blocking: true,
              });
              reported.add(key);
            } else if (!conflict) {
              state.holder = actor;
              state.awayFrom = '';
              state.pendingReceive = false;
            }
          }
          states.set(stateKey, state);
        }
      }
    }
  }
  // 独立检查簿册「收起后又回案」。不依赖省略主语的动作解析，
  // 只认明确的收藏段、同一人的再次摊开，以及中间明确取回/递接的闭环。
  let storedLedger = null;
  for (let j = 0; j < paragraphs.length; j += 1) {
    const paragraph = paragraphs[j];
    const store = paragraph.match(
      /([\u4e00-\u9fa5]{2,4})[^。！？]{0,30}(?:夜哨簿|哨簿|簿子)[^。！？]{0,30}(?:收回袖中|收入袖中|收进袖中|揣入袖中|纳入袖中|收入怀中|揣进怀里)/
    );
    if (store) {
      storedLedger = { actor: store[1], paragraph: j };
      continue;
    }
    if (!storedLedger || j <= storedLedger.paragraph) continue;
    if (/(?:取出|拿出|取回|拿回|接过|递出|递给|递还|交给)/.test(paragraph)) {
      storedLedger = null;
      continue;
    }
    const reopened = paragraph.match(
      /([\u4e00-\u9fa5]{2,4})[^。！？]{0,24}(?:夜哨簿|哨簿|簿子)[^。！？]{0,12}(?:摊开|铺开|展开|放回案上|摆在案上)/
    );
    if (reopened && (!storedLedger.actor || reopened[1] === storedLedger.actor || paragraph.includes(storedLedger.actor))) {
      issues.push({
        kind: 'prop_handoff',
        scope: 'chapter',
        beatIds: [beatOf(storedLedger.paragraph), beatOf(j)].filter(Boolean),
        evidence: reopened[0].trim().slice(0, 40),
        against: storedLedger.paragraph,
        paragraph: j,
        prop: '夜哨簿',
        name: storedLedger.actor,
        blocking: true,
      });
      storedLedger = null;
    }
  }
  // 上一段已明确仍捏在手中，下一次又从怀里摸出时，至少要先写收起或递还。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,40}从怀里摸出|杜衡[^。！？]{0,32}(?:又|再次)从(?:袖中|怀里)取出/.test(paragraphs[j])) continue;
    const recentRows = paragraphs.slice(Math.max(0, j - 6), j);
    const holdOffset = recentRows.map((row) =>
      /杜衡接过符传，仍捏在手里|杜衡[^。！？]{0,20}(?:仍|还)捏着(?:符传|纸卷|帛卷)/.test(row)).lastIndexOf(true);
    if (holdOffset < 0) continue;
    const holdRow = recentRows[holdOffset];
    const holdMatch = holdRow.match(/杜衡接过符传，仍捏在手里|杜衡[^。！？]{0,20}(?:仍|还)捏着(?:符传|纸卷|帛卷)/);
    const afterHold = [
      holdRow.slice((holdMatch?.index || 0) + (holdMatch?.[0].length || 0)),
      ...recentRows.slice(holdOffset + 1),
    ].join('\n');
    if (/杜衡[^。！？]{0,24}(?:收进|收入|揣回|塞回)[^。！？]{0,12}(?:袖|怀)|随后[^。！？]{0,20}把符传递还|又把符传递还/.test(afterHold)) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40), paragraph: j, prop: '符传', name: '杜衡', blocking: true,
    });
  }
  // 同一段验传尚未结束、司马朗也未归还时，杜衡不能再次展开或从袖中取出同一卷符传。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,36}(?:把手里那卷符传又展了一寸|又把符传展开|从袖中取出[^。！？]{0,12}递过来)|符传从袖中取出/.test(paragraphs[j])) continue;
    const prior = paragraphs.slice(0, j).join('\n');
    if (!/司马朗[^。！？]{0,20}(?:接过符传|把符传[^。！？]{0,12}(?:合上|卷起|握着|拿着)|符传[^。！？]{0,12}没有递回去)/.test(prior)) continue;
    const lastReturn = paragraphs.slice(0, j).map((row, index) => ({ row, index })).filter(({ row }) =>
      !/没有递回去|没有递还|未曾递还|尚未递还/.test(row) &&
      /(?:把符传|把纸传|符传)[^。！？]{0,16}(?:递还|递回|还给|交还)|杜衡接过，收入袖中/.test(row)).at(-1);
    const lastTake = paragraphs.slice(0, j).map((row, index) => ({ row, index })).filter(({ row }) =>
      /司马朗[^。！？]{0,20}(?:接过符传|把符传合上|把符传卷起来|没有递回去)/.test(row)).at(-1);
    if (lastReturn && (!lastTake || lastReturn.index > lastTake.index)) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40), paragraph: j, prop: '符传', name: '杜衡', blocking: true,
    });
  }
  // 已明写收入袖中后，不能在没有再次取出的下一段又重复收袖。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,180}(?:把符传|又把符传|将符传)收回袖里/.test(paragraphs[j])) continue;
    const previous = paragraphs.slice(Math.max(0, j - 4), j).join('\n');
    if (!/杜衡伸手接了[^]{0,100}把符传收回袖中|杜衡[^。！？]{0,20}已把符传收入袖中/.test(previous)) continue;
    if (/再次取出|又取出|重新递|再次递|展开|接过/.test(paragraphs[j].slice(0, paragraphs[j].search(/把符传收回袖里/)))) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40), paragraph: j, prop: '符传', name: '杜衡', blocking: true,
    });
  }
  // 杜衡在司马朗尚未递还前，不能提前“接回”同一卷符传并收入袖中。
  // 只针对“接回/收回”的明确动作；司马朗自己重新展开、继续验看不受影响。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,40}(?:接回|收回)[^。！？]{0,24}(?:纸卷|符传|帛卷)|杜衡[^。！？]{0,24}(?:接回纸卷|收回符传)/.test(paragraphs[j])) continue;
    const prior = paragraphs.slice(0, j).join('\n');
    if (!/司马朗[^。！？]{0,24}(?:接过|接过来|展开|查看|细看|捏在手里|握在手里)[^。！？]{0,24}(?:符传|纸卷|纸传|传纸)?|他把纸传又看了一眼/.test(prior)) continue;
    const returned = paragraphs.slice(0, j + 1).some((row, index) => index < j &&
      /司马朗[^。！？]{0,24}(?:递还|递回|还给|交还)[^。！？]{0,16}(?:杜衡)?|把符传递还/.test(row));
    if (returned) continue;
    const laterReturnIndex = paragraphs.slice(j + 1).findIndex((row) =>
      /司马朗[^。！？]{0,30}(?:递还|递回|还给|交还)[^。！？]{0,20}(?:杜衡|传|纸卷)|把纸传卷回原样，递还过去/.test(row));
    if (laterReturnIndex < 0) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      prop: '符传',
      name: '杜衡',
      blocking: true,
    });
  }
  // 已经展卷验看并开始问印、问路线后，不能无倒叙提示又重演初次递交和接过。
  for (let j = 2; j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    if (!/杜衡双手递过来时[^]{0,50}司马朗没有马上接[^]{0,50}这才伸手接过|杜衡[^。！？]{0,20}双手递过来[^]{0,50}司马朗[^。！？]{0,20}这才伸手接过/.test(row)) continue;
    const previous = paragraphs.slice(Math.max(0, j - 3), j).join('\n');
    if (!/纸卷卷到一半|把纸卷整个展开|纸展开有一尺多长|把纸翻过来|符传上的印/.test(previous)) continue;
    if (/重新|再次|又把|取回|递回后|倒叙|回忆/.test(previous + row)) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: row.slice(0, 40), paragraph: j, prop: '符传', name: '司马朗', blocking: true,
    });
  }
  // 明确写司马朗仍捏着/按着符传且始终未还时，杜衡不能把“手里那卷”收走。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,40}把手里那卷符传收进袖中|杜衡[^。！？]{0,32}(?:把符传|将符传)收进袖中/.test(paragraphs[j])) continue;
    const recent = paragraphs.slice(Math.max(0, j - 14), j);
    const holdIndex = recent.map((row) => /司马朗[^。！？]{0,50}没有立刻递回去[^。！？]{0,30}捏在手里|司马朗[^。！？]{0,30}把符传[^。！？]{0,20}按在/.test(row)).lastIndexOf(true);
    if (holdIndex < 0) continue;
    const afterHold = recent.slice(holdIndex + 1).join('\n');
    if (/司马朗[^。！？]{0,30}(?:递还|递回|还给|交还)|把符传递还/.test(afterHold)) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40), paragraph: j, prop: '符传', name: '杜衡', blocking: true,
    });
  }
  // 司马防已把簿册递还司马朗后，若无再次接过，下一场不能仍捏在自己手里。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/司马防[^。！？]{0,20}把夜哨簿递还他|把夜哨簿递还司马朗|把木牍递还/.test(paragraphs[j])) continue;
    for (let k = j + 1; k < Math.min(paragraphs.length, j + 4); k += 1) {
      if (!/司马防[^。！？]{0,24}手里还捏着那块夜哨簿|司马防[^。！？]{0,24}(?:仍|还)(?:拿着|捏着|捧着)(?:夜哨簿|木牍)|他手里还捏着那块夜哨簿/.test(paragraphs[k])) continue;
      const between = paragraphs.slice(j + 1, k + 1).join('\n');
      if (/司马防[^。！？]{0,20}(?:接过|取回|拿回)|司马朗[^。！？]{0,20}(?:递回|又递|呈上)/.test(between)) break;
      issues.push({
        kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j), beatOf(k)].filter(Boolean),
        evidence: paragraphs[k].slice(0, 40), against: j, paragraph: k, prop: '夜哨簿', name: '司马防', blocking: true,
      });
      break;
    }
  }
  // 司马防已递还簿册后，下一次敌情通报时不能无取回动作又往司马朗怀里塞一次。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/司马防把簿子递还给他|司马防[^。！？]{0,20}把夜哨簿递还(?:他|司马朗)/.test(paragraphs[j])) continue;
    for (let k = j + 1; k < Math.min(paragraphs.length, j + 5); k += 1) {
      if (!/司马防把簿子往司马朗怀里一塞|司马防[^。！？]{0,20}(?:又|再次)把簿子(?:塞|递|交)给司马朗/.test(paragraphs[k])) continue;
      const between = paragraphs.slice(j + 1, k).join('\n');
      if (/司马防[^。！？]{0,20}(?:接过|取回|拿回|翻开|打开)|司马朗[^。！？]{0,20}(?:递回|又递|呈上)/.test(between)) break;
      issues.push({
        kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j), beatOf(k)].filter(Boolean),
        evidence: paragraphs[k].slice(0, 40), against: j, paragraph: k, prop: '夜哨簿', name: '司马防', blocking: true,
      });
      break;
    }
  }
  // 簿册已经由司马朗交给司马防并连续翻阅后，不能再写成从司马朗手里抽回。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/司马防[^。！？]{0,24}(?:把夜哨簿从司马朗手里抽回去|从司马朗手里(?:抽|夺|拿)回(?:夜哨簿|簿子)?)/.test(paragraphs[j])) continue;
    const prior = paragraphs.slice(Math.max(0, j - 4), j).join('\n');
    if (!/司马朗[^。！？]{0,20}把(?:夜哨簿|簿子|木牍)递过去|司马防[^。！？]{0,20}(?:一页一页翻|把簿子合上|又打开|指节在簿面上叩)/.test(prior)) continue;
    issues.push({
      kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40), paragraph: j, prop: '夜哨簿', name: '司马防', blocking: true,
    });
  }
  // 司马朗把簿册交给老苍头后，未写取回便不能继续在自己手中合上、翻看或再次交出。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/司马朗[^。！？]{0,24}(?:把|将)?(?:夜哨簿|哨簿|簿子|木牍)[^。！？]{0,16}(?:交回|交给|递给)老苍头|合上木牍[^。！？]{0,8}交给老苍头/.test(paragraphs[j])) continue;
    for (let k = j + 1; k < Math.min(paragraphs.length, j + 5); k += 1) {
      if (!/司马朗[^。！？]{0,30}(?:把夜哨簿合上|把簿子合上|手指在木牍边缘|又把簿子交给老苍头|把夜哨簿翻开)/.test(paragraphs[k])) continue;
      const between = paragraphs.slice(j + 1, k + 1).join('\n');
      if (/司马朗[^。！？]{0,20}(?:接过|取回|拿回)|老苍头[^。！？]{0,24}(?:递回|递给|呈给|送回)/.test(between)) break;
      issues.push({
        kind: 'prop_handoff', scope: 'chapter', beatIds: [beatOf(j), beatOf(k)].filter(Boolean),
        evidence: paragraphs[k].slice(0, 40), against: j, paragraph: k, prop: '夜哨簿', name: '司马朗', blocking: true,
      });
      break;
    }
  }
  // 司马防把簿册交给老苍头后，若中间没有取回、呈递或共置案上，
  // 不能在下一段又直接翻回同一行。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/司马防[^。！？]{0,28}(?:把|将)?[^。！？]{0,12}(?:木牍|夜哨簿|簿子)[^。！？]{0,12}(?:塞给|递给|交回|还给)老苍头|司马防[^。！？]{0,20}(?:把|将)[^。！？]{0,12}(?:木牍|夜哨簿|簿子)[^。！？]{0,12}往老苍头手里一塞/.test(paragraphs[j])) continue;
    for (let k = j + 1; k < Math.min(paragraphs.length, j + 5); k += 1) {
      if (!/把簿子[^。！？]{0,20}(?:翻回|翻开|翻看|翻到)|将簿子[^。！？]{0,20}(?:翻回|翻开|翻看|翻到)/.test(paragraphs[k])) continue;
      const between = paragraphs.slice(j + 1, k + 1).join('\n');
      if (/(?:老苍头[^。！？]{0,28}(?:递|呈|捧|送)|司马防[^。！？]{0,20}(?:接过|取回|拿回)|放在[^。！？]{0,12}(?:案|桌|膝)|簿子已在司马防手边)/.test(between)) continue;
      issues.push({
        kind: 'prop_handoff',
        scope: 'chapter',
        beatIds: [beatOf(j), beatOf(k)].filter(Boolean),
        evidence: paragraphs[k].slice(0, 40),
        against: j,
        paragraph: k,
        prop: '夜哨簿',
        name: '司马防',
        blocking: true,
      });
      break;
    }
  }
  // 木牍、竹简装订的簿册可以合上、收起，不能像纸卷或帛书一样“折起来”。
  for (let j = 0; j < paragraphs.length; j += 1) {
    if (!/(?:木牍|竹简|牍册)[^。！？]{0,24}(?:合上[^。！？]{0,16})?折起来|(?:把|将)[^。！？]{0,16}(?:木牍|竹简|夜哨簿|哨簿|簿子)[^。！？]{0,20}折起来/.test(paragraphs[j])) continue;
    if (!/(?:木牍|竹简)/.test(paragraphs.slice(Math.max(0, j - 8), j + 1).join('\n'))) continue;
    issues.push({
      kind: 'prop_material',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      prop: '夜哨簿',
      material: '木牍折起',
      blocking: true,
    });
  }
  // 簿册由一人拿着，下一段另一人直接落笔，也必须有递接或共置一案的交代。
  // 只识别明确的不同姓名与“往簿上写/落笔”，不干预多人共看或口头复核。
  for (let j = 1; j < paragraphs.length; j += 1) {
    const paragraph = paragraphs[j];
    const writer = paragraph.match(/(老苍头|司马朗|司马防)[^。！？]{0,50}(?:往[^。！？]{0,8}簿子上(?:落|写|记)|一笔一笔往簿子上落|在簿子上(?:写|记|落))/);
    if (!writer || /(?:递|交|给|推到|挪到|摊在[^。！？]{0,8}(?:案|桌|石台))/.test(paragraph)) continue;
    const previous = paragraphs.slice(Math.max(0, j - 5), j).join('\n');
    const holders = ['司马朗', '司马防', '老苍头'].filter((name) =>
      new RegExp(`${name}[^。！？]{0,24}(?:托|捧|拿|捏|持|摊开|翻开|按着|压住)`).test(previous)
    );
    const holder = holders.find((name) => name !== writer[1]);
    if (!holder) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: writer[0].trim().slice(0, 40),
      paragraph: j,
      prop: '夜哨簿',
      name: writer[1],
      blocking: true,
    });
  }
  // 同一章已有司空府官员要求站队，结尾不能再派一名使者重复同一问，
  // 更不能在没有核验依据时突然宣布前一个是假、这一个才是真。
  const stanceRows = [];
  for (let j = 0; j < paragraphs.length; j += 1) {
    if (/站在哪一边|站在哪一头|择一头站|择一边站|闭门自守可以[^。！？]{0,40}(?:给|说|回答)/.test(paragraphs[j]) &&
        /(?:司空|使者|掾|奉司空|司空公|司马公|司马府君|司马家|司马氏)/.test(paragraphs[j])) {
      stanceRows.push(j);
    }
    if (/这回是真的|这才是真的|真的一来，假的就走不远|前一个是假的|先前那个是假的/.test(paragraphs[j]) &&
        !/(?:核验|核对|查明|认出|识破|印|文书|符传)[^。！？]{0,32}(?:证明|证实|确认|看出|识破)/.test(paragraphs[j])) {
      issues.push({
        kind: 'identity_conflict',
        scope: 'chapter',
        beatIds: [beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        paragraph: j,
        blocking: true,
      });
    }
  }
  if (stanceRows.length >= 2 && stanceRows[1] - stanceRows[0] >= 4) {
    const j = stanceRows[stanceRows.length - 1];
    issues.push({
      kind: 'repeat_entry',
      scope: 'chapter',
      beatIds: [beatOf(stanceRows[0]), beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      against: stanceRows[0],
      paragraph: j,
      blocking: true,
    });
  }
  // 已完成的决定和安置不能在后续重写中换个说法重演。
  const decidedAt = paragraphs.findIndex((row) =>
    /(?:正门|堡门)[^。！？]{0,28}(?:不开|不能开|闩死|落闩)|开正门不行/.test(row) &&
    /(?:水粟|粟|水)[^。！？]{0,36}(?:送|递|给|安置)/.test(row));
  if (decidedAt >= 0) {
    for (let j = decidedAt + 2; j < paragraphs.length; j += 1) {
      const row = paragraphs[j];
      const repeatsDecision = /(?:正门今日不开|正门(?:仍旧|仍然|还是)不开|我再说一遍[^。！？]{0,20}不开|开正门不行|水粟我照给|人留在墙根[^。！？]{0,20}门不开)/.test(row);
      const repeatsWater = /(?:按人头算|一人两升|一家一家来|别让人空着肚子|水粟[^。！？]{0,20}(?:这就|马上|即刻|吩咐|叫人送|抬到|送出去)|取水粟来|照方才说的份例)/.test(row) &&
        !/(?:已经|早已|方才|刚才|先前|按吩咐|余下|剩下|再补|追加|第二轮|添一些)/.test(row);
      const repeatsLedger = /(?:一条一条报|逐项报|报一句，老苍头落一笔|重新提起笔[^。！？]{0,20}(?:记|写))/.test(row) &&
        paragraphs.slice(Math.max(decidedAt, j - 8), j).some((previous) =>
          /(?:把[^。！？]{0,16}(?:人数|来客|符传)[^。！？]{0,24}记(?:上|下|录)|逐条写|一条一条记|簿子我带着|今夜的事都记)/.test(previous));
      if (!repeatsDecision && !repeatsWater && !repeatsLedger) continue;
      issues.push({
        kind: 'repeat_paragraph',
        scope: 'chapter',
        beatIds: [beatOf(decidedAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: decidedAt,
        paragraph: j,
        blocking: true,
      });
    }
  }
  // 父亲已回堡并开始复核后，不能没有再次外出、回堡或换日的交代，
  // 又从马上下来/再次进门/第一次索要夜哨簿。
  let fatherReturnedAt = -1;
  for (let j = 0; j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    if (fatherReturnedAt < 0 && /司马防[^。！？]{0,36}(?:从马上下来|翻身下马|跨进门|进了堡|回到堡|回堡)|老爷回来了/.test(row) &&
        !/说[^。！？]{0,12}司马防[^。！？]{0,12}(?:要回来|快回来)/.test(row)) {
      fatherReturnedAt = j;
      continue;
    }
    if (fatherReturnedAt < 0 || j <= fatherReturnedAt) continue;
    if (/(?:司马防|父亲)[^。！？]{0,40}(?:又一次|再次)?(?:从马上下来|翻身下马|进门第一句|先伸手[^。！？]{0,12}夜哨簿|进堡[^。！？]{0,24}(?:披风|靴子))|司马防[^。！？]{0,24}坐在门楼下[^。！？]{0,36}一页一页翻/.test(row) &&
        !/(?:退出|离开|出堡|去郡城|上马[^。！？]{0,20}又|再次出|天亮后|次日|第二天)/.test(paragraphs.slice(Math.max(fatherReturnedAt + 1, j - 3), j + 1).join('\n'))) {
      issues.push({
        kind: 'repeat_entry',
        scope: 'chapter',
        beatIds: [beatOf(fatherReturnedAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: fatherReturnedAt,
        paragraph: j,
        blocking: true,
      });
    }
  }
  // 已明确递还给老苍头的夜哨簿，若一直由其收着，司马防不能在结尾
  // 没有再次接过或被递到面前时又直接按住。
  const ledgerReturnedAt = paragraphs.findIndex((row) =>
    /(?:夜哨簿|哨簿|簿子)[^。！？]{0,28}递回(?:给|与)?老苍头|把簿子递回给老苍头/.test(row));
  if (ledgerReturnedAt >= 0) {
    for (let j = ledgerReturnedAt + 1; j < paragraphs.length; j += 1) {
      if (!/司马防[^。！？]{0,20}(?:按在|按住|压在|伸手取|拿过|翻开)|手在夜哨簿上按/.test(paragraphs[j])) continue;
      const between = paragraphs.slice(ledgerReturnedAt + 1, j + 1).join('\n');
      if (/(?:老苍头[^。！？]{0,24}(?:递|呈|捧|送)|司马防[^。！？]{0,16}(?:接过|取回|拿回)|把簿子(?:放到|搁在|放在)[^。！？]{0,12}(?:他|司马防)|簿子已放在司马防手边)/.test(between)) continue;
      issues.push({
        kind: 'prop_handoff',
        scope: 'chapter',
        beatIds: [beatOf(ledgerReturnedAt), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: ledgerReturnedAt,
        paragraph: j,
        prop: '夜哨簿',
        name: '司马防',
        blocking: true,
      });
      break;
    }
  }
  // 同一夜先明确“可入前门洞、不得越内墙”，随后不能无说明改成
  // “外人进不得门洞、只可在门外递话”。
  const frontDoorAllowedAt = paragraphs.findIndex((row) =>
    /(?:许其|允许|准许|可|可以)[^。！？]{0,12}入前门洞|入前门洞[^。！？]{0,20}不许越内墙/.test(row));
  if (frontDoorAllowedAt >= 0) {
    for (let j = frontDoorAllowedAt + 1; j < paragraphs.length; j += 1) {
      if (!/外人(?:进不得|不得入|不能进|不许进)门洞|只可在门外递话/.test(paragraphs[j])) continue;
      if (/规矩改了|改了规矩|今夜特例|破例|从此|自今日起|传令改口/.test(paragraphs[j])) continue;
      issues.push({
        kind: 'fact_continuity',
        scope: 'chapter',
        beatIds: [beatOf(frontDoorAllowedAt), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: frontDoorAllowedAt,
        paragraph: j,
        blocking: true,
      });
      break;
    }
  }
  // 同一卷符传已由老苍头接过，不能在没有退还或杜衡取回的交代时，
  // 又写成杜衡从袖中首次抽出并递给司马朗。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/杜衡[^。！？]{0,32}(?:从袖中|从怀里|从袖里)[^。！？]{0,16}(?:抽出|取出|摸出)[^。！？]{0,24}(?:递向|递给|递到|捏着递)/.test(paragraphs[j])) continue;
    if (/另一份|另一枚|另一卷|新的一份|新取出来/.test(paragraphs[j])) continue;
    const priorIndex = paragraphs.slice(Math.max(0, j - 5), j).findIndex((row, offset) => {
      const recent = paragraphs.slice(Math.max(0, j - 5) + offset - 1, Math.max(0, j - 5) + offset + 1).join('\n');
      return /老苍头[^。！？]{0,28}(?:伸手)?接了?[^。！？]{0,36}(?:封泥|印痕|递进门槛|翻看)|符传[^。！？]{0,28}老苍头[^。！？]{0,16}(?:接|翻看)/.test(row) &&
        /符传|封泥|印痕/.test(recent);
    });
    if (priorIndex < 0) continue;
    const absolutePrior = Math.max(0, j - 5) + priorIndex;
    const between = paragraphs.slice(absolutePrior + 1, j).join('\n');
    if (/(?:老苍头|司马朗)[^。！？]{0,24}(?:递还|交还|还给|递回)[^。！？]{0,12}杜衡|杜衡[^。！？]{0,20}(?:接过|取回|拿回)[^。！？]{0,16}符传/.test(between)) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(absolutePrior), beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      against: absolutePrior,
      paragraph: j,
      prop: '符传',
      name: '杜衡',
      blocking: true,
    });
    break;
  }
  // 同一批人的口数已明确约六七十，随后哨簿不能无更正地改成四十余。
  const crowdEstimates = [];
  for (let j = 0; j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    let match = row.match(/(?:六七十|六十余|七十来|七十余)口/);
    if (match) crowdEstimates.push({ j, high: true });
    match = row.match(/(?:四十余|四十来|四十上下)口/);
    if (match) crowdEstimates.push({ j, high: false });
  }
  const highEstimate = crowdEstimates.find((item) => item.high);
  if (highEstimate) {
    const low = crowdEstimates.find((item) => !item.high && item.j > highEstimate.j + 2);
    const corrected = low && /(?:核实|点数|重数|更正|实为|实际只有|先前后来|虚报|约数)/.test(
      paragraphs.slice(Math.max(0, low.j - 1), low.j + 1).join('\n')
    );
    if (low && !corrected) {
      issues.push({
        kind: 'fact_continuity',
        scope: 'chapter',
        beatIds: [beatOf(highEstimate.j), beatOf(low.j)].filter(Boolean),
        evidence: paragraphs[low.j].slice(0, 40),
        against: highEstimate.j,
        paragraph: low.j,
        blocking: true,
      });
    }
  }
  // 同一本夜哨簿先明确是纸页，不能在没有另取、换册或重新誊抄时变成竹简。
  const ledgerPaperAt = paragraphs.findIndex((row) =>
    /(?:夜哨簿|哨簿|簿册|簿子)/.test(row) && /纸面|纸页|纸上|纸色/.test(row));
  if (ledgerPaperAt >= 0) {
    for (let j = ledgerPaperAt + 1; j < paragraphs.length; j += 1) {
      if (!/(?:笔尖|手指|指尖|举起来|简上|简面|一简一简|竹简)/.test(paragraphs[j]) ||
          !/(?:竹简|简上|简面|一简一简|笔尖在简|压着简)/.test(paragraphs[j])) continue;
      if (/(?:另取|另拿|换了一册|换成竹简|重新誊|誊到竹简|誊清|新取来的竹简|一卷新简)/.test(paragraphs.slice(Math.max(0, j - 2), j + 1).join('\n'))) continue;
      issues.push({
        kind: 'prop_material',
        scope: 'chapter',
        beatIds: [beatOf(ledgerPaperAt), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: ledgerPaperAt,
        paragraph: j,
        blocking: true,
      });
      break;
    }
  }
  // 后文向父亲复述口供时，不能把前文的“方向说错”改成“里名说错”。
  const reportedPlaces = [];
  for (let j = 0; j < paragraphs.length; j += 1) {
    for (const match of paragraphs[j].matchAll(/(?:城西|城东)([\u4e00-\u9fff]{1,4}里)/g)) {
      const prefix = paragraphs[j].slice(Math.max(0, match.index - 36), match.index);
      if (!/杜衡|他答|回答|答道|报称|自称|说[：:“”]*$/.test(prefix)) continue;
      reportedPlaces.push({ name: match[1], paragraph: j });
    }
  }
  for (let j = 0; j < paragraphs.length; j += 1) {
    const match = paragraphs[j].match(/(?:把|将)里名说成了?([\u4e00-\u9fff]{2,5})/);
    if (!match) continue;
    const repeated = match[1];
    const prior = reportedPlaces.find((item) => item.paragraph < j &&
      item.name.replace(/里$/, '') === repeated.replace(/[里坊]$/, ''));
    if (prior && prior.name !== repeated) {
      issues.push({
        kind: 'fact_continuity',
        scope: 'chapter',
        beatIds: [beatOf(prior.paragraph), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: prior.paragraph,
        paragraph: j,
        blocking: true,
      });
    }
  }
  // 来客自称的口数可以有虚报；全知叙述不能先当成实数，随后又明确点数不足。
  const countedSmallAt = paragraphs.findIndex((row) => /(?:墙根|堡外|外头|底下)[^。！？]{0,60}(?:不到两百|不足两百|不到二百|不足二百)/.test(row));
  if (countedSmallAt >= 0) {
    for (let j = 0; j < countedSmallAt; j += 1) {
      const narration = paragraphs[j].replace(/[“"][^”"]*[”"]/g, '');
      if (!/(?:墙下|墙外|堡外|道边|空地上)[^。！？]{0,48}(?:三百来口|三百口人|三百余口人)/.test(narration)) continue;
      issues.push({
        kind: 'fact_continuity',
        scope: 'chapter',
        beatIds: [beatOf(j), beatOf(countedSmallAt)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: countedSmallAt,
        paragraph: j,
        blocking: true,
      });
    }
  }
  // 族人已从内院进入门内，下一段不能没有离场动作又站回门槛外。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/(?:族叔|族人|长辈|三叔公|司马合)/.test(paragraphs[j]) ||
        !/(?:站在门槛外|站在门外|在门外头|从门槛外)/.test(paragraphs[j])) continue;
    const previous = paragraphs.slice(Math.max(0, j - 2), j + 1).join('\n');
    if (!/(?:从东边廊下过来|从廊下过来|从院里过来|从内院过来|走进门洞|进了门洞|来到门洞内侧)/.test(previous)) continue;
    if (/(?:退出|退到门外|走出门洞|转身出了|回到门外|跨过门槛)/.test(paragraphs[j])) continue;
    issues.push({
      kind: 'space_continuity',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      blocking: true,
    });
  }
  // 同一夜已到三更，随后哨簿却把刚发生的事记成戌时、亥时，属于时间倒退。
  const lateWatchAt = paragraphs.findIndex((row) => /三更(?:刚过|已过|时分|时候)|到了三更|二更过半|二更(?:已过|过了)/.test(row));
  if (lateWatchAt >= 0) {
    const lateWatchRank = /二更/.test(paragraphs[lateWatchAt]) ? 2 : 3;
    for (let j = lateWatchAt + 1; j < paragraphs.length; j += 1) {
      const earlierHour = lateWatchRank >= 3
        ? /(?:戌时(?:三刻)?|亥时(?:末|初|三刻)?)/
        : /戌时(?:三刻)?/;
      if (!earlierHour.test(paragraphs[j])) continue;
      if (!/(?:戌时(?:三刻)?|亥时(?:末|初|三刻)?)[^。！？\n]{0,40}(?:东南有火光|流民|至堡门|抵堡|到堡|来.*堡)|(?:记|写)[^。！？\n]{0,100}(?:戌时|亥时)/.test(paragraphs[j])) continue;
      if (/补记|追记|倒记|回想|先前|此前|方才入夜|初更时|刚入夜/.test(paragraphs[j])) continue;
      issues.push({
        kind: 'timeline',
        scope: 'chapter',
        beatIds: [beatOf(lateWatchAt), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: lateWatchAt,
        paragraph: j,
        blocking: true,
      });
    }
  }
  // 杜衡已获准进入前门洞后，没有退出交代便不能又站回门槛外。
  let duHengEnteredAt = -1;
  let duHengEverEntered = false;
  for (let j = 0; j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    if (duHengEnteredAt < 0 && (
      /杜衡[^。！？]{0,40}(?:侧身进来|侧身挤了进来|挤了进来|侧身进了前门洞|跨进前门洞|跨过门槛|走进前门洞|进入前门洞|进了前门洞|进了门洞|进门洞|站在门洞里)/.test(row) ||
      /盯着他跨过门槛的动作/.test(row) ||
      /(?:在下杜衡|杜衡)[^。！？]{0,80}迈进门洞/.test(row) ||
      (row.includes('杜衡') && /(?:中年人|皂色短衣的人|来人)[^。！？]{0,20}先进来/.test(row)) ||
      /(?:男子|中年人|来人|杜衡)[^。！？]{0,32}(?:侧身挤进门洞|挤进门洞)/.test(row) ||
      /杜衡[^。！？]{0,24}从(?:那道缝|门缝|侧门|小门)[^。！？]{0,10}(?:进来|进了门|挤进来)/.test(row)
    )) {
      duHengEnteredAt = j;
    }
    if (duHengEnteredAt < 0 &&
        /杜衡[^。！？]{0,28}(?:站在门槛外|站在门外|不进来)/.test(row) &&
        /(?:已经进了前门洞|已进了前门洞|方才进了前门洞|刚才进了前门洞)/.test(paragraphs.slice(Math.max(0, j - 2), j + 2).join('\n'))) {
      duHengEnteredAt = Math.max(0, j - 1);
    }
    if (duHengEnteredAt >= 0 && j > duHengEnteredAt &&
        /杜衡[^。！？]{0,28}(?:迈进门洞|跨进门洞|跨过门限|又进门洞|重新进门洞|抬脚跨过门限)|杜衡还站在洞内那道门槛外|杜衡[^。！？]{0,24}(?:一直没动|没有动)[。！？]\s*他?站在门洞外侧的台阶下|杜衡在门外道了谢|墙根下[^。！？]{0,24}杜衡从草席上抬起头|杜衡站起来[^。！？]{0,24}隔着门洞/.test(row) &&
        !/(?:退出|退到门外|退到门洞外|走出门洞|走出前门洞|转身出洞|出了门洞|回到门外|转身往台阶下|走下台阶)/.test(row)) {
      issues.push({
        kind: 'space_continuity',
        scope: 'chapter',
        beatIds: [beatOf(duHengEnteredAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: duHengEnteredAt,
        paragraph: j,
        blocking: true,
      });
    }
    // 站位只认叙述层：台词里的「是让我在门外等司马公回来？」是安排或假设，
    // 不是人已经站回门外，先抠掉成对引号里的台词再判。
    const narrationRow = row.replace(/[“"][^”"]*[”"]/g, '');
    if (duHengEnteredAt >= 0 && j > duHengEnteredAt &&
        /杜衡走后|杜衡[^。！？]{0,60}(?:站在门槛外|站在门外|在门外站着|在门外催|又在门外|在外头|在门外等|走到门槛外头|走到门外|从墙根往前走|退到门洞外|在门洞外说)|门外的杜衡[^。！？]{0,36}(?:开口|说话|道|说|等|凑)|杜衡的声音[^。！？]{0,48}(?:门洞外头|门外)|(?:门外|门板外|门闩外|门洞外)[^。！？]{0,20}杜衡(?:的声音|又说|开口|忽然|轻轻|站|叹)|(?:杜衡|从事)[^。！？]{0,40}隔着(?:门板|闩缝|门槛)|(?:隔着闩缝|从闩下的?缝隙)[^。！？]{0,80}(?:杜衡|荐书|水粟|布袋)|(?:杜衡|从事|来人)[^。！？]{0,24}候于墙外/.test(narrationRow) &&
        !/(?:退出|退到门外|退到门洞外|走出门洞|走出前门洞|转身出洞|出了门洞|回到门外|转身往台阶下|走下台阶)/.test(row)) {
      issues.push({
        kind: 'space_continuity',
        scope: 'chapter',
        beatIds: [beatOf(duHengEnteredAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: duHengEnteredAt,
        paragraph: j,
        blocking: true,
      });
    }
    if (duHengEnteredAt >= 0 && j > duHengEnteredAt &&
        /(?:(?:马上人|来人|使者|门外那人)[^。！？]{0,160}(?:自称|报称|自报|名叫|姓杜名衡|在下杜衡|杜衡，奉)|[“"](?:司空府从事)?杜衡[^”"]{0,24}奉|自称司空府从事杜衡)/.test(row) &&
        /(?:又起|又来|到了堡|到堡|堡外|门外|吊桥|翻身下马|马上人|来人|使者)/.test(row) &&
        !/来人自称司空府传话|自称司空府使者|自称司空府来人|司空府遣来的使者|奉命见司马公|奉司空府之命/.test(row) &&
        !/昨夜|先前|刚才|那位|簿子|夜哨簿|木牍|簿上|写道|记着|一条一条写|写到最后|蘸墨|来人数|为首者自称/.test(row)) {
      issues.push({
        kind: 'identity_conflict',
        scope: 'chapter',
        beatIds: [beatOf(duHengEnteredAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: duHengEnteredAt,
        paragraph: j,
        blocking: true,
      });
    }
    if (duHengEnteredAt >= 0) duHengEverEntered = true;
    if (duHengEverEntered && j > duHengEnteredAt &&
        /(?:杜衡|那人|他|司马朗|老苍头)[^。！？]{0,36}(?:在壕外，?一夜没进来|一夜没进来|整夜没进来|人又没进来|人没进来)|(?:在壕外|在门外)[^。！？]{0,20}一夜没进来|人没进来，事进来了/.test(row) &&
        !/(?:未进内墙|未入内墙|没进内院|未入堡内|没进堡内)/.test(row)) {
      issues.push({
        kind: 'space_continuity',
        scope: 'chapter',
        beatIds: [beatOf(duHengEnteredAt), beatOf(j)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: duHengEnteredAt,
        paragraph: j,
        blocking: true,
      });
    }
    if (duHengEnteredAt >= 0 && j > duHengEnteredAt &&
        /杜衡[^。！？]{0,24}(?:退出|退到门外|走出门洞|走出前门洞|回到门外|转身往台阶下|走下台阶|走进官道)/.test(row)) {
      duHengEnteredAt = -1;
    }
  }
  // 章末“想起某人临走前说过的一句话”必须真有原台词和离场动作。
  // 只核本句引语是否在前文出现，避免把一般的回想误报成无依据引语。
  for (let j = Math.max(1, paragraphs.length - 3); j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    if (!/(?:临走前|临别|离开前|走之前|临走时)[^。！？]{0,40}(?:说|问|留下|丢下)|想起[^。！？]{0,30}(?:临走|临别|那句话)/.test(row)) continue;
    const quoted = [...row.matchAll(/[“"]([^”"]{6,80})[”"]/g)].map((match) => match[1]);
    quoted.push(...[...row.matchAll(/——\s*([^。！？\n“”"]{6,80})/g)].map((match) => match[1]));
    if (!quoted.length) continue;
    const earlier = paragraphs.slice(0, j).join('\n');
    const missingQuote = quoted.find((quote) => {
      const normalized = quote.replace(/[\s，。！？、；：,.!?;:…—-]/g, '');
      return normalized.length >= 6 && !earlier.replace(/[\s，。！？、；：,.!?;:…—-]/g, '').includes(normalized);
    });
    if (!missingQuote) continue;
    issues.push({
      kind: 'unfounded_recall',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: row.slice(0, 40),
      paragraph: j,
      blocking: true,
    });
  }
  // 事后回述先前问答时，不能补造前文从未出现过的路线、马匹或换鞋解释。
  for (let j = 1; j < paragraphs.length; j += 1) {
    const row = paragraphs[j];
    if (!/复述|转述|回忆|当时|先前|方才|此前|儿子问过|他答得|说过/.test(row)) continue;
    const claims = [
      { re: /马是路上捡的|马[^。！？]{0,12}是捡的/, prior: /马[^。！？]{0,16}(?:路上)?捡(?:来|得|的)/ },
      { re: /靴底干净是换过鞋|靴底[^。！？]{0,16}换过鞋/, prior: /换过鞋|换了鞋|另换[^。！？]{0,8}鞋/ },
    ];
    const earlier = paragraphs.slice(0, j).join('\n');
    const fabricated = claims.find((claim) => claim.re.test(row) && !claim.prior.test(earlier));
    if (!fabricated) continue;
    issues.push({
      kind: 'unfounded_recall', scope: 'chapter', beatIds: [beatOf(j)].filter(Boolean),
      evidence: row.slice(0, 40), paragraph: j, blocking: true,
    });
  }
  // 前文只记录文字，没有描摹或夹入描样，后文不能突然出现“符传描样”。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/符传描样|符传的图样|描下的符传/.test(paragraphs[j])) continue;
    const previous = paragraphs.slice(0, j).join('\n');
    if (/描(?:了|下|制|绘)[^。！？\n]{0,20}符传|符传[^。！？\n]{0,20}(?:描了|描下|绘了|图样)|照着符传描/.test(previous)) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      prop: '符传描样',
      blocking: true,
    });
  }
  // 旧符传已由来客收回，后到文书不能无交代地“与杜衡那份摆在一处”。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/与杜衡那份(?:摆在|放在|摊在)一处|和杜衡那份(?:摆在|放在|摊在)一处/.test(paragraphs[j])) continue;
    const previous = paragraphs.slice(Math.max(0, j - 24), j).join('\n');
    if (!/(?:杜衡|他)[^。！？]{0,24}(?:收回|拢进|收入|塞进)[^。！？]{0,12}(?:袖|怀|皮囊)/.test(previous)) continue;
    if (/(?:取出|拿回|索回|重新摆|另取)[^。！？]{0,16}杜衡那份/.test(previous)) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      prop: '符传',
      blocking: true,
    });
  }
  // 已明写“递还—接过”后，原持有人若在数段内无索取动作又把同一簿子摊在膝上，
  // 属于持有状态回跳。只识别摊膝/摊在面前，不干预继续翻看或多人共看。
  for (let j = 1; j < paragraphs.length; j += 1) {
    if (!/(?:司马防|司马朗)/.test(paragraphs[j]) || !/把夜哨簿摊在(?:膝头|膝上|面前)|把簿子摊在(?:膝头|膝上|面前)/.test(paragraphs[j])) continue;
    if (/(?:递|交|接|取|拿|索|要过)/.test(paragraphs[j].split(/把(?:夜哨)?簿子?/)[0] || '')) continue;
    const previous = paragraphs.slice(Math.max(0, j - 4), j);
    const returnIndex = previous.findIndex((row) =>
      /夜哨簿|簿子/.test(row) && /(?:递还|交还|递回)/.test(row) && /(?:接过|伸手接|接住)/.test(row)
    );
    if (returnIndex < 0) continue;
    const returnedTo = /司马朗[^。]{0,30}接过|接过簿子/.test(previous[returnIndex]) ? '司马朗' : '';
    const holdPosition = Math.min(
      ...['把夜哨簿', '把簿子'].map((token) => {
        const at = paragraphs[j].indexOf(token);
        return at < 0 ? Number.POSITIVE_INFINITY : at;
      })
    );
    const actor = paragraphs[j].indexOf('司马防') >= 0 && paragraphs[j].indexOf('司马防') < holdPosition ? '司马防' : '司马朗';
    if (!returnedTo || returnedTo === actor) continue;
    issues.push({
      kind: 'prop_handoff',
      scope: 'chapter',
      beatIds: [beatOf(j)].filter(Boolean),
      evidence: paragraphs[j].slice(0, 40),
      paragraph: j,
      prop: '夜哨簿',
      name: actor,
      blocking: true,
    });
  }
  // 前文已经明确回答渡口仍在摆渡，后文不能为说服族人而改成“渡口叫不上名”。
  const answeredFerry = paragraphs.findIndex((row) =>
    /渡口/.test(row) && /(?:摆渡|还摆|船少|等了大半日|过河|绕到上游)/.test(row) &&
    /杜衡|他说|答/.test(row)
  );
  if (answeredFerry >= 0) {
    paragraphs.forEach((row, index) => {
      if (index <= answeredFerry) return;
      if (!/(?:渡口也叫不上名|渡口叫不上名|渡口[^。！？]{0,12}(?:说不明白|答不上来|答不出)|城南的路他记不清)/.test(row)) return;
      issues.push({
        kind: 'timeline',
        scope: 'chapter',
        beatIds: [beatOf(answeredFerry), beatOf(index)].filter(Boolean),
        evidence: row.slice(0, 40),
        against: answeredFerry,
        paragraph: index,
        blocking: true,
      });
    });
  }
  // 符传被放在石台/案上且明确没有递还时，来客离开前必须写明取回，
  // 或由主角收起；不能让关键实物留在原地后直接消失。
  let unattendedFuZhuan = null;
  for (let j = 0; j < paragraphs.length; j += 1) {
    const paragraph = paragraphs[j];
    if (
      !unattendedFuZhuan &&
      /(?:符传|木牍|帛卷)/.test(paragraph) &&
      /(?:放在|搁在|留在)[^。！？]{0,8}(?:石台|石案|案上|台上)/.test(paragraph) &&
      /没有递回去|没有递还|未递还|没有归还/.test(paragraph)
    ) {
      unattendedFuZhuan = { paragraph: j };
    }
    if (unattendedFuZhuan && j > unattendedFuZhuan.paragraph) {
      if (/(?:取回|收回|拿起|揣回|收入袖中|拢入袖中|递还|接过)/.test(paragraph)) {
        unattendedFuZhuan = null;
      } else if (/(?:杜衡|他)[^。！？]{0,30}(?:转身离开|走出门洞|出了门洞|上马|翻身上马|出堡|离开)/.test(paragraph)) {
        issues.push({
          kind: 'prop_handoff',
          scope: 'chapter',
          beatIds: [beatOf(unattendedFuZhuan.paragraph), beatOf(j)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          against: unattendedFuZhuan.paragraph,
          paragraph: j,
          prop: '符传',
          blocking: true,
        });
        unattendedFuZhuan = null;
      }
    }
  }
  for (let i = issues.length - 1; i >= 0; i -= 1) {
    const issue = issues[i];
    if (issue.kind !== 'prop_handoff' || !Number.isInteger(issue.paragraph)) continue;
    const row = paragraphs[issue.paragraph] || '';
    const firstSentence = row.split(/(?<=[。！？])/)[0] || row;
    const recent = paragraphs.slice(Math.max(0, issue.paragraph - 6), issue.paragraph + 1).join('\n');
    if (issue.kind === 'prop_handoff' && /木牍/.test(firstSentence) &&
        /(?:一页一页翻|翻到最末一行|把木牍合上|重新用麻绳绕好)/.test(`${firstSentence}\n${recent}`) &&
        !/符传|杜衡/.test(firstSentence)) {
      issues.splice(i, 1);
    }
  }
  // “他把木牍递回去，杜衡接了，收进布囊”省略递者主语，
  // 但递还—接收—收好已在同段闭环。此段不再重复报告同一符传的持有冲突。
  for (let i = issues.length - 1; i >= 0; i -= 1) {
    const issue = issues[i];
    if (issue.kind !== 'prop_handoff' || issue.prop !== '符传' || !Number.isInteger(issue.paragraph)) continue;
    const row = paragraphs[issue.paragraph] || '';
    // 递上夜哨簿前已从门吏手中重新取过，有独立来源；against 即使仍指向
    // 先前杜衡的帛卷，也不是同一道具。
    if (/从(?:门吏|老苍头|家丁|部曲)手里取过木牍[^]{0,80}双手递上/.test(row)) {
      issues.splice(i, 1);
      continue;
    }
    if (/(?:递回去|递了回去|递回|递还|交还)/.test(row) &&
        /杜衡[^。！？]{0,16}(?:接过|接了|接住)[^。！？]{0,24}(?:收进|收入|放进|拢进|收好)/.test(row)) {
      issues.splice(i, 1);
    }
  }
  return issues;
}

/** 同一道具的材质：木牍/竹简、纸、帛/绢是互斥写法，除非明说是另一件或更正。 */
const PROP_MATERIAL_RULES = [
  { material: 'wood', label: '木牍', re: /木牍|木片|木简|竹简/ },
  { material: 'paper', label: '纸', re: /纸质|纸色|纸面|纸角|纸张|纸新|纸旧|纸边|纸背|纸里|麻纸|黄纸/ },
  { material: 'silk', label: '帛/绢', re: /帛面|帛是|帛书|帛卷|帛边|绢面|绢角|绢边|绢上|绢帛|素帛/ },
];
const MATERIAL_EXPLAIN_RE =
  /(?:不是|并非|其实|原来|换成|另一件|另一份|另一枚|仿造|伪造|假的|真的那个|后来改|两片木板合着|中间夹着帛|木牍[^。；]{0,16}(?:夹|盛|装)[^。；]{0,8}帛|竹筒|封了漆|封口完整)/;
const MATERIAL_UNCERTAIN_RE = /(?:像是|好像|仿佛|似乎|看不清|记不清)/;

/** 符传、文书等道具的材质不能在无解释的情况下改变。 */
function findPropMaterialIssues({ paragraphs, narrations, beatOf }) {
  const issues = [];
  let first = null;
  let compositeCase = false;
  // 话题跨段保留：上一段问符传，下一段回答「纸色、篆字」很常见；
  // 一旦明显转到夜哨簿、公文，就清空，避免把簿子的纸算到符传上。
  let discussingFuZhuan = false;
  const reportedParagraphs = new Set();
  for (let j = 0; j < narrations.length; j += 1) {
    // 上一位来客的符传与 later 使者另呈的文书是两件东西。
    // 新使者到场并明确取出/递上自己的木牍时，开启新的材质链；
    // 不能因为前一段还在谈旧符传，就把新木牍判成材质互换。
    const newMessengerArrived = paragraphs
      .slice(Math.max(0, j - 1), j + 1)
      .some((paragraph) =>
        /(?:另一位使者|又来一骑|又来了一骑|南边来了一骑|晌午前|北边道上又起了动静|来的是辆车|车在堡门外[^。；！？]{0,12}停下|真使者|新来的使者|张邈|主簿|打着司空府的旗|又来了一拨)/.test(
          paragraph
        )
      );
    if (
      first &&
      j > first.paragraph &&
      newMessengerArrived &&
      /(?:张邈|主簿|另一位使者|又来一骑|又来了一骑|南边来了一骑|晌午前|北边道上又起了动静|来的是辆车|车在堡门外[^。；！？]{0,12}停下|真使者|新来的使者|那人|使者|吏服|来人|掾属|从怀里取出|呈上|举过头顶|塞进来|递进来)/.test(
        paragraphs.slice(Math.max(0, j - 2), j + 1).join('\n')
      ) &&
      /(?:木牍|帛书|绢书|书信|文书|漆匣|符传|纸色|纸边|纸纹)/.test(paragraphs[j])
    ) {
      first = null;
      discussingFuZhuan = false;
    }
    if (/符传|帛卷|绢帛/.test(paragraphs[j])) discussingFuZhuan = true;
    else if (/夜哨簿|哨簿|簿子|公文|书信/.test(paragraphs[j])) discussingFuZhuan = false;
    // 人物向父亲复述「木牍，长一尺」也会把同一道具的载体说错。
    // 只采纳这种形制回答，不把「难道是纸？」「若是帛便好了」等质疑当事实。
    const dialogueMaterialClauses = [];
    if (/符传|形制|印色|印玺|牍|帛|纸面|纸角|纸质|绢面|绢角/.test(paragraphs[j])) {
      const asksMaterial = /(?:符传什么形制|符传[^。！？]{0,16}(?:形制|材质|亲手接|什么样)|印色如何|印色怎样|印色浮|浮在|吃进去|什么形制|方印圆印|印在何处)/.test(
        `${paragraphs[j - 1] || ''}\n${paragraphs[j]}`
      );
      for (const quote of String(paragraphs[j]).matchAll(/[“「]([^”」]{2,180})[”」]/g)) {
        const text = quote[1];
        // 父子复验符传时，答句常省略「符传」，只说印色、边角、纸面。
        // 只有紧邻上一轮形制问答、且是肯定陈述时才纳入，避免把一般对话算成材质。
        const followUpQuestion =
          /(?:符传什么样|方印圆印|印在何处|印色如何|印色怎样|印色浮|浮在|吃进去)/.test(paragraphs[j - 1]);
        const isFollowUpAnswer =
          asksMaterial &&
          j > 0 &&
          followUpQuestion &&
          /(?:印色|纸面|纸角|纸质|帛面|绢面|绢角|帛边|纸边|边角|磨痕|潮气)/.test(text) &&
          !/[?？]$/.test(text) &&
          !/^(?:难道|莫非|若是|如果|或许|可能|像是|好像|似乎)/.test(text) &&
          !/(?:不是纸|并非纸|不是帛|并非帛|不是木|并非木)/.test(text);
        if (
          isFollowUpAnswer ||
          /^(?:木牍|木简|竹简|纸|帛|绢)/.test(text) ||
          /^(?:符传[^。！？]{0,12}(?:是|乃|为))(?:木牍|木简|竹简|纸|帛|绢)/.test(text) ||
          (asksMaterial && PROP_MATERIAL_RULES.some((rule) => rule.re.test(text)))
        ) {
          dialogueMaterialClauses.push(text);
        }
      }
    }
    const materialSentences = [...narrations[j].split(/(?<=[。！？!?…])/), ...dialogueMaterialClauses];
    const dialogueMaterials = new Set(dialogueMaterialClauses);
    // 「杜衡那份，印色也是这般浮在绢上的？」明确回指旧符传，
    // 即使同段刚展开新使者的文书，也不能另起一条材质链。
    if (first && /(?:杜衡|他)那份/.test(paragraphs[j])) {
      const oldCopyText = paragraphs[j]
        .split(/(?<=[。！？!?…])/)
        .find((row) => /(?:杜衡|他)那份/.test(row)) || '';
      const oldCopyHits = PROP_MATERIAL_RULES.filter((rule) => rule.re.test(oldCopyText));
      if (oldCopyHits.length === 1 && oldCopyHits[0].material !== first.material && !reportedParagraphs.has(j)) {
        issues.push({
          kind: 'prop_material',
          scope: 'chapter',
          beatIds: [beatOf(first.paragraph), beatOf(j)].filter(Boolean),
          evidence: paragraphs[j].slice(0, 40),
          against: first.paragraph,
          paragraph: j,
          prop: '符传',
          material: oldCopyHits[0].label,
          blocking: true,
        });
        reportedParagraphs.add(j);
      }
    }
    // 复述印色时，答句常省略「符传」，且会被句号拆成「是。纸角是旧的」。
    // 这类已确认的问答直接拿引语中的材质词与原符传比较，不走小句话题继承。
    if (dialogueMaterialClauses.length && first && !/父亲旧年存下的几道传|父亲[^。！？]{0,16}旧藏的几道传/.test(paragraphs[j])) {
      for (const quote of dialogueMaterialClauses) {
        if (/[?？]/.test(quote) || MATERIAL_EXPLAIN_RE.test(quote)) continue;
        // “写到符传那一行：印色新亮，纸面无磨损”是在复述夜哨簿记录，
        // 不是把已经收回的木牍符传当场改成纸。
        if (/(?:写|记|誊)[^。！？]{0,40}符传|符传形制，待父亲验|照实记了/.test(paragraphs[j])) continue;
        const hits = PROP_MATERIAL_RULES.filter((rule) => rule.re.test(quote));
        if (hits.length !== 1 || hits[0].material === first.material) continue;
        if (!reportedParagraphs.has(j)) {
          issues.push({
            kind: 'prop_material',
            scope: 'chapter',
            beatIds: [beatOf(first.paragraph), beatOf(j)].filter(Boolean),
            evidence: quote.trim().slice(0, 40),
            against: first.paragraph,
            paragraph: j,
            prop: '符传',
            material: hits[0].label,
            blocking: true,
          });
          reportedParagraphs.add(j);
        }
      }
    }
    for (const sentence of materialSentences) {
      if (!sentence) continue;
      // 父亲旧藏的前朝传、郡里/县里旧传，是另一件用于比较的文书。
      if (/(?:父亲旧年存下|父亲[^。！？]{0,16}旧藏|前朝旧物|旧物)[^。！？]{0,60}纸色发黄|纸色发黄[^。！？]{0,30}前朝旧物/.test(sentence) ||
          /父亲旧年存下的几道传|父亲[^。！？]{0,16}旧藏的几道传/.test(paragraphs[j])) continue;
      // 里正、县中旧传或去年征夫所用的一份，是在举例比较另一件文书，
      // 不是杜衡那件木牍符传变成了纸；没有“他这一份/这枚符传”回指时不沿旧链。
      if (/里正|去年秋收|征夫/.test(paragraphs[j]) &&
          /(?:旧传|县里|里正|征夫)/.test(sentence) &&
          !/(?:他这一份|他那一份|这一枚符传|这张符传|杜衡[^。；]{0,12}符传)/.test(sentence)) {
        continue;
      }
      // 老苍头或司马防拿“郡里/县里旧传”的纸质作比较，说的是另一件参考物；
      // 只有回指杜衡这件实物（他这一份/手中符传/纸色发白）才进入材质链。
      if (/(?:郡里|县里)[^。；]{0,24}(?:发下来|旧传|传)/.test(sentence) &&
          /纸色旧|纸边|纸纹|吃进纸里/.test(sentence) &&
          !/(?:他这一份|他那一份|杜衡[^。；]{0,16}(?:纸|符传)|手中符传|这枚符传)/.test(sentence)) {
        continue;
      }
      // 「翻到符传那几行，手指按在纸面上」说的是夜哨簿的记录纸，
      // 不是符传本身。同一句已明确在翻/读/念簿册时，不切换道具话题。
      const ledgerRecordAction =
        /(?:翻到|翻至|读到|念到|写到|记到|指着|点到)[^，。；！？]{0,10}符传/.test(sentence);
      const sentenceIsLedger =
        !dialogueMaterials.has(sentence) &&
        ((/夜哨簿|哨簿|簿子/.test(sentence) &&
            /(?:翻|读|念|写|记|吹了吹|簿面|纸页|纸面|竹简|木牍|墨|那几行|这几行)/.test(sentence)) ||
        (/夜哨簿|哨簿|簿子/.test(paragraphs[j]) && ledgerRecordAction) ||
        (/夜哨簿|哨簿|簿子|木牍/.test(paragraphs[j]) &&
          !/符传|帛卷|绢帛/.test(sentence) &&
          /竹简|木牍|纸页|纸面|墨|字迹/.test(sentence)) ||
        /^夜哨簿是(?:木牍|竹简|纸页|纸卷)/.test(sentence));
      if (/符传|帛卷|绢帛/.test(sentence) && !sentenceIsLedger) discussingFuZhuan = true;
      if (/[?？]\s*$/.test(sentence)) continue;
      const explainMatch = String(sentence).match(MATERIAL_EXPLAIN_RE);
      const explainText = explainMatch ? explainMatch[0] : '';
      const compositeExplained = /两片木板合着|中间夹着帛|木牍[^。；]{0,16}(?:夹|盛|装)[^。；]{0,8}帛/.test(
        explainText
      );
      const newDocumentExplained = /竹筒|封了漆|封口完整/.test(explainText);
      if (
        (explainMatch && !(compositeExplained || newDocumentExplained)) ||
        (newDocumentExplained && j > first?.paragraph)
      ) {
        continue;
      }
      const clauses = splitClauses(sentence);
      for (let c = 0; c < clauses.length; c += 1) {
        const clause = clauses[c];
        // 「翻到符传那一栏，纸面」里的符传只是簿册记录的条目；
        // 「验其符传，纸质厚」则是在陈述符传本身的材质。
        const ledgerReference = sentenceIsLedger && ledgerRecordAction;
        const mentionsProp = /符传|帛卷|绢帛/.test(clause) && !ledgerReference;
        const otherPropHere = /夜哨簿|哨簿|簿子|公文|书信/.test(clause) || ledgerReference;
        // 同一句先写「翻到符传那几行」，后一句省略主语写「手指按在纸面上」，
        // 纸面仍属于正在翻阅的夜哨簿。但「往簿子上写……验其符传，纸质厚」不同：
        // 这里的纸质是在描述符传，不能因全句有「写簿子」就豁免。
        if (
          sentenceIsLedger &&
          c > 0 &&
          !/符传|帛卷|绢帛/.test(clause) &&
          !/纸质|纸色|纸张|纸新|纸旧|纸边|纸背|麻纸|黄纸/.test(clause)
        ) continue;
        // 刚写完的簿册即使本段不再写「簿子」，吹的也是簿上的墨。
        if (/吹了吹[^，。；！？]{0,6}(?:木牍|纸页|纸面|字迹)上的墨/.test(clause)) continue;
        if (sentenceIsLedger && /竹简|木牍|木片/.test(clause) && !/符传/.test(clause)) continue;
        // 省略主语时，看本小句之前最后提到的是符传还是夜哨簿/公文：
        // 「案上摊着夜哨簿……纸面泛黄」的纸属于簿子，不能算到符传上。
        const prior = clauses.slice(0, c).join('，');
        if (sentenceIsLedger && !/(?:这枚符传|这张符传|他这一份|他那一份|杜衡[^。；]{0,12}符传)/.test(clause)) continue;
        const fuAt = Math.max(prior.search(/符传|帛卷|绢帛/), -1);
        const otherAt = Math.max(prior.search(/夜哨簿|哨簿|簿子|公文|书信/), -1);
        const inheritsTopic =
          fuAt > otherAt || (fuAt < 0 && otherAt < 0 && discussingFuZhuan);
        if (!mentionsProp && !(inheritsTopic && !otherPropHere)) continue;
        // 檄文、征辟书、书信等是另一种文书；没有「这封符传」之类回指时，
        // 不参与符传材质链，避免章末新到的黄纸檄文被误判。
        if (
          !mentionsProp &&
          /(?:檄文|征辟文书|聘书|荐书|书信|家书|公文|札子|诏书)/.test(clause) &&
          !/符传/.test(prior)
        ) {
          continue;
        }
        const hits = PROP_MATERIAL_RULES.filter((rule) => rule.re.test(clause));
        // 同一句同时出现两种材质，可能是在写复合器物或比较，不猜。
        if (hits.length !== 1) continue;
        const hit = hits[0];
        if (
          compositeCase &&
          !dialogueMaterials.has(sentence) &&
          (hit.material === 'wood' || hit.material === 'silk')
        ) {
          continue;
        }
        if (!first || (first.paragraph === j && first.material !== hit.material) || compositeExplained) {
          compositeCase = compositeCase || compositeExplained;
          first = { ...hit, paragraph: j, evidence: clause.trim().slice(0, 40) };
          continue;
        }
        if (first.material === hit.material) continue;
        // 同一章可能有多处把木牍写成纸。不能只报第一处后 return，
        // 否则定点修复一轮只放开一段，另一处在下一轮才冒出来，最终仍无法交付。
        if (!reportedParagraphs.has(j)) {
          issues.push({
            kind: 'prop_material',
            scope: 'chapter',
            beatIds: [beatOf(first.paragraph), beatOf(j)].filter(Boolean),
            evidence: clause.trim().slice(0, 40),
            against: first.paragraph,
            paragraph: j,
            prop: '符传',
            material: hit.label,
            blocking: true,
          });
          reportedParagraphs.add(j);
        }
      }
    }
    // 父子连续验传时，答句可能只说「印泥吃进纸里」而省略「符传」；
    // 近两段仍在讨论名押、印色，且此前实物明确为木牍时，不能当成簿册纸张。
    if (
      first &&
      first.material === 'wood' &&
      j > first.paragraph &&
      !reportedParagraphs.has(j) &&
      /印泥吃进纸里|吃进纸里|纸面|纸色/.test(paragraphs[j]) &&
      /符传|名押|印色|印玺/.test(paragraphs.slice(Math.max(0, j - 2), j + 1).join('\n')) &&
      !/父亲旧年存下|父亲[^。！？]{0,16}旧藏|前朝旧物/.test(paragraphs[j]) &&
      !/(?:郡里|县里|里正|去年秋收)[^。！？\n]{0,80}(?:纸色|纸边|纸纹|吃进纸里)/.test(paragraphs[j]) &&
      !/夜哨簿[^。！？]{0,24}(?:纸面|纸色|纸页)/.test(paragraphs[j])
    ) {
      issues.push({
        kind: 'prop_material',
        scope: 'chapter',
        beatIds: [beatOf(first.paragraph), beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        against: first.paragraph,
        paragraph: j,
        prop: '符传',
        material: '纸',
        blocking: true,
      });
      reportedParagraphs.add(j);
    }
    // 同一段刚明确来使递入的是帛书，随后用「那张纸」回指同一卷文书，
    // 属于直接材质冲突；另起一份纸张文书时必须明说。
    if (
      /帛书|帛卷|绢书/.test(paragraphs[j]) &&
      /那张纸|纸边微微|纸角微微|纸面微微/.test(paragraphs[j]) &&
      !/(?:另一份|另一张|另取|又取出)[^。！？]{0,16}纸/.test(paragraphs[j]) &&
      !reportedParagraphs.has(j)
    ) {
      issues.push({
        kind: 'prop_material',
        scope: 'chapter',
        beatIds: [beatOf(j)].filter(Boolean),
        evidence: paragraphs[j].slice(0, 40),
        paragraph: j,
        prop: '帛书',
        material: '纸',
        blocking: true,
      });
      reportedParagraphs.add(j);
    }
  }
  for (let i = issues.length - 1; i >= 0; i -= 1) {
    const issue = issues[i];
    if (issue.kind !== 'prop_material' || !Number.isInteger(issue.paragraph)) continue;
    const row = paragraphs[issue.paragraph] || '';
    const recent = paragraphs.slice(Math.max(0, issue.paragraph - 2), issue.paragraph + 1).join('\n');
    if (/^夜哨簿是|写到符传|记到符传|照实记了|符传形制，待父亲验/.test(row) ||
        (/夜哨簿是木牍/.test(recent) && /笔尖在木牍|写完，他把木牍合上/.test(recent))) {
      issues.splice(i, 1);
      continue;
    }
    if (/张邈|主簿/.test(recent) && /这张传纸|张邈进了门洞/.test(row) && !/杜衡/.test(row)) {
      issues.splice(i, 1);
    }
  }
  return issues;
}

/** 中文数字转 1–99；只用于人数、马匹等小数量记录。 */
function parseSmallCount(text) {
  const raw = String(text || '').trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (raw === '十') return 10;
  if (/^十[一二三四五六七八九]$/.test(raw)) return 10 + digits[raw[1]];
  if (/^[一二三四五六七八九]十$/.test(raw)) return digits[raw[0]] * 10;
  if (/^[一二三四五六七八九]十[一二三四五六七八九]$/.test(raw)) {
    return digits[raw[0]] * 10 + digits[raw[2]];
  }
  return digits[raw] || null;
}

/** 同一份夜哨记录里的马匹数不能无解释变化。 */
function findCountRecordIssues({ paragraphs, beatOf }) {
  const issues = [];
  const countRe = /马(?:共|计|凡|为|是)?\s*([一二三四五六七八九十两\d]+)\s*匹/g;
  let first = null;
  for (let j = 0; j < paragraphs.length; j += 1) {
    const paragraph = paragraphs[j];
    // 只核对写入/宣读簿册的确定记录，不核对雾中远眺和「许是五匹」的猜测。
    if (!/(?:夜哨簿|哨簿|簿子|记下|记录|写入|添上|落纸|念|读)/.test(paragraph)) continue;
    for (const match of paragraph.matchAll(countRe)) {
      const value = parseSmallCount(match[1]);
      if (!value) continue;
      const start = Math.max(0, match.index - 24);
      const end = Math.min(paragraph.length, match.index + match[0].length + 24);
      const evidence = paragraph.slice(start, end);
      if (/(?:许是|约莫|大约|大概|似乎|好像|看不清|数不准)/.test(evidence)) continue;
      if (!first) {
        first = { value, paragraph: j, evidence: match[0] };
        continue;
      }
      if (first.value === value) continue;
      const between = paragraphs.slice(first.paragraph + 1, j + 1).join('\n');
      // 后续明确新增马匹，或发现前次记错并更正，不按无解释冲突处理。
      if (
        /(?:又|再|另|新增|赶来|追到|会合|加入|多了)[^。；！？\n]{0,16}(?:马|骑)/.test(between) ||
        /(?:数错|记错|笔误|更正|改作|应为|实际是|先前写错)/.test(between + paragraph)
      ) {
        continue;
      }
      issues.push({
        kind: 'count_mismatch',
        scope: 'chapter',
        beatIds: [beatOf(first.paragraph), beatOf(j)].filter(Boolean),
        evidence: match[0],
        against: first.paragraph,
        paragraph: j,
        prop: '马匹',
        fromCount: first.value,
        toCount: value,
        blocking: true,
      });
      first = { value, paragraph: j, evidence: match[0] };
    }
  }
  return issues;
}

/** 某段属于哪一拍：按拍权重把段落区间映射回拍号。 */
function beatAtParagraph(plan, ranges, index) {
  if (!plan || !Array.isArray(plan.beats) || !ranges) return '';
  const at = ranges.findIndex(([from, to]) => index >= from && index < to);
  return at >= 0 && plan.beats[at] ? plan.beats[at].id : '';
}

function detectChapterContinuityIssues({ plan, body, characters = [], era = '' } = {}) {
  const paragraphs = splitParagraphs(body || '');
  const issues = [];
  if (paragraphs.length >= 4) {
    const ranges =
      plan && Array.isArray(plan.beats)
        ? beatParagraphRanges(plan.beats, paragraphs.length)
        : [];
    const beatOf = (index) => beatAtParagraph(plan, ranges, index);

    // 1. 逐字重复的对白：换措辞的重演抓不到，复读同一句台词一定会露出。
    // 相邻段通常是正常承接，但一字不差的长段复制绝不是承接。
    for (let i = 1; i < paragraphs.length; i += 1) {
      const previous = normalizedParagraph(paragraphs[i - 1]);
      const current = normalizedParagraph(paragraphs[i]);
      if (current.length < 60 || previous !== current) continue;
      issues.push({
        kind: 'repeat_paragraph',
        scope: 'chapter',
        beatIds: [beatOf(i - 1), beatOf(i)].filter(Boolean),
        evidence: paragraphs[i].slice(0, 30),
        against: i - 1,
        paragraph: i,
        similarity: 1,
        blocking: true,
      });
    }
    const quotes = new Map();
    paragraphs.forEach((paragraph, index) => {
      const seen = new Set();
      for (const match of paragraph.matchAll(QUOTE_RE)) {
        // 夜哨簿、供词或账目里的官称是文字记录，不是人物再次说出的台词。
        const beforeQuote = paragraph.slice(Math.max(0, (match.index || 0) - 36), match.index || 0);
        if (/夜哨簿|簿子|木牍|官称|记道|写道|写着|记作|录道|供称/.test(beforeQuote) &&
            /^(?:司空府从事|从事|杜衡|姓名|职衔|印色|马\d+匹|水粟)$/.test(match[1].trim())) continue;
        const quote = match[1].replace(/[\s，。！？、；：,.!?;:]/g, '');
        if (Array.from(quote).length < CHAPTER_QUOTE_MIN_CHARS || seen.has(quote)) continue;
        seen.add(quote);
        const rows = quotes.get(quote) || [];
        rows.push(index);
        quotes.set(quote, rows);
      }
    });
    for (const [quote, rows] of quotes) {
      if (rows.length < 2) continue;
      const first = rows[0];
      const later = rows.find((row) => row - first >= CHAPTER_REPEAT_DISTANCE);
      if (later === undefined) continue;
      issues.push({
        kind: 'repeat_quote',
        scope: 'chapter',
        beatIds: [beatOf(first), beatOf(later)].filter(Boolean),
        evidence: quote.slice(0, 30),
        against: first,
        paragraph: later,
        blocking: true,
      });
    }

    // 2. 换措辞的整段重演：段落相似度（跳过相邻段，相邻段有正常的承接关系）。
    for (let i = 0; i < paragraphs.length; i += 1) {
      if (normalizedParagraph(paragraphs[i]).length < CHAPTER_PARAGRAPH_MIN_CHARS) continue;
      for (let j = i + CHAPTER_REPEAT_DISTANCE; j < paragraphs.length; j += 1) {
        if (normalizedParagraph(paragraphs[j]).length < CHAPTER_PARAGRAPH_MIN_CHARS) continue;
        const similarity = paragraphSimilarity(paragraphs[i], paragraphs[j]);
        if (similarity < CHAPTER_REPEAT_SIMILARITY) continue;
        issues.push({
          kind: 'repeat_paragraph',
          scope: 'chapter',
          beatIds: [beatOf(i), beatOf(j)].filter(Boolean),
          evidence: paragraphs[j].slice(0, 30),
          against: i,
          paragraph: j,
          similarity: Math.round(similarity * 100) / 100,
          blocking: true,
        });
        break;
      }
    }

    // 3. 同一天内时间档位倒退：席散之后又回到「当夜」，且没有回溯提示。
    let lastRank = 0;
    let lastIndex = -1;
    paragraphs.forEach((paragraph, index) => {
      const narration = stripQuotes(paragraph)
        .replace(TIME_AHEAD_RE, '')
        // 「墨是下午研的」「昨夜写的簿子」是在提较早的事物，
        // 不表示当前场景回到了那个时间。
        .replace(/(?:墨|纸|簿子|记录|字|痕迹|茶|水|饭)[^。；！？]{0,12}(?:是|为)?(?:清晨|清早|上午|中午|下午|傍晚|昨夜|昨晚|去年)(?:研|磨|写|记|剩|泡|煮|留|干)/g, '');
      if (!narration) return;
      if (DAY_RESET_RE.test(narration)) {
        lastRank = 0;
        lastIndex = index;
        return;
      }
      const hit = TIME_MARKERS.filter((marker) => marker.re.test(narration)).sort(
        (a, b) => b.rank - a.rank
      )[0];
      if (!hit) return;
      const explicitFlashback =
        FLASHBACK_HINT_RE.test(narration) || TIME_REVERSAL_RE.test(paragraph.trim());
      // 夜里写到清晨/上午是这一夜自然结束、进入第二天，不是时间倒回；
      // 只有「席散之后又回到当夜」这类同一天内的倒退才算倒序。
      if (lastRank >= NIGHT_RANK && hit.rank <= DAWN_MAX_RANK) {
        lastRank = 0;
        lastIndex = index;
        return;
      }
      if (lastRank && hit.rank <= lastRank - 2 && !explicitFlashback) {
        issues.push({
          kind: 'timeline',
          scope: 'chapter',
          beatIds: [beatOf(lastIndex), beatOf(index)].filter(Boolean),
          evidence: narration.slice(0, 30),
          against: lastIndex,
          paragraph: index,
          blocking: true,
        });
      }
      if (hit.rank > lastRank) {
        lastRank = hit.rank;
        lastIndex = index;
      }
    });

    // 4. 高确定性的称谓/时代用词错误。只放可直接证实的词，不替人工裁决
    // 「名押、纸张、印色」等缺乏依据的整套制度描写。
    const hasLivingFather =
      /(?:司马防|父亲|家父)[^。！？\n]{0,40}(?:赴郡|去郡|未归|回堡|回来|在世)/.test(body) ||
      /(?:父亲|家父)[^。！？\n]{0,24}(?:定下|留下|吩咐|说过)/.test(body);
    paragraphs.forEach((paragraph, index) => {
      const todayDay = paragraph.match(/今日(?:已是|是|为)?第([一二三四五六七八九十]+)日/);
      if (todayDay) {
        const otherDay = paragraphs.find((row, otherIndex) => {
          if (otherIndex === index) return false;
          const other = row.match(/今日(?:已是|是|为)?第([一二三四五六七八九十]+)日/);
          return other && other[1] !== todayDay[1];
        });
        if (otherDay) {
          issues.push({
            kind: 'setting_wording',
            scope: 'chapter',
            beatIds: [beatOf(index)].filter(Boolean),
            evidence: paragraph.slice(0, 40),
            paragraph: index,
            message: `同一章「今日第${todayDay[1]}日」与另一处「今日第…日」冲突；统一当前日期，若指不同日期必须写明过了一夜或另起一天`,
            blocking: true,
          });
        }
      }
      if (/(?:朝廷|司空府)[^。！？]{0,30}(?:符传|印)[^。！？]{0,30}(?:印有印的规矩|边有边的分寸)|边有边的分寸|印有印的规矩|报衔从来不会只报从事二字|司空府差人出外，报衔从来不会只报从事|从事上面还有掾、有属/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把印式、边栏分寸写成朝廷统一规定；改为人物对眼前实物的经验判断或怀疑，并说明具体看见的位置、印色或文字',
          blocking: true,
        });
      }
      if (/(?:司马懿|仲达)[^。！？\n]{0,24}(?:十一二|十二三|十三四|十五六|十六七|十七八)岁|(?:他|少年)[^。！？\n]{0,12}(?:才|年约|约莫)?(?:十一二|十二三|十三四|十五六|十六七)岁/.test(paragraph) && /司马懿|仲达/.test(paragraphs.slice(Math.max(0, index - 2), index + 1).join('\n'))) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '本章人物卡设定司马懿二十出头，不能写成十一二至十七八岁的少年；改为符合人物卡的年龄或删去具体岁数',
          blocking: true,
        });
      }
      if (/假司马是军中职|司空府征辟的掾属，从来不用这个衔|掾属[^。！？]{0,20}从来不用这个衔|如今敢借这个衔行走的，不是许都出来的，就是从邺城那边绕过来的|司空府出来的符传，绳结是单扣|双扣是别处旧例|绳结是单扣|双扣[^。！？]{0,12}旧例/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把“假司马”和司空府掾属的任衔关系、来路途经，或符传绳结单双扣说成绝对制度和非此即彼的事实；改为对报衔、文字、绳结和来路的具体怀疑',
          blocking: true,
        });
      }
      if (/朝廷符传的样式|司空府的印该落在哪一处|边栏该是什么成色|不是司空府该发出来的样式|(?:符传|印|边栏)[^。！？]{0,50}都有定例|都有定例[^。！？]{0,30}(?:符传|印|边栏)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把符传印位、边栏成色和统一样式说成可直接定罪的详细定制；改为父亲依据见过的实物谈个人经验，指出这一枚的新竹、浮印、描字等具体疑点，不下“不是司空府所发”的绝对结论',
          blocking: true,
        });
      }
      if (/(?:司马朗|伯达)[^。！？]{0,24}(?:我当年|当年|早年)[^。！？]{0,12}(?:在京兆|京兆任上)|符传的形制，我当年在京兆见过/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '本章曾任京兆尹、有京兆任职经历的是司马防，不能把这段经历写成司马朗亲眼所见；改为向父亲追问，或让司马防根据自己的旧见作出谨慎判断',
          blocking: true,
        });
      }
      if (/\b(?:the|and|with|this|that|from|not)\b/i.test(paragraph)) {
        issues.push({
          kind: 'prose_language',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '正文混入了英文单词或半句英文，必须改成通顺的中文，不能保留在交付稿中',
          blocking: true,
        });
      }
      if (/(?:司马懿|仲达)[^。！？\n]{0,52}(?:半大的身影|肩膀还没长开|身量还没长足|身量未足|尚未长成|比司马朗矮一个头|矮半个头|仰着脸说)|人群后头忽然挤过来一个半大的身影|(?:他|仲达)[^。！？\n]{0,24}(?:身量还没长足|身量未足|尚未长成|肩膀还没长开)|比司马朗小几岁，身量还没长足/.test(paragraph) ||
          (/(?:司马懿|仲达)[^。！？\n]{0,52}(?:十六|十七|十八|十九)岁(?:的身量|的少年|的年纪|[，,]\s*肩)|(?:司马懿|仲达)[^。！？\n]{0,24}(?:今年|年仅|只有|才|不过)(?:十六|十七|十八|十九)岁/.test(paragraph))) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '本章司马懿是二十出头的成年弟弟，不能写成肩膀未长成、挤在人群里看热闹的半大孩子；改为符合人物卡的言行和体态',
          blocking: true,
        });
      }
      if (/司空府里没这个名目|司空府[^。！？]{0,24}从没有[“"‘']?从事|掾属的符传上写的是[^。！？]{0,30}从没有|从事是州郡的称法/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不得把“司空府没有从事名目、从事只是州郡称法、符传职名必须如何写”当成已知官制；改为盘问其差遣、辟署来源和文书真伪，或说这些疑点需要核对',
          blocking: true,
        });
      }
      if (/二哥/.test(paragraph) && /司马懿|仲达|司马朗|伯达/.test(paragraphs.slice(Math.max(0, index - 2), index + 1).join('\n'))) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '本题司马朗是长子、司马懿是次子，司马懿应称司马朗为兄长或大哥，不能称“二哥”；核对兄弟排行后改写',
          blocking: true,
        });
      }
      if (/驿传验过|当地亭部引接|哪有揣着符传挨门讨荐书|符传由驿传/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把“驿传验过、亭部引接、不得持符传讨荐书”写成本题已知的统一制度并据此判定逾制；改为盘问其差遣、路线、荐书对象和符传来源，或说这些疑点需要核对',
          blocking: true,
        });
      }
      if (index > 0 && /两片木牍|把木牍|木牍上的字/.test(paragraph) &&
          /里头是纸卷|纸卷[^。！？\n]{0,24}(?:符传|文书)|(?:符传|文书)[^。！？\n]{0,24}纸卷/.test(paragraphs[index - 1]) &&
          !/(?:另一份|另一枚|换了一份|取出木牍|从匣中取出木牍)/.test(paragraph)) {
        issues.push({
          kind: 'prop_material',
          scope: 'chapter',
          beatIds: [beatOf(index - 1), beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          against: index - 1,
          blocking: true,
        });
      }
      if (/(?:父亲旧年存下|父亲[^。！？\n]{0,16}旧藏|前朝旧物|旧物)[^。！？\n]{0,60}纸色发黄|纸色发黄[^。！？\n]{0,30}前朝旧物/.test(paragraph)) {
        // 这里比较的是父亲旧藏的另一份文书，不是杜衡手中的木牍。
      } else if (/纸纹|吃进纸里|印泥吃进纸|纸面|纸色发黄/.test(paragraph) &&
          /(?:旧传|他那方印|符传|木牍|印色)/.test(paragraph) &&
          paragraphs.slice(0, index).some((row) => /(?:符传|木牍)[^。！？\n]{0,30}木牍|一片木牍|木牍[^。！？\n]{0,20}符传/.test(row)) &&
          !/父亲旧年存下的几道传|父亲[^。！？]{0,16}旧藏的几道传|(?:哨簿|夜哨簿|簿子)[^。！？\n]{0,24}(?:纸页|纸面|纸纹)|郡里|县里|里正|去年秋收|征夫|使者[^。！？\n]{0,20}(?:帛书|文书)|另一份|另一枚/.test(paragraph)) {
        issues.push({
          kind: 'prop_material',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          blocking: true,
        });
      }
      if (/从事这一级领的，边栏不该这么宽|从事[^。！？]{0,24}边栏不该这么宽|边栏不该这么宽|这是逾制，不是笔误/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把某一职级的边栏宽度和“逾制”说成无需核对的统一定制；改为与具体旧传旧样比较，指出可见差异，并说明仍需核对',
          blocking: true,
        });
      }
      if (/我见过的旧传，印都是压在字上的|旧传[^。！？]{0,24}印都是压在字上|符传背面落字，那是发文官署自己记的|背面落字[^。！？]{0,28}寻常传信不这么办|寻常传信不这么办|这不是寻常符传该有的样子，逾制了/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把“旧传印都压在字上、背面不能落字”等个人见闻扩大成普遍定制，并直接宣布逾制；只能写眼前实物与某人见过的旧样不合，具体指出差异，并明确需要核对旧传或发文官署',
          blocking: true,
        });
      }
      if (/凡过关津[^。！？]{0,48}(?:押|盖|验)[^。！？]{0,20}墨记|过关津[^。！？]{0,24}验过就押墨记|关津验讫的墨记[^。！？]{0,24}(?:总|都|必|例)|押在边角，一年半载，纸角总要起毛/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把关津验讫墨记的位置、纸角必然起毛、朱印一定沉或某类使者用不着符传写成统一制度；只说眼前实物与自己见过的某件旧样不同，疑似逾制，需取旧样或向官署核对',
          blocking: true,
        });
      }
      if (/西曹掌的是掾属的除授与考课|西曹[^。！？]{0,24}掌[^。！？]{0,20}(?:除授|考课)|西曹[^。！？]{0,12}管的是[^。！？]{0,20}考绩|从事后面跟着曹名|署衔都带职事|私辟[^。！？]{0,32}只写辟召[^。！？]{0,16}不写职事|从事[^。！？]{0,16}(?:必须|照例|都|向来)[^。！？]{0,12}(?:带曹名|跟着曹名|注明曹名)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把西曹职掌、从事必须带曹名或署衔必须带职事写成确定制度；只写眼前文书与个人旧样的一处具体差异，疑似逾制，需取旧样或向官署核对',
          blocking: true,
        });
      }
      if (/征辟掾属是私辟，用不着朝廷符传|司空府征辟掾属，是私辟，用不着朝廷的符传|私辟[^。！？]{0,32}用不着朝廷的?符传|私辟[^。！？]{0,32}(?:用不到|不该有|不能有|不配用)[^。！？]{0,16}朝廷符传|用了符传，就是奉了事的|奉事的人，骑从有数|骑从有数|印玺和从事的品级，对不上|印玺[^。！？]{0,20}(?:从事|品级)[^。！？]{0,16}(?:对不上|不合|不符)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把私辟与朝廷符传写成互斥，也不要捏造使者骑从数目、印玺与从事品级的对应制度；私辟掾属可以持朝廷符传。疑点只落在实物与个人旧样的具体差异上，写疑似逾制并需取旧样或向官署核对',
          blocking: true,
        });
      }
      if (/朝廷的传，印按在末尾|印按在末尾|年月日、使者名押|年月日[^。！？]{0,16}一样一样都写在明处|使者名押[^。！？]{0,20}(?:明处|格式|定制)|名押都跟着职事写|什么人押什么字，有定数|名押[^。！？]{0,20}(?:有定数|定例|固定位置)|押得太靠上[^。！？]{0,24}(?:职事|栏)|职事那一栏都盖住了|司空本人的名押|印下有[^。！？]{0,12}名押|名押[^。！？]{0,12}(?:写在印侧|在印侧|写在印下)|正经的传[^。！？]{0,30}名押|掾属[^。！？]{0,48}(?:例该|照例|应当|必须|向来)[^。！？]{0,24}(?:职事|差遣)[^。！？]{0,16}(?:一并写明|写在传|注明)|名号写进传里[^。！？]{0,24}例该与所领职事一并写明|私辟[^。！？]{0,48}(?:朝廷符传|名刺文书)[^。！？]{0,48}(?:从来不走一条路|不是一条路|不能同日而语|是两条路|互不相通)|朝廷符传[^。！？]{0,40}私辟[^。！？]{0,40}(?:不能|不得|不可|从来)|私辟的掾属[^。！？]{0,16}(?:用不到这样的传|不该有朝廷符传)|私辟[\s\S]{0,180}朝廷符传[\s\S]{0,100}从来不走一条路|这两样东西[^。！？]{0,12}从来不走一条路|私辟[^。！？]{0,80}(?:又随身带着|却带着|揣着)[^。！？]{0,24}朝廷的?符传[^。！？]{0,36}(?:就不对|不合|不妥|可疑)|(?:官署的差遣|私辟的路子|自辟的掾属)[^。！？]{0,60}朝廷的?符传[^。！？]{0,30}(?:凑在一处[^。！？]{0,12}就不对|就不对)|司空府的印，不是朝廷的|符传上盖的是司空府的印，不是朝廷的|窄了就是逾制|边栏窄[^。！？]{0,12}(?:就是|便是|即)逾制/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要新造“朝廷的传必须把印按在末尾、年月日和使者名押写在明处”等格式通例；只写眼前实物与司马防见过的某件旧传或旧样有一处具体差异，疑似逾制，仍须取旧传或向官署核对',
          blocking: true,
        });
      }
      const rankConclusion = paragraph.match(/.{0,40}逾(?:了)?制.{0,52}/s);
      if (rankConclusion && !issues.some((item) => item.kind === 'setting_wording' && item.paragraph === index)) {
        const context = rankConclusion[0];
        const guarded = /疑似|疑是|像是|似乎|可能|也许|或许|不敢|不能断定|不能断言|不能说|是否|有没有|未必|不算|算不上|并非|尚待|待核对|需核对|须核对|得拿旧|取旧传|向官署核对|的话|若|如果|倘若|即便|就算/.test(context);
        if (!guarded) {
          issues.push({
            kind: 'setting_wording',
            scope: 'chapter',
            beatIds: [beatOf(index)].filter(Boolean),
            evidence: paragraph.slice(0, 40),
            paragraph: index,
            message: '不要把“逾制”作为已经坐实的结论直接说出；只能写与见过的旧样不合、疑似逾制，并保留取旧传或向官署核对的余地',
            blocking: true,
          });
        }
      }
      if (/司空印压的是中缝|四角有骑缝的半印|从尚书台一路发下来|朝廷符传[^。！？]{0,40}(?:中缝|骑缝|半印|尚书台)|整印落在纸当中|见过的传，印都压在骑缝上|旧传[^。！？]{0,24}印都压在骑缝上|印都压在骑缝上/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把“司空印压中缝、四角骑缝半印、由尚书台发放”等具体印式和发放流程写成朝廷定制；改为司马防根据旧传或眼前细节提出疑点，并明确哪些仍需核对',
          blocking: true,
        });
      }
      if (/司空府私辟掾属[^。！？]{0,50}从来只署|从来只署[“"‘']?从事|辟书年月|若在从事前头还压着别的官称[^。！？]{0,24}就是逾制|朝廷行下州郡的制|这是朝廷行下州郡|不是辟召掾属该用的|印不过方寸|印面也高出一线/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '私辟可以写，但“从来只署从事两字、后随辟书年月、前加某官称就是逾制”并非本题给定制度；不要用条件句替实物定罪。改为父亲指出眼前某处与旧传旧样不合、疑似逾制，并说明仍需核对',
          blocking: true,
        });
      }
      if (!/不是说这叫逾制|不能仅凭这一处就说这叫逾制|是否逾制尚待核对|疑似逾制/.test(paragraph) && /名押该随着职事写|名押[^。！？]{0,20}(?:应当|该|必须|照例)[^。！？]{0,16}随着职事|出府时都留了底|出府[^。！？]{0,16}(?:都|照例|必须)留底|往南去的传[^。！？]{0,24}都有簿子记着|若真是司空府的东西，不该是这么个制法|不该是这么个制法|这叫逾制|这便是逾制|就是逾制|旧传的印吃进纸里|旧传[^。！？]{0,20}印(?:都|总|向来)?吃进纸里|旧传[^。！？]{0,24}印色总归要沉一些|印色总归要沉一些|边上会洇出一线淡红|符传揣在身上[^。！？]{0,24}该是软塌塌、起毛边|年月久了会洇开一圈|边角先起毛|你说的这个，是临时压上去的|这是临时压上去的|朝廷的传，多是旧传转给|旧传转给|印是年年补盖|一层压一层，颜色发暗|从事[^。！？]{0,28}不该这么落笔|这不是从事该用的|印该是旧印|压得深，边栏有磨出来的白口|从事是州部所命|一个印是不能并着写|两样东西，一个印|什么品秩配什么印|从事的秩，用不到这样的印|差半寸都看得出来|署押没有这么用|押都是简笔|压在名侧，不压名底|花押[^。！？]{0,28}(?:必须|都是|从来|不能)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把“旧传转给、年年补盖、印色必须发暗、从事职名不能这样写”当成统一制度；只能写与某人见过的旧样或具体实物的差异，并明确仍需核对，不能先定罪再补一句记不真切',
          blocking: true,
        });
      }
      if (/那符传的行款逾了制|行款逾了制|文书上的自称，不是寻常差使该有的写法|自称[^。！？]{0,16}不是寻常差使该有的写法/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要在未写出具体原文和可靠比对依据时，直接断言符传行款、自称或差使等级逾制；让司马防指出奉差/奉召、印色、名押、来源等可追问的疑点，并说需要核对旧传，不能把个人旧见当成统一制度',
          blocking: true,
        });
      }
      if (/私传上盖府印|正经传是朝廷给的，司空府没这个权|司空府没这个权|验传只认郡城旧印的形制|只认郡城旧印/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '本题明确朝廷符传须有司空印玺，不能把府印与朝廷正式符传对立，也不能把郡城旧印写成唯一核验标准；改为核对印色、名押、职名、行程和文书来源，疑难处表示需要找人核验',
          blocking: true,
        });
      }
      if (/西曹不掌这个|长吏用的是一种，掾属用的是另一种|长吏[^。！？]{0,20}掾属[^。！？]{0,20}(?:形制|符传)|报的是从事，用的却是长吏的形制|用的却是长吏的形制|边栏是有尺寸的，职名与差遣也须相称/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把长吏、掾属的符传形制差别和“从事用长吏形制即逾制”写成确定制度；改为对所见尺寸、文字、印色、报衔和行程的具体怀疑，或明确说需要找见过旧传的人核对',
          blocking: true,
        });
      }
      if (/获嘉城外的渡口叫白马津|白马津[^。！？]{0,20}获嘉|获嘉[^。！？]{0,20}白马津|过亭[^。！？]{0,40}(?:要|得|必须)[^。！？]{0,24}(?:带|有)[^。！？]{0,16}(?:县里的东西|凭据)|从获嘉往这边走[^。！？]{0,70}(?:要过亭|要过河)[^。！？]{0,70}(?:县里的东西|路上过的凭据)|外郡逃难的人[^。！？]{0,20}拿不到这样的传|不是官用麻纸|官用麻纸|朱印也该是沉的|印也该是沉的|不是征辟的文书，也不是传车，用不着符传|不是[^。！？]{0,16}传车[^。！？]{0,12}用不着符传|官府[^。！？]{0,16}(?:必须|应当|照例)[^。！？]{0,12}麻纸/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不要把白马津的位置、过亭验传细则或“官用文书必须用麻纸”写成确定制度；改为盘问具体路线、渡水和所见文书，纸色等差异只作为个人旧样比较，仍需向官署或见过旧传的人核对',
          blocking: true,
        });
      }
      if (hasLivingFather && /先父/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '父亲仍在世并回堡，不能称「先父」；改为「父亲」或「家父」',
          blocking: true,
        });
      }
      if ((/(?:建安五年|建安|官渡)/.test(`${era}\n${body}`) || /(?:袁本初|袁绍|曹公|司空府|河内|温县)/.test(body)) && /门下省/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '建安五年通常称尚书台，不称后来的「门下省」；删除该机构名或改为不写具体官署',
          blocking: true,
        });
      }
      if (/(?:符传|官纸|牒尾|牍尾|印|边栏|府传)[^。！？]{0,70}(?:印该压在骑缝|印必须压在骑缝|一半在官纸|一半在牒尾|印是有常式的|四边留白有分寸|边栏是双线的|印在牍尾|牍首单线|这不是司空府该有的样子|府里自发的传|宽出一指[^。！？]{0,16}(?:朝廷|逾制)|宽出一指，那是朝廷符传的样式)|宽出一指，那是朝廷符传的样式|府里自发的传/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '骑缝用印、印式大小及「一半官纸、一半牒尾」不是本题可坐实的统一制度；改为人物对眼前印色、位置或文书形制的经验判断，不断言朝廷定制',
          blocking: true,
        });
      }
      if (/(?:司空府[^。！？]{0,30}(?:没有从事|不叫从事|这一层[^。！？]{0,8}叫掾)|从事是州郡辟的)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '不能绝对断言司空府不设从事或只能称掾；改为质疑来客报称与本人行止、差遣不符，或删去具体职名制度判断',
          blocking: true,
        });
      }
      const sizeUnknown = /(?:印多大|印的大小|尺寸)[^。！？\n]{0,24}(?:说不上来|不知道|没看清|未能看清|无从判断)/.test(body);
      if (sizeUnknown && /(?:照你说的|按你说的)[^。！？]{0,30}(?:比常制大|大出一圈|尺寸不合|过大)/.test(paragraph)) {
        issues.push({
          kind: 'setting_wording',
          scope: 'chapter',
          beatIds: [beatOf(index)].filter(Boolean),
          evidence: paragraph.slice(0, 40),
          paragraph: index,
          message: '前文已说不知道印的大小，后文不能用「照你说的比常制大一圈」作证据；改为依据确实看见的印色、文字、纸质、渡口或言辞破绽，或在前文补明观察到的尺寸',
          blocking: true,
        });
      }
    });

    // 5. 人物/地点/动作三元组重合：只作警告，误报不阻断交付。
    const names = (characters || []).map((name) => String(name || '').trim()).filter(Boolean);
    if (names.length) {
      // 外出未归是明确状态；若同一章后文突然在堡内行动，却始终没有回堡、
      // 到场或进门的过渡，提示人物位置跳跃。先只做警告，避免漏掉倒叙/转述。
      for (const name of names) {
        if (!name || name.length < 2) continue;
        let awayAt = -1;
        paragraphs.forEach((paragraph, index) => {
          if (awayAt >= 0 && index <= awayAt) return;
          const awayMatch = paragraph.match(
            new RegExp(`${name}([^。！？]{0,60}?)(?:赴|去|往|到)([^。！？]{0,24}?(?:未归|未回|不在堡|不在家))`)
          );
          const directAway = new RegExp(`${name}[^。！？]{0,24}(?:未归|未回|不在堡|不在家)`).test(paragraph);
          const anotherActor = awayMatch
            ? names.some((other) => other !== name && awayMatch[1].includes(other))
            : false;
          if ((awayMatch && !anotherActor) || (!awayMatch && directAway)) {
            awayAt = index;
            return;
          }
          if (awayAt < 0) return;
          const returned = new RegExp(
            `(?:${name}|父亲|家父|他(?!们))[^。！？]{0,28}(?:回堡|归堡|回到堡|进了堡|进堡|进门洞|下车|翻身下马|快步走进|走进门楼下|从郡城回来|连夜赶回)|(?:回堡|归堡|回到堡|翻身下马|连夜赶回)[^。！？]{0,16}(?:是|正是|乃是)?${name}`
          ).test(stripQuotes(paragraph));
          if (returned) {
            awayAt = -1;
            return;
          }
          const presentAction = new RegExp(`${name}[^。！？]{0,24}(?:走到|站在|坐下|开口|说|问|按住|接过)`).test(stripQuotes(paragraph));
          if (presentAction) {
            issues.push({
              kind: 'location_jump',
              scope: 'chapter',
              beatIds: [beatOf(awayAt), beatOf(index)].filter(Boolean),
              evidence: paragraph.slice(0, 30),
              against: awayAt,
              paragraph: index,
              blocking: false,
            });
          }
        });
      }
      const fingerprint = (paragraph) => {
        const narration = stripQuotes(paragraph);
        const cast = names.filter((name) => narration.includes(name));
        const places = PLACE_TOKENS.filter((token) => narration.includes(token));
        const actions = ACTION_TOKENS.filter((token) => narration.includes(token));
        return { cast, places, actions };
      };
      for (let i = 0; i < paragraphs.length; i += 1) {
        if (countWords(paragraphs[i]) < CHAPTER_TRIPLE_MIN_CHARS) continue;
        const left = fingerprint(paragraphs[i]);
        if (left.cast.length < 2) continue;
        for (let j = i + 4; j < paragraphs.length; j += 1) {
          if (countWords(paragraphs[j]) < CHAPTER_TRIPLE_MIN_CHARS) continue;
          const right = fingerprint(paragraphs[j]);
          const cast = right.cast.filter((name) => left.cast.includes(name)).length;
          const places = right.places.filter((token) => left.places.includes(token)).length;
          const actions = right.actions.filter((token) => left.actions.includes(token)).length;
          if (cast < 2 || places < 1 || actions < 3) continue;
          issues.push({
            kind: 'repeat_triple',
            scope: 'chapter',
            beatIds: [beatOf(i), beatOf(j)].filter(Boolean),
            evidence: paragraphs[j].slice(0, 30),
            against: i,
            paragraph: j,
            blocking: false,
          });
          break;
        }
      }
    }

    // 5. 入场顺序倒退：前文已经进场的人，后文又从门外被叩门、引入或求见。
    const castNames = (characters || [])
      .map(normalizeEntityName)
      .filter((name) => name.length >= 2);
    const narrations = paragraphs.map((paragraph) => stripQuotes(paragraph));
    // 没有人物卡时，也认「一身皂衣」这类衣着代称；人物卡与代称统一成一个身份键。
    const knownNames = [...castNames];
    for (const narration of narrations) {
      for (const costume of costumeActors(narration)) {
        if (!knownNames.some((name) => identityKey(name) === identityKey(costume))) {
          knownNames.push(costume);
        }
      }
    }
    for (let j = ENTRY_MIN_DISTANCE; j < paragraphs.length; j += 1) {
      const narration = narrations[j];
      if (!narration) continue;
      // 明确是另一个人，或这一段本身是回溯，就不算重复入场。
      if (OTHER_PERSON_RE.test(narration)) continue;
      // 已随人到了门外，再明确写“转身进门/回屋取物”是合理往返，
      // 不是把已经入场的人再次从门外通报或引入。
      if (/转身进门|返身进门|回[^\n。！？]{0,8}(?:取|拿)[^\n。！？]{0,12}(?:簿|文书|符传)|进门[^。！？]{0,16}(?:取|拿)/.test(narration)) continue;
      if (FLASHBACK_HINT_RE.test(narration) || TIME_REVERSAL_RE.test(paragraphs[j].trim())) continue;
      const present = knownNames.filter((name) => textHasIdentity(narration, name));
      for (const actor of entryActors(narration, present, paragraphs[j])) {
        // 这一段里他已经离场（或被送出去），再进来是合理的。
        if (hasExitEvidence(narration, actor.name)) continue;
        let duplicate = null;
        for (let i = j - ENTRY_MIN_DISTANCE; i >= 0; i -= 1) {
          if (FLASHBACK_HINT_RE.test(narrations[i])) continue;
          if (!hasInsideEvidence(narrations[i], actor.name, paragraphs[i], knownNames)) continue;
          const shifted = paragraphs
            .slice(i + 1, j + 1)
            .some(
              (paragraph) =>
                SCENE_SHIFT_RE.test(paragraph.trim()) ||
                DAY_RESET_RE.test(paragraph) ||
                TIME_REVERSAL_RE.test(paragraph.trim())
            );
          const left = paragraphs
            .slice(i, j)
            .some((paragraph, offset) => hasExitEvidence(narrations[i + offset], actor.name));
          // 中间有离场或转场时，更早的在场证据也救不回来，直接停。
          if (shifted || left) break;
          duplicate = i;
          break;
        }
        if (duplicate === null) continue;
        // 同一个人在同一段或相邻段被不同说法重复指认，只报一次。
        if (
          issues.some(
            (issue) =>
              issue.kind === 'repeat_entry' &&
              issue.paragraph === j &&
              issue.against === duplicate
          )
        ) {
          continue;
        }
        issues.push({
          kind: 'repeat_entry',
          scope: 'chapter',
          beatIds: [beatOf(duplicate), beatOf(j)].filter(Boolean),
          evidence: String(actor.evidence || '').slice(0, 30),
          against: duplicate,
          paragraph: j,
          name: actor.name,
          blocking: true,
        });
      }
    }

    // 6. 道具递接：已递还/被收好的符传、文书，不能无交接又回到原持有人手里。
    issues.push(
      ...findPropHandoffIssues({
        paragraphs,
        narrations,
        castNames: knownNames,
        beatOf,
      })
    );
    issues.push(...findPropMaterialIssues({ paragraphs, narrations, beatOf }));
    issues.push(...findCountRecordIssues({ paragraphs, beatOf }));
  }
  for (let i = issues.length - 1; i >= 0; i -= 1) {
    const issue = issues[i];
    if (!Number.isInteger(issue.paragraph)) continue;
    const row = paragraphs[issue.paragraph] || '';
    const recent = paragraphs.slice(Math.max(0, issue.paragraph - 6), issue.paragraph + 1).join('\n');
    if ((issue.kind === 'prop_handoff' || issue.kind === 'prop_material') &&
        (/^(?:夜哨簿是|哨簿是)/.test(row) ||
        (/写到符传|记到符传|符传形制，待父亲验/.test(row) && /笔尖在木牍|夜哨簿|哨簿/.test(recent)))) {
      issues.splice(i, 1);
      continue;
    }
    if (/张邈|主簿/.test(recent) && /张邈进了门洞|这张传纸/.test(row)) {
      issues.splice(i, 1);
      continue;
    }
    if (issue.kind === 'prop_handoff' && issue.prop === '符传') {
      const firstSentence = row.split(/(?<=[。！？])/)[0] || row;
      if (!/符传|杜衡/.test(firstSentence) && /木牍/.test(row) &&
          /(?:一页一页翻|翻到最末一行|把木牍合上|重新用麻绳绕好|双手递上去)/.test(row) &&
          /(?:夜哨簿|哨簿|簿子|翻到最末一行)/.test(recent)) {
        issues.splice(i, 1);
      }
    }
  }
  return {
    issues,
    blocking: issues.filter((issue) => issue.blocking),
    warnings: issues.filter((issue) => !issue.blocking),
  };
}

/**
 * 连续性问题的位置指纹。
 *
 * 改写后证据原句常常也跟着变，不能用 evidence 判断「是不是同一个问题」；
 * 否则同一段反复修改会被误认成不断引入新问题。优先用问题涉及的节拍，
 * 没有节拍表时才退回证据文本。
 */
function continuityEvidenceKey(issue) {
  return `${issue && issue.kind ? issue.kind : ''}|${String((issue && issue.evidence) || '')
    .replace(/\s+/g, '')
    .slice(0, 40)}`;
}

function sameContinuityIssue(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  // 未被这次改写碰到的问题，段号可能因别段增删而移动，用证据认领。
  if (continuityEvidenceKey(left) === continuityEvidenceKey(right)) return true;
  // 同一条问题正在被改写时，原句会变、段号不变；仍算旧问题，
  // 不能因为模型换了一种说法但还没改干净，就把这次尝试当成新增问题回滚。
  return (
    Number.isInteger(left.against) &&
    Number.isInteger(left.paragraph) &&
    left.against === right.against &&
    left.paragraph === right.paragraph
  );
}

/**
 * 找出修改后多出来的阻断项。
 * 旧问题按「同类同证据」或「同类同位置」一对一认领，剩下的才是新增。
 */
function diffContinuityIssues(beforeIssues = [], afterIssues = []) {
  const unused = [...(beforeIssues || [])];
  const introduced = [];
  for (const issue of afterIssues || []) {
    const matchIndex = unused.findIndex((old) => sameContinuityIssue(old, issue));
    if (matchIndex >= 0) unused.splice(matchIndex, 1);
    else introduced.push(issue);
  }
  return introduced;
}

/**
 * 定点删掉后出现的整段重演。
 *
 * 只删 issue.paragraph（后出现的那段），不删 against：
 * 前一段通常是事件第一次发生的位置，后一段才是重复写出来的副本。
 * 末段可能承担章末钩子，受保护段落可能是作者原文，这两种都不删，
 * 留给模型改写或最终拦截。每次删除后重新检测，因为段号会前移。
 */
function removeRepeatedParagraphs({
  plan,
  body,
  characters = [],
  protectedText = '',
} = {}) {
  let text = String(body || '');
  const removed = [];
  const isProtected = (paragraph) =>
    Boolean(protectedText) && String(protectedText).includes(paragraph);

  let report = detectChapterContinuityIssues({ plan, body: text, characters });
  const initialCount = splitParagraphs(text).length;

  // 每轮最多删一段；正常几轮内结束，上限只防检测器与删除条件互相矛盾。
  for (let guard = 0; guard <= initialCount; guard += 1) {
    const paragraphs = splitParagraphs(text);
    const candidates = report.blocking
      .filter((issue) => issue.kind === 'repeat_paragraph')
      .filter((issue) => Number.isInteger(issue.paragraph))
      .filter((issue) => issue.paragraph >= 0 && issue.paragraph < paragraphs.length)
      // 末段不删：它可能是本章唯一的钩子段。
      .filter((issue) => issue.paragraph < paragraphs.length - 1)
      .filter((issue) => !isProtected(paragraphs[issue.paragraph]))
      .sort((a, b) => a.paragraph - b.paragraph);

    if (!candidates.length) break;
    const issue = candidates[0];
    const index = issue.paragraph;
    const [removedText] = paragraphs.splice(index, 1);
    removed.push({
      paragraph: index,
      text: removedText,
      beatId: Array.isArray(issue.beatIds) ? issue.beatIds[issue.beatIds.length - 1] || '' : '',
      evidence: issue.evidence || '',
    });
    text = paragraphs.join('\n\n');
    report = detectChapterContinuityIssues({ plan, body: text, characters });
  }

  return {
    text,
    removed,
    // 因为位于末段或受保护而没有删成的重复项，交给后续模型改写。
    deferred: report.blocking.filter((issue) => issue.kind === 'repeat_paragraph'),
    report,
  };
}

/**
 * 把删掉的段落同步回分段分组，避免下一轮重写又拿旧分组当底稿。
 * 只在问题对应的节拍组里删同一段，尽量不碰其他组。
 */
function removeParagraphsFromGroups(groups, removed = []) {
  if (!Array.isArray(groups) || !removed.length) return groups;
  const rowsByGroup = groups.map((group) => splitParagraphs(group.content));
  const changed = new Set();

  for (const item of removed) {
    if (!item || !item.text) continue;
    // 从后往前找：要删的是后出现的重演，不能因为两段文字相同就把
    // 第一次出现的原文删掉。每个 removed 只消费一个分组中的一段。
    for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
      const group = groups[groupIndex];
      const beatMatch = !item.beatId || (group.beatIds || []).includes(item.beatId);
      if (!beatMatch) continue;
      const rows = rowsByGroup[groupIndex];
      const index = rows.findLastIndex((row) => row === item.text);
      if (index < 0) continue;
      rows.splice(index, 1);
      changed.add(groupIndex);
      break;
    }
  }

  return groups.map((group, index) =>
    changed.has(index)
      ? { ...group, content: rowsByGroup[index].join('\n\n') }
      : group
  );
}

const CONTINUITY_LABELS = Object.freeze({
  repeat_quote: '同一句对白在不同位置重复出现',
  repeat_paragraph: '整段情节或表述重演',
  timeline: '同一天内的场景时间倒退',
  repeat_entry: '已经进场的人又被从门外通报或引入',
  prop_handoff: '道具已经递出或被别人收好，又无交代地回到原持有人或换到另一人手里',
  prop_material: '同一件道具的材质前后写成了不同东西',
  count_mismatch: '同一份记录里的数量前后不一致',
});

/**
 * 生成交付前连续性修复指令。
 *
 * 每个问题都把「第一次出现」和「后出现」两侧原文交给模型，
 * 允许同时改两侧：只改被点名的后一段，模型往往不知道要和哪一句统一。
 * 返回 indexes 供路由过滤越权段落，模型不能借机重写全章。
 */
function buildContinuityRevisionInstruction({ body, issues = [], round = 1 } = {}) {
  const paragraphs = splitParagraphs(body);
  const indexes = new Set();
  const blocks = [];

  (issues || []).forEach((issue, issueIndex) => {
    const pair = [issue.against, issue.paragraph].filter(
      (index) => Number.isInteger(index) && index >= 0 && index < paragraphs.length
    );
    // 称谓/时代用词等单段问题只有 paragraph，没有对照组 against。
    if (!pair.length && Number.isInteger(issue.paragraph)) pair.push(issue.paragraph);
    for (const index of pair) indexes.add(index);
    const [first, second] = pair;
    const requirement =
      issue.kind === 'setting_wording'
        ? `要求：${issue.message || '修正这处称谓或时代用词'}；只改错词，保留原句的情节、信息和语气。`
        : issue.kind === 'repeat_entry'
        ? '要求：前文已经写明这个人进了场，后文不能再让他从门外被通报、叩门或引入；' +
          '把后文改成他进场之后的后续动作，或在前文补出他离场、再次到场的交代。保留有效信息，不要把同一场戏再复述一遍。'
        : issue.kind === 'prop_handoff'
          ? '要求：这件道具已经递出、递还或被对方收好，后文不能在没有再次交接的情况下回到原持有人或换到另一个人手里；' +
            '保留必要信息，把后文改成当前持有人的动作，或补出一次明确的接过、取回。'
          : issue.kind === 'prop_material'
            ? '要求：同一件符传/文书的材质必须统一（木牍、纸、帛不能无解释地互换）；' +
              '把后文与前文统一成同一种载体，若确有两件，必须写明是另一件。'
            : issue.kind === 'count_mismatch'
              ? `要求：同一份夜哨记录中的${issue.prop || '数量'}必须统一（前文${issue.fromCount}，后文${issue.toCount}）；` +
                '核对两侧原文，把错误的一处改成同一数字，或明确写出后续新增/更正及依据。'
              : '要求：判断哪一处是重复或时间错误，统一两侧的说法；保留有效信息，不要把同一场戏再复述一遍。';
    blocks.push(
      [
        `问题 ${issueIndex + 1}：${CONTINUITY_LABELS[issue.kind] || issue.kind}`,
        `位置：${first === second || second === undefined ? `第 ${first} 段（从 0 开始）` : `第 ${first} 段与第 ${second} 段（从 0 开始）`}`,
        first === undefined ? '前文：（未提供）' : second === undefined || first === second ? `问题段落 ${first}：\n${paragraphs[first]}` : `前文第 ${first} 段：\n${paragraphs[first]}`,
        second !== undefined && second !== first ? `后文第 ${second} 段：\n${paragraphs[second]}` : '',
        requirement,
      ].join('\n\n')
    );
  });

  const sortedIndexes = [...indexes].sort((a, b) => a - b);
  return {
    indexes: sortedIndexes,
    instruction: [
      `你是长篇小说 continuity 修稿员，现在是第 ${round} 轮交付前修复。`,
      '下面是全章检查确认的重演、复读对白、重复入场、道具递接矛盾或时间倒序。请做最小范围修改，让正文可以连续阅读。',
      '',
      '硬性约束：',
      '1. 只能修改下列段号中的段落，不得改动其他段落，不得增删段落。',
      '2. revisions 的 paragraphIndex 只能来自这些段号：' +
        (sortedIndexes.length ? sortedIndexes.join('、') : '（无）'),
      '3. 每段改后字数控制在原文 ±30% 内；不得新增原文没有的人名、地名、道具或史实。真实官制、印色、印的尺寸边栏、名押、文书材质和验伪流程没有可靠依据时，只能写成人物的经验判断或怀疑，不得改成朝廷统一规定；不得断言某府公文必须有名押、特定纸张或统一裁边。',
      '4. 重复对白要换成符合当前交锋的新台词，或改成动作、神态与叙述；时间错误要改成顺叙或给出明确的回溯提示；重复入场要改成进场之后的后续动作，或补出离场与再次到场的交代；道具矛盾要统一成同一个持有人和同一种材质，或补出明确的再次交接/另一件道具。',
      '5. 两侧确实矛盾时，可以同时给两侧 revisions，但必须统一到同一套事实。',
      '6. 只输出 JSON：{"revisions":[{"paragraphIndex":0,"text":"改后的整段","reason":"一句话"}]}',
      '',
      ...blocks,
    ].join('\n\n'),
  };
}

/** 写手一次最多问几个问题；每章只有一次提问机会。 */
const MAX_WRITER_QUESTIONS = 3;

/** 每个问题最多保留几个候选答案；作者始终可以自由输入。 */
const MAX_WRITER_QUESTION_OPTIONS = 4;

/**
 * 写手提问的规则文本。
 *
 * 提问是兜底，不是默认动作：能按现有材料合理虚构的就直接写。
 * 只有缺了关键事实就写不下去、或硬写必然写错时，才停下来问。
 * 每章最多一次、最多三个问题，问完必须写。
 */
function buildAskRules(allowAsk = true) {
  if (!allowAsk) {
    return [
      '## 不得提问',
      '- 作者已经补充过事实，本章直接写完，不得返回 action="ask"，也不得再问任何问题。',
    ].join('\n');
  }
  return [
    '## 信息不足时可以提问（每章最多一次）',
    '- 默认直接写：能按题面、节拍表、人物卡和史实锚点合理虚构的，一律虚构，不要为了稳妥而问。',
    '- 只有缺了关键事实就写不下去、或硬写必然写错时，才停下来提问；例如关键人物此行的具体要求、某件道具的材质、某个地点的方位。',
    '- 提问时不要写正文：action 固定为 "ask"，content 留空，questions 给 1–3 个问题。',
    '- 每个问题写清「缺的是什么」和「为什么缺了写不了」；options 给 2–3 个候选答案（id 用 A/B/C，label 写完整答案），作者也可以自由输入。',
    '- 不要问题面、节拍表、人物卡、史实锚点里已经写过的内容，也不要在问题里暗示你猜的答案。',
    '- 提问后作者会回答；本章只有这一次机会，拿到答案必须一次写完，不得再问。',
  ].join('\n');
}

/**
 * 把模型返回的提问归一化成面板能直接渲染的形状。
 *
 * 模型给的字段名不稳（question/q/text，options 可能是字符串数组），
 * 这里统一成 { id, question, options:[{id,label}] }；问题为空的一律丢掉，
 * 一个问题都没有就返回 null——那说明模型不是真的在提问，按没内容处理。
 */
function parseWriterAsk(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  if (String(parsed.action || '').trim() !== 'ask') return null;

  const raw = Array.isArray(parsed.questions) ? parsed.questions : [];
  const questions = [];
  for (const item of raw) {
    if (questions.length >= MAX_WRITER_QUESTIONS) break;
    if (!item || typeof item !== 'object') continue;
    const question = String(item.question || item.q || item.text || '').trim();
    if (!question) continue;

    const rawOptions = Array.isArray(item.options) ? item.options : [];
    const options = [];
    for (const option of rawOptions) {
      if (options.length >= MAX_WRITER_QUESTION_OPTIONS) break;
      let id = '';
      let label = '';
      if (typeof option === 'string') {
        label = option.trim();
      } else if (option && typeof option === 'object') {
        id = String(option.id || '').trim();
        label = String(option.label || option.text || '').trim();
      }
      if (!label) continue;
      options.push({ id: id || String.fromCharCode(65 + options.length), label });
    }

    questions.push({
      id: `Q${questions.length + 1}`,
      question,
      options,
    });
  }

  return questions.length ? { questions } : null;
}

/**
 * 某一组的起稿指令。
 *
 * 完整节拍表已经在 system 里（每次调用都会带上），所以这里不再重贴 JSON，
 * 只标清楚「本组写哪几拍、哪些已写完、哪些还没到」。
 */
function buildSegmentInstruction({
  plan,
  group,
  groups,
  tail = '',
  brief = null,
  ledger = null,
  context = null,
  allowAsk = true,
  profile = DEFAULT_PROFILE,
}) {
  const completed = groups
    .filter((g) => g.index < group.index)
    .flatMap((g) => g.beatIds);
  const later = groups
    .filter((g) => g.index > group.index)
    .flatMap((g) => g.beatIds);
  const briefBlock = briefWriterBlock(brief);
  const avoidBlock = avoidRepeatBlock(plan);
  const ledgerText = ledgerBlock(ledger);
  // 篇幅只是软提示：给全章一个大致区间，不给本组配额，也不做门禁。
  const bandLow = Math.round((profile.chapterWords * 0.9) / 100) * 100;
  const bandHigh = Math.round((profile.chapterWords * 1.1) / 100) * 100;
  const runawayMax = Number(profile.runawayMaxChars) > 0
    ? profile.runawayMaxChars
    : MAX_CHAPTER_CHARS;

  const lines = [
    `## 分段写作任务（第 ${group.index + 1}/${groups.length} 组）`,
    `完整节拍表见 system 中的「本章节拍表」，全章共 ${plan.beats.length} 拍。`,
    `本组只写这几拍：${group.beatIds.join('、')}（${group.beats.map((b) => b.type).join('、')}）。`,
    completed.length
      ? `已经写完：${completed.join('、')}。不要重复它们，也不要用一句话概括它们。`
      : '这是本章的第一组，还没有已写正文。',
    later.length ? `后面才写：${later.join('、')}。不要提前写，更不要把全章收束在这里。` : '',
    avoidBlock || null,
    '',
    group.index === 0 ? OPENING_CONTRACT : null,
    group.index === 0 ? '' : null,
    buildBoundaryBlock({ group, groups }),
    '',
    completed.length ? buildHandoffRules({ from: '上一组' }) : '',
    '',
    '## 写作口径',
    '把每一拍的四件事讲清楚：谁做出了选择、他选了什么、他为此放弃了什么、读者读完新知道了什么。',
    '讲清楚就停：不要为凑字数拉长，也不要把同一件事换个说法再讲一遍。',
    `篇幅只是软提示：全章大致 ${bandLow}–${bandHigh} 字（含标点），写不到不必硬凑；${runawayMax} 字以上会被截断。`,
    '',
    '【本题史实硬边界】① 私辟与朝廷符传不是互斥关系；“私辟掾属却持有朝廷符传”本身不是疑点，更不能据此定罪。② 不得声称旧传的印都压在骑缝、中缝或末尾，也不得新造名押、边栏、尺寸、官称必须连同职事写明、发放流程等统一制度；只能写“我见过的某件旧传/旧样与此处不同”，并明确仍需取旧样或向官署核对。③ 章末真使者必须当面说出一个具体要求，例如征辟、交兵、随军、输粮、站队或到郡城说明；“要的不止一封荐书”“总得有个说法”这类空泛话不算完成。④ 同一夜的门规必须一致：若已明确“可入前门洞、不得越内墙”，后文不能无说明改成“外人进不得门洞、只可门外递话”。',
    '',
    '真实官制、印色、压印位置、骑缝或半印、印的尺寸与边栏、名押、文书材质、发放与验伪流程、驿传亭部接引，没有可靠依据时，只能写成人物对眼前实物的经验判断、疑点或待核对事项，不得写成朝廷统一规定，也不得据此直接定罪；尤其不能新造“司空印必须压中缝、四角有半印、由某台统一发放、使者必须由驿传验看和亭部接引、持传讨荐书即逾制”等规则。私辟与朝廷符传不能写成互斥或高低等级；二者都可能涉及司空印，不能以“私辟从事却持有朝廷符传”本身作为逾制依据。认出“逾制”的不对劲时，要写出前文具体可见的异常，并让人物说明这是与他见过的旧传或旧样不合、疑似逾制，仍需核对，而不是背诵整套定制。该识别必须在父亲复核符传那一拍明确落到正文，不能只写“印色新、不像逃难的人”就代替“符传本身可疑或疑似逾制”。同一件道具的材质和持有关系必须前后一致；同一卷符传已经递还、对方已经接过或收入袖中，下一段不能再次写“把符传递回去”，也不能重演同一次递交，只能写之后的对话或回忆。杜衡的符传与司马家的夜哨簿是两件东西，夜哨簿可以是木牍，但不能因此把杜衡的符传也写成木牍。杜衡符传一旦选定纸、帛或木牍，同一次验看、收回、记录和父亲复核都不得无交代换材；文书、簿册递还给谁，之后就由谁持有，换人时必须明写重新接过或取回。同一卷符传不能先由老苍头接过，下一段又写成杜衡首次从袖中取出递给司马朗；若确需更换持有人，先写老苍头退还、杜衡取回或转递。杜衡进入前门洞后，没有明写退出，不能再次迈进门洞或回到门外；也不能把已进入前门洞的人追述成‘一夜没进来’，若想说他未入内院，必须写明‘未进内墙/未入堡内’。前文已到二更或三更，随后记录同一夜刚发生的来客到达，不能倒记成更早的戌时、亥时；若确为追记入夜时的旧信息，必须明写“补记、追记”及相应时间。',
    '',
    briefBlock,
    briefBlock ? '' : null,
    handoverOnceRule(brief, group),
    handoverOnceRule(brief, group) ? '' : null,
    '## 本组要写清的事',
    beatSummary(group.beats),
    '',
    ledgerText,
    ledgerText ? '' : null,
    context ? contextBlock(context, { includeRaw: true }) : null,
    context ? '' : null,
    context ? null : '## 已写正文结尾（仅供衔接，不要重抄）',
    context ? null : tail || '（暂无已写正文，这是本章开头）',
    '',
    buildAskRules(allowAsk),
    '',
    '## 硬指令',
    '只写本组这几拍，不要提前收尾，不要总结，不要重复前文，不要埋全章钩子。',
  ];

  if (group.isLast) {
    lines.push(
      `这是最后一组：可以收束本章，并把唯一一个章末钩子放在全章最后一段（对应：${plan.hook}）。钩子只能出现在最后，不能提前。`,
      '如果最后两拍安排了关键人物赶到、使者到场或带来消息，必须让此人真正到场并开口、递交信物或说出新消息；不能只写脚步声、哨卒通报一句「有人来了」或此人已经走远，就当作这一拍完成。章末钩子要落在这个新信息或它引出的未解问题上。',
      '章末若回想某人「临走前说过的话」，前文必须逐字写过这句话，并明写此人已经离开；若此人仍在场或前文没有这句台词，就不能补造临别遗言，应改用当前新到的消息作钩子。'
    );
  } else {
    lines.push(
      '本章尚未结束：禁止出现「就这样」「从此」「这一天结束了」等收尾语气；本组最后一拍结束在一个未解的动作或小问题上，让下一组接得住。'
    );
  }

  lines.push(
    '',
    buildSelfCheck(group),
    '',
    allowAsk
      ? '输出仍按写手契约的 JSON：action 固定为 "append"，content 只放本组正文，reason 用一句话说明本组写了什么；只有确实写不下去时才按上面的提问格式返回 action="ask"。'
      : '输出仍按写手契约的 JSON：action 固定为 "append"，content 只放本组正文，reason 用一句话说明本组写了什么。'
  );
  return lines.join('\n');
}

/**
 * 单拍重写指令：只把出问题的拍送回模型，其余拍由代码原样拼回。
 *
 * 整组重写会把同组的合格拍一起洗一遍——实测初稿 6,679 字，一次重写后只剩 4,128。
 * 这里只点名问题拍；同一拍同时有缺拍与禁写问题时合并成一份说明，避免重写两遍。
 *
 * 只查错，不查好不好：不再因为段均、对白占比、字数不足而重写。
 */
function buildBeatRewriteInstruction({
  plan,
  group,
  groups,
  problemIds,
  weakIds = [],
  handoverDupIds = [],
  mustWithholdIds = [],
  invariantConflicts = [],
  continuityIssues = [],
  mustRevealIds = [],
  prematureReveal = [],
  tail,
  nextHead,
  brief = null,
  mustReveal = [],
  context = null,
}) {
  const wanted = new Set(problemIds || []);
  const weak = new Set(weakIds || []);
  const dup = new Set(handoverDupIds || []);
  const withhold = new Set(mustWithholdIds || []);
  const conflicts = new Map();
  for (const conflict of invariantConflicts || []) {
    if (!conflict || !conflict.beatId) continue;
    const rows = conflicts.get(conflict.beatId) || [];
    rows.push(`${conflict.label}应写「${conflict.expected}」，正文写成了「${conflict.actual}」`);
    conflicts.set(conflict.beatId, rows);
  }
  const handoverBeat = brief && typeof brief.handoverBeat === 'string' ? brief.handoverBeat.trim() : '';
  const continuity = new Map();
  for (const issue of continuityIssues || []) {
    for (const id of issue.beatIds || []) {
      const rows = continuity.get(id) || [];
      rows.push(issue);
      continuity.set(id, rows);
    }
  }
  const revealBeats = new Set((mustRevealIds || []).filter(Boolean));
  const premature = new Map();
  for (const item of prematureReveal || []) {
    const id = item && item.actualBeat;
    if (!id) continue;
    const rows = premature.get(id) || [];
    rows.push(item);
    premature.set(id, rows);
  }
  const briefBlock = briefWriterBlock(brief);
  const revealLines = (mustReveal || []).map((fact) => `- ${fact}`);
  const flagged = (beat) =>
    wanted.has(beat.id) ||
    weak.has(beat.id) ||
    dup.has(beat.id) ||
    withhold.has(beat.id) ||
    conflicts.has(beat.id) ||
    continuity.has(beat.id) ||
    revealBeats.has(beat.id) ||
    premature.has(beat.id);
  const beats = group.beats.filter(flagged);
  const ids = beats.map((beat) => beat.id);
  // 同一拍的所有问题合并成一行：缺拍 + 禁写 + 交付重复只发一次请求。
  const problems = beats.map((b) => {
    const clauses = [];
    if (conflicts.has(b.id)) {
      clauses.push(
        `本拍数值与全章不变项冲突（${conflicts.get(b.id).join('；')}）；` +
          '同一事实只保留一个数，改成 brief 不变项里的值，删掉其余矛盾表述。'
      );
    }
    if (withhold.has(b.id)) {
      clauses.push(
        '本拍只写形制细节与人物反应，不写制度结论，不替读者解释；' +
          '删掉所有关于私辟/传诏/符传/逾制/该不该的判断句。'
      );
    }
    if (dup.has(b.id)) {
      clauses.push(
        `本章交付只发生一次，已在第 ${handoverBeat || '指定'} 拍完成；` +
          '本拍删掉完整托付/交割和托付话，只保留递、接、握住手这类预备动作。'
      );
    }
    if (wanted.has(b.id) || weak.has(b.id)) {
      clauses.push(
        `必须写出四件事：谁做出选择「${b.actor || '（未写）'}」、做了什么选择「${b.choice || '（未写）'}」、` +
          `为此放弃了什么「${b.givesUp || '（未写）'}」、读者新知道什么「${b.newInfo || '（未写）'}」；` +
          `以及目标「${b.goal}」、阻碍「${b.obstacle}」、代价「${b.cost}」，` +
          (b.requiredEvent ? `其中【必须真正发生】「${b.requiredEvent}」，不能只被提到或转述；` : '') +
          `「${b.delta.variable}」从「${b.delta.from}」到「${b.delta.to}」的变化，` +
          `收在「${b.endHook}」。` +
          (weak.has(b.id) ? '写到了事件但没写出变化，这一遍要把变化写实。' : '')
      );
    }
    if (continuity.has(b.id)) {
      const rows = continuity.get(b.id).map((issue) => {
        if (issue.kind === 'timeline') {
          return issue.scope === 'chapter'
            ? `本章把时间倒了回去（证据：「${issue.evidence}」，在第 ${Number(issue.against) + 1} 段之后又回到更早的时段）`
            : `本组开头把时间倒回了前文之前（证据：「${issue.evidence}」）`;
        }
        if (issue.scope === 'chapter') {
          const where = `与第 ${Number(issue.against) + 1} 段重复`;
          if (issue.kind === 'repeat_quote') {
            return `本章复读了前文同一句对白（证据：「${issue.evidence}」，${where}）`;
          }
          if (issue.kind === 'repeat_paragraph') {
            return `本章重演了前文整段（证据：「${issue.evidence}」，${where}，相似度 ${issue.similarity}）`;
          }
          if (issue.kind === 'repeat_entry') {
            return `本章让已经进场的人又从门外被通报或引入（证据：「${issue.evidence}」，${where}）`;
          }
          if (issue.kind === 'prop_handoff') {
            return `本章的${issue.prop || '道具'}已经递出或被收好，又无交接回到原持有人手里（证据：「${issue.evidence}」，${where}）`;
          }
          if (issue.kind === 'prop_material') {
            return `同一件${issue.prop || '道具'}前文与后文的材质不一致，后文写成了${issue.material || '另一种载体'}（证据：「${issue.evidence}」，${where}）`;
          }
          return `本章与前文的人物/地点/动作高度重合（证据：「${issue.evidence}」，${where}）`;
        }
        return `重演了前文已经写过的动作（证据：「${issue.evidence}」，与第 ${Number(issue.against) + 1} 组重复）`;
      });
      const issues = continuity.get(b.id);
      const chapterScoped = issues.some((issue) => issue.scope === 'chapter');
      // 入场与道具问题的改法不是「删掉重演」，而是统一人物位置或物品归属。
      const stateOnly = issues.every(
        (issue) =>
          issue.kind === 'repeat_entry' ||
          issue.kind === 'prop_handoff' ||
          issue.kind === 'prop_material'
      );
      clauses.push(
        stateOnly
          ? `${rows.join('；')}；重复入场要改成进场之后的动作或补明离场、再来；道具矛盾要统一持有人与材质，或补出明确的再次交接、另一件道具。`
          : `${rows.join('；')}；删掉重演/倒回的部分，` +
              (chapterScoped
                ? '从本章上一处的时间点顺叙推进，已经发生的事件只用一句话交代后果。'
                : '改成从上一组结束的时间点顺叙推进，已经发生的事件只用一句话交代后果。')
      );
    }
    if (revealBeats.has(b.id)) {
      clauses.push(
        '本拍按信息释放时间表交代指定背景信息（见「必须交代的背景事实」）；' +
          '只交代本拍对应的那一项，不把后面拍的底牌一起说完。'
      );
    }
    if (premature.has(b.id)) {
      const rows = premature.get(b.id).map(
        (item) => `「${item.content}」最早应在第 ${item.earliestBeat} 拍才允许说，本拍就提前解释了`
      );
      clauses.push(
        `${rows.join('；')}；删掉解释和结论，只保留触发它的动作或疑问，把这条信息留到指定拍。`
      );
    }
    return `- ${b.id}：${clauses.join(' ')}`;
  });

  const hasCoverageGap = wanted.size || weak.size || dup.size || withhold.size || conflicts.size;
  const avoidBlock = avoidRepeatBlock(plan);
  return [
    `## 重写第 ${group.index + 1}/${groups.length} 组中的 ${ids.join('、')}（其他拍原样保留）`,
    hasCoverageGap
      ? '覆盖自检发现这些拍没有落地。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
      : continuity.size
        ? '这些拍与前文重复、或把时间倒回了前文之前（同组内部或全章范围内都算）。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
        : (revealBeats.size || premature.size)
          ? '这些拍涉及背景信息的释放时机。只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。'
          : '只重写这一组里的指定拍，其他拍与其他组保持原样，不要整章重来。',
    `完整节拍表见 system 中的「本章节拍表」，全章共 ${plan.beats.length} 拍。`,
    avoidBlock || null,
    '',
    group.index === 0 ? OPENING_CONTRACT : null,
    group.index === 0 ? '' : null,
    '## 必须补足',
    problems.length ? problems.join('\n') : '把点名的拍写完整。',
    '',
    revealLines.length
      ? `## 必须交代的背景事实（按拍释放：到指定拍才说，之前禁止解释；每拍最多一项）\n${revealLines.join('\n')}`
      : '',
    revealLines.length ? '' : null,
    briefBlock,
    briefBlock ? '' : null,
    handoverOnceRule(brief, group),
    handoverOnceRule(brief, group) ? '' : null,
    context ? contextBlock(context, { includeRaw: false }) : null,
    context ? '' : null,
    '## 上一组结尾（仅供衔接，不要重抄）',
    tail || '（本章从这里开始）',
    '',
    buildHandoffRules({ from: '上一组' }),
    '',
    '## 下一组开头（仅供衔接，不要续写、不要重抄）',
    nextHead || '（本章到此结束）',
    '',
    buildBoundaryBlock({ group, groups }),
    '',
    '## 重写口径',
    '把点名拍的四件事讲清楚：谁做出了选择、他选了什么、他为此放弃了什么、读者读完新知道了什么。',
    '讲清楚就停：不要为凑字数拉长，也不要把同一件事换个说法再讲一遍。',
    '修错不许删内容：删掉整句须同时补上等量叙述；重写后本组不得低于原稿 85%，低于就整组作废。',
    '',
    '【本题史实硬边界】① 私辟与朝廷符传不是互斥关系；“私辟掾属却持有朝廷符传”本身不是疑点，更不能据此定罪。② 不得声称旧传的印都压在骑缝、中缝或末尾，也不得新造名押、边栏、尺寸、官称必须连同职事写明、发放流程等统一制度；只能写“我见过的某件旧传/旧样与此处不同”，并明确仍需取旧样或向官署核对。③ 章末真使者必须当面说出一个具体要求，例如征辟、交兵、随军、输粮、站队或到郡城说明；“要的不止一封荐书”“总得有个说法”这类空泛话不算完成。④ 同一夜的门规必须一致：若已明确“可入前门洞、不得越内墙”，后文不能无说明改成“外人进不得门洞、只可门外递话”。',
    '',
    '真实官制、印色、压印位置、骑缝或半印、印的尺寸与边栏、名押、文书材质、发放与验伪流程、驿传亭部接引，没有可靠依据时，只能写成人物对眼前实物的经验判断、疑点或待核对事项，不得写成朝廷统一规定，也不得据此直接定罪；尤其不能新造“司空印必须压中缝、四角有半印、由某台统一发放、使者必须由驿传验看和亭部接引、持传讨荐书即逾制”等规则。私辟与朝廷符传不能写成互斥或高低等级；二者都可能涉及司空印，不能以“私辟从事却持有朝廷符传”本身作为逾制依据。认出“逾制”的不对劲时，要写出前文具体可见的异常，并让人物说明这是与他见过的旧传或旧样不合、疑似逾制，仍需核对，而不是背诵整套定制。该识别必须在父亲复核符传那一拍明确落到正文，不能只写“印色新、不像逃难的人”就代替“符传本身可疑或疑似逾制”。同一件道具的材质和持有关系必须前后一致；同一卷符传已经递还、对方已经接过或收入袖中，下一段不能再次写“把符传递回去”，也不能重演同一次递交，只能写之后的对话或回忆。杜衡的符传与司马家的夜哨簿是两件东西，夜哨簿可以是木牍，但不能因此把杜衡的符传也写成木牍。杜衡符传一旦选定纸、帛或木牍，同一次验看、收回、记录和父亲复核都不得无交代换材；文书、簿册递还给谁，之后就由谁持有，换人时必须明写重新接过或取回。同一卷符传不能先由老苍头接过，下一段又写成杜衡首次从袖中取出递给司马朗；若确需更换持有人，先写老苍头退还、杜衡取回或转递。杜衡进入前门洞后，没有明写退出，不能再次迈进门洞或回到门外；也不能把已进入前门洞的人追述成‘一夜没进来’，若想说他未入内院，必须写明‘未进内墙/未入堡内’。前文已到二更或三更，随后记录同一夜刚发生的来客到达，不能倒记成更早的戌时、亥时；若确为追记入夜时的旧信息，必须明写“补记、追记”及相应时间。',
    '',
    group.isLast
      ? '这是最后一组：可以收束本章，并把唯一一个章末钩子放在最后。'
      : '本章尚未结束：不要收尾，不要埋全章钩子。',
    '',
    buildSelfCheck(group),
    '',
    '输出 JSON：{"action":"rewrite","beats":[{"id":"B4","paragraphs":["第一段","第二段"]}]}。',
    'beats 只放上面点名的拍，按拍号顺序；paragraphs 只放这一拍的正文，其余拍一个字都不要返回。',
  ].join('\n');
}

/**
 * 去掉中间组末尾的收尾语气。
 *
 * 不整段删除，只处理最后一段：末段整句就是「就这样……」且很短就丢掉，
 * 否则把命中收尾词的那一句删掉。这样能保证中间组不以收尾语气结束。
 */
function stripClosingTail(text) {
  const paragraphs = splitParagraphs(text);
  if (!paragraphs.length) return '';

  const last = paragraphs[paragraphs.length - 1];
  if (!CLOSING_RE.test(last)) return paragraphs.join('\n\n');

  const cleaned = last
    .replace(/[^。！？!?]*?(?:就这样|从此以后|从此|这一天(?:就)?(?:结束|过去)|日子就这样|一切归于平静)[^。！？!?]*[。！？!?]?/g, '')
    .trim();

  if (cleaned) paragraphs[paragraphs.length - 1] = cleaned;
  else paragraphs.pop();

  return paragraphs.join('\n\n');
}

/**
 * 拼接两段正文，去掉新段开头对旧段结尾的重复。
 *
 * 模型被要求「衔接上一段」时经常把上一段最后一段原样重抄一遍，
 * 不处理的话最终稿会出现相邻的重复段落。按段落做最多 3 段的重叠检测。
 */
function appendFresh(existing, next) {
  const prev = String(existing || '').trim();
  const incoming = String(next || '').trim();
  if (!incoming) return prev;
  if (!prev) return incoming;

  const prevParagraphs = splitParagraphs(prev);
  const nextParagraphs = splitParagraphs(incoming);
  let overlap = 0;
  const max = Math.min(3, prevParagraphs.length, nextParagraphs.length);
  for (let k = max; k > 0; k -= 1) {
    if (prevParagraphs.slice(-k).join('\n') === nextParagraphs.slice(0, k).join('\n')) {
      overlap = k;
      break;
    }
  }

  // 按拍收段会把「衔接句」并进两边的边界段，整段相等就比不出来了：
  // 这里按「上一组尾段的后缀 == 本组首段的前缀」取最长匹配，剥掉重复部分。
  if (!overlap && nextParagraphs.length) {
    const head = nextParagraphs[0];
    const tail = prevParagraphs[prevParagraphs.length - 1] || '';
    const limit = Math.min(head.length, tail.length);
    for (let n = limit; n >= 4; n -= 1) {
      const prefix = head.slice(0, n);
      // 只认完整句尾，避免把半句当重复剥掉。
      if (/[。！？!?…]$/.test(prefix) && tail.endsWith(prefix)) {
        nextParagraphs[0] = head.slice(n).trim();
        break;
      }
    }
  }

  // 除了接缝处的重复，还要挡“续写从中间整段复述”的情况：
  // 已出现过的完整段落不再拼进来；短句（「陈默没动。」）不参与，避免误删有意重复。
  const seen = new Set(
    prevParagraphs
      .map(normalizedParagraph)
      .filter((p) => p.length >= MIN_DEDUPE_PARAGRAPH_CHARS)
  );
  const fresh = [];
  for (const paragraph of nextParagraphs.slice(overlap)) {
    if (!paragraph) continue; // 剥完重复前缀可能把整段剥空
    const normalized = normalizedParagraph(paragraph);
    if (normalized.length >= MIN_DEDUPE_PARAGRAPH_CHARS) {
      if (seen.has(normalized)) continue;
      seen.add(normalized);
    }
    fresh.push(paragraph);
  }
  if (!fresh.length) return prev;
  return `${prev}\n\n${fresh.join('\n\n')}`;
}

function stitchGroups(groups, existingBody = '') {
  return groups.reduce(
    (text, group) => (group.content ? appendFresh(text, group.content) : text),
    String(existingBody || '').trim()
  );
}

function canMergeParagraphs(previous, next, maxChars) {
  if (!previous || !next) return false;
  if (!/[。！？!?…]$/.test(previous)) return false;
  if (DIRECT_QUOTE_RE.test(previous) || DIRECT_QUOTE_RE.test(next)) return false;
  if (SCENE_SHIFT_RE.test(next)) return false;
  return countWords(previous) + countWords(next) <= maxChars;
}

/**
 * 受控的段落合并：把同一场景里相邻的无对白短段压成一个小场景。
 *
 * 只做三件事：同一场景内、相邻两段都不含直接引语、合并后不超过 maxChars。
 * 含对白的段落一律不动，场景转场一律不动；不做语义合并，也不为凑段数改阈值。
 *
 * @param {string|string[]} paragraphs
 * @param {{maxChars?: number, enabled?: boolean}} [options]
 * @returns {string[]}
 */
function mergeSceneParagraphs(paragraphs, options = {}) {
  const { maxChars = DEFAULT_PROFILE.sceneMergeMax, enabled = true } = options;
  const rows = (Array.isArray(paragraphs) ? paragraphs : splitParagraphs(paragraphs))
    .map((paragraph) => String(paragraph || '').trim())
    .filter(Boolean);
  if (!enabled) return rows;

  const merged = [];
  for (const row of rows) {
    const previous = merged[merged.length - 1];
    if (previous && canMergeParagraphs(previous, row, maxChars)) {
      merged[merged.length - 1] = `${previous}${row}`;
      continue;
    }
    merged.push(row);
  }
  return merged;
}

/**
 * 按各拍计划段数的权重，把正文段落切成等比例的拍区间。
 *
 * 正文经过合并后段数会少于计划；这里只用于定位「这一段属于哪一拍」，
 * 不反过来修正计划段数。
 */
function beatParagraphRanges(beats, count) {
  const rows = Array.isArray(beats) ? beats : [];
  if (!rows.length || count <= 0) return [];
  const weights = rows.map((beat) => Math.max(1, Number(beat.paragraphs) || 0));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const ranges = [];
  let from = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const to =
      i === rows.length - 1
        ? count
        : Math.min(count, Math.max(from, from + Math.round((weights[i] / totalWeight) * count)));
    ranges.push([from, to]);
    from = to;
  }
  return ranges;
}

function sentenceCount(paragraph) {
  return String(paragraph || '')
    .split(/[。！？!?；;…]/)
    .map((row) => row.trim())
    .filter(Boolean).length;
}

function paragraphSample(paragraph, max = 24) {
  const value = normalizedParagraph(paragraph);
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function shapeBucketOf(chars, buckets = DEFAULT_PROFILE.buckets) {
  for (const bucket of buckets) {
    if (chars < bucket.max) return bucket.key;
  }
  return buckets[buckets.length - 1].key;
}

function shapePercent(count, total) {
  return total ? Math.round((count / total) * 1000) / 10 : 0;
}

function shapeMedian(sorted) {
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : Math.round(((sorted[n / 2 - 1] + sorted[n / 2]) / 2) * 10) / 10;
}

/** 分布违规是章级指标，挂到贡献最大的那一拍，重写才有明确落点。 */
function worstBeatFor(indices, ranges, beats) {
  const counts = new Map();
  for (const index of indices) {
    const hit = ranges.findIndex(([from, to]) => index >= from && index < to);
    const id = hit >= 0 ? beats[hit].id : beats[beats.length - 1].id;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  let best = beats[0] ? beats[0].id : '';
  let max = -1;
  for (const beat of beats) {
    const count = counts.get(beat.id) || 0;
    if (count > max) {
      max = count;
      best = beat.id;
    }
  }
  return best;
}

/**
 * 写手执行层的段落形态自检。
 *
 * 判定改成分布校验，数值全部来自范文实测（见文件头 SHAPE_* 常量）：
 *   1. 硬拦只有一条：单段 >320 字；
 *   2. 40–79 段占比 ≤ 范文 28.9% + 10pp（38.9%）；
 *   3. 连续 3 段都 <40 才判「碎」；
 *   4. 段均落在范文 112.16 ±15%（95.3–129.0）；
 *   5. 每拍段数在计划 ±2；
 *   6. 对白连续独立成段、引号使用「」（保留原有质量规则）。
 *
 * 不再逐段卡 80–140：范文自己就有一半段落在这个区间外。
 * 返回的 beatId 直接用于分组重写；没有节拍表时不做判定。
 */
function checkParagraphShape(plan, body, profile = DEFAULT_PROFILE) {
  const beats = plan && Array.isArray(plan.beats) ? plan.beats : [];
  const paragraphs = splitParagraphs(body);
  if (!beats.length || !paragraphs.length) {
    return {
      applicable: false,
      totalParagraphs: 0,
      avgChars: 0,
      beatIds: [],
      violations: [],
      summary: summarizeShapeViolations([]),
      buckets: {},
      stats: null,
      quality: null,
      distribution: null,
    };
  }

  const profileBuckets = profile.buckets;
  const shortBucketMax = profileBuckets[1].max;
  const underBucketMax = profileBuckets[0].max;
  const ranges = beatParagraphRanges(beats, paragraphs.length);
  const lengths = paragraphs.map((paragraph) => countWords(paragraph));
  const beatIdAt = (index) => {
    const hit = ranges.findIndex(([from, to]) => index >= from && index < to);
    return hit >= 0 ? beats[hit].id : beats[beats.length - 1].id;
  };
  /** 一组段落下标 → 去重后的拍号。全章密度类违规要挂到所有含标记的拍。 */
  const beatIdsOf = (indices) => [
    ...new Set((indices || []).filter((index) => index >= 0).map(beatIdAt)),
  ];
  const violations = [];

  // 0. 五区间分布与基础统计：全部按含标点口径。
  const buckets = {};
  for (const bucket of profileBuckets) {
    buckets[bucket.key] = { label: bucket.label, count: 0, ratio: 0 };
  }
  for (const chars of lengths) buckets[shapeBucketOf(chars, profileBuckets)].count += 1;
  for (const key of Object.keys(buckets)) {
    buckets[key].ratio = shapePercent(buckets[key].count, lengths.length);
  }
  const sorted = [...lengths].sort((a, b) => a - b);
  const mean = Math.round((lengths.reduce((sum, chars) => sum + chars, 0) / lengths.length) * 100) / 100;
  const totalChars = lengths.reduce((sum, chars) => sum + chars, 0);
  const stats = {
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median: shapeMedian(sorted),
    mean,
    meanRange: [Math.round(profile.meanMin * 10) / 10, Math.round(profile.meanMax * 10) / 10],
  };

  // 0.1 文字质感：短句比例、引号片段密度、对白占比。
  // 三项都用范文同一口径（measure.py / style/metrics），阈值 = 范文 ×1.5。
  const text = String(body || '');
  const sentenceShape = measureSentenceLength(text);
  const sentenceTotal = sentenceShape.sentences.length;
  const shortSentenceCount = sentenceShape.sentences.filter(
    (sentence) => sentence.words <= profile.shortSentenceMaxChars
  ).length;
  const shortSentenceRatio = sentenceTotal
    ? Math.round((shortSentenceCount / sentenceTotal) * 1000) / 10
    : 0;
  const quoteSpans = (text.match(QUOTE_SPAN_RE) || []).length;
  const quotePerKilo = totalChars ? Math.round((quoteSpans / totalChars) * 1000 * 10) / 10 : 0;
  const dialogueRatio = measureDialogueRatio(text);
  const imageryPerKilo = measureImageryDensity(text);
  const genericRefs = (text.match(GENERIC_REF_RE) || []).length;
  const genericPerKilo = totalChars
    ? Math.round((genericRefs / totalChars) * 1000 * 10) / 10
    : 0;
  const qualityStats = {
    shortSentenceRatio,
    shortSentenceCount,
    sentenceTotal,
    quoteSpans,
    quotePerKilo,
    dialogueRatio,
    imageryPerKilo,
    genericRefs,
    genericPerKilo,
    limits: {
      shortSentenceRatio: profile.shortSentenceRatioMax,
      sentenceMaxChars: profile.sentenceMaxChars,
      quotePerKilo: profile.quoteSpansPerKiloMax,
      dialogueRatio: profile.dialogueRatioMax,
      dialogueRatioMin: profile.dialogueRatioMin,
      imageryPerKilo: profile.imageryPerKiloMax,
      genericPerKilo: profile.genericRefPerKiloMax,
    },
  };
  if (sentenceTotal >= 20 && shortSentenceRatio > profile.shortSentenceRatioMax) {
    const shortParagraphs = paragraphs
      .map((paragraph, index) =>
        measureSentenceLength(paragraph).sentences.some(
          (sentence) => sentence.words <= profile.shortSentenceMaxChars
        )
          ? index
          : -1
      )
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(shortParagraphs, ranges, beats),
      beatIds: beatIdsOf(shortParagraphs),
      kind: 'short_sentence',
      ratio: shortSentenceRatio,
      limit: profile.shortSentenceRatioMax,
      count: shortSentenceCount,
      total: sentenceTotal,
      sample: paragraphSample(paragraphs[shortParagraphs[0] || 0]),
    });
  }
  const maxSentenceChars = Number(profile.sentenceMaxChars) || 0;
  if (maxSentenceChars > 0) {
    const longSentences = sentenceShape.sentences.filter((sentence) => sentence.words > maxSentenceChars);
    if (longSentences.length) {
      const longParagraphs = paragraphs
        .map((paragraph, index) =>
          measureSentenceLength(paragraph).sentences.some((sentence) => sentence.words > maxSentenceChars)
            ? index
            : -1
        )
        .filter((index) => index >= 0);
      violations.push({
        beatId: worstBeatFor(longParagraphs, ranges, beats),
        beatIds: beatIdsOf(longParagraphs),
        kind: 'sentence_max',
        max: Math.max(...longSentences.map((sentence) => sentence.words)),
        limit: maxSentenceChars,
        count: longSentences.length,
        sample: paragraphSample(paragraphs[longParagraphs[0] || 0]),
      });
    }
  }
  if (quotePerKilo > profile.quoteSpansPerKiloMax) {
    const quoteParagraphs = paragraphs
      .map((paragraph, index) => ((paragraph.match(QUOTE_SPAN_RE) || []).length ? index : -1))
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(quoteParagraphs, ranges, beats),
      beatIds: beatIdsOf(quoteParagraphs),
      kind: 'quote_density',
      spans: quoteSpans,
      perKilo: quotePerKilo,
      limit: profile.quoteSpansPerKiloMax,
      sample: paragraphSample(paragraphs[quoteParagraphs[0] || 0]),
    });
  }
  if (dialogueRatio > profile.dialogueRatioMax) {
    const dialogueParagraphs = paragraphs
      .map((paragraph, index) => (QUOTE_SPAN_TEST_RE.test(paragraph) ? index : -1))
      .filter((index) => index >= 0);
    const dialogueChars = Math.round((dialogueRatio / 100) * totalChars);
    const maxDialogueChars = Math.floor((profile.dialogueRatioMax / 100) * totalChars);
    const highBeatIds = beats
      .filter((beat, index) => {
        const [from, to] = ranges[index] || [0, 0];
        const beatText = paragraphs.slice(from, to).join('\n\n');
        return countWords(beatText) >= 300 && measureDialogueRatio(beatText) > profile.dialogueRatioMax;
      })
      .map((beat) => beat.id);
    violations.push({
      beatId: worstBeatFor(dialogueParagraphs, ranges, beats),
      beatIds: highBeatIds,
      kind: 'dialogue_ratio',
      ratio: dialogueRatio,
      limit: profile.dialogueRatioMax,
      totalChars,
      dialogueChars,
      excessChars: Math.max(0, dialogueChars - maxDialogueChars),
    });
  }
  if (totalChars >= 600 && dialogueRatio < profile.dialogueRatioMin) {
    // 缺口折成汉字数：比例式的「补到 14.4%」对写手不构成约束，
    // 轮 2 实测 7.85% 就是重写收到比例后仍然写成整段叙述。
    const dialogueChars = Math.round((dialogueRatio / 100) * totalChars);
    const minDialogueChars = Math.ceil((profile.dialogueRatioMin / 100) * totalChars);
    // 全章一句一句找：每个低于下限的拍都要进清单，只挂最差一拍补不齐。
    const lowBeatIds = beats
      .filter((beat, index) => {
        const [from, to] = ranges[index] || [0, 0];
        const beatText = paragraphs.slice(from, to).join('\n\n');
        return countWords(beatText) > 0 && measureDialogueRatio(beatText) < profile.dialogueRatioMin;
      })
      .map((beat) => beat.id);
    violations.push({
      beatId: worstBeatFor(
        paragraphs
          .map((paragraph, index) => (QUOTE_SPAN_TEST_RE.test(paragraph) ? index : -1))
          .filter((index) => index >= 0),
        ranges,
        beats
      ),
      beatIds: lowBeatIds,
      kind: 'dialogue_low',
      ratio: dialogueRatio,
      limit: profile.dialogueRatioMin,
      totalChars,
      dialogueChars,
      deficitChars: Math.max(0, minDialogueChars - dialogueChars),
    });
  }
  if (imageryPerKilo > profile.imageryPerKiloMax) {
    const imageryParagraphs = paragraphs
      .map((paragraph, index) =>
        /像|如同|仿佛|宛如|好似|犹如/.test(paragraph) ? index : -1
      )
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(imageryParagraphs, ranges, beats),
      // 全章密度不是一个拍造成的：所有含比喻的拍都进清单，
      // 只重写最差一拍拉不回全章密度（轮 2 只剩最差一拍达标，全章仍 3.44）。
      beatIds: beatIdsOf(imageryParagraphs),
      kind: 'imagery_density',
      perKilo: imageryPerKilo,
      limit: profile.imageryPerKiloMax,
      sample: paragraphSample(
        paragraphs.find((paragraph) => /像|如同|仿佛|宛如|好似|犹如/.test(paragraph)) || ''
      ),
    });
  }
  if (genericPerKilo > profile.genericRefPerKiloMax) {
    const genericParagraphs = paragraphs
      .map((paragraph, index) => (GENERIC_REF_TEST_RE.test(paragraph) ? index : -1))
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(genericParagraphs, ranges, beats),
      beatIds: beatIdsOf(genericParagraphs),
      kind: 'generic_reference',
      refs: genericRefs,
      perKilo: genericPerKilo,
      limit: profile.genericRefPerKiloMax,
      sample: paragraphSample(
        paragraphs.find((paragraph) => GENERIC_REF_TEST_RE.test(paragraph)) || ''
      ),
    });
  }

  // 1. 每拍段数 N±2
  beats.forEach((beat, i) => {
    const [from, to] = ranges[i] || [0, 0];
    const actual = to - from;
    const expected = Number(beat.paragraphs) || 0;
    if (expected && Math.abs(actual - expected) > profile.beatTolerance) {
      violations.push({
        beatId: beat.id,
        kind: 'count',
        expected,
        actual,
        tolerance: profile.beatTolerance,
      });
    }
  });

  // 2. 硬拦只有一条：单段 >320。
  lengths.forEach((chars, index) => {
    if (chars <= profile.paragraphHardMax) return;
    violations.push({
      beatId: beatIdAt(index),
      kind: 'too_long',
      index,
      chars,
      limit: profile.paragraphHardMax,
      sample: paragraphSample(paragraphs[index]),
    });
  });

  // 3. 40–79 段占比不得超过范文 28.9% + 10pp。
  const midShortIndices = lengths
    .map((chars, index) => (chars >= underBucketMax && chars < shortBucketMax ? index : -1))
    .filter((index) => index >= 0);
  if (buckets['40to79'].ratio > Math.round(profile.fragmentRatioMax * 1000) / 10) {
    violations.push({
      beatId: worstBeatFor(midShortIndices, ranges, beats),
      kind: 'fragment_ratio',
      ratio: buckets['40to79'].ratio,
      limit: Math.round(profile.fragmentRatioMax * 1000) / 10,
      count: buckets['40to79'].count,
      total: lengths.length,
    });
  }

  // 4. 连续 3 段都 <40 才判「碎」。
  let shortStart = 0;
  let shortRun = 0;
  const flushShortRun = () => {
    if (shortRun < profile.shortRun) return;
    const ids = new Set();
    for (let i = shortStart; i < shortStart + shortRun; i += 1) ids.add(beatIdAt(i));
    for (const beatId of ids) {
      violations.push({
        beatId,
        kind: 'short_run',
        index: shortStart,
        run: shortRun,
        chars: lengths.slice(shortStart, shortStart + shortRun),
        sample: paragraphSample(paragraphs[shortStart]),
      });
    }
  };
  for (let i = 0; i <= lengths.length; i += 1) {
    if (i < lengths.length && lengths[i] < profile.shortFragmentMax) {
      if (!shortRun) shortStart = i;
      shortRun += 1;
      continue;
    }
    flushShortRun();
    shortRun = 0;
  }

  // 5. 段均偏离范文 ±15%。
  if (mean < profile.meanMin || mean > profile.meanMax) {
    const side = mean < profile.meanMin ? 'low' : 'high';
    const indices = lengths
      .map((chars, index) => {
        if (side === 'low' ? chars < profile.paragraphMin : chars > profile.paragraphMax) return index;
        return -1;
      })
      .filter((index) => index >= 0);
    violations.push({
      beatId: worstBeatFor(indices, ranges, beats),
      kind: 'avg',
      mean,
      range: stats.meanRange,
      side,
    });
  }

  // 4. 对白连续独立成段
  const dialogueOnly = paragraphs.map((paragraph) =>
    DIALOGUE_ONLY_RE.test(normalizedParagraph(paragraph))
  );
  const pushTalkViolation = (start, length) => {
    const ids = new Set();
    for (let i = start; i < start + length; i += 1) ids.add(beatIdAt(i));
    for (const beatId of ids) {
      violations.push({
        beatId,
        kind: 'dialogue_stack',
        index: start,
        run: length,
        sample: paragraphSample(paragraphs[start]),
      });
    }
  };
  let talkStart = 0;
  let talkRun = 0;
  const flushTalkRun = (endIndex) => {
    if (talkRun >= 3) {
      pushTalkViolation(talkStart, talkRun);
    } else if (talkRun === 2) {
      const shortEnough = paragraphs
        .slice(talkStart, talkStart + 2)
        .every((paragraph) => sentenceCount(paragraph) <= 2);
      const hasActionAround =
        talkStart > 0 &&
        !dialogueOnly[talkStart - 1] &&
        endIndex < paragraphs.length &&
        !dialogueOnly[endIndex];
      if (!shortEnough || !hasActionAround) pushTalkViolation(talkStart, 2);
    }
  };
  for (let i = 0; i <= dialogueOnly.length; i += 1) {
    if (i < dialogueOnly.length && dialogueOnly[i]) {
      if (!talkRun) talkStart = i;
      talkRun += 1;
      continue;
    }
    flushTalkRun(i);
    talkRun = 0;
  }

  // 5. 引号统一为全角 “”，禁止「」
  paragraphs.forEach((paragraph, index) => {
    if (!CORNER_QUOTE_RE.test(paragraph)) return;
    violations.push({
      beatId: beatIdAt(index),
      kind: 'corner_quote',
      index,
      sample: paragraphSample(paragraph),
    });
  });

  return {
    applicable: true,
    totalParagraphs: paragraphs.length,
    avgChars: Math.round((totalChars / paragraphs.length) * 10) / 10,
    beatIds: [
      ...new Set(
        violations.flatMap((row) =>
          Array.isArray(row.beatIds) && row.beatIds.length ? row.beatIds : [row.beatId]
        ).filter(Boolean)
      ),
    ],
    violations,
    summary: summarizeShapeViolations(violations, profile),
    buckets,
    stats,
    quality: qualityStats,
    distribution: {
      hardMax: profile.paragraphHardMax,
      fragmentRatio: buckets['40to79'].ratio,
      fragmentLimit: Math.round(profile.fragmentRatioMax * 1000) / 10,
      mean,
      meanRange: stats.meanRange,
      countWithinPlan: !violations.some((row) => row.kind === 'count'),
      passed: violations.length === 0,
    },
  };
}

/** 违规按类型计数：分布校验下只保留这十二类。 */
const SHAPE_KINDS = [
  'count',
  'too_long',
  'fragment_ratio',
  'short_run',
  'avg',
  'dialogue_stack',
  'corner_quote',
  'short_sentence',
  'sentence_max',
  'quote_density',
  'dialogue_ratio',
  'dialogue_low',
  'imagery_density',
  'generic_reference',
];

/**
 * 违规按类型计数。
 *
 * profile 只为与其它形态函数保持同一套调用签名（调用方统一把 profile 传进来），
 * 这里按类型计数，不读任何阈值。
 */
function summarizeShapeViolations(violations, profile = DEFAULT_PROFILE) {
  const summary = { total: 0 };
  for (const kind of SHAPE_KINDS) summary[kind] = 0;
  for (const row of violations || []) {
    const kind = String(row && row.kind ? row.kind : '');
    if (!kind) continue;
    summary[kind] = (summary[kind] || 0) + 1;
    summary.total += 1;
  }
  return summary;
}

/**
 * 交付判定：分布校验。
 *
 * 与 checkParagraphShape 同一口径，不再有「逐段 80–140」的土办法：
 *   - hardBlocked：单段 >320；
 *   - distributionOk：40–79 占比、段均、每拍段数、连续短段都在范文范围内；
 *   - styleOk：对白堆叠、直角引号；
 *   - passed：以上全部通过。
 *
 * profile.enabled=false（作者关掉形态检查）时整层放行：不产生 blocking，
 * 调用方据此不会发起形态重写、补对白、后台修补，也不会挂形态徽标。
 *
 * @param {Object} shape checkParagraphShape 的返回值
 * @param {Object} [profile] 形态阈值档案
 */
function evaluateShapeDelivery(shape, profile = DEFAULT_PROFILE) {
  const summary = shape && shape.summary
    ? shape.summary
    : summarizeShapeViolations(shape && shape.violations, profile);
  const blocking = shape && Array.isArray(shape.violations) ? shape.violations : [];
  if (!profile.enabled) {
    return {
      hardBlocked: false,
      distributionOk: true,
      styleOk: true,
      passed: Boolean(shape && shape.applicable),
      blocking: [],
      summary,
      quality: (shape && shape.quality) || null,
      buckets: (shape && shape.buckets) || {},
      stats: (shape && shape.stats) || null,
      distribution: (shape && shape.distribution) || null,
    };
  }
  const hardBlocked = blocking.some((row) => row.kind === 'too_long');
  // 分布判定的优先级写死：字数 > 每拍段数 > 段长分布。
  // 段均偏低是碎段，仍算失败；段均偏高只是这一章内容多——按拍收段之后
  // 段数被压到计划、字数没减，段均必然偏高，此时让段长分布让路，只记数。
  const distributionOk = !blocking.some((row) => {
    if (
      [
        'count',
        'fragment_ratio',
        'short_run',
        'short_sentence',
        'sentence_max',
        'quote_density',
        'dialogue_ratio',
        'dialogue_low',
        'imagery_density',
        'generic_reference',
      ].includes(row.kind)
    ) {
      return true;
    }
    return row.kind === 'avg' && row.side === 'low';
  });
  const styleOk = !blocking.some((row) =>
    ['dialogue_stack', 'corner_quote'].includes(row.kind)
  );
  return {
    hardBlocked,
    distributionOk,
    styleOk,
    passed: shape && shape.applicable && blocking.length === 0,
    blocking,
    summary,
    // 验收要用同一份阈值（比喻 2.1、对白下限 14.4）。缺了这一层，
    // shapeAcceptProblems 的 limitOf 全部取到 0：对白下限分支直接不执行，
    // 比喻/泛称也会把「上限 0」当成结论，线上就出现「下限形同虚设」。
    quality: (shape && shape.quality) || null,
    buckets: (shape && shape.buckets) || {},
    stats: (shape && shape.stats) || null,
    distribution: (shape && shape.distribution) || null,
  };
}

/**
 * 拼出全章正文，并按组应用段落合并（不跨组，组边界天然算场景边界）。
 *
 * 返回合并前后的两份正文，方便直接对比同一份稿子的两种形态。
 */
function composeChapterContent({ groups, existingBody = '', mergeScenes = true, profile = DEFAULT_PROFILE }) {
  const stitched = stitchGroups(groups, existingBody);
  if (!mergeScenes) {
    return { content: stitched, contentBeforeMerge: stitched, mergedParagraphs: 0 };
  }

  let mergedParagraphs = 0;
  const body = groups.reduce((text, group) => {
    if (!group.content) return text;
    const rows = splitParagraphs(group.content);
    const mergedRows = mergeSceneParagraphs(rows, { maxChars: profile.sceneMergeMax });
    mergedParagraphs += rows.length - mergedRows.length;
    return appendFresh(text, mergedRows.join('\n\n'));
  }, String(existingBody || '').trim());

  return { content: body, contentBeforeMerge: stitched, mergedParagraphs };
}

/**
 * 按完整段落裁剪到字数上限，原末段永远保留。
 *
 * 默认从正文尾部往前删铺陈段；protectTail > 0 时，末段之前的最后 N 段
 * 也先保护起来：交付前硬删若一味从末尾往前删，会先删掉真使者到场、
 * 关键对话和父亲判断，只留下最后一句钩子。中段铺陈应先删，最后两拍的
 * 完整情节要留到最后才动。
 *
 * 极端情况下只剩末段仍超限，也保留末段并标记 trimmed——宁可超出上限，
 * 也不交付一个没有结尾的章节。
 *
 * @returns {{text: string, trimmed: boolean, removedParagraphs: number, keptLast: boolean}}
 */
function trimToChars(text, maxChars, { protectTail = 0 } = {}) {
  const paragraphs = splitParagraphs(text);
  if (!paragraphs.length) {
    return { text: '', trimmed: false, removedParagraphs: 0, keptLast: false };
  }

  const join = (body, last) => (last ? [...body, last] : body).join('\n\n');
  const firstPass = join(paragraphs.slice(0, -1), paragraphs[paragraphs.length - 1]);
  if (countWords(firstPass) <= maxChars) {
    return { text: firstPass, trimmed: false, removedParagraphs: 0, keptLast: true };
  }

  const last = paragraphs[paragraphs.length - 1];
  const protectedCount = Math.max(0, Math.min(Number(protectTail) || 0, paragraphs.length - 1));
  const protectedRows = protectedCount ? paragraphs.slice(-(protectedCount + 1), -1) : [];
  let candidates = paragraphs.slice(0, Math.max(0, paragraphs.length - 1 - protectedCount));
  let removed = 0;

  const compose = () => join([...candidates, ...protectedRows], last);
  while (candidates.length && countWords(compose()) > maxChars) {
    candidates.pop();
    removed += 1;
  }
  // 中段删完仍超限，才动受保护的结尾情节；末段依旧保留。
  while (protectedRows.length && countWords(compose()) > maxChars) {
    protectedRows.shift();
    removed += 1;
  }

  return {
    text: compose(),
    trimmed: true,
    removedParagraphs: removed,
    keptLast: true,
    protectedTail: protectedCount,
  };
}

/**
 * 写作链路中途的安全兜底：只挡「跑飞」，不按验收上限删稿。
 *
 * 用 profile.runawayMaxChars（默认 7000，按作品目标比例缩放），不是严格交付
 * 上限 maxChapterChars：篇幅只是软提示，写不到不必硬凑，写到跑飞才截。
 *
 * 截断时最后一段始终保留，见 trimToChars。
 *
 * @param {string} text
 * @param {object} [profile]
 * @returns {{content: string, truncated: boolean, removedParagraphs: number, keptLast: boolean, originalChars: number, chars: number}}
 */
function normalizeChapterShape(text, profile = DEFAULT_PROFILE) {
  const original = String(text || '').trim();
  const originalChars = countWords(original);
  const runawayMax = Number(profile.runawayMaxChars) > 0
    ? profile.runawayMaxChars
    : MAX_CHAPTER_CHARS;
  const capped = trimToChars(original, runawayMax);

  return {
    content: capped.text,
    truncated: capped.trimmed,
    removedParagraphs: capped.removedParagraphs,
    keptLast: capped.keptLast,
    originalChars,
    chars: countWords(capped.text),
  };
}

function usageSum(calls) {
  let prompt = 0;
  let completion = 0;
  let total = 0;
  let seen = false;
  for (const call of calls) {
    const usage = call.usage;
    if (!usage) continue;
    seen = true;
    prompt += Number(usage.promptTokens ?? usage.prompt_tokens ?? 0) || 0;
    completion += Number(usage.completionTokens ?? usage.completion_tokens ?? 0) || 0;
    total += Number(usage.totalTokens ?? usage.total_tokens ?? 0) || 0;
  }
  if (!seen) return null;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: total || prompt + completion,
  };
}

/**
 * 依次写完所有组。
 *
 * @param {Object} params
 * @param {Object} params.plan 已校验的节拍表
 * @param {string} [params.existingBody] 章节现有正文（拼接时只取尾部避免重复）
 * @param {Function} params.runSegment 真正执行一次模型调用
 * @param {number} [params.maxCalls] 总调用上限
 * @param {Function} [params.log] 每次调用的结构化日志
 * @param {Function} [params.progress] 给前端的进度事件
 */
async function draftInSegments({
  plan,
  existingBody = '',
  runSegment,
  maxCalls = MAX_SEGMENT_CALLS,
  mergeScenes = true,
  brief = null,
  characters = [],
  profile = DEFAULT_PROFILE,
  allowAsk = true,
  log = () => {},
  progress = () => {},
}) {
  const groups = planSegments(plan);
  const calls = [];
  let callCount = 0;
  let degraded = '';
  let budgetExhaustedBy = '';
  let finishReason = 'stop';
  let boundaryTrimmed = 0;
  let boundaryConflicts = 0;
  // 前情账本注入次数：第 2 组起每次起稿都带一份。
  let ledgerGroups = 0;
  // 写手提问：每章最多一次，问到就停下，把问题交给作者。
  let askUsed = false;
  let needInfo = null;

  const invoke = async ({ instruction, group, kind }) => {
    callCount += 1;
    const startedAt = Date.now();
    const out = await runSegment({ instruction, group, kind, callIndex: callCount });
    const durationMs = Date.now() - startedAt;
    const content = String(out?.content || '').trim();
    const entry = {
      call: callCount,
      kind,
      group: group.index,
      beatIds: group.beatIds,
      durationMs,
      finishReason: out?.finishReason || '',
      chars: countWords(content),
      usage: out?.usage || null,
    };
    calls.push(entry);
    log(entry);
    if (out?.finishReason) finishReason = out.finishReason;
    return { ...out, content };
  };

  for (const group of groups) {
    if (degraded) break;
    if (callCount >= maxCalls) {
      degraded = 'call_limit';
      budgetExhaustedBy = 'draft';
      break;
    }

    progress({ phase: 'segment', index: group.index, total: groups.length, beatIds: group.beatIds });
    const writtenText = stitchGroups(groups, existingBody);
    const tail = tailParagraphs(writtenText, 3);
    // 每组写完后把已发生的事实整理成账本，随下一组指令传入。
    // 尾三段仍然保留，但只负责衔接语气，不再是唯一记忆。
    const ledger = buildGroupLedger({ groups, groupIndex: group.index, characters });
    if (ledger) ledgerGroups += 1;
    // 前文装配：最近原文 + 更早梗概 + 状态卡（道具在谁手里、时间、位置）。
    const context = buildChapterContext({
      text: writtenText,
      characters,
      propNames: collectPropNames(groups, writtenText, characters),
    });
    const instruction = buildSegmentInstruction({
      plan,
      group,
      groups,
      tail,
      brief,
      ledger,
      context,
      profile,
      allowAsk,
    });

    let out;
    try {
      out = await invoke({ instruction, group, kind: 'initial' });
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
      degraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
      break;
    }

    // 写手认为信息不足：停在这一组，把问题交给作者。
    // 必须在「没正文」的判断之前——提问时 content 本来就是空的。
    const ask = allowAsk && !askUsed ? parseWriterAsk(out.parsed) : null;
    if (ask) {
      askUsed = true;
      needInfo = { ...ask, groupIndex: group.index, beatIds: group.beatIds.slice() };
      break;
    }

    if (!out.content) {
      degraded = 'empty';
      break;
    }

    group.called = true;
    // 中间组不许提前收尾：命中收尾语气的末句直接去掉。
    const initialContent = group.isLast ? out.content : stripClosingTail(out.content);
    const bounded = enforceGroupBoundary({ content: initialContent, group, groups });
    if (bounded.boundaryTrimmed) boundaryTrimmed += 1;
    if (bounded.boundaryConflict) boundaryConflicts += 1;
    group.content = bounded.content;
  }

  // 写手提问时本轮到此为止：已写的组作废，等作者答完带答案重跑。
  // 之所以不保留半章，是因为答案可能推翻前文已经写下的事实。
  if (needInfo) {
    return {
      groups,
      content: '',
      contentBeforeMerge: '',
      mergeScenes,
      mergedParagraphs: 0,
      action: 'append',
      calls,
      callCount,
      degraded: '',
      budgetExhaustedBy: '',
      ledgerGroups,
      continuityIssues: [],
      boundaryTrimmed,
      boundaryConflicts,
      truncated: false,
      originalChars: 0,
      chars: 0,
      charsBeforeMerge: 0,
      finishReason,
      usage: usageSum(calls),
      needInfo,
    };
  }

  const composed = composeChapterContent({ groups, existingBody, mergeScenes, profile });
  // 交付前只做跑飞兜底截断；作者关掉场景合并时同样只截断，不改段落。
  const normalized = normalizeChapterShape(composed.content, profile);
  const beforeNormalized = normalizeChapterShape(composed.contentBeforeMerge, profile);
  // 拼接后立刻检查：重复描写与时间倒序只记问题，重写交给 rewriteMissingGroups。
  const continuityIssues = detectContinuityIssues({ groups });
  return {
    groups,
    content: normalized.content,
    // 同一份稿子的合并前形态，用来对比段落呼吸；默认合并开启。
    contentBeforeMerge: beforeNormalized.content,
    mergeScenes,
    mergedParagraphs: composed.mergedParagraphs,
    action: 'append',
    calls,
    callCount,
    degraded,
    budgetExhaustedBy,
    // 前情账本注入次数与拼接后检出的连续性问题。
    ledgerGroups,
    continuityIssues,
    boundaryTrimmed,
    boundaryConflicts,
    truncated: normalized.truncated,
    originalChars: normalized.originalChars,
    chars: normalized.chars,
    charsBeforeMerge: beforeNormalized.chars,
    finishReason,
    usage: usageSum(calls),
  };
}

/** 覆盖报告里的节拍 id 落在哪些组。 */
function groupsForIds(groups, ids) {
  const wanted = new Set((ids || []).filter(Boolean));
  return groups.filter((g) => g.beatIds.some((id) => wanted.has(id)));
}

/**
 * 重写后本组字数低于原稿的这个比例，就整组回滚。
 *
 * 取舍写死在这里：内容不缩水优先于段落形态。宁可有几段超长，
 * 也不许一次「修形状」把本组砍掉 15% 以上——实测重写能把全章从 4,608 压到 2,823。
 */
const REWRITE_SHRINK_RATIO = 0.85;

/** 从模型返回里取出逐拍正文；没按 JSON 返回时，单拍整段正文就是该拍。 */
function rewrittenBeatsFrom(out, shots) {
  const rows = out && out.parsed && Array.isArray(out.parsed.beats) ? out.parsed.beats : [];
  const parsed = rows
    .map((row) => {
      const id = String((row && row.id) || '').trim();
      const paragraphs = Array.isArray(row && row.paragraphs)
        ? row.paragraphs.map((p) => String(p || '').trim()).filter(Boolean)
        : splitParagraphs(String((row && row.content) || ''));
      return { id, paragraphs };
    })
    .filter((row) => row.id && row.paragraphs.length);
  if (parsed.length) return parsed;
  if ((shots || []).length === 1) {
    return [{ id: shots[0].id, paragraphs: splitParagraphs(String((out && out.content) || '')) }];
  }
  return [];
}

/**
 * 只重写缺拍/写得弱/违规的拍。
 *
 * 其他拍与其他组按快照原样拼回——整组重写会把合格部分一起洗一遍，
 * 实测一次能把全章从 6,679 字压到 4,128；调用次数也会直接顶到上限。
 */
async function rewriteMissingGroups({
  plan,
  groups,
  coverage,
  existingBody = '',
  runSegment,
  maxCalls = MAX_SEGMENT_CALLS,
  callCount = 0,
  mergeScenes = true,
  brief = null,
  mustReveal = [],
  mustWithholdIds = [],
  invariantConflicts = [],
  continuityIssues = [],
  mustRevealIds = [],
  prematureReveal = [],
  characters = [],
  profile = DEFAULT_PROFILE,
  log = () => {},
  progress = () => {},
}) {
  const calls = [];
  let count = callCount;
  let degraded = '';
  let budgetExhaustedBy = '';
  const skippedGroups = [];
  let finishReason = 'stop';
  let rewroteGroups = 0;
  let boundaryTrimmed = 0;
  const failedGroups = [];
  // 按组记账：重写后本组低于原稿 85% 就回滚，逐组留痕（组/拍/前后/差值/原因）。
  const groupDeltas = [];
  const rewriteReverted = [];

  const weakIds = (coverage?.weak || []).map((w) => w.id);
  const dupIds = coverage?.handoverDuplicated || [];
  const conflictIds = (invariantConflicts || []).map((conflict) => conflict.beatId);
  // 连续性问题只点名受影响的拍：重演/倒回所在的组重写，其他组原样保留。
  const continuityIds = [
    ...new Set((continuityIssues || []).flatMap((issue) => issue.beatIds || []).filter(Boolean)),
  ];
  // 信息释放时间表：该在哪一拍说（缺）、以及已经提前说漏的拍（删）。
  const revealIds = [...new Set((mustRevealIds || []).filter(Boolean))];
  const prematureIds = [
    ...new Set((prematureReveal || []).map((item) => item && item.actualBeat).filter(Boolean)),
  ];
  const missingIds = [
    ...(coverage?.missing || []),
    ...weakIds,
    ...dupIds,
    ...(mustWithholdIds || []),
    ...conflictIds,
    ...continuityIds,
    ...revealIds,
    ...prematureIds,
  ];
  const wanted = new Set(missingIds);
  const factsOnly = !groupsForIds(groups, missingIds).length && (mustReveal || []).length > 0;
  const affected = factsOnly ? groups.slice(0, 1) : groupsForIds(groups, missingIds);

  for (const group of affected) {
    const beats = factsOnly ? group.beats : group.beats.filter((beat) => wanted.has(beat.id));
    if (!beats.length) continue;

    // 预算表切死的重写配额：到顶只交付已改的组，剩余组必须记名，
    // 不能只写一句「到上限」——线上就是这样把「重写吃光预算」藏起来的。
    if (count >= maxCalls) {
      degraded = 'call_limit';
      budgetExhaustedBy = 'rewrite';
      skippedGroups.push(group.index);
      continue;
    }

    progress({ phase: 'rewrite', index: group.index, total: groups.length, beatIds: beats.map((b) => b.id) });
    const before = groups
      .filter((g) => g.index < group.index)
      .map((g) => g.content)
      .filter(Boolean)
      .join('\n\n');
    const afterGroup = groups.find((g) => g.index === group.index + 1);
    const nextHead = afterGroup ? splitParagraphs(afterGroup.content).slice(0, 2).join('\n\n') : '';

    // 替换前的本组原稿：回滚时原样放回。
    const snapshot = group.content;

    const instruction = buildBeatRewriteInstruction({
      plan,
      group,
      groups,
      // 只为补背景事实强制重写时，把本组原有节拍一并列出来，避免补一句身世却丢掉本组动作。
      problemIds: factsOnly ? group.beatIds : (coverage?.missing || []),
      weakIds: factsOnly ? [] : weakIds,
      handoverDupIds: factsOnly ? [] : (coverage?.handoverDuplicated || []),
      mustWithholdIds: factsOnly ? [] : (mustWithholdIds || []),
      invariantConflicts: factsOnly ? [] : (invariantConflicts || []),
      continuityIssues: factsOnly ? [] : (continuityIssues || []),
      mustRevealIds: factsOnly ? [] : revealIds,
      prematureReveal: factsOnly ? [] : (prematureReveal || []),
      tail: tailParagraphs(before || existingBody, 3),
      nextHead,
      brief,
      mustReveal,
      // 重写最容易把前文已经发生的事改掉：带上状态卡与梗概，
      // 让模型看得见「符传现在在谁手里、已经做过什么动作」。
      context: buildChapterContext({
        text: stitchGroups(groups, existingBody),
        characters,
        propNames: collectPropNames(groups, stitchGroups(groups, existingBody), characters),
      }),
    });

    count += 1;
    const startedAt = Date.now();
    let out;
    try {
      out = await runSegment({ instruction, group, kind: 'rewrite', callIndex: count });
    } catch (err) {
      if (err.name === 'AbortError' || err.code === 'AI_ABORTED') throw err;
      degraded = err.code === 'AI_TIMEOUT' ? 'timeout' : 'error';
      failedGroups.push(group.index);
      break;
    }

    const durationMs = Date.now() - startedAt;
    const content = String(out?.content || '').trim();
    // 重写按原因记账：缺拍（含弱拍、重复、补事实）/ 禁写 / 连续性 / 揭示。
    // 同一组同时有多类问题时仍只发一次请求，所以这里记的是「这次请求覆盖了哪些原因」。
    const reasons = [];
    if (!factsOnly && beats.some((beat) => (coverage?.missing || []).includes(beat.id) || weakIds.includes(beat.id) || dupIds.includes(beat.id))) reasons.push('missing');
    if (!factsOnly && beats.some((beat) => (mustWithholdIds || []).includes(beat.id) || conflictIds.includes(beat.id))) reasons.push('forbidden');
    if (!factsOnly && beats.some((beat) => continuityIds.includes(beat.id))) reasons.push('continuity');
    if (!factsOnly && beats.some((beat) => revealIds.includes(beat.id) || prematureIds.includes(beat.id))) reasons.push('reveal');
    const entry = {
      call: count,
      kind: 'rewrite',
      group: group.index,
      beatIds: beats.map((beat) => beat.id),
      reasons,
      durationMs,
      finishReason: out?.finishReason || '',
      chars: countWords(content),
      usage: out?.usage || null,
    };
    calls.push(entry);
    log(entry);
    if (out?.finishReason) finishReason = out.finishReason;

    const rows = rewrittenBeatsFrom(out, beats.map((beat) => ({ id: beat.id })));
    if (!rows.length) {
      failedGroups.push(group.index);
      continue;
    }

    // 只清洗点名拍的正文；同组其他拍连一个字都不碰。
    const cleaned = rows
      .map((row) => {
        const joined = row.paragraphs.join('\n\n');
        const safe = group.isLast ? joined : stripClosingTail(joined);
        const bounded = enforceGroupBoundary({ content: safe, group, groups });
        if (bounded.boundaryTrimmed) boundaryTrimmed += 1;
        return { id: row.id, paragraphs: splitParagraphs(bounded.content) };
      })
      .filter((row) => row.paragraphs.length);
    if (!cleaned.length) {
      failedGroups.push(group.index);
      continue;
    }

    // 先按真实拍边界切出各拍段落，再把点名拍换成模型新写的段。
    // 用真实边界而不是拼接后按权重反推：反推会把段数摊到没重写的拍上。
    const baseParagraphs = splitParagraphs(snapshot);
    const baseRanges = beatParagraphRanges(group.beats, baseParagraphs.length);
    const byId = new Map(cleaned.map((row) => [row.id, row.paragraphs]));
    const chunks = group.beats.map((beat, index) => {
      const next = byId.get(beat.id);
      if (next && next.length) return next.slice();
      const [from, to] = baseRanges[index] || [0, 0];
      return baseParagraphs.slice(from, to);
    });
    const nextContent = chunks.flat().join('\n\n');

    // 内容不缩水优先：本组被砍掉 15% 以上就整组回滚，缺口如实记在 rewriteReverted。
    const groupBeforeChars = countWords(snapshot);
    const groupAfterChars = countWords(nextContent);
    const groupRatio = groupBeforeChars
      ? Math.round((groupAfterChars / groupBeforeChars) * 1000) / 1000
      : 1;
    const groupDelta = groupAfterChars - groupBeforeChars;
    const beatIdsOfGroup = beats.map((beat) => beat.id);
    if (groupBeforeChars > 0 && groupRatio < REWRITE_SHRINK_RATIO) {
      group.content = snapshot;
      rewriteReverted.push({
        group: group.index,
        beatIds: beatIdsOfGroup,
        before: groupBeforeChars,
        after: groupAfterChars,
        delta: groupDelta,
        ratio: groupRatio,
        reason: `重写后 ${groupAfterChars}/${groupBeforeChars} 字（${Math.round(groupRatio * 100)}%），低于原稿 85%`,
      });
      groupDeltas.push({
        group: group.index,
        beatIds: beatIdsOfGroup,
        before: groupBeforeChars,
        after: groupAfterChars,
        delta: groupDelta,
        ratio: groupRatio,
        reverted: true,
      });
      continue;
    }
    group.content = nextContent;
    groupDeltas.push({
      group: group.index,
      beatIds: beatIdsOfGroup,
      before: groupBeforeChars,
      after: groupAfterChars,
      delta: groupDelta,
      ratio: groupRatio,
      reverted: false,
    });
    rewroteGroups += 1;
  }

  const composed = composeChapterContent({ groups, existingBody, mergeScenes, profile });
  // 交付前只做跑飞兜底截断。
  const normalized = normalizeChapterShape(composed.content, profile);
  const beforeNormalized = normalizeChapterShape(composed.contentBeforeMerge, profile);
  return {
    groups,
    content: normalized.content,
    contentBeforeMerge: beforeNormalized.content,
    mergeScenes,
    mergedParagraphs: composed.mergedParagraphs,
    calls,
    callCount: count,
    degraded,
    budgetExhaustedBy,
    skippedGroups,
    rewroteGroups,
    failedGroups,
    boundaryTrimmed,
    groupDeltas,
    rewriteReverted,
    truncated: normalized.truncated,
    originalChars: normalized.originalChars,
    chars: normalized.chars,
    charsBeforeMerge: beforeNormalized.chars,
    finishReason,
    usage: usageSum(calls),
  };
}


/**
 * 调用预算记账：按调用类别统计实际消耗，并把「哪一类把预算用掉」带出来。
 *
 * 交付时写进 beatCheck.callBudget。只写「达到上限」不够——线上那次
 * 看到的是 6 次起稿调用，真正把剩余预算用光的是重写。
 */
function summarizeCallBudget(calls, options = {}) {
  const limit = Number(options.limit) || MAX_SEGMENT_CALLS;
  const byKind = { initial: 0, rewrite: 0, reader: 0 };
  const rewriteReasons = {};
  for (const call of calls || []) {
    const kind = String(call && call.kind ? call.kind : 'unknown');
    byKind[kind] = (byKind[kind] || 0) + 1;
    if (kind === 'rewrite' && Array.isArray(call.reasons)) {
      for (const reason of call.reasons) {
        rewriteReasons[reason] = (rewriteReasons[reason] || 0) + 1;
      }
    }
  }
  return {
    limit,
    used: (calls || []).length,
    remaining: Math.max(0, limit - (calls || []).length),
    quotas: { ...SEGMENT_CALL_BUDGET },
    byKind,
    rewriteReasons,
    exhaustedBy: options.exhaustedBy || '',
    skippedGroups: options.skippedGroups || [],
    priority: ['initial', 'rewrite', 'reader'],
  };
}

/** 分段起稿降级时给作者看的徽标。 */
function segmentBadge(degraded, exhaustedBy = '') {
  if (!degraded) return '';
  if (degraded === 'call_limit') {
    const stage = { draft: '起稿', rewrite: '重写', reader: '读者审' }[exhaustedBy] || '';
    return stage
      ? `【分段起稿：${stage}的调用预算用尽，已交付已写部分】`
      : '【分段起稿：调用次数达到上限，已交付已写部分】';
  }
  if (degraded === 'timeout') return '【分段起稿：有分组超时，已交付已写部分】';
  if (degraded === 'empty') return '【分段起稿：有分组没有返回正文，已交付已写部分】';
  return '【分段起稿：有分组失败，已交付已写部分】';
}

module.exports = {
  MAX_BEATS_PER_GROUP,
  TARGET_CHAPTER_CHARS,
  TARGET_CHAPTER_CJK,
  MAX_CHAPTER_CHARS,
  MAX_SEGMENT_CALLS,
  SEGMENT_CALL_BUDGET,
  summarizeCallBudget,
  joinOrphanClosingQuoteParagraphs,
  // 前文装配：最近原文 + 更早梗概 + 状态卡
  buildChapterContext,
  contextBlock,
  collectPropNames,
  propHolding,
  buildEarlierDigest,
  MERGE_MAX_PARAGRAPH_CHARS,
  SCENE_SHIFT_RE,
  SHAPE_PARAGRAPH_MIN,
  SHAPE_PARAGRAPH_MAX,
  SHAPE_BEAT_TOLERANCE,
  SHAPE_SHORT_RUN,
  SHAPE_SHORT_FRAGMENT_MAX,
  SHAPE_BUCKETS,
  SHAPE_HARD_MAX,
  SHAPE_40_79_MAX_RATIO,
  SHAPE_MEAN_MIN,
  SHAPE_MEAN_MAX,
  SAMPLE_SHORT_SENTENCE_RATIO,
  SHORT_SENTENCE_RATIO_LIMIT,
  SHORT_SENTENCE_MAX_CHARS,
  SAMPLE_QUOTE_SPANS_PER_KILO,
  QUOTE_SPAN_LIMIT,
  SAMPLE_DIALOGUE_RATIO,
  DIALOGUE_RATIO_LIMIT,
  DIALOGUE_RATIO_MIN,
  SAMPLE_IMAGERY_PER_KILO,
  IMAGERY_LIMIT,
  SAMPLE_GENERIC_REF_PER_KILO,
  GENERIC_REF_LIMIT,
  SAMPLE_TOTAL_PARAGRAPHS,
  SAMPLE_MEAN_CHARS,
  SAMPLE_MEDIAN_CHARS,
  SAMPLE_MIN_CHARS,
  SAMPLE_MAX_CHARS,
  SAMPLE_BUCKET_COUNTS,
  SHAPE_MEASURE,
  SHAPE_KINDS,
  CLOSING_RE,
  splitParagraphs,
  tailParagraphs,
  paragraphSimilarity,
  mergeSceneParagraphs,
  beatParagraphRanges,
  checkParagraphShape,
  summarizeShapeViolations,
  evaluateShapeDelivery,
  repairShortSentences,
  formatShapeShortfall,
  composeChapterContent,
  beatMarkers,
  enforceGroupBoundary,
  buildBoundaryBlock,
  buildHandoffRules,
  planSegments,
  buildSegmentInstruction,
  // 写手提问：规则文本与问题归一化
  MAX_WRITER_QUESTIONS,
  buildAskRules,
  parseWriterAsk,
  buildGroupLedger,
  ledgerBlock,
  lastPositionHints,
  detectContinuityIssues,
  detectChapterContinuityIssues,
  diffContinuityIssues,
  removeRepeatedParagraphs,
  removeParagraphsFromGroups,
  buildContinuityRevisionInstruction,
  buildBeatRewriteInstruction,
  stripClosingTail,
  appendFresh,
  stitchGroups,
  trimToChars,
  normalizeChapterShape,
  SHAPE_MERGE_MAX,
  usageSum,
  draftInSegments,
  groupsForIds,
  rewriteMissingGroups,
  segmentBadge,
};
