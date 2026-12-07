'use strict';

/**
 * UpstreamManager verification: selection, health state machine, retry/flush
 * rules, croxy fallback, snapshot shape, hot applyConfig, and — importantly —
 * that the socks dispatcher really is the socket path used by DuckAIClient.
 *
 * The SOCKS node is a real local server (duck-main/src/proxy/testing/socks-server.js)
 * forwarding to a real local HTTP target; nothing about the protocol is mocked.
 * duck.ai itself is not reachable in this sandbox, so `clientFactory` injects a
 * thin DuckAIClient subclass whose chat()/generateImage() hits the local HTTP
 * target via the *real* DuckAIClient.request() -> dispatcher -> SOCKS path.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  UpstreamManager,
  Selector,
  HealthMonitor,
  applyProbeResult,
  entryIsAlive,
  backoffMs,
  isNodeError,
  parseNodeSpec,
  parseSocksNodes,
} = require('../duck-main/src/proxy');
const { DuckAIClient } = require('../duck-main/src/client');
const { DuckAIError } = require('../duck-main/src/errors');
const { SocksError } = require('../duck-main/src/proxy/socks5');
const { createSocksServer } = require('../duck-main/src/proxy/testing/socks-server');

/* --------------------------------- 工具 --------------------------------- */

function createConfig(overrides = {}) {
  const base = {
    socksEnabled: true,
    socksNodes: '',
    debug: false,
    captchaSolver: null,
    proxy: {
      strategy: 'weighted',
      checkIntervalMs: 600000,
      failThreshold: 3,
      probeTimeoutMs: 3000,
      probeTarget: 'duck.ai:443',
    },
    timeouts: { connectMs: 3000, totalMs: 30000 },
    retry: { max: 2, baseMs: 20, maxMs: 80 },
    pool: { size: 4 },
    queue: { timeoutMs: 500 },
  };
  return deepMerge(base, overrides);
}

function deepMerge(base, patch) {
  if (!patch) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] =
      value && typeof value === 'object' && !Array.isArray(value) && base[key] && typeof base[key] === 'object'
        ? deepMerge(base[key], value)
        : value;
  }
  return out;
}

function fakeRepo(nodes = []) {
  const state = { nodes: nodes.map((node) => ({ ...node })), health: [] };
  return {
    state,
    proxies: {
      listRaw: (options = {}) =>
        state.nodes
          .filter((node) => (options.enabledOnly === false ? true : node.enabled !== false))
          .map((node) => ({ ...node })),
      get: (id) => state.nodes.find((node) => Number(node.id) === Number(id)) || null,
      setHealth: (id, health) => state.health.push({ id, ...health }),
    },
  };
}

function startHttpTarget() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'content-type': 'text/plain', 'x-target': 'local' });
    res.end(`target:${req.url}`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        host: '127.0.0.1',
        port: server.address().port,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

/** DuckAIClient subclass: uses the real request() -> dispatcher path. */
class ProxiedClient extends DuckAIClient {
  async chat(params = {}) {
    const response = await this.request('/chat');
    const text = await response.text();
    if (typeof params.onText === 'function') params.onText(text);
    return { text, reasoning: '', images: [], events: [] };
  }

  async generateImage(prompt, options = {}) {
    const response = await this.request(`/image?p=${encodeURIComponent(prompt)}`);
    const text = await response.text();
    return { images: [{ b64Image: Buffer.from(text).toString('base64') }], text: `image:${prompt}`, title: text };
  }
}

function fakeFallback() {
  const calls = [];
  return {
    calls,
    async chat(params) {
      calls.push({ kind: 'chat', params });
      return { text: 'from-croxy', reasoning: 'r', images: [], events: [] };
    },
    async generateImage(prompt, options) {
      calls.push({ kind: 'image', prompt, options });
      return { images: [{ b64Image: 'ZmFrZQ==' }], text: 'croxy-image', title: 'title' };
    },
    info: { entries: [{ backend: 'croxy-a', id: 'a', warm: true, busy: false }] },
  };
}

function nodeFor(socksServer, id = 1, extra = {}) {
  return {
    id,
    label: `local-${id}`,
    host: socksServer.host,
    port: socksServer.port,
    type: 'socks5',
    username: null,
    password: null,
    weight: 1,
    enabled: true,
    ...extra,
  };
}

/* ------------------------------ selection ------------------------------- */

test('weighted selection: smooth WRR honours weights exactly', () => {
  const selector = new Selector('weighted');
  const entries = [
    { key: 'a', node: { id: 'a', weight: 5 } },
    { key: 'b', node: { id: 'b', weight: 1 } },
    { key: 'c', node: { id: 'c', weight: 1 } },
  ];
  const counts = { a: 0, b: 0, c: 0 };
  for (let i = 0; i < 700; i++) counts[selector.select(entries).key] += 1;
  assert.equal(counts.a + counts.b + counts.c, 700);
  // 5:1:1 => 500 / 100 / 100
  assert.equal(counts.a, 500);
  assert.equal(counts.b, 100);
  assert.equal(counts.c, 100);
});

test('weighted selection: dead entries are never picked and exclude rotates', () => {
  const selector = new Selector('weighted');
  const entries = [
    { key: 'dead', node: { id: 'dead', weight: 9 }, alive: false },
    { key: 'a', node: { id: 'a', weight: 1 } },
    { key: 'b', node: { id: 'b', weight: 1 } },
  ];
  for (let i = 0; i < 20; i++) assert.notEqual(selector.select(entries).key, 'dead');
  assert.equal(selector.select(entries, { exclude: new Set(['a']) }).key, 'b');
  assert.equal(selector.select([{ key: 'x', alive: false }]), null);
});

test('leastconn selection prefers the least busy exit', () => {
  const selector = new Selector('leastconn');
  const entries = [
    { key: 'a', node: { weight: 1 }, inFlight: 2, stats: { requests: 10 } },
    { key: 'b', node: { weight: 1 }, inFlight: 0, stats: { requests: 50 } },
    { key: 'c', node: { weight: 1 }, inFlight: 1, stats: { requests: 1 } },
  ];
  assert.equal(selector.select(entries).key, 'b');
  entries[1].inFlight = 3; // now 'c' is least busy
  assert.equal(selector.select(entries).key, 'c');
});

/* ---------------------------- health machine ---------------------------- */

test('health state machine: N consecutive failures remove, a success restores', async () => {
  const entry = {
    key: '1',
    id: 1,
    node: { host: '127.0.0.1', port: 1 },
    enabled: true,
    removed: false,
    failStreak: 0,
    health: { ok: null, latency_ms: null, checked_at: null, error: null },
  };
  let ok = false;
  const monitor = new HealthMonitor({
    getEntries: () => [entry],
    failThreshold: 2,
    intervalMs: 50,
    probe: async () => ({
      ok,
      latencyMs: ok ? 12 : 3,
      checkedAt: Date.now(),
      error: ok ? null : { code: 'ERR_SOCKS_CONNECT', message: 'connection refused' },
    }),
  });

  assert.equal(entryIsAlive(entry), true, 'untested node is usable (fail-open)');
  await monitor.checkAll();
  assert.equal(entry.removed, false, 'one failure is below the threshold');
  assert.equal(entry.failStreak, 1);
  await monitor.checkAll();
  assert.equal(entry.removed, true, 'second consecutive failure removes the node');
  assert.equal(entryIsAlive(entry), false);
  assert.equal(entry.health.ok, false);
  assert.match(entry.health.error, /connection refused/);

  ok = true;
  await monitor.checkAll();
  assert.equal(entry.removed, false, 'a successful probe restores the node');
  assert.equal(entry.failStreak, 0);
  assert.equal(entry.health.ok, true);
  assert.equal(entry.health.latency_ms, 12);
  assert.equal(entryIsAlive(entry), true);

  monitor.setIntervalMs(1234);
  monitor.start();
  assert.ok(monitor.timer, 'monitor timer armed');
  monitor.stop();
  assert.equal(monitor.timer, null);
});

test('applyProbeResult keeps health fields shaped for the admin UI', () => {
  const entry = { failStreak: 0, removed: false, health: {} };
  applyProbeResult(entry, { ok: true, latencyMs: 7.6, checkedAt: 123 }, { failThreshold: 3 });
  assert.deepEqual(entry.health, { ok: true, latency_ms: 8, checked_at: 123, error: null });
  applyProbeResult(entry, { ok: false, error: 'boom' }, { failThreshold: 3 });
  assert.equal(entry.health.ok, false);
  assert.equal(entry.health.error, 'boom');
  assert.equal(entry.failStreak, 1);
});

test('node parsing accepts env and url forms', () => {
  assert.deepEqual(
    (({ host, port, username, password, label }) => ({ host, port, username, password, label }))(
      parseNodeSpec('10.0.0.1:1080:user:p%40ss@tokyo'),
    ),
    { host: '10.0.0.1', port: 1080, username: 'user', password: 'p%40ss', label: 'tokyo' },
  );
  const urlNode = parseNodeSpec('socks5://alice:secret@example.net:1080');
  assert.equal(urlNode.username, 'alice');
  assert.equal(urlNode.password, 'secret');
  assert.equal(urlNode.port, 1080);
  const nodes = parseSocksNodes('a.example:1080,b.example:1081:u:p');
  assert.equal(nodes.length, 2);
  assert.equal(nodes[1].username, 'u');
  assert.equal(nodes[1].port, 1081);
  assert.throws(() => parseSocksNodes('broken-entry'), /invalid socks node/);
});

/* ------------------------- retry / failure helpers ----------------------- */

test('isNodeError distinguishes exit failures from business errors', () => {
  assert.equal(isNodeError(new SocksError('x', { code: 'ERR_SOCKS_CONNECT' })), true);
  const fetchFailed = new TypeError('fetch failed');
  fetchFailed.cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  assert.equal(isNodeError(fetchFailed), true);
  assert.equal(isNodeError(new DuckAIError('bad request', { code: 'ERR_BAD_REQUEST', status: 400 })), false);
  assert.equal(isNodeError(new DuckAIError('captcha', { code: 'ERR_CAPTCHA_REQUIRED', status: 418 })), false);
});

test('backoff grows exponentially and stays under the cap', () => {
  const base = 100;
  const max = 2000;
  const values = [1, 2, 3, 4, 5].map((attempt) => backoffMs(attempt, base, max, () => 1));
  assert.deepEqual(values, [100, 200, 400, 800, 1600]);
  assert.equal(backoffMs(10, base, max, () => 1), max);
  const jittered = [1, 2, 3].map((attempt) => backoffMs(attempt, base, max, () => 0));
  assert.deepEqual(jittered, [50, 100, 200], 'jitter floor is 50% of the step');
});

/* --------------------------- manager: no nodes --------------------------- */

test('manager without any node does not throw, runs in croxy mode and delegates', async () => {
  const fallback = fakeFallback();
  const manager = new UpstreamManager({ config: createConfig(), repo: fakeRepo([]), fallback, logger: null });
  await manager.init();
  await manager.warm();

  assert.equal(manager.snapshot().mode, 'croxy');
  assert.deepEqual(manager.snapshot().proxies, []);
  assert.equal(manager.snapshot().sessions.length, 1, 'croxy sessions come from the fallback pool info');
  assert.equal(manager.activeProxyId(), null);

  const chat = await manager.chat({ prompt: 'hi', onText: () => {} });
  assert.equal(chat.text, 'from-croxy');
  assert.equal(fallback.calls.length, 1);
  assert.equal(fallback.calls[0].kind, 'chat');

  const image = await manager.generateImage('a cat');
  assert.equal(image.images[0].b64Image, 'ZmFrZQ==');
  assert.equal(fallback.calls[1].kind, 'image');

  const acquired = await manager.acquire({ lane: 'chat' });
  assert.equal(acquired.mode, 'croxy');
  acquired.release();

  await manager.close();
});

/* ------------------- manager: real socks end-to-end path ---------------- */

test('manager routes DuckAIClient through the socks dispatcher (real bytes, real handshake)', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const repo = fakeRepo([nodeFor(socksServer, 1)]);
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}`, checkIntervalMs: 600000 } }),
    repo,
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  const seen = [];
  try {
    await manager.init();
    assert.equal(manager.snapshot().mode, 'socks');
    const checked = manager.snapshot().proxies[0];
    assert.equal(checked.health.ok, true, 'initial probe through the socks server succeeded');
    assert.equal(checked.state, 'alive');

    const result = await manager.chat({
      prompt: 'hello',
      onText: (delta) => seen.push(delta),
    });
    assert.equal(result.text, 'target:/chat');
    assert.deepEqual(seen, ['target:/chat'], 'onText forwarded exactly once (no retry duplication)');
    assert.equal(manager.activeProxyId(), 1, 'activeProxyId() must expose the exit used by this request');

    // The observed traffic proves the SOCKS node was in the path.
    assert.ok(
      socksServer.log.some((entry) => entry.event === 'connect-ok' && entry.target === `127.0.0.1:${target.port}`),
      `socks log should contain the CONNECT, got ${JSON.stringify(socksServer.log)}`,
    );
    assert.ok(socksServer.stats.bytesFromClient > 0 && socksServer.stats.bytesToClient > 0);

    // dispatcher wiring: the real DuckAIClient resolves the socks Agent
    const entry = [...manager.entries.values()][0];
    assert.equal(await entry.client._resolveDispatcher(), entry.agent);
    assert.equal(entry.client instanceof DuckAIClient, true);

    const snapshot = manager.snapshot();
    assert.equal(snapshot.proxies[0].stats.requests >= 1, true);
    assert.equal(snapshot.proxies[0].stats.successes, 1);
    assert.equal(snapshot.stats.requests >= 1, true);
    assert.ok(snapshot.sessions.length >= 1);
    assert.equal(snapshot.sessions[0].mode, 'socks');
    assert.equal(snapshot.sessions[0].proxyId, 1);
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('manager.generateImage goes through socks and keeps the runner result shape', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo: fakeRepo([nodeFor(socksServer, 1)]),
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    const result = await manager.generateImage('a lighthouse', { size: '1024x1024' });
    const decoded = Buffer.from(result.images[0].b64Image, 'base64').toString('utf8');
    assert.equal(decoded, 'target:/image?p=a%20lighthouse');
    assert.equal(result.title, 'target:/image?p=a%20lighthouse');
    assert.ok(socksServer.log.some((entry) => entry.event === 'connect-ok'));
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

/* --------------------- retry policy / no retry after flush --------------- */

test('retries rotate to another exit and back off (node-level failure only)', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const deadPort = await unusedPort();
  const repo = fakeRepo([
    { id: 1, label: 'dead', host: '127.0.0.1', port: deadPort, type: 'socks5', weight: 1, enabled: true },
    nodeFor(socksServer, 2),
  ]);
  const attempts = [];
  const manager = new UpstreamManager({
    config: createConfig({
      proxy: { probeTarget: `127.0.0.1:${target.port}` },
      retry: { max: 2, baseMs: 120, maxMs: 400 },
    }),
    repo,
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => {
      const client = new ProxiedClient(clientOptions);
      const original = client.chat.bind(client);
      client.chat = (params) => {
        attempts.push(entry.id);
        return original(params);
      };
      return client;
    },
  });
  try {
    await manager.init();
    const startedAt = Date.now();
    const result = await manager.chat({ prompt: 'hi' });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.text, 'target:/chat');
    assert.equal(attempts.length, 2, 'first attempt hit the dead node, second succeeded');
    assert.equal(attempts[0], 1);
    assert.equal(attempts[1], 2);
    // jitter is 50%..100% of the exponential step, so the floor is baseMs/2
    assert.ok(elapsed >= 55, `retry should back off >= 50% of baseMs, took ${elapsed}ms`);
    assert.ok(elapsed < 600, `retry must stay near the backoff window, took ${elapsed}ms`);
    assert.equal(manager.snapshot().stats.retries, 1);
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('activeProxyId() keeps the attempted exit even when the request fails (v1 bookkeeping)', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  class FailingClient extends DuckAIClient {
    async chat() {
      throw new Error('WebAssembly is not defined');
    }
  }
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` }, retry: { max: 0, baseMs: 1 } }),
    repo: fakeRepo([nodeFor(socksServer, 3)]),
    fallback: null,
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new FailingClient(clientOptions),
  });
  try {
    await manager.init();
    await assert.rejects(() => manager.chat({ prompt: 'x' }), /WebAssembly/);
    assert.equal(manager.activeProxyId(), 3, 'proxy_id must still be recorded for a failed attempt');
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('a stream that already flushed is never retried', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  let calls = 0;
  class FlushingClient extends DuckAIClient {
    async chat(params = {}) {
      calls += 1;
      if (typeof params.onText === 'function') params.onText('partial-delta');
      throw new SocksError('exit died mid-stream', { code: 'ERR_SOCKS_CONNECT' });
    }
  }
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo: fakeRepo([nodeFor(socksServer, 1), nodeFor(socksServer, 2)]),
    fallback: null,
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new FlushingClient(clientOptions),
  });
  try {
    await manager.init();
    await assert.rejects(
      () => manager.chat({ prompt: 'x', onText: () => {} }),
      (error) => {
        assert.equal(error.flushed, true, 'error is marked as already-flushed');
        return true;
      },
    );
    assert.equal(calls, 1, 'must not retry after the first delta reached the client');
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('business errors (418 captcha) are not retried by the manager', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  let calls = 0;
  class CaptchaClient extends DuckAIClient {
    async chat() {
      calls += 1;
      throw new DuckAIError('captcha required', { code: 'ERR_CAPTCHA_REQUIRED', status: 418 });
    }
  }
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo: fakeRepo([nodeFor(socksServer, 1)]),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new CaptchaClient(clientOptions),
  });
  try {
    await manager.init();
    await assert.rejects(() => manager.chat({ prompt: 'x' }), (error) => error.code === 'ERR_CAPTCHA_REQUIRED');
    assert.equal(calls, 1, 'manager must not double-retry HTTP-level retriable errors');
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('unsupported proxy type (http) is marked broken with a clear reason, not silently dead', async () => {
  const fallback = fakeFallback();
  const manager = new UpstreamManager({
    config: createConfig(),
    repo: fakeRepo([{ id: 9, label: 'http-node', host: '127.0.0.1', port: 3128, type: 'http', weight: 1, enabled: true }]),
    fallback,
  });
  try {
    await manager.init();
    const snapshot = manager.snapshot();
    assert.equal(snapshot.mode, 'croxy');
    assert.equal(snapshot.proxies[0].state, 'broken');
    assert.match(snapshot.proxies[0].broken, /只实现 socks5 \/ socks4/);
    const chat = await manager.chat({ prompt: 'x' });
    assert.equal(chat.text, 'from-croxy');
  } finally {
    await manager.close();
  }
});

/* --------------------------- removal + fallback ------------------------- */

test('dead exits are removed after N failures and the manager falls back to croxy', async () => {
  const deadPort = await unusedPort();
  const fallback = fakeFallback();
  const repo = fakeRepo([
    { id: 1, label: 'dead', host: '127.0.0.1', port: deadPort, type: 'socks5', weight: 1, enabled: true },
  ]);
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { failThreshold: 2, probeTimeoutMs: 500 }, retry: { max: 0, baseMs: 1 } }),
    repo,
    fallback,
  });
  try {
    await manager.init();
    assert.equal(manager.snapshot().mode, 'socks', 'fail-open: a just-added node is tried before removal');
    for (let i = 0; i < 2; i++) {
      const result = await manager.chat({ prompt: `p${i}` });
      assert.equal(result.text, 'from-croxy', 'request still succeeds through the croxy fallback');
    }
    assert.equal(manager.snapshot().mode, 'croxy', 'pool is empty now, so the manager keeps using croxy');
    const proxy = manager.snapshot().proxies[0];
    assert.equal(proxy.state, 'removed');
    assert.equal(proxy.alive, false);
    assert.equal(proxy.removed, true);
    assert.ok(proxy.health.ok === false);
    assert.ok(repo.state.health.length >= 1, 'health results are written back via repo.proxies.setHealth');
    assert.ok(fallback.calls.length >= 2);

    // croxy mode keeps serving after the pool died
    const after = await manager.chat({ prompt: 'after' });
    assert.equal(after.text, 'from-croxy');
    assert.equal(manager.activeProxyId(), null);
  } finally {
    await manager.close();
  }
});

/* ------------------------------- acquire -------------------------------- */

test('acquire() limits per-node concurrency and times out with 429 ERR_POOL_BUSY', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const manager = new UpstreamManager({
    // 每个 socks 出口的并发上限现在是 proxy.maxInFlight（与 croxy 的 pool.size 解耦）
    config: createConfig({
      proxy: { probeTarget: `127.0.0.1:${target.port}`, maxInFlight: 1 },
      pool: { size: 1 },
      queue: { timeoutMs: 150 },
    }),
    repo: fakeRepo([nodeFor(socksServer, 1)]),
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    const first = await manager.acquire({ lane: 'chat' });
    assert.equal(first.mode, 'socks');
    assert.equal(first.proxyId, 1);
    assert.equal(first.inFlight, 1);

    const startedAt = Date.now();
    await assert.rejects(
      () => manager.acquire({ lane: 'chat', timeoutMs: 150 }),
      (error) => {
        assert.equal(error.code, 'ERR_POOL_BUSY');
        assert.equal(error.status, 429);
        return true;
      },
    );
    assert.ok(Date.now() - startedAt >= 100, 'acquire waited before timing out');

    first.release();
    const second = await manager.acquire({ lane: 'chat', timeoutMs: 500 });
    assert.equal(second.proxyId, 1);
    assert.equal(second.inFlight, 1);
    second.release();
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

/* --------------------------- node sources / hot ------------------------- */

test('SOCKS_NODES env is the fallback source when the DB has no rows', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const config = createConfig({
    socksNodes: `127.0.0.1:${socksServer.port}:bob:pw@env-node`,
    proxy: { probeTarget: `127.0.0.1:${target.port}` },
  });
  const manager = new UpstreamManager({
    config,
    repo: fakeRepo([]),
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    const snapshot = manager.snapshot();
    assert.equal(snapshot.mode, 'socks');
    assert.equal(snapshot.source, 'env');
    assert.equal(snapshot.proxies.length, 1);
    assert.equal(snapshot.proxies[0].label, 'env-node');
    const result = await manager.chat({ prompt: 'x' });
    assert.equal(result.text, 'target:/chat');
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('DB nodes take precedence over SOCKS_NODES', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const config = createConfig({
    socksNodes: '203.0.113.9:1080:env:pw@env-only',
    proxy: { probeTarget: `127.0.0.1:${target.port}` },
  });
  const manager = new UpstreamManager({
    config,
    repo: fakeRepo([nodeFor(socksServer, 7)]),
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    const snapshot = manager.snapshot();
    assert.equal(snapshot.source, 'db');
    assert.equal(snapshot.proxies.length, 1);
    assert.equal(snapshot.proxies[0].id, 7);
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('applyConfig() picks up added/removed nodes without a restart', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const repo = fakeRepo([nodeFor(socksServer, 1)]);
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo,
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    assert.equal(manager.snapshot().proxies.length, 1);

    repo.state.nodes.push(nodeFor(socksServer, 2));
    const summary = manager.applyConfig();
    assert.equal(summary.ok, true);
    assert.equal(summary.nodes, 2);
    const snapshot = manager.snapshot();
    assert.equal(snapshot.proxies.length, 2);
    assert.ok(snapshot.proxies.some((proxy) => proxy.id === 2));

    repo.state.nodes = repo.state.nodes.filter((node) => node.id !== 1);
    manager.applyConfig();
    assert.deepEqual(manager.snapshot().proxies.map((proxy) => proxy.id), [2]);

    // strategy change is hot too
    manager.config.proxy.strategy = 'leastconn';
    manager.applyConfig();
    assert.equal(manager.snapshot().strategy, 'leastconn');
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('manual check(id) returns the admin API shape and probes through the node', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const repo = fakeRepo([nodeFor(socksServer, 1)]);
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo,
    fallback: fakeFallback(),
  });
  try {
    await manager.init();
    const result = await manager.check(1);
    assert.equal(result.id, 1);
    assert.equal(result.ok, true);
    assert.equal(typeof result.latency_ms, 'number');
    assert.equal(result.error, null);
    assert.equal(typeof result.checked_at, 'number');

    const missing = await manager.check(999);
    assert.equal(missing.ok, false);
    assert.match(missing.error, /不存在/);

    // unregister the socks server: check must report failure, not throw
    await socksServer.close();
    const failed = await manager.check(1);
    assert.equal(failed.ok, false);
    assert.ok(failed.error && failed.error.length > 0);
  } finally {
    await manager.close();
    await target.close();
  }
});

test('snapshot exposes the structure /readyz and /admin/api/proxies expect', async () => {
  const socksServer = createSocksServer();
  const target = await startHttpTarget();
  await socksServer.listen();
  const manager = new UpstreamManager({
    config: createConfig({ proxy: { probeTarget: `127.0.0.1:${target.port}` } }),
    repo: fakeRepo([nodeFor(socksServer, 1)]),
    fallback: fakeFallback(),
    clientOptions: { baseUrl: `http://127.0.0.1:${target.port}` },
    clientFactory: (entry, clientOptions) => new ProxiedClient(clientOptions),
  });
  try {
    await manager.init();
    await manager.chat({ prompt: 'x' });
    const snapshot = manager.snapshot();
    assert.equal(typeof snapshot.mode, 'string');
    assert.ok(Array.isArray(snapshot.proxies));
    assert.ok(Array.isArray(snapshot.sessions));
    const proxy = snapshot.proxies[0];
    for (const key of ['id', 'label', 'host', 'port', 'type', 'weight', 'enabled', 'state', 'alive', 'health', 'stats']) {
      assert.ok(key in proxy, `snapshot proxy missing ${key}`);
    }
    for (const key of ['ok', 'latency_ms', 'checked_at', 'error']) {
      assert.ok(key in proxy.health, `health missing ${key}`);
    }
    for (const key of ['requests', 'successRate', 'avgLatencyMs', 'todayBytes', 'failures', 'lastError']) {
      assert.ok(key in proxy.stats, `stats missing ${key}`);
    }
    assert.equal(typeof snapshot.health.failThreshold, 'number');
    assert.equal(typeof snapshot.health.probeTarget, 'string');
    assert.ok(Array.isArray(snapshot.degraded));
  } finally {
    await manager.close();
    await socksServer.close();
    await target.close();
  }
});

test('a broken repo.proxies degrades to SOCKS_NODES instead of failing init()', async () => {
  // repo.proxies raising should degrade to env nodes instead of failing boot.
  const brokenRepo = {
    proxies: {
      listRaw() {
        throw new Error('db is not ready');
      },
      setHealth() {},
      get() {
        return null;
      },
    },
  };
  const manager = new UpstreamManager({
    config: createConfig({ socksNodes: '127.0.0.1:9' }),
    repo: brokenRepo,
    fallback: fakeFallback(),
  });
  try {
    await manager.init();
    const snapshot = manager.snapshot();
    assert.equal(snapshot.mode, 'socks');
    assert.equal(snapshot.proxies.length, 1);
    assert.ok(snapshot.degraded.some((item) => /db is not ready/.test(item)));
  } finally {
    await manager.close();
  }
});

function unusedPort() {
  const net = require('node:net');
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}
