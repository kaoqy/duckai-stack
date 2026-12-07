'use strict';

/**
 * 测试支撑：一个可编程的假上游 runner + 一个只挂 v1 路由的 app。
 *
 * 注意：这是**测试替身**，只用来验证我们自己的代理层（排队、超时、背压、契约），
 * 不代表上游真实行为；真实 duck.ai 上游在本机不可达的原因见 README「未验证项」。
 */

const express = require('express');
const config = require('../../duck-main/src/config');

const DEFAULT_MODELS = require('../../duck-main/src/index').MODELS;

/** 延时工具 */
function delay(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      const error = new Error('aborted');
      error.name = 'AbortError';
      error.code = 'ERR_CLIENT_CLOSED';
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

class FakeRunner {
  constructor(options = {}) {
    this.chunks = options.chunks || ['你好', '，', '世界'];
    this.chatDelayMs = options.chatDelayMs == null ? 1 : options.chatDelayMs;
    this.failChatTimes = options.failChatTimes || 0;
    this.failWith = options.failWith || null;
    this.imageCount = options.imageCount == null ? 1 : options.imageCount;
    this.imageDelayMs = options.imageDelayMs || 0;
    this.failImageTimes = options.failImageTimes || 0;
    this.calls = { chat: 0, image: 0 };
    this.aborts = 0;
    this.active = 0;
    this.lastParams = null;
  }

  async chat(params = {}) {
    this.calls.chat += 1;
    this.lastParams = params;
    this.active += 1;
    try {
      if (this.failChatTimes > 0) {
        this.failChatTimes -= 1;
        throw this.failWith || Object.assign(new Error('fake upstream failure'), { code: 'ERR_CROXY_WEB', status: 502 });
      }
      const signal = params.signal;
      let text = '';
      for (const chunk of this.chunks) {
        try {
          await delay(this.chatDelayMs, signal);
        } catch (error) {
          if (error.name === 'AbortError') this.aborts += 1;
          throw error;
        }
        if (signal && signal.aborted) {
          this.aborts += 1;
          const error = new Error('aborted');
          error.name = 'AbortError';
          error.code = 'ERR_CLIENT_CLOSED';
          throw error;
        }
        text += chunk;
        if (params.onText) params.onText(chunk);
      }
      return { text, reasoning: '', images: [], events: [] };
    } finally {
      this.active -= 1;
    }
  }

  async generateImage(prompt, options = {}) {
    this.calls.image += 1;
    this.lastParams = { prompt, options };
    if (this.failImageTimes > 0) {
      this.failImageTimes -= 1;
      throw Object.assign(new Error('fake image failure'), { code: 'ERR_CROXY_WEB', status: 502 });
    }
    await delay(this.imageDelayMs, options.signal);
    // 1x1 PNG
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    return {
      text: '',
      title: null,
      images: new Array(this.imageCount).fill(0).map(() => ({ b64Image: png })),
    };
  }
}

/** 内存版 repo（只实现 v1 路由用到的部分） */
class MemoryRepo {
  constructor() {
    this.rows = { request: [], image: [] };
    this.ids = 0;
  }

  requestLog = {
    insert: (row) => {
      this.rows.request.push(row);
    },
  };

  images = {
    insert: (row) => {
      this.ids += 1;
      this.rows.image.push({ id: this.ids, ...row });
      return this.ids;
    },
  };
}

/**
 * 构建一个只用于测试的 app。
 * @param {{runner?:FakeRunner, repo?:MemoryRepo, settings?:object, scheduler?, breaker?}} options
 */
async function buildHarness(options = {}) {
  const { Scheduler } = require('../../duck-main/src/queue/scheduler');
  const { CircuitBreaker } = require('../../duck-main/src/upstream/breaker');
  const { createV1Router, createPublicFilesRouter } = require('../../duck-main/src/routes/v1');

  for (const [key, value] of Object.entries(options.settings || {})) {
    const result = config.set(key, value, { silent: true });
    if (!result.ok) throw new Error(`bad setting ${key}: ${result.error}`);
  }
  // 让 v1 路由看到新的配置值（config.set silent 时不会广播，这里强制重建）
  config.loadDbOverrides([]);

  const scheduler = options.scheduler || new Scheduler({ config });
  const breaker = options.breaker || new CircuitBreaker({ config, name: 'test' });
  const runner = options.runner || new FakeRunner();
  const repo = options.repo || new MemoryRepo();

  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use(express.raw({ type: ['image/*', 'application/octet-stream'], limit: '20mb' }));
  // 公开图片路由（免鉴权）必须挂在"鉴权"之前，和 server.js 一致
  app.use(createPublicFilesRouter({ config }));
  app.use((req, res, next) => {
    req.id = `t-${Math.random().toString(36).slice(2, 8)}`;
    // 模拟 server.js 的 API Key 鉴权：没有 key 就 401（公开路由已在上面处理）
    const presented = req.get('authorization') || req.get('x-test-key') || '';
    req.apiKeyId = 'k1';
    if (!presented && !/^\/(health|readyz|metrics)/.test(req.path)) {
      return res.status(401).json({ error: { message: 'invalid api key', code: 'ERR_UNAUTHORIZED' } });
    }
    next();
  });
  const router = createV1Router({
    scheduler,
    breaker,
    runner,
    repo,
    models: DEFAULT_MODELS,
    freeModels: [],
  });
  app.use(router);
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    res.status(error.status || 500).json({ error: { message: error.message, code: error.code || 'ERR_SERVER' } });
  });

  const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  const { port } = server.address();
  return {
    app,
    scheduler,
    breaker,
    runner,
    repo,
    url: `http://127.0.0.1:${port}`,
    async close() {
      scheduler.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

module.exports = { FakeRunner, MemoryRepo, buildHarness, delay, config };
