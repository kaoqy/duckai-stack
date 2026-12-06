'use strict';

/**
 * SSE 写出器（需求 §2.3，流式代理最容易出事的一环）。
 *
 * 关键约束：
 *  1. `res.write()` 返回 false 时必须等 `drain` 再继续，禁止无脑循环写；
 *  2. 慢客户端保护：一次写不出去超过 clientWriteMs（默认 30s）→ 立即断开连接并
 *     abort 上游，释放并发槽位（否则 1KB/s 的客户端能永久占死一个槽）；
 *  3. 空闲 pingMs（默认 15s）发 `: ping`，避免中间设备掐断长连接；
 *  4. 客户端断连 → 立刻 abort 上游；
 *  5. 不在内存里缓存整个响应体：只缓存尚未写出的分片，写出去就丢。
 */

const { metrics } = require('../observability/metrics');
const logger = require('../observability/logger');

class SlowClientError extends Error {
  constructor(message, waitedMs) {
    super(message);
    this.name = 'SlowClientError';
    this.code = 'ERR_SLOW_CLIENT';
    this.status = 408;
    this.expose = true;
    this.waitedMs = waitedMs;
  }
}

class ClientClosedError extends Error {
  constructor(message = 'client closed connection') {
    super(message);
    this.name = 'ClientClosedError';
    this.code = 'ERR_CLIENT_CLOSED';
    this.status = 499;
    this.expose = true;
  }
}

/** 缓冲上限：即使上游很快，也不允许把整个响应堆在内存里。运行时可配（后台配置中心）。 */
function maxBufferBytes() {
  try {
    const value = Number(require('../config').value('stream.maxBufferBytes'));
    return Math.max(64 * 1024, value || 4 * 1024 * 1024);
  } catch (error) {
    return Number(process.env.STREAM_MAX_BUFFER_BYTES || 4 * 1024 * 1024);
  }
}

const MAX_BUFFER_BYTES = maxBufferBytes();

class SseWriter {
  /**
   * @param {import('http').ServerResponse} res
   * @param {{ clientWriteMs?: number, pingMs?: number, onAbort?: Function, label?: string }} options
   */
  constructor(res, options = {}) {
    this.res = res;
    this.clientWriteMs = Math.max(1000, Number(options.clientWriteMs) || 30000);
    this.pingMs = Math.max(1000, Number(options.pingMs) || 15000);
    this.onAbort = options.onAbort || (() => {});
    this.label = options.label || 'stream';

    this.closed = false;
    this.done = false;
    this.aborted = false;
    this.slowClient = false;
    this.buffer = [];
    this.bufferedBytes = 0;
    this.pumping = false;
    this.pumpPromise = null;
    this.lastActivityAt = Date.now();
    this.bytesWritten = 0;
    this.chunksWritten = 0;
    this.stalledMs = 0;
    this.writeMsTotal = 0;
    this._drainReject = null;
    this._closedPromise = new Promise((resolve) => {
      this._resolveClosed = resolve;
    });

    this.pingTimer = setInterval(() => this._pingIfIdle(), this.pingMs);
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref();

    this._onClose = () => {
      if (this.done) return;
      this.closed = true;
      this.done = true;
      metrics.inc('client_abort_total', { lane: this.label });
      this._failQueued(new ClientClosedError());
      if (!this.aborted) {
        this.aborted = true;
        try {
          this.onAbort(new ClientClosedError());
        } catch (error) {
          logger.warn('[stream] onAbort threw', { error: error.message });
        }
      }
      this._resolveClosed();
    };
    res.on('close', this._onClose);
    res.on('error', this._onClose);
  }

  get writable() {
    return !this.closed && !this.done && !this.res.writableEnded && !this.res.destroyed;
  }

  _failQueued(error) {
    this.buffer.length = 0;
    this.bufferedBytes = 0;
    if (this._drainReject) {
      const reject = this._drainReject;
      this._drainReject = null;
      reject(error);
    }
  }

  /** 加入待写分片；返回一个在真正写出后 resolve 的 promise（可 await 但不必需）。 */
  writeRaw(text) {
    if (!this.writable) {
      return Promise.reject(new ClientClosedError());
    }
    this.buffer.push(text);
    this.bufferedBytes += Buffer.byteLength(text, 'utf8');
    const limit = maxBufferBytes();
    if (this.bufferedBytes > limit) {
      // 上游速度远超客户端：不做无界内存增长，直接判慢客户端
      this.slowConnection(`stream buffer exceeded ${limit} bytes`);
      return Promise.reject(new SlowClientError('stream buffer overflow', 0));
    }
    this.lastActivityAt = Date.now();
    return this._pump();
  }

  /** 写一条 SSE 数据行。 */
  writeData(payload) {
    return this.writeRaw(`data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`);
  }

  _pump() {
    if (this.pumping) return this.pumpPromise;
    this.pumping = true;
    this.pumpPromise = (async () => {
      try {
        while (this.buffer.length > 0) {
          if (!this.writable) throw new ClientClosedError();
          const text = this.buffer.join('');
          this.buffer.length = 0;
          this.bufferedBytes = 0;
          const started = Date.now();
          const flushed = this.res.write(text);
          this.bytesWritten += Buffer.byteLength(text, 'utf8');
          this.chunksWritten += 1;
          this.writeMsTotal += Date.now() - started;
          if (!flushed) await this._drain();
        }
      } finally {
        this.pumping = false;
        this.pumpPromise = null;
      }
    })();
    return this.pumpPromise;
  }

  _drain() {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let settled = false;
      const cleanup = () => {
        this.res.removeListener('drain', onDrain);
        clearTimeout(timer);
        if (this._drainReject === onTimeout) this._drainReject = null;
      };
      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onTimeout = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error || new SlowClientError('client write stalled', Date.now() - started));
      };
      const timer = setTimeout(() => {
        this.stalledMs = Date.now() - started;
        metrics.inc('slow_client_total', { lane: this.label });
        this.slowConnection(`client could not drain for ${this.stalledMs}ms`);
        onTimeout(new SlowClientError('client write stalled', this.stalledMs));
      }, this.clientWriteMs);
      if (typeof timer.unref === 'function') timer.unref();
      this._drainReject = onTimeout;
      this.res.once('drain', onDrain);
    });
  }

  /** 判定慢客户端：断开 socket 并 abort 上游，释放槽位。 */
  slowConnection(reason) {
    if (this.slowClient || this.done) return;
    this.slowClient = true;
    this.done = true;
    this.closed = true;
    logger.warn('[stream] slow client aborted', {
      label: this.label,
      reason,
      bytesWritten: this.bytesWritten,
      stalledMs: this.stalledMs,
    });
    if (!this.aborted) {
      this.aborted = true;
      try {
        this.onAbort(new SlowClientError(reason, this.stalledMs));
      } catch (error) {
        logger.warn('[stream] onAbort threw', { error: error.message });
      }
    }
    try {
      if (this.res.socket) this.res.socket.destroy();
      else this.res.destroy();
    } catch (error) {
      /* 已断开 */
    }
    this._failQueued(new SlowClientError(reason, this.stalledMs));
    this._resolveClosed();
  }

  _pingIfIdle() {
    if (!this.writable) return;
    if (Date.now() - this.lastActivityAt < this.pingMs) return;
    const ping = ': ping\n\n';
    this.buffer.push(ping);
    this.bufferedBytes += ping.length;
    this.lastActivityAt = Date.now();
    this._pump().catch(() => {});
  }

  /** 等待所有分片真正写出。 */
  async flush() {
    if (this.pumping && this.pumpPromise) {
      try {
        await this.pumpPromise;
      } catch (error) {
        if (error instanceof SlowClientError || error instanceof ClientClosedError) throw error;
        throw error;
      }
    }
    return this;
  }

  /** 收尾：flush 后 end()。 */
  async end() {
    if (this.done) return this;
    try {
      await this.flush();
    } catch (error) {
      this._cleanup();
      return this;
    }
    this.done = true;
    this._cleanup();
    if (!this.res.writableEnded && !this.res.destroyed) {
      try {
        this.res.end();
      } catch (error) {
        /* 已断开 */
      }
    }
    this._resolveClosed();
    return this;
  }

  /** 主动 abort（错误路径）：先尝试写错误帧，再结束。 */
  async abortWith(error) {
    if (this.done) return this;
    this.aborted = true;
    try {
      this.onAbort(error);
    } catch (abortError) {
      /* ignore */
    }
    this.done = true;
    this._cleanup();
    this._failQueued(error || new Error('aborted'));
    if (!this.res.writableEnded && !this.res.destroyed) {
      try {
        if (this.res.socket) this.res.socket.destroy();
        else this.res.destroy();
      } catch (destroyError) {
        /* ignore */
      }
    }
    this._resolveClosed();
    return this;
  }

  _cleanup() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.res.removeListener('close', this._onClose);
    this.res.removeListener('error', this._onClose);
  }

  /** 客户端是否已断开（不等待） */
  get closedByPeer() {
    return this.closed && !this.done;
  }

  stats() {
    return {
      bytesWritten: this.bytesWritten,
      chunksWritten: this.chunksWritten,
      stalledMs: this.stalledMs,
      slowClient: this.slowClient,
      closed: this.closed,
    };
  }
}

/** 普通（非流式）JSON 响应里的慢客户端保护——写大 JSON 时同样会遇到背压。 */
async function writeJson(res, statusCode, body, options = {}) {
  const writeTimeoutMs = Math.max(1000, Number(options.clientWriteMs) || 30000);
  const text = JSON.stringify(body);
  res.status(statusCode);
  res.set('Content-Type', 'application/json; charset=utf-8');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        if (res.socket) res.socket.destroy();
      } catch (error) {
        /* ignore */
      }
      reject(new SlowClientError('json write stalled', writeTimeoutMs));
    }, writeTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    res.end(text, (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

module.exports = { SseWriter, SlowClientError, ClientClosedError, writeJson, MAX_BUFFER_BYTES };
