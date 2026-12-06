'use strict';

/**
 * 上游整体熔断器（需求 §2.4）。
 *
 * 规则：
 *  - 统计窗口内（默认 30s）总样本 ≥ minSamples（默认 20）且错误率 > 阈值（默认 0.5）
 *    → 打开熔断：所有请求快速失败 503 ERR_CIRCUIT_OPEN + Retry-After；
 *  - 打开后每 probeMs（默认 60s）放 1 个试探请求（半开）；成功 → 关闭；失败 → 重新计时；
 *  - 关闭状态下按 1s 分桶滚动统计，O(windowSeconds) 内存，不随流量增长。
 */

const { metrics } = require('../observability/metrics');
const logger = require('../observability/logger');

const STATE = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

class CircuitOpenError extends Error {
  constructor(retryAfterMs, message) {
    super(message || 'upstream circuit is open');
    this.name = 'CircuitOpenError';
    this.code = 'ERR_CIRCUIT_OPEN';
    this.status = 503;
    this.expose = true;
    this.retryAfter = Math.max(1, Math.ceil((retryAfterMs || 1000) / 1000));
  }
}

class CircuitBreaker {
  constructor({ config, name = 'upstream', logger: customLogger } = {}) {
    this.config = config || require('../config');
    this.name = name;
    this.logger = customLogger || logger;
    this.state = STATE.CLOSED;
    this.openedAt = 0;
    this.nextProbeAt = 0;
    this.halfOpenInFlight = false;
    /** @type {Map<number, {ok:number, fail:number}>} second -> 计数 */
    this.buckets = new Map();
    this.lastPruneAt = 0;
    this.totals = { ok: 0, fail: 0 };
    this.openedCount = 0;
    this.refreshGauge();
  }

  refreshGauge() {
    metrics.gauge('breaker_state', { name: this.name }, this.state);
  }

  errorRateThreshold() {
    const raw = Number(this.config.value('breaker.errorRate'));
    if (!Number.isFinite(raw)) return 0.5;
    return Math.min(1, Math.max(0.01, raw));
  }

  windowMs() {
    return Math.max(1000, Number(this.config.value('breaker.windowMs')) || 30000);
  }

  minSamples() {
    return Math.max(3, Number(this.config.value('breaker.minSamples')) || 20);
  }

  probeMs() {
    return Math.max(1000, Number(this.config.value('breaker.probeMs')) || 60000);
  }

  _prune(now) {
    const windowSeconds = Math.ceil(this.windowMs() / 1000) + 1;
    const oldest = Math.floor(now / 1000) - windowSeconds;
    for (const bucketSecond of this.buckets.keys()) {
      if (bucketSecond < oldest) this.buckets.delete(bucketSecond);
    }
    this.lastPruneAt = now;
  }

  _bucket(now) {
    const second = Math.floor(now / 1000);
    let bucket = this.buckets.get(second);
    if (!bucket) {
      bucket = { ok: 0, fail: 0 };
      this.buckets.set(second, bucket);
    }
    return bucket;
  }

  /** 窗口内的统计（ok/fail/样本数/错误率）。 */
  stats(now = Date.now()) {
    const windowMs = this.windowMs();
    const from = now - windowMs;
    let ok = 0;
    let fail = 0;
    for (const [second, bucket] of this.buckets) {
      if (second * 1000 < from) continue;
      ok += bucket.ok;
      fail += bucket.fail;
    }
    const total = ok + fail;
    return { ok, fail, total, errorRate: total === 0 ? 0 : fail / total, windowMs };
  }

  /** 请求放行前调用；熔断打开时抛错（快速失败）。 */
  allow(now = Date.now()) {
    if (this.state === STATE.OPEN) {
      if (now >= this.nextProbeAt) {
        this.state = STATE.HALF_OPEN;
        this.halfOpenInFlight = true;
        this.refreshGauge();
        this.logger.warn('[breaker] half-open, letting one probe through', { name: this.name });
        return { probe: true };
      }
      const remaining = Math.max(0, this.nextProbeAt - now);
      throw new CircuitOpenError(remaining, `upstream circuit is open, retry in ${Math.ceil(remaining / 1000)}s`);
    }
    if (this.state === STATE.HALF_OPEN) {
      if (!this.halfOpenInFlight) {
        this.halfOpenInFlight = true;
        return { probe: true };
      }
      throw new CircuitOpenError(Math.max(1000, this.nextProbeAt - now), 'upstream circuit is half-open, one probe in flight');
    }
    return { probe: false };
  }

  recordSuccess() {
    const now = Date.now();
    this._bucket(now).ok += 1;
    this.totals.ok += 1;
    if (now - this.lastPruneAt > 5000) this._prune(now);
    if (this.state === STATE.HALF_OPEN) {
      this.state = STATE.CLOSED;
      this.halfOpenInFlight = false;
      this.buckets.clear();
      this.refreshGauge();
      this.logger.warn('[breaker] closed after successful probe', { name: this.name });
      return 'closed';
    }
    if (this.state === STATE.CLOSED) this._evaluate(now);
    return 'ok';
  }

  recordFailure() {
    const now = Date.now();
    this._bucket(now).fail += 1;
    this.totals.fail += 1;
    if (now - this.lastPruneAt > 5000) this._prune(now);
    if (this.state === STATE.HALF_OPEN) {
      this._open(now, 'probe failed');
      return 'open';
    }
    if (this.state === STATE.CLOSED) this._evaluate(now);
    return 'fail';
  }

  _evaluate(now) {
    const stats = this.stats(now);
    if (stats.total < this.minSamples()) return;
    if (stats.errorRate <= this.errorRateThreshold()) return;
    this._open(now, `error rate ${(stats.errorRate * 100).toFixed(1)}% over ${stats.total} samples`);
  }

  _open(now, reason) {
    this.state = STATE.OPEN;
    this.openedAt = now;
    this.nextProbeAt = now + this.probeMs();
    this.halfOpenInFlight = false;
    this.openedCount += 1;
    this.refreshGauge();
    metrics.inc('breaker_open_total', { name: this.name });
    this.logger.error('[breaker] OPEN', { name: this.name, reason, probeInMs: this.probeMs() });
  }

  snapshot() {
    const stats = this.stats();
    return {
      name: this.name,
      state: this.state === STATE.CLOSED ? 'closed' : this.state === STATE.HALF_OPEN ? 'half_open' : 'open',
      openedCount: this.openedCount,
      nextProbeInMs: this.state === STATE.OPEN ? Math.max(0, this.nextProbeAt - Date.now()) : 0,
      threshold: this.errorRateThreshold(),
      windowMs: stats.windowMs,
      errorRate: Number(stats.errorRate.toFixed(4)),
      ok: stats.ok,
      fail: stats.fail,
      total: stats.total,
      totals: { ...this.totals },
    };
  }

  reset() {
    this.state = STATE.CLOSED;
    this.halfOpenInFlight = false;
    this.buckets.clear();
    this.totals = { ok: 0, fail: 0 };
    this.refreshGauge();
  }
}

module.exports = { CircuitBreaker, CircuitOpenError, STATE };
