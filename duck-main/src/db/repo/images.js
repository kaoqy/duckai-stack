'use strict';

const { normalizeModelId } = require('../../models');

/**
 * image_asset 仓储（提示词 §4.4）。
 *
 * 图片本身在 duck-main/output/，这里只存元数据；读文件必须通过 /admin/api/images/:id/raw，
 * 由路由层按 DB 里的 file 名解析，禁止把 output/ 静态暴露。
 *
 * 写入用同步 run（不是批处理）：生成图片本来就是低频 + 慢操作，一次 insert 是微秒级，
 * 而"生成完立刻打开画廊"必须能立刻看到，不能等 200ms 的批处理窗口。
 */

const { getDb, nowMs } = require('../index');

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function toPublic(row) {
  if (!row) return null;
  return {
    id: row.id,
    file: row.file,
    prompt: row.prompt,
    model: row.model ? normalizeModelId(row.model) : null,
    width: row.width,
    height: row.height,
    key_id: row.key_id,
    proxy_id: row.proxy_id,
    created_at: row.created_at,
    // 附加字段（列表页缩略信息用）
    bytes: row.bytes,
    mime: row.mime,
    origin: row.origin,
    duration_ms: row.duration_ms,
  };
}

function insert(row = {}) {
  const state = getDb();
  const result = state.sqlite.run(
    `INSERT INTO image_asset (file, prompt, model, width, height, bytes, mime, origin, key_id, proxy_id, duration_ms, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      String(row.file),
      row.prompt === undefined ? null : row.prompt,
      row.model === undefined ? null : row.model,
      num(row.width),
      num(row.height),
      num(row.bytes),
      row.mime === undefined ? null : row.mime,
      row.origin === undefined ? null : row.origin,
      num(row.key_id),
      num(row.proxy_id),
      num(row.duration_ms),
      Number(row.created_at || nowMs()),
    ],
  );
  return Number(result.lastInsertRowid);
}

/**
 * 历史文件回填（§4.4：无元数据的历史文件按文件名回填，prompt 标"未知"）。
 * 已存在则什么都不做。
 */
function ensure({ file, now = nowMs() } = {}) {
  const state = getDb();
  const result = state.sqlite.run(
    `INSERT OR IGNORE INTO image_asset (file, prompt, model, created_at)
     VALUES (?, ?, ?, ?)`,
    [String(file), '未知', null, now],
  );
  return result.changes > 0;
}

function get(id) {
  return getDb().sqlite.get('SELECT * FROM image_asset WHERE id = ?', [Number(id)]);
}

function getByFile(file) {
  return getDb().sqlite.get('SELECT * FROM image_asset WHERE file = ?', [String(file)]);
}

function buildFilter(options = {}) {
  const clauses = [];
  const params = [];
  if (options.key_id !== undefined && options.key_id !== null && options.key_id !== '') {
    clauses.push('key_id = ?');
    params.push(Number(options.key_id));
  }
  if (options.model) {
    clauses.push('model = ?');
    params.push(String(options.model));
  }
  if (options.from !== undefined && options.from !== null && options.from !== '') {
    clauses.push('created_at >= ?');
    params.push(Number(options.from));
  }
  if (options.to !== undefined && options.to !== null && options.to !== '') {
    clauses.push('created_at <= ?');
    params.push(Number(options.to));
  }
  const q = options.q === undefined || options.q === null ? '' : String(options.q).trim();
  if (q) {
    clauses.push('(prompt LIKE ? OR file LIKE ?)');
    params.push(`%${q}%`, `%${q}%`);
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', params };
}

function list(options = {}) {
  const state = getDb();
  const limit = Math.min(200, Math.max(1, Number(options.limit) || 50));
  const offset = Math.max(0, Number(options.offset) || 0);
  const { where, params } = buildFilter(options);
  const totalRow = state.sqlite.get(`SELECT COUNT(*) AS n FROM image_asset${where}`, params);
  const rows = state.sqlite.all(
    `SELECT * FROM image_asset${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  return { items: rows.map(toPublic), total: totalRow ? Number(totalRow.n) : 0 };
}

function count() {
  const row = getDb().sqlite.get('SELECT COUNT(*) AS n FROM image_asset');
  return row ? Number(row.n) : 0;
}

function remove(id) {
  const result = getDb().sqlite.run('DELETE FROM image_asset WHERE id = ?', [Number(id)]);
  return result.changes > 0;
}

function files() {
  return getDb().sqlite.all('SELECT file FROM image_asset').map((row) => row.file);
}

module.exports = { insert, ensure, get, getByFile, list, count, remove, files, toPublic, buildFilter };
