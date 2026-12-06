'use strict';

/**
 * 统一 SQLite 驱动封装。
 *
 * 本机（iOS Node 沙箱，node v24）没有可用的原生扩展：better-sqlite3 能装但 dlopen 失败，
 * 因此优先用 Node 内置的 `node:sqlite`（DatabaseSync）；Docker 镜像里是 node:20，
 * 没有 `node:sqlite`，自动回退 better-sqlite3。
 *
 * 两者都是同步 API，语义几乎一致，差异收敛在这里：
 *   - 绑定参数：node:sqlite 不接受 boolean / undefined / Date / BigInt 之外的怪异类型，
 *     better-sqlite3 会偷偷把 boolean 转成 0/1。这里统一归一化。
 *   - 行对象：node:sqlite 返回 null 原型对象，统一转成普通对象。
 *   - 事务：better-sqlite3 有 db.transaction()，node:sqlite 没有，统一用 BEGIN/COMMIT/ROLLBACK。
 *   - lastInsertRowid：统一转 Number（64 位整数按 safe range 处理）。
 *
 * 对外接口：{ prepare(sql), run(sql, params), get(sql, params), all(sql, params),
 *            exec(sql), transaction(fn), close(), info() }
 */

const fs = require('node:fs');
const path = require('node:path');

/** 本进程实际可用的驱动。 */
function pickDriver(preferred) {
  const order = preferred
    ? [preferred, preferred === 'node:sqlite' ? 'better-sqlite3' : 'node:sqlite']
    : ['node:sqlite', 'better-sqlite3'];
  const errors = [];
  for (const name of order) {
    try {
      if (name === 'node:sqlite') {
        const mod = require('node:sqlite');
        if (mod && typeof mod.DatabaseSync === 'function') {
          return { name, DatabaseSync: mod.DatabaseSync, errors };
        }
        throw new Error('node:sqlite 没有 DatabaseSync');
      }
      if (name === 'better-sqlite3') {
        const Database = require('better-sqlite3');
        if (typeof Database !== 'function') throw new Error('better-sqlite3 导出不是构造函数');
        return { name, DatabaseSync: Database, errors };
      }
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  const detail = errors.length ? `（${errors.join('; ')}）` : '';
  throw new Error(`没有可用的 SQLite 驱动${detail}`);
}

function toNumber(value) {
  if (typeof value === 'bigint') {
    // 超过 safe integer 的时间戳不存在，转 Number 即可
    return Number(value);
  }
  return value;
}

/** 绑定参数归一化：boolean→0/1、undefined→null、Date→epoch ms、Uint8Array 保留。 */
function normalizeParams(params) {
  if (params === undefined || params === null) return [];
  if (!Array.isArray(params)) return normalizeParams([params]);
  return params.map((value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'bigint') return Number(value);
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    return value;
  });
}

function plainRow(row) {
  if (!row || typeof row !== 'object') return row;
  const proto = Object.getPrototypeOf(row);
  return proto === null || proto === Object.prototype ? Object.assign({}, row) : row;
}

function plainRows(rows) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(plainRow);
}

const MAX_CACHED_STATEMENTS = 512;

class SqliteDatabase {
  constructor(file, options = {}) {
    const { busyTimeoutMs = 5000, preferred } = options;
    this.file = file;
    this._stmts = new Map();
    this._depth = 0;
    this.closed = false;

    if (file && file !== ':memory:' && !file.startsWith('file:')) {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
    }

    const driver = pickDriver(preferred);
    this.driverName = driver.name;
    this.driverErrors = driver.errors;
    this._Database = driver.DatabaseSync;

    this.raw = new this._Database(file);
    this.raw.exec(`PRAGMA busy_timeout = ${Math.max(0, Number(busyTimeoutMs) || 0)}`);
    this.raw.exec('PRAGMA journal_mode = WAL');
    this.raw.exec('PRAGMA synchronous = NORMAL');
    this.raw.exec('PRAGMA foreign_keys = ON');
  }

  _prepare(sql) {
    if (this.closed) throw new Error('database is closed');
    let stmt = this._stmts.get(sql);
    if (stmt) return stmt;
    stmt = this.raw.prepare(sql);
    if (this._stmts.size >= MAX_CACHED_STATEMENTS) this._stmts.clear();
    this._stmts.set(sql, stmt);
    return stmt;
  }

  /** 预处理语句并绑定参数。返回 {run, get, all}，参数永远是数组。 */
  prepare(sql) {
    const stmt = this._prepare(sql);
    return {
      run: (params) => {
        const result = stmt.run(...normalizeParams(params));
        return { changes: Number(result.changes || 0), lastInsertRowid: toNumber(result.lastInsertRowid) };
      },
      get: (params) => plainRow(stmt.get(...normalizeParams(params))),
      all: (params) => plainRows(stmt.all(...normalizeParams(params))),
    };
  }

  run(sql, params) {
    return this.prepare(sql).run(params);
  }

  get(sql, params) {
    return this.prepare(sql).get(params);
  }

  all(sql, params) {
    return this.prepare(sql).all(params);
  }

  exec(sql) {
    if (this.closed) throw new Error('database is closed');
    this.raw.exec(sql);
  }

  /** 同步事务。fn 抛错则 ROLLBACK 并继续抛出。支持嵌套（内层复用外层事务）。 */
  transaction(fn) {
    if (this._depth > 0) return fn();
    this.exec('BEGIN IMMEDIATE');
    this._depth += 1;
    try {
      const result = fn();
      this.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.exec('ROLLBACK');
      } catch (rollbackError) {
        // 事务已经因为错误自动回滚时这里会再失败，忽略
      }
      throw error;
    } finally {
      this._depth -= 1;
    }
  }

  /** 读取 pragma（测试与 /readyz 诊断用）。 */
  pragma(name) {
    const row = this.raw.prepare(`PRAGMA ${name}`).get();
    if (!row) return undefined;
    const values = Object.values(row);
    return values.length === 1 ? values[0] : row;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this._stmts.clear();
    try {
      this.raw.close();
    } catch (error) {
      // 已关闭
    }
  }

  info() {
    return {
      file: this.file,
      driver: this.driverName,
      fallbackErrors: this.driverErrors && this.driverErrors.length ? this.driverErrors.slice() : undefined,
    };
  }
}

module.exports = { SqliteDatabase, pickDriver, normalizeParams, plainRow, plainRows };
