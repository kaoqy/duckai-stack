'use strict';

/**
 * 进程内指标（无第三方依赖）。
 *
 * - Counter：按 label 组合累加。
 * - Histogram：固定分桶，用于 P50/P95（桶内线性插值，足够做运维判断）。
 * - Gauge：由调度器/上游池定时 set。
 *
 * /metrics 同时支持 JSON（默认）与 Prometheus 文本（?format=prom 或 Accept 头含
 * text/plain）。导出的字段不含密钥、用户名等敏感信息。
 */

const HISTOGRAM_BUCKETS = {
  queue_wait_ms: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000, 60000],
  upstream_ms: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 40000, 60000, 120000, 300000],
  total_ms: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 40000, 60000, 120000, 300000, 600000],
  ttfb_ms: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 40000, 60000, 120000],
};

function labelKey(labels) {
  if (!labels) return '';
  const keys = Object.keys(labels).sort();
  return keys.map((key) => `${key}=${labels[key]}`).join(',');
}

function labelText(labels) {
  if (!labels) return '';
  return Object.entries(labels)
    .map(([key, value]) => `${key}="${String(value).replace(/"/g, '')}"`)
    .join(',');
}

class Counter {
  constructor(name, help) {
    this.name = name;
    this.help = help;
    this.values = new Map();
  }

  inc(labels, amount = 1) {
    const key = labelKey(labels);
    const entry = this.values.get(key);
    if (entry) entry.value += amount;
    else this.values.set(key, { labels, value: amount });
  }

  get(labels) {
    const entry = this.values.get(labelKey(labels));
    return entry ? entry.value : 0;
  }

  total() {
    let sum = 0;
    for (const entry of this.values.values()) sum += entry.value;
    return sum;
  }

  snapshot() {
    return [...this.values.values()].map((entry) => ({ labels: entry.labels || {}, value: entry.value }));
  }
}

class Histogram {
  constructor(name, help, buckets) {
    this.name = name;
    this.help = help;
    this.buckets = buckets;
    this.series = new Map();
  }

  observe(labels, value) {
    if (!Number.isFinite(value) || value < 0) return;
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = {
        labels,
        count: 0,
        sum: 0,
        counts: new Array(this.buckets.length).fill(0),
        max: 0,
      };
      this.series.set(key, entry);
    }
    entry.count += 1;
    entry.sum += value;
    if (value > entry.max) entry.max = value;
    for (let index = 0; index < this.buckets.length; index += 1) {
      if (value <= this.buckets[index]) {
        entry.counts[index] += 1;
        break;
      }
    }
  }

  percentile(labels, percentile) {
    const entry = this.series.get(labelKey(labels));
    if (!entry || entry.count === 0) return null;
    const target = Math.ceil((percentile / 100) * entry.count);
    let cumulative = 0;
    let previous = 0;
    for (let index = 0; index < this.buckets.length; index += 1) {
      cumulative += entry.counts[index];
      if (cumulative >= target) {
        const bucketSize = this.buckets[index] - previous;
        const inBucket = entry.counts[index] === 0 ? 0 : (target - (cumulative - entry.counts[index])) / entry.counts[index];
        return Math.round(previous + bucketSize * Math.max(0, Math.min(1, inBucket)));
      }
      previous = this.buckets[index];
    }
    return Math.round(entry.max);
  }

  aggregate(percentile) {
    let count = 0;
    let sum = 0;
    const counts = new Array(this.buckets.length).fill(0);
    let max = 0;
    for (const entry of this.series.values()) {
      count += entry.count;
      sum += entry.sum;
      max = Math.max(max, entry.max);
      for (let index = 0; index < counts.length; index += 1) counts[index] += entry.counts[index];
    }
    if (count === 0) return { count: 0, avg: null, p50: null, p95: null, p99: null, max: null };
    const pick = (pct) => {
      const target = Math.ceil((pct / 100) * count);
      let cumulative = 0;
      let previous = 0;
      for (let index = 0; index < counts.length; index += 1) {
        cumulative += counts[index];
        if (cumulative >= target) {
          const bucketSize = this.buckets[index] - previous;
          const inBucket =
            counts[index] === 0 ? 0 : (target - (cumulative - counts[index])) / counts[index];
          return Math.round(previous + bucketSize * Math.max(0, Math.min(1, inBucket)));
        }
        previous = this.buckets[index];
      }
      return Math.round(max);
    };
    return {
      count,
      avg: Math.round(sum / count),
      p50: pick(50),
      p95: pick(95),
      p99: pick(99),
      max: Math.round(max),
    };
  }

  snapshot() {
    return this.aggregate(95);
  }
}

class Gauge {
  constructor(name, help) {
    this.name = name;
    this.help = help;
    this.values = new Map();
  }

  set(labels, value) {
    this.values.set(labelKey(labels), { labels, value });
  }

  get(labels) {
    const entry = this.values.get(labelKey(labels));
    return entry ? entry.value : 0;
  }

  snapshot() {
    return [...this.values.values()].map((entry) => ({ labels: entry.labels || {}, value: entry.value }));
  }
}

const counters = {
  requests_total: new Counter('requests_total', 'HTTP 请求总数（按 lane 与状态码分类）'),
  queue_rejected_total: new Counter('queue_rejected_total', '队列拒绝数（满/超时/单 key 上限）'),
  retries_total: new Counter('retries_total', '上游重试次数'),
  breaker_open_total: new Counter('breaker_open_total', '熔断打开次数'),
  upstream_errors_total: new Counter('upstream_errors_total', '上游错误数（按 code）'),
  slow_client_total: new Counter('slow_client_total', '慢客户端被断开次数'),
  client_abort_total: new Counter('client_abort_total', '客户端断连次数'),
  sessions_total: new Counter('sessions_total', '上游会话累计成功/失败'),
};

const gauges = {
  inflight: new Gauge('inflight', '当前在飞请求数'),
  queue_depth: new Gauge('queue_depth', '当前排队请求数'),
  sessions_available: new Gauge('sessions_available', '可用上游会话数'),
  proxies_alive: new Gauge('proxies_alive', '存活 socks 节点数'),
  breaker_state: new Gauge('breaker_state', '熔断状态（0 关闭 / 1 半开 / 2 打开）'),
};

const histograms = {
  queue_wait_ms: new Histogram('queue_wait_ms', '排队等待时长', HISTOGRAM_BUCKETS.queue_wait_ms),
  upstream_ms: new Histogram('upstream_ms', '上游耗时', HISTOGRAM_BUCKETS.upstream_ms),
  total_ms: new Histogram('total_ms', '请求总耗时', HISTOGRAM_BUCKETS.total_ms),
  ttfb_ms: new Histogram('ttfb_ms', '首字节时长', HISTOGRAM_BUCKETS.ttfb_ms),
};

const startedAt = Date.now();

const metrics = {
  inc(name, labels, amount) {
    const counter = counters[name];
    if (counter) counter.inc(labels, amount);
  },
  counter(name) {
    return counters[name] ? counters[name].total() : 0;
  },
  observe(name, value, labels) {
    const histogram = histograms[name];
    if (histogram) histogram.observe(labels, value);
  },
  gauge(name, labels, value) {
    const gauge = gauges[name];
    if (gauge) gauge.set(labels, value);
  },
  percentile(name, percentile, labels) {
    const histogram = histograms[name];
    if (!histogram) return null;
    return labels ? histogram.percentile(labels, percentile) : histogram.aggregate(percentile).p95;
  },
  aggregate(name) {
    const histogram = histograms[name];
    return histogram ? histogram.aggregate(95) : null;
  },
  snapshot() {
    return {
      uptimeMs: Date.now() - startedAt,
      counters: Object.fromEntries(
        Object.entries(counters).map(([name, counter]) => [name, counter.snapshot()]),
      ),
      gauges: Object.fromEntries(Object.entries(gauges).map(([name, gauge]) => [name, gauge.snapshot()])),
      histograms: Object.fromEntries(
        Object.entries(histograms).map(([name, histogram]) => [name, histogram.aggregate(95)]),
      ),
    };
  },
  prometheus() {
    const lines = [];
    const escape = (text) => String(text);
    for (const counter of Object.values(counters)) {
      lines.push(`# HELP ${counter.name} ${escape(counter.help)}`);
      lines.push(`# TYPE ${counter.name} counter`);
      for (const entry of counter.snapshot()) {
        lines.push(`${counter.name}${entry.labels && Object.keys(entry.labels).length ? `{${labelText(entry.labels)}}` : ''} ${entry.value}`);
      }
    }
    for (const gauge of Object.values(gauges)) {
      lines.push(`# HELP ${gauge.name} ${escape(gauge.help)}`);
      lines.push(`# TYPE ${gauge.name} gauge`);
      for (const entry of gauge.snapshot()) {
        lines.push(`${gauge.name}${entry.labels && Object.keys(entry.labels).length ? `{${labelText(entry.labels)}}` : ''} ${entry.value}`);
      }
    }
    for (const histogram of Object.values(histograms)) {
      lines.push(`# HELP ${histogram.name} ${escape(histogram.help)}`);
      lines.push(`# TYPE ${histogram.name} summary`);
      const aggregate = histogram.aggregate(95);
      lines.push(`${histogram.name}{quantile="0.5"} ${aggregate.p50 == null ? 'NaN' : aggregate.p50}`);
      lines.push(`${histogram.name}{quantile="0.95"} ${aggregate.p95 == null ? 'NaN' : aggregate.p95}`);
      lines.push(`${histogram.name}{quantile="0.99"} ${aggregate.p99 == null ? 'NaN' : aggregate.p99}`);
      lines.push(`${histogram.name}_count ${aggregate.count}`);
      lines.push(`${histogram.name}_sum ${aggregate.avg == null ? 0 : aggregate.avg * aggregate.count}`);
    }
    return `${lines.join('\n')}\n`;
  },
  reset() {
    for (const counter of Object.values(counters)) counter.values.clear();
    for (const histogram of Object.values(histograms)) histogram.series.clear();
    for (const gauge of Object.values(gauges)) gauge.values.clear();
  },
  startedAt,
};

module.exports = { metrics, Counter, Histogram, Gauge, HISTOGRAM_BUCKETS };
