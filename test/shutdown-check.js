'use strict';

/**
 * 优雅退出验收（需求 §2.7）——**在进程内直接驱动真实的 server.js**。
 *
 *   node test/shutdown-check.js
 *
 * 为什么不是 `kill -TERM`：本机 iOS 沙箱里 node 以 worker 线程运行，"子进程"不是
 * 真正的 OS 进程，信号投递不可靠（实测 SIGTERM 会直接杀掉 worker 而不触发 handler）。
 * 因此这里 `DUCKAI_NO_AUTOSTART=1` 引入 server.js，调用真实的
 * `shutdown('SIGTERM', {exit:false})`，验证的是同一段生产代码路径：
 *
 *   /readyz 立刻 503 → 停止接新连接 → 排队请求得到 503 → 等在飞最多 30s
 *   → 强断剩余连接 → flush DB → 返回 exitCode 0
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (message) => process.stdout.write(`${message}\n`);

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    log(`✔ ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false, error });
    log(`✖ ${name} (${Date.now() - started}ms)\n   ${error && error.message}`);
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-shutdown-'));
  const PORT = 8911;
  const KEY = 'sk-shutdown-check';

  process.env.DUCKAI_NO_AUTOSTART = '1';
  process.env.HOST = '127.0.0.1';
  process.env.PORT = String(PORT);
  process.env.DATA_DIR = path.join(tmpDir, 'data');
  process.env.DB_FILE = path.join(tmpDir, 'data', 'shutdown.db');
  process.env.OUTPUT_DIR = path.join(tmpDir, 'output');
  process.env.API_KEY = KEY;
  process.env.READY_REQUIRE_CAPTCHA = '0';
  process.env.READY_REQUIRE_UPSTREAM = '0';
  process.env.LOG_LEVEL = 'info';

  const { start } = require('../duck-main/server');
  const handle = await start();
  const base = `http://127.0.0.1:${PORT}`;

  await check('服务就绪（/readyz 200）', async () => {
    const response = await fetch(`${base}/readyz`);
    assert.equal(response.status, 200);
  });

  // 制造在飞请求：上游不可达 → 走真实的重试退避（约 1.5s），属于真实工作
  const inflight = [];
  for (let index = 0; index < 20; index += 1) {
    inflight.push(
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'shutdown test' }], stream: true }),
      })
        .then((response) => response.text().then(() => response.status))
        .catch((error) => `err:${error.name}`),
    );
  }
  // 再排队一批，验证"排队中的请求拿到 503 而不是悬挂"
  const queued = [];
  for (let index = 0; index < 10; index += 1) {
    queued.push(
      fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'queued' }] }),
      })
        .then((response) => response.status)
        .catch((error) => `err:${error.name}`),
    );
  }
  await wait(250);
  const inFlightBefore = handle.scheduler.activeTotal();
  const queuedBefore = handle.scheduler.pendingTotal();
  log(`  SIGTERM 前：在飞 ${inFlightBefore}，排队 ${queuedBefore}`);

  const startedAt = Date.now();
  const shutdownPromise = handle.shutdown('SIGTERM', { exit: false });
  await wait(60);

  await check('SIGTERM 后 /readyz 立刻 503', async () => {
    const status = await fetch(`${base}/readyz`)
      .then((response) => response.status)
      .catch(() => 0);
    log(`  SIGTERM 后 /readyz = ${status}`);
    assert.equal(status, 503, `/readyz 应为 503，实际 ${status}`);
    const body = await fetch(`${base}/readyz`).then((response) => response.json()).catch(() => null);
    if (body) assert.equal(body.draining, true, 'readyz 应标记 draining=true');
  });

  const result = await shutdownPromise;
  const elapsed = Date.now() - startedAt;

  await check('shutdown 在 30s 内完成且 exitCode=0', async () => {
    log(`  退出耗时 ${elapsed}ms，exitCode=${result.exitCode}，drained=${result.drained}，waited=${result.waitedMs}ms`);
    assert.equal(result.exitCode, 0);
    assert.ok(elapsed < 32000, `退出耗时 ${elapsed}ms 超过 30s`);
  });

  await check('在飞请求全部结束（没有悬挂）', async () => {
    const settled = await Promise.race([Promise.allSettled(inflight).then(() => true), wait(6000).then(() => false)]);
    assert.ok(settled, '仍有在飞请求悬挂');
    const statuses = (await Promise.allSettled(inflight))
      .map((item) => (item.status === 'fulfilled' ? item.value : 'rejected'))
      .filter((value) => typeof value === 'number');
    log(`  在飞请求结果分布: ${JSON.stringify(statuses.reduce((acc, code) => ((acc[code] = (acc[code] || 0) + 1), acc), {}))}`);
  });

  await check('排队中的请求得到 503 ERR_SHUTTING_DOWN（不是悬挂/500）', async () => {
    const settled = await Promise.allSettled(queued);
    const statuses = settled.map((item) => (item.status === 'fulfilled' ? item.value : 'rejected'));
    log(`  排队请求结果: ${JSON.stringify(statuses)}`);
    const bad = statuses.filter((value) => value === 500 || value === 'rejected');
    assert.equal(bad.length, 0, `不应出现 500/悬挂，实际 ${JSON.stringify(bad)}`);
    const refused = statuses.filter((value) => value === 503);
    assert.ok(refused.length > 0, '排队中的请求应至少有一个拿到 503');
  });

  await check('数据库已 flush（文件存在且可读）', async () => {
    const dbFile = process.env.DB_FILE;
    assert.ok(fs.existsSync(dbFile), `数据库文件不存在：${dbFile}`);
    const size = fs.statSync(dbFile).size;
    assert.ok(size > 0, '数据库文件为空');
    log(`  数据库文件 ${dbFile} 大小 ${size}B`);
  });

  fs.rmSync(tmpDir, { recursive: true, force: true });

  const failed = results.filter((item) => !item.ok);
  log('');
  log(`shutdown-check: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    for (const item of failed) log(` - ${item.name}: ${item.error && item.error.message}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('shutdown-check crashed:', error);
  process.exit(1);
});
