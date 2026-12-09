'use strict';

const { normalizeModelId } = require('../../models');

/**
 * request_log 仓储：只做埋点写入（批处理）和后台列表查询。
 * 统计聚合在 stats.js。
 */

const { getDb, nowMs } = require('../index');

const KINDS = new Set(['chat', 'image', 'other']);

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function normalizeKind(value) {
  const text = String(value || '').toLowerCase();
  return KINDS.has(text) ? text : 'other';
}

function normalize(row = {}) {
  return [
    Number(row.ts || nowMs()),
    row.request_id ? String(row.request_id) : null,
    row.method ? String(row.method).toUpperCase() : null,
    row.path ? String(row.path).slice(0, 300) : null,
    normalizeKind(row.kind),
    Math.round(num(row.status) === null ? 0 : num(row.status)),
    num(row.queue_ms),
    num(row.upstream_ms),
    num(row.total_ms),
    num(row.client_wait_ms),
    row.stream ? 1 : 0,
    Math.max(0, Math.round(num(row.retry_count) || 0)),
    num(row.key_id),
    row.key_name ? String(row.key_name).slice(0, 120) : null,
    num(row.proxy_id),
    row.model ? String(row.model).slice(0, 120) : null,
    row.error_code ? String(row.error_code).slice(0, 120) : null,
    row.err_msg ? String(row.err_msg).slice(0, 500) : null,
    num(row.prompt_chars),
    num(row.completion_chars),
    num(row.tokens_est),
    num(row.tokens_actual),
    num(row.resp_bytes),
  ];
}

const INSERT_SQL = `INSERT INTO request_log
  (ts, request_id, method, path, kind, status, queue_ms, upstream_ms, total_ms, client_wait_ms,
   stream, retry_count, key_id, key_name, proxy_id, model, error_code, err_msg,
   prompt_chars, completion_chars, tokens_est, tokens_actual, resp_bytes)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** 埋点写入：进批处理队列，立即返回。 */
function insert(row) {
  const state = getDb();
  return state.writer.write(INSERT_SQL, normalize(row));
}

function insertMany(rows) {
  const state = getDb();
  let queued = 0;
  for (const row of rows || []) {
    state.writer.write(INSERT_SQL, normalize(row));
    queued += 1;
  }
  return queued;
}

function buildFilter(options = {}) {
  const clauses = [];
  const params = [];
  if (options.since !== undefined && options.since !== null) {
    clauses.push('ts >= ?');
    params.push(Number(options.since));
  }
  if (options.until !== undefined && options.until !== null) {
    clauses.push('ts < ?');
    params.push(Number(options.until));
  }
  if (options.key_id !== undefined && options.key_id !== null && options.key_id !== '') {
    clauses.push('key_id = ?');
    params.push(Number(options.key_id));
  }
  if (options.kind) {
    clauses.push('kind = ?');
    params.push(normalizeKind(options.kind));
  }
  const status = options.status;
  if (status !== undefined && status !== null && status !== '') {
    const text = String(status).trim().toLowerCase();
    if (text === 'error' || text === 'errors' || text === 'fail') {
      clauses.push('status >= 400');
    } else if (text === 'ok' || text === 'success') {
      clauses.push('status < 400');
    } else if (/^[45]xx$/.test(text)) {
      clauses.push('status >= ? AND status < ?');
      params.push(Number(text[0]) * 100, (Number(text[0]) + 1) * 100);
    } else {
      const numeric = Number(text);
      if (Number.isFinite(numeric)) {
        clauses.push('status = ?');
        params.push(Math.round(numeric));
      }
    }
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    ts: row.ts,
    request_id: row.request_id,
    method: row.method,
    kind: row.kind,
    path: row.path,
    status: row.status,
    queue_ms: row.queue_ms,
    upstream_ms: row.upstream_ms,
    total_ms: row.total_ms,
    client_wait_ms: row.client_wait_ms,
    stream: Boolean(row.stream),
    retry_count: row.retry_count,
    key_id: row.key_id,
    key_name: row.key_name,
    proxy_id: row.proxy_id,
    model: row.model ? normalizeModelId(row.model) : null,
    error_code: row.error_code,
    err_msg: row.err_msg,
    tokens_est: row.tokens_est,
    resp_bytes: row.resp_bytes,
  };
}

function list(options = {}) {
  const state = getDb();
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const { where, params } = buildFilter(options);
  const totalRow = state.sqlite.get(`SELECT COUNT(*) AS n FROM request_log${where}`, params);
  const rows = state.sqlite.all(
    `SELECT * FROM request_log${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  return { items: rows.map(toPublic), total: totalRow ? Number(totalRow.n) : 0 };
}

function count(options = {}) {
  const state = getDb();
  const { where, params } = buildFilter(options);
  const row = state.sqlite.get(`SELECT COUNT(*) AS n FROM request_log${where}`, params);
  return row ? Number(row.n) : 0;
}

module.exports = { insert, insertMany, list, count, toPublic, buildFilter, INSERT_SQL, normalize };
