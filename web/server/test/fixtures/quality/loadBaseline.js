'use strict';

/**
 * 基准正文读取占位。
 *
 * 1/2 号基准的正文都不进仓库：1 号等用户提供，2 号因仓库公开只保留指标。
 * 这里只负责「文件在且去掉占位注释后还有正文」才算可用；占位注释、空文件、
 * 缺文件一律返回 available:false，避免拿占位文字当真正文跑分。
 */

const fs = require('fs');
const path = require('path');

const { getBaselineSample } = require('../../../services/baseline/cases');

/** 去掉 HTML 注释，剩下的才算正文。 */
function stripPlaceholder(text) {
  return String(text || '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .trim();
}

/**
 * @param {string|Object} idOrSample 基准 id 或 BASELINE_SAMPLES 里的条目
 * @returns {{available: boolean, path: string, text: string|null, reason: string}}
 */
function loadBaseline(idOrSample) {
  const sample = typeof idOrSample === 'string' ? getBaselineSample(idOrSample) : idOrSample;
  if (!sample || !sample.textFile) {
    return { available: false, path: '', text: null, reason: '没有登记这个基准样本' };
  }
  const filePath = path.join(__dirname, sample.textFile);
  if (!fs.existsSync(filePath)) {
    return { available: false, path: filePath, text: null, reason: '正文文件不存在' };
  }
  const text = stripPlaceholder(fs.readFileSync(filePath, 'utf8'));
  if (!text) {
    return { available: false, path: filePath, text: null, reason: '只有占位注释，正文待提供' };
  }
  return { available: true, path: filePath, text, reason: '' };
}

module.exports = { loadBaseline, stripPlaceholder };
