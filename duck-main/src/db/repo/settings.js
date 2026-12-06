'use strict';

/**
 * setting 仓储：后台改过的可调参数持久化（重启后仍生效）。
 *
 * value 以 JSON 文本存（"2000" / "true" / "\"info\""），读出来解码成 JS 值；
 * 解码失败时原样返回字符串，兼容手工写库。
 */

const { getDb, nowMs } = require('../index');

function encode(value) {
  try {
    return JSON.stringify(value);
  } catch (error) {
    return String(value);
  }
}

function decode(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch (error) {
    return text;
  }
}

function all() {
  const rows = getDb().sqlite.all('SELECT key, value, updated_at FROM setting ORDER BY key ASC');
  return rows.map((row) => ({ key: row.key, value: decode(row.value), updated_at: row.updated_at }));
}

/** 原始字符串行，供 config.loadDbOverrides 之类不需要解码的场合。 */
function rawAll() {
  return getDb().sqlite.all('SELECT key, value, updated_at FROM setting ORDER BY key ASC');
}

function get(key) {
  const row = getDb().sqlite.get('SELECT key, value, updated_at FROM setting WHERE key = ?', [String(key)]);
  return row ? { key: row.key, value: decode(row.value), updated_at: row.updated_at } : null;
}

function set(key, value, now = nowMs()) {
  getDb().sqlite.run(
    `INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [String(key), encode(value), now],
  );
  return get(key);
}

function remove(key) {
  const result = getDb().sqlite.run('DELETE FROM setting WHERE key = ?', [String(key)]);
  return result.changes > 0;
}

module.exports = { all, rawAll, get, set, remove, encode, decode };
