'use strict';

/**
 * 日志页与设置页端点（契约 §5）。
 *
 * 日志：优先用注入的 services.logs / services.logger（observability/logger 的环形缓冲），
 *       没有注入时退回 require('../../observability/logger')；都不可用就返回空列表，
 *       不抛错。
 * 设置：形状完全由 config.describe() 决定（key,type,values?,value,default,min,max,unit,
 *       label,danger,restart,live,env,source），PATCH 调 config.set() 并持久化到 setting 表。
 */

const { sendError, badRequest, wrap, intParam, bodyOf } = require('./helpers');

function logSource(ctx) {
  const services = ctx.services || {};
  const candidate = services.logs || services.logger;
  if (candidate && typeof candidate.query === 'function') return candidate;
  try {
    const logger = require('../../observability/logger');
    if (logger && typeof logger.query === 'function') return logger;
  } catch (error) {
    // 观测模块可能还没落地
  }
  return null;
}

function createMiscRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo, config } = ctx;

  router.get(
    '/logs',
    wrap((req, res) => {
      const query = req.query || {};
      const level = query.level === undefined ? undefined : String(query.level).toLowerCase();
      const limit = intParam(query.limit, { min: 1, max: 2000, fallback: 200 });
      const since = intParam(query.since, { fallback: undefined });
      const source = logSource(ctx);
      if (!source) return res.json({ items: [] });
      const raw = source.query({ level, limit, since }) || [];
      const items = raw.map((item) => ({
        ts: item.ts,
        level: item.level,
        msg: item.msg === undefined ? item.message : item.msg,
        fields: item.fields || null,
      }));
      return res.json({ items });
    }),
  );

  router.get(
    '/settings',
    wrap((req, res) => {
      if (!config || typeof config.describe !== 'function') {
        return sendError(res, 503, 'ERR_NOT_READY', '配置模块未就绪');
      }
      const items = config.describe();
      const groups = typeof config.groups === 'function' ? config.groups() : [];
      res.json({ items, groups });
    }),
  );

  /** 批量或单项更新。单项 {"key","value"} 兼容旧调用；批量 {"items":[{key,value}...]}。 */
  router.patch(
    '/settings',
    wrap((req, res) => {
      if (!config || typeof config.set !== 'function') {
        return sendError(res, 503, 'ERR_NOT_READY', '配置模块未就绪');
      }
      const body = bodyOf(req);
      const entries = Array.isArray(body.items)
        ? body.items
        : typeof body.key === 'string' && body.key
          ? [{ key: body.key, value: body.value }]
          : null;
      if (!entries || entries.length === 0) return badRequest(res, '缺少 key 或 items');
      if (entries.length > 200) return badRequest(res, '一次最多更新 200 项');

      const updated = [];
      const errors = [];
      const persisted = [];
      for (const entry of entries) {
        if (!entry || typeof entry.key !== 'string' || !entry.key) {
          errors.push({ key: null, message: '配置项缺少 key' });
          continue;
        }
        if (entry.value === undefined) {
          errors.push({ key: entry.key, message: '缺少 value' });
          continue;
        }
        const result = config.set(entry.key, entry.value);
        if (!result || result.ok === false) {
          errors.push({ key: entry.key, message: (result && result.error) || '设置失败' });
          continue;
        }
        updated.push(entry.key);
        persisted.push(entry);
      }

      // 持久化到 setting 表（失败不回滚内存值，但要如实告知）
      const persistErrors = [];
      for (const entry of persisted) {
        try {
          repo.settings.set(entry.key, String(entry.value));
        } catch (error) {
          persistErrors.push({ key: entry.key, message: `已生效但持久化失败：${error.message}` });
        }
      }

      const items = typeof config.describe === 'function' ? config.describe() : [];
      const changed = items.filter((item) => updated.includes(item.key));
      const allErrors = errors.concat(persistErrors);
      // 兼容旧调用：单项更新返回 item；单项失败时返回传统 {error:{message}}
      if (!Array.isArray(body.items)) {
        if (!updated.length && allErrors.length) {
          return res.status(400).json({
            error: { message: allErrors[0].message, code: 'ERR_BAD_REQUEST' },
            errors: allErrors,
          });
        }
        return res.json({ item: changed[0] || null, updated: changed, errors: allErrors });
      }
      return res.status(allErrors.length && !updated.length ? 400 : 200).json({
        updated: changed,
        errors: allErrors,
      });
    }),
  );

  /** 重置：{"key":"..."} 单项；{} 或 {"all":true} 重置全部非危险项。 */
  router.post(
    '/settings/reset',
    wrap((req, res) => {
      if (!config) return sendError(res, 503, 'ERR_NOT_READY', '配置模块未就绪');
      const body = bodyOf(req);
      const keys = typeof body.key === 'string' && body.key ? [body.key] : null;
      let result;
      if (typeof config.resetMany === 'function') {
        result = config.resetMany(keys || []);
      } else {
        result = { reset: [], errors: [{ key: null, message: '配置模块不支持批量重置' }] };
      }
      for (const key of result.reset) {
        try {
          repo.settings.remove(key);
        } catch (error) {
          /* 表里本来就没有也算成功 */
        }
      }
      res.json({ reset: result.reset, errors: result.errors || [], items: config.describe() });
    }),
  );

  return router;
}

module.exports = { createMiscRoutes, logSource };
