'use strict';

/**
 * /admin/api/* 路由工厂（契约 §5）。lead 在 server.js 这样用：
 *
 *   const { createAdminApiRouter } = require('./src/routes/admin-api');
 *   const adminApi = createAdminApiRouter({
 *     db,                    // require('./src/db').db
 *     repo,                  // require('./src/db/repo')
 *     config,                // require('./src/config')
 *     services: { scheduler, proxy, logs, pool, startedAt },
 *     outputDir: OUTPUT_DIR,
 *     logger,
 *   });
 *   app.use('/admin/api', adminApi);
 *
 * 注意：本 router 自带 no-store、JSON body 解析、requireAdmin（除 bootstrap/setup/login/logout）
 * 和错误处理，因此 lead 只需把它挂到 /admin/api 上。若要额外在 server.js 里加
 * `app.use('/admin/api', requireAdmin)` 也可以（重复校验无副作用）。
 *
 * 鉴权边界：后台只认 cookie ds_admin；这里完全不看 Authorization / X-API-Key。
 */

const path = require('node:path');
const helpers = require('./helpers');
const { createAuthRoutes } = require('./auth-routes');
const { createKeysRoutes } = require('./keys');
const { createStatsRoutes } = require('./stats-routes');
const { createImagesRoutes } = require('./images-routes');
const { createProxiesRoutes } = require('./proxies-routes');
const { createMiscRoutes } = require('./misc-routes');
const { createSystemRoutes } = require('./system-routes');

function resolveConfig(injected) {
  if (injected) return injected;
  try {
    return require('../../config');
  } catch (error) {
    return null;
  }
}

function resolveVersion(injected) {
  if (injected) return String(injected);
  try {
    return String(require('../../../package.json').version || '0.1.0');
  } catch (error) {
    return '0.1.0';
  }
}

function resolveOutputDir(config, injected) {
  if (injected) return path.resolve(injected);
  try {
    if (config && typeof config.get === 'function') {
      const snapshot = config.get();
      if (snapshot && snapshot.outputDir) return path.resolve(snapshot.outputDir);
    }
  } catch (error) {
    // ignore
  }
  return path.join(__dirname, '..', '..', '..', 'output');
}

function resolveLogger(injected, services) {
  if (injected) return injected;
  const candidate = services && (services.logger || services.logs);
  if (candidate && typeof candidate.info === 'function') return candidate;
  try {
    return require('../../observability/logger');
  } catch (error) {
    return null;
  }
}

/**
 * @param {object} options
 * @param {object} [options.db]
 * @param {object} [options.repo]
 * @param {object} [options.config]
 * @param {object} [options.services]  {scheduler, proxy, logs, metrics, pool}
 * @param {object} [options.auth]      {requireAdmin, loginLimiter}（可选，测试注入）
 * @param {string} [options.outputDir]
 * @param {object} [options.logger]
 * @param {string} [options.version]
 * @param {function} [options.now]
 */
function createAdminApiRouter(options = {}) {
  const express = require('express');
  const repo = options.repo || require('../../db/repo');
  const db = options.db || require('../../db');
  const config = resolveConfig(options.config);
  const services = options.services && typeof options.services === 'object' ? options.services : {};
  const logger = resolveLogger(options.logger, services);
  const version = resolveVersion(options.version);
  const outputDir = resolveOutputDir(config, options.outputDir);
  const now = typeof options.now === 'function' ? options.now : undefined;

  // requireAdmin 只认 cookie；允许注入（测试 / lead 复用时共享实例）
  const requireAdmin =
    (options.auth && options.auth.requireAdmin) ||
    require('../../auth/admin-session').createRequireAdmin({ repo, config });

  const loginLimiter =
    (options.auth && options.auth.loginLimiter) ||
    require('../../auth/login-limit').createLoginLimiterFromConfig(config);

  const ctx = {
    db,
    repo,
    config,
    services,
    logger,
    version,
    outputDir,
    now,
    requireAdmin,
    loginLimiter,
  };

  const router = express.Router();
  router.use(helpers.noStore);
  router.use(express.json({ limit: '256kb' }));

  // 公开端点（bootstrap/setup/login/logout）与受保护的 me/password 在 auth 子 router 内部分流
  router.use(createAuthRoutes(ctx));

  // 从这里开始所有端点都要求 cookie 会话
  router.use(requireAdmin);
  router.use(createKeysRoutes(ctx));
  router.use(createStatsRoutes(ctx));
  router.use(createImagesRoutes(ctx));
  router.use(createProxiesRoutes(ctx));
  router.use(createMiscRoutes(ctx));
  router.use(createSystemRoutes(ctx));

  // 未知 /admin/api 路径：JSON 404（不要落到 SPA HTML）
  router.use((req, res) => helpers.notFound(res, `未知接口: ${req.method} ${req.path}`));

  // 统一错误处理：JSON 解析失败 -> 400；业务错误带 status/code；其余 500
  // eslint-disable-next-line no-unused-vars
  router.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = Number(error && (error.status || error.statusCode)) || 500;
    if (error && (error.type === 'entity.parse.failed' || error.type === 'entity.too.large' || status === 400)) {
      return helpers.sendError(res, 400, 'ERR_BAD_REQUEST', status === 413 || error.type === 'entity.too.large' ? '请求体过大' : '请求体不是合法 JSON');
    }
    if (logger && typeof logger.error === 'function') {
      try {
        logger.error('admin api error', {
          path: req.originalUrl,
          method: req.method,
          error: error && error.message,
          stack: error && error.stack,
        });
      } catch (logError) {
        // ignore
      }
    }
    return helpers.sendError(res, status >= 400 && status < 600 ? status : 500, (error && error.code) || 'ERR_SERVER', (error && error.message) || '服务器内部错误');
  });

  return router;
}

module.exports = {
  createAdminApiRouter,
  helpers,
  resolveImagePath: require('./images-routes').resolveImagePath,
};
