'use strict';

/**
 * 静态资源与单页应用托管。
 *
 * 站点现在有两个入口，共用同一份构建产物（`admin/dist`）：
 *   - `GET /`            → 免登录公共画廊（前端路由 `/`）
 *   - `GET /admin/...`   → 管理后台（前端路由 `/admin/...`，只认 cookie 会话）
 *
 * 约定：
 *   - `/assets/*` 长缓存 immutable（文件名带 hash）；
 *   - `/admin/api/*` 由前面挂载的 API 路由处理，**不会**被这里吞掉；
 *   - 缺失的静态资源返回 404 纯文本，而不是回退成 index.html（避免白屏难排查）；
 *   - 构建产物缺失时返回中文提示页（503），提示先构建。
 */

const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const logger = require('../observability/logger');

function placeholderPage(message, detail) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>前端未构建</title>
<style>
  :root { color-scheme: dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    background:#0A0C0F; color:#E8EEF4;
    font:14px/1.7 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
  .card { max-width:560px; padding:32px; border-radius:16px; background:#11161C;
    border:1px solid rgba(255,255,255,.08); }
  h1 { margin:0 0 12px; font-size:18px; font-weight:420; }
  p { margin:0 0 8px; color:#9AA7B4; }
  code, pre { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; color:#22D3A5; }
  pre { margin:16px 0 0; padding:12px 14px; border-radius:12px; background:rgba(255,255,255,.03);
    border:1px solid rgba(255,255,255,.07); color:#D1D5DB; overflow:auto; }
</style></head>
<body><div class="card">
<h1>${message}</h1>
<p>${detail}</p>
<pre>npm --prefix admin install
npm --prefix admin run build</pre>
<p style="margin-top:16px">构建产物应位于 <code>admin/dist/index.html</code>。Docker 镜像会在构建阶段完成这一步。</p>
</div></body></html>`;
}

function distDir() {
  return require('../config').get().adminDistDir;
}

function indexFile() {
  return path.join(distDir(), 'index.html');
}

function serveIndex(res) {
  const file = indexFile();
  if (!fs.existsSync(file)) {
    res
      .status(503)
      .set('Cache-Control', 'no-store')
      .type('html')
      .send(
        placeholderPage(
          '前端静态文件缺失',
          '服务已启动，但没有找到前端构建产物；请先构建，或改用 Docker 镜像（镜像内已构建）。',
        ),
      );
    return;
  }
  res.set('Cache-Control', 'no-cache');
  res.sendFile(file);
}

const ASSET_LIKE = /^\/assets\//i;
const FILE_LIKE = /\.(?:js|mjs|css|map|json|txt|png|jpe?g|gif|webp|svg|ico|woff2?|ttf)$/i;

/**
 * 静态资源：`/assets/*` → `admin/dist/assets/*`。
 * 挂在 SPA 之前，且对缺失资源直接 404（不 fallthrough 到 index）。
 */
function createStaticAssets() {
  const router = express.Router();
  router.use(
    '/assets',
    express.static(path.join(distDir(), 'assets'), {
      index: false,
      dotfiles: 'deny',
      redirect: false,
      fallthrough: true,
      immutable: true,
      maxAge: '365d',
      setHeaders(res) {
        res.set('Cache-Control', 'public, max-age=31536000, immutable');
      },
    }),
  );
  router.use('/assets', (req, res) => {
    res.status(404).type('text/plain; charset=utf-8').send('asset not found');
  });
  return router;
}

/**
 * 公共画廊入口：`GET /` → index.html。
 * 只处理根路径与少量静态文件；其余交给后面的路由。
 */
function createPublicSite() {
  const router = express.Router();
  router.get('/', (req, res) => serveIndex(res));
  router.get('/favicon.svg', (req, res) => {
    const file = path.join(distDir(), 'favicon.svg');
    if (fs.existsSync(file)) return res.sendFile(file);
    return res.status(404).end();
  });
  return router;
}

/**
 * 后台 SPA：`/admin/*`（排除 `/admin/api/*`）→ index.html。
 * 真正的鉴权在 `/admin/api` 层，静态页面本身公开（数据必须鉴权才能拿到）。
 */
function createAdminSpa() {
  const router = express.Router();
  router.get(/^(?!\/api\/).*/, (req, res) => {
    if (ASSET_LIKE.test(req.path) || FILE_LIKE.test(req.path)) {
      return res.status(404).type('text/plain; charset=utf-8').send('asset not found');
    }
    return serveIndex(res);
  });
  return router;
}

function logBuildHint() {
  if (!fs.existsSync(indexFile())) {
    logger.warn('[ui] static build not found; / and /admin will show a build hint', { dir: distDir() });
  }
}

module.exports = {
  createStaticAssets,
  createPublicSite,
  createAdminSpa,
  serveIndex,
  logBuildHint,
  placeholderPage,
};
