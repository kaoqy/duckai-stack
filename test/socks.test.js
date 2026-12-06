'use strict';

/**
 * End-to-end verification of the SOCKS5/4a undici connector.
 *
 * There is no public SOCKS node available in this environment, so every test
 * below runs against a *real* SOCKS server implemented with node:net
 * (duck-main/src/proxy/testing/socks-server.js): it performs the actual
 * greeting/auth/CONNECT handshake and forwards TCP bytes to the target.
 * The HTTPS case reaches the real example.com through that local node, with TLS
 * completed by undici on this machine.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const socks = require('../duck-main/src/proxy/socks5');
const { createSocksServer } = require('../duck-main/src/proxy/testing/socks-server');

const undici = socks.loadUndici();
const fetch = undici.fetch;

function startHttpTarget(body = 'hello-from-target') {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`${body}:${req.url}`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        host: '127.0.0.1',
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function unusedPort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** Collect the full error cause chain (undici wraps connector errors). */
function errorChain(error) {
  const chain = [];
  let current = error;
  for (let i = 0; i < 8 && current; i++) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function findCode(error, code) {
  return errorChain(error).some(
    (item) => item && (item.code === code || String(item.message || '').includes(code)),
  );
}

function describeError(error) {
  return errorChain(error)
    .map((item) => `${item.name || 'Error'}:${item.code || ''}:${item.message || ''}`)
    .join(' <- ');
}

test('SOCKS5 no-auth: undici.fetch through a real local SOCKS5 server', async () => {
  const proxy = createSocksServer();
  const target = await startHttpTarget();
  await proxy.listen();
  const agent = socks.createSocksAgent({ host: proxy.host, port: proxy.port }, { connectTimeoutMs: 5000 });
  try {
    const response = await fetch(`http://${target.host}:${target.port}/echo`, { dispatcher: agent });
    const text = await response.text();
    assert.equal(response.status, 200);
    assert.equal(text, 'hello-from-target:/echo');

    const connected = await proxy.waitFor((log) => log.some((entry) => entry.event === 'connect-ok'));
    assert.ok(connected, 'socks server must have recorded a successful CONNECT');
    const request = proxy.log.find((entry) => entry.event === 'request');
    assert.equal(request.atyp, 0x03, 'target must be sent as a domain name (socks5h: no local DNS)');
    assert.equal(request.host, '127.0.0.1');
    assert.equal(request.port, target.port);
    assert.ok(proxy.stats.bytesFromClient > 0, 'request bytes must traverse the socks server');
    assert.ok(proxy.stats.bytesToClient > 0, 'response bytes must traverse the socks server');
    // Proof the SOCKS node was really in the path: the proxy saw the request.
    assert.deepEqual(
      proxy.log.filter((entry) => entry.event === 'greeting').map((entry) => entry.methods),
      [['0x0']],
    );
  } finally {
    await agent.close();
    await proxy.close();
    await target.close();
  }
});

test('SOCKS5 RFC1929 username/password auth: success', async () => {
  const proxy = createSocksServer({ username: 'alice', password: 's3cret' });
  const target = await startHttpTarget('authed');
  await proxy.listen();
  const agent = socks.createSocksAgent(
    { host: proxy.host, port: proxy.port, username: 'alice', password: 's3cret' },
    { connectTimeoutMs: 5000 },
  );
  try {
    const response = await fetch(`http://${target.host}:${target.port}/x`, { dispatcher: agent });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'authed:/x');
    const auth = proxy.log.find((entry) => entry.event === 'auth');
    assert.equal(auth.ok, true);
    assert.equal(auth.username, 'alice');
  } finally {
    await agent.close();
    await proxy.close();
    await target.close();
  }
});

test('SOCKS5 auth failure is classified as ERR_SOCKS_AUTH', async () => {
  const proxy = createSocksServer({ username: 'alice', password: 's3cret' });
  await proxy.listen();
  const agent = socks.createSocksAgent(
    { host: proxy.host, port: proxy.port, username: 'alice', password: 'wrong' },
    { connectTimeoutMs: 5000 },
  );
  try {
    await assert.rejects(
      () => fetch('http://example.com/', { dispatcher: agent }),
      (error) => {
        assert.ok(findCode(error, 'ERR_SOCKS_AUTH'), `expected ERR_SOCKS_AUTH, got: ${describeError(error)}`);
        return true;
      },
    );
    const auth = proxy.log.find((entry) => entry.event === 'auth');
    assert.equal(auth.ok, false);
    assert.equal(proxy.log.filter((entry) => entry.event === 'request').length, 0, 'must not reach CONNECT');
  } finally {
    await agent.close();
    await proxy.close();
  }
});

test('SOCKS5 CONNECT refused is classified as ERR_SOCKS_CONNECT', async () => {
  const proxy = createSocksServer();
  const deadPort = await unusedPort();
  await proxy.listen();
  const agent = socks.createSocksAgent({ host: proxy.host, port: proxy.port }, { connectTimeoutMs: 5000 });
  try {
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${deadPort}/`, { dispatcher: agent }),
      (error) => {
        assert.ok(findCode(error, 'ERR_SOCKS_CONNECT'), `expected ERR_SOCKS_CONNECT, got: ${describeError(error)}`);
        return true;
      },
    );
    assert.ok(proxy.log.some((entry) => entry.event === 'connect-failed'), 'socks server should report the refusal');
  } finally {
    await agent.close();
    await proxy.close();
  }
});

test('silent SOCKS server is classified as ERR_SOCKS_TIMEOUT', async () => {
  const proxy = createSocksServer({ silent: true });
  await proxy.listen();
  const agent = socks.createSocksAgent({ host: proxy.host, port: proxy.port }, { connectTimeoutMs: 250 });
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () => fetch('http://example.com/', { dispatcher: agent }),
      (error) => {
        assert.ok(findCode(error, 'ERR_SOCKS_TIMEOUT'), `expected ERR_SOCKS_TIMEOUT, got: ${describeError(error)}`);
        assert.ok(errorChain(error).some((item) => /timed out|timeout/i.test(String(item.message))));
        return true;
      },
    );
    assert.ok(Date.now() - startedAt >= 200, 'timeout must be enforced by the connector');
  } finally {
    await agent.close();
    await proxy.close();
  }
});

test('non-SOCKS server is classified as ERR_SOCKS_PROTOCOL', async () => {
  const proxy = createSocksServer({ garbage: true });
  await proxy.listen();
  const agent = socks.createSocksAgent({ host: proxy.host, port: proxy.port }, { connectTimeoutMs: 2000 });
  try {
    await assert.rejects(
      () => fetch('http://example.com/', { dispatcher: agent }),
      (error) => {
        assert.ok(findCode(error, 'ERR_SOCKS_PROTOCOL'), `expected ERR_SOCKS_PROTOCOL, got: ${describeError(error)}`);
        return true;
      },
    );
  } finally {
    await agent.close();
    await proxy.close();
  }
});

test('connections to a closed socks port are classified as ERR_SOCKS_CONNECT', async () => {
  const deadPort = await unusedPort();
  const agent = socks.createSocksAgent({ host: '127.0.0.1', port: deadPort }, { connectTimeoutMs: 1500 });
  try {
    await assert.rejects(
      () => fetch('http://example.com/', { dispatcher: agent }),
      (error) => {
        assert.ok(findCode(error, 'ERR_SOCKS_CONNECT'), `expected ERR_SOCKS_CONNECT, got: ${describeError(error)}`);
        return true;
      },
    );
  } finally {
    await agent.close();
  }
});

test('SOCKS4a best effort: CONNECT by hostname works', async () => {
  const proxy = createSocksServer({ socks4: true });
  const target = await startHttpTarget('socks4');
  await proxy.listen();
  const agent = socks.createSocksAgent(
    { host: proxy.host, port: proxy.port, type: 'socks4', username: 'tester' },
    { connectTimeoutMs: 5000 },
  );
  try {
    const response = await fetch(`http://${target.host}:${target.port}/v4`, { dispatcher: agent });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'socks4:/v4');
    const request = proxy.log.find((entry) => entry.event === 'socks4-request');
    assert.equal(request.host, '127.0.0.1');
    assert.equal(request.port, target.port);
    assert.equal(request.user, 'tester');
  } finally {
    await agent.close();
    await proxy.close();
    await target.close();
  }
});

test('SOCKS4 with a password fails fast with a clear ERR_SOCKS_UNSUPPORTED', async () => {
  await assert.rejects(
    () =>
      socks.connectViaSocks({
        node: { type: 'socks4', host: '127.0.0.1', port: 1, username: 'u', password: 'p' },
        target: { host: 'example.com', port: 443 },
        timeoutMs: 200,
      }),
    (error) => {
      assert.equal(error.code, 'ERR_SOCKS_UNSUPPORTED');
      assert.match(error.message, /SOCKS4 does not support password/);
      return true;
    },
  );
});

test('HTTPS end-to-end through the local SOCKS5 node (real example.com)', async (t) => {
  let direct;
  try {
    direct = await fetch('https://example.com/', { signal: AbortSignal.timeout(8000) });
  } catch (error) {
    t.skip(`example.com is not reachable from this machine: ${error.message}`);
    return;
  }
  assert.equal(direct.status, 200);
  await direct.text();

  const proxy = createSocksServer();
  await proxy.listen();
  const agent = socks.createSocksAgent({ host: proxy.host, port: proxy.port }, { connectTimeoutMs: 8000 });
  try {
    const response = await fetch('https://example.com/', { dispatcher: agent });
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /Example Domain/);
    const ok = await proxy.waitFor(
      (log) => log.some((entry) => entry.event === 'connect-ok' && entry.target === 'example.com:443'),
    );
    assert.ok(ok, `socks log must show the CONNECT to example.com:443, got ${JSON.stringify(proxy.log)}`);
    const request = proxy.log.find((entry) => entry.event === 'request');
    assert.equal(request.host, 'example.com');
    assert.equal(request.port, 443);
    assert.ok(proxy.stats.bytesFromClient > 1000, 'TLS + HTTP request bytes crossed the socks node');
    assert.ok(proxy.stats.bytesToClient > 1000, 'TLS + HTTP response bytes crossed the socks node');
    // eslint-disable-next-line no-console
    console.log(
      `[socks.test] https://example.com via 127.0.0.1:${proxy.port} -> status=${response.status} ` +
        `bytesOut=${proxy.stats.bytesFromClient} bytesIn=${proxy.stats.bytesToClient} ` +
        `events=${proxy.log.map((entry) => entry.event).join(',')}`,
    );
  } finally {
    await agent.close();
    await proxy.close();
  }
});

test('probeSocksNode reports latency and structured errors', async () => {
  const proxy = createSocksServer();
  await proxy.listen();
  try {
    const ok = await socks.probeSocksNode({ host: proxy.host, port: proxy.port }, {
      target: { host: 'example.com', port: 443 },
      timeoutMs: 5000,
    });
    assert.equal(ok.ok, true);
    assert.ok(ok.latencyMs >= 0);
    assert.equal(ok.error, null);
    assert.equal(ok.target.host, 'example.com');
  } finally {
    await proxy.close();
  }

  const deadPort = await unusedPort();
  const failed = await socks.probeSocksNode({ host: '127.0.0.1', port: deadPort }, { timeoutMs: 1000 });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'ERR_SOCKS_CONNECT');
  assert.ok(failed.latencyMs >= 0);
});
