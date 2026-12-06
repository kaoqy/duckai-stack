'use strict';

/**
 * 系统端点：/health（保持旧契约）、/readyz（就绪探针）、/metrics（观测）。
 *
 * - /health：**必须鉴权**，且 `ok:true` 与旧版字段（uptime/model/queue.*）保持兼容，
 *   只允许新增字段，不允许改动/删除旧字段（老客户端依赖它）。
 * - /readyz：**公开**（docker healthcheck / 反代探针），三项检查：DB 可写、
 *   至少一个上游可用、captcha 可达。任一失败 → 503 + 具体原因。
 * - /metrics：**公开只读**，只有聚合计数，不含密钥、用户名、prompt 等敏感内容。
 */

const express = require('express');

function createSystemRouters(deps) {
  const { config, scheduler, breaker, pool, db, proxyManager = null, captchaSolver } = deps;
  const healthState = deps.healthState || { draining: false };
  /** 公开路由：/readyz（探针）、/metrics（聚合观测） */
  const publicRouter = express.Router();
  /** 受保护路由：/health（保持旧契约：鉴权后 ok:true） */
  const router = express.Router();

  let captchaCache = { at: 0, ok: false, error: null };
  let captchaProbing = null;

  async function probeCaptcha() {
    const now = Date.now();
    if (now - captchaCache.at < 5000) return captchaCache;
    if (captchaProbing) return captchaProbing;
    const url = captchaSolver || config.get().captchaSolver;
    const target = String(url || '').replace(/\/topk$/, '/health');
    captchaProbing = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      try {
        const response = await fetch(target, { signal: controller.signal, method: 'GET' });
        captchaCache = { at: Date.now(), ok: response.ok || response.status === 404, error: response.ok ? null : `HTTP ${response.status}` };
      } catch (error) {
        captchaCache = { at: Date.now(), ok: false, error: error.name === 'AbortError' ? 'timeout' : error.message };
      } finally {
        clearTimeout(timer);
        captchaProbing = null;
      }
      return captchaCache;
    })();
    return captchaProbing;
  }

  function dbWritable() {
    if (db && typeof db.healthy === 'function') return { ok: db.healthy(), detail: db.healthy() ? 'ok' : 'last write failed' };
    return { ok: true, detail: 'no db' };
  }

  function upstreamAvailable() {
    if (proxyManager && typeof proxyManager.snapshot === 'function') {
      try {
        const snapshot = proxyManager.snapshot();
        const aliveNodes = (snapshot.proxies || []).filter((item) => item && item.health && item.health.ok).length;
        const sessions = (snapshot.sessions || []).length;
        if (snapshot.mode === 'socks') {
          return { ok: aliveNodes > 0, detail: `socks mode, ${aliveNodes} alive node(s)`, count: aliveNodes };
        }
        return { ok: sessions > 0 || idleOk(snapshot), detail: `croxy mode, ${sessions} session(s)`, count: sessions };
      } catch (error) {
        return { ok: false, detail: `proxy snapshot failed: ${error.message}` };
      }
    }
    if (pool && typeof pool.info === 'object') {
      const entries = (pool.info && pool.info.entries) || [];
      const usable = entries.length;
      return { ok: usable > 0 || idleOk(pool.info), detail: `${usable} session(s)` };
    }
    return { ok: true, detail: 'no pool (direct client mode)' };
  }

  /**
   * 池还没暖起来时（进程刚启动）不应判死：只要不是"全部 sessions 都失败"。
   * 这里用 idleOk 表达"尚未就绪但可自愈"，由 readyz 的 grace 期兜底。
   */
  function idleOk() {
    return Date.now() - (deps.startedAt || Date.now()) < 60000;
  }

  router.get('/health', (req, res) => {
    const snapshot = scheduler.snapshot();
    res.json({
      // —— 旧契约字段（禁止改动） ——
      ok: true,
      uptime: process.uptime(),
      model: config.get().defaultModel,
      queue: {
        pending: snapshot.global.pending,
        active: snapshot.global.active,
        waiting: snapshot.global.pending,
        max: snapshot.global.max,
        concurrency: config.value('chat.maxConcurrency'),
      },
      // —— 新增字段（只增不改） ——
      lanes: snapshot.lanes,
      queueDepth: snapshot.queueDepth,
      dropped: snapshot.dropped,
      timeouts: snapshot.timeouts,
      breaker: breaker.snapshot(),
      worker: { pid: process.pid, workers: config.get().workers || 1 },
    });
  });

  publicRouter.get('/readyz', async (req, res) => {
    const checks = {};
    const db = dbWritable();
    checks.db = db;
    const upstream = upstreamAvailable();
    checks.upstream = upstream;
    // 是否把 captcha / 上游计入就绪判定：后台配置中心可改（默认都检查）。
    const requireCaptcha =
      process.env.READY_REQUIRE_CAPTCHA === '0' ? false : config.value('captcha.requireForReady') !== false;
    const requireUpstream =
      process.env.READY_REQUIRE_UPSTREAM === '0' ? false : config.value('upstream.requireForReady') !== false;
    if (requireCaptcha) {
      const captcha = await probeCaptcha();
      checks.captcha = { ok: captcha.ok, detail: captcha.error || 'ok' };
    } else {
      checks.captcha = { ok: true, detail: 'skipped by READY_REQUIRE_CAPTCHA=0' };
    }
    if (!requireUpstream && !checks.upstream.ok) {
      checks.upstream = { ...checks.upstream, ok: true, detail: `${checks.upstream.detail} (relaxed by READY_REQUIRE_UPSTREAM=0)` };
    }
    const ready = checks.db.ok && checks.upstream.ok && checks.captcha.ok;
    const ready2 = ready && !healthState.draining;
    const payload = {
      ok: ready2,
      status: ready2 ? 'ready' : 'not_ready',
      draining: !!healthState.draining,
      checks,
      uptime: process.uptime(),
      ts: Date.now(),
    };
    res.status(ready2 ? 200 : 503).json(payload);
  });

  publicRouter.get('/metrics', (req, res) => {
    const { metrics } = require('../observability/metrics');
    const format = String(req.query.format || '').toLowerCase();
    const wantsProm = format === 'prom' || format === 'prometheus' || req.get('accept') === 'text/plain';
    if (wantsProm) {
      res.set('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
      return res.send(metrics.prometheus());
    }
    const snapshot = scheduler.snapshot();
    const mem = process.memoryUsage();
    res.json({
      ts: Date.now(),
      uptimeMs: Date.now() - (deps.startedAt || Date.now()),
      process: {
        pid: process.pid,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        heapTotalBytes: mem.heapTotal,
        externalBytes: mem.external,
      },
      queue: snapshot,
      breaker: breaker.snapshot(),
      pool: pool && pool.info ? { entries: (pool.info.entries || []).length } : null,
      proxies: proxyManager && proxyManager.snapshot ? safeProxySnapshot(proxyManager) : null,
      metrics: metrics.snapshot(),
    });
  });

  function safeProxySnapshot(manager) {
    try {
      const snapshot = manager.snapshot();
      return {
        mode: snapshot.mode,
        total: (snapshot.proxies || []).length,
        alive: (snapshot.proxies || []).filter((item) => item && item.health && item.health.ok).length,
      };
    } catch (error) {
      return null;
    }
  }

  publicRouter.__probeCaptcha = probeCaptcha;
  router.__probeCaptcha = probeCaptcha;
  return { publicRouter, protectedRouter: router };
}

module.exports = { createSystemRouters };
