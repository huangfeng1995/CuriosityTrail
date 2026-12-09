'use strict';

/**
 * 范文基线档案与度量。
 *
 * 基线数字全部来自 `docs/superpowers/baseline/sample.md` 的实测，口径与线上
 * 完全一致（字数走 wordCount，句长/对白/比喻走 style/metrics），常量写死在这里
 * 而不是运行时读文件：生产镜像里没有 docs/，而且验收标准必须钉死，
 * 不能随文件改动悄悄漂移。测试会重新读一遍范文，断言这里每个数字仍等于实测值。
 *
 * 设计文档 H 节里的区间（总字数 2000–2300、句长均值 18–26、对白 25%–35%、
 * 专名 4–6 个/千字）是范文回填之前的推定值，与实测对不上；本模块一律以实测为准。
 */

const path = require('path');

const { countWords } = require('../wordCount');
const metrics = require('../style/metrics');

/** 范文路径。只给测试和评分脚本用，业务运行时不会读它。 */
const SAMPLE_PATH = path.join(__dirname, '../../../../docs/superpowers/baseline/sample.md');

/** 短句口径：与 shapeProfile 一致，12 字以内算一句没写完的短句。 */
const SHORT_SENTENCE_MAX_CHARS = 12;

/**
 * 范文实测基线。
 *
 * 任何一项都不能顺手取整：这些数就是及格线本身，改一个数就等于换了验收标准。
 */
const BASELINE = Object.freeze({
  words: 5047,
  wordsCjk: 4433,
  paragraphs: 45,
  paragraphMean: 112.16,
  paragraphMin: 23,
  paragraphMax: 314,
  sentenceAvg: 29.5,
  sentenceMax: 79,
  sentenceCount: 171,
  shortSentenceRatio: 12.3,
  dialogueRatio: 18,
  imageryPerKilo: 1.39,
  properNounPerKilo: 39.63,
  properNounDistinct: 43,
  beats: 6,
});

/**
 * 范文专名清单（沿用 docs/superpowers/baseline/measure.py 的人工清单）。
 *
 * 评分时换成考题自己的清单：专名密度是「清单命中数 / 千字」，
 * 清单外的专名不会被统计到，所以清单要覆盖正文里会出现的专名。
 */
const SAMPLE_PROPER_NOUNS = Object.freeze({
  person: Object.freeze([
    '杨平', '司马懿', '司马防', '杨俊', '司马朗', '仲达', '义和',
    '曹操', '曹孟德', '董仲颖', '袁本初', '吕奉先', '袁公路', '宋襄公',
  ]),
  place: Object.freeze([
    '温县', '许都', '河内', '获嘉', '西凉', '河北', '荆州', '山东', '中原', '司马府',
  ]),
  office: Object.freeze([
    '司空', '征辟', '符传', '传诏', '掾属', '曹掾', '京兆尹', '县令',
    '郡丞', '令史', '孝廉', '茂才', '署郎', '九卿', '列侯', '曲梁长', '传车',
  ]),
  era: Object.freeze(['光和四年', '建安四年', '光和', '建安']),
});

/**
 * 写手提示词里的「绝对黑名单」，逐组抄自 services/roles/writer.js。
 *
 * 测试会断言每一项都能在写手提示词里找到原文，避免两边各改各的。
 */
const BLACKLIST_GROUPS = Object.freeze([
  Object.freeze({
    group: '网文模板脸',
    words: Object.freeze(['嘴角勾起', '眼底闪过', '眸色一暗', '邪魅一笑', '朱唇轻启', '玉树临风', '倾国倾城']),
  }),
  Object.freeze({
    group: '直白情绪词',
    words: Object.freeze(['悲痛欲绝', '欣喜若狂', '心乱如麻', '百感交集', '心如刀绞', '喜出望外']),
  }),
  Object.freeze({
    group: '上帝视角说教',
    words: Object.freeze(['他殊不知', '这正是', '命运的齿轮开始转动', '造化弄人', '冥冥之中自有安排']),
  }),
  Object.freeze({
    group: '空洞形容词',
    words: Object.freeze(['美丽的', '帅气的', '温馨的', '凄凉的', '高大的', '可爱的']),
  }),
  Object.freeze({
    group: '烂俗桥段',
    words: Object.freeze(['分手必下雨', '告白必下雪', '车祸必失忆', '摔倒必接吻', '生病必晚期']),
  }),
  Object.freeze({
    group: '硬转连接词',
    words: Object.freeze(['与此同时', '话分两头', '光阴似箭', '岁月如梭', '从此以后', '就这样']),
  }),
  Object.freeze({
    group: '爽文套路',
    words: Object.freeze(['战神归来', '重生逆袭', '霸总语录', '打脸爽点', '前世今生']),
  }),
]);

/** 扁平化的黑名单词表，带分组标签。 */
const BLACKLIST = Object.freeze(
  BLACKLIST_GROUPS.flatMap((item) => item.words.map((word) => Object.freeze({ word, group: item.group })))
);

/**
 * 切段。口径与 segmentWriter.splitParagraphs 相同：按任意换行切，去空白，丢空段。
 *
 * @param {string} text
 * @returns {string[]}
 */
function splitParagraphs(text) {
  return String(text || '')
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 统计专名。
 *
 * 最长匹配、不重叠：「建安五年」算一次年号，不会再被「建安」重复计一次。
 *
 * @param {string} text
 * @param {{person?: string[], place?: string[], office?: string[], era?: string[]}} properNouns
 * @returns {{hits: number, distinct: number, byCategory: Object, terms: Object<string, number>}}
 */
function countProperNouns(text, properNouns) {
  const categories = ['person', 'place', 'office', 'era'];
  const termCategory = new Map();
  for (const category of categories) {
    for (const term of (properNouns && properNouns[category]) || []) {
      if (term) termCategory.set(term, category);
    }
  }

  const byCategory = { person: 0, place: 0, office: 0, era: 0 };
  const terms = {};
  if (!termCategory.size) {
    return { hits: 0, distinct: 0, byCategory, terms };
  }

  const source = String(text || '');
  const maxLength = Math.max(...[...termCategory.keys()].map((term) => term.length));
  let hits = 0;
  let index = 0;

  while (index < source.length) {
    let matched = null;
    const limit = Math.min(maxLength, source.length - index);
    for (let size = limit; size > 0; size -= 1) {
      const candidate = source.slice(index, index + size);
      if (termCategory.has(candidate)) {
        matched = candidate;
        break;
      }
    }
    if (matched) {
      const category = termCategory.get(matched);
      byCategory[category] += 1;
      terms[matched] = (terms[matched] || 0) + 1;
      hits += 1;
      index += matched.length;
    } else {
      index += 1;
    }
  }

  return { hits, distinct: Object.keys(terms).length, byCategory, terms };
}

/**
 * 扫黑名单。
 *
 * 不做引号内外区分：提示词写的是「出现即不合格」，对话里说也一样。
 *
 * @param {string} text
 * @returns {Array<{word: string, group: string, count: number}>}
 */
function findBlacklistHits(text) {
  const source = String(text || '');
  const hits = [];
  for (const item of BLACKLIST) {
    let count = 0;
    let index = source.indexOf(item.word);
    while (index >= 0) {
      count += 1;
      index = source.indexOf(item.word, index + item.word.length);
    }
    if (count > 0) hits.push({ word: item.word, group: item.group, count });
  }
  return hits;
}

/**
 * 量一份正文的全部可测指标。
 *
 * @param {string} text 正文（纯文本，段落之间换行）
 * @param {{properNouns?: Object}} [options] 专名清单；不给则专名相关字段为 null
 * @returns {Object}
 */
function measureText(text, options = {}) {
  const source = String(text || '');
  const paragraphs = splitParagraphs(source);
  const paragraphLengths = paragraphs.map((p) => countWords(p));
  const all = metrics.measureAll(source);
  const sentences = all.sentenceLength.sentences;
  const shortSentences = sentences.filter((s) => s.words <= SHORT_SENTENCE_MAX_CHARS).length;
  const wordsCjk = (source.match(/[\u4e00-\u9fff]/g) || []).length;

  const properNouns = options.properNouns || null;
  const proper = properNouns ? countProperNouns(source, properNouns) : null;

  return {
    words: all.words,
    wordsCjk,
    paragraphs: paragraphs.length,
    paragraphMean: paragraphs.length ? Math.round((all.words / paragraphs.length) * 100) / 100 : 0,
    paragraphMin: paragraphLengths.length ? Math.min(...paragraphLengths) : 0,
    paragraphMax: paragraphLengths.length ? Math.max(...paragraphLengths) : 0,
    sentenceAvg: all.sentenceLength.avg,
    sentenceMax: all.sentenceLength.max,
    sentenceCount: all.sentenceLength.count,
    shortSentenceRatio: sentences.length
      ? Math.round((shortSentences / sentences.length) * 1000) / 10
      : 0,
    dialogueRatio: all.dialogueRatio,
    imageryPerKilo: all.imageryDensity,
    properNounHits: proper ? proper.hits : null,
    properNounDistinct: proper ? proper.distinct : null,
    properNounPerKilo: proper && all.words
      ? Math.round((proper.hits / all.words) * 1000 * 100) / 100
      : null,
    properNounDistinctPerKilo: proper && all.words
      ? Math.round((proper.distinct / all.words) * 1000 * 100) / 100
      : null,
    properNounTerms: proper ? proper.terms : null,
    blacklistHits: findBlacklistHits(source),
  };
}

module.exports = {
  SAMPLE_PATH,
  SHORT_SENTENCE_MAX_CHARS,
  BASELINE,
  SAMPLE_PROPER_NOUNS,
  BLACKLIST_GROUPS,
  BLACKLIST,
  splitParagraphs,
  countProperNouns,
  findBlacklistHits,
  measureText,
};
