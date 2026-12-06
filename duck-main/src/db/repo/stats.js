'use strict';

/**
 * 统计聚合（契约 §5 /admin/api/stats，提示词 §4.3）。
 *
 * 口径（每个数字都必须能解释）：
 *   - requests      : request_log 中 ts >= since 的行数（每个 HTTP 请求一行，重试不额外计行）
 *   - successRate   : status < 400 的比例，0..1（无请求时为 0）
 *   - p50Ms / p95Ms : total_ms 的实际样本，nearest-rank 百分位（第 ceil(p%*n) 个样本）
 *   - chatCount / imageCount : kind 计数
 *   - tokensEst     : 有上游 usage 时用真实 tokens，否则按字符估算（见调用方 tokens_est）；
 *                     只要有一行是估算的，estimated 就是 true
 *   - queueP95Ms    : queue_ms 的实际样本 P95（排队耗时，不含上游）
 *   - inflight/queueDepth/queueMax/lanes : 来自注入的 scheduler.snapshot()，缺失时给 0
 *   - upstreams     : 按 proxy_id 分组（null = 直连）请求数与成功率
 *   - series        : 按窗口分桶（1h→1min、24h→1h、7d→6h、30d→1d），
 *                     每桶 requests/errors(status>=400)/latencyP95
 */

const { getDb, nowMs } = require('../index');

const WINDOWS = {
  '1h': { ms: 3600000, bucketMs: 60000 },
  '24h': { ms: 86400000, bucketMs: 3600000 },
  '7d': { ms: 7 * 86400000, bucketMs: 6 * 3600000 },
  '30d': { ms: 30 * 86400000, bucketMs: 86400000 },
};

const DEFAULT_WINDOW = '24h';

function windowSpec(name) {
  return WINDOWS[String(name || '').trim()] || null;
}

function round(value, digits = 4) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}

function int(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.round(numeric) : 0;
}

/** nearest-rank 百分位。field 由内部白名单传入，不接受外部拼接。 */
function percentile(field, p, since, extraWhere = '') {
  const state = getDb();
  const where = `ts >= ?${extraWhere}`;
  const params = [since];
  const countRow = state.sqlite.get(
    `SELECT COUNT(*) AS n FROM request_log WHERE ${where} AND ${field} IS NOT NULL`,
    params,
  );
  const n = countRow ? Number(countRow.n) : 0;
  if (!n) return null;
  const rank = Math.min(n, Math.max(1, Math.ceil((p / 100) * n)));
  const row = state.sqlite.get(
    `SELECT ${field} AS v FROM request_log WHERE ${where} AND ${field} IS NOT NULL ORDER BY ${field} ASC LIMIT 1 OFFSET ?`,
    [...params, rank - 1],
  );
  return row ? Math.round(Number(row.v)) : null;
}

const FIELDS = { total_ms: 'total_ms', queue_ms: 'queue_ms' };

function schedulerView(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const lanes = snap.lanes && typeof snap.lanes === 'object' ? snap.lanes : {};
  const lane = (name) => {
    const entry = lanes[name] && typeof lanes[name] === 'object' ? lanes[name] : {};
    return { active: int(entry.active), waiting: int(entry.waiting), max: int(entry.max) };
  };
  const global = snap.global && typeof snap.global === 'object' ? snap.global : {};
  return {
    inflight: int(global.active),
    queueDepth: snap.queueDepth === undefined ? int(global.pending) : int(snap.queueDepth),
    queueMax: int(global.max),
    lanes: { chat: lane('chat'), image: lane('image') },
  };
}

function upstreams(since) {
  const state = getDb();
  const rows = state.sqlite.all(
    `SELECT proxy_id AS id,
            COUNT(*) AS requests,
            SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS ok
       FROM request_log
      WHERE ts >= ?
      GROUP BY proxy_id`,
    [since],
  );
  const nodes = state.sqlite.all('SELECT id, label, host, port FROM proxy_node');
  const byId = new Map(nodes.map((node) => [node.id, node]));

  const merged = new Map();
  for (const row of rows) {
    const id = row.id === null || row.id === undefined ? null : Number(row.id);
    const requests = Number(row.requests || 0);
    const node = id === null ? null : byId.get(id);
    merged.set(id, {
      id: id === null ? 'direct' : id,
      name: id === null ? '直连（无代理）' : node ? node.label || `${node.host}:${node.port}` : `已删除节点 #${id}`,
      requests,
      successRate: requests ? round(Number(row.ok || 0) / requests) : 0,
    });
  }
  // 配置了但窗口内没流量的节点也列出来（成功率 0 / 请求 0）
  for (const node of nodes) {
    if (merged.has(node.id)) continue;
    merged.set(node.id, {
      id: node.id,
      name: node.label || `${node.host}:${node.port}`,
      requests: 0,
      successRate: 0,
    });
  }
  return [...merged.values()].sort((a, b) => b.requests - a.requests);
}

function series(since, until, bucketMs) {
  const state = getDb();
  const rows = state.sqlite.all(
    `SELECT CAST(ts / ? AS INTEGER) AS bucket,
            COUNT(*) AS requests,
            SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
            SUM(CASE WHEN total_ms IS NOT NULL THEN 1 ELSE 0 END) AS latency_n
       FROM request_log
      WHERE ts >= ? AND ts < ?
      GROUP BY bucket
      ORDER BY bucket ASC`,
    [bucketMs, since, until],
  );
  const buckets = new Map();
  for (const row of rows) {
    const t = Number(row.bucket) * bucketMs;
    const requests = Number(row.requests || 0);
    const errors = Number(row.errors || 0);
    const latencyN = Number(row.latency_n || 0);
    let latencyP95 = null;
    if (latencyN > 0) {
      const rank = Math.min(latencyN, Math.max(1, Math.ceil(0.95 * latencyN)));
      const sample = state.sqlite.get(
        `SELECT total_ms FROM request_log
          WHERE ts >= ? AND ts < ? AND total_ms IS NOT NULL
          ORDER BY total_ms ASC LIMIT 1 OFFSET ?`,
        [t, t + bucketMs, rank - 1],
      );
      if (sample) latencyP95 = Math.round(Number(sample.total_ms));
    }
    buckets.set(t, { t, requests, errors, latencyP95 });
  }

  const first = Math.floor(since / bucketMs) * bucketMs;
  const out = [];
  for (let t = first; t < until; t += bucketMs) {
    out.push(buckets.get(t) || { t, requests: 0, errors: 0, latencyP95: null });
  }
  return out;
}

function query(options = {}) {
  const state = getDb();
  const windowName = options.window === undefined || options.window === null || options.window === ''
    ? DEFAULT_WINDOW
    : String(options.window);
  const spec = windowSpec(windowName);
  if (!spec) {
    const error = new Error(`不支持的统计窗口: ${windowName}`);
    error.status = 400;
    error.code = 'ERR_BAD_REQUEST';
    throw error;
  }
  const now = options.now || nowMs();
  const since = now - spec.ms;
  const view = schedulerView(options.snapshot);

  const totals = state.sqlite.get(
    `SELECT COUNT(*) AS requests,
            SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS ok,
            SUM(CASE WHEN kind = 'chat' THEN 1 ELSE 0 END) AS chat,
            SUM(CASE WHEN kind = 'image' THEN 1 ELSE 0 END) AS image,
            SUM(COALESCE(tokens_actual, tokens_est, 0)) AS tokens,
            SUM(CASE WHEN tokens_actual IS NULL AND tokens_est IS NOT NULL THEN 1 ELSE 0 END) AS estimated_rows,
            SUM(COALESCE(resp_bytes, 0)) AS bytes,
            SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
       FROM request_log
      WHERE ts >= ?`,
    [since],
  );

  const requests = totals ? Number(totals.requests || 0) : 0;
  const ok = totals ? Number(totals.ok || 0) : 0;
  const estimatedRows = totals ? Number(totals.estimated_rows || 0) : 0;

  return {
    window: windowName,
    from: since,
    to: now,
    bucketMs: spec.bucketMs,
    requests,
    successRate: requests ? round(ok / requests) : 0,
    p50Ms: percentile(FIELDS.total_ms, 50, since),
    p95Ms: percentile(FIELDS.total_ms, 95, since),
    chatCount: totals ? int(totals.chat) : 0,
    imageCount: totals ? int(totals.image) : 0,
    tokensEst: {
      value: totals ? int(totals.tokens) : 0,
      estimated: requests === 0 ? true : estimatedRows > 0,
    },
    queueP95Ms: percentile(FIELDS.queue_ms, 95, since),
    inflight: view.inflight,
    queueDepth: view.queueDepth,
    queueMax: view.queueMax,
    lanes: view.lanes,
    upstreams: upstreams(since),
    series: series(since, now, spec.bucketMs),
    // 附加口径字段（前端可忽略）
    bytes: totals ? int(totals.bytes) : 0,
    errors: totals ? int(totals.errors) : 0,
  };
}

module.exports = { query, windowSpec, WINDOWS, percentile, schedulerView, series, upstreams };
