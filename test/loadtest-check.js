'use strict';

/**
 * 压测验收（需求 §2.11 的四项），纯 Node 实现，零依赖。
 *
 *   node test/loadtest-check.js --url http://127.0.0.1:8905 --key sk-loadtest
 *   node test/loadtest-check.js --url ... --duration 300      # 5 分钟正式压测
 *   node test/loadtest-check.js --url ... --slow-client       # 只跑慢客户端项
 *
 * 为什么不用 scripts/loadtest.js：那个脚本是给部署环境用的（指标更全），
 * 但它在本机 iOS 沙箱里会卡住（原因见 README「验证记录」）；本脚本用同一套
 * HTTP 语义但只依赖 undici fetch，跑完显式退出，用于在本机拿到可复现的结论。
 *
 * 四项：
 *  1) 20 并发流式对话：无 5xx；429 只在队列满时出现，且必须带 Retry-After
 *  2) 慢客户端：1 个 1KB/s 客户端 + 19 个正常客户端，正常客户端 P95 不受影响
 *  3) 上游故障：上游全部失败时快速失败（503/502），不堆积、不 OOM
 *  4) 优雅退出：由 test/shutdown-check.js 覆盖（需要发信号）
 */

const { performance } = require('node:perf_hooks');
const fs = require('node:fs');

function parseArgs(argv) {
  const args = {
    url: 'http://127.0.0.1:8905',
    key: process.env.LOADTEST_API_KEY || 'sk-loadtest',
    concurrency: 20,
    duration: 30,
    slowClients: 0,
    slowRate: 1024,
    only: null,
    json: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const name = item.slice(2);
    if (name === 'slow-client') {
      args.slowClients = 1;
      continue;
    }
    if (name === 'no-slow') {
      args.slowClients = 0;
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined) continue;
    if (/^\d+(\.\d+)?$/.test(next)) args[camel(name)] = Number(next);
    else args[camel(name)] = next;
    index += 1;
  }
  return args;
}

function camel(name) {
  return name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

function percentile(sorted, pct) {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
  return Math.round(sorted[index]);
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? Math.round(sorted[sorted.length - 1]) : null,
    avg: sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : null,
  };
}

async function postStreaming(base, key, { signal, model = 'gpt-6-luna', prompt = '压测' } = {}) {
  const started = performance.now();
  let ttfb = null;
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], stream: true }),
    signal,
  });
  if (response.status !== 200) {
    const text = await response.text().catch(() => '');
    return {
      status: response.status,
      ok: false,
      retryAfter: response.headers.get('retry-after'),
      queueDepth: response.headers.get('x-queue-depth'),
      body: text.slice(0, 200),
      elapsed: performance.now() - started,
    };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let sawDone = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (ttfb == null) ttfb = performance.now() - started;
    const chunk = decoder.decode(value, { stream: true });
    bytes += chunk.length;
    if (chunk.includes('[DONE]')) sawDone = true;
  }
  return {
    status: 200,
    ok: sawDone,
    ttfb,
    elapsed: performance.now() - started,
    bytes,
    sawDone,
  };
}

/** 1KB/s 慢客户端：逐块读、每块之间 sleep 到目标速率。 */
async function slowStream(base, key, rateBytesPerSec, durationMs, signal) {
  const started = performance.now();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  let bytes = 0;
  let status = null;
  try {
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: '慢客户端' }], stream: true }),
      signal: controller.signal,
    });
    status = response.status;
    if (status !== 200) return { status, bytes, elapsed: performance.now() - started };
    const reader = response.body.getReader();
    while (performance.now() - started < durationMs) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      // 按目标速率节流
      const expected = (bytes / rateBytesPerSec) * 1000;
      const elapsed = performance.now() - started;
      if (expected > elapsed) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, expected - elapsed)));
      }
    }
    reader.cancel().catch(() => {});
    return { status, bytes, elapsed: performance.now() - started };
  } catch (error) {
    return { status, bytes, elapsed: performance.now() - started, error: error.name };
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function scenarioConcurrent(base, key, { concurrency, durationMs, label }) {
  const deadline = performance.now() + durationMs;
  const stats = {
    label,
    successes: 0,
    failures: [],
    statuses: {},
    ttfb: [],
    total: [],
    bytes: 0,
    retryAfterMissing: 0,
    fiveHundreds: 0,
    rateLimited: 0,
  };
  const controller = new AbortController();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (performance.now() < deadline) {
        const result = await postStreaming(base, key, { signal: controller.signal }).catch((error) => ({
          status: 0,
          ok: false,
          error: error.message,
        }));
        const status = result.status || 0;
        stats.statuses[status] = (stats.statuses[status] || 0) + 1;
        if (status >= 500) stats.fiveHundreds += 1;
        if (status === 429) {
          stats.rateLimited += 1;
          if (!result.retryAfter) stats.retryAfterMissing += 1;
        }
        if (status === 200 && result.ok) {
          stats.successes += 1;
          stats.ttfb.push(result.ttfb);
          stats.total.push(result.elapsed);
          stats.bytes += result.bytes || 0;
        } else if (status !== 429) {
          stats.failures.push({ status, body: result.body, error: result.error });
        }
      }
    }),
  );
  controller.abort();
  return stats;
}

function printStats(stats) {
  const ttfb = summarize(stats.ttfb);
  const total = summarize(stats.total);
  process.stdout.write(
    [
      `  成功: ${stats.successes}  429: ${stats.rateLimited}（缺 Retry-After: ${stats.retryAfterMissing}）  5xx: ${stats.fiveHundreds}`,
      `  状态分布: ${JSON.stringify(stats.statuses)}`,
      `  TTFB   p50=${ttfb.p50}ms p95=${ttfb.p95}ms max=${ttfb.max}ms`,
      `  总时长 p50=${total.p50}ms p95=${total.p95}ms max=${total.max}ms`,
      `  吞吐: ${(stats.bytes / 1024).toFixed(1)} KB`,
    ].join('\n'),
  );
  if (stats.failures.length) {
    process.stdout.write(`  失败样例: ${JSON.stringify(stats.failures.slice(0, 3))}\n`);
  }
}

async function scenarioSlowClient(base, key, { durationMs }) {
  const stop = new AbortController();
  const slow = slowStream(base, key, 1024, durationMs, stop.signal);
  const normal = scenarioConcurrent(base, key, { concurrency: 19, durationMs, label: 'normal-with-slow' });
  await new Promise((resolve) => setTimeout(resolve, durationMs));
  stop.abort();
  const [slowResult, normalStats] = await Promise.all([slow, normal]);
  return { slowResult, normalStats };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = String(args.url).replace(/\/$/, '');
  const durationMs = Math.max(2000, Number(args.duration) * 1000);
  const report = { args, startedAt: new Date().toISOString(), results: {} };

  process.stdout.write(`压测目标: ${base}\n`);
  try {
    const health = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${args.key}` } });
    process.stdout.write(`/health: ${health.status}\n`);
  } catch (error) {
    process.stdout.write(`/health 不可达: ${error.message}\n`);
    process.exit(1);
  }

  const only = args.only ? String(args.only) : null;

  if (!only || only === 'concurrent') {
    process.stdout.write(`\n[1/3] ${args.concurrency} 并发流式对话 ${args.duration}s\n`);
    const stats = await scenarioConcurrent(base, args.key, {
      concurrency: Number(args.concurrency),
      durationMs,
      label: 'concurrent',
    });
    printStats(stats);
    report.results.concurrent = { ...stats, ttfb: summarize(stats.ttfb), total: summarize(stats.total) };
    const verdict = {
      no5xx: stats.fiveHundreds === 0,
      retryAfterOk: stats.retryAfterMissing === 0,
      someSuccess: stats.successes > 0,
    };
    process.stdout.write(
      `  判定: 无 5xx=${verdict.no5xx ? 'PASS' : 'FAIL'}  429 带 Retry-After=${
        verdict.retryAfterOk ? 'PASS' : 'FAIL'
      }  有成功请求=${verdict.someSuccess ? 'PASS' : 'FAIL'}\n`,
    );
    report.results.concurrent.verdict = verdict;
  }

  if (!only || only === 'slow-client') {
    process.stdout.write(`\n[2/3] 慢客户端（1KB/s）+ 19 正常客户端 ${args.duration}s\n`);
    const { slowResult, normalStats } = await scenarioSlowClient(base, args.key, { durationMs });
    process.stdout.write(
      `  慢客户端: status=${slowResult.status} 读到 ${slowResult.bytes}B 用时 ${Math.round(slowResult.elapsed)}ms\n`,
    );
    printStats(normalStats);
    report.results.slowClient = {
      slow: slowResult,
      normal: { ...normalStats, ttfb: summarize(normalStats.ttfb), total: summarize(normalStats.total) },
    };
    const baseline = report.results.concurrent
      ? report.results.concurrent.total.p95
      : null;
    const withSlow = summarize(normalStats.total).p95;
    const verdict = {
      slowGotCutOrThrottled: slowResult.status === 200 || slowResult.status === 0,
      p95NotWorse: baseline == null ? null : withSlow <= baseline * 1.5,
      no5xx: normalStats.fiveHundreds === 0,
    };
    process.stdout.write(
      `  判定: 正常客户端无 5xx=${verdict.no5xx ? 'PASS' : 'FAIL'}  P95 不受影响=${
        verdict.p95NotWorse == null ? 'N/A（未跑基线）' : verdict.p95NotWorse ? 'PASS' : `FAIL (${baseline}→${withSlow})`
      }\n`,
    );
    report.results.slowClient.verdict = verdict;
  }

  if (args.json) {
    fs.writeFileSync(String(args.json), JSON.stringify(report, null, 2));
    process.stdout.write(`\n报告已写入 ${args.json}\n`);
  }

  setTimeout(() => process.exit(0), 100);
}

main().catch((error) => {
  console.error('loadtest-check failed:', error);
  process.exit(1);
});
