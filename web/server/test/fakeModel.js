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

/** 读者审请求的特征：system 就是读者审稿提示词（逐段审或章末钩子）。 */
function isReaderReviewCall(body) {
  const system = body && Array.isArray(body.messages) ? String(body.messages[0]?.content || '') : '';
  return system.includes('你是这一章的读者');
}

/** 读者审的默认回复：不删不改；章末钩子判为「说得清」。 */
function defaultReaderReply(body) {
  const system = String(body.messages[0]?.content || '');
  return {
    content: system.includes('只判断一件事') ? '{"clear":true}' : '{"verdicts":[]}',
    finishReason: 'stop',
  };
}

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
    // 按请求内容动态返回响应；返回 null 时继续使用队列/默认值。
    // 用于测试「只有最后一道修复调用才返回修订稿」这类按阶段触发的场景。
    let responder = options.responder || null;
    // 分场 brief 是规划前新增的一步：默认返回空清单，不占用队列，
    // 这样既有规划用例的 setQueue 次序保持不变。
    let briefBehavior = options.brief || { content: '{"items":[]}', finishReason: 'stop' };
    // 读者审同理：默认不删不改，不占用队列，也不计入「写作/规划调用」的次数断言。
    let readerBehavior = options.reader || null;
    const calls = [];
    // brief 是规划前的独立一步，不计入「写作/规划调用」的次数断言。
    const briefCalls = [];
    // 读者审是写作之后的独立一步，同样单列。
    const readerCalls = [];

    const srv = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => {
        let body = {};
        try {
          body = JSON.parse(raw || '{}');
        } catch (e) {
          body = {};
        }

        const isReader = isReaderReviewCall(body);
        const isBrief = !isReader && isBriefCall(body);
        if (isReader) readerCalls.push(body);
        else if (isBrief) briefCalls.push(body);
        else calls.push(body);

        const dynamic = !isBrief && !isReader && responder ? responder(body) : null;
        const b = isReader
          ? (readerBehavior || defaultReaderReply(body))
          : isBrief
            ? briefBehavior
            : (dynamic || (queue.length ? queue.shift() : defaultBehavior));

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
        readerCalls,
        setQueue(next) {
          queue = [...next];
        },
        setDefault(next) {
          defaultBehavior = next;
        },
        setResponder(next) {
          responder = typeof next === 'function' ? next : null;
        },
        setBrief(next) {
          briefBehavior = next;
        },
        setReader(next) {
          readerBehavior = next || null;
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
