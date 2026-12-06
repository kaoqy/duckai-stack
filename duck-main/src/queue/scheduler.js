'use strict';

/**
 * 公平调度器（需求 §2.2）。
 *
 * 目标：
 *  - 全局排队上限（默认 200）与单密钥排队上限（默认 16）同时生效，单 key 不能吃满队列；
 *  - 跨 key 轮转（round-robin）：每个 key 每轮最多被调度一次，天然防止单 key 饿死别人；
 *  - 同 key 内部 FIFO，保证顺序语义；
 *  - 排队超时（默认 30s）→ 429 ERR_QUEUE_TIMEOUT + Retry-After，绝不无限期挂着；
 *  - 队列满 → 立即 429 ERR_QUEUE_FULL + Retry-After + X-Queue-Depth；
 *  - chat 与 image 使用**独立并发配额**，慢图片不会拖死 chat；
 *  - 上游池忙不再直接 429：请求进入槽位后等待会话（等待时间计入排队超时预算）。
 *
 * 说明：调度器只负责"准入 + 并发槽位"，不关心上游细节；上游会话池的排队在
 * task 内部通过 ctx.deadline 受同样的时间预算约束。
 */

const { metrics } = require('../observability/metrics');
const logger = require('../observability/logger');

class QueueRejectedError extends Error {
  constructor(message, { code, status = 429, retryAfter, queueDepth } = {}) {
    super(message);
    this.name = 'QueueRejectedError';
    this.code = code || 'ERR_QUEUE_FULL';
    this.status = status;
    this.retryAfter = retryAfter;
    this.queueDepth = queueDepth;
    this.expose = true;
  }
}

function laneConfigKey(lane) {
  return lane === 'image' ? 'image.maxConcurrency' : 'chat.maxConcurrency';
}

class Lane {
  constructor(name) {
    this.name = name;
    this.active = 0;
    /** @type {Map<string, object[]>} keyId -> FIFO 队列 */
    this.queues = new Map();
    this.order = [];
    this.cursor = 0;
    this.pending = 0;
    this.rrRounds = 0;
  }

  keyName(keyId) {
    return keyId == null ? '__anon__' : String(keyId);
  }

  push(ticket) {
    const name = this.keyName(ticket.keyId);
    let queue = this.queues.get(name);
    if (!queue) {
      queue = [];
      this.queues.set(name, queue);
      this.order.push(name);
    }
    queue.push(ticket);
    this.pending += 1;
  }

  remove(ticket) {
    const name = this.keyName(ticket.keyId);
    const queue = this.queues.get(name);
    if (!queue) return false;
    const index = queue.indexOf(ticket);
    if (index === -1) return false;
    queue.splice(index, 1);
    this.pending -= 1;
    if (queue.length === 0) {
      this.queues.delete(name);
      const at = this.order.indexOf(name);
      if (at !== -1) this.order.splice(at, 1);
      if (this.cursor >= this.order.length) this.cursor = 0;
    }
    return true;
  }

  /** 轮转取下一条待调度的 ticket；相同 key 在本轮只取一次。 */
  next() {
    const total = this.order.length;
    if (total === 0) return null;
    let scanned = 0;
    while (scanned < total) {
      if (this.cursor >= this.order.length) this.cursor = 0;
      const name = this.order[this.cursor];
      const queue = this.queues.get(name);
      if (queue && queue.length > 0) {
        const ticket = queue.shift();
        this.pending -= 1;
        if (queue.length === 0) {
          this.queues.delete(name);
          this.order.splice(this.cursor, 1);
          if (this.cursor >= this.order.length) this.cursor = 0;
        } else {
          this.cursor = (this.cursor + 1) % Math.max(1, this.order.length);
        }
        if (this.cursor === 0) this.rrRounds += 1;
        return ticket;
      }
      this.cursor = (this.cursor + 1) % Math.max(1, this.order.length);
      scanned += 1;
    }
    return null;
  }

  snapshot(max) {
    const perKey = [];
    for (const [name, queue] of this.queues) {
      perKey.push({ keyId: name === '__anon__' ? null : name, pending: queue.length });
    }
    return { active: this.active, waiting: this.pending, max, perKey };
  }
}

class Scheduler {
  constructor({ config, logger: customLogger } = {}) {
    this.config = config || require('../config');
    this.logger = customLogger || logger;
    this.lanes = { chat: new Lane('chat'), image: new Lane('image') };
    this.closed = false;
    this.dropped = 0;
    this.timeouts = 0;
    this.aborted = 0;
    this.admitted = 0;
    this.completed = 0;
    /** 等待 drain 的回调 */
    this._drainWaiters = new Set();
    this._waitSamples = [];
  }

  /* ------------------------------ 配置读取 ------------------------------ */

  laneMax(lane) {
    const value = Number(this.config.value(laneConfigKey(lane)));
    return Number.isFinite(value) && value > 0 ? value : 8;
  }

  maxGlobal() {
    return Math.max(1, Number(this.config.value('queue.maxGlobal')) || 200);
  }

  maxPerKey() {
    return Math.max(1, Number(this.config.value('queue.maxPerKey')) || 16);
  }

  queueTimeoutMs() {
    return Math.max(0, Number(this.config.value('queue.timeoutMs')) || 30000);
  }

  retryAfterSeconds(depth) {
    const lane = this.lanes.chat;
    const max = Math.max(1, this.laneMax('chat'));
    const estimate = Math.ceil((depth + lane.active) / max);
    return Math.max(1, Math.min(60, estimate));
  }

  pendingTotal() {
    return this.lanes.chat.pending + this.lanes.image.pending;
  }

  activeTotal() {
    return this.lanes.chat.active + this.lanes.image.active;
  }

  perKeyPending(keyId) {
    const name = keyId == null ? '__anon__' : String(keyId);
    let pending = 0;
    for (const lane of Object.values(this.lanes)) {
      const queue = lane.queues.get(name);
      if (queue) pending += queue.length;
    }
    return pending;
  }

  /* ------------------------------- 运行时 ------------------------------- */

  refreshGauges() {
    metrics.gauge('inflight', null, this.activeTotal());
    metrics.gauge('queue_depth', null, this.pendingTotal());
  }

  _recordWait(ms, lane) {
    metrics.observe('queue_wait_ms', ms, { lane });
    this._waitSamples.push(ms);
    if (this._waitSamples.length > 2000) this._waitSamples.splice(0, this._waitSamples.length - 2000);
  }

  _percentile(samples, pct) {
    if (!samples.length) return 0;
    const sorted = [...samples].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
    return sorted[index];
  }

  /**
   * 提交一个受调度任务。
   * @param {{lane?:'chat'|'image', keyId?:string|null, label?:string, signal?:AbortSignal}} options
   * @param {(ctx:object)=>Promise<any>} task
   */
  run(options, task) {
    const laneName = options && options.lane === 'image' ? 'image' : 'chat';
    const lane = this.lanes[laneName];
    const keyId = options && options.keyId != null ? options.keyId : null;
    const label = (options && options.label) || 'task';
    const signal = options && options.signal;

    if (this.closed) {
      return Promise.reject(
        new QueueRejectedError('server is shutting down', {
          code: 'ERR_SHUTTING_DOWN',
          status: 503,
          retryAfter: 5,
        }),
      );
    }

    if (signal && signal.aborted) {
      return Promise.reject(
        new QueueRejectedError('client aborted before queueing', {
          code: 'ERR_CLIENT_CLOSED',
          status: 499,
        }),
      );
    }

    const depth = this.pendingTotal();
    const globalMax = this.maxGlobal();
    const perKeyMax = this.maxPerKey();

    if (depth >= globalMax) {
      this.dropped += 1;
      metrics.inc('queue_rejected_total', { reason: 'full', lane: laneName });
      return Promise.reject(
        new QueueRejectedError(`queue is full (${depth}/${globalMax})`, {
          code: 'ERR_QUEUE_FULL',
          status: 429,
          retryAfter: this.retryAfterSeconds(depth),
          queueDepth: depth,
        }),
      );
    }
    if (this.perKeyPending(keyId) >= perKeyMax) {
      this.dropped += 1;
      metrics.inc('queue_rejected_total', { reason: 'key_limit', lane: laneName });
      return Promise.reject(
        new QueueRejectedError(`per-key queue limit reached (${perKeyMax})`, {
          code: 'ERR_RATE_LIMITED',
          status: 429,
          retryAfter: this.retryAfterSeconds(depth),
          queueDepth: depth,
        }),
      );
    }

    const enqueuedAt = Date.now();
    const timeoutMs = this.queueTimeoutMs();

    return new Promise((resolve, reject) => {
      const ticket = {
        keyId,
        lane: laneName,
        label,
        enqueuedAt,
        deadline: timeoutMs > 0 ? enqueuedAt + timeoutMs : Infinity,
        settled: false,
        timer: null,
        signal,
        onAbort: null,
      };

      const cleanup = () => {
        if (ticket.timer) {
          clearTimeout(ticket.timer);
          ticket.timer = null;
        }
        if (ticket.onAbort && signal) {
          signal.removeEventListener('abort', ticket.onAbort);
          ticket.onAbort = null;
        }
      };

      const rejectOnce = (error) => {
        if (ticket.settled) return false;
        ticket.settled = true;
        cleanup();
        reject(error);
        return true;
      };
      ticket.fail = rejectOnce;

      if (timeoutMs > 0) {
        ticket.timer = setTimeout(() => {
          if (ticket.settled) return;
          if (!lane.remove(ticket)) return;
          this.timeouts += 1;
          metrics.inc('queue_rejected_total', { reason: 'timeout', lane: laneName });
          this._drainWaiters.forEach((fn) => fn());
          rejectOnce(
            new QueueRejectedError(`queue timeout after ${timeoutMs}ms`, {
              code: 'ERR_QUEUE_TIMEOUT',
              status: 429,
              retryAfter: Math.max(1, Math.ceil(timeoutMs / 1000)),
              queueDepth: this.pendingTotal(),
            }),
          );
        }, timeoutMs);
        if (typeof ticket.timer.unref === 'function') ticket.timer.unref();
      }

      if (signal) {
        ticket.onAbort = () => {
          if (ticket.settled) return;
          lane.remove(ticket);
          this.aborted += 1;
          rejectOnce(
            new QueueRejectedError('client closed while queued', {
              code: 'ERR_CLIENT_CLOSED',
              status: 499,
            }),
          );
        };
        signal.addEventListener('abort', ticket.onAbort, { once: true });
      }

      ticket.dispatch = async () => {
        if (ticket.settled) return;
        ticket.settled = true;
        cleanup();
        const startedAt = Date.now();
        const waited = startedAt - enqueuedAt;
        lane.active += 1;
        this.admitted += 1;
        this._recordWait(waited, laneName);
        this.refreshGauges();
        if (waited > 1000) {
          this.logger.debug('[queue] admitted', { label, lane: laneName, waited, active: lane.active });
        }
        const ctx = {
          lane: laneName,
          keyId,
          queuedAt: enqueuedAt,
          startedAt,
          waited,
          deadline: ticket.deadline,
          signal,
          get aborted() {
            return !!(signal && signal.aborted);
          },
          /** 剩余预算（用于上游会话等待），Infinity 表示不限制 */
          remainingMs() {
            if (ticket.deadline === Infinity) return Infinity;
            return Math.max(0, ticket.deadline - Date.now());
          },
        };
        try {
          const result = await task(ctx);
          resolve(result);
        } catch (error) {
          reject(error);
        } finally {
          lane.active -= 1;
          this.completed += 1;
          this.refreshGauges();
          this._pump(lane);
          for (const waiter of this._drainWaiters) waiter();
        }
      };

      lane.push(ticket);
      this.refreshGauges();
      this._pump(lane);
    });
  }

  _pump(lane) {
    if (this.closed) {
      // 关闭时不再放行排队中的请求
      return;
    }
    let max = this.laneMax(lane.name);
    while (lane.active < max) {
      // 每次循环重新读配置，保证后台调参即时生效
      max = this.laneMax(lane.name);
      if (lane.active >= max) break;
      const ticket = lane.next();
      if (!ticket) break;
      ticket.dispatch();
    }
  }

  /** 配置变化后调用：放大配额应立即放行排队请求。 */
  applyConfig() {
    for (const lane of Object.values(this.lanes)) this._pump(lane);
    this.refreshGauges();
  }

  snapshot() {
    return {
      closed: this.closed,
      lanes: {
        chat: this.lanes.chat.snapshot(this.laneMax('chat')),
        image: this.lanes.image.snapshot(this.laneMax('image')),
      },
      global: {
        active: this.activeTotal(),
        pending: this.pendingTotal(),
        max: this.maxGlobal(),
        maxPerKey: this.maxPerKey(),
        timeoutMs: this.queueTimeoutMs(),
      },
      queueDepth: this.pendingTotal(),
      dropped: this.dropped,
      timeouts: this.timeouts,
      aborted: this.aborted,
      admitted: this.admitted,
      completed: this.completed,
      waitP50Ms: this._percentile(this._waitSamples, 50),
      waitP95Ms: this._percentile(this._waitSamples, 95),
      perKey: [
        ...this.lanes.chat.snapshot(0).perKey,
        ...this.lanes.image.snapshot(0).perKey,
      ],
    };
  }

  /** 优雅退出：停止放行新请求，等待在飞完成（最多 ms 毫秒）。 */
  async drain(ms = 30000) {
    this.closed = true;
    // 排队中的请求立即失败（调用方会得到 503，符合 SIGTERM 语义）
    for (const lane of Object.values(this.lanes)) {
      for (const queue of lane.queues.values()) {
        for (const ticket of [...queue]) {
          if (ticket.settled) continue;
          lane.remove(ticket);
          this.dropped += 1;
          if (typeof ticket.fail === 'function') {
            ticket.fail(
              new QueueRejectedError('server is shutting down', {
                code: 'ERR_SHUTTING_DOWN',
                status: 503,
                retryAfter: 5,
              }),
            );
          }
        }
      }
    }
    if (this.activeTotal() === 0) return { drained: true, waitedMs: 0 };
    const started = Date.now();
    await new Promise((resolve) => {
      let timer = null;
      const check = () => {
        if (this.activeTotal() === 0) {
          if (timer) clearTimeout(timer);
          this._drainWaiters.delete(check);
          resolve();
        }
      };
      this._drainWaiters.add(check);
      timer = setTimeout(() => {
        this._drainWaiters.delete(check);
        resolve();
      }, Math.max(0, ms));
      if (typeof timer.unref === 'function') timer.unref();
    });
    return { drained: this.activeTotal() === 0, waitedMs: Date.now() - started };
  }

  close() {
    this.closed = true;
  }
}

module.exports = { Scheduler, Lane, QueueRejectedError };
