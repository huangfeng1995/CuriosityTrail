'use strict';

/**
 * 交付质量门禁（确定性、离线）。
 *
 * 只做本地可证伪的检查，不调用模型、不读网络：
 *   1. 能否解析/应用：正文非空、段落可切分、选题简报（brief）可解析；
 *   2. 字数区间：按作品目标字数 ±20% 推导（与写作链路同一口径）；
 *   3. 黑名单：写手提示词里的绝对黑名单，命中即不过；
 *   4. 节拍覆盖：按选题简报的关键词逐项核对必发事件是否落地；
 *   5. 重复候选：整段/整句重复，以及同一「把某物交给某人」动作重复出现；
 *      只列出「疑似重复对」并追问含义是否相同，不按次数拦交付；
 *   6. 数字类事实冲突：年龄差、年号年份差、同一对象的数量、持有物状态。
 *
 * 返回结构固定（版本号 + 检查项 + 原因列表），同一份正文连跑多次结果逐项一致。
 * 是否阻塞由 qualityConfig 的规则开关决定：作者关掉的规则只提示、不拦交付。
 */

const crypto = require('crypto');

const { measureText, splitParagraphs } = require('../baseline/profile');
const { chapterWordsBand } = require('../agent/writingConfig');

const GATE_VERSION = 1;
const DEFAULT_CHAPTER_WORDS = 5047;

/** 年号元年（公历）。只用于同一段内「年号→年号」的年份差核对。 */
const ERA_BASE = Object.freeze({
  光和: 178,
  中平: 184,
  初平: 190,
  兴平: 194,
  建安: 196,
  延康: 220,
  黄初: 220,
});

const CN_DIGITS = Object.freeze({
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
});

/** 中文/阿拉伯数字 → 数值；无法解析返回 null。只接受 1–9999 的简单写法。 */
function parseNumber(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!text) return null;
  if (/^[0-9]+$/.test(text)) return Number(text);

  let total = 0;
  let section = 0;
  let digit = 0;
  let touched = false;
  for (const ch of text) {
    if (ch === '十') {
      section += (digit || 1) * 10;
      digit = 0;
      touched = true;
    } else if (ch === '百') {
      section += (digit || 1) * 100;
      digit = 0;
      touched = true;
    } else if (ch === '千') {
      section += (digit || 1) * 1000;
      digit = 0;
      touched = true;
    } else if (ch === '万') {
      total += (section + digit) * 10000;
      section = 0;
      digit = 0;
      touched = true;
    } else if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      digit = CN_DIGITS[ch];
      touched = true;
    } else {
      return null;
    }
  }
  if (!touched) return null;
  const value = total + section + digit;
  return value > 0 && value <= 9999 ? value : null;
}

/** 把偏移量落成「段号 + 原文摘句」，证据永远能在正文里找到。 */
function locate(text, index, length = 0) {
  const source = String(text || '');
  const paragraphs = splitParagraphs(source);
  let offset = 0;
  let paragraphIndex = 0;
  for (let i = 0; i < paragraphs.length; i += 1) {
    const start = source.indexOf(paragraphs[i], offset);
    const end = start + paragraphs[i].length;
    if (index >= start && index <= end) {
      paragraphIndex = i;
      break;
    }
    offset = end;
    paragraphIndex = i;
  }

  let left = 0;
  for (let i = Math.min(index, source.length) - 1; i >= 0; i -= 1) {
    if ('。！？\n'.includes(source[i])) {
      left = i + 1;
      break;
    }
  }
  const tail = source.slice(index + length);
  const stop = tail.search(/[。！？\n]/);
  const right = stop < 0 ? source.length : index + length + stop + 1;
  let quote = source.slice(left, right).trim();
  if (quote.length > 80) quote = quote.slice(0, 80);
  return { paragraphIndex, quote };
}

/** 扫描全部匹配，返回带位置与证据的条目。 */
function collect(text, regex, build) {
  const source = String(text || '');
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  const out = [];
  let match = re.exec(source);
  while (match) {
    const item = build(match, source);
    if (item) {
      out.push({
        ...item,
        index: match.index,
        ...locate(source, match.index, match[0].length),
      });
    }
    match = re.exec(source);
  }
  return out;
}

function uniqBy(items, keyOf) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 各项检查
// ---------------------------------------------------------------------------

function checkInput({ text, brief }) {
  const source = String(text || '');
  const paragraphs = splitParagraphs(source);
  const problems = [];
  if (!source.trim()) problems.push('正文为空');
  if (!paragraphs.length) problems.push('切不出任何段落');
  if (brief !== undefined && brief !== null && (typeof brief !== 'object' || Array.isArray(brief))) {
    problems.push('选题简报不是对象，无法应用');
  }
  return {
    id: 'input',
    name: '能否解析/应用',
    status: problems.length ? 'fail' : 'pass',
    severity: problems.length ? 'block' : 'info',
    detail: problems.length ? problems.join('；') : `正文 ${paragraphs.length} 段，选题简报可解析`,
    evidence: [],
  };
}

function checkWords(measured, chapterWords) {
  const band = chapterWordsBand(chapterWords);
  const ok = measured.words >= band.min && measured.words <= band.max;
  return {
    id: 'words',
    name: '字数区间',
    status: ok ? 'pass' : 'fail',
    severity: ok ? 'info' : 'block',
    detail: `本章 ${measured.words} 字，要求 ${band.min}–${band.max} 字（目标 ${chapterWords}）`,
    evidence: [],
    numbers: { words: measured.words, min: band.min, max: band.max, target: chapterWords },
  };
}

function checkBlacklist(measured) {
  const hits = measured.blacklistHits || [];
  const total = hits.reduce((sum, hit) => sum + hit.count, 0);
  return {
    id: 'blacklist',
    name: '黑名单词',
    status: total ? 'fail' : 'pass',
    severity: total ? 'block' : 'info',
    detail: total
      ? hits.map((hit) => `${hit.word}×${hit.count}（${hit.group}）`).join('、')
      : '未命中写手提示词里的绝对黑名单',
    evidence: [],
    hits,
  };
}

/** 简报条目：兼容 {items:[...]} 与 {beats:[...]} 两种给法。 */
function normalizeBriefItems(brief) {
  if (!brief || typeof brief !== 'object') return [];
  if (Array.isArray(brief.items)) return brief.items;
  if (Array.isArray(brief.beats)) {
    return brief.beats.map((beat) => ({
      id: beat.id,
      kind: 'beat',
      text: beat.event || beat.goal || '',
      keywords: Array.isArray(beat.keywords) ? beat.keywords : [],
    }));
  }
  return [];
}

function checkBeats({ text, brief }) {
  const source = String(text || '');
  const items = normalizeBriefItems(brief);
  if (!items.length) {
    return {
      id: 'beats',
      name: '节拍覆盖',
      status: 'skip',
      severity: 'info',
      detail: '没有提供选题简报，跳过节拍核对',
      evidence: [],
      coverage: null,
    };
  }

  // mustWithhold 是「不要解释」的缺席检查，关键词命中与否不代表违规，不参与覆盖统计。
  const checked = items.filter((item) => item && item.kind !== 'mustWithhold');
  const results = checked.map((item) => {
    const keywords = (Array.isArray(item.keywords) ? item.keywords : [])
      .map((word) => String(word || '').trim())
      .filter(Boolean);
    if (!keywords.length) {
      return { id: item.id, text: item.text || '', status: 'skip', keyword: '' };
    }
    const keyword = keywords.find((word) => source.includes(word)) || '';
    return {
      id: item.id,
      text: item.text || '',
      status: keyword ? 'pass' : 'fail',
      keyword,
    };
  });

  const missing = results.filter((item) => item.status === 'fail');
  const skipped = results.filter((item) => item.status === 'skip');
  const covered = results.filter((item) => item.status === 'pass');
  const evidence = covered
    .filter((item) => item.keyword)
    .slice(0, 20)
    .map((item) => {
      const index = source.indexOf(item.keyword);
      return { ...locate(source, index, item.keyword.length), keyword: item.keyword, itemId: item.id };
    });

  const details = [];
  if (missing.length) {
    details.push(`缺 ${missing.length} 项：${missing.map((item) => `${item.id}${item.text ? `「${item.text.slice(0, 20)}」` : ''}`).join('、')}`);
  } else {
    details.push(`必发项 ${covered.length}/${results.length} 已落地`);
  }
  if (skipped.length) details.push(`${skipped.length} 项没给关键词，未核对`);

  return {
    id: 'beats',
    name: '节拍覆盖',
    status: missing.length ? 'fail' : 'pass',
    severity: missing.length ? 'block' : 'info',
    detail: details.join('；'),
    evidence,
    coverage: {
      total: results.length,
      covered: covered.length,
      missing: missing.map((item) => item.id),
      skipped: skipped.map((item) => item.id),
      items: results,
    },
  };
}

function normalizeForCompare(text) {
  return String(text || '')
    .replace(/[\s，。！？；：、,.!?;:“”‘’「」『』【】《》…—\-（）()]/g, '')
    .trim();
}

/**
 * 重复候选。
 *
 * 产品约定（质量专项第一批）：重复不设次数阈值，只输出「疑似重复对」，
 * 由作者/评审逐对回答「这次重复和上一次的含义一样吗」。
 * 因此这里永远只提示、不拦交付：含义变了的重复（锁扣第一次不严是掩饰、
 * 第三次不严是他知道自己在掩饰）必须能原样保留。
 */
function checkDuplicate(text) {
  const source = String(text || '');
  const paragraphs = splitParagraphs(source);

  const paragraphHits = [];
  const seenParagraphs = new Map();
  paragraphs.forEach((paragraph, index) => {
    const key = normalizeForCompare(paragraph);
    if (key.length < 20) return;
    if (seenParagraphs.has(key)) {
      paragraphHits.push({ first: seenParagraphs.get(key), second: index, quote: paragraph.slice(0, 60) });
    } else {
      seenParagraphs.set(key, index);
    }
  });

  const sentenceHits = [];
  const seenSentences = new Map();
  let sentenceOffset = 0;
  const sentences = source.split(/(?<=[。！？\n])/);
  for (const sentence of sentences) {
    const key = normalizeForCompare(sentence);
    const offset = sentenceOffset;
    sentenceOffset += sentence.length;
    if (key.length < 16) continue;
    if (seenSentences.has(key)) {
      const first = seenSentences.get(key);
      sentenceHits.push({
        first: locate(source, first.offset, first.text.length).paragraphIndex,
        second: locate(source, offset, sentence.length).paragraphIndex,
        firstOffset: first.offset,
        secondOffset: offset,
        quote: sentence.trim().slice(0, 60),
      });
    } else {
      seenSentences.set(key, { text: sentence.trim(), offset });
    }
  }

  // 「把某物交给某人」：同一动作（动词 + 物件）在不同段重复出现。
  // 不按次数判违规，只给出前一次与这一次组成的疑似对。
  const transfers = collect(
    source,
    /(?:把|将)([^，。！？：；\s]{1,8}?)(递给|交给|塞给|送给|递到)/,
    (match) => {
      const object = match[1];
      return { object, verb: match[2], key: `${match[2]}:${normalizeForCompare(object)}` };
    }
  );
  const byKey = new Map();
  for (const item of transfers) {
    if (!byKey.has(item.key)) byKey.set(item.key, []);
    byKey.get(item.key).push(item);
  }
  const transferHits = [];
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    const first = list[0];
    for (const next of list.slice(1)) {
      transferHits.push({
        object: first.object,
        verb: first.verb,
        first: first.paragraphIndex,
        second: next.paragraphIndex,
        firstQuote: first.quote,
        secondQuote: next.quote,
        question: '这次交付和上一次的含义一样吗？一样才算重复。',
      });
    }
  }

  const candidates = [
    ...paragraphHits.map((hit) => ({
      kind: 'paragraph',
      first: hit.first,
      second: hit.second,
      firstQuote: hit.quote,
      secondQuote: hit.quote,
      question: '这次整段重复和上一次的含义一样吗？一样才算重复。',
    })),
    ...sentenceHits.map((hit) => ({
      kind: 'sentence',
      first: hit.first,
      second: hit.second,
      firstQuote: hit.quote,
      secondQuote: hit.quote,
      question: '这次整句重复和上一次的含义一样吗？一样才算重复。',
    })),
    ...transferHits.map((hit) => ({
      kind: 'transfer',
      first: hit.first,
      second: hit.second,
      firstQuote: hit.firstQuote,
      secondQuote: hit.secondQuote,
      question: hit.question,
    })),
  ];

  const failed = candidates.length > 0;
  const details = [];
  if (paragraphHits.length) details.push(`疑似整段重复 ${paragraphHits.length} 对`);
  if (sentenceHits.length) details.push(`疑似整句重复 ${sentenceHits.length} 对`);
  if (transferHits.length) {
    details.push(
      `疑似交付动作重复 ${transferHits.length} 对：${transferHits
        .map((hit) => `${hit.verb}「${hit.object}」`)
        .join('、')}`
    );
  }

  return {
    id: 'duplicate',
    name: '重复交付',
    status: failed ? 'fail' : 'pass',
    // 只提示、不拦交付：含义是否相同必须人来判断，脚本不设次数阈值。
    severity: failed ? 'warn' : 'info',
    blocking: false,
    detail: failed
      ? `逐对核对「这次重复和上一次的含义一样吗」：${details.join('；')}`
      : '未发现疑似重复对',
    evidence: candidates.slice(0, 6).flatMap((hit) => [
      { paragraphIndex: hit.first, quote: hit.firstQuote },
      { paragraphIndex: hit.second, quote: hit.secondQuote },
    ]),
    repeats: { paragraphs: paragraphHits, sentences: sentenceHits, transfers: transferHits },
    candidates,
  };
}

/** 年龄、年号/年份差、数量、持有物。 */
function checkNumbers(text) {
  const source = String(text || '');
  const findings = [];

  // 1. 年龄：来的那年几岁 + 现在几岁 → 应为的年数。
  const arrivalAges = uniqBy(
    collect(source, /([0-9]+|[一二三四五六七八九十两]+)岁(?:那?年)?(?:来的|来|到的|进的)/, (match) => {
      const value = parseNumber(match[1]);
      return value ? { value, basis: `${match[1]}岁来的` } : null;
    }),
    (item) => `${item.value}@${item.index}`
  );
  const currentAges = uniqBy(
    collect(source, /(?:到现在|如今|今年|年方|刚满|已满)([0-9]+|[一二三四五六七八九十两]+)岁/, (match) => {
      const value = parseNumber(match[1]);
      return value ? { value, basis: `现在${match[1]}岁` } : null;
    }),
    (item) => `${item.value}@${item.index}`
  );

  const distinctArrival = [...new Set(arrivalAges.map((item) => item.value))];
  if (distinctArrival.length > 1) {
    findings.push({
      kind: 'age',
      detail: `到司马家的年龄出现两个互斥值：${distinctArrival.join(' 岁 / ')} 岁`,
      evidence: arrivalAges.map((item) => ({ paragraphIndex: item.paragraphIndex, quote: item.quote })),
    });
  }

  let derivedSpan = null;
  if (arrivalAges.length && currentAges.length) {
    const spans = [];
    for (const arrival of arrivalAges) {
      for (const current of currentAges) {
        const span = current.value - arrival.value;
        if (span > 0) spans.push(span);
      }
    }
    const distinctSpans = [...new Set(spans)];
    if (distinctSpans.length === 1) derivedSpan = distinctSpans[0];
  }

  // 2. 持续年数：只认与「寄养/没见/这N年」这类时长语义绑定的写法，避免把年号当成时长。
  const durationClaims = uniqBy(
    [
      ...collect(source, /([0-9]+|[一二三四五六七八九十百千两]+)年(?:没见|不见|没回过|没回去)/, (match) => {
        const value = parseNumber(match[1]);
        return value ? { value, raw: match[0], basis: '没见' } : null;
      }),
      ...collect(source, /扔[^。！？]{0,6}?([0-9]+|[一二三四五六七八九十百千两]+)年/, (match) => {
        const value = parseNumber(match[1]);
        return value ? { value, raw: match[0], basis: '扔下' } : null;
      }),
      ...collect(source, /这([0-9]+|[一二三四五六七八九十百千两]+)年[^。！？]{0,12}?(?:吃|住|养|在|来)/, (match) => {
        const value = parseNumber(match[1]);
        return value ? { value, raw: match[0], basis: '这N年' } : null;
      }),
      ...collect(source, /([0-9]+|[一二三四五六七八九十百千两]+)年[^。！？]{0,4}?(?:寄养|住在|住过|住到)/, (match) => {
        const value = parseNumber(match[1]);
        return value ? { value, raw: match[0], basis: '寄养/居住' } : null;
      }),
    ],
    (item) => `${item.value}@${item.index}`
  );

  if (derivedSpan !== null) {
    for (const claim of durationClaims) {
      if (claim.value === derivedSpan) continue;
      findings.push({
        kind: 'yearSpan',
        detail:
          `时间跨度对不上：正文说「${claim.raw.trim()}」=${claim.value} 年，` +
          `按「${arrivalAges[0].basis}、${currentAges[0].basis}」应为 ${derivedSpan} 年`,
        evidence: [
          { paragraphIndex: claim.paragraphIndex, quote: claim.quote },
          { paragraphIndex: arrivalAges[0].paragraphIndex, quote: arrivalAges[0].quote },
          { paragraphIndex: currentAges[0].paragraphIndex, quote: currentAges[0].quote },
        ],
      });
    }
  }

  // 3. 年号 → 年份差：同一段里出现两个年号时，与本段「这N年」的说法对照。
  const eraMentions = uniqBy(
    collect(source, /(光和|中平|初平|兴平|建安|延康|黄初)([一二三四五六七八九十0-9]+)年/, (match, str) => {
      const year = parseNumber(match[2]);
      const base = ERA_BASE[match[1]];
      if (!year || !base) return null;
      return { era: match[1], year, absolute: base + year - 1 };
    }),
    (item) => `${item.era}${item.year}`
  );
  const eraByParagraph = new Map();
  for (const item of eraMentions) {
    if (!eraByParagraph.has(item.paragraphIndex)) eraByParagraph.set(item.paragraphIndex, []);
    eraByParagraph.get(item.paragraphIndex).push(item);
  }
  for (const [paragraphIndex, list] of eraByParagraph) {
    if (list.length < 2) continue;
    const span = Math.abs(list[0].absolute - list[1].absolute);
    const tied = durationClaims.filter((claim) => claim.paragraphIndex === paragraphIndex && claim.raw.includes('这'));
    for (const claim of tied) {
      if (Math.abs(claim.value - span) < 1) continue;
      findings.push({
        kind: 'eraSpan',
        detail:
          `年号年份差对不上：${list[0].era}${list[0].year}年到${list[1].era}${list[1].year}年` +
          `相差 ${span} 年，正文却写「${claim.raw.trim()}」=${claim.value} 年`,
        evidence: [
          { paragraphIndex, quote: claim.quote },
          { paragraphIndex: list[0].paragraphIndex, quote: list[0].quote },
          { paragraphIndex: list[1].paragraphIndex, quote: list[1].quote },
        ],
      });
    }
  }

  // 4. 同一对象的数量：
  //    · 人数只认「数词 + 个/名/位 + 人」，避免把「一个是他爹」当成人数；
  //    · 物件只认具体量词（头/匹/把/张……），「两个字」这类叙述口径不进统计。
  const counts = uniqBy(
    [
      ...collect(source, /([0-9]+|[一二三四五六七八九十两]+)(?:个|名|位)人/, (match) => {
        const value = parseNumber(match[1]);
        return value ? { value, measure: '个', noun: '人', key: 'people' } : null;
      }),
      ...collect(
        source,
        /([0-9]+|[一二三四五六七八九十两]+)(头|匹|支|辆|座|间|件|把|张|柄|口|只|条|面|块|艘|根|盏|卷)([\u4e00-\u9fa5]{1,3})/,
        (match) => {
          const value = parseNumber(match[1]);
          if (!value) return null;
          return { value, measure: match[2], noun: match[3], key: `${match[2]}:${match[3]}` };
        }
      ),
    ],
    (item) => `${item.value}@${item.index}`
  );
  const countByKey = new Map();
  for (const item of counts) {
    // 人数跨段多半是不同的人群（门口两个人 / 屋里三个人），只在同一段内比对，
    // 避免把「两个陌生人」「屋里三个人」这种正常描写当成矛盾。
    const key = item.key === 'people' ? `people@p${item.paragraphIndex}` : item.key;
    if (!countByKey.has(key)) countByKey.set(key, []);
    countByKey.get(key).push(item);
  }
  for (const list of countByKey.values()) {
    const values = [...new Set(list.map((item) => item.value))];
    if (values.length < 2) continue;
    findings.push({
      kind: 'count',
      detail: `同一对象的数量对不上：「${list[0].measure}${list[0].noun}」出现了 ${values.join(' / ')} 两个值`,
      evidence: list.map((item) => ({ paragraphIndex: item.paragraphIndex, quote: item.quote })),
    });
  }

  // 5. 持有物：同一个人先「把某物交给别人」，后文又写他自己拿着它。
  const transfers = collect(
    source,
    /([\u4e00-\u9fa5]{2,4})把([^，。！？：；\s]{1,8}?)(?:递给|交给|塞给|送给|递到)/,
    (match) => ({ giver: match[1], object: match[2] })
  );
  for (const transfer of transfers) {
    const object = normalizeForCompare(transfer.object);
    if (!object || object.length < 1) continue;
    const rest = source.slice(transfer.index + 1);
    const later = new RegExp(
      `${transfer.giver}[^。！？]{0,10}(?:拿着|攥着|握着|带着|揣着|捏着|挂在)[^。！？]{0,8}${transfer.object.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
    );
    const match = later.exec(rest);
    if (!match) continue;
    const absolute = transfer.index + 1 + match.index;
    findings.push({
      kind: 'possession',
      detail: `持有物状态矛盾：${transfer.giver}把「${transfer.object}」交出去后，后文又写他拿着它`,
      evidence: [
        { paragraphIndex: transfer.paragraphIndex, quote: transfer.quote },
        { ...locate(source, absolute, match[0].length) },
      ],
    });
  }

  return {
    id: 'numbers',
    name: '数字类事实冲突',
    status: findings.length ? 'fail' : 'pass',
    severity: findings.length ? 'block' : 'info',
    detail: findings.length
      ? findings.map((item) => item.detail).join('；')
      : '年龄、年号年份差、数量、持有物未发现互斥说法',
    evidence: findings.flatMap((item) => item.evidence),
    findings,
    basis: {
      arrivalAges: arrivalAges.map((item) => item.value),
      currentAges: currentAges.map((item) => item.value),
      derivedSpan,
      durationClaims: durationClaims.map((item) => ({ value: item.value, raw: item.raw.trim() })),
    },
  };
}

/** 检查项 → qualityConfig 规则；没有映射的项不受规则开关影响。 */
const CHECK_RULE = Object.freeze({
  duplicate: 'factContinuity',
  numbers: 'quantityDate',
});

/** 作者关掉某条规则时，该项仍然报出来，但不拦交付。 */
function applyRulePolicy(check, rules) {
  const ruleId = CHECK_RULE[check.id];
  const ruleOff = Boolean(ruleId && rules && rules[ruleId] === false);
  if (check.status !== 'fail') {
    return { ...check, ruleId: ruleId || '', blocking: false };
  }
  // 检查项自己声明不拦（重复候选）：规则开关与严重度都不能把它升回 block。
  if (check.blocking === false) {
    return { ...check, ruleId: ruleId || '', severity: 'warn', blocking: false };
  }
  return {
    ...check,
    ruleId: ruleId || '',
    severity: ruleOff ? 'warn' : 'block',
    blocking: !ruleOff,
    detail: ruleOff
      ? `${check.detail}（作者关闭了「${ruleId}」规则，只提示不拦交付）`
      : check.detail,
  };
}

/**
 * 跑完整门禁。
 *
 * @param {{text?: string, brief?: Object|null, chapterWords?: number, rules?: Object}} input
 * @returns {Object} 固定结构的结果；status 为 pass/draft，draft 时 reasons 非空
 */
function evaluate(input = {}) {
  const text = String(input.text || '');
  const chapterWords = Number(input.chapterWords) > 0
    ? Number(input.chapterWords)
    : DEFAULT_CHAPTER_WORDS;
  const measured = measureText(text);

  const rawChecks = [
    checkInput({ text, brief: input.brief }),
    checkWords(measured, chapterWords),
    checkBlacklist(measured),
    checkBeats({ text, brief: input.brief }),
    checkDuplicate(text),
    checkNumbers(text),
  ];
  const checks = rawChecks.map((check) => applyRulePolicy(check, input.rules));

  const reasons = checks
    .filter((check) => check.status === 'fail')
    .map((check) => ({
      checkId: check.id,
      name: check.name,
      severity: check.blocking ? 'block' : 'warn',
      detail: check.detail,
      evidence: (check.evidence || []).slice(0, 6),
    }));

  const blocked = checks.some((check) => check.status === 'fail' && check.blocking);
  return {
    version: GATE_VERSION,
    status: blocked ? 'draft' : 'pass',
    reasons,
    checks,
    measured: {
      words: measured.words,
      paragraphs: measured.paragraphs,
      blacklistHits: measured.blacklistHits.length,
    },
    applied: {
      chapterWords,
      band: chapterWordsBand(chapterWords),
      rules: Object.fromEntries(
        Object.values(CHECK_RULE).map((ruleId) => [ruleId, !(input.rules && input.rules[ruleId] === false)])
      ),
    },
    inputHash: crypto.createHash('sha256').update(text).digest('hex'),
  };
}

/** 人可读摘要。顺序固定，便于对比两次运行。 */
function formatSummary(result) {
  const statusText = result.status === 'pass' ? '可交付（pass）' : '草稿（draft）';
  const lines = [`【交付质量门禁】${statusText}`];
  for (const check of result.checks) {
    const mark = check.status === 'pass' ? '通过' : check.status === 'fail' ? (check.blocking ? '不通过' : '提示') : '跳过';
    lines.push(`  ${mark}　${check.name}：${check.detail}`);
  }
  if (result.reasons.length) {
    lines.push('【需要改的地方】');
    result.reasons.forEach((reason, index) => {
      lines.push(`  ${index + 1}. [${reason.severity}] ${reason.name}：${reason.detail}`);
      for (const item of reason.evidence) {
        if (item && item.quote) lines.push(`     原文：${item.quote}`);
      }
    });
  }
  return lines.join('\n');
}

module.exports = {
  GATE_VERSION,
  CHECK_RULE,
  parseNumber,
  evaluate,
  formatSummary,
  checkNumbers,
  checkBeats,
  checkDuplicate,
};
