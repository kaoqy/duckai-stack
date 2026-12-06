'use strict';

/**
 * 后台会话：cookie `ds_admin` + admin_session 表（只存 sha256(token)）。
 *
 * cookie 属性（契约 §5）：HttpOnly、SameSite=Lax、Path=/、7 天（config admin.sessionDays）、
 * 生产环境加 Secure。后台**只认 cookie**，API Key 不能当后台凭证。
 *
 * 对外：
 *   const requireAdmin = createRequireAdmin({repo, config});
 *   app.use('/admin/api', requireAdmin);              // 或由 admin-api router 内部使用
 *   getSession(req) -> {id, user_id, username, ...}|null
 */

const crypto = require('node:crypto');
const { sha256hex } = require('../db');

const COOKIE_NAME = 'ds_admin';
const TOKEN_BYTES = 32;
const DEFAULT_SESSION_DAYS = 7;
const MAX_TOKEN_LENGTH = 512;

function repoOf(options = {}) {
  if (options.repo && options.repo.sessions) return options.repo;
  return require('../db/repo');
}

function configValue(config, key, fallback) {
  try {
    if (config && typeof config.value === 'function') {
      const value = config.value(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch (error) {
    // config 未初始化时用默认值
  }
  return fallback;
}

function sessionDays(config) {
  const days = Number(configValue(config, 'admin.sessionDays', DEFAULT_SESSION_DAYS));
  return Number.isFinite(days) && days > 0 ? days : DEFAULT_SESSION_DAYS;
}

function isSecure(config) {
  if (process.env.ADMIN_COOKIE_SECURE === '0') return false;
  if (process.env.ADMIN_COOKIE_SECURE === '1') return true;
  try {
    if (config && typeof config.get === 'function') {
      const snapshot = config.get();
      if (snapshot && typeof snapshot.cookieSecure === 'boolean') return snapshot.cookieSecure;
    }
  } catch (error) {
    // ignore
  }
  return process.env.NODE_ENV === 'production';
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch (error) {
      out[name] = value;
    }
  }
  return out;
}

function tokenFromRequest(req) {
  const cookies = parseCookies(req && req.headers ? req.headers.cookie : '');
  const token = cookies[COOKIE_NAME];
  if (!token || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

function hashToken(token) {
  return sha256hex(String(token));
}

function newToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

function cookieHeader(token, options = {}) {
  const days = options.days || DEFAULT_SESSION_DAYS;
  const maxAge = Math.round(days * 86400);
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
    `Expires=${new Date(Date.now() + maxAge * 1000).toUTCString()}`,
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

function clearCookieHeader(options = {}) {
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/**
 * 创建会话并返回 cookie 字符串。
 * @returns {{token, tokenHash, sessionId, expiresAt, cookie}}
 */
function createSession(req, user, options = {}) {
  const repo = repoOf(options);
  const config = options.config;
  const now = options.now || Date.now();
  const days = sessionDays(config);
  const token = newToken();
  const tokenHash = hashToken(token);
  const expiresAt = now + Math.round(days * 86400 * 1000);
  const ip = req && req.ip ? String(req.ip) : null;
  const ua = req && req.headers && req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 300) : null;
  const sessionId = repo.sessions.create({
    token_hash: tokenHash,
    user_id: user.id,
    expires_at: expiresAt,
    created_at: now,
    ip,
    ua,
  });
  return {
    token,
    tokenHash,
    sessionId,
    expiresAt,
    days,
    cookie: cookieHeader(token, { days, secure: isSecure(config) }),
  };
}

/** cookie -> 会话（校验过期时间；改密码后旧会话立刻失效）。 */
function getSession(req, options = {}) {
  const token = tokenFromRequest(req);
  if (!token) return null;
  const repo = repoOf(options);
  const tokenHash = hashToken(token);
  const row = repo.sessions.findByTokenHash(tokenHash);
  if (!row) return null;
  const now = options.now || Date.now();
  if (!row.expires_at || Number(row.expires_at) <= now) {
    try {
      repo.sessions.removeByTokenHash(tokenHash);
    } catch (error) {
      // ignore
    }
    return null;
  }
  if (row.password_changed_at && Number(row.password_changed_at) > Number(row.created_at)) {
    // 改密码时间晚于会话创建时间：这个会话必须失效（正常路径下 removeOthers 已删，
    // 这里兜住多进程 / 手动改库的情况）
    try {
      repo.sessions.removeByTokenHash(tokenHash);
    } catch (error) {
      // ignore
    }
    return null;
  }
  return {
    id: row.id,
    token_hash: tokenHash,
    user_id: row.user_id,
    username: row.username,
    created_at: row.user_created_at,
    session_created_at: row.created_at,
    expires_at: row.expires_at,
    ip: row.ip,
    ua: row.ua,
  };
}

function destroySession(req, options = {}) {
  const token = tokenFromRequest(req);
  if (!token) return false;
  const repo = repoOf(options);
  return repo.sessions.removeByTokenHash(hashToken(token));
}

function touchSession(session, options = {}) {
  if (!session || !session.id) return false;
  const repo = repoOf(options);
  try {
    return repo.sessions.touchLastSeen(session.id, options.now || Date.now());
  } catch (error) {
    return false;
  }
}

function unauthorized(res) {
  if (res.headersSent) return;
  res.status(401).json({
    error: { message: 'unauthorized', code: 'ERR_UNAUTHORIZED' },
  });
}

/**
 * requireAdmin 中间件工厂（lead 在 server.js 组装；admin-api router 内部也会用它）。
 * 只认 cookie；Authorization / X-API-Key 一律忽略。
 */
function createRequireAdmin(options = {}) {
  const repo = repoOf(options);
  const config = options.config;
  return function requireAdmin(req, res, next) {
    const session = getSession(req, { repo, config });
    if (!session) return unauthorized(res);
    req.admin = session;
    touchSession(session, { repo, config, now: Date.now() });
    return next();
  };
}

module.exports = {
  COOKIE_NAME,
  DEFAULT_SESSION_DAYS,
  parseCookies,
  tokenFromRequest,
  hashToken,
  newToken,
  cookieHeader,
  clearCookieHeader,
  createSession,
  getSession,
  destroySession,
  touchSession,
  createRequireAdmin,
  isSecure,
  sessionDays,
};
