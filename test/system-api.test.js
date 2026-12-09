'use strict';

/**
 * 「所有配置都在后台」相关的后台接口验收（node:test）。
 *
 *   node --test test/system-api.test.js
 *
 * 覆盖：
 *  - GET  /admin/api/settings 带分组（groups + 每项 group）
 *  - PATCH /admin/api/settings 批量更新、逐项报错、立即生效（/health 可见）
 *  - POST /admin/api/settings/reset 单项 / 全部非危险项
 *  - GET  /admin/api/system 运行态与路径/DB/图片目录/内置密钥掩码
 *  - POST /admin/api/system/selfcheck 五项真跑（数据库项必须 PASS）
 *  - GET  /admin/api/keys/legacy（掩码）与 POST .../reveal（完整值）
 *  - GET  /admin/api/onboarding（引导步与完成状态）
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const LEGACY_KEY = 'sk-legacy-selfcheck-test';

function makeApp() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-system-api-'));
  process.env.DATA_DIR = path.join(tmp, 'data');
  process.env.DB_FILE = path.join(tmp, 'data', 'system.db');
  process.env.OUTPUT_DIR = path.join(tmp, 'output');
  process.env.LOG_LEVEL = 'error';

  const config = require('../duck-main/src/config');
  config.init({ envFile: '/nonexistent' });
  const { openDatabase } = require('../duck-main/src/db');
  const repo = require('../duck-main/src/db/repo');
  openDatabase({ file: config.get().dbFile, busyTimeoutMs: 5000, flushMs: 50, flushRows: 20 });

  const { Scheduler } = require('../duck-main/src/queue/scheduler');
  const { CircuitBreaker } = require('../duck-main/src/upstream/breaker');
  const { createSystemRouters } = require('../duck-main/src/routes/system');
  const { createAdminApiRouter } = require('../duck-main/src/routes/admin-api');
  const { createApiKeyAuth } = require('../duck-main/src/auth');
  const { createPublicGalleryRouter } = require('../duck-main/src/routes/public-gallery');

  const scheduler = new Scheduler({ config });
  const breaker = new CircuitBreaker({ config, name: 'test' });
  const healthState = { draining: false };

  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(express.raw({ type: ['image/*', 'application/octet-stream'], limit: '20mb' }));

  const system = createSystemRouters({
    config,
    scheduler,
    breaker,
    pool: null,
    db: require('../duck-main/src/db').db,
    proxyManager: null,
    healthState,
    startedAt: Date.now(),
  });
  app.use(system.publicRouter);
  app.use(
    '/admin/api',
    createAdminApiRouter({
      repo,
      db: require('../duck-main/src/db').db,
      config,
      services: {
        scheduler,
        proxy: null,
        pool: null,
        startedAt: Date.now(),
        legacyKey: { key: LEGACY_KEY, source: 'env' },
        logs: require('../duck-main/src/observability/logger'),
      },
      version: '9.9.9-test',
    }),
  );
  app.use('/public', createPublicGalleryRouter({ config, repo, logger: null }));
  app.use(createApiKeyAuth({ repo, config, logger: null, legacyKey: LEGACY_KEY }));
  app.use(system.protectedRouter);
  // 仅用于验证"cookie 与 API Key 两套凭证隔离"的最小 /v1 桩
  app.get('/v1/models', (req, res) => res.json({ object: 'list', data: [], keyId: req.apiKeyId || null }));

  return { app, tmp, config, repo, scheduler };
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

async function json(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (error) {
    body = null;
  }
  return { status: response.status, headers: response.headers, body, text };
}

async function setupAndLogin(base) {
  const setup = await json(`${base}/admin/api/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'Str0ng-Pass-123' }),
  });
  assert.equal(setup.status, 201);
  const cookie = (setup.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('ds_admin='));
  return cookie;
}

test('后台接口：配置中心 / 系统页 / 自检 / 内置密钥 / 引导', async (t) => {
  const { app, tmp } = makeApp();
  const server = await listen(app);
  const base = server.url;
  t.after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const cookie = await setupAndLogin(base);
  const authed = { cookie };

  await t.test('GET /settings 返回分组与 group 字段', async () => {
    const { status, body } = await json(`${base}/admin/api/settings`, { headers: authed });
    assert.equal(status, 200);
    assert.ok(Array.isArray(body.items) && body.items.length >= 60, `配置项应 ≥60，实际 ${body.items.length}`);
    assert.ok(Array.isArray(body.groups) && body.groups.length >= 10, '应返回分组');
    const item = body.items.find((entry) => entry.key === 'queue.maxGlobal');
    assert.equal(item.group, 'queue');
    for (const field of ['key', 'label', 'type', 'value', 'default', 'live', 'source', 'group']) {
      assert.ok(item[field] !== undefined, `配置项缺少字段 ${field}`);
    }
    assert.ok(body.groups.some((group) => group.id === 'captcha'), '应有验证码分组（可在后台配）');
  });

  await t.test('PATCH /settings 批量更新 + 逐项报错 + 立即生效', async () => {
    const before = await json(`${base}/health`, { headers: { authorization: `Bearer ${LEGACY_KEY}` } });
    const beforeMax = before.body.queue.max;

    const { status, body } = await json(`${base}/admin/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({
        items: [
          { key: 'queue.maxGlobal', value: 123 },
          { key: 'log.level', value: 'warn' },
          { key: 'queue.maxPerKey', value: 999999 }, // 越界，应逐项报错但其它项仍生效
        ],
      }),
    });
    assert.equal(status, 200);
    assert.ok(body.updated.some((item) => item.key === 'queue.maxGlobal' && item.value === 123));
    assert.ok(body.errors.some((item) => item.key === 'queue.maxPerKey'));
    assert.ok(!body.updated.some((item) => item.key === 'queue.maxPerKey'), '越界项不应生效');

    const after = await json(`${base}/health`, { headers: { authorization: `Bearer ${LEGACY_KEY}` } });
    assert.equal(after.body.queue.max, 123, '后台改完应立即生效');
    assert.notEqual(beforeMax, 123);
  });

  await t.test('PATCH 单项仍兼容旧调用（返回 item）', async () => {
    const { status, body } = await json(`${base}/admin/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({ key: 'queue.timeoutMs', value: 15000 }),
    });
    assert.equal(status, 200);
    assert.ok(body.item && body.item.key === 'queue.timeoutMs');
  });

  await t.test('POST /settings/reset 单项与全部', async () => {
    const single = await json(`${base}/admin/api/settings/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({ key: 'queue.maxGlobal' }),
    });
    assert.equal(single.status, 200);
    assert.deepEqual(single.body.reset, ['queue.maxGlobal']);
    const after = await json(`${base}/health`, { headers: { authorization: `Bearer ${LEGACY_KEY}` } });
    assert.equal(after.body.queue.max, 200, '重置后应回默认值');

    const all = await json(`${base}/admin/api/settings/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authed },
      body: JSON.stringify({}),
    });
    assert.equal(all.status, 200);
    assert.ok(all.body.reset.length >= 50, `应重置全部非危险项，实际 ${all.body.reset.length}`);
    const danger = all.body.reset.filter((key) => /requireForReady|cookieSecure|maxBufferBytes/.test(key));
    assert.equal(danger.length, 0, `危险项不应被批量重置：${danger.join(',')}`);
  });

  await t.test('GET /system 返回运行态、路径与内置密钥掩码', async () => {
    const { status, body } = await json(`${base}/admin/api/system`, { headers: authed });
    assert.equal(status, 200);
    assert.equal(body.version, '9.9.9-test');
    assert.ok(body.nodeVersion.startsWith('v'));
    assert.ok(body.paths.dbFile.endsWith('.db'));
    assert.ok(body.db.writable === true || body.db.writable === false);
    assert.ok(body.memory.rssBytes > 0);
    assert.ok(['socks', 'croxy', 'direct', 'unknown'].includes(body.upstream.mode));
    assert.equal(body.keys.legacy.present, true);
    assert.ok(body.keys.legacy.preview.includes('…'), '内置密钥只给掩码');
    assert.ok(!body.keys.legacy.preview.includes(LEGACY_KEY.slice(10, 20)), '掩码不能泄露中段');
    assert.ok(body.settings.total >= 60);
  });

  await t.test('POST /system/selfcheck 五项真跑（数据库项必须通过）', async () => {
    const { status, body } = await json(`${base}/admin/api/system/selfcheck`, {
      method: 'POST',
      headers: authed,
    });
    assert.equal(status, 200);
    assert.equal(body.checks.length, 5);
    const ids = body.checks.map((item) => item.id);
    for (const id of ['db_write', 'captcha', 'upstream', 'output_dir', 'admin_bundle']) {
      assert.ok(ids.includes(id), `缺少自检项 ${id}`);
    }
    const dbWrite = body.checks.find((item) => item.id === 'db_write');
    assert.equal(dbWrite.ok, true, `数据库自检应通过：${dbWrite.detail}`);
    const output = body.checks.find((item) => item.id === 'output_dir');
    assert.equal(output.ok, true, '图片目录应可写');
    // 验证码/上游在本机沙箱不可用属于预期，检查失败时给了 hint
    for (const item of body.checks.filter((entry) => !entry.ok)) {
      assert.ok(item.hint, `失败项 ${item.id} 应给出修复建议`);
    }
  });

  await t.test('内置兼容密钥：掩码 → reveal 拿完整值', async () => {
    const info = await json(`${base}/admin/api/keys/legacy`, { headers: authed });
    assert.equal(info.status, 200);
    assert.equal(info.body.present, true);
    assert.ok(info.body.preview.includes('…'));
    assert.ok(!info.text.includes(LEGACY_KEY), '列表接口不能返回完整密钥');

    const reveal = await json(`${base}/admin/api/keys/legacy/reveal`, { method: 'POST', headers: authed });
    assert.equal(reveal.status, 200);
    assert.equal(reveal.body.key, LEGACY_KEY);

    const anon = await fetch(`${base}/admin/api/keys/legacy/reveal`, { method: 'POST' });
    assert.equal(anon.status, 401, '未登录不能 reveal');
  });

  await t.test('GET /onboarding 返回 5 步并反映完成状态', async () => {
    const { status, body } = await json(`${base}/admin/api/onboarding`, { headers: authed });
    assert.equal(status, 200);
    assert.equal(body.items.length, 5);
    const setup = body.items.find((item) => item.id === 'setup');
    assert.equal(setup.done, true, '已初始化管理员');
    const firstKey = body.items.find((item) => item.id === 'first_key');
    assert.equal(firstKey.done, false, '还没建密钥');
    const curl = body.items.find((item) => item.id === 'curl');
    assert.ok(curl.snippet.includes('/v1/chat/completions'));
    assert.ok(curl.snippet.includes('<YOUR_KEY>'), 'curl 示例不能写死真实密钥');
    assert.equal(body.done, false);
  });

  await t.test('后台 cookie 不能当 API Key 用（两套凭证隔离）', async () => {
    const viaCookie = await json(`${base}/v1/models`, { headers: authed });
    assert.equal(viaCookie.status, 401);
    const viaKey = await json(`${base}/v1/models`, { headers: { authorization: `Bearer ${LEGACY_KEY}` } });
    assert.equal(viaKey.status, 200);
  });
});

test('后台模型清单：包含 gpt-image-2 与三接口元数据', async (t) => {
  const { app, tmp } = makeApp();
  const server = await listen(app);
  const base = server.url;
  t.after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const cookie = await setupAndLogin(base);
  const { status, body } = await json(`${base}/admin/api/models`, { headers: { cookie } });
  assert.equal(status, 200);
  const image = body.items.find((item) => item.id === 'gpt-image-2');
  assert.ok(image, '模型清单必须包含 gpt-image-2');
  assert.equal(image.kind, 'image');
  assert.equal(image.supportsEdits, true);
  assert.deepEqual(image.endpoints, ['/v1/images/generations', '/v1/images/edits', '/v1/chat/completions']);
  const chat = body.items.find((item) => item.id === 'gpt-6-luna');
  assert.equal(chat.kind, 'chat');
  const anon = await fetch(`${base}/admin/api/models`);
  assert.equal(anon.status, 401, '未登录不能读后台模型清单');
});

test('公共画廊：免登录可读、窗口受留存限制、不泄露 key', async (t) => {
  const { app, tmp, repo } = makeApp();
  const server = await listen(app);
  const base = server.url;
  t.after(async () => {
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const cookie = await setupAndLogin(base);

  // 造两张图：一张正常模型，一张别名（应归一成 gpt-image-2）
  repo.images.insert({
    file: 'gen-1-aaaaaaaa.png',
    prompt: '测试提示词',
    model: 'image-2',
    width: 1024,
    height: 1024,
    key_id: 1,
    proxy_id: null,
    created_at: Date.now() - 1000,
    bytes: 100,
    mime: 'image/png',
  });

  const anon = await json(`${base}/public/gallery`);
  assert.equal(anon.status, 200);
  assert.ok(Array.isArray(anon.body.items));
  const item = anon.body.items.find((row) => row.file === 'gen-1-aaaaaaaa.png');
  assert.ok(item, '公共画廊应能看到图片');
  assert.equal(item.model, 'gpt-image-2', '别名 image-2 应归一成 gpt-image-2');
  assert.equal(item.url, '/files/gen-1-aaaaaaaa.png');
  assert.ok(!('key_id' in item), '公共接口不能暴露 key_id');
  assert.ok(anon.body.window.days >= 0);

  // 关闭公共画廊 → 404
  const config = require('../duck-main/src/config');
  config.set('gallery.public', false, { silent: true });
  config.loadDbOverrides([]);
  const closed = await json(`${base}/public/gallery`);
  assert.equal(closed.status, 404);
  assert.equal(closed.body.error.code, 'ERR_GALLERY_CLOSED');
  config.set('gallery.public', true, { silent: true });
  config.loadDbOverrides([]);

  // 后台上仍可管理
  const admin = await json(`${base}/admin/api/images?limit=5`, { headers: { cookie } });
  assert.equal(admin.status, 200);
});
