'use strict';

/**
 * 流式背压自检（需求 §2.3）——独立脚本，不依赖测试框架，跑完立即退出。
 *
 *   node test/stream-check.js
 *
 * 覆盖：
 *  1. 正常客户端完整收到分片与 [DONE]
 *  2. 慢客户端（只读 1KB/s 级别，甚至完全不读）→ 写不出去超过 clientWriteMs
 *     → 断开连接 + abort 上游（释放并发槽）
 *  3. 空闲时按 pingMs 发 `: ping`
 *  4. 客户端断连 → 立刻 abort 上游
 *  5. 上游远快于客户端 → 命中缓冲上限即断开，内存不无界增长
 *
 * 为什么不用 node:test：本机 iOS 沙箱里 `node --test` 与真实 socket 交互时会挂住
 * （见 README「验证记录」），因此改为显式脚本，退出码 0=全过，1=有失败。
 */

const http = require('node:http');
const assert = require('node:assert');

const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  process.stdout.write(`${message}\n`);
}

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    log(`✔ ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false, ms: Date.now() - started, error });
    log(`✖ ${name} (${Date.now() - started}ms)\n   ${error && error.message}`);
  }
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    const sockets = new Set();
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        async close() {
          for (const socket of sockets) socket.destroy();
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          await new Promise((done) => {
            const timer = setTimeout(done, 500);
            timer.unref?.();
            server.close(() => {
              clearTimeout(timer);
              done();
            });
          });
        },
      });
    });
  });
}

function fetchStream(url, { pauseAfterMs = null } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { agent: false }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk) => {
        text += chunk;
      });
      if (pauseAfterMs === 0) res.pause();
      else if (pauseAfterMs) setTimeout(() => res.pause(), pauseAfterMs);
      res.on('error', () => {});
      resolve({ request, res, text: () => text });
    });
    request.on('error', reject);
  });
}

async function main() {
  const { SseWriter } = require('../duck-main/src/http/sse-writer');

  /* ------------------------------ 1. 正常客户端 ------------------------------ */
  await check('正常客户端完整收到分片与 [DONE]', async () => {
    const server = await listen((req, res) => {
      const writer = new SseWriter(res, { clientWriteMs: 5000, pingMs: 10000 });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      (async () => {
        for (let index = 0; index < 5; index += 1) await writer.writeData({ index, pad: 'x'.repeat(64) });
        await writer.writeRaw('data: [DONE]\n\n');
        await writer.end();
      })();
    });
    const { text } = await fetchStream(`${server.url}/`);
    await wait(400);
    assert.ok(text().includes('"index":0'), '应包含第一条分片');
    assert.ok(text().includes('"index":4'), '应包含最后一条分片');
    assert.ok(text().trim().endsWith('data: [DONE]'), `应以 [DONE] 结束，实际尾部：${JSON.stringify(text().slice(-40))}`);
    await server.close();
  });

  /* ------------------------------ 2. 慢客户端 ------------------------------ */
  await check('慢客户端被断开并 abort 上游（clientWriteMs）', async () => {
    const aborted = [];
    const server = await listen((req, res) => {
      const writer = new SseWriter(res, {
        clientWriteMs: 1000,
        pingMs: 10000,
        label: 'slow-test',
        onAbort: (error) => aborted.push(error),
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      (async () => {
        try {
          for (let index = 0; index < 400; index += 1) {
            await writer.writeData({ index, pad: 'y'.repeat(4096) });
          }
          await writer.end();
        } catch (error) {
          /* 预期 SlowClientError */
        }
      })();
    });

    const started = Date.now();
    // 客户端拿到响应后完全停止读取（模拟 1KB/s 以下的极端慢客户端）
    const { res, request } = await fetchStream(`${server.url}/`, { pauseAfterMs: 0 });
    res.on('error', () => {});
    for (let attempt = 0; attempt < 80 && aborted.length === 0; attempt += 1) await wait(100);
    const elapsed = Date.now() - started;
    request.destroy();

    assert.ok(aborted.length >= 1, `应 abort 上游，实际 ${aborted.length}`);
    assert.equal(aborted[0].code, 'ERR_SLOW_CLIENT');
    assert.ok(elapsed < 8000, `应在 clientWriteMs 量级内断开，实际 ${elapsed}ms`);
    await server.close();
  });

  /* ------------------------------ 3. 空闲 ping ------------------------------ */
  await check('空闲超过 pingMs 发送 : ping 心跳', async () => {
    const server = await listen((req, res) => {
      const writer = new SseWriter(res, { clientWriteMs: 5000, pingMs: 1000 });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writer.writeData({ hello: 'world' });
    });
    const { text, request } = await fetchStream(`${server.url}/`);
    for (let attempt = 0; attempt < 40; attempt += 1) {
      if (text().includes(': ping') || text().includes(':ping')) break;
      await wait(100);
    }
    request.destroy();
    assert.ok(
      text().includes(': ping') || text().includes(':ping'),
      `应收到心跳，实际：${JSON.stringify(text().slice(0, 160))}`,
    );
    await server.close();
  });

  /* --------------------------- 4. 客户端断连 abort --------------------------- */
  await check('客户端断连立刻 abort 上游', async () => {
    const aborted = [];
    const server = await listen((req, res) => {
      const writer = new SseWriter(res, {
        clientWriteMs: 5000,
        pingMs: 5000,
        onAbort: (error) => aborted.push(error),
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      writer.writeData({ tick: 1 });
    });
    const { request, res } = await fetchStream(`${server.url}/`);
    res.on('error', () => {});
    await wait(150);
    request.destroy();
    for (let attempt = 0; attempt < 40 && aborted.length === 0; attempt += 1) await wait(100);
    assert.ok(aborted.length >= 1, '客户端断连必须触发 onAbort（用于 abort 上游）');
    await server.close();
  });

  /* ---------------------- 5. 上游远快于客户端：缓冲上限 ---------------------- */
  await check('上游远快于客户端时命中缓冲上限即断开', async () => {
    const aborted = [];
    const server = await listen((req, res) => {
      const writer = new SseWriter(res, {
        clientWriteMs: 60000, // 故意很长：验证缓冲上限先触发
        pingMs: 60000,
        label: 'fast-upstream',
        onAbort: (error) => aborted.push(error),
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // 生产路径里上游 onText 是同步回调，不 await 写出；这里同理
      for (let index = 0; index < 4000; index += 1) {
        writer.writeData({ index, pad: 'z'.repeat(4096) }).catch(() => {});
      }
    });
    // 这种情况下服务端可能在响应头都没发出前就断开，客户端 "socket hang up" 属预期
    let request = null;
    try {
      const stream = await fetchStream(`${server.url}/`, { pauseAfterMs: 0 });
      request = stream.request;
      stream.res.on('error', () => {});
    } catch (error) {
      log(`   （预期）客户端在收响应前被断开：${error.code || error.message}`);
    }
    for (let attempt = 0; attempt < 80 && aborted.length === 0; attempt += 1) await wait(100);
    if (request) request.destroy();
    assert.ok(aborted.length >= 1, '超缓冲上限必须判慢客户端，避免内存无界增长');
    assert.equal(aborted[0].code, 'ERR_SLOW_CLIENT');
    await server.close();
  });

  /* --------------------------------- 汇总 --------------------------------- */
  const failed = results.filter((item) => !item.ok);
  log('');
  log(`stream-check: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    log('FAILED:');
    for (const item of failed) log(` - ${item.name}: ${item.error && item.error.message}`);
    process.exitCode = 1;
  } else {
    process.exitCode = 0;
  }
  // 显式退出：避免个别 socket/timer 让事件循环挂住
  setTimeout(() => process.exit(process.exitCode || 0), 50);
}

main().catch((error) => {
  console.error('stream-check crashed:', error);
  process.exit(1);
});
