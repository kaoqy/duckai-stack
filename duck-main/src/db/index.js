'use strict';

/**
 * 数据库门面（契约 §3）。
 *
 *   const { openDatabase, db } = require('./src/db');
 *   openDatabase({ file, busyTimeoutMs });   // 建库 + PRAGMA + 迁移（幂等）
 *   db.get(sql, params) / db.all(...) / db.run(...)   // 同步读写（鉴权、少量配置）
 *   db.write(sql, params)   // 埋点：进批处理队列，200ms 或 50 条落库
 *   db.flush()              // 退出前同步 flush
 *   db.healthy()            // 最近一次批量写入是否成功（/readyz）
 *
 * 单进程单库：openDatabase 可以重复调用同一文件（幂等），换文件会先关闭旧库
 * （测试里这样用）。仓储层 `require('./repo')` 通过 getState() 拿到同一个实例。
 */

const crypto = require('node:crypto');
const { SqliteDatabase } = require('./driver');
const { BatchWriter } = require('./writer');
const { migrate } = require('./migrate');

const MIGRATIONS_DIR = require('node:path').join(__dirname, 'migrations');

let active = null;
let openEpoch = 0;
const openedStates = new Set();

/** 当前打开的库状态；未打开返回 null。仓储层用它做懒绑定。 */
function getState() {
  return active;
}

function getDb() {
  if (!active) throw new Error('数据库尚未打开：请先调用 openDatabase({file})');
  return active;
}

function nowMs() {
  return Date.now();
}

/** UTC 日（YYYY-MM-DD）；配额按 UTC 日计数。 */
function todayUTC(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

function sha256hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

/** 恒定时间字符串比较（长度不同也不泄露前缀长度）。 */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function toBool(value) {
  return value === true || value === 1 || value === '1';
}

class DatabaseFacade {
  constructor(state) {
    this._state = state;
  }

  get state() {
    return this._state;
  }

  get(sql, params) {
    return this._state.sqlite.get(sql, params);
  }

  all(sql, params) {
    return this._state.sqlite.all(sql, params);
  }

  run(sql, params) {
    return this._state.sqlite.run(sql, params);
  }

  exec(sql) {
    return this._state.sqlite.exec(sql);
  }

  write(sql, params) {
    return this._state.writer.write(sql, params);
  }

  flush() {
    return this._state.writer.flush();
  }

  healthy() {
    return this._state.writer.healthy();
  }

  pending() {
    return this._state.writer.pending;
  }

  transaction(fn) {
    return this._state.sqlite.transaction(fn);
  }

  migrate() {
    return migrate(this._state.sqlite, {
      dir: this._state.migrationsDir,
      logger: this._state.logger,
      now: this._state.now,
    });
  }

  pragma(name) {
    return this._state.sqlite.pragma(name);
  }

  info() {
    return {
      ...this._state.sqlite.info(),
      epoch: this._state.epoch,
      open: this._state.open,
      busyTimeoutMs: this._state.busyTimeoutMs,
      migrations: this._state.migrations,
    };
  }

  stats() {
    return { ...this._state.writer.stats(), info: this.info() };
  }

  close() {
    return closeDatabase();
  }

  isOpen() {
    return !!this._state.open;
  }
}

function openDatabase(options = {}) {
  if (!options || typeof options !== 'object') throw new Error('openDatabase 需要选项对象');
  const file = options.file || ':memory:';
  const busyTimeoutMs = Number(options.busyTimeoutMs || 5000);
  const flushMs = Number(options.flushMs || 200);
  const flushRows = Number(options.flushRows || 50);
  const capacity = Number(options.capacity || 10000);
  const logger = options.logger || null;
  const migrationsDir = options.migrationsDir || MIGRATIONS_DIR;
  const preferred = options.driver || options.preferredDriver;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  if (active) {
    if (active.file === file && active.open) return active.facade;
    closeDatabase();
  }

  const sqlite = new SqliteDatabase(file, { busyTimeoutMs, preferred });
  const migrations = migrate(sqlite, { dir: migrationsDir, logger, now });
  const writer = new BatchWriter({ sqlite, flushMs, flushRows, capacity, logger });

  openEpoch += 1;
  const state = {
    file,
    open: true,
    epoch: openEpoch,
    sqlite,
    writer,
    logger,
    migrationsDir,
    busyTimeoutMs,
    migrations,
    now,
    facade: null,
  };
  state.facade = new DatabaseFacade(state);
  active = state;
  openedStates.add(state);
  installExitHook();

  if (logger && typeof logger.info === 'function') {
    logger.info('db opened', {
      file,
      driver: sqlite.driverName,
      applied: migrations.applied.length,
      skipped: migrations.skipped.length,
    });
  }
  return state.facade;
}

function closeDatabase() {
  if (!active) return { ok: true, closed: false };
  const state = active;
  active = null;
  openedStates.delete(state);
  state.open = false;
  let flushResult = { ok: true, written: 0 };
  try {
    flushResult = state.writer.close();
  } catch (error) {
    flushResult = { ok: false, error: error.message };
  }
  state.sqlite.close();
  if (state.logger && typeof state.logger.info === 'function') {
    state.logger.info('db closed', { file: state.file, flushed: flushResult.written });
  }
  return { ok: flushResult.ok !== false, closed: true, flushed: flushResult.written };
}

let exitHookInstalled = false;
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const state of openedStates) {
      try {
        state.writer.flush();
      } catch (error) {
        // 退出路径上无法做别的处理
      }
    }
  });
}

/** 门面：始终指向当前打开的库；未打开时给出明确错误。 */
const db = {
  get: (sql, params) => getDb().facade.get(sql, params),
  all: (sql, params) => getDb().facade.all(sql, params),
  run: (sql, params) => getDb().facade.run(sql, params),
  exec: (sql) => getDb().facade.exec(sql),
  write: (sql, params) => getDb().facade.write(sql, params),
  flush: () => getDb().facade.flush(),
  healthy: () => (active ? active.writer.healthy() : false),
  pending: () => (active ? active.writer.pending : 0),
  transaction: (fn) => getDb().facade.transaction(fn),
  migrate: () => getDb().facade.migrate(),
  pragma: (name) => getDb().facade.pragma(name),
  info: () => (active ? active.facade.info() : { open: false, file: null }),
  stats: () => (active ? active.facade.stats() : { open: false }),
  close: () => closeDatabase(),
  isOpen: () => !!active,
};

module.exports = {
  openDatabase,
  closeDatabase,
  db,
  getDb,
  getState,
  nowMs,
  todayUTC,
  sha256hex,
  safeEqual,
  toBool,
  MIGRATIONS_DIR,
};
