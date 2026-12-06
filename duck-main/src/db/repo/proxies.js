'use strict';

/**
 * proxy_node / proxy_health 仓储。
 *
 * 只负责持久化与展示；真正的连通性探测由 src/proxy（socks-proxy 负责）通过
 * services.proxy.check(id) 提供，路由层把结果写回 proxy_health。
 *
 * 对外 toPublic 永远不含密码（密码只在 raw 行里，供上游连接器使用）。
 */

const { getDb, nowMs } = require('../index');

const TYPES = new Set(['socks5', 'socks4', 'http']);
const DAY_MS = 86400000;

function normalizeType(value) {
  const text = String(value || 'socks5').toLowerCase();
  return TYPES.has(text) ? text : null;
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function toPublic(row, health, stats) {
  if (!row) return null;
  return {
    id: row.id,
    label: row.label,
    host: row.host,
    port: row.port,
    type: row.type,
    username: row.username || null,
    weight: Number(row.weight || 1),
    enabled: Boolean(row.enabled),
    created_at: row.created_at,
    updated_at: row.updated_at || null,
    health: health
      ? {
          ok: Boolean(health.ok),
          latency_ms: health.latency_ms === undefined ? null : health.latency_ms,
          checked_at: health.checked_at === undefined ? null : health.checked_at,
          error: health.error || null,
        }
      : { ok: null, latency_ms: null, checked_at: null, error: null },
    stats: stats || { requests: 0, successRate: null, avgLatencyMs: null, todayBytes: 0 },
  };
}

function latestHealth(proxyId) {
  return getDb().sqlite.get(
    'SELECT proxy_id, checked_at, ok, latency_ms, error FROM proxy_health WHERE proxy_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1',
    [Number(proxyId)],
  );
}

function statsFor(proxyId, now = nowMs()) {
  const state = getDb();
  const since = now - DAY_MS;
  const midnight = Math.floor(now / DAY_MS) * DAY_MS;
  const row = state.sqlite.get(
    `SELECT COUNT(*) AS requests,
            SUM(CASE WHEN status < 400 THEN 1 ELSE 0 END) AS ok,
            AVG(total_ms) AS avg_latency
       FROM request_log
      WHERE proxy_id = ? AND ts >= ?`,
    [Number(proxyId), since],
  );
  const bytesRow = state.sqlite.get(
    'SELECT SUM(COALESCE(resp_bytes, 0)) AS bytes FROM request_log WHERE proxy_id = ? AND ts >= ?',
    [Number(proxyId), midnight],
  );
  const requests = row ? Number(row.requests || 0) : 0;
  return {
    requests,
    successRate: requests ? Math.round((Number(row.ok || 0) / requests) * 10000) / 10000 : null,
    avgLatencyMs: row && row.avg_latency !== null && row.avg_latency !== undefined
      ? Math.round(Number(row.avg_latency) * 10) / 10
      : null,
    todayBytes: bytesRow ? Number(bytesRow.bytes || 0) : 0,
  };
}

function list(options = {}) {
  const state = getDb();
  const rows = state.sqlite.all('SELECT * FROM proxy_node ORDER BY id ASC');
  const now = options.now || nowMs();
  return rows
    .filter((row) => (options.includeDisabled === false ? Boolean(row.enabled) : true))
    .map((row) => toPublic(row, latestHealth(row.id), statsFor(row.id, now)));
}

/** 上游连接器用：含密码的原始行（不要直接返回给 HTTP）。 */
function listRaw(options = {}) {
  const state = getDb();
  const rows = state.sqlite.all('SELECT * FROM proxy_node ORDER BY id ASC');
  return options.enabledOnly === false ? rows : rows.filter((row) => Boolean(row.enabled));
}

function get(id) {
  return getDb().sqlite.get('SELECT * FROM proxy_node WHERE id = ?', [Number(id)]);
}

function getPublic(id) {
  const row = get(id);
  if (!row) return null;
  return toPublic(row, latestHealth(row.id), statsFor(row.id));
}

const PATCHABLE = new Set(['label', 'host', 'port', 'type', 'username', 'password', 'weight', 'enabled']);

function create(data = {}, now = nowMs()) {
  const state = getDb();
  const type = normalizeType(data.type);
  const result = state.sqlite.run(
    `INSERT INTO proxy_node (label, host, port, type, username, password, weight, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      String(data.label),
      String(data.host),
      Number(data.port),
      type || 'socks5',
      data.username === undefined || data.username === null || data.username === '' ? null : String(data.username),
      data.password === undefined || data.password === null ? null : String(data.password),
      Math.max(1, Math.round(num(data.weight) || 1)),
      data.enabled === false ? 0 : 1,
      now,
      now,
    ],
  );
  return getPublic(Number(result.lastInsertRowid));
}

function update(id, patch = {}, now = nowMs()) {
  const state = getDb();
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!PATCHABLE.has(key)) continue;
    if (key === 'enabled') {
      sets.push('enabled = ?');
      params.push(value ? 1 : 0);
    } else if (key === 'weight') {
      sets.push('weight = ?');
      params.push(Math.max(1, Math.round(num(value) || 1)));
    } else if (key === 'port') {
      sets.push('port = ?');
      params.push(Number(value));
    } else if (key === 'type') {
      const type = normalizeType(value);
      if (!type) continue;
      sets.push('type = ?');
      params.push(type);
    } else if (key === 'username' || key === 'password') {
      sets.push(`${key} = ?`);
      params.push(value === undefined || value === null || value === '' ? null : String(value));
    } else {
      sets.push(`${key} = ?`);
      params.push(String(value));
    }
  }
  if (!sets.length) return getPublic(id);
  sets.push('updated_at = ?');
  params.push(now);
  state.sqlite.run(`UPDATE proxy_node SET ${sets.join(', ')} WHERE id = ?`, [...params, Number(id)]);
  return getPublic(id);
}

function remove(id) {
  const result = getDb().sqlite.run('DELETE FROM proxy_node WHERE id = ?', [Number(id)]);
  return result.changes > 0;
}

/** 记录一次健康检查结果，并顺手清掉 30 天前的历史。 */
function setHealth(id, health = {}, now = nowMs()) {
  const state = getDb();
  const checkedAt = Number(health.checked_at || now);
  state.sqlite.run(
    'INSERT INTO proxy_health (proxy_id, checked_at, ok, latency_ms, error) VALUES (?, ?, ?, ?, ?)',
    [
      Number(id),
      checkedAt,
      health.ok ? 1 : 0,
      health.latency_ms === undefined || health.latency_ms === null ? null : Number(health.latency_ms),
      health.error ? String(health.error).slice(0, 300) : null,
    ],
  );
  state.sqlite.run('DELETE FROM proxy_health WHERE proxy_id = ? AND checked_at < ?', [
    Number(id),
    checkedAt - 30 * DAY_MS,
  ]);
  return latestHealth(id);
}

module.exports = {
  TYPES,
  normalizeType,
  toPublic,
  list,
  listRaw,
  get,
  getPublic,
  create,
  update,
  remove,
  setHealth,
  latestHealth,
  statsFor,
};
