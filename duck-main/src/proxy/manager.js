'use strict';

/**
 * UpstreamManager — 契约 §7 / 需求 §4.5 的实现。
 *
 * 职责：
 *  1. 节点池：来自 DB `proxy_node`（repo.proxies.listRaw，DB 优先），否则环境变量
 *     `SOCKS_NODES`（`host:port[:user[:pass]][@tag]` 逗号分隔）。
 *  2. 分流：加权平滑轮询（默认）或最少连接，见 selection.js。
 *  3. 健康：TCP + SOCKS CONNECT 探测（health.js → socks5.probeSocksNode），
 *     连续 N 次失败摘除、探测成功恢复、定时重检、结果写回 proxy_health。
 *  4. 熔断回退：池内无存活节点 → 整条链路回退 croxy 网页会话（fallback），
 *     绝不因"没有 socks 节点"整体 502。
 *  5. 与 DuckAIClient 集成：每条节点一个 undici.Agent（自定义 SOCKS connector）
 *     作为 `dispatcher` 注入 DuckAIClient；chat / generateImage / editImage
 *     签名与 pool.js 的 runner 一致，流式仍用 onText/onReasoning 回调。
 *  6. 重试：只对*节点/网络*类失败在池内换节点重试（指数退避 + 抖动）；
 *     已 flush 过任何流的响应绝不重试。418/captcha 等 HTTP 级可重试错误交给
 *     server.js 的 withRetry（避免双层重试相乘）。
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const { DuckAIError } = require('../errors');
const { DuckAIClient } = require('../client');
const { normalizeNode, parseSocksNodes, createSocksAgent, SOCKS_ERROR_CODES } = require('./socks5');
const { Selector } = require('./selection');
const {
  HealthMonitor,
  applyProbeResult,
  applyRequestFailure,
  applyRequestSuccess,
  entryIsAlive,
  parseProbeTarget,
  errorString,
} = require('./health');

const DEFAULT_SETTINGS = {
  strategy: 'weighted',
  checkIntervalMs: 300000,
  failThreshold: 3,
  probeTimeoutMs: 8000,
  probeTarget: 'duck.ai:443',
  connectTimeoutMs: 10000,
  totalTimeoutMs: 300000,
  retryMax: 2,
  retryBaseMs: 500,
  retryMaxMs: 8000,
  poolSize: 4,
  maxInFlight: 8,
  queueTimeoutMs: 30000,
  queueWaitMs: 30000,
};

const NETWORK_CODE_RE =
  /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_[A-Z_]+|ABORT_ERR)$/;

/**
 * 节点/网络类失败：说明"这个出口不行"，值得换节点重试。
 * HTTP 级错误（400/401/418/...）与业务错误不在此列。
 */
function isNodeError(error) {
  if (!error) return false;
  if (error.name === 'SocksError') return true;
  let current = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const code = String(current.code || '');
    if (code.startsWith('ERR_SOCKS_')) return true;
    if (NETWORK_CODE_RE.test(code)) return true;
    if (current.name === 'SocksError') return true;
    current = current.cause;
  }
  const status = Number(error.status);
  if (status === 502 || status === 504) return true;
  const message = String(error.message || '');
  if (/fetch failed|socket hang up|other side closed|ECONNREFUSED|ECONNRESET|socks (proxy|connector)/i.test(message)) {
    return true;
  }
  return false;
}

/** Exponential backoff with jitter (50%..100% of the exponential step). */
function backoffMs(attempt, baseMs, maxMs, random = Math.random) {
  const step = Math.max(1, Number(baseMs) || DEFAULT_SETTINGS.retryBaseMs);
  const cap = Math.max(step, Number(maxMs) || DEFAULT_SETTINGS.retryMaxMs);
  const exponential = Math.min(cap, step * 2 ** Math.max(0, Number(attempt) - 1));
  const jitter = 0.5 + random() * 0.5;
  return Math.max(1, Math.round(exponential * jitter));
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      cleanup();
      const error = new Error('request aborted');
      error.name = 'AbortError';
      error.code = 'ABORT_ERR';
      reject(error);
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal && signal.aborted) {
      onAbort();
      return;
    }
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    if (timer.unref) timer.unref();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function withDeadline(promise, timeoutMs, label = 'deadline') {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, label }), timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise.then((value) => ({ value })), timeout]).finally(() => clearTimeout(timer));
}

function todayKey(now = Date.now()) {
  return Math.floor(now / 86400000);
}

/** Very rough byte estimate for in-memory `todayBytes` (DB has the real number). */
function estimateBytes(result) {
  if (!result) return 0;
  let bytes = 0;
  if (typeof result.text === 'string') bytes += Buffer.byteLength(result.text);
  if (typeof result.reasoning === 'string') bytes += Buffer.byteLength(result.reasoning);
  if (typeof result.title === 'string') bytes += Buffer.byteLength(result.title);
  if (Array.isArray(result.images)) {
    for (const image of result.images) {
      const data = image && (image.b64Image || image.b64_json || image.data);
      if (typeof data === 'string') bytes += Math.round(data.length * 0.75);
    }
  }
  return bytes;
}

/** Config module (`config.value(key)`) 或纯对象两种形态都支持。 */
function readConfig(config, key, fallback) {
  try {
    if (config && typeof config.value === 'function') {
      const value = config.value(key);
      if (value !== undefined && value !== null) return value;
    }
  } catch (error) {
    /* ignore */
  }
  try {
    const snapshot = config && typeof config.get === 'function' ? config.get() : config;
    let current = snapshot;
    for (const part of String(key).split('.')) {
      if (!current || typeof current !== 'object') return fallback;
      current = current[part];
    }
    if (current !== undefined && current !== null) return current;
  } catch (error) {
    /* ignore */
  }
  return fallback;
}

function readConfigSnapshot(config) {
  try {
    if (config && typeof config.get === 'function') return config.get() || {};
  } catch (error) {
    /* ignore */
  }
  return config && typeof config === 'object' ? config : {};
}

/** repo.proxies 适配层：data-auth 尚未交付时也能跑（返回空 → 用环境变量）。 */
function createRepoAdapter(repo) {
  const proxies = repo && repo.proxies;
  if (!proxies) {
    return {
      available: false,
      listRaw: () => [],
      get: () => null,
      setHealth: () => false,
    };
  }
  const has = (name) => typeof proxies[name] === 'function';
  return {
    available: has('listRaw') || has('list') || has('get'),
    listRaw(options = {}) {
      if (has('listRaw')) return proxies.listRaw(options) || [];
      if (has('list')) {
        const rows = proxies.list() || [];
        return rows.map((row) => {
          const full = has('get') ? proxies.get(row.id) : null;
          return {
            ...row,
            password: full && full.password !== undefined ? full.password : null,
            __passwordMissing: !full || full.password === undefined || full.password === null,
          };
        });
      }
      return [];
    },
    get(id) {
      return has('get') ? proxies.get(id) : null;
    },
    setHealth(id, health) {
      // env/string ids (env-1, ...) have no proxy_node row: never write health for them.
      const numericId = Number(id);
      if (!has('setHealth') || !Number.isInteger(numericId) || numericId <= 0) return false;
      try {
        proxies.setHealth(numericId, {
          ok: !!health.ok,
          latency_ms: health.latency_ms === undefined ? null : health.latency_ms,
          error: health.error ? String(health.error) : null,
          checked_at: health.checked_at,
        });
        return true;
      } catch (error) {
        return false;
      }
    },
  };
}

class UpstreamManager {
  /**
   * @param {object} options
   * @param {object} options.config   config 模块（server.js 传入）
   * @param {object} [options.repo]   db repo（repo.proxies）
   * @param {object} [options.logger]
   * @param {object} [options.fallback] croxy runner（legacy.runner）
   * @param {Function} [options.onFallback] 返回最新 fallback runner 的工厂
   */
  constructor(options = {}) {
    this.config = options.config || null;
    this.repo = options.repo || null;
    this.logger = options.logger || null;
    this.fallbackRunner = options.fallback || null;
    this.options = options;
    this.repoAdapter = options.repoAdapter || createRepoAdapter(this.repo);
    this.clientFactory =
      typeof options.clientFactory === 'function'
        ? options.clientFactory
        : (entry, clientOptions) => new DuckAIClient(clientOptions);
    this.clientOptions = { ...(options.clientOptions || {}) };
    this.selector = new Selector(DEFAULT_SETTINGS.strategy);
    this.settings = { ...DEFAULT_SETTINGS };
    /** @type {Map<string, object>} */
    this.entries = new Map();
    this.mode = 'croxy';
    this.monitor = null;
    this._als = new AsyncLocalStorage();
    this._waiters = [];
    this._lastProxyId = null;
    this._closed = false;
    this._configSubscription = null;
    this._applyScheduled = null;
    this._degraded = [];
    this.stats = {
      requests: 0,
      successes: 0,
      failures: 0,
      nodeFailures: 0,
      fallbacks: 0,
      retries: 0,
      removed: 0,
      lastError: null,
    };
    this._readSettings();
  }

  /* ------------------------------- 生命周期 ------------------------------- */

  async init() {
    this._readSettings();
    this._load();
    this.selector.setStrategy(this.settings.strategy);
    this.monitor = new HealthMonitor({
      getEntries: () => [...this.entries.values()],
      failThreshold: this.settings.failThreshold,
      intervalMs: this.settings.checkIntervalMs,
      probeTimeoutMs: this.settings.probeTimeoutMs,
      target: this.settings.probeTarget,
      logger: this.logger,
      onChange: (entry, result) => this._onProbe(entry, result),
    });
    this.monitor.start();
    this._subscribeConfig();
    if (this.entries.size > 0) {
      // 初次探测有界：节点全挂也不能阻塞启动（最多 ~2 个探测超时）
      const budget = Math.min(this.settings.probeTimeoutMs * 2, 15000);
      const outcome = await withDeadline(this.monitor.checkAll(), budget, 'initial-probe');
      if (outcome.timedOut) this._log('warn', '[proxy] initial health sweep timed out; continuing in background');
    }
    this._refreshMode();
    this._log('info', '[proxy] upstream manager ready', {
      mode: this.mode,
      nodes: this.entries.size,
      alive: this._aliveEntries().length,
      strategy: this.settings.strategy,
      source: this._nodeSource,
      degraded: this._degraded,
    });
    return this;
  }

  /** 预热：socks 模式下立刻做一轮健康探测；croxy 模式下预热回退池。不抛错。 */
  async warm() {
    if (this._closed) return this;
    try {
      if (this.mode === 'socks' && this.monitor && this.entries.size) {
        await withDeadline(this.monitor.checkAll(), Math.min(this.settings.probeTimeoutMs * 2, 15000), 'warm-probe');
        this._refreshMode();
      }
      if (this.mode === 'croxy') {
        const runner = this._fallbackSafe();
        if (runner && typeof runner.warm === 'function') {
          const outcome = await withDeadline(Promise.resolve().then(() => runner.warm()), 20000, 'warm-croxy');
          if (outcome.timedOut) this._log('warn', '[proxy] croxy fallback warm timed out');
        }
      }
    } catch (error) {
      this._log('warn', '[proxy] warm failed (will retry lazily)', { error: error.message });
    }
    return this;
  }

  async close() {
    this._closed = true;
    if (this._configSubscription && typeof this.config?.onChange === 'function' && typeof this.config?.offChange === 'function') {
      try {
        this.config.offChange(this._configSubscription);
      } catch (error) {
        /* ignore */
      }
    }
    this._configSubscription = null;
    if (this._applyScheduled) clearTimeout(this._applyScheduled);
    if (this.monitor) this.monitor.stop();
    for (const entry of this.entries.values()) {
      try {
        await entry.agent?.close?.();
      } catch (error) {
        /* ignore */
      }
    }
    this.entries.clear();
    this._waiters = [];
    this._log('info', '[proxy] upstream manager closed');
  }

  /* ------------------------------- 配置/节点 ------------------------------ */

  _readSettings() {
    const config = this.config;
    const snapshot = readConfigSnapshot(config);
    const envNodes = typeof snapshot.socksNodes === 'string' && snapshot.socksNodes
      ? snapshot.socksNodes
      : process.env.SOCKS_NODES || '';
    const socksEnabled =
      snapshot.socksEnabled === false ? false : readConfig(config, 'socksEnabled', true) !== false;
    this.settings = {
      enabled: socksEnabled,
      strategy: String(readConfig(config, 'proxy.strategy', DEFAULT_SETTINGS.strategy)),
      checkIntervalMs: Number(readConfig(config, 'proxy.checkIntervalMs', DEFAULT_SETTINGS.checkIntervalMs)),
      failThreshold: Number(readConfig(config, 'proxy.failThreshold', DEFAULT_SETTINGS.failThreshold)),
      probeTimeoutMs: Number(readConfig(config, 'proxy.probeTimeoutMs', DEFAULT_SETTINGS.probeTimeoutMs)),
      probeTarget: readConfig(config, 'proxy.probeTarget', DEFAULT_SETTINGS.probeTarget),
      connectTimeoutMs: Number(readConfig(config, 'timeouts.connectMs', DEFAULT_SETTINGS.connectTimeoutMs)),
      totalTimeoutMs: Number(readConfig(config, 'timeouts.totalMs', DEFAULT_SETTINGS.totalTimeoutMs)),
      retryMax: Math.max(0, Number(readConfig(config, 'retry.max', DEFAULT_SETTINGS.retryMax))),
      retryBaseMs: Number(readConfig(config, 'retry.baseMs', DEFAULT_SETTINGS.retryBaseMs)),
      retryMaxMs: Number(readConfig(config, 'retry.maxMs', DEFAULT_SETTINGS.retryMaxMs)),
      poolSize: Math.max(1, Number(readConfig(config, 'pool.size', DEFAULT_SETTINGS.poolSize))),
      // 每个 socks 出口的并发上限（与 croxy 会话池大小解耦）：多节点高并发的核心旋钮
      maxInFlight: Math.max(1, Number(readConfig(config, 'proxy.maxInFlight', DEFAULT_SETTINGS.maxInFlight))),
      queueTimeoutMs: Number(readConfig(config, 'queue.timeoutMs', DEFAULT_SETTINGS.queueTimeoutMs)),
      queueWaitMs: Math.max(1000, Number(readConfig(config, 'proxy.queueWaitMs', DEFAULT_SETTINGS.queueWaitMs))),
      envNodes,
      captchaSolver: snapshot.captchaSolver,
      debug: snapshot.debug,
    };
    return this.settings;
  }

  /**
   * 节点来源：DB（proxy_node）优先；DB 无任何行时退回 `SOCKS_NODES`。
   * 任何来源失败都只降级，不抛错——init() 不该因为"没配节点"而失败。
   */
  _load() {
    let raw = [];
    let source = 'none';
    try {
      const rows = this.repoAdapter.listRaw({ enabledOnly: false }) || [];
      if (rows.length > 0) {
        raw = rows;
        source = 'db';
        if (rows.some((row) => row.__passwordMissing)) {
          this._degraded.push('repo.proxies 无 listRaw/password 字段：密码不可用（data-auth 适配层）');
        }
      }
    } catch (error) {
      this._log('error', '[proxy] failed to read proxy nodes from db; falling back to SOCKS_NODES', {
        error: error.message,
      });
      this._degraded.push(`读取 DB 节点失败: ${error.message}`);
    }
    if (raw.length === 0) {
      try {
        raw = parseSocksNodes(this.settings.envNodes);
        if (raw.length > 0) source = 'env';
      } catch (error) {
        this._log('error', '[proxy] SOCKS_NODES is invalid', { error: error.message });
        this._degraded.push(`SOCKS_NODES 解析失败: ${error.message}`);
        raw = [];
      }
    }
    this._nodeSource = source;
    if (!this.settings.enabled) {
      this._log('info', '[proxy] SOCKS_ENABLED=false：强制使用 croxy 回退');
      raw = [];
    }

    const next = new Map();
    for (const row of raw) {
      let node;
      try {
        node = normalizeNode(row);
      } catch (error) {
        this._log('warn', '[proxy] skipping invalid proxy node', { error: error.message, row: { ...row, password: undefined } });
        continue;
      }
      const key = node.id === null || node.id === undefined ? `${node.type}://${node.host}:${node.port}` : String(node.id);
      const existing = this.entries.get(key);
      if (existing && sameNode(existing.node, node)) {
        existing.enabled = node.enabled !== false;
        existing.weight = node.weight;
        existing.label = node.label;
        next.set(key, existing);
        continue;
      }
      if (existing) this._disposeEntry(existing);
      next.set(key, this._createEntry(node));
    }
    for (const [key, entry] of this.entries) {
      if (!next.has(key)) this._disposeEntry(entry);
    }
    this.entries = next;
    this.selector.reset();
    return next;
  }

  _createEntry(node) {
    const key = node.id === null || node.id === undefined ? `${node.type}://${node.host}:${node.port}` : String(node.id);
    const entry = {
      key,
      id: node.id === null || node.id === undefined ? null : node.id,
      node,
      label: node.label,
      weight: node.weight,
      enabled: node.enabled !== false,
      health: { ok: null, latency_ms: null, checked_at: null, error: null },
      failStreak: 0,
      removed: false,
      removedAt: null,
      healthy: null,
      broken: null,
      inFlight: 0,
      agent: null,
      client: null,
      retired: false,
      stats: {
        requests: 0,
        successes: 0,
        failures: 0,
        totalLatencyMs: 0,
        todayBytes: 0,
        dayKey: todayKey(),
        lastUsedAt: 0,
        lastError: null,
      },
    };
    if (node.type !== 'socks5' && node.type !== 'socks4') {
      // DB 的 proxy_node.type 允许 http，但 src/proxy 只实现 socks5 / socks4。
      // 明确标记 broken，让后台看到原因，而不是静默连不通。
      entry.broken = `不支持的代理类型 "${node.type}"（src/proxy 目前只实现 socks5 / socks4）`;
      entry.health.error = entry.broken;
      entry.removed = true;
      this._log('warn', '[proxy] unsupported proxy type in node pool', {
        node: `${node.host}:${node.port}`,
        type: node.type,
      });
      return entry;
    }
    try {
      entry.agent = createSocksAgent(node, {
        connectTimeoutMs: this.settings.connectTimeoutMs,
        connections: this.settings.poolSize,
      });
    } catch (error) {
      entry.broken = error.message;
      entry.health.error = error.message;
      entry.removed = true;
      this._log('error', '[proxy] cannot create socks dispatcher for node', {
        node: `${node.host}:${node.port}`,
        error: error.message,
      });
    }
    return entry;
  }

  _disposeEntry(entry) {
    entry.retired = true;
    const closeAgent = () => {
      try {
        entry.agent?.close?.().catch?.(() => {});
      } catch (error) {
        /* ignore */
      }
    };
    if (entry.agent) {
      if (entry.inFlight > 0) {
        const timer = setTimeout(closeAgent, 30000);
        if (timer.unref) timer.unref();
      } else {
        closeAgent();
      }
    }
  }

  _subscribeConfig() {
    const config = this.config;
    if (!config || typeof config.onChange !== 'function' || this._configSubscription) return;
    try {
      this._configSubscription = () => {
        if (this._closed || this._applyScheduled) return;
        // 采样合并：setting 批量更新时只重建一次
        this._applyScheduled = setTimeout(() => {
          this._applyScheduled = null;
          try {
            this.applyConfig();
          } catch (error) {
            this._log('warn', '[proxy] applyConfig after config change failed', { error: error.message });
          }
        }, 50);
        if (this._applyScheduled.unref) this._applyScheduled.unref();
      };
      config.onChange(this._configSubscription);
    } catch (error) {
      this._log('warn', '[proxy] config.onChange unavailable', { error: error.message });
    }
  }

  /** 热生效：重读配置 + 重载节点 + 重建调度器/健康参数。返回摘要。 */
  applyConfig() {
    const before = { mode: this.mode, nodes: this.entries.size, strategy: this.settings.strategy };
    this._readSettings();
    this._load();
    this.selector.setStrategy(this.settings.strategy);
    if (this.monitor) {
      this.monitor
        .setFailThreshold(this.settings.failThreshold)
        .setTarget(this.settings.probeTarget)
        .setProbeTimeoutMs(this.settings.probeTimeoutMs)
        .setIntervalMs(this.settings.checkIntervalMs);
    }
    this._refreshMode();
    const summary = {
      ok: true,
      mode: this.mode,
      nodes: this.entries.size,
      alive: this._aliveEntries().length,
      strategy: this.settings.strategy,
      source: this._nodeSource,
      changed: before.mode !== this.mode || before.nodes !== this.entries.size,
    };
    this._log('info', '[proxy] applyConfig', summary);
    return summary;
  }

  /* --------------------------------- 模式 --------------------------------- */

  _aliveEntries() {
    return [...this.entries.values()].filter(entryIsAlive);
  }

  _refreshMode() {
    const next = this._aliveEntries().length > 0 && this.settings.enabled ? 'socks' : 'croxy';
    if (next !== this.mode) {
      this._log(next === 'croxy' ? 'warn' : 'info', '[proxy] mode change', {
        from: this.mode,
        to: next,
        alive: this._aliveEntries().length,
        nodes: this.entries.size,
        reason:
          next === 'croxy'
            ? '池内无存活 socks 节点，回退 croxy 网页会话模式'
            : 'socks 节点恢复可用',
      });
      this.mode = next;
      if (next === 'croxy') {
        this._lastProxyId = null;
        this._resolveFallback();
      }
    }
    return this.mode;
  }

  _resolveFallback() {
    if (typeof this.options.onFallback !== 'function') return this.fallbackRunner;
    try {
      const runner = this.options.onFallback();
      if (runner) this.fallbackRunner = runner;
    } catch (error) {
      this._log('warn', '[proxy] onFallback threw; keeping previous fallback', { error: error.message });
    }
    return this.fallbackRunner;
  }

  _fallbackSafe() {
    return this._resolveFallback() || this.fallbackRunner || null;
  }

  _fallback() {
    const runner = this._fallbackSafe();
    if (!runner) {
      const error = new DuckAIError(
        '没有任何可用上游：socks 节点池为空，且未配置 croxy 网页会话回退',
        { code: 'ERR_UPSTREAM', status: 502 },
      );
      throw error;
    }
    return runner;
  }

  /* ------------------------------- 健康/记账 ------------------------------- */

  _onProbe(entry, result) {
    this.repoAdapter.setHealth(entry.id, entry.health);
    this.stats.removed = this._removedCount();
    this._refreshMode();
    return result;
  }

  _removedCount() {
    return [...this.entries.values()].filter((entry) => entry.removed).length;
  }

  _onRequestSuccess(entry, result, latencyMs) {
    entry.stats.successes += 1;
    entry.stats.totalLatencyMs += Math.max(0, Number(latencyMs) || 0);
    if (entry.stats.dayKey !== todayKey()) {
      entry.stats.dayKey = todayKey();
      entry.stats.todayBytes = 0;
    }
    entry.stats.todayBytes += estimateBytes(result);
    entry.stats.lastUsedAt = Date.now();
    applyRequestSuccess(entry);
    this.stats.successes += 1;
    this._refreshMode();
  }

  _onRequestFailure(entry, error, latencyMs) {
    entry.stats.failures += 1;
    entry.stats.lastError = { code: error.code || null, message: errorString(error), at: Date.now() };
    applyRequestFailure(entry, error, { failThreshold: this.settings.failThreshold, latencyMs });
    entry.stats.lastUsedAt = Date.now();
    this.repoAdapter.setHealth(entry.id, entry.health);
    this.stats.nodeFailures += 1;
    this.stats.lastError = { code: error.code || null, message: errorString(error), at: Date.now() };
    this._refreshMode();
  }

  /* --------------------------------- 选路 --------------------------------- */

  _pick(exclude) {
    const candidates = this._aliveEntries().filter((entry) => !entry.broken);
    if (candidates.length === 0) return null;
    return this.selector.select(candidates, { exclude });
  }

  _log(level, message, fields) {
    const logger = this.logger;
    if (logger && typeof logger[level] === 'function') {
      try {
        logger[level](message, fields);
        return;
      } catch (error) {
        /* ignore */
      }
    }
    if (level === 'error' || level === 'warn') {
      // 没有 logger 时不要吞掉重要信息（测试/独立使用）
      // eslint-disable-next-line no-console
      if (fields) console.error(message, fields);
      else console.error(message);
    }
  }

  _clientFor(entry) {
    if (entry.client) return entry.client;
    if (!entry.agent) {
      throw new DuckAIError(`proxy node ${entry.key} has no usable dispatcher: ${entry.broken || 'unknown'}`, {
        code: 'ERR_UPSTREAM',
        status: 503,
      });
    }
    const clientOptions = {
      timeout: this.settings.totalTimeoutMs,
      captchaSolver: this.settings.captchaSolver,
      debug: this.settings.debug,
      proxy: null,
      croxy: false,
      ...this.clientOptions,
      dispatcher: entry.agent,
    };
    entry.client = this.clientFactory(entry, clientOptions);
    return entry.client;
  }

  _withActiveProxy(entry, fn) {
    const proxyId = entry && entry.id !== null && entry.id !== undefined ? entry.id : null;
    return this._als.run({ proxyId, key: entry && entry.key }, fn);
  }

  /** v1 记账用：当前请求实际使用的 socks 节点 id（croxy 模式返回 null）。 */
  activeProxyId() {
    const store = this._als.getStore();
    if (store && store.proxyId !== undefined) return store.proxyId;
    if (this.mode !== 'socks') return null;
    return this._lastProxyId;
  }

  /* --------------------------------- 重试 --------------------------------- */

  _wrapCallbacks(params) {
    const state = { flushed: false };
    const wrapped = { ...(params || {}) };
    for (const name of ['onText', 'onReasoning', 'onEvent', 'onChunk', 'onTitle', 'onRaw']) {
      const fn = params && params[name];
      if (typeof fn !== 'function') continue;
      wrapped[name] = (...args) => {
        state.flushed = true;
        return fn(...args);
      };
    }
    return { wrapped, state };
  }

  /**
   * 在池内核上执行一次上游调用。只在节点/网络失败时换节点重试；
   * 一旦有任何流回调触发（state.flushed）就绝不再试。
   */
  async _execute(operation) {
    const { lane, params, invoke, fallback } = operation;
    const signal = params && params.signal;
    this._readSettings();
    this.selector.setStrategy(this.settings.strategy);
    this.stats.requests += 1;

    if (this.mode === 'croxy') return this._callFallback(lane, fallback);

    const { wrapped, state } = this._wrapCallbacks(params);
    const maxRetries = Math.max(0, this.settings.retryMax);
    const counted = new Set();
    let attempt = 0;
    let lastError = null;
    let lastEntry = null;

    for (;;) {
      if (signal && signal.aborted) throw lastError || abortError();
      const entry = this._pick(counted);
      if (!entry) break;
      counted.add(entry.key);
      lastEntry = entry;
      entry.inFlight += 1;
      entry.stats.requests += 1;
      // v1 记账在 await 之后才调 activeProxyId()，此时 ALS 上下文已结束：
      // 记录"最后实际尝试的出口"，成功/失败都要记（并发下是最近使用的出口）。
      this._lastProxyId = entry.id === null || entry.id === undefined ? null : entry.id;
      const startedAt = Date.now();
      try {
        const client = this._clientFor(entry);
        const result = await this._withActiveProxy(entry, () => invoke(client, wrapped));
        this._onRequestSuccess(entry, result, Date.now() - startedAt);
        return result;
      } catch (error) {
        lastError = error;
        if (isNodeError(error) && !counted.has(`health:${entry.key}`)) {
          counted.add(`health:${entry.key}`);
          this._onRequestFailure(entry, error, Date.now() - startedAt);
        }
        if (state.flushed) {
          // 已经 flush 给客户端的流式响应禁止重试（需求 §2.4）
          error.flushed = true;
          this.stats.failures += 1;
          throw error;
        }
        if (signal && signal.aborted) {
          this.stats.failures += 1;
          throw error;
        }
        if (!isNodeError(error) || attempt >= maxRetries) break;
        attempt += 1;
        this.stats.retries += 1;
        const delay = backoffMs(attempt, this.settings.retryBaseMs, this.settings.retryMaxMs);
        this._log('warn', '[proxy] rotating exit after node failure', {
          lane,
          node: entry.key,
          attempt,
          delayMs: delay,
          error: errorString(error),
        });
        await sleep(delay, signal);
      } finally {
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        this._notifySlot();
      }
    }

    this._refreshMode();
    this.stats.failures += 1;
    // 池已空（或本次失败完全是出口/网络问题）→ 回退 croxy，避免整体 502
    const nodeLevel = lastError ? isNodeError(lastError) : true;
    if (!state.flushed && nodeLevel && this._fallbackSafe()) {
      this._log('warn', '[proxy] socks exits unavailable; falling back to croxy for this request', {
        lane,
        mode: this.mode,
        lastNode: lastEntry && lastEntry.key,
        error: errorString(lastError),
      });
      return this._callFallback(lane, fallback);
    }
    if (!lastError) {
      throw new DuckAIError('没有可用的上游会话（socks 池为空且无 croxy 回退）', {
        code: 'ERR_UPSTREAM',
        status: 502,
      });
    }
    throw lastError;
  }

  async _callFallback(lane, fallback) {
    const runner = this._fallback();
    this.stats.fallbacks += 1;
    this._lastProxyId = null;
    try {
      return await fallback(runner);
    } catch (error) {
      this._log('error', '[proxy] croxy fallback failed', { lane, error: errorString(error) });
      throw error;
    }
  }

  /* ------------------------------- 对外接口 ------------------------------- */

  chat(params = {}) {
    const options = params || {};
    return this._execute({
      lane: 'chat',
      params: options,
      invoke: (client, wrapped) => client.chat(wrapped),
      fallback: (runner) => runner.chat(options),
    });
  }

  generateImage(prompt, options = {}) {
    const opts = options || {};
    return this._execute({
      lane: 'image',
      params: opts,
      invoke: (client, wrapped) => client.generateImage(prompt, wrapped),
      fallback: (runner) => runner.generateImage(prompt, opts),
    });
  }

  editImage(image, prompt, options = {}) {
    const opts = options || {};
    return this._execute({
      lane: 'image',
      params: opts,
      invoke: (client, wrapped) => {
        if (typeof client.editImage !== 'function') {
          throw new DuckAIError('current upstream client does not support editImage', {
            code: 'ERR_BAD_REQUEST',
            status: 400,
          });
        }
        return client.editImage(image, prompt, wrapped);
      },
      fallback: (runner) => {
        if (typeof runner.editImage !== 'function') {
          throw new DuckAIError('fallback runner does not support editImage', {
            code: 'ERR_BAD_REQUEST',
            status: 400,
          });
        }
        return runner.editImage(image, prompt, opts);
      },
    });
  }

  /**
   * 拿一条上游会话（契约 §7）。socks 模式按每节点 poolSize 限流并等待；
   * 超时 → 429 ERR_POOL_BUSY（排队超时由 server.js 的 scheduler 统一映射）。
   */
  async acquire(options = {}) {
    const lane = options.lane || 'chat';
    const signal = options.signal;
    const timeoutMs =
      Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : this.settings.queueTimeoutMs;
    if (this.mode === 'croxy') {
      const runner = this._fallback();
      if (typeof runner.acquire === 'function') {
        const handle = await runner.acquire(options);
        return { mode: 'croxy', proxyId: null, ...handle, release: handle.release || (() => {}) };
      }
      if (typeof runner.next === 'function') {
        const entry = await runner.next();
        return {
          mode: 'croxy',
          proxyId: null,
          client: entry.client,
          session: entry,
          release: () => {
            entry.busy = false;
          },
        };
      }
      return { mode: 'croxy', proxyId: null, client: runner, session: null, release() {} };
    }
    const entry = await this._acquireSlot({ signal, timeoutMs, lane });
    entry.inFlight += 1;
    let released = false;
    return {
      mode: 'socks',
      proxyId: entry.id === null || entry.id === undefined ? null : entry.id,
      key: entry.key,
      node: entry.node,
      client: this._clientFor(entry),
      get inFlight() {
        return entry.inFlight;
      },
      release: () => {
        if (released) return;
        released = true;
        entry.inFlight = Math.max(0, entry.inFlight - 1);
        this._notifySlot();
      },
    };
  }

  async _acquireSlot({ signal, timeoutMs }) {
    const deadline = Date.now() + Math.max(1, Number(timeoutMs) || this.settings.queueTimeoutMs);
    for (;;) {
      if (signal && signal.aborted) throw abortError();
      const withCapacity = this._aliveEntries().filter(
        (entry) => !entry.broken && entry.inFlight < this.settings.maxInFlight,
      );
      if (withCapacity.length > 0) {
        const entry = this.selector.select(withCapacity);
        if (entry) return entry;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const error = new DuckAIError('上游池繁忙：等待 socks 出口超时', {
          code: 'ERR_POOL_BUSY',
          status: 429,
        });
        error.retryAfter = Math.max(1, Math.ceil(remaining > 0 ? remaining / 1000 : 1));
        throw error;
      }
      await this._waitForSlot(Math.min(remaining, 1000), signal);
    }
  }

  _waitForSlot(ms, signal) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = () => {
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        const index = this._waiters.indexOf(waiter);
        if (index >= 0) this._waiters.splice(index, 1);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal && signal.aborted) {
        onAbort();
        return;
      }
      this._waiters.push(waiter);
      timer = setTimeout(() => {
        cleanup();
        resolve();
      }, ms);
      if (timer.unref) timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  _notifySlot() {
    if (this._waiters.length === 0) return;
    const waiters = this._waiters;
    this._waiters = [];
    for (const waiter of waiters) {
      try {
        waiter();
      } catch (error) {
        /* ignore */
      }
    }
  }

  /* -------------------------------- 探测 API ------------------------------- */

  /** 管理后台 POST /proxies/:id/check —— 返回 {ok, latency_ms, error, checked_at}。 */
  async check(id) {
    const numericId = Number(id);
    const entry = [...this.entries.values()].find((item) => Number(item.id) === numericId);
    let transient = null;
    let target = entry;
    if (!target) {
      const raw = this.repoAdapter.get(numericId);
      if (!raw) {
        return { id: numericId, ok: false, latency_ms: null, error: '代理节点不存在', checked_at: Date.now() };
      }
      try {
        transient = this._createEntry(normalizeNode(raw));
      } catch (error) {
        return { id: numericId, ok: false, latency_ms: null, error: error.message, checked_at: Date.now() };
      }
      target = transient;
    }
    const probe = this.monitor ? (entry) => this.monitor.defaultProbe(entry) : null;
    const result = probe
      ? await probe(target)
      : await require('./socks5').probeSocksNode(target.node, {
          target: parseProbeTarget(this.settings.probeTarget),
          timeoutMs: this.settings.probeTimeoutMs,
        });
    applyProbeResult(target, result, { failThreshold: this.settings.failThreshold });
    if (transient) this._disposeEntry(transient);
    else this._refreshMode();
    return {
      id: numericId,
      ok: !!result.ok,
      latency_ms:
        result.latencyMs === undefined || result.latencyMs === null ? null : Math.round(result.latencyMs),
      error: result.ok ? null : errorString(result.error),
      checked_at: result.checkedAt || Date.now(),
    };
  }

  /** POST /proxies/check-all —— 探测所有节点（含 disabled，便于后台展示）。 */
  async checkAll() {
    const targets = [...this.entries.values()];
    const transient = [];
    if (targets.length === 0) {
      const rows = this.repoAdapter.listRaw({ enabledOnly: false }) || [];
      for (const row of rows) {
        try {
          const entry = this._createEntry(normalizeNode(row));
          targets.push(entry);
          transient.push(entry);
        } catch (error) {
          /* skip invalid rows */
        }
      }
    }
    const results = [];
    const probeEntry = (entry) =>
      this.monitor
        ? this.monitor.defaultProbe(entry)
        : require('./socks5').probeSocksNode(entry.node, {
            target: parseProbeTarget(this.settings.probeTarget),
            timeoutMs: this.settings.probeTimeoutMs,
          });
    try {
      for (const entry of targets) {
        const result = await probeEntry(entry);
        applyProbeResult(entry, result, { failThreshold: this.settings.failThreshold });
        results.push({
          id: entry.id,
          ok: !!result.ok,
          latency_ms: result.latencyMs == null ? null : Math.round(result.latencyMs),
          error: result.ok ? null : errorString(result.error),
          checked_at: result.checkedAt || Date.now(),
        });
      }
    } finally {
      for (const entry of transient) this._disposeEntry(entry);
    }
    this._refreshMode();
    return results;
  }

  /* --------------------------------- 快照 --------------------------------- */

  snapshot() {
    const proxies = [...this.entries.values()].map((entry) => {
      const requests = entry.stats.requests || 0;
      const successes = entry.stats.successes || 0;
      return {
        id: entry.id,
        key: entry.key,
        label: entry.label,
        host: entry.node.host,
        port: entry.node.port,
        type: entry.node.type,
        username: entry.node.username ? entry.node.username : null,
        weight: entry.weight,
        enabled: entry.enabled,
        state: entryState(entry),
        alive: entryIsAlive(entry),
        inFlight: entry.inFlight,
        failStreak: entry.failStreak,
        removed: entry.removed,
        broken: entry.broken,
        health: {
          ok: entry.health.ok,
          latency_ms: entry.health.latency_ms,
          checked_at: entry.health.checked_at,
          error: entry.health.error,
        },
        stats: {
          requests,
          successes,
          failures: entry.stats.failures || 0,
          successRate: requests > 0 ? successes / requests : null,
          avgLatencyMs:
            successes > 0 ? Math.round((entry.stats.totalLatencyMs / successes) * 10) / 10 : null,
          todayBytes: entry.stats.dayKey === todayKey() ? entry.stats.todayBytes : 0,
          bytesEstimated: true,
          lastUsedAt: entry.stats.lastUsedAt || null,
          lastError: entry.stats.lastError || null,
        },
      };
    });
    return {
      mode: this.mode,
      enabled: this.settings.enabled,
      strategy: this.settings.strategy,
      source: this._nodeSource || 'none',
      proxies,
      sessions: this._sessions(),
      stats: {
        ...this.stats,
        aliveNodes: proxies.filter((item) => item.alive).length,
        totalNodes: proxies.length,
      },
      health: {
        failThreshold: this.settings.failThreshold,
        checkIntervalMs: this.settings.checkIntervalMs,
        probeTarget: this.settings.probeTarget,
        lastCheckAt: this.monitor ? this.monitor.lastRunAt || null : null,
      },
      degraded: this._degraded,
    };
  }

  _sessions() {
    if (this.mode === 'socks') {
      return this._aliveEntries().map((entry) => ({
        mode: 'socks',
        proxyId: entry.id,
        key: entry.key,
        inFlight: entry.inFlight,
        requests: entry.stats.requests,
        weight: entry.weight,
        state: entryState(entry),
      }));
    }
    const runner = this.fallbackRunner;
    const entries = runner && runner.info && Array.isArray(runner.info.entries) ? runner.info.entries : [];
    return entries.map((entry) => ({
      mode: 'croxy',
      backend: entry.backend || null,
      id: entry.id || null,
      warm: !!entry.warm,
      busy: !!entry.busy,
      standby: !!entry.standby,
    }));
  }

  /* ------------------------------ runner 兼容 ------------------------------ */

  get models() {
    return this.fallbackRunner && this.fallbackRunner.models
      ? this.fallbackRunner.models
      : require('../models').MODELS;
  }

  get freeModels() {
    return this.fallbackRunner && this.fallbackRunner.freeModels
      ? this.fallbackRunner.freeModels
      : require('../models').FREE_MODELS;
  }

  findModel(model) {
    if (this.fallbackRunner && typeof this.fallbackRunner.findModel === 'function') {
      return this.fallbackRunner.findModel(model);
    }
    return require('../models').findModel(model);
  }

  get info() {
    return {
      mode: this.mode,
      nodes: this.entries.size,
      alive: this._aliveEntries().length,
      strategy: this.settings.strategy,
    };
  }
}

function entryState(entry) {
  if (entry.broken) return 'broken';
  if (!entry.enabled) return 'disabled';
  if (entry.removed) return 'removed';
  if (entry.health.ok === null) return 'new';
  return entry.health.ok ? 'alive' : 'failing';
}

function sameNode(a, b) {
  return (
    a.host === b.host &&
    Number(a.port) === Number(b.port) &&
    String(a.type) === String(b.type) &&
    String(a.username || '') === String(b.username || '') &&
    String(a.password || '') === String(b.password || '')
  );
}

function abortError() {
  const error = new Error('request aborted');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

module.exports = {
  UpstreamManager,
  createRepoAdapter,
  isNodeError,
  backoffMs,
  estimateBytes,
  readConfig,
  abortError,
  SOCKS_ERROR_CODES,
};
