'use strict';

/**
 * /admin/api/* 的公共小工具：统一错误形状、no-store、参数解析、异步包装。
 * 错误形状严格按契约 §5：{"error":{"message":"...","code":"ERR_XXX"}}；
 * 附带字段（attemptsLeft / retryAfter）按契约放在顶层。
 */

const CODE_BY_STATUS = {
  400: 'ERR_BAD_REQUEST',
  401: 'ERR_UNAUTHORIZED',
  403: 'ERR_FORBIDDEN',
  404: 'ERR_NOT_FOUND',
  409: 'ERR_CONFLICT',
  429: 'ERR_RATE_LIMITED',
  503: 'ERR_NOT_READY',
};

function sendError(res, status, code, message, extra = {}) {
  if (res.headersSent) return res;
  return res.status(status).json({
    error: { message: String(message || code || 'error'), code: code || CODE_BY_STATUS[status] || 'ERR_SERVER' },
    ...extra,
  });
}

function badRequest(res, message, extra) {
  return sendError(res, 400, 'ERR_BAD_REQUEST', message, extra);
}

function notFound(res, message = 'not found') {
  return sendError(res, 404, 'ERR_NOT_FOUND', message);
}

/** express 5 已经会接住 async 抛错，这里只是让旧中间件/同步抛错也统一走 500 处理器。 */
function wrap(handler) {
  return function wrapped(req, res, next) {
    try {
      const result = handler(req, res, next);
      if (result && typeof result.catch === 'function') result.catch(next);
    } catch (error) {
      next(error);
    }
  };
}

/** 所有后台响应都禁止缓存（契约 §5）。 */
function noStore(req, res, next) {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.set('X-Content-Type-Options', 'nosniff');
  next();
}

function intParam(value, { min = 0, max = Number.MAX_SAFE_INTEGER, fallback = null } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const numeric = Number(String(value).trim());
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(max, Math.max(min, Math.round(numeric)));
}

function idParam(value) {
  const numeric = intParam(value, { min: 1, max: Number.MAX_SAFE_INTEGER, fallback: null });
  return numeric;
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** JSON body 缺失/类型不对时返回 {}（GET 之类没有 body 的场合也能用）。 */
function bodyOf(req) {
  return isPlainObject(req.body) ? req.body : {};
}

function toBoolOrNull(value) {
  if (value === true || value === false) return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return null;
}

module.exports = {
  sendError,
  badRequest,
  notFound,
  wrap,
  noStore,
  intParam,
  idParam,
  isPlainObject,
  bodyOf,
  toBoolOrNull,
};
