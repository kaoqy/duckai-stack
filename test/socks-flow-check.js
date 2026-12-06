'use strict';

/**
 * SOCKS 分流全链路验收（需求 §4.5 + §8 里那条 socks 验收）。
 *
 *   node test/socks-flow-check.js
 *
 * 用**真实进程 + 真实 HTTP 接口**走一遍：
 *   1. 起一个本机真 SOCKS5 服务器（不是 mock，是真握手、真转发）
 *   2. 起真实 duck-main/server.js（CROXY_WEB=1，回退路径可用）
 *   3. 后台 setup + login → 加节点 → /check 应 ok
 *   4. /admin/api/proxies 与 /metrics 的 mode 变 socks
 *   5. 发一次 chat：**上游在本机不可用**（jsdom/WebAssembly 限制，见 README §12），
 *      但 request_log.proxy_id 必须是该节点 id —— 证明请求确实从该出口出去
 *   6. 把节点改成一个死端口 → 等健康检查摘除 → mode 回落 croxy（自动回退，不整体 502）
 *   7. 把节点改回来 → 自动恢复 socks
 *
 * 退出码 0 = 全过。
 */

const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8913;
const SOCKS_PORT = 11080;
const DEAD_SOCKS_PORT = 11081; // 没有进程监听 → 探测必然失败
const KEY = 'sk-socks-flow';
const ADMIN = { username: 'admin', password: 'Str0ng-Pass-123' };

const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => process.stdout.write(`${message}\n`);

async function check(name, fn) {
  const started = Date.now();
  try {
    const value = await fn();
    results.push({ name, ok: true });
    log(`✔ ${name} (${Date.now() - started}ms)`);
    return value;
  } catch (error) {
    results.push({ name, ok: false, error });
    log(`✖ ${name} (${Date.now() - started}ms)\n   ${error && error.message}`);
    return null;
  }
}

async function jsonFetch(url, options = {}) {
  const response = await fetch(url, options);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }
  return { status: response.status, headers: response.headers, json, text };
}

function startServer(tmpDir) {
  const logFile = path.join(tmpDir, 'server.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(ROOT, 'duck-main', 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      DATA_DIR: path.join(tmpDir, 'data'),
      DB_FILE: path.join(tmpDir, 'data', 'socks-flow.db'),
      OUTPUT_DIR: path.join(tmpDir, 'output'),
      API_KEY: KEY,
      READY_REQUIRE_CAPTCHA: '0',
      READY_REQUIRE_UPSTREAM: '0',
      SOCKS_CHECK_INTERVAL_MS: '3000',
      SOCKS_FAIL_THRESHOLD: '1',
      SOCKS_PROBE_TIMEOUT_MS: '2000',
      LOG_LEVEL: 'info',
    },
    stdio: ['ignore', out, out],
  });
  return { child, logFile };
}

async function waitFor(url, predicate, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (await predicate(response)) return true;
    } catch (error) {
      /* retry */
    }
    await wait(200);
  }
  return false;
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-socksflow-'));
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.DB_FILE = path.join(tmpDir, 'data', 'socks-flow.db');
  process.env.OUTPUT_DIR = path.join(tmpDir, 'output');
  process.env.LOG_LEVEL = 'error';

  // 1) 本机真 SOCKS5 服务器
  const { createSocksServer } = require('../duck-main/src/proxy/testing/socks-server');
  const socks = createSocksServer({ port: SOCKS_PORT });
  await socks.listen();
  log(`  本地 SOCKS5 服务器已监听 127.0.0.1:${SOCKS_PORT}`);

  const { child } = startServer(tmpDir);
  const base = `http://127.0.0.1:${PORT}`;
  let nodeId = null;
  let cookie = null;

  try {
    await check('真实服务就绪（/readyz）', async () => {
      const ok = await waitFor(`${base}/readyz`, (response) => response.status === 200);
      assert.ok(ok, '服务未在 40s 内就绪');
    });

    await check('初始化管理员 + 登录拿 cookie', async () => {
      const setup = await jsonFetch(`${base}/admin/api/setup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ADMIN),
      });
      assert.ok([201, 403].includes(setup.status), `setup 状态异常: ${setup.status}`);
      const login = await fetch(`${base}/admin/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(ADMIN),
      });
      assert.equal(login.status, 200);
      const setCookie = login.headers.get('set-cookie') || '';
      cookie = setCookie.split(';')[0];
      assert.ok(cookie.startsWith('ds_admin='), `未拿到 ds_admin cookie: ${setCookie}`);
    });

    await check('后台新增 socks5 节点 → /check 返回 ok', async () => {
      const created = await jsonFetch(`${base}/admin/api/proxies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({
          label: 'local-socks-node',
          host: '127.0.0.1',
          port: SOCKS_PORT,
          type: 'socks5',
          weight: 2,
          enabled: true,
        }),
      });
      assert.equal(created.status, 201, `创建节点失败: ${created.status} ${created.text.slice(0, 200)}`);
      nodeId = created.json.item.id;
      log(`    节点 id=${nodeId}`);

      const checked = await jsonFetch(`${base}/admin/api/proxies/${nodeId}/check`, {
        method: 'POST',
        headers: { cookie },
      });
      assert.equal(checked.status, 200);
      assert.equal(checked.json.item.health.ok, true, `探测应 ok：${JSON.stringify(checked.json.item.health)}`);
      log(`    探测延迟 ${checked.json.item.health.latency_ms}ms`);
    });

    await check('管理后台与 /metrics 显示 mode=socks', async () => {
      const proxies = await jsonFetch(`${base}/admin/api/proxies`, { headers: { cookie } });
      assert.equal(proxies.json.mode, 'socks', `期望 socks，实际 ${proxies.json.mode}`);
      const metrics = await jsonFetch(`${base}/metrics`);
      assert.equal(metrics.json.proxies.mode, 'socks');
      assert.ok(metrics.json.proxies.alive >= 1);
    });

    await check('请求真的从该节点出去（request_log.proxy_id = 节点 id）', async () => {
      const chat = await jsonFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'socks e2e' }] }),
      });
      // 本机上游不可用（jsdom/WebAssembly），因此这里只要求"请求确实发出去并被记账"
      log(`    chat 状态 ${chat.status}：${String(chat.text).slice(0, 120)}`);
      assert.ok([200, 502, 503].includes(chat.status), `意外状态码 ${chat.status}`);
      // 等批处理落库
      await wait(1200);
      const rows = await jsonFetch(`${base}/admin/api/requests?limit=5`, { headers: { cookie } });
      const row = rows.json.items.find((item) => item.kind === 'chat');
      assert.ok(row, 'request_log 里没有 chat 记录');
      log(`    request_log: kind=${row.kind} status=${row.status} proxy_id=${row.proxy_id} total=${row.total_ms}ms`);
      assert.equal(Number(row.proxy_id), Number(nodeId), `proxy_id 应为 ${nodeId}，实际 ${row.proxy_id}`);
    });

    await check('节点挂掉 → 自动摘除并回退 croxy（不整体 502）', async () => {
      const updated = await jsonFetch(`${base}/admin/api/proxies/${nodeId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ port: DEAD_SOCKS_PORT }),
      });
      assert.equal(updated.status, 200);
      const deadline = Date.now() + 30000;
      let mode = null;
      while (Date.now() < deadline) {
        const metrics = await jsonFetch(`${base}/metrics`);
        mode = metrics.json.proxies.mode;
        if (mode === 'croxy') break;
        await wait(500);
      }
      log(`    摘除后 mode=${mode}`);
      assert.equal(mode, 'croxy', `节点不可用后应回退 croxy，实际 ${mode}`);
      const readyz = await jsonFetch(`${base}/readyz`);
      log(`    /readyz=${readyz.status} upstream=${JSON.stringify(readyz.json && readyz.json.checks && readyz.json.checks.upstream)}`);
    });

    await check('节点恢复 → 自动回到 socks 模式', async () => {
      const updated = await jsonFetch(`${base}/admin/api/proxies/${nodeId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ port: SOCKS_PORT }),
      });
      assert.equal(updated.status, 200);
      const deadline = Date.now() + 30000;
      let mode = null;
      while (Date.now() < deadline) {
        const metrics = await jsonFetch(`${base}/metrics`);
        mode = metrics.json.proxies.mode;
        if (mode === 'socks') break;
        await wait(500);
      }
      log(`    恢复后 mode=${mode}`);
      assert.equal(mode, 'socks', `节点恢复后应回到 socks，实际 ${mode}`);
    });

    await check('节点配置热生效且持久化在 DB（重启前）', async () => {
      const proxies = await jsonFetch(`${base}/admin/api/proxies`, { headers: { cookie } });
      const node = proxies.json.items.find((item) => Number(item.id) === Number(nodeId));
      assert.ok(node, '节点不在列表里');
      assert.equal(Number(node.port), SOCKS_PORT, '端口应已改回');
      assert.equal(node.enabled !== false, true);
    });
  } finally {
    try {
      child.kill('SIGKILL');
    } catch (error) {
      /* ignore */
    }
    try {
      await socks.close();
    } catch (error) {
      /* ignore */
    }
    await wait(300);
    if (process.env.SOCKS_FLOW_KEEP_LOGS === '1') log(`  日志保留在 ${tmpDir}`);
    else fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const failed = results.filter((item) => !item.ok);
  log('');
  log(`socks-flow-check: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    for (const item of failed) log(` - ${item.name}: ${item.error && item.error.message}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('socks-flow-check crashed:', error);
  process.exit(1);
});
