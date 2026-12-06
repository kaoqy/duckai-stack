#!/usr/bin/env node
'use strict';

/**
 * scripts/loadtest.js — 纯 Node.js（内置 undici / global fetch）流式压测工具。
 *
 * 不引入任何第三方依赖，也不引入原生模块：`node scripts/loadtest.js` 即可跑。
 *
 * 它做四件事：
 *   1) N 个并发 worker 持续 M 秒打 `POST /v1/chat/completions`（stream:true），
 *      统计 QPS、成功数、5xx、429（以及 429 是否带 Retry-After）、
 *      TTFB（首字节）与总时长的 P50/P95、流是否被截断、RSS 增长；
 *   2) `--slow-client`：额外 1 个（或 n 个）以 1KB/s 读取的慢客户端，
 *      与正常客户端分开统计，用来验证"一个慢客户端不影响其他客户端 P95"；
 *   3) 可选 `--no-stream`：打非流式请求，用于对比；
 *   4) 结束时打印人读的表 + 可选的机器可读 JSON（--json path）。
 *
 * RSS 口径：
 *   - `--rss-url`（推荐）轮询目标进程暴露的 RSS（/metrics 或 /health 里的 rss 字段），
 *     这样量的是**被测服务**的内存；docs/OPS.md 里说明 duck-main 的 /metrics 字段；
 *   - 没给 --rss-url 时退化为量压测进程自己的 RSS，只用于检查工具本身不泄漏。
 *
 * 用法示例：
 *   node scripts/loadtest.js --url http://127.0.0.1:8899/v1/chat/completions \
 *     --api-key sk-xxx --concurrency 20 --duration 300
 *   node scripts/loadtest.js --concurrency 20 --duration 30 --slow-client
 *   node scripts/loadtest.js -c 20 -d 30 --rss-url http://127.0.0.1:8899/metrics --strict
 *
 * 关键参数：
 *   --url <url>            目标地址（默认 http://127.0.0.1:8899/v1/chat/completions）
 *   --concurrency, -c <n>  正常客户端并发数（默认 20）
 *   --duration, -d <s>     持续秒数（默认 30）
 *   --slow-client          启用 1 个 1KB/s 的慢客户端（与正常客户端分开统计）
 *   --slow-clients <n>     慢客户端数量（默认 0；--slow-client 等价于 1）
 *   --slow-rate <bytes/s>  慢客户端读取速率（默认 1024）
 *   --api-key <key>        Bearer token（也可用环境变量 LOADTEST_API_KEY）
 *   --model <name>         请求里的 model（默认 gpt-6-luna）
 *   --stream / --no-stream 是否用流式（默认流式）
 *   --timeout-ms <ms>      单请求客户端超时（默认 600000）
 *   --drain-ms <ms>        到期后等在飞请求自然收尾的时间，之后才硬断（默认 10000）
 *   --rss-url <url>        轮询目标进程 RSS 的地址（如 http://127.0.0.1:8899/metrics）
 *   --json <path>          把汇总写成 JSON
 *   --strict               有 5xx / 截断 / 429 缺 Retry-After 时以退出码 1 结束
 *   --progress-ms <ms>     进度行间隔（默认 5000；0=关闭）
 *
 * 判定口径（与 docs/LOADTEST.md 一致）：
 *   - 5xx 必须为 0（上游故障场景除外，见 loadtest-upstream-fault.sh）；
 *   - 429 只允许出现在"队列满/排队超时"场景，且必须带 Retry-After；
 *   - 2xx 流式响应必须以 `data: [DONE]` 结束，否则记 truncated；
 *   - RSS 增长 = (峰值-起始)/起始，5 分钟压测要求 < 20%（30 分钟观察用 --duration 1800）。
 */

const { performance } = require('node:perf_hooks');

// ---------------------------------------------------------------------------
// 参数解析
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function has(flag) {
  return argv.includes(`--${flag}`);
}
function opt(name, alias, def) {
  const names = [`--${name}`].concat(alias ? [`--${alias}`] : []);
  for (let i = 0; i < argv.length; i++) {
    if (names.includes(argv[i])) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) return true;
      return v;
    }
  }
  return def;
}
function num(v, def) {
  if (v === undefined || v === true) return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

const CFG = {
  url: String(opt('url', null, 'http://127.0.0.1:8899/v1/chat/completions')),
  concurrency: Math.max(1, Math.trunc(num(opt('concurrency', 'c', 20), 20))),
  durationS: Math.max(1, num(opt('duration', 'd', 30), 30)),
  slowClients: has('slow-client') ? 1 : Math.max(0, Math.trunc(num(opt('slow-clients', null, 0), 0))),
  slowRate: Math.max(1, num(opt('slow-rate', null, 1024), 1024)),
  apiKey: opt('api-key', null, process.env.LOADTEST_API_KEY || ''),
  model: String(opt('model', null, 'gpt-6-luna')),
  stream: has('no-stream') ? false : true,
  timeoutMs: Math.max(1000, num(opt('timeout-ms', null, 600000), 600000)),
  drainMs: Math.max(0, num(opt('drain-ms', null, 10000), 10000)),
  rssUrl: opt('rss-url', null, null),
  json: opt('json', null, null),
  strict: has('strict'),
  progressMs: Math.max(0, num(opt('progress-ms', null, 5000), 5000)),
  prompt: String(
    opt('prompt', null, '压力测试：用一句话介绍你自己，然后逐条列出 5 个要点。')
  ),
};

if (CFG.apiKey === true) CFG.apiKey = '';
if (CFG.rssUrl === true) CFG.rssUrl = null;

// ---------------------------------------------------------------------------
// 统计工具
// ---------------------------------------------------------------------------
function pct(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}
function fmt(v, digits = 1) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '-';
  return v.toFixed(digits);
}
function signedPct(v) {
  if (v === null || !Number.isFinite(v)) return "-";
  return (v >= 0 ? "+" : "") + v.toFixed(1) + "%";
}
function mb(bytes) {
  return bytes / 1024 / 1024;
}

class Bucket {
  constructor(label) {
    this.label = label;
    this.ok = 0;
    this.fail5xx = 0;
    this.fail429 = 0;
    this.fail4xx = 0;
    this.other = 0;
    this.transport = 0;
    this.truncated = 0;
    this.timeouts = 0;
    this.aborted = 0;
    this.retryAfterMissing = 0;
    this.ttfb = [];
    this.total = [];
    this.status = new Map();
    this.samples = []; // 错误样本（最多 5 条）
    this.bytes = 0;
  }
  addStatus(code) {
    this.status.set(code, (this.status.get(code) || 0) + 1);
  }
  addError(msg) {
    if (this.samples.length < 5) this.samples.push(String(msg).slice(0, 240));
  }
  merge(o) {
    this.ok += o.ok;
    this.fail5xx += o.fail5xx;
    this.fail429 += o.fail429;
    this.fail4xx += o.fail4xx;
    this.other += o.other;
    this.transport += o.transport;
    this.truncated += o.truncated;
    this.timeouts += o.timeouts;
    this.aborted += o.aborted;
    this.retryAfterMissing += o.retryAfterMissing;
    this.ttfb.push(...o.ttfb);
    this.total.push(...o.total);
    this.bytes += o.bytes;
    for (const [k, v] of o.status) this.status.set(k, (this.status.get(k) || 0) + v);
    for (const s of o.samples) this.addError(s);
  }
  get requests() {
    return (
      this.ok +
      this.fail5xx +
      this.fail429 +
      this.fail4xx +
      this.other +
      this.transport +
      this.truncated
    );
  }
  summary() {
    const ttfb = this.ttfb.slice().sort((a, b) => a - b);
    const total = this.total.slice().sort((a, b) => a - b);
    return {
      label: this.label,
      requests: this.requests,
      ok: this.ok,
      fail5xx: this.fail5xx,
      fail429: this.fail429,
      fail429MissingRetryAfter: this.retryAfterMissing,
      fail4xx: this.fail4xx,
      other: this.other,
      transport: this.transport,
      truncated: this.truncated,
      clientTimeouts: this.timeouts,
      abortedAtStop: this.aborted,
      ttfbP50: pct(ttfb, 50),
      ttfbP95: pct(ttfb, 95),
      ttfbMax: ttfb.length ? ttfb[ttfb.length - 1] : null,
      totalP50: pct(total, 50),
      totalP95: pct(total, 95),
      bytes: this.bytes,
      statuses: Object.fromEntries([...this.status.entries()].sort((a, b) => a[0] - b[0])),
      errorSamples: this.samples,
    };
  }
}

// ---------------------------------------------------------------------------
// 目标进程 RSS 采集（--rss-url）
// ---------------------------------------------------------------------------
function findRssNumber(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 3) return null;
  for (const k of ['rss', 'rssBytes', 'rss_bytes', 'residentBytes', 'resident_bytes']) {
    if (Number.isFinite(obj[k])) return obj[k];
  }
  for (const k of ['memory', 'process', 'proc', 'system']) {
    if (obj[k] && typeof obj[k] === 'object') {
      const v = findRssNumber(obj[k], depth + 1);
      if (v !== null) return v;
    }
  }
  return null;
}

async function readTargetRss(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json, text/plain;q=0.9, */*;q=0.8' },
    signal: AbortSignal.timeout(3000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`rss-url HTTP ${res.status}`);
  try {
    const v = findRssNumber(JSON.parse(text));
    if (v !== null) return v;
  } catch {
    /* 非 JSON，走文本匹配（Prometheus 文本格式） */
  }
  const m =
    text.match(/process_resident_memory_bytes\s+([\d.e+]+)/i) ||
    text.match(/"?rss"?\s*[:=]\s*(\d+)/i);
  if (m) return Number(m[1]);
  throw new Error('rss-url: no rss field found');
}

// ---------------------------------------------------------------------------
// 单个请求
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => (ms > 0 ? setTimeout(r, ms) : r()));

function requestBody(cfg) {
  return JSON.stringify({
    model: cfg.model,
    stream: cfg.stream,
    messages: [{ role: 'user', content: cfg.prompt }],
  });
}

/**
 * 发一次请求并把结果写进 bucket。
 * @param {object} cfg 配置
 * @param {Bucket} bucket 目标统计桶
 * @param {boolean} slow 是否以 cfg.slowRate 节流读取
 * @param {AbortSignal} stopSignal 硬到期信号（到期后 abort 在飞请求）
 */
async function oneRequest(cfg, bucket, slow, stopSignal) {
  const t0 = performance.now();
  const ac = new AbortController();
  let clientTimedOut = false;
  const timer = setTimeout(() => {
    clientTimedOut = true;
    ac.abort();
  }, cfg.timeoutMs);
  const onStop = () => ac.abort();
  stopSignal.addEventListener('abort', onStop, { once: true });

  // abort 可能无法穿透正在阻塞的 reader.read()（本机 iOS node 实测如此），
  // 所以这里额外用一个 promise 与每次 read 竞速，保证 stop 一定能解开挂起。
  let stopReject = null;
  const stopPromise = new Promise((_, reject) => {
    stopReject = reject;
    if (stopSignal.aborted) {
      reject(Object.assign(new Error('loadtest stop'), { name: 'StopError' }));
      return;
    }
    stopSignal.addEventListener(
      'abort',
      () => reject(Object.assign(new Error('loadtest stop'), { name: 'StopError' })),
      { once: true }
    );
  });
  stopPromise.catch(() => {}); // 避免 unhandled rejection

  let status = 0;
  let ttfb = null;
  let sawDone = false;
  let bytes = 0;
  const headers = {
    'content-type': 'application/json',
    accept: cfg.stream ? 'text/event-stream' : 'application/json',
  };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;

  try {
    const res = await Promise.race([
      fetch(cfg.url, { method: 'POST', headers, body: requestBody(cfg), signal: ac.signal }),
      stopPromise,
    ]);
    status = res.status;
    bucket.addStatus(status);

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (res.status === 429) {
        bucket.fail429++;
        if (!res.headers.get('retry-after')) {
          bucket.retryAfterMissing++;
          bucket.addError(`429 without Retry-After: ${text.slice(0, 120)}`);
        }
      } else if (res.status >= 500) {
        bucket.fail5xx++;
        bucket.addError(`${status}: ${text.slice(0, 160)}`);
      } else if (status >= 400) {
        bucket.fail4xx++;
        bucket.addError(`${status}: ${text.slice(0, 160)}`);
      } else {
        bucket.other++;
      }
      return;
    }

    if (!res.body) {
      // 204 / 空 body：算成功但无字节。
      bucket.ok++;
      ttfb = performance.now() - t0;
      return;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let tail = '';
    while (true) {
      const chunk = await Promise.race([reader.read(), stopPromise]);
      if (chunk.done) break;
      if (ttfb === null) ttfb = performance.now() - t0;
      bytes += chunk.value.byteLength;
      const text = dec.decode(chunk.value, { stream: true });
      const probe = tail + text;
      if (probe.includes('[DONE]')) sawDone = true;
      tail = probe.slice(-64);
      if (slow) {
        // 按累计字节数节流，逼近 cfg.slowRate B/s。
        const target = (bytes / cfg.slowRate) * 1000;
        const el = performance.now() - t0;
        if (target > el) await sleep(target - el);
      }
    }
    bucket.bytes += bytes;
    if (cfg.stream && !sawDone) {
      bucket.truncated++;
      bucket.addError('stream ended without [DONE]');
    } else {
      bucket.ok++;
    }
  } catch (err) {
    if (err && err.name === 'StopError') {
      // 压测到期主动中止，属于预期收尾，不计入成功/失败/截断
      bucket.aborted++;
    } else if (stopSignal.aborted && !clientTimedOut) {
      // 全局到期后 abort 正在读的流：底层可能抛 AbortError 而不是 StopError，
      // 同样属于"我们主动收尾"，不能算成截断（否则每次压测末尾都会误报 truncated）。
      bucket.aborted++;
    } else if (clientTimedOut) {
      bucket.timeouts++;
      bucket.addError(`client timeout ${cfg.timeoutMs}ms`);
    } else if (status === 0) {
      bucket.transport++;
      bucket.addError(String((err && err.message) || err));
    } else {
      // 已经拿到 2xx 头但读流出错（服务端断流）
      bucket.truncated++;
      bucket.addError(`stream error after headers: ${(err && err.message) || err}`);
    }
  } finally {
    clearTimeout(timer);
    stopSignal.removeEventListener('abort', onStop);
    const totalMs = performance.now() - t0;
    if (ttfb !== null) {
      bucket.ttfb.push(ttfb);
      bucket.total.push(totalMs);
    }
  }
}

// ---------------------------------------------------------------------------
// worker 与主循环
// ---------------------------------------------------------------------------
async function worker(cfg, bucket, slow, stopSignal, deadline) {
  while (!stopSignal.aborted && performance.now() < deadline) {
    await oneRequest(cfg, bucket, slow, stopSignal);
  }
}

async function main() {
  const startedAt = Date.now();
  const deadline = performance.now() + CFG.durationS * 1000;

  // 看门狗：即便被测服务不返回、或某条流永远不结束，也不能让工具挂死。
  // 预算 = duration + drain + 60s 宽限；超时后打印已采集到的部分统计并 exit 3。
  const watchdogMs = (CFG.durationS * 1000) + CFG.drainMs + 60_000;
  const watchdog = setTimeout(() => {
    console.error(`\n[loadtest] WATCHDOG: 超过 ${(watchdogMs / 1000).toFixed(0)}s 仍未结束，强制退出（结果不完整）`);
    if (globalThis.__lbBuckets) {
      for (const [name, b] of Object.entries(globalThis.__lbBuckets)) {
        const s2 = b.summary();
        console.error(`[loadtest] partial ${name}: req=${s2.requests} ok=${s2.ok} 5xx=${s2.fail5xx} 429=${s2.fail429} trunc=${s2.truncated}`);
      }
    }
    process.exit(3);
  }, watchdogMs);

  console.log('== loadtest ==');
  console.log(`target        : ${CFG.url}`);
  console.log(`model         : ${CFG.model}  stream=${CFG.stream}`);
  console.log(
    `concurrency   : ${CFG.concurrency} normal + ${CFG.slowClients} slow` +
      (CFG.slowClients ? ` (${CFG.slowRate} B/s)` : '')
  );
  console.log(
    `duration      : ${CFG.durationS}s (+drain ${CFG.drainMs}ms)   timeout/req=${CFG.timeoutMs}ms`
  );
  if (CFG.rssUrl) console.log(`rss source    : ${CFG.rssUrl}`);
  console.log('');

  const clientRssStart = process.memoryUsage().rss;
  let clientRssPeak = clientRssStart;

  let targetRss = { start: null, peak: null, end: null, samples: 0, error: null };

  const normal = new Bucket('normal');
  const slowB = new Bucket('slow');
  globalThis.__lbBuckets = { normal, slow: slowB };
  const stopSignal = new AbortController();

  const sampler = setInterval(() => {
    clientRssPeak = Math.max(clientRssPeak, process.memoryUsage().rss);
  }, 250);

  // 目标进程 RSS 轮询
  let rssTimer = null;
  if (CFG.rssUrl) {
    const poll = async () => {
      try {
        const v = await readTargetRss(CFG.rssUrl);
        if (Number.isFinite(v)) {
          targetRss.samples++;
          if (targetRss.start === null) targetRss.start = v;
          targetRss.peak = targetRss.peak === null ? v : Math.max(targetRss.peak, v);
          targetRss.end = v;
        }
      } catch (err) {
        targetRss.error = String((err && err.message) || err);
      }
    };
    poll();
    rssTimer = setInterval(poll, 1000);
  }

  const progress = CFG.progressMs
    ? setInterval(() => {
        const el = (Date.now() - startedAt) / 1000;
        const done = normal.requests + slowB.requests;
        const rssNow = CFG.rssUrl ? targetRss.end : process.memoryUsage().rss;
        console.error(
          `[progress] t=${el.toFixed(1)}s req=${done} qps=${(done / el).toFixed(1)} ` +
            `5xx=${normal.fail5xx + slowB.fail5xx} 429=${normal.fail429 + slowB.fail429} ` +
            `rss=${rssNow ? mb(rssNow).toFixed(0) + 'MB' : 'n/a'}`
        );
      }, CFG.progressMs)
    : null;

  const jobs = [];
  for (let i = 0; i < CFG.concurrency; i++) {
    jobs.push(worker(CFG, normal, false, stopSignal.signal, deadline));
  }
  for (let i = 0; i < CFG.slowClients; i++) {
    jobs.push(worker(CFG, slowB, true, stopSignal.signal, deadline));
  }

  // deadline 只阻止开新请求；drainMs 之后才硬断在飞请求（否则收尾那批会被误记为截断）。
  const timer = setTimeout(() => stopSignal.abort(), CFG.durationS * 1000 + CFG.drainMs);
  await Promise.all(jobs);
  clearTimeout(timer);
  clearInterval(sampler);
  if (rssTimer) clearInterval(rssTimer);
  if (progress) clearInterval(progress);

  clearTimeout(watchdog);

  const clientRssEnd = process.memoryUsage().rss;
  clientRssPeak = Math.max(clientRssPeak, clientRssEnd);
  const wall = (Date.now() - startedAt) / 1000;

  const sn = normal.summary();
  const ss = slowB.summary();
  const totalReq = sn.requests + ss.requests;

  function growth(start, peak, end) {
    if (!start || !Number.isFinite(start)) return { peakPct: null, endPct: null };
    return {
      peakPct: ((peak - start) / start) * 100,
      endPct: ((end - start) / start) * 100,
    };
  }
  const clientGrowth = growth(clientRssStart, clientRssPeak, clientRssEnd);
  const targetGrowth =
    targetRss.start !== null
      ? growth(targetRss.start, targetRss.peak, targetRss.end)
      : { peakPct: null, endPct: null };
  const rssGrowth = targetRss.start !== null ? targetGrowth : clientGrowth;

  // ---- 人读汇总 ----
  function line(label, v) {
    console.log(`  ${label.padEnd(20, ' ')}${v}`);
  }
  console.log(`== summary (wall ${wall.toFixed(1)}s) ==`);
  line('requests', `${totalReq}`);
  line('QPS', (totalReq / wall).toFixed(2));
  line(
    'ok / 5xx / 429',
    `${sn.ok + ss.ok} / ${sn.fail5xx + ss.fail5xx} / ${sn.fail429 + ss.fail429}`
  );
  line(
    '4xx / transport',
    `${sn.fail4xx + ss.fail4xx} / ${sn.transport + ss.transport}`
  );
  line('truncated streams', `${sn.truncated + ss.truncated}`);
  line('aborted at stop', `${sn.abortedAtStop + ss.abortedAtStop}`);
  line('client timeouts', `${sn.clientTimeouts + ss.clientTimeouts}`);
  line('429 w/o Retry-After', `${sn.fail429MissingRetryAfter + ss.fail429MissingRetryAfter}`);
  line('statuses', JSON.stringify(mergeStatuses(sn.statuses, ss.statuses)));
  console.log('');
  console.log('  bucket     req     ok   5xx  429  trunc   ttfbP50  ttfbP95  totalP50 totalP95');
  for (const s of [sn, ss]) {
    if (s.label === 'slow' && CFG.slowClients === 0) continue;
    console.log(
      `  ${s.label.padEnd(9)}${String(s.requests).padStart(5)}` +
        `${String(s.ok).padStart(7)}${String(s.fail5xx).padStart(6)}` +
        `${String(s.fail429).padStart(5)}${String(s.truncated).padStart(7)}` +
        `${fmt(s.ttfbP50).padStart(10)}${fmt(s.ttfbP95).padStart(9)}` +
        `${fmt(s.totalP50).padStart(9)}${fmt(s.totalP95).padStart(9)}`
    );
  }
  console.log('');
  console.log('  (latency unit: ms; ttfb = 首字节延迟)');
  console.log('');
  if (targetRss.start !== null) {
    line('rss target start', `${mb(targetRss.start).toFixed(1)} MB`);
    line('rss target peak', `${mb(targetRss.peak).toFixed(1)} MB (${signedPct(targetGrowth.peakPct)})`);
    line('rss target end', `${mb(targetRss.end).toFixed(1)} MB (${signedPct(targetGrowth.endPct)})`);
    line('rss target samples', `${targetRss.samples}`);
  } else if (CFG.rssUrl) {
    line('rss target', `unavailable (${targetRss.error})`);
  }
  line('rss client start', `${mb(clientRssStart).toFixed(1)} MB`);
  line('rss client peak', `${mb(clientRssPeak).toFixed(1)} MB (${signedPct(clientGrowth.peakPct)})`);
  line('rss client end', `${mb(clientRssEnd).toFixed(1)} MB (${signedPct(clientGrowth.endPct)})`);
  if (sn.errorSamples.length) {
    console.log('');
    console.log('  error samples:');
    for (const s of sn.errorSamples) console.log(`    - ${s}`);
  }
  if (CFG.slowClients && ss.errorSamples.length) {
    for (const s of ss.errorSamples) console.log(`    - [slow] ${s}`);
  }

  // ---- 自动判定（口径可解释）----
  const checks = [];
  checks.push({
    name: 'no_5xx',
    pass: sn.fail5xx + ss.fail5xx === 0,
    detail: `5xx=${sn.fail5xx + ss.fail5xx}`,
  });
  checks.push({
    name: 'no_transport_errors',
    // 连接被拒/超时/中止：目标不可达时不能因为"没有任何 5xx"就判定通过。
    pass: sn.transport + ss.transport === 0,
    detail: `transport=${sn.transport + ss.transport}`,
  });
  checks.push({
    name: '429_has_retry_after',
    pass: sn.fail429MissingRetryAfter + ss.fail429MissingRetryAfter === 0,
    detail: `missing=${sn.fail429MissingRetryAfter + ss.fail429MissingRetryAfter}`,
  });
  checks.push({
    name: 'no_truncated_stream',
    pass: sn.truncated + ss.truncated === 0,
    detail: `truncated=${sn.truncated + ss.truncated}`,
  });
  checks.push({
    name: 'no_client_timeout',
    pass: sn.clientTimeouts + ss.clientTimeouts === 0,
    detail: `timeouts=${sn.clientTimeouts + ss.clientTimeouts}`,
  });
  checks.push({
    name: 'rss_growth_peak_lt_20pct',
    pass: rssGrowth.peakPct !== null && rssGrowth.peakPct < 20,
    detail:
      rssGrowth.peakPct === null
        ? 'rss unavailable'
        : `${targetRss.start !== null ? 'target' : 'client'} peak growth=${fmt(rssGrowth.peakPct)}%`,
  });
  console.log('');
  console.log('== checks ==');
  for (const c of checks) console.log(`  ${c.pass ? 'PASS' : 'FAIL'}  ${c.name}  (${c.detail})`);

  const result = {
    url: CFG.url,
    concurrency: CFG.concurrency,
    slowClients: CFG.slowClients,
    slowRate: CFG.slowRate,
    stream: CFG.stream,
    durationS: CFG.durationS,
    drainMs: CFG.drainMs,
    wallS: Number(wall.toFixed(2)),
    qps: Number((totalReq / wall).toFixed(3)),
    requests: totalReq,
    normal: sn,
    slow: CFG.slowClients ? ss : null,
    rss: {
      source: targetRss.start !== null ? CFG.rssUrl : 'client-process',
      available: targetRss.start !== null,
      error: targetRss.error,
      startMB: targetRss.start !== null ? Number(mb(targetRss.start).toFixed(2)) : null,
      peakMB: targetRss.start !== null ? Number(mb(targetRss.peak).toFixed(2)) : null,
      endMB: targetRss.start !== null ? Number(mb(targetRss.end).toFixed(2)) : null,
      targetGrowthPeakPct: targetGrowth.peakPct === null ? null : Number(targetGrowth.peakPct.toFixed(2)),
      targetGrowthEndPct: targetGrowth.endPct === null ? null : Number(targetGrowth.endPct.toFixed(2)),
      clientStartMB: Number(mb(clientRssStart).toFixed(2)),
      clientPeakMB: Number(mb(clientRssPeak).toFixed(2)),
      clientEndMB: Number(mb(clientRssEnd).toFixed(2)),
      clientGrowthPeakPct: clientGrowth.peakPct === null ? null : Number(clientGrowth.peakPct.toFixed(2)),
      clientGrowthEndPct: clientGrowth.endPct === null ? null : Number(clientGrowth.endPct.toFixed(2)),
    },
    checks,
    pass: checks.every((c) => c.pass),
    startedAt,
  };

  if (CFG.json) {
    const fs = require('node:fs');
    fs.writeFileSync(CFG.json, JSON.stringify(result, null, 2));
    console.log(`\n  json -> ${CFG.json}`);
  }
  if (CFG.strict && !result.pass) process.exitCode = 1;

  // 显式退出：fetch(undici) 的 keep-alive socket 可能让 Node 事件循环继续存活，
  // 在容器/CI 里表现为"跑完不退出"。这里直接退出，退出码与 --strict 一致。
  process.exit(process.exitCode || 0);
}

function mergeStatuses(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = (out[k] || 0) + v;
  return Object.fromEntries(Object.entries(out).sort((x, y) => Number(x[0]) - Number(y[0])));
}

main().catch((err) => {
  console.error('[loadtest] fatal:', err);
  process.exit(2);
});
