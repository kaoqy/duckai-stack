'use strict';

/**
 * api_key 仓储。
 *
 * 安全约定（提示词 §4.2）：
 *   - 只存 sha256(key) 十六进制；明文只在 create() 返回一次。
 *   - 展示用 prefix 是掩码（sk-1a2b3c…9f0e），不含完整明文。
 *   - 配额按 **UTC 日** 计数；写入走批处理队列，鉴权路径不阻塞。
 */

const crypto = require('node:crypto');
const { getDb, nowMs, todayUTC, sha256hex } = require('../index');

const KEY_PREFIX = 'sk-';
const DEFAULT_BYTES = 24;

/** 运行时配额叠加层：DB 里的 quota_used_today 有 200ms 批处理延迟，
 *  高并发下同一进程内必须用内存计数串起来，否则会超额放行。 */
let overlay = { epoch: -1, day: '', counts: new Map() };

function overlayFor(epoch, day) {
  if (overlay.epoch !== epoch || overlay.day !== day) {
    overlay = { epoch, day, counts: new Map() };
  }
  return overlay.counts;
}

function resetRuntimeState() {
  overlay = { epoch: -1, day: '', counts: new Map() };
}

function hashKey(plaintext) {
  return sha256hex(plaintext);
}

function generateKey(bytes = DEFAULT_BYTES) {
  return `${KEY_PREFIX}${crypto.randomBytes(bytes).toString('hex')}`;
}

/** 展示掩码：前 8 位 + 省略号 + 后 4 位。日志和后台列表都用它。 */
function maskKey(plaintext) {
  const text = String(plaintext || '');
  if (text.length <= 12) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 8)}…${text.slice(-4)}`;
}

function isExpired(row, now = nowMs()) {
  return row && row.expires_at !== null && row.expires_at !== undefined && Number(row.expires_at) <= now;
}

/** 剩余秒数到今天 UTC 0 点（429 的 Retry-After）。 */
function secondsUntilUTCMidnight(now = nowMs()) {
  const dayMs = 86400000;
  const next = (Math.floor(now / dayMs) + 1) * dayMs;
  return Math.max(1, Math.ceil((next - now) / 1000));
}

function toPublic(row, now = nowMs()) {
  if (!row) return null;
  const today = todayUTC(now);
  const used = row.quota_day === today ? Number(row.quota_used_today || 0) : 0;
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    created_at: row.created_at,
    last_used_at: row.last_used_at === undefined ? null : row.last_used_at,
    quota_daily: row.quota_daily === undefined ? null : row.quota_daily,
    expires_at: row.expires_at === undefined ? null : row.expires_at,
    disabled: Boolean(row.disabled),
    request_count: Number(row.request_count || 0),
    quota_used_today: used,
    // 便于前端直接渲染状态（契约里没列，属于附加只读字段）
    expired: isExpired(row, now),
    quota_remaining: row.quota_daily === null || row.quota_daily === undefined
      ? null
      : Math.max(0, Number(row.quota_daily) - used),
  };
}

function list(options = {}) {
  const state = getDb();
  const q = options.q === undefined || options.q === null ? '' : String(options.q).trim();
  const limit = Math.min(500, Math.max(1, Number(options.limit) || 200));
  let rows;
  if (q) {
    const like = `%${q}%`;
    rows = state.sqlite.all(
      'SELECT * FROM api_key WHERE name LIKE ? OR prefix LIKE ? ORDER BY created_at DESC, id DESC LIMIT ?',
      [like, like, limit],
    );
  } else {
    rows = state.sqlite.all('SELECT * FROM api_key ORDER BY created_at DESC, id DESC LIMIT ?', [limit]);
  }
  return rows.map((row) => toPublic(row));
}

function get(id) {
  const state = getDb();
  return state.sqlite.get('SELECT * FROM api_key WHERE id = ?', [Number(id)]);
}

function getPublic(id, now = nowMs()) {
  return toPublic(get(id), now);
}

function findByHash(hash) {
  const state = getDb();
  if (!hash) return null;
  return state.sqlite.get('SELECT * FROM api_key WHERE key_hash = ?', [String(hash)]);
}

function create({ name, quota_daily = null, expires_at = null, now = nowMs() } = {}) {
  const state = getDb();
  const plaintext = generateKey();
  const prefix = maskKey(plaintext);
  const result = state.sqlite.run(
    `INSERT INTO api_key (name, key_hash, prefix, created_at, quota_daily, expires_at, disabled, request_count, quota_used_today)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0)`,
    [String(name), hashKey(plaintext), prefix, now, quota_daily, expires_at],
  );
  return { id: Number(result.lastInsertRowid), plaintext, prefix };
}

const PATCHABLE = new Set(['name', 'disabled', 'quota_daily', 'expires_at']);

function update(id, patch = {}) {
  const state = getDb();
  const sets = [];
  const params = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!PATCHABLE.has(key)) continue;
    sets.push(`${key} = ?`);
    params.push(key === 'disabled' ? (value ? 1 : 0) : value);
  }
  if (!sets.length) return getPublic(id);
  state.sqlite.run(`UPDATE api_key SET ${sets.join(', ')} WHERE id = ?`, [...params, Number(id)]);
  return getPublic(id);
}

function remove(id) {
  const state = getDb();
  const result = state.sqlite.run('DELETE FROM api_key WHERE id = ?', [Number(id)]);
  return result.changes > 0;
}

function resetQuota(id, now = nowMs()) {
  const state = getDb();
  state.sqlite.run('UPDATE api_key SET quota_used_today = 0, quota_day = ? WHERE id = ?', [
    todayUTC(now),
    Number(id),
  ]);
  if (overlay.counts && overlay.counts.delete) overlay.counts.delete(Number(id));
  return getPublic(id, now);
}

/** 只更新 last_used_at / 累计请求数（走批处理，不阻塞）。 */
function touch(id, now = nowMs()) {
  const state = getDb();
  state.writer.write('UPDATE api_key SET last_used_at = ?, request_count = request_count + 1 WHERE id = ?', [
    now,
    Number(id),
  ]);
}

/**
 * 配额 + 计数的一次性检查（鉴权中间件调用一次）。
 * 返回 {ok:true, used, quota} / {ok:false, reason:'quota', used, quota, retryAfter}
 */
function consume(id, options = {}) {
  const state = getDb();
  const now = options.now || nowMs();
  const day = todayUTC(now);
  const row = state.sqlite.get(
    'SELECT id, quota_daily, quota_day, quota_used_today FROM api_key WHERE id = ?',
    [Number(id)],
  );
  if (!row) return { ok: false, reason: 'not_found' };
  const quota = row.quota_daily === null || row.quota_daily === undefined ? null : Number(row.quota_daily);
  const counts = overlayFor(state.epoch, day);
  let used = counts.has(row.id)
    ? counts.get(row.id)
    : row.quota_day === day
      ? Number(row.quota_used_today || 0)
      : 0;
  if (quota !== null && used >= quota) {
    return { ok: false, reason: 'quota', used, quota, retryAfter: secondsUntilUTCMidnight(now) };
  }
  used += 1;
  counts.set(row.id, used);
  state.writer.write(
    `UPDATE api_key
        SET last_used_at = ?, request_count = request_count + 1, quota_day = ?, quota_used_today = ?
      WHERE id = ?`,
    [now, day, used, row.id],
  );
  return { ok: true, used, quota };
}

module.exports = {
  hashKey,
  generateKey,
  maskKey,
  isExpired,
  secondsUntilUTCMidnight,
  toPublic,
  list,
  get,
  getPublic,
  findByHash,
  create,
  update,
  remove,
  resetQuota,
  touch,
  consume,
  resetRuntimeState,
};
