#!/usr/bin/env node
'use strict';

/**
 * scripts/stub-upstream.js — 本地假上游（duck.ai / OpenAI 兼容），**仅供压测与联调**。
 *
 * 它不是生产代码路径的一部分：server.js 永远不会 import 它。它存在的唯一目的是
 * 在没有真实 duck.ai 可达性/没有 captcha 服务的情况下，验证：
 *   1) 客户端/压测工具本身的行为（SSE 解析、背压、中止）；
 *   2) 后端代理链路（/v1/chat/completions → 上游）在可控延迟/故障下的表现。
 *
 * 用法：
 *   node scripts/stub-upstream.js                       # 监听 127.0.0.1:9000
 *   node scripts/stub-upstream.js --port 9100 --latency 200
 *   node scripts/stub-upstream.js --fail-rate 1         # 100% 失败（模拟上游/captcha 挂掉）
 *   node scripts/stub-upstream.js --slow 80 --tokens 128
 *
 * 参数：
 *   --port, -p <n>        监听端口（默认 9000；0 = 随机空闲端口，会打印实际值）
 *   --host <addr>         监听地址（默认 127.0.0.1；容器内联调可用 0.0.0.0）
 *   --latency <ms>        首字节前的固定延迟，模拟真实上游慢启动（默认 0）
 *   --slow <ms>           每个 token 之间的间隔（默认 20）
 *   --tokens <n>          每次对话产生的 token 块数（默认 64）
 *   --fail-rate <0..1>    按概率直接返回失败（默认 0）
 *   --fail-status <code>  失败时用的状态码（默认 503；418 模拟验证码异常）
 *   --fail-mode <m>       status（默认，未写 body）| midstream（已流出若干块后断开）
 *   --image-delay <ms>    图片接口耗时（默认 500）
 *   --chat-delay <ms>     /v1/chat/completions 每次请求的额外处理延迟（默认 0）
 *   --quiet               不打印每请求日志
 *
 * 路由：
 *   GET  /health                     200 {ok:true}
 *   POST /v1/chat/completions        OpenAI 兼容 SSE（stream:true）或整包 JSON
 *   POST /v1/images/generations      {data:[{b64_json}]}（约 70B 的 1x1 PNG）
 *   POST /chat                       duck.ai 形状的裸 SSE（用于代理层联调）
 *   *    其他                        404
 */

const http = require('node:http');

const argv = process.argv.slice(2);
function arg(name, def, alias) {
  const i = argv.findIndex((a) => a === `--${name}` || (alias && a === `--${alias}`));
  if (i === -1) return def;
  const v = argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}
function num(v, def) {
  if (v === undefined || v === true) return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function bool(name) {
  return argv.includes(`--${name}`);
}

const PORT = Math.trunc(num(arg('port', 9000, 'p'), 9000));
const HOST = arg('host', '127.0.0.1');
const LATENCY = Math.max(0, num(arg('latency', 0), 0));
const SLOW_MS = Math.max(0, num(arg('slow', 20), 20));
const TOKENS = Math.max(1, Math.trunc(num(arg('tokens', 64), 64)));
const FAIL_RATE = Math.min(1, Math.max(0, num(arg('fail-rate', 0), 0)));
const FAIL_STATUS = Math.trunc(num(arg('fail-status', 503), 503));
const FAIL_MODE = String(arg('fail-mode', 'status') || 'status');
const IMAGE_DELAY = Math.max(0, num(arg('image-delay', 500), 500));
const CHAT_DELAY = Math.max(0, num(arg('chat-delay', 0), 0));
const QUIET = bool('quiet');

// 1x1 透明 PNG（70 字节左右），足够让 b64_json 路径有真实数据而不占内存。
const PNG_1X1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

const sleep = (ms) => new Promise((r) => (ms > 0 ? setTimeout(r, ms) : r()));
const rnd = () => Math.random();

const counts = { req: 0, fail: 0, chat: 0, image: 0, aborted: 0 };

function log(...a) {
  if (!QUIET) console.error('[stub]', ...a);
}

function shouldFail() {
  return FAIL_RATE >= 1 || (FAIL_RATE > 0 && rnd() < FAIL_RATE);
}

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    connection: 'keep-alive',
  });
  res.end(body);
}

/** 写一块 SSE；返回 false 表示内核缓冲区已满（调用方应等 drain，模拟上游也会背压）。 */
function writeSse(res, obj) {
  return res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);
}

function chatChunk(model, i, tokensLen) {
  return {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        delta: i === 0 ? { role: 'assistant', content: 'stub' } : { content: ` tok${i}` },
        finish_reason: null,
      },
    ],
  };
}

async function handleChat(req, res, body) {
  counts.chat++;
  const model = body.model || 'gpt-6-luna';
  const stream = body.stream !== false;

  if (LATENCY) await sleep(LATENCY);
  if (CHAT_DELAY) await sleep(CHAT_DELAY);

  if (shouldFail()) {
    counts.fail++;
    if (FAIL_MODE === 'midstream' && stream) {
      // 已经 flush 过头，之后才失败：用于验证"流式已 flush 后禁止重试/不得再写 JSON 错误"。
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      for (let i = 0; i < Math.min(3, TOKENS); i++) {
        writeSse(res, chatChunk(model, i));
      }
      res.destroy(new Error('stub: midstream failure'));
      return;
    }
    sendJson(res, FAIL_STATUS, {
      error: { message: 'stub upstream failure', code: 'ERR_UPSTREAM_STUB', type: 'stub' },
    });
    return;
  }

  if (!stream) {
    await sleep(SLOW_MS * Math.min(TOKENS, 8));
    sendJson(res, 200, {
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'stub' + ' tok'.repeat(TOKENS) },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 12, completion_tokens: TOKENS, total_tokens: 12 + TOKENS },
    });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
    connection: 'keep-alive',
  });

  let closed = false;
  res.on('close', () => {
    closed = true;
    counts.aborted++;
  });

  for (let i = 0; i < TOKENS; i++) {
    if (closed) return;
    const ok = writeSse(res, chatChunk(model, i));
    if (!ok) await new Promise((r) => res.once('drain', r));
    if (SLOW_MS) await sleep(SLOW_MS);
  }
  if (closed) return;
  writeSse(res, {
    id: 'chatcmpl-stub',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: TOKENS, total_tokens: 12 + TOKENS },
  });
  res.end('data: [DONE]\n\n');
}

/** duck.ai 形状的裸 SSE：event:/data: 两行一节，方便代理层联调。 */
async function handleDuckChat(req, res, body) {
  counts.chat++;
  if (LATENCY) await sleep(LATENCY);
  if (shouldFail()) {
    counts.fail++;
    sendJson(res, FAIL_STATUS, { error: 'stub failure' });
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    'x-accel-buffering': 'no',
  });
  let closed = false;
  res.on('close', () => (closed = true));
  for (let i = 0; i < TOKENS; i++) {
    if (closed) return;
    res.write(`event: message\ndata: ${JSON.stringify({ role: 'assistant', content: `c${i} ` })}\n\n`);
    if (SLOW_MS) await sleep(SLOW_MS);
  }
  res.write(`event: done\ndata: ${JSON.stringify({ usage: { completion_tokens: TOKENS } })}\n\n`);
  res.end();
}

async function handleImage(req, res, body) {
  counts.image++;
  if (LATENCY) await sleep(LATENCY);
  if (shouldFail()) {
    counts.fail++;
    sendJson(res, FAIL_STATUS, {
      error: { message: 'stub image failure', code: 'ERR_UPSTREAM_STUB', type: 'stub' },
    });
    return;
  }
  await sleep(IMAGE_DELAY);
  const b64 = body.response_format === 'b64_json' ? PNG_1X1 : undefined;
  sendJson(res, 200, {
    created: Math.floor(Date.now() / 1000),
    data: [{ b64_json: b64, url: b64 ? undefined : `http://${HOST}:${PORT}/stub.png` }],
  });
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  counts.req++;

  res.on('finish', () => {
    if (!QUIET) log(req.method, url.pathname, res.statusCode);
  });

  try {
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/readyz')) {
      // rss 字段让 loadtest --rss-url 能演示"量被测进程内存"的完整路径。
      sendJson(res, 200, { ok: true, stub: true, rss: process.memoryUsage().rss });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data: [{ id: 'gpt-6-luna', object: 'model' }] });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { error: { message: 'bad json', code: 'ERR_BAD_REQUEST' } });
        return;
      }
      await handleChat(req, res, body);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/chat') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      await handleDuckChat(req, res, body);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/images/generations') {
      const raw = await readBody(req);
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      await handleImage(req, res, body);
      return;
    }
    sendJson(res, 404, { error: { message: 'not found', code: 'ERR_NOT_FOUND' } });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: { message: String(err && err.message) } });
    else res.destroy();
  }
});

server.on('clientError', (_err, socket) => {
  try {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  } catch {
    /* ignore */
  }
});

server.listen(PORT, HOST, () => {
  const actual = server.address();
  const base = `http://${HOST}:${actual.port}`;
  // 压测脚本会 grep 这一行拿地址，格式不要随意改。
  console.log(`[stub] listening on ${base}`);
  log(
    `config latency=${LATENCY}ms slow=${SLOW_MS}ms/token tokens=${TOKENS} ` +
      `failRate=${FAIL_RATE} failStatus=${FAIL_STATUS} failMode=${FAIL_MODE}`
  );
  log(`chat: ${base}/v1/chat/completions   images: ${base}/v1/images/generations`);
});

function shutdown(sig) {
  log(
    `${sig} received; requests=${counts.req} chat=${counts.chat} image=${counts.image} ` +
      `failed=${counts.fail} clientAborts=${counts.aborted}`
  );
  server.close(() => process.exit(0));
  // 有 keep-alive 连接时 close() 会等；2s 后强退，保证脚本能收尾。
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
