'use strict';

/**
 * 系统页 / 一键自检 / 内置兼容密钥 / 首次使用引导（对应"所有配置都在后台"）。
 *
 * 设计原则：
 *  - 这里只读环境与运行态，不做任何破坏性操作（自检写的是会被删掉的临时行）；
 *  - 所有耗时探测都有超时上限（默认 2s），不会拖住后台页面；
 *  - 内置兼容密钥默认只给掩码，reveal 需要显式 POST 且写审计日志。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { sendError, wrap, bodyOf } = require('./helpers');

/* ------------------------------- 小工具 ------------------------------- */

function statSafe(target) {
  try {
    return fs.statSync(target);
  } catch (error) {
    return null;
  }
}

function dirSummary(dir, maxFiles = 5000) {
  const summary = { files: 0, bytes: 0, truncated: false };
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return summary;
  }
  for (const entry of entries) {
    if (summary.files >= maxFiles) {
      summary.truncated = true;
      break;
    }
    if (!entry.isFile()) continue;
    const info = statSafe(path.join(dir, entry.name));
    if (!info) continue;
    summary.files += 1;
    summary.bytes += info.size;
  }
  return summary;
}

function writable(dir) {
  const probe = path.join(dir, `.write-probe-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (error) {
    try {
      fs.unlinkSync(probe);
    } catch (unlinkError) {
      /* ignore */
    }
    return false;
  }
}

async function probeUrl(url, timeoutMs = 2000) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: 'GET', signal: controller.signal });
    return {
      ok: response.ok || response.status === 404, // 404 也说明"服务可达"
      status: response.status,
      latencyMs: Date.now() - started,
      error: response.ok ? null : `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      error: error.name === 'AbortError' ? `timeout ${timeoutMs}ms` : error.message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function maskKey(key) {
  const text = String(key || '');
  if (text.length <= 10) return text ? `${text.slice(0, 2)}…` : '';
  return `${text.slice(0, 6)}…${text.slice(-4)}`;
}

function captchaProbeUrl(solverUrl) {
  const text = String(solverUrl || '');
  if (!text) return '';
  return text.replace(/\/topk$/, '/health');
}

/* ------------------------------- 路由 ------------------------------- */

function createSystemRoutes(ctx) {
  const express = require('express');
  const router = express.Router();
  const { repo, db, config, services } = ctx;
  const legacy = (services && services.legacyKey) || null;
  const startedAt = (services && services.startedAt) || Date.now();

  function upstreamSummary() {
    const proxy = services && services.proxy;
    if (proxy && typeof proxy.snapshot === 'function') {
      try {
        const snapshot = proxy.snapshot();
        const proxies = snapshot.proxies || [];
        return {
          mode: snapshot.mode || 'unknown',
          proxies: {
            total: proxies.length,
            alive: proxies.filter((item) => item && item.health && item.health.ok).length,
          },
          defaultModel: config.value('upstream.defaultModel'),
        };
      } catch (error) {
        return { mode: 'error', proxies: { total: 0, alive: 0 }, defaultModel: config.value('upstream.defaultModel') };
      }
    }
    const pool = services && services.pool;
    const entries = (pool && pool.info && pool.info.entries) || [];
    return {
      mode: pool ? 'croxy' : 'direct',
      proxies: { total: 0, alive: 0 },
      sessions: entries.length,
      defaultModel: config.value('upstream.defaultModel'),
    };
  }

  async function buildSystem() {
    const cfg = config.get();
    const dbInfo = statSafe(cfg.dbFile);
    const walInfo = statSafe(`${cfg.dbFile}-wal`);
    let migrations = 0;
    try {
      const row = db.get('SELECT COUNT(*) AS c FROM schema_migrations');
      migrations = Number(row && (row.c ?? row['COUNT(*)']) || 0);
    } catch (error) {
      migrations = 0;
    }
    const captcha = await probeUrl(captchaProbeUrl(cfg.captchaSolver), 1500);
    return {
      version: ctx.version || '0.0.0',
      nodeVersion: process.version,
      platform: `${process.platform} ${process.arch}`,
      pid: process.pid,
      workers: cfg.workers || 1,
      uptimeMs: Date.now() - startedAt,
      startedAt,
      env: cfg.env,
      paths: {
        dataDir: cfg.dataDir,
        dbFile: cfg.dbFile,
        outputDir: cfg.outputDir,
        adminDist: cfg.adminDistDir,
      },
      db: {
        sizeBytes: dbInfo ? dbInfo.size : 0,
        walBytes: walInfo ? walInfo.size : 0,
        writable: writable(cfg.dataDir),
        migrations,
      },
      output: {
        ...dirSummary(cfg.outputDir),
        retention: {
          days: Number(config.value('image.retentionDays')) || 0,
          maxFiles: Number(config.value('image.retentionMaxFiles')) || 0,
          sweepMs: Number(config.value('image.retentionSweepMs')) || 0,
          publicUrls: config.get().imagePublicUrls !== false,
        },
      },
      memory: (() => {
        const mem = process.memoryUsage();
        return { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal };
      })(),
      upstream: upstreamSummary(),
      captcha: {
        url: cfg.captchaSolver,
        probeUrl: captchaProbeUrl(cfg.captchaSolver),
        ok: captcha.ok,
        latencyMs: captcha.latencyMs,
        error: captcha.error,
      },
      keys: {
        total: (() => {
          try {
            return (repo.keys.list() || []).length;
          } catch (error) {
            return 0;
          }
        })(),
        legacy: {
          present: !!(legacy && legacy.key),
          source: legacy ? legacy.source : 'none',
          preview: legacy ? maskKey(legacy.key) : '',
        },
      },
      settings: { total: config.SETTINGS.length, groups: (config.groups ? config.groups() : []).length },
    };
  }

  router.get(
    '/system',
    wrap(async (req, res) => {
      res.json(await buildSystem());
    }),
  );

  /** 一键自检：真写库、真探活、真写文件，逐项返回耗时与失败原因。 */
  router.post(
    '/system/selfcheck',
    wrap(async (req, res) => {
      const cfg = config.get();
      const checks = [];

      // 1) 数据库可写（写入临时 setting 行 → 读回 → 删除）
      const dbStarted = Date.now();
      const probeKey = `__selfcheck__${crypto.randomBytes(4).toString('hex')}`;
      try {
        // setting 表要求 updated_at 非空
        db.run('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', [
          probeKey,
          String(Date.now()),
          Date.now(),
        ]);
        const row = db.get('SELECT value FROM setting WHERE key = ?', [probeKey]);
        db.run('DELETE FROM setting WHERE key = ?', [probeKey]);
        checks.push({
          id: 'db_write',
          label: '数据库可写',
          ok: !!row,
          detail: row ? '写入并回读成功' : '读回为空',
          ms: Date.now() - dbStarted,
        });
      } catch (error) {
        checks.push({ id: 'db_write', label: '数据库可写', ok: false, detail: error.message, ms: Date.now() - dbStarted });
      }

      // 2) 验证码服务
      const captcha = await probeUrl(captchaProbeUrl(cfg.captchaSolver), 2000);
      checks.push({
        id: 'captcha',
        label: '验证码服务可达',
        ok: captcha.ok,
        detail: captcha.ok ? `${captcha.latencyMs}ms` : `${cfg.captchaSolver} → ${captcha.error}`,
        ms: captcha.latencyMs,
        hint: captcha.ok ? null : '检查「验证码服务」配置项；Docker 部署时该服务在容器内 127.0.0.1:9977',
      });

      // 3) 上游可用
      const upstreamStarted = Date.now();
      const upstream = upstreamSummary();
      const upstreamOk = upstream.mode === 'socks' ? upstream.proxies.alive > 0 : (upstream.sessions || 0) > 0;
      checks.push({
        id: 'upstream',
        label: '上游可用',
        ok: upstreamOk,
        detail:
          upstream.mode === 'socks'
            ? `socks：${upstream.proxies.alive}/${upstream.proxies.total} 节点存活`
            : `${upstream.mode}：${upstream.sessions || 0} 个会话`,
        ms: Date.now() - upstreamStarted,
        hint: upstreamOk ? null : upstream.mode === 'socks' ? '到「代理池」新增节点并点重测' : '等待会话预热或检查 croxy 配置',
      });

      // 4) 图片目录可写
      const outputStarted = Date.now();
      const outputOk = writable(cfg.outputDir);
      checks.push({
        id: 'output_dir',
        label: '图片目录可写',
        ok: outputOk,
        detail: cfg.outputDir,
        ms: Date.now() - outputStarted,
        hint: outputOk ? null : '检查卷挂载与运行用户权限（镜像内是 node:node uid 1000）',
      });

      // 5) 后台静态资源
      const bundleOk = fs.existsSync(path.join(cfg.adminDistDir, 'index.html'));
      checks.push({
        id: 'admin_bundle',
        label: '后台静态资源完整',
        ok: bundleOk,
        detail: bundleOk ? 'admin/dist/index.html 存在' : `${cfg.adminDistDir} 缺少 index.html`,
        ms: 0,
        hint: bundleOk ? null : '运行 npm --prefix admin run build（Docker 镜像内已构建）',
      });

      const ok = checks.every((item) => item.ok);
      res.json({ ok, checkedAt: Date.now(), checks });
    }),
  );

  /** 手动触发一轮图片留存清理（后台「系统」页用）。 */
  router.post(
    '/system/retention/sweep',
    wrap(async (req, res) => {
      const retention = services && services.retention;
      if (!retention || typeof retention.runOnce !== 'function') {
        return sendError(res, 503, 'ERR_NOT_READY', '清理任务未启用');
      }
      const summary = await retention.runOnce();
      res.json({ ok: !summary.error, summary });
    }),
  );

  /** 模型清单（后台用 /models 需要 API Key，这里给 cookie 会话一个出口）。 */
  router.get(
    '/models',
    wrap((req, res) => {
      const { MODELS } = require('../../models');
      const items = MODELS.map((model) => ({
        id: model.id,
        name: model.name,
        kind: model.kind || 'chat',
        provider: model.provider,
        imageGeneration: !!model.imageGeneration,
        webSearch: !!model.webSearch,
        reasoningEfforts: model.reasoningEfforts || [],
        ...(model.kind === 'image'
          ? {
              sizes: model.sizes || null,
              aspectRatios: model.aspectRatios || null,
              maxImages: model.maxImages || 1,
              supportsEdits: !!model.supportsEdits,
              description: model.description || null,
              endpoints: ['/v1/images/generations', '/v1/images/edits', '/v1/chat/completions'],
            }
          : {}),
      }));
      res.json({ items, default: config.value('upstream.defaultModel') });
    }),
  );

  /* ---------------------- 内置兼容密钥（旧版 API_KEY） ---------------------- */

  router.get(
    '/keys/legacy',
    wrap((req, res) => {
      res.json({
        present: !!(legacy && legacy.key),
        source: legacy ? legacy.source : 'none',
        preview: legacy ? maskKey(legacy.key) : '',
        note: '内置兼容密钥用于迁移旧调用方；新调用方建议在「密钥」页创建独立密钥。',
      });
    }),
  );

  router.post(
    '/keys/legacy/reveal',
    wrap((req, res) => {
      if (!legacy || !legacy.key) return sendError(res, 404, 'ERR_NOT_FOUND', '没有内置密钥');
      // 审计：谁在什么时候查看了内置密钥（不记录密钥本身）
      try {
        ctx.logger &&
          ctx.logger.info &&
          ctx.logger.info('[admin] legacy api key revealed', {
            ip: req.ip,
            ua: String(req.get('user-agent') || '').slice(0, 120),
          });
      } catch (error) {
        /* ignore */
      }
      res.json({ key: legacy.key, preview: maskKey(legacy.key) });
    }),
  );

  /* ------------------------------ 首次引导 ------------------------------ */

  router.get(
    '/onboarding',
    wrap(async (req, res) => {
      const cfg = config.get();
      let adminDone = false;
      try {
        adminDone = repo.admins.count() > 0;
      } catch (error) {
        adminDone = false;
      }
      let keyCount = 0;
      try {
        keyCount = (repo.keys.list() || []).length;
      } catch (error) {
        keyCount = 0;
      }
      let requestCount = 0;
      try {
        const row = db.get('SELECT COUNT(*) AS c FROM request_log');
        requestCount = Number((row && (row.c ?? row['COUNT(*)'])) || 0);
      } catch (error) {
        requestCount = 0;
      }
      const upstream = upstreamSummary();
      const upstreamOk = upstream.mode === 'socks' ? upstream.proxies.alive > 0 : (upstream.sessions || 0) > 0;
      const base = `http://127.0.0.1:${cfg.port}`;
      const items = [
        {
          id: 'setup',
          label: '创建管理员账号',
          desc: '后台的唯一登录凭证，密码用 scrypt 加盐哈希存储',
          done: adminDone,
          href: '/admin/setup',
        },
        {
          id: 'captcha',
          label: '让验证码服务就绪',
          desc: 'Docker 镜像内置 ONNX 求解器；裸机部署需要 python 依赖',
          done: (await probeUrl(captchaProbeUrl(cfg.captchaSolver), 1200)).ok,
          href: '/admin/system',
        },
        {
          id: 'upstream',
          label: '配置上游出口',
          desc: '优先用 socks 节点（代理池）；没有节点时自动回退 croxy 网页会话',
          done: upstreamOk,
          href: '/admin/proxies',
        },
        {
          id: 'first_key',
          label: '创建第一个 API 密钥',
          desc: '明文只显示一次；可设置每日配额与过期时间',
          done: keyCount > 0,
          href: '/admin/keys',
        },
        {
          id: 'curl',
          label: '跑通第一条请求',
          desc: '拿密钥调用 OpenAI 兼容接口',
          done: requestCount > 0,
          href: '/admin/logs',
          snippet: [
            `curl -s ${base}/v1/chat/completions \\`,
            '  -H "Authorization: Bearer <YOUR_KEY>" \\',
            '  -H "Content-Type: application/json" \\',
            `  -d '{"model":"${cfg.defaultModel}","messages":[{"role":"user","content":"你好"}]}'`,
          ].join('\n'),
        },
      ];
      res.json({ done: items.every((item) => item.done), items });
    }),
  );

  return router;
}

module.exports = { createSystemRoutes, maskKey, probeUrl, dirSummary };
