'use strict';

/**
 * 统一测试入口：`node test/run-all.js`（或 `npm test`）。
 *
 * 为什么要这个 runner：
 *  - 本机 node 包装器有坑：`node --test a.test.js b.test.js` 只跑**第一个**文件，
 *    `node --test test/` 会报 ERR_UNSUPPORTED_DIR_IMPORT；
 *  - 我们的验收脚本（stream/workflow/loadtest）是独立脚本不是 node:test 文件。
 * 所以这里逐个 spawn，串行跑，最后汇总。任何一项失败 → 退出码 1。
 *
 *   node test/run-all.js              # 单元 + 契约（不压测，约 40s）
 *   node test/run-all.js --with-load  # 额外跑压测（需要先起 test/loadtest-server.js）
 *   node test/run-all.js --only queue
 */

const { spawn } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const out = (line) => process.stdout.write(`${line}\n`);

const SUITES = [
  { name: 'queue（公平调度/超时/双通道）', file: 'test/queue.test.js', kind: 'node-test' },
  { name: 'breaker（熔断/半开/窗口）', file: 'test/breaker.test.js', kind: 'node-test' },
  { name: 'db（SQLite/迁移/批处理写）', file: 'test/db.test.js', kind: 'node-test' },
  { name: 'auth（密码/会话/限流/多密钥）', file: 'test/auth.test.js', kind: 'node-test' },
  { name: 'admin-api（后台 HTTP 契约）', file: 'test/admin-api.test.js', kind: 'node-test' },
  { name: 'system-api（配置中心/系统页/自检/引导）', file: 'test/system-api.test.js', kind: 'node-test' },
  { name: 'images-retention（图片留存/自动选路）', file: 'test/images-retention.test.js', kind: 'node-test' },
  { name: 'socks（SOCKS5 connector 端到端）', file: 'test/socks.test.js', kind: 'node-test' },
  { name: 'proxy（节点池/选路/健康/回退）', file: 'test/proxy.test.js', kind: 'node-test' },
  { name: 'v1 契约 + 代理层', file: 'test/v1-check.js', kind: 'script' },
  { name: '流式背压（慢客户端/ping/断连）', file: 'test/stream-check.js', kind: 'script' },
  { name: '优雅退出', file: 'test/shutdown-check.js', kind: 'script' },
  { name: 'SOCKS 全链路（加节点→记账→摘除→回退→恢复）', file: 'test/socks-flow-check.js', kind: 'script' },
];

const LOAD_SUITES = [
  {
    name: '压测：20 并发流式 20s（需先起 test/loadtest-server.js）',
    file: 'test/loadtest-check.js',
    kind: 'script',
    args: ['--url', process.env.LOADTEST_URL || 'http://127.0.0.1:8906', '--key', process.env.LOADTEST_API_KEY || 'sk-loadtest', '--concurrency', '20', '--duration', '20'],
  },
];

function runOne(suite) {
  return new Promise((resolve) => {
    const started = Date.now();
    const args = suite.kind === 'node-test' ? ['--test', suite.file] : [suite.file, ...(suite.args || [])];
    const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => {
      const elapsed = Date.now() - started;
      const pass = code === 0;
      // 提取摘要行（node:test 的 ℹ pass/fail，或脚本的 x/y passed）
      const summary =
        stdout
          .split('\n')
          .filter((line) => /^ℹ (tests|pass|fail)|passed$|^✔ |^✖ /.test(line.trim()))
          .slice(-4)
          .join(' | ')
          .trim() || '';
      out(`${pass ? '✔' : '✖'} ${suite.name} (${elapsed}ms)${summary ? `\n    ${summary}` : ''}`);
      if (!pass) {
        const tail = (stderr || stdout).split('\n').slice(-12).join('\n    ');
        out(`    失败输出:\n    ${tail}`);
      }
      resolve({ name: suite.name, pass, elapsed });
    });
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const withLoad = argv.includes('--with-load');
  const onlyIndex = argv.indexOf('--only');
  const only = onlyIndex >= 0 ? argv[onlyIndex + 1] : null;

  let suites = SUITES;
  if (only) suites = suites.filter((suite) => suite.file.includes(only) || suite.name.includes(only));
  if (withLoad) suites = suites.concat(LOAD_SUITES);

  out(`将运行 ${suites.length} 组测试（node ${process.version}，cwd ${ROOT}）`);
  out('');
  const results = [];
  for (const suite of suites) {
    // 串行：本机 CPU 是 jitless，并行会互相干扰出假失败
    // eslint-disable-next-line no-await-in-loop
    results.push(await runOne(suite));
  }

  const failed = results.filter((item) => !item.pass);
  out('');
  out(`汇总：${results.length - failed.length}/${results.length} 组通过，用时 ${Math.round(results.reduce((sum, item) => sum + item.elapsed, 0) / 1000)}s`);
  if (failed.length) {
    out(`失败：${failed.map((item) => item.name).join('、')}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('run-all crashed:', error);
  process.exit(1);
});
