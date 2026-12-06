'use strict';

/**
 * 管理后台静态托管（需求 §3、§4.1）。
 *
 * - `/admin`、`/admin/<任意前端路由>` → 返回 admin/dist/index.html（SPA 回退）。
 * - `/admin/assets/*` → 带 hash 的静态资源，长缓存 + immutable。
 * - `/admin/api/*` 不在这里处理（由 data-auth 的 router 先挂载）。
 * - 构建产物不存在时返回中文提示页（503），而不是让人对着 404 猜。
 *
 * 安全：静态资源只读，禁止 dotfiles，且限制在 dist 目录内。
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const logger = require('../observability/logger');

function placeholderPage(message, detail) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>管理后台未构建</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    background:#0B0F14; color:#E5E7EB;
    font:14px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; }
  .card { max-width:560px; padding:32px; border-radius:16px; background:#111820;
    border:1px solid rgba(255,255,255,.06); box-shadow:0 20px 60px rgba(0,0,0,.45); }
  h1 { margin:0 0 12px; font-size:18px; font-weight:600; }
  p { margin:0 0 8px; color:#9CA3AF; }
  code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; color:#22D3A5;
    background:rgba(34,211,165,.08); padding:2px 6px; border-radius:6px; }
  pre { margin:16px 0 0; padding:12px 14px; border-radius:12px; background:rgba(255,255,255,.03);
    border:1px solid rgba(255,255,255,.06); overflow:auto; color:#D1D5DB; }
</style></head>
<body><div class="card">
<h1>${message}</h1>
<p>${detail}</p>
<pre>npm --prefix admin install
npm --prefix admin run build</pre>
<p style="margin-top:16px">构建产物应位于 <code>admin/dist/index.html</code>。Docker 镜像会在构建阶段自动完成这一步。</p>
</div></body></html>`;
}

function createAdminStatic() {
  const router = express.Router();

  function distDir() {
    return require('../config').get().adminDistDir;
  }

  function indexPath() {
    return path.join(distDir(), 'index.html');
  }

  function serveIndex(res) {
    const file = indexPath();
    if (!fs.existsSync(file)) {
      res
        .status(503)
        .set('Cache-Control', 'no-store')
        .type('html')
        .send(
          placeholderPage(
            '管理后台静态文件缺失',
            '当前服务已启动，但没有找到前端构建产物；请先构建，或改用 Docker 镜像（镜像内已构建）。',
          ),
        );
      return;
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(file);
  }

  // 静态资源（带 hash，可长缓存）
  router.use(
    '/assets',
    express.static(path.join(distDir(), 'assets'), {
      index: false,
      dotfiles: 'deny',
      fallthrough: true,
      // 关闭"目录补斜杠"的 301：/admin 要直接出页面，不要跳 /admin/
      redirect: false,
      immutable: true,
      maxAge: '365d',
      setHeaders(res) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );

  // 其余静态文件（favicon、robots 等，可能存在也可能不存在）
  router.use(
    '/',
    express.static(distDir(), {
      index: false,
      dotfiles: 'deny',
      fallthrough: true,
      redirect: false,
      maxAge: '1h',
    }),
  );

  // SPA 回退：所有非 /admin/api 的 GET 返回 index.html，
  // 但"看起来像静态资源"的路径必须 404 —— 否则浏览器会把 HTML 当 JS 解析，
  // 页面白屏且很难排查（这正是集成时踩到的坑）。
  const ASSET_LIKE = /^\/assets\//i;
  const FILE_LIKE = /\.(?:js|mjs|css|map|json|txt|png|jpe?g|gif|webp|svg|ico|woff2?|ttf)$/i;
  router.get(/^(?!\/api\/).*/, (req, res) => {
    if (ASSET_LIKE.test(req.path) || FILE_LIKE.test(req.path)) {
      res.status(404).type('text/plain; charset=utf-8').send('asset not found');
      return;
    }
    serveIndex(res);
  });

  router.use((req, res) => {
    res.status(404).json({ error: { message: 'not found', code: 'ERR_NOT_FOUND' } });
  });

  // 启动时提示一次，方便排查"后台打不开"
  const dir = distDir();
  if (!fs.existsSync(path.join(dir, 'index.html'))) {
    logger.warn('[admin] static build not found; /admin will show a build hint', { dir });
  }

  return router;
}

module.exports = { createAdminStatic, placeholderPage };
