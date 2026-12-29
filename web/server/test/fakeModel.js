'use strict';

/**
 * 假的 OpenAI 兼容端点。
 *
 * 起一个真的 HTTP 服务，把它当成真正的 DeepSeek 端点用——
 * 好处是 finish_reason 的捕获、SSE 的解析、路由的兜底逻辑全都在测试射程内。
 *
 * 行为由外部注入：每轮请求取一个 behavior。
 * 支持按次序返回不同响应（队列），用来测多步循环。
 */

const http = require('http');

/** 分场 brief 请求的特征：system 末尾拼的是 brief 提示词。 */
function isBriefCall(body) {
  const system = body && Array.isArray(body.messages) ? String(body.messages[0]?.content || '') : '';
  return system.includes('章节分场 brief 规划器');
}

/** 动笔前的计划评审请求：system 里是评审员提示词。 */
function isPlanReviewCall(body) {
  const system = body && Array.isArray(body.messages) ? String(body.messages[0]?.content || '') : '';
  return system.includes('章节计划评审员');
}

/** 默认评审结论：所有维度全过。生产环境由模型给，测试里默认不拦写作。 */
const PASS_REVIEW = {
  content: JSON.stringify({
    findings: [
      'conflict',
      'cost',
      'motivation',
      'infoPacing',
      'hook',
      'premise',
      'lead',
      'objective',
      'escalation',
      'knockout',
    ].map((dimension) => ({
      dimension,
      verdict: 'pass',
    })),
  }),
  finishReason: 'stop',
};

/**
 * @param {Object} [options]
 * @param {Array} [options.queue] 按次序返回的响应。取完就用 defaultBehavior。
 * @param {Object} [options.defaultBehavior]
 * @returns {Promise<{server, close, setQueue, setDefault, calls}>}
 */
function startFakeModel(options = {}) {
  return new Promise((resolve) => {
    const sockets = new Set();
    let queue = Array.isArray(options.queue) ? [...options.queue] : [];
    let defaultBehavior = options.defaultBehavior || { content: '', finishReason: 'stop' };
    // 分场 brief 是规划前新增的一步：默认返回空清单，不占用队列，
    // 这样既有规划用例的 setQueue 次序保持不变。
    let briefBehavior = options.brief || { content: '{"items":[]}', finishReason: 'stop' };
    // 计划评审同理：默认判「过」，单独排队，不占写作/规划的队列。
    let reviewBehavior = options.review || PASS_REVIEW;
    let reviewQueue = Array.isArray(options.reviewQueue) ? [...options.reviewQueue] : [];
    // 按请求内容现算响应（而不是按次序出队）：一步里有多类调用时，
    // 次序会被史实查证/取材/自审打乱，用队列写死次序只会互相吃响应。
    // 返回 null 表示「这类请求我不管」，回落到队列与默认值。
    let responder = typeof options.responder === 'function' ? options.responder : null;
    const calls = [];
    // 被上游（服务端）掐断的响应数：用来验证「客户端断开/超时后，上游请求真的停了」。
    let abortedResponses = 0;
    // brief 是规划前的独立一步，不计入「写作/规划调用」的次数断言。
    const briefCalls = [];
    // 计划评审也是独立一步，同样不计入写作/规划的调用次数。
    const reviewCalls = [];

    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', async () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch (e) {
          body = {};
        }

        const isBrief = isBriefCall(body);
        const isReview = !isBrief && isPlanReviewCall(body);
        if (isBrief) briefCalls.push(body);
        else if (isReview) reviewCalls.push(body);
        else calls.push(body);

        const byResponder =
          !isBrief && !isReview && responder ? responder(body) : null;
        const b = isBrief
          ? briefBehavior
          : isReview
            ? (reviewQueue.length ? reviewQueue.shift() : reviewBehavior)
            : (byResponder || (queue.length ? queue.shift() : defaultBehavior));

        // 模拟「这一组要写很久」：等够时间再回，客户端在此期间断开就是中断场景。
        const delayMs = Number(b && b.delayMs) || 0;
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          // 客户端已经走了：不再写响应，避免往已关闭的 socket 上写。
          // 记一笔，用例据此确认「上游请求确实被中止了」，而不只是服务端自己收尾。
          if (res.destroyed || res.writableEnded || (res.socket && res.socket.destroyed)) {
            abortedResponses += 1;
            return;
          }
        }

        // 模拟供应商直接报错（限流、鉴权失败等）
        if (b.httpStatus) {
          res.writeHead(b.httpStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: b.errorMessage || '供应商出错了' } }));
          return;
        }

        if (!body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: b.content || '',
                    reasoning_content: b.reasoning || '',
                  },
                  finish_reason: b.finishReason || 'stop',
                },
              ],
            })
          );
          return;
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });

        // 先吐一段流再挂起：模拟「已经 200、正在往里写」时客户端断开。
        // 这条路径抛的是原生 DOMException（message 只有 getter），
        // 不是 provider 包装过的普通 Error——崩溃就发生在这里。
        //
        // 内容要写成半截 JSON：模型走的是 JSON 模式，循环层要看到
        // "action" 字段才放行缓冲给客户端。给纯文本的话缓冲一直压着，
        // 客户端一个字都收不到，就不是"写了一半"的状态了。
        if (b.holdStream) {
          res.write(
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    content: '{"action":"comment","content":"这段输出到一半就断了',
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`
          );
          return;
        }

        // 200 已回，但一个 token 都不吐就挂住：模拟「一个字都还没出就断开」。
        if (b.hangStream) {
          return;
        }

        if (b.reasoning) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { reasoning_content: b.reasoning }, finish_reason: null }],
            })}\n\n`
          );
        }
        if (b.content) {
          res.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: b.content }, finish_reason: null }],
            })}\n\n`
          );
        }
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: {}, finish_reason: b.finishReason || 'stop' }],
          })}\n\n`
        );
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });

    // 记住连接：测试结束时必须主动断开。
    // 只调 close() 是不够的——keep-alive 的空闲连接会让 close 一直等下去，
    // 子进程迟迟不退出，测试运行器那边就会冒出莫名的 IPC 反序列化失败。
    srv.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });

    srv.listen(0, '127.0.0.1', () =>
      resolve({
        server: srv,
        calls,
        briefCalls,
        reviewCalls,
        /** 被服务端掐断（客户端断开 / 超时）的响应数。 */
        get abortedResponses() {
          return abortedResponses;
        },
        setQueue(next) {
          queue = [...next];
        },
        setDefault(next) {
          defaultBehavior = next;
        },
        setBrief(next) {
          briefBehavior = next;
        },
        setReview(next) {
          reviewBehavior = next || PASS_REVIEW;
          reviewQueue = [];
        },
        setReviewQueue(next) {
          reviewQueue = Array.isArray(next) ? [...next] : [];
        },
        setResponder(next) {
          responder = typeof next === 'function' ? next : null;
        },
        close() {
          for (const socket of sockets) socket.destroy();
          return new Promise((done) => srv.close(done));
        },
      })
    );
  });
}

module.exports = { startFakeModel };
