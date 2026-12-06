'use strict';

/**
 * 埋点批处理写入器（契约 §3、提示词 §2.9）。
 *
 * better-sqlite3 / node:sqlite 都是同步 API：埋点绝不能在请求路径上逐条落库。
 * 这里用「内存环形缓冲 + 定时/定量批量事务」：
 *   - db.write(sql, params) 只做一次数组写入（O(1)），不触碰磁盘；
 *   - 每 flushMs（默认 200ms）或攒够 flushRows（默认 50）条，在一个事务里落库；
 *   - flush() 同步落库（优雅退出前调用，server.js 的 shutdown 里调用）；
 *   - 落库异常只记日志并把 healthy() 置 false，绝不向请求路径抛异常；
 *   - 环形缓冲满了丢最旧的（埋点可以丢，不能拖垮进程），并计数 dropped。
 */

const DEFAULTS = {
  flushMs: 200,
  flushRows: 50,
  capacity: 10000,
};

function unref(timer) {
  if (timer && typeof timer.unref === 'function') timer.unref();
  return timer;
}

class BatchWriter {
  constructor(options = {}) {
    if (!options.sqlite) throw new Error('BatchWriter 需要 sqlite 实例');
    this.sqlite = options.sqlite;
    this.flushMs = Math.max(1, Number(options.flushMs) || DEFAULTS.flushMs);
    this.flushRows = Math.max(1, Number(options.flushRows) || DEFAULTS.flushRows);
    this.capacity = Math.max(1, Number(options.capacity) || DEFAULTS.capacity);
    this.logger = options.logger || null;

    this._buf = new Array(this.capacity);
    this._head = 0;
    this._count = 0;
    this._timer = null;
    this._flushing = false;
    this._closed = false;

    this._healthy = true;
    this._lastError = null;
    this._lastFlushAt = 0;
    this._lastFlushMs = 0;
    this._written = 0;
    this._failed = 0;
    this._dropped = 0;
    this._flushCount = 0;
  }

  get pending() {
    return this._count;
  }

  /** 入队一条写操作。永不抛异常。 */
  write(sql, params) {
    if (this._closed) return false;
    if (typeof sql !== 'string' || !sql) return false;
    if (this._count >= this.capacity) {
      // 队列满：丢最旧的一条，保证 O(1)
      this._buf[this._head] = undefined;
      this._head = (this._head + 1) % this.capacity;
      this._count -= 1;
      this._dropped += 1;
      this._log('warn', 'db writer buffer full, dropping oldest row', { dropped: this._dropped });
    }
    const tail = (this._head + this._count) % this.capacity;
    this._buf[tail] = { sql, params: params === undefined ? [] : params };
    this._count += 1;
    if (this._count >= this.flushRows) {
      this.flush();
    } else {
      this._schedule();
    }
    return true;
  }

  /** 同步落库。永不抛异常；返回 {ok, written, failed, error?}。 */
  flush() {
    if (this._flushing) return { ok: true, written: 0, failed: 0, skipped: true };
    this._clearTimer();
    if (this._count === 0) {
      this._lastFlushAt = Date.now();
      return { ok: true, written: 0, failed: 0 };
    }

    this._flushing = true;
    const startedAt = Date.now();
    const items = this._takeAll();
    let written = 0;
    let failed = 0;
    try {
      this.sqlite.transaction(() => {
        for (const item of items) this.sqlite.run(item.sql, item.params);
      });
      written = items.length;
    } catch (error) {
      // 整批失败（可能是单条脏数据污染事务）：逐条重试把好数据捞回来
      const salvaged = this._flushOneByOne(items);
      written = salvaged.written;
      failed = salvaged.failed;
      this._healthy = false;
      this._lastError = error && error.message ? error.message : String(error);
      this._failed += failed;
      this._log('error', 'db batch flush failed', {
        rows: items.length,
        written,
        failed,
        error: this._lastError,
      });
    }
    if (failed === 0) {
      this._healthy = true;
      this._lastError = null;
    }
    this._written += written;
    this._flushCount += 1;
    this._lastFlushAt = startedAt;
    this._lastFlushMs = Date.now() - startedAt;
    this._flushing = false;
    this._schedule();
    return { ok: failed === 0, written, failed, error: failed ? this._lastError : undefined };
  }

  _flushOneByOne(items) {
    let written = 0;
    let failed = 0;
    for (const item of items) {
      try {
        this.sqlite.run(item.sql, item.params);
        written += 1;
      } catch (error) {
        failed += 1;
        this._lastError = error && error.message ? error.message : String(error);
      }
    }
    return { written, failed };
  }

  _takeAll() {
    const items = new Array(this._count);
    for (let i = 0; i < this._count; i += 1) {
      items[i] = this._buf[(this._head + i) % this.capacity];
      this._buf[(this._head + i) % this.capacity] = undefined;
    }
    this._head = 0;
    this._count = 0;
    return items;
  }

  _schedule() {
    if (this._timer || this._count === 0 || this._closed) return;
    this._timer = unref(
      setTimeout(() => {
        this._timer = null;
        this.flush();
      }, this.flushMs),
    );
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  /** 最近一次落库是否成功（/readyz 用）。 */
  healthy() {
    return this._healthy;
  }

  /** 关闭：flush 后不再接受写入。 */
  close() {
    if (this._closed) return { ok: true, written: 0 };
    const result = this.flush();
    this._closed = true;
    this._clearTimer();
    return result;
  }

  stats() {
    return {
      pending: this._count,
      capacity: this.capacity,
      flushMs: this.flushMs,
      flushRows: this.flushRows,
      written: this._written,
      failed: this._failed,
      dropped: this._dropped,
      flushes: this._flushCount,
      lastFlushAt: this._lastFlushAt || null,
      lastFlushMs: this._lastFlushMs,
      healthy: this._healthy,
      lastError: this._lastError,
    };
  }

  _log(level, message, fields) {
    const logger = this.logger;
    try {
      if (logger && typeof logger[level] === 'function') {
        logger[level](message, fields);
        return;
      }
    } catch (error) {
      // 日志失败不影响写入
    }
    if (level === 'error') console.error(`[db] ${message}`, fields || '');
  }
}

module.exports = { BatchWriter, DEFAULTS };
