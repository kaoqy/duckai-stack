'use strict';

/**
 * duckai-stack 主服务入口。
 *
 * 组装顺序（顺序即安全边界，改动前请读 docs/CONTRACTS.md §5/§6）：
 *   1. 公开探针与观测   /readyz  /metrics
 *   2. 后台 API         /admin/api/*   （cookie 会话，只认 cookie）
 *   3. 后台静态页面     /admin/*       （HTML 公开，数据全走 /admin/api）
 *   4. API Key 鉴权     app.use(...)   （保持旧实现位置：/v1/*、/files、/models、/health 全保护）
 *   5. 业务路由         /health  /v1/*  /models  /files/:name
 *
 * 生命周期：排队 → 准入 → 选上游 → 上游请求 → 流式回写 → 记账。
 * SIGTERM：/readyz 立刻 503 → 停止接新连接 → 等在飞最多 30s → 强断 → flush DB → exit 0。
 */

const cluster = require('node:cluster');
const http = require('node:http');
const express = require('express');

const config = require('./src/config');
const logger = require('./src/observability/logger');
const { metrics } = require('./src/observability/metrics');

const { openDatabase, closeDatabase, db } = require('./src/db');
const repo = require('./src/db/repo');
const { Scheduler } = require('./src/queue/scheduler');
const { CircuitBreaker } = require('./src/upstream/breaker');
const { createV1Router, createPublicFilesRouter } = require('./src/routes/v1');
const { createSystemRouters } = require('./src/routes/system');
const { createStaticAssets, createPublicSite, createAdminSpa, logBuildHint } = require('./src/routes/admin-static');
const { createPublicGalleryRouter } = require('./src/routes/public-gallery');
const { MODELS, FREE_MODELS } = require('./src');

/** 退出窗口一律从配置读（后台可调），env 只是默认值来源。 */
function drainTimeoutMs() {
  const value = Number(config.value('shutdown.drainMs'));
  return Number.isFinite(value) && value > 0 ? value : Number(process.env.SHUTDOWN_DRAIN_MS || 30000);
}

function lbGraceMs() {
  const value = Number(config.value('shutdown.lbGraceMs'));
  return Number.isFinite(value) && value >= 0 ? value : Number(process.env.SHUTDOWN_LB_GRACE_MS || 300);
}

/* ------------------------- 旧版上游（无 socks 节点时） ------------------------- */

/**
 * 回退路径：完全保留旧行为（croxy 网页会话池 / 单个 DuckAIClient）。
 * socks 节点全部不可用时，UpstreamManager 也会退回到这里。
 */
function createLegacyRunner(cfg, legacyKeyInfo) {
  const { DuckAIClient, DuckAIPool, croxyProxyUrl } = require('./src');
  const croxy = cfg.croxy || {};
  const client = new DuckAIClient({
    croxy,
    captchaSolver: cfg.captchaSolver,
    timeout: cfg.values.timeouts.totalMs || 300000,
    debug: cfg.debug,
  });

  if (!cfg.webProxy) {
    return { runner: client, pool: null, client, close: () => client.close?.() };
  }

  const undici = require('undici');
  let dispatcher;
  if (croxy.servers && croxy.servers[0]) {
    const server = croxy.servers[0];
    dispatcher = new undici.ProxyAgent({
      uri: croxyProxyUrl(server),
      ...(server.sni || process.env.CROXY_SNI ? { proxyTls: { servername: server.sni || process.env.CROXY_SNI } } : {}),
    });
  }
  const pool = new DuckAIPool(
    { captchaSolver: cfg.captchaSolver, timeout: cfg.values.timeouts.totalMs || 300000 },
    {
      size: cfg.values.pool.size || 4,
      spare: cfg.values.pool.spare || 0,
      dispatcher,
      debug: cfg.debug,
      // 后台「croxy 网页会话」分组里配的域名/IP 兜底/区域
      front: (cfg.croxy && cfg.croxy.fronts ? String(cfg.croxy.fronts).split(',').map((item) => item.trim()).filter(Boolean) : undefined),
      locale: cfg.croxy && cfg.croxy.locale ? String(cfg.croxy.locale).split(',').map((item) => item.trim()).filter(Boolean) : undefined,
      fallbackIps: cfg.croxy && cfg.croxy.ips ? String(cfg.croxy.ips) : undefined,
    },
  );
  return { runner: pool, pool, client, close: async () => pool.close() };
}

/** 可观测的上游包装：把内层 runner 的调用累计到会话指标上。 */
function instrumentRunner(runner) {
  return {
    chat(params) {
      return runner.chat(params);
    },
    generateImage(prompt, options) {
      return runner.generateImage(prompt, options);
    },
    editImage(image, prompt, options) {
      return runner.editImage(image, prompt, options);
    },
    get info() {
      return runner.info;
    },
    get models() {
      return MODELS;
    },
    get freeModels() {
      return FREE_MODELS;
    },
  };
}

/* --------------------------------- 主流程 --------------------------------- */

async function start() {
  const boot = config.init();
  if (cluster.isWorker) {
    // 每个 worker 用独立日志流但同一份配置；日志里带 worker id 便于排查
    logger.info('[boot] worker starting', { pid: process.pid, worker: cluster.worker.id });
  }

  const cfg = config.get();
  logger.info('[boot] config loaded', {
    envFile: boot.loaded ? boot.envFile : 'none',
    env: cfg.env,
    host: cfg.host,
    port: cfg.port,
    outputDir: cfg.outputDir,
    dbFile: cfg.dbFile,
  });

  /* ------------------------------ 数据库 ------------------------------ */
  openDatabase({
    file: cfg.dbFile,
    busyTimeoutMs: cfg.values.db.busyTimeoutMs,
    flushMs: cfg.values.db.flushMs,
    flushRows: cfg.values.db.flushRows,
    logger,
  });
  // setting 表覆盖默认值（后台设置页持久化在这里）
  try {
    const rows = repo.settings.all();
    config.loadDbOverrides(rows);
  } catch (error) {
    logger.error('[boot] failed to load settings from db', { error: error.message });
  }

  /* ---------------------------- 旧版 API Key ---------------------------- */
  const legacyKeyInfo = config.resolveLegacyApiKey();
  if (legacyKeyInfo.source === 'memory') {
    logger.warn('[auth] legacy api key generated in memory only (cannot persist)');
  }
  logger.info('[auth] legacy api key loaded', {
    source: legacyKeyInfo.source,
    // 需求 §4.2：日志永不打印完整 key，只打印前后缀
    preview: `${legacyKeyInfo.key.slice(0, 6)}…${legacyKeyInfo.key.slice(-4)}`,
  });

  /* ------------------------------ 核心组件 ------------------------------ */
  const healthState = { draining: false };
  const scheduler = new Scheduler({ config, logger });
  const breaker = new CircuitBreaker({ config, name: 'upstream', logger });

  // 上游：优先 socks 分流管理器；不可用则回退旧 croxy 网页会话
  const legacy = createLegacyRunner(cfg, legacyKeyInfo);
  let runner = instrumentRunner(legacy.runner);
  let proxyManager = null;
  let pool = legacy.pool;
  try {
    const { UpstreamManager } = require('./src/proxy/manager');
    proxyManager = new UpstreamManager({
      config,
      repo,
      logger,
      fallback: legacy.runner,
      onFallback: () => legacy.runner,
    });
    await proxyManager.init();
    runner = instrumentRunner(proxyManager);
    logger.info('[boot] upstream manager ready', { mode: proxyManager.snapshot().mode });
  } catch (error) {
    proxyManager = null;
    logger.warn('[boot] socks upstream manager unavailable, using legacy croxy pool', {
      error: error.message,
    });
  }

  /* ------------------------------- 鉴权 ------------------------------- */
  const authModules = require('./src/auth');
  const requireApiKey = authModules.createApiKeyAuth({
    repo,
    config,
    logger,
    legacyKey: legacyKeyInfo.key,
  });
  const requireAdmin = authModules.createRequireAdmin({ repo, config });

  // 本地图片留存清理（image.retentionDays / retentionMaxFiles / retentionSweepMs）
  const { startRetention } = require('./src/images/retention');
  const retention = startRetention({
    config,
    repo,
    logger,
    outputDir: cfg.outputDir,
  });

  // 配置热生效：后台设置页 PATCH 后立即作用于调度器（并发/队列上限）与上游管理器
  // （节点、选路策略、探测参数）。注意 pool.size / pool.spare 是启动期构造参数，
  // 标注为"重启生效"，这里不做虚假热更新。
  config.onChange((next) => {
    try {
      scheduler.applyConfig();
    } catch (error) {
      logger.warn('[config] scheduler.applyConfig failed', { error: error.message });
    }
    try {
      proxyManager?.applyConfig?.();
    } catch (error) {
      logger.warn('[config] proxy.applyConfig failed', { error: error.message });
    }
    try {
      retention.refresh();
    } catch (error) {
      logger.warn('[config] retention refresh failed', { error: error.message });
    }
  });

  /* -------------------------------- 应用 -------------------------------- */
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.trustProxy);

  // CORS（保持旧行为：默认 *）
  app.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', cfg.corsOrigin);
    res.set('Access-Control-Allow-Headers', 'content-type, authorization, x-api-key, x-prompt');
    res.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '60mb' }));
  app.use(express.raw({ type: ['image/*', 'application/octet-stream'], limit: '60mb' }));

  // 请求 id + 访问日志
  let requestSeq = 0;
  app.use((req, res, next) => {
    requestSeq += 1;
    req.id = `${Date.now().toString(36)}-${requestSeq}`;
    const started = Date.now();
    res.on('finish', () => {
      const duration = Date.now() - started;
      const level = res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'debug';
      logger[level]('[http] request', {
        id: req.id,
        method: req.method,
        path: req.originalUrl.slice(0, 200),
        status: res.statusCode,
        ms: duration,
        ip: req.ip,
      });
    });
    next();
  });

  const system = createSystemRouters({ config, scheduler, breaker, pool, db, proxyManager, healthState, startedAt: Date.now() });

  // 1) 公开探针 + 公开图片（文件名不可枚举；配置中心可关闭免鉴权）
  app.use(system.publicRouter);
  app.use(createPublicFilesRouter({ config }));

  // 2) 免登录公共画廊 API（站点根路径 / 的数据来源）
  app.use('/public', createPublicGalleryRouter({ config, repo, logger }));

  // 2) 后台 API（cookie 会话；/admin/api/bootstrap|setup|login 内部放行）
  const adminApi = require('./src/routes/admin-api').createAdminApiRouter({
    repo,
    db,
    config,
    logger,
    auth: { requireAdmin },
    services: {
      scheduler,
      metrics,
      proxy: proxyManager,
      pool,
      startedAt: Date.now(),
      // 内置兼容密钥（旧 API_KEY）供「系统」页展示掩码 / 显式 reveal
      legacyKey: legacyKeyInfo,
      logs: logger,
      retention,
    },
    version: require('../package.json').version,
  });
  app.use('/admin/api', adminApi);

  // 3) 前端静态资源与两个入口（同一份构建产物）
  logBuildHint();
  app.use(createStaticAssets()); // /assets/*
  app.use(createPublicSite()); // GET /  → 公共画廊
  app.use('/admin', createAdminSpa()); // /admin/* → 后台（数据仍需 cookie）

  // 4) API Key 鉴权（保持旧实现位置：之后的所有端点都要 key）
  app.use(requireApiKey);

  // 5) 业务路由
  app.use(system.protectedRouter); // /health（旧契约：鉴权后 ok:true）
  app.use(
    createV1Router({
      scheduler,
      breaker,
      runner,
      repo,
      proxyManager,
      models: MODELS,
      freeModels: FREE_MODELS,
    }),
  );

  app.use((req, res) => {
    res.status(404).json({
      error: { message: `not found: ${req.method} ${req.path}`, type: 'invalid_request_error', code: 'ERR_NOT_FOUND' },
    });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number(error && error.status) >= 400 && Number(error && error.status) <= 599 ? Number(error.status) : 500;
    if (error && error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    if (status >= 500) {
      logger.error('[http] unhandled error', {
        id: req.id,
        status,
        code: error && error.code,
        message: error && error.message,
      });
    }
    res.status(status).json({
      error: {
        message: (error && error.message) || String(error),
        type:
          status === 401
            ? 'authentication_error'
            : status === 429
              ? 'rate_limit_error'
              : status === 400 || status === 404 || status === 422
                ? 'invalid_request_error'
                : status === 503
                  ? 'service_unavailable'
                  : 'server_error',
        param: null,
        code: (error && error.code) || 'ERR_SERVER',
      },
    });
  });

  /* -------------------------------- 监听 -------------------------------- */
  const server = http.createServer(app);
  // 请求头超时：防止慢速握手占连接（Node 默认 60s，这里显式化）
  server.headersTimeout = 30000;
  server.requestTimeout = 0; // 长流式请求不受此限制（超时由超时矩阵逐段控制）
  server.keepAliveTimeout = 65000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  logger.info('[boot] listening', {
    url: `http://${cfg.host}:${cfg.port}`,
    pid: process.pid,
    workers: cfg.workers || 1,
  });
  if (cfg.host !== '127.0.0.1' && cfg.host !== 'localhost') {
    logger.warn('[security] listening on a non-loopback address; every /v1 request requires an API key', {
      host: cfg.host,
    });
  }
  if (!cfg.workers || cfg.workers <= 1) {
    logger.info('[boot] single process mode (WORKERS<=1): 并发上限受单核限制');
  }

  // 预热：先把上游会话/代理池跑起来，减少第一个请求的冷启动抖动
  (async () => {
    try {
      if (proxyManager) await proxyManager.warm?.();
      else if (legacy.pool && cfg.webPrewarm) await legacy.pool.warm();
    } catch (error) {
      logger.warn('[boot] upstream prewarm failed (will retry lazily)', { error: error.message });
    }
  })();

  /* ---------------------------- 优雅退出 ---------------------------- */
  let shuttingDown = false;

  /**
   * 优雅退出。options.exit=false 时不调用 process.exit（测试/嵌入用），返回结果。
   */
  async function shutdown(signal, options = {}) {
    if (shuttingDown) return { alreadyShuttingDown: true, exitCode: 0 };
    shuttingDown = true;
    const started = Date.now();
    // 1) /readyz 立刻 503，并留一个观察窗口让反代/负载均衡器看到"摘流"，
    //    之后才真正停止接收新连接（需求 §2.7 的顺序：先 503，再停接新连接）。
    healthState.draining = true;
    logger.info('[shutdown] start', {
      signal,
      inFlight: scheduler.activeTotal(),
      queued: scheduler.pendingTotal(),
      drainTimeoutMs: drainTimeoutMs(),
    });
    const graceMs = Math.max(0, lbGraceMs());
    if (graceMs > 0) await new Promise((resolve) => setTimeout(resolve, graceMs).unref?.() ?? resolve());

    // 2) 停止接收新连接（已建立的连接继续处理）
    const closed = new Promise((resolve) => server.close(() => resolve()));
    server.closeIdleConnections?.();

    // 3) 停止放行新请求，等在飞最多 DRAIN_TIMEOUT_MS
    const drained = await scheduler.drain(drainTimeoutMs());
    logger.info('[shutdown] scheduler drained', drained);

    // 4) 强断剩余连接
    try {
      server.closeAllConnections?.();
    } catch (error) {
      /* ignore */
    }
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 2000).unref?.())]);

    // 5) flush DB 并关闭
    try {
      db.flush();
    } catch (error) {
      logger.error('[shutdown] db flush failed', { error: error.message });
    }
    try {
      retention.stop();
    } catch (error) {
      /* ignore */
    }
    try {
      await proxyManager?.close?.();
      await legacy.close?.();
    } catch (error) {
      logger.warn('[shutdown] upstream close failed', { error: error.message });
    }
    try {
      closeDatabase();
    } catch (error) {
      logger.warn('[shutdown] db close failed', { error: error.message });
    }

    const elapsed = Date.now() - started;
    logger.info('[shutdown] done', {
      elapsedMs: elapsed,
      drained: drained.drained,
      waitedMs: drained.waitedMs,
    });
    const result = { exitCode: 0, elapsedMs: elapsed, drained: drained.drained, waitedMs: drained.waitedMs };
    if (options.exit !== false) process.exit(0);
    return result;
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (error) => {
    logger.error('[process] unhandled rejection', { error: error && error.message ? error.message : String(error) });
  });
  process.on('uncaughtException', (error) => {
    logger.error('[process] uncaught exception', { error: error && error.stack ? error.stack : String(error) });
    // 未捕获异常后进程状态不可信：给一次优雅退出的机会，然后退出码 1
    shutdown('uncaughtException').then(() => process.exit(1));
  });

  return { app, server, scheduler, breaker, proxyManager, legacy, shutdown, healthState };
}

/* ------------------------------- cluster ------------------------------- */

function startClusterMaster(cfg) {
  const workers = Math.max(1, cfg.workers);
  logger.info('[cluster] starting workers', { workers, note: '并发上限为每 worker 之和；DB 写入按 worker 批量落库' });
  for (let index = 0; index < workers; index += 1) cluster.fork({ WORKER_INDEX: String(index) });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('[cluster] shutting down workers', { signal });
    for (const id of Object.keys(cluster.workers)) {
      try {
        cluster.workers[id].process.kill('SIGTERM');
      } catch (error) {
        /* ignore */
      }
    }
    const timer = setTimeout(() => process.exit(0), drainTimeoutMs() + 5000);
    timer.unref?.();
    let alive = Object.keys(cluster.workers).length;
    cluster.on('exit', () => {
      alive -= 1;
      if (alive <= 0) process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  cluster.on('exit', (worker, code, signal) => {
    if (shuttingDown) return;
    logger.error('[cluster] worker died, respawning', { pid: worker.process.pid, code, signal });
    setTimeout(() => cluster.fork({ WORKER_INDEX: String(worker.id) }), 1000);
  });
}

function autostart() {
  if (process.env.DUCKAI_NO_AUTOSTART === '1') return;
if (cluster.isPrimary) {
  config.init();
  const cfg = config.get();
  if (cfg.workers > 1) {
    startClusterMaster(cfg);
  } else {
    start().catch((error) => {
      logger.error('[boot] fatal', { error: error && error.stack ? error.stack : String(error) });
      process.exit(1);
    });
  }
} else {
  start().catch((error) => {
    logger.error('[boot] worker fatal', { error: error && error.stack ? error.stack : String(error) });
    process.exit(1);
  });
}
}

module.exports = { start, startClusterMaster, autostart };

autostart();
