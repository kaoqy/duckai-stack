'use strict';

/**
 * 代理节点端点（契约 §5 + §7，提示词 §4.5）。
 *
 * 真正的连通性探测 / 分流由 src/proxy（socks-proxy 负责）提供，通过注入的
 * `services.proxy` 调用：
 *   - check(id)   -> {ok, latency_ms, error?, checked_at?}   （若有 checkNode/healthCheck 也认）
 *   - checkAll()  -> [{id, ...}]（可选）
 *   - snapshot()  -> {mode:'socks'|'croxy', ...}
 *   - applyConfig()（可选：CRUD 后热生效）
 *
 * socks-proxy 还没就绪时：CRUD 照常可用（只写 DB）；/check 返回 503 ERR_NOT_READY，
 * 并在 message 里注明原因，绝不假装检查成功。
 */

const { sendError, badRequest, notFound, wrap, bodyOf, idParam, toBoolOrNull } = require('./helpers');

const HOST_RE = /^[A-Za-z0-9._:[\]-]{1,255}$/;
const LABEL_MAX = 64;

function validateNode(body, { partial = false } = {}) {
  const out = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has('label')) {
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (!label) return { ok: false, error: '节点名称不能为空' };
    if (label.length > LABEL_MAX) return { ok: false, error: `节点名称最长 ${LABEL_MAX} 个字符` };
    out.label = label;
  }
  if (!partial || has('host')) {
    const host = typeof body.host === 'string' ? body.host.trim() : '';
    if (!host) return { ok: false, error: '主机不能为空' };
    if (!HOST_RE.test(host)) return { ok: false, error: '主机格式不正确（不要带 scheme 或路径）' };
    out.host = host;
  }
  if (!partial || has('port')) {
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, error: '端口需为 1-65535 的整数' };
    }
    out.port = port;
  }
  if (!partial || has('type')) {
    const type = body.type === undefined ? 'socks5' : String(body.type).toLowerCase();
    if (!['socks5', 'socks4', 'http'].includes(type)) {
      return { ok: false, error: '类型只能是 socks5 / socks4 / http' };
    }
    out.type = type;
  }
  if (has('username')) {
    if (body.username !== null && typeof body.username !== 'string') {
      return { ok: false, error: 'username 需为字符串' };
    }
    out.username = body.username;
  }
  if (has('password')) {
    if (body.password !== null && typeof body.password !== 'string') {
      return { ok: false, error: 'password 需为字符串' };
    }
    out.password = body.password;
  }
  if (has('weight')) {
    const weight = Number(body.weight);
    if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
      return { ok: false, error: '权重需为 1-100 的整数' };
    }
    out.weight = weight;
  }
  if (has('enabled')) {
    const enabled = toBoolOrNull(body.enabled);
    if (enabled === null) return { ok: false, error: 'enabled 需为布尔值' };
    out.enabled = enabled;
  }
  return { ok: true, value: out };
}

/** 解析 services.proxy 的探测方法（容忍不同的命名）。 */
function proxyChecker(services) {
  const proxy = services && services.proxy;
  if (!proxy) return null;
  const check = proxy.check || proxy.checkNode || proxy.healthCheck;
  if (typeof check !== 'function') return null;
  return check.bind(proxy);
}

function createProxiesRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo, services } = ctx;

  function mode() {
    try {
      const proxy = services && services.proxy;
      if (proxy && typeof proxy.snapshot === 'function') {
        const snap = proxy.snapshot();
        if (snap && (snap.mode === 'socks' || snap.mode === 'croxy')) return snap.mode;
      }
    } catch (error) {
      // 回退默认
    }
    return 'croxy';
  }

  function notifyChange() {
    try {
      const proxy = services && services.proxy;
      if (proxy && typeof proxy.applyConfig === 'function') proxy.applyConfig();
    } catch (error) {
      // 热生效失败不影响 DB 结果
    }
  }

  router.get(
    '/proxies',
    wrap((req, res) => {
      res.json({ items: repo.proxies.list(), mode: mode() });
    }),
  );

  router.post(
    '/proxies',
    wrap((req, res) => {
      const checked = validateNode(bodyOf(req), { partial: false });
      if (!checked.ok) return badRequest(res, checked.error);
      const item = repo.proxies.create(checked.value);
      notifyChange();
      return res.status(201).json({ item });
    }),
  );

  router.patch(
    '/proxies/:id',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      if (!repo.proxies.get(id)) return notFound(res, '代理节点不存在');
      const checked = validateNode(bodyOf(req), { partial: true });
      if (!checked.ok) return badRequest(res, checked.error);
      const item = repo.proxies.update(id, checked.value);
      notifyChange();
      return res.json({ item });
    }),
  );

  router.delete(
    '/proxies/:id',
    wrap((req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      if (!repo.proxies.remove(id)) return notFound(res, '代理节点不存在');
      notifyChange();
      return res.json({ ok: true });
    }),
  );

  router.post(
    '/proxies/check-all',
    wrap(async (req, res) => {
      const check = proxyChecker(services);
      if (!check) {
        return sendError(res, 503, 'ERR_NOT_READY', '代理探测服务未就绪（src/proxy 未提供 check）');
      }
      const nodes = repo.proxies.listRaw({ enabledOnly: false });
      for (const node of nodes) {
        try {
          const result = (await check(node.id)) || {};
          repo.proxies.setHealth(node.id, {
            ok: Boolean(result.ok),
            latency_ms: result.latency_ms === undefined ? null : result.latency_ms,
            error: result.error || (result.ok ? null : 'probe failed'),
          });
        } catch (error) {
          repo.proxies.setHealth(node.id, { ok: false, error: error.message });
        }
      }
      notifyChange();
      return res.json({ items: repo.proxies.list(), mode: mode() });
    }),
  );

  router.post(
    '/proxies/:id/check',
    wrap(async (req, res) => {
      const id = idParam(req.params.id);
      if (!id) return badRequest(res, 'id 不合法');
      if (!repo.proxies.get(id)) return notFound(res, '代理节点不存在');
      const check = proxyChecker(services);
      if (!check) {
        return sendError(res, 503, 'ERR_NOT_READY', '代理探测服务未就绪（src/proxy 未提供 check）');
      }
      let result;
      try {
        result = (await check(id)) || {};
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      repo.proxies.setHealth(id, {
        ok: Boolean(result.ok),
        latency_ms: result.latency_ms === undefined ? null : result.latency_ms,
        error: result.error || (result.ok ? null : 'probe failed'),
      });
      return res.json({ item: repo.proxies.getPublic(id) });
    }),
  );

  return router;
}

module.exports = { createProxiesRoutes, validateNode };
