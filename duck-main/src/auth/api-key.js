'use strict';

/**
 * /v1/* 的 API Key 鉴权（提示词 §4.2）。
 *
 * 鉴权顺序：DB 里的多密钥 → 旧 env/文件 API_KEY → 401。
 *   - 旧 key 行为与改造前完全一致（还能用，且不参与配额/禁用）；多密钥是叠加，不是替换。
 *   - DB key 只存 sha256，比对用 timingSafeEqual。
 *   - 支持 quota_daily（UTC 日计数）、expires_at、disabled。
 *   - last_used_at / request_count 走批处理写（db.write），请求路径不落盘。
 *   - 日志只打印掩码（sk-1a2b3c…9f0e），永不打印完整 key。
 *
 * 用法（lead 在 server.js 组装）：
 *   const requireApiKey = createApiKeyAuth({ repo, config, logger, legacyKey: API_KEY });
 *   app.use(requireApiKey);            // 保持现有全局中间件的位置
 */

const { safeEqual } = require('../db');

const MAX_KEY_LENGTH = 512;

function extractApiKey(req) {
  const headers = req && req.headers ? req.headers : {};
  const header = headers.authorization || headers.Authorization || '';
  const fromHeader = headers['x-api-key'] || headers['X-Api-Key'] || '';
  const key = String(fromHeader || String(header).replace(/^Bearer\s+/i, '')).trim();
  if (!key || key.length > MAX_KEY_LENGTH) return null;
  return key;
}

function maskKey(value) {
  const text = String(value || '');
  if (text.length <= 12) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 8)}…${text.slice(-4)}`;
}

function buildLegacy(options = {}) {
  const keys = [];
  const add = (value, source) => {
    if (!value) return;
    const text = String(value).trim();
    if (!text) return;
    if (keys.some((item) => item.key === text)) return;
    keys.push({ key: text, source });
  };

  if (Array.isArray(options.legacyKeys)) {
    for (const entry of options.legacyKeys) {
      if (typeof entry === 'string') add(entry, 'legacyKeys');
      else if (entry && entry.key) add(entry.key, entry.source || 'legacyKeys');
    }
  }
  if (options.legacyKey) add(options.legacyKey, options.legacyKeySource || 'legacyKey');

  if (!keys.length) {
    // 与 server.js 的 loadOrCreateApiKey 同源：env API_KEY → data/api_key 文件
    try {
      if (options.config && typeof options.config.resolveLegacyApiKey === 'function') {
        const resolved = options.config.resolveLegacyApiKey();
        if (resolved && resolved.key) add(resolved.key, resolved.source || 'config');
      }
    } catch (error) {
      // ignore
    }
  }
  if (!keys.length && process.env.API_KEY) add(process.env.API_KEY, 'env');
  return keys;
}

function jsonError(res, status, code, message, extra = {}) {
  const body = {
    error: {
      message,
      type: status === 429 ? 'rate_limit_error' : 'authentication_error',
      param: null,
      code,
      ...extra,
    },
  };
  if (res.headersSent) return;
  res.status(status).json(body);
}

function safeLog(logger, level, message, fields) {
  try {
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  } catch (error) {
    // 日志失败不影响鉴权
  }
}

/**
 * @param {object} options
 * @param {object} [options.repo]        仓储层（默认 require('../db/repo')）
 * @param {object} [options.config]      config 模块（用于取旧 key / 动态配置）
 * @param {object} [options.logger]      结构化日志
 * @param {string} [options.legacyKey]   旧 API_KEY（env 或 data/api_key 里的值）
 * @param {string[]} [options.legacyKeys] 多个旧 key（叠加）
 * @param {function} [options.now]       取当前时间（测试用）
 */
function createApiKeyAuth(options = {}) {
  const repo = options.repo && options.repo.keys ? options.repo : require('../db/repo');
  const logger = options.logger || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  let legacy = buildLegacy(options);

  /** 运行期重新读取旧 key（config/env 可能被热更新）。 */
  function refreshLegacy() {
    legacy = buildLegacy(options);
    return legacy;
  }

  function matchLegacy(presented) {
    for (const entry of legacy) {
      if (safeEqual(presented, entry.key)) return entry;
    }
    return null;
  }

  function describe() {
    return {
      legacyKeys: legacy.length,
      legacySources: legacy.map((entry) => entry.source),
    };
  }

  function requireApiKey(req, res, next) {
    const presented = extractApiKey(req);
    if (!presented) {
      safeLog(logger, 'warn', 'api key missing', { ip: req && req.ip, path: req && req.originalUrl });
      return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'invalid api key');
    }

    const at = now();
    const keyHash = repo.keys.hashKey(presented);
    const row = repo.keys.findByHash(keyHash);

    if (row) {
      // 双重校验：DB 值必须与重新计算的一致（timingSafeEqual，长度相同）
      if (!safeEqual(String(row.key_hash), keyHash)) {
        safeLog(logger, 'warn', 'api key hash mismatch (db corruption?)', { prefix: maskKey(presented) });
        return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'invalid api key');
      }
      if (row.disabled) {
        safeLog(logger, 'warn', 'api key disabled', { prefix: maskKey(presented), keyId: row.id });
        return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'api key disabled');
      }
      if (repo.keys.isExpired(row, at)) {
        safeLog(logger, 'warn', 'api key expired', {
          prefix: maskKey(presented),
          keyId: row.id,
          expires_at: row.expires_at,
        });
        return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'api key expired');
      }
      const quota = repo.keys.consume(row.id, { now: at });
      if (!quota.ok) {
        if (quota.reason === 'quota') {
          if (!res.headersSent) res.set('Retry-After', String(quota.retryAfter));
          safeLog(logger, 'warn', 'api key quota exceeded', {
            prefix: maskKey(presented),
            keyId: row.id,
            quota: quota.quota,
            used: quota.used,
          });
          return jsonError(res, 429, 'ERR_QUOTA_EXCEEDED', `daily quota exceeded (${quota.quota}/day)`, {
            limit: quota.quota,
            used: quota.used,
          });
        }
        return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'invalid api key');
      }
      if (!res.headersSent && quota.quota !== null && quota.quota !== undefined) {
        res.set('X-Quota-Limit', String(quota.quota));
        res.set('X-Quota-Remaining', String(Math.max(0, quota.quota - quota.used)));
      }
      req.apiKey = {
        id: row.id,
        name: row.name,
        prefix: row.prefix,
        legacy: false,
        quota_daily: quota.quota,
        quota_used_today: quota.used,
      };
      req.apiKeyId = row.id;
      return next();
    }

    const legacyMatch = matchLegacy(presented);
    if (legacyMatch) {
      req.apiKey = { id: null, name: 'legacy', prefix: maskKey(presented), legacy: true };
      req.apiKeyId = null;
      return next();
    }

    safeLog(logger, 'warn', 'invalid api key', { prefix: maskKey(presented), ip: req && req.ip });
    return jsonError(res, 401, 'ERR_UNAUTHORIZED', 'invalid api key');
  }

  requireApiKey.refresh = refreshLegacy;
  requireApiKey.describe = describe;

  return requireApiKey;
}

module.exports = { createApiKeyAuth, extractApiKey, maskKey, buildLegacy, MAX_KEY_LENGTH };
