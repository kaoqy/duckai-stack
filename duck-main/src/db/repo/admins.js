'use strict';

/**
 * 管理员账号仓储。仅存 password_hash（scrypt，见 auth/password.js）。
 * setup 只能成功一次：用 `INSERT ... SELECT ... WHERE NOT EXISTS` 让并发 setup 也只有一个赢家。
 */

const { getDb, nowMs } = require('../index');

function count() {
  const row = getDb().sqlite.get('SELECT COUNT(*) AS n FROM admin_user');
  return row ? Number(row.n) : 0;
}

function exists() {
  return count() > 0;
}

function getById(id) {
  return getDb().sqlite.get(
    'SELECT id, username, password_hash, created_at, updated_at, password_changed_at FROM admin_user WHERE id = ?',
    [Number(id)],
  );
}

function findByUsername(username) {
  return getDb().sqlite.get(
    'SELECT id, username, password_hash, created_at, updated_at, password_changed_at FROM admin_user WHERE username = ?',
    [String(username)],
  );
}

/**
 * 创建第一个管理员。返回插入的行；已存在管理员时返回 null（不抛错，路由据此回 403）。
 */
function createFirst({ username, password_hash, now = nowMs() } = {}) {
  const state = getDb();
  const result = state.sqlite.run(
    `INSERT INTO admin_user (username, password_hash, created_at, updated_at)
     SELECT ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM admin_user)`,
    [String(username), String(password_hash), now, now],
  );
  if (!result.changes) return null;
  return getById(Number(result.lastInsertRowid));
}

function updatePassword(id, password_hash, now = nowMs()) {
  const state = getDb();
  state.sqlite.run(
    'UPDATE admin_user SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?',
    [String(password_hash), now, now, Number(id)],
  );
  return getById(id);
}

module.exports = { count, exists, getById, findByUsername, createFirst, updatePassword };
