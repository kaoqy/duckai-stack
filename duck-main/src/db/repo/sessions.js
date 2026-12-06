'use strict';

/**
 * 后台会话仓储。只存 sha256(token)，7 天过期（config admin.sessionDays）。
 * 改密码 -> removeOthers(userId, currentTokenHash)。
 */

const { getDb, nowMs } = require('../index');

function create({ token_hash, user_id, expires_at, created_at = nowMs(), ip = null, ua = null } = {}) {
  const state = getDb();
  const result = state.sqlite.run(
    `INSERT INTO admin_session (token_hash, user_id, created_at, expires_at, last_seen_at, ip, ua)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [String(token_hash), Number(user_id), created_at, Number(expires_at), created_at, ip, ua],
  );
  return Number(result.lastInsertRowid);
}

function findByTokenHash(token_hash) {
  if (!token_hash) return null;
  return getDb().sqlite.get(
    `SELECT s.id, s.token_hash, s.user_id, s.created_at, s.expires_at, s.last_seen_at, s.ip, s.ua,
            u.username, u.created_at AS user_created_at, u.password_changed_at
       FROM admin_session s
       JOIN admin_user u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    [String(token_hash)],
  );
}

function removeByTokenHash(token_hash) {
  const result = getDb().sqlite.run('DELETE FROM admin_session WHERE token_hash = ?', [String(token_hash)]);
  return result.changes > 0;
}

function removeForUser(user_id) {
  const result = getDb().sqlite.run('DELETE FROM admin_session WHERE user_id = ?', [Number(user_id)]);
  return result.changes;
}

/** 改密码后作废其它会话，保留当前这个。 */
function removeOthers(user_id, keep_token_hash) {
  const result = getDb().sqlite.run('DELETE FROM admin_session WHERE user_id = ? AND token_hash <> ?', [
    Number(user_id),
    String(keep_token_hash || ''),
  ]);
  return result.changes;
}

/**
 * 改密码后给"当前会话"盖新时间戳。
 *
 * getSession 会用 created_at 与 admin_user.password_changed_at 比较，把改密码之前
 * 建立的会话全部判死（多进程下 removeOthers 可能来不及）。当前会话必须保留，
 * 所以把它的 created_at 一起推到 password_changed_at 同一时刻。
 */
function stampAfterPasswordChange(token_hash, now = nowMs()) {
  if (!token_hash) return 0;
  const result = getDb().sqlite.run('UPDATE admin_session SET created_at = ? WHERE token_hash = ?', [
    Number(now),
    String(token_hash),
  ]);
  return result.changes;
}

function purgeExpired(now = nowMs()) {
  const result = getDb().sqlite.run('DELETE FROM admin_session WHERE expires_at <= ?', [now]);
  return result.changes;
}

function countForUser(user_id) {
  const row = getDb().sqlite.get('SELECT COUNT(*) AS n FROM admin_session WHERE user_id = ?', [Number(user_id)]);
  return row ? Number(row.n) : 0;
}

/** 会话最近活跃时间：节流写（最多每分钟一次），走批处理队列。 */
function touchLastSeen(id, now = nowMs(), minIntervalMs = 60000) {
  const state = getDb();
  const row = state.sqlite.get('SELECT last_seen_at FROM admin_session WHERE id = ?', [Number(id)]);
  if (!row) return false;
  if (row.last_seen_at && now - row.last_seen_at < minIntervalMs) return false;
  state.writer.write('UPDATE admin_session SET last_seen_at = ? WHERE id = ?', [now, Number(id)]);
  return true;
}

module.exports = {
  create,
  findByTokenHash,
  removeByTokenHash,
  removeForUser,
  removeOthers,
  stampAfterPasswordChange,
  purgeExpired,
  countForUser,
  touchLastSeen,
};
