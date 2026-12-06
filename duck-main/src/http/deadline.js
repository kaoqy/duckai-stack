'use strict';

/**
 * 上游超时矩阵（需求 §2.5）。不再用一个 REQUEST_TIMEOUT_MS 包打天下。
 *
 *  连接 10s / 首字节 60s / 空闲 60s / 总时长 300s（图片 600s）
 *
 * 每一段独立计时，超时后 abort 上游并把 error.code 设成明确的
 * `ERR_UPSTREAM_TIMEOUT`（HTTP 504），由上层转成 504，绝不用 500 表达"忙"。
 */

class UpstreamTimeoutError extends Error {
  constructor(stage, ms) {
    super(`upstream ${stage} timeout after ${ms}ms`);
    this.name = 'UpstreamTimeoutError';
    this.code = 'ERR_UPSTREAM_TIMEOUT';
    this.status = 504;
    this.stage = stage;
    this.timeoutMs = ms;
    this.expose = true;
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

class UpstreamDeadline {
  /**
   * @param {{ connectMs?:number, firstByteMs?:number, idleMs?:number, totalMs?:number, label?:string }} options
   */
  constructor(options = {}) {
    this.connectMs = Number(options.connectMs) || 10000;
    this.firstByteMs = Number(options.firstByteMs) || 60000;
    this.idleMs = Number(options.idleMs) || 60000;
    this.totalMs = Number(options.totalMs) || 300000;
    this.label = options.label || 'upstream';

    this.controller = new AbortController();
    this.timedOut = false;
    this.timeoutError = null;
    this.firstByteAt = 0;
    this.startedAt = Date.now();
    this.stages = [];

    this._totalTimer = this._timer(this.totalMs, 'total', () => this.totalMs);
    // 首字节看门狗在第一次 touch() 之前一直有效
    this._firstByteTimer = this._timer(this.firstByteMs, 'first-byte', () => this.firstByteMs);
    this._idleTimer = null;
  }

  get signal() {
    return this.controller.signal;
  }

  get aborted() {
    return this.controller.signal.aborted;
  }

  elapsed() {
    return Date.now() - this.startedAt;
  }

  /** 剩余时间预算（用于上游会话等待等） */
  remaining() {
    return Math.max(0, this.totalMs - this.elapsed());
  }

  _timer(ms, stage, msFn) {
    const timer = setTimeout(() => this._trigger(stage, msFn()), ms);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  }

  _trigger(stage, ms) {
    if (this.timedOut || this.controller.signal.aborted) return;
    this.timedOut = true;
    this.stages.push({ stage, ms });
    const error = new UpstreamTimeoutError(stage, ms);
    this.timeoutError = error;
    this.clear();
    try {
      this.controller.abort(error);
    } catch (abortError) {
      /* ignore */
    }
  }

  /** 收到首个字节：关掉首字节看门狗，开始空闲计时。 */
  firstByte() {
    if (this.firstByteAt) return;
    this.firstByteAt = Date.now();
    if (this._firstByteTimer) clearTimeout(this._firstByteTimer);
    this._firstByteTimer = null;
    this._armIdle();
  }

  /** 每收到一段数据调用：重置空闲计时。 */
  touch() {
    if (!this.firstByteAt) {
      this.firstByte();
      return;
    }
    this._armIdle();
  }

  _armIdle() {
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._idleTimer = this._timer(this.idleMs, 'idle', () => this.idleMs);
  }

  /** 外部主动取消（客户端断连）。 */
  cancel(reason = 'client closed') {
    if (this.controller.signal.aborted) return;
    this.clear();
    try {
      this.controller.abort(new ClientClosedError(reason));
    } catch (error) {
      /* ignore */
    }
  }

  clear() {
    if (this._totalTimer) clearTimeout(this._totalTimer);
    if (this._firstByteTimer) clearTimeout(this._firstByteTimer);
    if (this._idleTimer) clearTimeout(this._idleTimer);
    this._totalTimer = null;
    this._firstByteTimer = null;
    this._idleTimer = null;
  }

  /** 把 abort 原因翻译成对外错误（流式已开始后由上层决定是否写错误帧）。 */
  toError() {
    if (this.timeoutError) return this.timeoutError;
    const reason = this.controller.signal.reason;
    if (reason instanceof Error) return reason;
    return new Error('upstream aborted');
  }
}

module.exports = { UpstreamDeadline, UpstreamTimeoutError, ClientClosedError };
