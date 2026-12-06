'use strict';

/**
 * API Key 管理端点（提示词 §4.2、契约 §5）。
 * 明文 key 只在 POST /keys 的响应里出现一次，之后只能看到掩码 prefix。
 */

const { sendError, badRequest, notFound, wrap, bodyOf, idParam, toBoolOrNull } = require('./helpers');

const NAME_MAX = 64;

function parseName(value) {
  if (typeof value !== 'string') return { ok: false, error: '名称不能为空' };
  const name = value.trim();
  if (!name) return { ok: false, error: '名称不能为空' };
  if (name.length > NAME_MAX) return { ok: false, error: `名称最长 ${NAME_MAX} 个字符` };
  return { ok: true, value: name };
}

function parseQuota(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '') return { ok: true, value: null };
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 0 || numeric > 1000000000) {
    return { ok: false, error: '每日配额需为非负整数（留空表示不限量）' };
  }
  return { ok: true, value: numeric };
}

function parseExpires(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null || value === '' || value === 0) return { ok: true, value: null };
  let numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    const parsed = Date.parse(String(value));
    if (!Number.isFinite(parsed)) return { ok: false, error: '过期时间格式不正确（epoch 毫秒或 ISO 时间）' };
    numeric = parsed;
  }
  if (!Number.isInteger(numeric) || numeric <= 0) return { ok: false, error: '过期时间格式不正确' };
  return { ok: true, value: numeric };
}

function createKeysRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo } = ctx;
  const keys = repo.keys;

  router.get(
    '/keys',
    wrap((req, res) => {
      const q = req.query && typeof req.query.q === 'string' ? req.query.q : '';
      res.json({ items: keys.list({ q }) });
    }),
  );

  router.post(
    '/keys',
    wrap((req, res) => {
      const body = bodyOf(req);
      const name = parseName(body.name);
      if (!name.ok) return badRequest(res, name.error);
      const quota = parseQuota(body.quota_daily);
      if (!quota.ok) return badRequest(res, quota.error);
      const expires = parseExpires(body.expires_at);
      if (!expires.ok) return badRequest(res, expires.error);

      const created = keys.create({
        name: name.value,
        quota_daily: quota.value === undefined ? null : quota.value,
        expires_at: expires.value === undefined ? null : expires.value,
      });
      const item = keys.getPublic(created.id);
      return res.status(201).json({ item, key: created.plaintext });
    }),
  );

  router.patch(
    '/keys/:id',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      const body = bodyOf(req);
      const patch = {};

      if (body.name !== undefined) {
        const name = parseName(body.name);
        if (!name.ok) return badRequest(res, name.error);
        patch.name = name.value;
      }
      if (body.disabled !== undefined) {
        const disabled = toBoolOrNull(body.disabled);
        if (disabled === null) return badRequest(res, 'disabled 需为布尔值');
        patch.disabled = disabled;
      }
      if (body.quota_daily !== undefined) {
        const quota = parseQuota(body.quota_daily);
        if (!quota.ok) return badRequest(res, quota.error);
        patch.quota_daily = quota.value;
      }
      if (body.expires_at !== undefined) {
        const expires = parseExpires(body.expires_at);
        if (!expires.ok) return badRequest(res, expires.error);
        patch.expires_at = expires.value;
      }

      const item = keys.update(id, patch);
      if (!item) return notFound(res, '密钥不存在');
      return res.json({ item });
    }),
  );

  router.post(
    '/keys/:id/reset-quota',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      if (!keys.get(id)) return notFound(res, '密钥不存在');
      const item = keys.resetQuota(id);
      return res.json({ item });
    }),
  );

  router.delete(
    '/keys/:id',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      if (!keys.remove(id)) return notFound(res, '密钥不存在');
      return res.json({ ok: true });
    }),
  );

  return router;
}

module.exports = { createKeysRoutes, parseName, parseQuota, parseExpires };
