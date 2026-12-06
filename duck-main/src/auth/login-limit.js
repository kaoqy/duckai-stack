'use strict';

/**
 * 登录失败限流（提示词 §4.1）：同一 IP 在窗口期内（默认 15 分钟）最多 5 次失败，
 * 超过后锁定并指数退避（15min → 30min → 60min …，上限 24h）。登录成功清零。
 *
 * 说明：状态在内存里，单实例有效；多副本需要外置存储（本次范围外，README 会写清）。
 * 所有方法都接受 now（便于测试），不依赖真实时钟。
 */

const DEFAULTS = {
  maxAttempts: 5,
  windowMs: 15 * 60 * 1000,
  maxBackoffMs: 24 * 60 * 60 * 1000,
  maxEntries: 10000,
};

function createLoginLimiter(options = {}) {
  const maxAttempts = Math.max(1, Number(options.maxAttempts) || DEFAULTS.maxAttempts);
  const windowMs = Math.max(1000, Number(options.windowMs) || DEFAULTS.windowMs);
  const maxBackoffMs = Math.max(windowMs, Number(options.maxBackoffMs) || DEFAULTS.maxBackoffMs);
  const maxEntries = Math.max(100, Number(options.maxEntries) || DEFAULTS.maxEntries);
  const states = new Map();
  let lastSweepAt = 0;

  function key(ip) {
    return ip === undefined || ip === null || ip === '' ? 'unknown' : String(ip);
  }

  function entry(id, now) {
    let state = states.get(id);
    if (!state) {
      state = { failures: [], strikes: 0, blockedUntil: 0, lastAt: now };
      states.set(id, state);
    }
    return state;
  }

  function prune(state, now) {
    if (!state.failures.length) return;
    const cutoff = now - windowMs;
    state.failures = state.failures.filter((ts) => ts > cutoff);
  }

  function retryAfterOf(state, now) {
    if (!state.blockedUntil) return 0;
    return Math.max(0, Math.ceil((state.blockedUntil - now) / 1000));
  }

  /** 请求前检查。 */
  function check(ip, now = Date.now()) {
    maybeSweep(now);
    const state = states.get(key(ip));
    if (!state) return { allowed: true, attemptsLeft: maxAttempts, retryAfter: 0, blocked: false };
    if (state.blockedUntil > now) {
      return { allowed: false, attemptsLeft: 0, retryAfter: retryAfterOf(state, now), blocked: true };
    }
    prune(state, now);
    if (state.failures.length >= maxAttempts) {
      // 窗口内已达上限但还没设 blockedUntil（例如窗口刚好重置）：立即锁定
      block(state, now);
      return { allowed: false, attemptsLeft: 0, retryAfter: retryAfterOf(state, now), blocked: true };
    }
    return {
      allowed: true,
      attemptsLeft: Math.max(0, maxAttempts - state.failures.length),
      retryAfter: 0,
      blocked: false,
    };
  }

  function block(state, now) {
    state.strikes += 1;
    const backoff = Math.min(windowMs * 2 ** (state.strikes - 1), maxBackoffMs);
    state.blockedUntil = now + backoff;
    state.failures = [];
    state.lastAt = now;
  }

  /** 记一次失败。返回与 check 同形状的结果（attemptsLeft / retryAfter）。 */
  function fail(ip, now = Date.now()) {
    const state = entry(key(ip), now);
    prune(state, now);
    state.failures.push(now);
    state.lastAt = now;
    if (state.failures.length >= maxAttempts) {
      block(state, now);
      return { allowed: false, attemptsLeft: 0, retryAfter: retryAfterOf(state, now), blocked: true };
    }
    return {
      allowed: true,
      attemptsLeft: Math.max(0, maxAttempts - state.failures.length),
      retryAfter: 0,
      blocked: false,
    };
  }

  function success(ip) {
    states.delete(key(ip));
  }

  function reset(ip) {
    if (ip === undefined) states.clear();
    else states.delete(key(ip));
  }

  function sweep(now = Date.now()) {
    lastSweepAt = now;
    const idle = Math.max(windowMs * 4, 3600000);
    for (const [id, state] of states) {
      const active = state.blockedUntil > now;
      if (!active && now - (state.lastAt || 0) > idle) states.delete(id);
    }
  }

  function maybeSweep(now) {
    if (states.size < 256) return;
    if (now - lastSweepAt < 60000) return;
    sweep(now);
  }

  function snapshot() {
    return {
      entries: states.size,
      maxAttempts,
      windowMs,
      blocked: [...states.entries()].filter(([, state]) => state.blockedUntil > Date.now()).length,
      maxEntries,
    };
  }

  return {
    check,
    fail,
    success,
    reset,
    sweep,
    snapshot,
    get maxAttempts() {
      return maxAttempts;
    },
    get windowMs() {
      return windowMs;
    },
  };
}

/** 从 config 构造（缺 config 时用默认值）。 */
function createLoginLimiterFromConfig(config) {
  let maxAttempts = DEFAULTS.maxAttempts;
  let windowMs = DEFAULTS.windowMs;
  try {
    if (config && typeof config.value === 'function') {
      const attempts = Number(config.value('admin.loginMaxAttempts'));
      if (Number.isFinite(attempts) && attempts > 0) maxAttempts = attempts;
      const window = Number(config.value('admin.loginWindowMs'));
      if (Number.isFinite(window) && window > 0) windowMs = window;
    }
  } catch (error) {
    // config 未初始化
  }
  return createLoginLimiter({ maxAttempts, windowMs });
}

module.exports = { createLoginLimiter, createLoginLimiterFromConfig, DEFAULTS };
