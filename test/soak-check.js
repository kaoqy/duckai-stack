'use strict';

/**
 * 内存浸泡（需求 §2.11 "RSS 30 分钟增长 < 20%"）。
 *
 *   node test/soak-check.js --url http://127.0.0.1:8906 --key sk-loadtest --duration 1800
 *
 * 做法：持续 N 并发流式请求，每 5s 采样一次被测服务的 RSS（取自它的 /health
 * 的 rssBytes 字段），输出趋势与增长率判定。
 *
 * 本机注意：iOS 沙箱里 node 以 worker 线程运行、被测服务与采样器/宿主共享同一
 * 进程，所以 RSS 绝对值偏大且包含宿主的开销；这里看的是**趋势**（首 10% 均值 →
 * 末 10% 均值），并在 README 里注明这一点。
 */

const fs = require('node:fs');

function parseArgs(argv) {
  const args = { url: 'http://127.0.0.1:8906', key: 'sk-loadtest', concurrency: 20, duration: 1800, intervalMs: 5000, json: null };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const name = item.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const next = argv[index + 1];
    if (next === undefined) continue;
    args[name] = /^\d+(\.\d+)?$/.test(next) ? Number(next) : next;
    index += 1;
  }
  return args;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function chatOnce(base, key, signal) {
  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: 'gpt-6-luna', messages: [{ role: 'user', content: 'soak' }], stream: true }),
    signal,
  });
  if (!response.ok) {
    await response.text().catch(() => '');
    return response.status;
  }
  const reader = response.body.getReader();
  while (true) {
    const { done } = await reader.read();
    if (done) break;
  }
  return 200;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = String(args.url).replace(/\/$/, '');
  const durationMs = Number(args.duration) * 1000;
  const samples = [];
  const statuses = {};
  let done = 0;

  const controller = new AbortController();
  const deadline = Date.now() + durationMs;

  const sampler = (async () => {
    while (!controller.signal.aborted) {
      try {
        const response = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${args.key}` } });
        const body = await response.json();
        if (body.rssBytes) samples.push({ t: Date.now(), rss: body.rssBytes, heap: body.heapUsedBytes, ...(body.queue || {}) });
      } catch (error) {
        /* 采样失败忽略 */
      }
      await wait(Number(args.intervalMs));
    }
  })();

  const workers = Array.from({ length: Number(args.concurrency) }, async () => {
    while (Date.now() < deadline && !controller.signal.aborted) {
      const status = await chatOnce(base, args.key, controller.signal).catch(() => 0);
      statuses[status] = (statuses[status] || 0) + 1;
      done += 1;
    }
  });

  const startedAt = Date.now();
  await Promise.all(workers);
  controller.abort();
  await sampler;

  const trim = Math.max(2, Math.round(samples.length * 0.1));
  const head = samples.slice(0, trim);
  const tail = samples.slice(-trim);
  const avg = (list, field) => (list.length ? list.reduce((sum, item) => sum + item[field], 0) / list.length : 0);
  const headRss = avg(head, 'rss');
  const tailRss = avg(tail, 'rss');
  const peakRss = Math.max(...samples.map((item) => item.rss));
  const growth = headRss ? ((tailRss - headRss) / headRss) * 100 : 0;
  // 本机 node 以 worker 线程运行，RSS 是宿主进程共享的，不能单看它；
  // JS heap 才是"被测服务自己"的内存（泄漏会先体现在这里）。
  const headHeap = avg(head, 'heap');
  const tailHeap = avg(tail, 'heap');
  const heapGrowth = headHeap ? ((tailHeap - headHeap) / headHeap) * 100 : 0;

  const report = {
    url: base,
    durationSec: Math.round((Date.now() - startedAt) / 1000),
    requests: done,
    statuses,
    samples: samples.length,
    rss: {
      headBytes: Math.round(headRss),
      tailBytes: Math.round(tailRss),
      peakBytes: peakRss,
      growthPercent: Number(growth.toFixed(2)),
    },
    heap: {
      headBytes: Math.round(headHeap),
      tailBytes: Math.round(tailHeap),
      growthPercent: Number(heapGrowth.toFixed(2)),
    },
    series: samples.map((item) => ({ t: item.t, rssMB: Number((item.rss / 1024 / 1024).toFixed(1)) })),
  };

  process.stdout.write(
    [
      `浸泡 ${report.durationSec}s，并发 ${args.concurrency}，完成 ${done} 个流式请求`,
      `状态分布: ${JSON.stringify(statuses)}`,
      `RSS 起始均值 ${(headRss / 1048576).toFixed(1)}MB → 结束均值 ${(tailRss / 1048576).toFixed(1)}MB，峰值 ${(peakRss / 1048576).toFixed(1)}MB`,
      `RSS 增长率: ${report.rss.growthPercent}%（阈值 20%）→ ${report.rss.growthPercent < 20 ? 'PASS' : 'FAIL'}（本机 RSS 与宿主共享，仅供参考）`,
      `JS heap 起始均值 ${(headHeap / 1048576).toFixed(2)}MB → 结束均值 ${(tailHeap / 1048576).toFixed(2)}MB`,
      `JS heap 增长率: ${report.heap.growthPercent}%（阈值 20%）→ ${report.heap.growthPercent < 20 ? 'PASS' : 'FAIL'}`,
      `采样点: ${samples.length}（每 ${args.intervalMs}ms）`,
    ].join('\n'),
  );

  if (args.json) {
    fs.writeFileSync(String(args.json), JSON.stringify(report, null, 2));
    process.stdout.write(`\n报告已写入 ${args.json}\n`);
  }
  setTimeout(() => process.exit(0), 100);
}

main().catch((error) => {
  console.error('soak-check failed:', error);
  process.exit(1);
});
