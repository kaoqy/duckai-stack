'use strict';

/**
 * /admin/api/* HTTP 契约验收（契约 §5 / §6，提示词 §4.1-§4.4）。
 *
 *   node --test test/admin-api.test.js
 *
 * 只挂载本项目自己的 router（与 lead 在 server.js 里的组装方式一致），用 fetch 走完整 HTTP：
 * setup → login（拿 cookie）→ 建 key → 用 key 打假的受保护路由 → 禁用后 401 →
 * 无 cookie 访问 stats 401 → 画廊路径穿越防护 → 代理/设置/日志/改密码。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const express = require('express');
const { openDatabase, closeDatabase, db } = require('../duck-main/src/db');
const repo = require('../duck-main/src/db/repo');
const { createAdminApiRouter } = require('../duck-main/src/routes/admin-api');
const { createApiKeyAuth } = require('../duck-main/src/auth/api-key');
const { createRequireAdmin } = require('../duck-main/src/auth/admin-session');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-admin-test-'));
const dbFile = path.join(tmpDir, 'admin.db');
const outputDir = path.join(tmpDir, 'output');
fs.mkdirSync(outputDir, { recursive: true });

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeConfig() {
  const settings = [
    {
      key: 'queue.maxGlobal',
      type: 'int',
      values: undefined,
      value: 200,
      default: 200,
      min: 1,
      max: 1000,
      unit: '个',
      label: '全局排队上限',
      danger: false,
      restart: false,
      live: '即时生效',
      env: 'QUEUE_MAX_GLOBAL',
      source: 'default',
    },
  ];
  return {
    SETTINGS: settings,
    value(key) {
      const item = settings.find((entry) => entry.key === key);
      return item ? item.value : undefined;
    },
    get() {
      return { cookieSecure: false };
    },
    describe() {
      return settings.map((item) => ({ ...item }));
    },
    set(key, raw) {
      const item = settings.find((entry) => entry.key === key);
      if (!item) return { ok: false, error: `unknown setting: ${key}` };
      const numeric = Number(String(raw).trim());
      if (!Number.isFinite(numeric)) return { ok: false, error: `${item.label} 需要整数` };
      if (numeric < item.min) return { ok: false, error: `${item.label} 不能小于 ${item.min}` };
      if (numeric > item.max) return { ok: false, error: `${item.label} 不能大于 ${item.max}` };
      item.value = numeric;
      return { ok: true, value: numeric };
    },
  };
}

const config = makeConfig();

const scheduler = {
  snapshot() {
    return {
      lanes: {
        chat: { active: 2, waiting: 1, max: 8 },
        image: { active: 0, waiting: 0, max: 4 },
      },
      global: { active: 2, pending: 1, max: 200 },
      queueDepth: 1,
    };
  },
};

const logEntries = [
  { id: 1, ts: Date.now() - 1000, level: 'info', msg: 'hello', fields: { a: 1 } },
  { id: 2, ts: Date.now(), level: 'error', msg: 'boom', fields: null },
];

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  query({ level, limit, since } = {}) {
    let items = logEntries;
    if (level) items = items.filter((entry) => entry.level === level);
    if (since) items = items.filter((entry) => entry.ts >= since);
    return items.slice(-(limit || 200));
  },
};

// 代理服务是别人实现的，测试里先给空对象（模拟"还没就绪"），后面再注入
const services = { scheduler, logger, proxy: {} };

let server;
let baseUrl;
let cookieA = null;
let cookieB = null;
let createdKey = null;

function cookieOf(setCookies) {
  const list = Array.isArray(setCookies) ? setCookies : [];
  for (const entry of list) {
    const first = String(entry).split(';')[0];
    if (first.startsWith('ds_admin=')) return first;
  }
  return null;
}

async function api(method, urlPath, options = {}) {
  const { body, rawBody, cookie, headers = {} } = options;
  const requestHeaders = { ...headers };
  const init = { method, headers: requestHeaders };
  if (rawBody !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = rawBody;
  } else if (body !== undefined) {
    requestHeaders['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  if (cookie) requestHeaders.cookie = cookie;
  const res = await fetch(baseUrl + urlPath, init);
  const buffer = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    json = null;
  }
  return {
    status: res.status,
    json,
    buffer,
    text: buffer.toString('utf8'),
    headers: res.headers,
    setCookies: res.headers.getSetCookie(),
  };
}

test.before(async () => {
  openDatabase({ file: dbFile, flushMs: 200, flushRows: 50 });

  const app = express();
  const requireAdmin = createRequireAdmin({ repo, config });
  const requireApiKey = createApiKeyAuth({
    repo,
    config,
    logger,
    legacyKey: 'sk-legacy-for-admin-test',
  });

  app.use(
    '/admin/api',
    createAdminApiRouter({
      db,
      repo,
      config,
      logger,
      services,
      outputDir,
      version: '9.9.9-test',
      auth: { requireAdmin },
    }),
  );

  // 假的受保护业务路由：模拟 /v1/*（只能被 API Key 访问）
  app.use('/v1', requireApiKey, (req, res) => {
    res.json({ ok: true, keyId: req.apiKey.id, legacy: req.apiKey.legacy });
  });

  server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    closeDatabase();
  } catch (error) {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* ------------------------------- 初始化 / 登录 ------------------------------ */

test('bootstrap：未初始化时 needsSetup=true、authed=false，带版本号', async () => {
  const res = await api('GET', '/admin/api/bootstrap');
  assert.equal(res.status, 200);
  assert.equal(res.json.needsSetup, true);
  assert.equal(res.json.authed, false);
  assert.equal(res.json.version, '9.9.9-test');
  assert.equal(res.headers.get('cache-control').includes('no-store'), true);
});

test('setup：弱密码/坏用户名 400，成功后 201 并下发 cookie', async () => {
  let res = await api('POST', '/admin/api/setup', { body: { username: 'a', password: 'Str0ng-Pass' } });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'ERR_BAD_REQUEST');

  res = await api('POST', '/admin/api/setup', { body: { username: 'admin', password: 'short' } });
  assert.equal(res.status, 400);

  res = await api('POST', '/admin/api/setup', { body: { username: 'admin', password: 'Password123' } });
  assert.equal(res.status, 400, '弱口令必须被拒');

  res = await api('POST', '/admin/api/setup', { body: { username: 'admin', password: 'Duckai-2026' } });
  assert.equal(res.status, 201);
  assert.deepEqual(res.json, { ok: true });
  const cookieHeader = res.setCookies.join('\n');
  assert.match(cookieHeader, /ds_admin=/);
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /SameSite=Lax/);
  cookieA = cookieOf(res.setCookies);
  assert.ok(cookieA);
});

test('bootstrap：初始化后 needsSetup=false，cookie 让 authed=true', async () => {
  const anonymous = await api('GET', '/admin/api/bootstrap');
  assert.equal(anonymous.json.needsSetup, false);
  assert.equal(anonymous.json.authed, false);

  const authed = await api('GET', '/admin/api/bootstrap', { cookie: cookieA });
  assert.equal(authed.json.needsSetup, false);
  assert.equal(authed.json.authed, true);
});

test('setup 只能成功一次：第二次 403 ERR_SETUP_DONE 且不泄露信息', async () => {
  const res = await api('POST', '/admin/api/setup', {
    body: { username: 'hacker', password: 'Duckai-2027' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.json.error.code, 'ERR_SETUP_DONE');
  assert.ok(!res.text.includes('admin'), '响应里不能出现已存在的用户名');
  assert.equal(repo.admins.count(), 1);
});

test('login：错误密码 401 且返回 attemptsLeft，正确密码 200 + 新 cookie', async () => {
  let res = await api('POST', '/admin/api/login', { body: { username: 'admin', password: 'wrong-pass-1' } });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'ERR_UNAUTHORIZED');
  assert.equal(res.json.attemptsLeft, 4);

  res = await api('POST', '/admin/api/login', { body: { username: 'admin', password: 'wrong-pass-2' } });
  assert.equal(res.status, 401);
  assert.equal(res.json.attemptsLeft, 3);

  res = await api('POST', '/admin/api/login', { body: { username: 'nobody', password: 'whatever-123' } });
  assert.equal(res.status, 401);
  assert.equal(res.json.attemptsLeft, 2, '不存在的用户同样计数（不泄露用户是否存在）');

  res = await api('POST', '/admin/api/login', { body: { username: 'admin', password: 'Duckai-2026' } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { username: 'admin' });
  cookieB = cookieOf(res.setCookies);
  assert.ok(cookieB);
  assert.match(res.setCookies.join('\n'), /HttpOnly/);
});

test('me：cookie 返回用户名与创建时间；只有 API Key 时 401', async () => {
  let res = await api('GET', '/admin/api/me', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.json.username, 'admin');
  assert.ok(Number.isFinite(res.json.created_at));

  res = await api('GET', '/admin/api/me', { headers: { 'x-api-key': 'sk-legacy-for-admin-test' } });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'ERR_UNAUTHORIZED');
});

/* -------------------------------- 鉴权边界 -------------------------------- */

test('无 cookie 访问 stats / keys / images 一律 401 ERR_UNAUTHORIZED', async () => {
  for (const url of ['/admin/api/stats', '/admin/api/keys', '/admin/api/images', '/admin/api/proxies']) {
    const res = await api('GET', url);
    assert.equal(res.status, 401, url);
    assert.equal(res.json.error.code, 'ERR_UNAUTHORIZED', url);
  }
  const withKey = await api('GET', '/admin/api/stats', {
    headers: { authorization: 'Bearer sk-legacy-for-admin-test' },
  });
  assert.equal(withKey.status, 401, 'API Key 不能当后台凭证');
});

test('后台 cookie 也不能访问 /v1/*（两套凭证严禁混用）', async () => {
  const res = await api('GET', '/v1/models', { cookie: cookieA });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'ERR_UNAUTHORIZED');
});

/* --------------------------------- 密钥管理 -------------------------------- */

test('keys：新建返回一次性明文，列表只给掩码', async () => {
  const created = await api('POST', '/admin/api/keys', {
    cookie: cookieA,
    body: { name: '集成测试 key', quota_daily: 1000 },
  });
  assert.equal(created.status, 201);
  assert.match(created.json.key, /^sk-[0-9a-f]{48}$/);
  assert.equal(created.json.item.name, '集成测试 key');
  assert.equal(created.json.item.quota_daily, 1000);
  assert.ok(!created.json.item.prefix.includes(created.json.key.slice(8, 20)));
  assert.ok(created.json.item.prefix.endsWith(created.json.key.slice(-4)));
  createdKey = created.json.key;
  const id = created.json.item.id;

  const list = await api('GET', '/admin/api/keys?q=集成', { cookie: cookieA });
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  assert.equal(list.json.items[0].id, id);
  assert.ok(!list.text.includes(createdKey), '列表里不能出现完整 key');

  const patched = await api('PATCH', `/admin/api/keys/${id}`, {
    cookie: cookieA,
    body: { name: '改名后', disabled: true, quota_daily: 5 },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.item.name, '改名后');
  assert.equal(patched.json.item.disabled, true);
  assert.equal(patched.json.item.quota_daily, 5);

  const bad = await api('PATCH', `/admin/api/keys/${id}`, { cookie: cookieA, body: { quota_daily: -1 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'ERR_BAD_REQUEST');

  const reset = await api('POST', `/admin/api/keys/${id}/reset-quota`, { cookie: cookieA });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.item.quota_used_today, 0);

  const missing = await api('PATCH', '/admin/api/keys/999999', { cookie: cookieA, body: { name: 'x' } });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'ERR_NOT_FOUND');

  const removed = await api('DELETE', `/admin/api/keys/${id}`, { cookie: cookieA });
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.json, { ok: true });
  const after = await api('DELETE', `/admin/api/keys/${id}`, { cookie: cookieA });
  assert.equal(after.status, 404);
});

test('API Key 打业务路由：可用 → 禁用 401 → 恢复可用；旧 env key 一直可用', async () => {
  // createdKey 的 quota_daily 是 1000，但注意 disabled 已被 PATCH 成 true，这里重新建一个
  const created = await api('POST', '/admin/api/keys', { cookie: cookieA, body: { name: 'v1-test' } });
  assert.equal(created.status, 201);
  const key = created.json.key;
  const id = created.json.item.id;

  let res = await api('GET', '/v1/models', { headers: { 'x-api-key': key } });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.keyId, id);
  assert.equal(res.json.legacy, false);

  res = await api('GET', '/v1/models', { headers: { authorization: `Bearer ${key}` } });
  assert.equal(res.status, 200);

  const disable = await api('PATCH', `/admin/api/keys/${id}`, { cookie: cookieA, body: { disabled: true } });
  assert.equal(disable.status, 200);
  res = await api('GET', '/v1/models', { headers: { 'x-api-key': key } });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'ERR_UNAUTHORIZED');

  await api('PATCH', `/admin/api/keys/${id}`, { cookie: cookieA, body: { disabled: false } });
  res = await api('GET', '/v1/models', { headers: { 'x-api-key': key } });
  assert.equal(res.status, 200);

  res = await api('GET', '/v1/models', { headers: { 'x-api-key': 'sk-legacy-for-admin-test' } });
  assert.equal(res.status, 200);
  assert.equal(res.json.legacy, true);
});

/* --------------------------------- 统计 ---------------------------------- */

test('stats：窗口/字段齐全，scheduler 快照进入响应，非法窗口 400', async () => {
  const now = Date.now();
  for (let i = 0; i < 3; i += 1) {
    repo.requestLog.insert({
      ts: now - i * 1000,
      kind: i === 2 ? 'image' : 'chat',
      status: i === 0 ? 500 : 200,
      total_ms: 100 + i * 10,
      queue_ms: 5 + i,
      tokens_est: 7,
      key_id: 1,
    });
  }
  db.flush();

  const res = await api('GET', '/admin/api/stats?window=1h', { cookie: cookieA });
  assert.equal(res.status, 200);
  const stats = res.json;
  assert.equal(stats.window, '1h');
  assert.equal(stats.requests, 3);
  assert.equal(stats.chatCount, 2);
  assert.equal(stats.imageCount, 1);
  assert.ok(stats.successRate > 0.6 && stats.successRate < 0.7);
  assert.equal(stats.tokensEst.estimated, true);
  assert.equal(stats.tokensEst.value, 21);
  assert.equal(stats.inflight, 2);
  assert.equal(stats.queueDepth, 1);
  assert.equal(stats.queueMax, 200);
  assert.deepEqual(stats.lanes.chat, { active: 2, waiting: 1, max: 8 });
  assert.deepEqual(stats.lanes.image, { active: 0, waiting: 0, max: 4 });
  assert.ok(stats.series.length === 60 || stats.series.length === 61, '1h 窗口 60 个 1 分钟桶（含首尾部分桶时 61）');
  for (let i = 1; i < stats.series.length; i += 1) {
    assert.equal(stats.series[i].t - stats.series[i - 1].t, 60000);
  }
  assert.equal(stats.series.reduce((sum, item) => sum + item.requests, 0), 3);
  assert.ok(Array.isArray(stats.upstreams));

  const bad = await api('GET', '/admin/api/stats?window=2h', { cookie: cookieA });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'ERR_BAD_REQUEST');
});

test('requests：列表 + total + status 过滤', async () => {
  const res = await api('GET', '/admin/api/requests?limit=2&offset=0&status=error', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.json.items.length, 1);
  assert.equal(res.json.total, 1);
  assert.equal(res.json.items[0].status, 500);
  assert.ok('queue_ms' in res.json.items[0]);
  assert.ok('error_code' in res.json.items[0]);

  const ok = await api('GET', '/admin/api/requests?status=ok', { cookie: cookieA });
  assert.equal(ok.json.total, 2);
});

/* --------------------------------- 画廊 ---------------------------------- */

test('images：列表/二进制读取/删除，且路径穿越被拒绝', async () => {
  const file = 'gen-1700000000000-deadbeef.png';
  fs.writeFileSync(path.join(outputDir, file), PNG_1X1);
  const id = repo.images.insert({
    file,
    prompt: '一只鸭子',
    model: 'gpt-6-luna',
    width: 1,
    height: 1,
    key_id: 1,
    created_at: Date.now(),
    bytes: PNG_1X1.length,
    mime: 'image/png',
  });

  let res = await api('GET', '/admin/api/images?limit=10', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.ok(res.json.total >= 1);
  assert.equal(res.json.items[0].file, file);

  res = await api('GET', `/admin/api/images/${id}/raw`, { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.ok(res.buffer.equals(PNG_1X1));

  res = await api('GET', `/admin/api/images/${id}/raw`);
  assert.equal(res.status, 401, '图片必须鉴权读取，不能静态暴露 output/');

  // 路径穿越：DB 里被塞进非法 file 名，必须拒绝且不读到 output/ 之外
  const secretDir = tmpDir;
  const secretFile = path.join(secretDir, 'secret.png');
  fs.writeFileSync(secretFile, Buffer.from('TOP-SECRET'));
  for (const evil of ['../secret.png', '../../etc/passwd.png', '/etc/passwd.png', 'a/../../secret.png']) {
    const evilId = repo.images.insert({ file: evil, prompt: 'evil', created_at: Date.now() });
    const evilRes = await api('GET', `/admin/api/images/${evilId}/raw`, { cookie: cookieA });
    assert.equal(evilRes.status, 400, `应拒绝: ${evil}`);
    assert.equal(evilRes.json.error.code, 'ERR_BAD_REQUEST');
    assert.ok(!evilRes.text.includes('TOP-SECRET'));
    const deleted = await api('DELETE', `/admin/api/images/${evilId}`, { cookie: cookieA });
    assert.equal(deleted.status, 200);
  }
  assert.ok(fs.existsSync(secretFile), '删除非法行时不能删到 output/ 之外的文件');

  res = await api('DELETE', `/admin/api/images/${id}`, { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.equal(fs.existsSync(path.join(outputDir, file)), false);
  assert.equal(repo.images.get(id), null);

  res = await api('DELETE', `/admin/api/images/${id}`, { cookie: cookieA });
  assert.equal(res.status, 404);
});

/* --------------------------------- 代理 ---------------------------------- */

test('proxies：CRUD + 探测服务未就绪时 503（不假装成功）+ 就绪后写回健康', async () => {
  let res = await api('GET', '/admin/api/proxies', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.items, []);
  assert.equal(res.json.mode, 'croxy');

  res = await api('POST', '/admin/api/proxies', {
    cookie: cookieA,
    body: { label: 'HK-1', host: '1.2.3.4', port: 1080, type: 'socks5', weight: 2 },
  });
  assert.equal(res.status, 201);
  assert.equal(res.json.item.label, 'HK-1');
  assert.equal(res.json.item.weight, 2);
  assert.equal(res.json.item.password, undefined, '不能回显密码');
  const id = res.json.item.id;

  res = await api('POST', '/admin/api/proxies', { cookie: cookieA, body: { label: 'x', host: 'http://a', port: 1 } });
  assert.equal(res.status, 400);
  res = await api('POST', '/admin/api/proxies', { cookie: cookieA, body: { label: 'x', host: 'a.com', port: 70000 } });
  assert.equal(res.status, 400);

  res = await api('PATCH', `/admin/api/proxies/${id}`, { cookie: cookieA, body: { enabled: false, label: 'HK-2' } });
  assert.equal(res.status, 200);
  assert.equal(res.json.item.label, 'HK-2');
  assert.equal(res.json.item.enabled, false);

  // 代理探测服务（socks-proxy）尚未提供 check
  res = await api('POST', `/admin/api/proxies/${id}/check`, { cookie: cookieA });
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, 'ERR_NOT_READY');

  // 注入后可探测
  services.proxy = {
    async check(proxyId) {
      return { ok: true, latency_ms: 12, checked_at: Date.now(), id: proxyId };
    },
    snapshot() {
      return { mode: 'socks' };
    },
    applyConfig() {},
  };
  res = await api('POST', `/admin/api/proxies/${id}/check`, { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.json.item.health.ok, true);
  assert.equal(res.json.item.health.latency_ms, 12);

  res = await api('POST', '/admin/api/proxies/check-all', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.json.items.length, 1);
  assert.equal(res.json.items[0].health.ok, true);

  res = await api('GET', '/admin/api/proxies', { cookie: cookieA });
  assert.equal(res.json.mode, 'socks');

  res = await api('DELETE', `/admin/api/proxies/${id}`, { cookie: cookieA });
  assert.equal(res.status, 200);
  res = await api('DELETE', `/admin/api/proxies/${id}`, { cookie: cookieA });
  assert.equal(res.status, 404);
});

/* ------------------------------ 设置 / 日志 ------------------------------- */

test('settings：形状来自 config.describe()，PATCH 校验范围并落库', async () => {
  let res = await api('GET', '/admin/api/settings', { cookie: cookieA });
  assert.equal(res.status, 200);
  const item = res.json.items[0];
  for (const key of ['key', 'type', 'value', 'default', 'min', 'max', 'unit', 'label', 'danger', 'restart', 'live', 'env', 'source']) {
    assert.ok(key in item, `settings 项缺少 ${key}`);
  }
  assert.equal(item.key, 'queue.maxGlobal');
  assert.equal(item.value, 200);

  res = await api('PATCH', '/admin/api/settings', { cookie: cookieA, body: { key: 'queue.maxGlobal', value: 300 } });
  assert.equal(res.status, 200);
  assert.equal(res.json.item.value, 300);
  assert.equal(repo.settings.get('queue.maxGlobal').value, '300', '需要持久化到 setting 表');

  res = await api('PATCH', '/admin/api/settings', { cookie: cookieA, body: { key: 'queue.maxGlobal', value: 99999 } });
  assert.equal(res.status, 400);
  assert.match(res.json.error.message, /不能大于/);

  res = await api('PATCH', '/admin/api/settings', { cookie: cookieA, body: { key: 'nope.key', value: 1 } });
  assert.equal(res.status, 400);
});

test('logs：返回 {ts,level,msg,fields} 形状', async () => {
  const res = await api('GET', '/admin/api/logs?limit=10', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.equal(res.json.items.length, 2);
  assert.equal(res.json.items[0].msg, 'hello');
  assert.deepEqual(res.json.items[0].fields, { a: 1 });

  const onlyError = await api('GET', '/admin/api/logs?level=error', { cookie: cookieA });
  assert.equal(onlyError.json.items.length, 1);
  assert.equal(onlyError.json.items[0].level, 'error');
});

/* --------------------------- 改密码 / 登出 / 错误 -------------------------- */

test('密码修改：作废其它会话，旧密码失效，新密码可登录', async () => {
  const res = await api('POST', '/admin/api/password', {
    cookie: cookieA,
    body: { current: 'Duckai-2026', password: 'Duckai-2027' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.ok(res.json.revokedSessions >= 1);

  // cookieB 是改密码前的另一个会话，必须失效
  const other = await api('GET', '/admin/api/me', { cookie: cookieB });
  assert.equal(other.status, 401);

  // 当前会话仍有效
  const current = await api('GET', '/admin/api/me', { cookie: cookieA });
  assert.equal(current.status, 200);

  // 旧密码不能登录，新密码可以
  const oldLogin = await api('POST', '/admin/api/login', { body: { username: 'admin', password: 'Duckai-2026' } });
  assert.equal(oldLogin.status, 401);
  const newLogin = await api('POST', '/admin/api/login', { body: { username: 'admin', password: 'Duckai-2027' } });
  assert.equal(newLogin.status, 200);
  cookieB = cookieOf(newLogin.setCookies);

  // 当前密码错误 -> 400
  const wrong = await api('POST', '/admin/api/password', {
    cookie: cookieA,
    body: { current: 'nope-000000', password: 'Duckai-2028' },
  });
  assert.equal(wrong.status, 400);
});

test('logout：清 cookie，之后 me 401', async () => {
  let res = await api('POST', '/admin/api/logout', { cookie: cookieA });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true });
  assert.match(res.setCookies.join('\n'), /ds_admin=;/);
  assert.match(res.setCookies.join('\n'), /Max-Age=0/);

  res = await api('GET', '/admin/api/me', { cookie: cookieA });
  assert.equal(res.status, 401);
});

test('错误处理：非法 JSON 400、未知接口 404 JSON、所有响应 no-store', async () => {
  const malformed = await api('POST', '/admin/api/login', { rawBody: '{bad json' });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.error.code, 'ERR_BAD_REQUEST');

  const unknown = await api('GET', '/admin/api/does-not-exist');
  assert.equal(unknown.status, 401, '未带的请求先撞鉴权，属预期（server.js 里 /admin/api 整体受保护）');

  const unknownAuthed = await api('GET', '/admin/api/does-not-exist', { cookie: cookieB });
  assert.equal(unknownAuthed.status, 404);
  assert.equal(unknownAuthed.json.error.code, 'ERR_NOT_FOUND');
  assert.match(unknownAuthed.headers.get('cache-control'), /no-store/);
});
