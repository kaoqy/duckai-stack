'use strict';

/**
 * Socks node health (requirement §4.5 / 契约 §7):
 *   TCP connect + SOCKS CONNECT probe to a known target, record latency /
 *   last success / error, re-check on an interval, remove a node after
 *   `proxy.failThreshold` consecutive failures, restore it on the next success.
 *
 * The probe itself is `probeSocksNode()` from socks5.js (a real handshake, not a
 * ping). This module only owns the state machine + scheduling so it can be unit
 * tested with an injected probe.
 */

const { probeSocksNode } = require('./socks5');

const DEFAULT_PROBE_TARGET = { host: 'duck.ai', port: 443 };
const DEFAULT_FAIL_THRESHOLD = 3;
const DEFAULT_INTERVAL_MS = 300000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;

/** "duck.ai:443" / "[::1]:1080" / "duck.ai" -> { host, port } */
function parseProbeTarget(value) {
  if (!value) return { ...DEFAULT_PROBE_TARGET };
  if (typeof value === 'object' && value.host) {
    return { host: String(value.host), port: Number(value.port) || 443 };
  }
  const text = String(value).trim();
  if (!text) return { ...DEFAULT_PROBE_TARGET };
  const bracket = text.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (bracket) return { host: bracket[1], port: Number(bracket[2]) || 443 };
  const index = text.lastIndexOf(':');
  if (index > 0 && /^\d+$/.test(text.slice(index + 1))) {
    return { host: text.slice(0, index), port: Number(text.slice(index + 1)) };
  }
  return { host: text, port: 443 };
}

function entryEnabled(entry) {
  return !!entry && entry.enabled !== false && !entry.broken;
}

/** A node may be selected only while enabled and not removed by the fail threshold. */
function entryIsAlive(entry) {
  return entryEnabled(entry) && entry.removed !== true;
}

function errorString(error) {
  if (!error) return null;
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string') return error.message;
  return String(error);
}

/**
 * Fold one probe result into the entry (mutates it) and return the entry.
 * Success resets the streak and lifts removal; the Nth consecutive failure
 * removes the node from rotation until a later probe succeeds.
 */
function applyProbeResult(entry, result, options = {}) {
  const failThreshold = Number(options.failThreshold) > 0 ? Number(options.failThreshold) : DEFAULT_FAIL_THRESHOLD;
  const now = Number(options.now) || Date.now();
  const ok = !!(result && result.ok);
  const latency = result && (result.latencyMs !== undefined ? result.latencyMs : result.latency_ms);
  entry.health = {
    ok,
    latency_ms: latency === undefined || latency === null ? null : Math.max(0, Math.round(Number(latency))),
    checked_at: (result && (result.checkedAt || result.checked_at)) || now,
    error: ok ? null : errorString(result && result.error) || 'probe failed',
  };
  if (ok) {
    entry.failStreak = 0;
    entry.removed = false;
    entry.removedAt = null;
    entry.healthy = true;
    entry.lastSuccessAt = now;
    entry.lastError = null;
  } else {
    entry.failStreak = (Number(entry.failStreak) || 0) + 1;
    entry.healthy = false;
    entry.lastError = {
      code: (result && result.error && result.error.code) || 'ERR_SOCKS_PROBE',
      message: errorString(result && result.error) || 'probe failed',
      at: now,
    };
    if (entry.failStreak >= failThreshold && !entry.removed) {
      entry.removed = true;
      entry.removedAt = now;
    }
  }
  return entry;
}

/** Count one request-level failure against a node (network/proxy errors only). */
function applyRequestFailure(entry, error, options = {}) {
  return applyProbeResult(
    entry,
    {
      ok: false,
      latencyMs: options.latencyMs,
      checkedAt: options.now || Date.now(),
      error: { code: (error && error.code) || 'ERR_UPSTREAM', message: errorString(error) || 'request failed' },
    },
    options,
  );
}

/** Count one successful request (clears the failure streak without a probe). */
function applyRequestSuccess(entry) {
  entry.failStreak = 0;
  if (entry.removed) {
    entry.removed = false;
    entry.removedAt = null;
  }
  entry.healthy = true;
  return entry;
}

/**
 * Periodic re-checker. Probes *enabled* nodes (including removed ones, so a
 * recovered node comes back), bounded concurrency, never overlapping runs.
 */
class HealthMonitor {
  constructor(options = {}) {
    this.getEntries = typeof options.getEntries === 'function' ? options.getEntries : () => [];
    this.failThreshold = Number(options.failThreshold) > 0 ? Number(options.failThreshold) : DEFAULT_FAIL_THRESHOLD;
    this.intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : DEFAULT_INTERVAL_MS;
    this.probeTimeoutMs = Number(options.probeTimeoutMs) > 0 ? Number(options.probeTimeoutMs) : DEFAULT_PROBE_TIMEOUT_MS;
    this.target = parseProbeTarget(options.target);
    this.concurrency = Math.max(1, Number(options.concurrency) || 4);
    this.onChange = typeof options.onChange === 'function' ? options.onChange : null;
    this.logger = options.logger || null;
    this.probe = typeof options.probe === 'function' ? options.probe : (entry) => this.defaultProbe(entry);
    this.timer = null;
    this.running = null;
    this.runs = 0;
    this.lastRunAt = 0;
  }

  defaultProbe(entry) {
    return probeSocksNode(entry.node, { target: this.target, timeoutMs: this.probeTimeoutMs });
  }

  _log(level, message, fields) {
    const logger = this.logger;
    if (logger && typeof logger[level] === 'function') logger[level](message, fields);
  }

  start() {
    this.stop();
    this.timer = setInterval(() => {
      this.checkAll().catch(() => {});
    }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  setIntervalMs(intervalMs) {
    const next = Number(intervalMs) > 0 ? Number(intervalMs) : DEFAULT_INTERVAL_MS;
    if (next === this.intervalMs) return this;
    this.intervalMs = next;
    if (this.timer) this.start();
    return this;
  }

  setFailThreshold(value) {
    if (Number(value) > 0) this.failThreshold = Number(value);
    return this;
  }

  setTarget(value) {
    this.target = parseProbeTarget(value);
    return this;
  }

  setProbeTimeoutMs(value) {
    if (Number(value) > 0) this.probeTimeoutMs = Number(value);
    return this;
  }

  /** Probe one entry, fold the result in, notify. */
  async checkEntry(entry) {
    if (!entry) return null;
    const result = await Promise.resolve(this.probe(entry)).catch((error) => ({
      ok: false,
      latencyMs: 0,
      checkedAt: Date.now(),
      error: { code: (error && error.code) || 'ERR_SOCKS_PROBE', message: errorString(error) },
    }));
    applyProbeResult(entry, result, { failThreshold: this.failThreshold });
    if (this.onChange) {
      try {
        this.onChange(entry, result);
      } catch (error) {
        this._log('warn', '[proxy] health onChange hook failed', { error: error.message });
      }
    }
    return result;
  }

  /** Probe every enabled entry (removed ones too, so they can recover). */
  async checkAll(options = {}) {
    if (this.running) return this.running;
    const includeDisabled = options.includeDisabled === true;
    const entries = (this.getEntries() || []).filter((entry) => entryEnabled(entry) || includeDisabled);
    this.lastRunAt = Date.now();
    this.running = (async () => {
      const results = [];
      let cursor = 0;
      const workers = new Array(Math.min(this.concurrency, Math.max(1, entries.length))).fill(0).map(async () => {
        for (;;) {
          const index = cursor;
          cursor += 1;
          if (index >= entries.length) return;
          const entry = entries[index];
          const result = await this.checkEntry(entry);
          results.push({ entry, result });
        }
      });
      await Promise.all(workers);
      this.runs += 1;
      this._log('debug', '[proxy] health sweep finished', {
        nodes: entries.length,
        alive: (this.getEntries() || []).filter(entryIsAlive).length,
      });
      return results;
    })();
    try {
      return await this.running;
    } finally {
      this.running = null;
    }
  }
}

module.exports = {
  HealthMonitor,
  applyProbeResult,
  applyRequestFailure,
  applyRequestSuccess,
  entryEnabled,
  entryIsAlive,
  parseProbeTarget,
  errorString,
  DEFAULT_PROBE_TARGET,
  DEFAULT_FAIL_THRESHOLD,
  DEFAULT_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
};
