'use strict';

/**
 * 后台账号相关端点（契约 §5）：
 *   GET  /bootstrap        是否需要初始化 / 是否已登录
 *   POST /setup            只能成功一次；已有管理员 -> 403 ERR_SETUP_DONE
 *   POST /login            成功 Set-Cookie；失败 401 + attemptsLeft；限流 429 + retryAfter
 *   POST /logout           清 cookie
 *   GET  /me               当前管理员
 *   POST /password         改密码并作废其它会话
 */

const passwordLib = require('../../auth/password');
const { createSession, getSession, destroySession, clearCookieHeader, isSecure } = require('../../auth/admin-session');
const { createLoginLimiterFromConfig } = require('../../auth/login-limit');
const { sendError, badRequest, wrap, bodyOf } = require('./helpers');

const USERNAME_RE = /^[^\s]{3,32}$/u;

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validateUsername(value) {
  const username = normalizeUsername(value);
  if (!USERNAME_RE.test(username)) return { ok: false, error: '用户名需为 3-32 个非空白字符' };
  return { ok: true, username };
}

/**
 * @param {object} ctx 见 index.js 的 buildContext
 * @returns {import('express').Router}
 */
function createAuthRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo, config } = ctx;
  const limiter = ctx.loginLimiter || createLoginLimiterFromConfig(config);
  ctx.loginLimiter = limiter;

  router.get(
    '/bootstrap',
    wrap((req, res) => {
      let authed = false;
      try {
        authed = Boolean(getSession(req, { repo, config }));
      } catch (error) {
        authed = false;
      }
      res.json({
        needsSetup: repo.admins.count() === 0,
        authed,
        version: ctx.version,
      });
    }),
  );

  router.post(
    '/setup',
    wrap(async (req, res) => {
      // 已初始化：403 且不泄露任何信息（不返回用户名、不返回时间）
      if (repo.admins.exists()) {
        return sendError(res, 403, 'ERR_SETUP_DONE', '初始化已完成');
      }
      const body = bodyOf(req);
      const checkedUser = validateUsername(body.username);
      if (!checkedUser.ok) return badRequest(res, checkedUser.error);
      const strength = passwordLib.strength(body.password, { username: checkedUser.username });
      if (!strength.ok) return badRequest(res, strength.error);

      const passwordHash = await passwordLib.hash(body.password);
      let created;
      try {
        created = repo.admins.createFirst({ username: checkedUser.username, password_hash: passwordHash });
      } catch (error) {
        return sendError(res, 500, 'ERR_SERVER', '创建管理员失败');
      }
      if (!created) return sendError(res, 403, 'ERR_SETUP_DONE', '初始化已完成');

      const session = createSession(req, created, { repo, config });
      res.setHeader('Set-Cookie', session.cookie);
      return res.status(201).json({ ok: true });
    }),
  );

  router.post(
    '/login',
    wrap(async (req, res) => {
      const ip = req.ip || 'unknown';
      const limit = limiter.check(ip);
      if (!limit.allowed) {
        res.set('Retry-After', String(limit.retryAfter));
        return sendError(res, 429, 'ERR_RATE_LIMITED', '登录尝试过于频繁，请稍后再试', {
          retryAfter: limit.retryAfter,
        });
      }

      const body = bodyOf(req);
      const username = normalizeUsername(body.username);
      const password = typeof body.password === 'string' ? body.password : '';
      if (!username || !password) return badRequest(res, '请输入用户名和密码');
      if (username.length > 64 || password.length > 200) {
        const fail = limiter.fail(ip);
        res.set('Retry-After', '0');
        return sendError(res, 401, 'ERR_UNAUTHORIZED', '用户名或密码错误', {
          attemptsLeft: fail.attemptsLeft,
        });
      }

      const user = repo.admins.findByUsername(username);
      let ok = false;
      if (user) ok = await passwordLib.verify(password, user.password_hash);
      else await passwordLib.verifyDummy(password); // 抗用户名枚举：耗时对齐

      if (!ok) {
        const fail = limiter.fail(ip);
        if (!fail.allowed) res.set('Retry-After', String(fail.retryAfter));
        return sendError(res, 401, 'ERR_UNAUTHORIZED', '用户名或密码错误', {
          attemptsLeft: fail.attemptsLeft,
          ...(fail.allowed ? {} : { retryAfter: fail.retryAfter }),
        });
      }

      limiter.success(ip);
      try {
        repo.sessions.purgeExpired();
      } catch (error) {
        // 清理失败不影响登录
      }
      const session = createSession(req, user, { repo, config });
      res.setHeader('Set-Cookie', session.cookie);
      return res.json({ username: user.username });
    }),
  );

  // 未登录也返回 200：清掉 cookie 即可，避免前端登出时被迫处理 401
  router.post(
    '/logout',
    wrap((req, res) => {
      try {
        destroySession(req, { repo, config });
      } catch (error) {
        // 忽略
      }
      res.setHeader('Set-Cookie', clearCookieHeader({ secure: isSecure(config) }));
      res.json({ ok: true });
    }),
  );

  // 从这里开始必须登录（cookie）
  router.use(ctx.requireAdmin);

  router.get(
    '/me',
    wrap((req, res) => {
      res.json({
        username: req.admin.username,
        created_at: req.admin.created_at,
        id: req.admin.user_id,
        expires_at: req.admin.expires_at,
      });
    }),
  );

  router.post(
    '/password',
    wrap(async (req, res) => {
      const body = bodyOf(req);
      const current = typeof body.current === 'string' ? body.current : '';
      const next = typeof body.password === 'string' ? body.password : '';
      if (!current || !next) return badRequest(res, '请提供当前密码和新密码');
      if (current.length > 200 || next.length > 200) return badRequest(res, '密码长度不合法');

      const user = repo.admins.getById(req.admin.user_id);
      if (!user) return sendError(res, 401, 'ERR_UNAUTHORIZED', 'unauthorized');
      const okCurrent = await passwordLib.verify(current, user.password_hash);
      if (!okCurrent) return badRequest(res, '当前密码不正确');
      if (current === next) return badRequest(res, '新密码不能与当前密码相同');
      const strength = passwordLib.strength(next, { username: user.username });
      if (!strength.ok) return badRequest(res, strength.error);

      const passwordHash = await passwordLib.hash(next);
      const changedAt = Date.now();
      repo.admins.updatePassword(user.id, passwordHash, changedAt);
      // 作废该用户其他会话，保留当前这个（并给它盖新时间戳，见 getSession 的校验）
      repo.sessions.stampAfterPasswordChange(req.admin.token_hash, changedAt);
      const removed = repo.sessions.removeOthers(user.id, req.admin.token_hash);
      return res.json({ ok: true, revokedSessions: removed });
    }),
  );

  return router;
}

module.exports = { createAuthRoutes, validateUsername, normalizeUsername };
