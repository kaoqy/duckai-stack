'use strict';

/**
 * Exit selection (requirement §4.5 "分流：加权轮询或最少连接").
 *
 * - `weighted`  : nginx-style *smooth* weighted round-robin. Deterministic, no
 *                 random starvation, honours node.weight from proxy_node.
 * - `leastconn` : pick the node with the fewest in-flight requests; ties break on
 *                 fewer completed requests, then on node order (stable).
 * - `auto`      : 面向"多节点 + 高并发"的自适应策略：
 *                 1) 先排除已满载（inFlight >= maxInFlight）或已摘除的节点；
 *                 2) 用 (inFlight + 1) / weight 估"再加一个请求后的相对压力"，越小越优先；
 *                 3) 压力接近（差 < 15%）时用最近探测延迟/lastError 打破僵局；
 *                 4) 全部满载时退回 leastconn（让调用方去等待槽位，而不是直接失败）。
 *
 * Entries are manager node entries: `{ key, node: { weight }, inFlight, stats }`.
 * `alive` may be present (boolean); healthy filtering is the caller's job, but
 * entries explicitly marked `alive === false` are skipped defensively.
 */

function weightOf(entry) {
  const raw = entry && entry.node ? entry.node.weight : entry && entry.weight;
  const weight = Number(raw);
  return Number.isFinite(weight) && weight > 0 ? weight : 0;
}

function keyOf(entry, index) {
  if (entry && entry.key !== undefined) return String(entry.key);
  if (entry && entry.node && entry.node.id !== undefined && entry.node.id !== null) return String(entry.node.id);
  if (entry && entry.id !== undefined && entry.id !== null) return String(entry.id);
  return `#${index}`;
}

class Selector {
  constructor(strategy = 'weighted') {
    this.strategy = strateq(strategy);
    /** @type {Map<string, number>} smooth weighted RR current scores */
    this._current = new Map();
    this._cursor = 0;
  }

  setStrategy(strategy) {
    const next = strateq(strategy);
    if (next !== this.strategy) {
      this.strategy = next;
      this._current.clear();
      this._cursor = 0;
    }
    return this.strategy;
  }

  /** Reset sticky weights (call when the node set changes). */
  reset() {
    this._current.clear();
    this._cursor = 0;
  }

  /**
   * @param {Array} entries candidate entries (already filtered for liveness/enabled)
   * @param {{exclude?: Set<string>}} [options] prefer entries whose key is not excluded
   */
  select(entries, options = {}) {
    const usable = (entries || []).filter((entry) => entry && entry.alive !== false);
    if (usable.length === 0) return null;
    const excluded = options.exclude || null;
    let pool = usable;
    if (excluded && excluded.size > 0) {
      const preferred = usable.filter((entry) => !excluded.has(keyOf(entry)));
      if (preferred.length > 0) pool = preferred;
    }
    if (this.strategy === 'leastconn') return this._leastConn(pool);
    if (this.strategy === 'auto') return this._auto(pool, options);
    return this._weighted(pool);
  }

  _weighted(pool) {
    const positive = pool.filter((entry) => weightOf(entry) > 0);
    const candidates = positive.length > 0 ? positive : pool;
    const total = candidates.reduce((sum, entry) => sum + Math.max(1, weightOf(entry)), 0);
    let best = null;
    let bestScore = -Infinity;
    candidates.forEach((entry, index) => {
      const key = keyOf(entry, index);
      const weight = Math.max(1, weightOf(entry));
      const score = (this._current.get(key) || 0) + weight;
      this._current.set(key, score);
      if (score > bestScore) {
        best = { entry, key, score };
        bestScore = score;
      }
    });
    this._current.set(best.key, best.score - total);
    return best.entry;
  }

  /**
   * 自适应选路：压力优先、延迟决胜；满载节点优先排除。
   * @param {Array} pool
   * @param {{maxInFlight?:number}} [options]
   */
  _auto(pool, options = {}) {
    const limitOf = (entry) => {
      const explicit = Number(entry && entry.maxInFlight);
      if (Number.isFinite(explicit) && explicit > 0) return explicit;
      const global = Number(options.maxInFlight);
      return Number.isFinite(global) && global > 0 ? global : Infinity;
    };
    const latencyOf = (entry) => {
      const health = (entry && entry.health) || {};
      const latency = Number(health.latencyMs);
      if (Number.isFinite(latency) && latency >= 0) return latency;
      const stats = (entry && entry.stats) || {};
      const avg = Number(stats.avgLatencyMs);
      return Number.isFinite(avg) && avg >= 0 ? avg : 500;
    };

    const withCapacity = pool.filter((entry) => Math.max(0, Number(entry.inFlight) || 0) < limitOf(entry));
    const candidates = withCapacity.length > 0 ? withCapacity : pool;

    let best = null;
    let bestPressure = Infinity;
    let bestLatency = Infinity;
    candidates.forEach((entry) => {
      const weight = Math.max(1, weightOf(entry));
      const pressure = (Math.max(0, Number(entry.inFlight) || 0) + 1) / weight;
      const latency = latencyOf(entry);
      if (
        pressure < bestPressure * 0.85 ||
        (pressure <= bestPressure * 1.15 && latency < bestLatency)
      ) {
        best = entry;
        bestPressure = pressure;
        bestLatency = latency;
      }
    });
    return best || this._leastConn(pool);
  }

  _leastConn(pool) {
    let best = null;
    let bestScore = Infinity;
    pool.forEach((entry) => {
      const inFlight = Math.max(0, Number(entry.inFlight) || 0);
      const completed = Math.max(0, Number(entry.stats && entry.stats.requests) || 0);
      // Prefer idle, then least busy, then least used (spreads cold starts).
      const score = inFlight * 1e9 + completed;
      if (score < bestScore) {
        best = entry;
        bestScore = score;
      }
    });
    this._cursor += 1;
    return best;
  }
}

function strateq(value) {
  const text = String(value || '').toLowerCase();
  if (text === 'auto' || text === 'adaptive') return 'auto';
  if (text === 'leastconn' || text === 'least_conn' || text === 'least-conn') return 'leastconn';
  return 'weighted';
}

module.exports = { Selector, weightOf, strateq };
