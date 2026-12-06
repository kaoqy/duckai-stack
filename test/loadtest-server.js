'use strict';

/**
 * 压测/联调专用服务器（**仅供测试使用**，不进入生产路径）。
 *
 *   node test/loadtest-server.js --port 8902 --key sk-loadtest
 *
 * 为什么需要它：真实 duck.ai 上游需要 croxy 网页会话 + 本地 ONNX captcha 服务，
 * 在本机无法运行（没有 numpy/onnxruntime，见 README「未验证项」）。这个进程把
 * **真实的生产代码**（Express + 鉴权 + 公平调度器 + 超时矩阵 + SseWriter 背压 +
 * 批处理埋点 + SQLite 落库）原样组装起来，只把"上游对话/出图"换成一个可编程替身，
 * 用来压 20 并发流式、慢客户端、上游故障这些我们真正改造过的层。
 *
 * 可调参数（模拟上游行为）：
 *   --latency 120      每段 chunk 间隔 ms
 *   --chunks 40        一次回复的 chunk 数（每个 chunk 约 24B）
 *   --chunk-bytes 64   每个 chunk 的填充字节数（放大吞吐）
 *   --fail-rate 0      上游失败概率（0~1）
 *   --image-delay 800  出图耗时
 *   --port 8902 --key 必填的 API Key
 *   --db <path>        SQLite 路径（默认临时文件；压测落库走真实批处理）
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const express = require('express');

function camel(name) {
  return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function parseArgs(argv) {
  const args = { port: 8902, key: 'sk-loadtest', latency: 60, chunks: 40, chunkBytes: 64, failRate: 0, imageDelay: 800 };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const name = camel(item.slice(2));
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      args[name] = true;
      continue;
    }
    args[name] = /^\d+(\.\d+)?$/.test(next) ? Number(next) : next;
    index += 1;
  }
  return args;
}

class ProgrammableUpstream {
  constructor(options) {
    this.options = options;
    this.active = 0;
    this.calls = 0;
  }

  async chat(params = {}) {
    this.calls += 1;
    this.active += 1;
    const { latency, chunks, chunkBytes, failRate } = this.options;
    try {
      if (Math.random() < failRate) {
        const error = new Error('upstream failed (programmable)');
        error.code = 'ERR_CROXY_WEB';
        error.status = 502;
        throw error;
      }
      const pad = 'x'.repeat(Math.max(0, chunkBytes));
      let text = '';
      for (let index = 0; index < chunks; index += 1) {
        if (params.signal && params.signal.aborted) {
          const error = new Error('aborted');
          error.name = 'AbortError';
          error.code = 'ERR_CLIENT_CLOSED';
          throw error;
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, latency);
          if (params.signal) {
            params.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          }
        });
        const piece = `${index % 10}${pad}`;
        text += piece;
        if (params.onText) params.onText(piece);
      }
      return { text, reasoning: '', images: [], events: [] };
    } finally {
      this.active -= 1;
    }
  }

  async generateImage(prompt, options = {}) {
    await new Promise((resolve) => setTimeout(resolve, this.options.imageDelay));
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    return { text: '', title: null, images: [{ b64Image: png }] };
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = args.db ? path.dirname(String(args.db)) : fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-load-'));
  const dbFile = args.db || path.join(dataDir, 'loadtest.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });

  process.env.DATA_DIR = dataDir;
  process.env.DB_FILE = dbFile;
  process.env.OUTPUT_DIR = path.join(dataDir, 'output');
  process.env.API_KEY = String(args.key);
  process.env.READY_REQUIRE_CAPTCHA = '0';
  process.env.READY_REQUIRE_UPSTREAM = '0';
  process.env.LOG_LEVEL = 'warn';

  const config = require('../duck-main/src/config');
  config.init({ envFile: '/nonexistent' });
  const cfg = config.get();

  const { openDatabase } = require('../duck-main/src/db');
  const repo = require('../duck-main/src/db/repo');
  openDatabase({
    file: cfg.dbFile,
    busyTimeoutMs: cfg.values.db.busyTimeoutMs,
    flushMs: cfg.values.db.flushMs,
    flushRows: cfg.values.db.flushRows,
  });

  const { Scheduler } = require('../duck-main/src/queue/scheduler');
  const { CircuitBreaker } = require('../duck-main/src/upstream/breaker');
  const { createV1Router } = require('../duck-main/src/routes/v1');
  const { createApiKeyAuth } = require('../duck-main/src/auth');

  const scheduler = new Scheduler({ config });
  const breaker = new CircuitBreaker({ config, name: 'loadtest' });
  const upstream = new ProgrammableUpstream(args);
  const requireApiKey = createApiKeyAuth({ repo, config, legacyKey: String(args.key) });

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '8mb' }));
  app.use(express.raw({ type: ['image/*', 'application/octet-stream'], limit: '30mb' }));
  app.use(requireApiKey);
  app.get('/health', (req, res) => {
    const snapshot = scheduler.snapshot();
    const mem = process.memoryUsage();
    res.json({
      ok: true,
      uptime: process.uptime(),
      queue: snapshot.global,
      lanes: snapshot.lanes,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
    });
  });
  app.get('/readyz', (req, res) => res.json({ ok: true, status: 'ready' }));
  app.use(
    createV1Router({
      scheduler,
      breaker,
      runner: upstream,
      repo,
      proxyManager: null,
      models: require('../duck-main/src').MODELS,
      freeModels: require('../duck-main/src').FREE_MODELS,
    }),
  );
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status || 500).json({ error: { message: error.message, code: error.code || 'ERR_SERVER' } });
  });

  // 注意：本机沙箱里显式端口监听时 server.address() 可能为 null，这里直接用已知端口。
  const port = Number(args.port) || 8902;
  const server = app.listen(port, '127.0.0.1', () => {
    process.stdout.write(
      `loadtest-server ready on http://127.0.0.1:${port} (key=${args.key}, latency=${args.latency}ms, chunks=${args.chunks}, failRate=${args.failRate})\n`,
    );
  });

  const shutdown = () => {
    server.close(() => {
      try {
        require('../duck-main/src/db').db.flush();
      } catch (error) {
        /* ignore */
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

// 本机沙箱里 `require.main` 不可靠（node 走 worker 包装），因此直接执行 main()。
main().catch((error) => {
  console.error('loadtest-server failed:', error);
  process.exit(1);
});
