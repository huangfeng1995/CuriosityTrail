'use strict';

/**
 * 限流中间件。
 *
 * 三档限制：
 *  - 登录：10 次 / 15 分钟，防验证码爆破
 *  - 发验证码：10 次 / 15 分钟，防短信轰炸
 *  - AI 调用：60 次 / 分钟，防脚本刷爆 API 额度
 *  - 全局 API：300 次 / 15 分钟，防一般滥用
 *
 * 按 IP 计数。Fly.io 部署时请求经平台代理到达，需信任代理以拿到真实客户端 IP。
 */

const rateLimit = require('express-rate-limit');

/** 统一的限流响应格式。 */
function handler(req, res) {
  res.status(429).json({
    error: '请求过于频繁，请稍后再试',
    retryAfter: Math.ceil((req.rateLimit?.resetTime || Date.now()) / 1000),
  });
}

/**
 * AI 调用的限流响应：多带一个错误码。
 *
 * 前端要把「被限流」和「模型报错」分开显示（一个是等一会儿，一个是换个说法），
 * 只给 error 文案只能靠字符串猜。其余限流（登录/验证码/全局）不加这个码，
 * 它们的错误码语义不同，混用会误导前端。
 */
function aiHandler(req, res) {
  res.status(429).json({
    error: '请求过于频繁，请稍后再试',
    code: 'AI_RATE_LIMITED',
    retryAfter: Math.ceil((req.rateLimit?.resetTime || Date.now()) / 1000),
  });
}

const common = {
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler,
};

/**
 * 额度倍率。
 *
 * E2E 用同一个 IP 串行跑几十个用例、每个用例都整页加载，默认额度（全局 300 次 /
 * 15 分钟）会在跑到后半段时被耗光，后面的用例就成片 429 —— 表现成「作品打不开」，
 * 与选择器无关。Playwright 的 webServer 里设 RATE_LIMIT_SCALE 把额度调大，
 * 限流本身仍在跑；生产不设这个变量，额度维持原值。
 */
const SCALE = Math.max(1, Number(process.env.RATE_LIMIT_SCALE) || 1);

/** 登录限流：每 IP 每 15 分钟 10 次。 */
const loginLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 10 * SCALE,
});

/** 发送验证码限流：每 IP 每 15 分钟 10 次。 */
const smsLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 10 * SCALE,
});

/** AI 调用限流：每 IP 每分钟 60 次。 */
const aiLimiter = rateLimit({
  ...common,
  handler: aiHandler,
  windowMs: 60 * 1000,
  limit: 60 * SCALE,
});

/** 全局 API 限流：每 IP 每 15 分钟 300 次。 */
const apiLimiter = rateLimit({
  ...common,
  windowMs: 15 * 60 * 1000,
  limit: 300 * SCALE,
});

module.exports = { loginLimiter, smsLimiter, aiLimiter, apiLimiter };
