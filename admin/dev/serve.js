#!/usr/bin/env node
'use strict';

/**
 * 开发期静态服务器：托管 admin/dist，并把 /admin/api/* 反向代理到 mock 或真实后端。
 * 仅本地联调使用，不参与生产构建。
 *
 *   node dev/serve.js                       # 默认 8899，代理到 mock（8788）
 *   ADMIN_API=http://127.0.0.1:8901 PORT=8899 node dev/serve.js   # 代理到真实后端
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const DIST = path.resolve(__dirname, '..', 'dist');
const portArgIndex = process.argv.indexOf('--port');
const PORT = Number(process.env.PORT || (portArgIndex > -1 ? process.argv[portArgIndex + 1] : 8899));
const TARGET = new URL(process.env.ADMIN_API || 'http://127.0.0.1:8788');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

function sendFile(res, file, cacheControl) {
  fs.readFile(file, (error, buffer) => {
    if (error) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'cache-control': cacheControl,
      'content-length': buffer.length,
    });
    res.end(buffer);
  });
}

function sendIndex(res) {
  sendFile(res, path.join(DIST, 'index.html'), 'no-store');
}

function proxy(req, res) {
  const headers = { ...req.headers, host: TARGET.host };
  const upstream = http.request(
    {
      hostname: TARGET.hostname,
      port: TARGET.port,
      path: req.url,
      method: req.method,
      headers,
    },
    (response) => {
      res.writeHead(response.statusCode || 502, response.headers);
      response.pipe(res);
    },
  );
  upstream.on('error', () => {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: {
          message: `开发代理无法连接 ${TARGET.href}，请先启动 mock 或真实后端`,
          code: 'ERR_DEV_PROXY',
        },
      }),
    );
  });
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  const pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/admin/api/')) {
    proxy(req, res);
    return;
  }

  if (pathname === '/preview' || pathname === '/preview/') {
    sendFile(res, path.join(__dirname, 'preview.html'), 'no-store');
    return;
  }

  if (pathname === '/admin' || pathname === '/admin/') {
    sendIndex(res);
    return;
  }

  if (pathname.startsWith('/admin/assets/')) {
    const relative = pathname.slice('/admin/assets/'.length);
    const assetsDir = path.join(DIST, 'assets');
    const file = path.normalize(path.join(assetsDir, relative));
    if (!file.startsWith(assetsDir)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('403 Forbidden');
      return;
    }
    sendFile(res, file, 'public, max-age=31536000, immutable');
    return;
  }

  if (pathname.startsWith('/admin/')) {
    // SPA 回退
    sendIndex(res);
    return;
  }

  if (pathname === '/') {
    res.writeHead(302, { location: '/admin/' });
    res.end();
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
});

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`[dev-serve] http://127.0.0.1:${PORT}/admin  → api ${TARGET.href}`);
});
