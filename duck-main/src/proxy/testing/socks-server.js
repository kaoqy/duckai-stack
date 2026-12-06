'use strict';

/**
 * TEST ONLY — not required at runtime, not part of the production code path.
 *
 * A minimal but *real* SOCKS4a/SOCKS5 server (net.Server, no mocking of the
 * protocol) used by test/socks.test.js and test/proxy.test.js to prove the
 * connector end-to-end: undici -> connector -> this server -> real TCP target.
 *
 * Features: no-auth and RFC1929 username/password, CONNECT (domain / IPv4 / IPv6
 * ATYP), SOCKS4a CONNECT, per-connection logging, byte counters, and failure
 * modes (silent, garbage greeting, reject CONNECT).
 */

const net = require('node:net');

class Reader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.closed = false;
    this.waiting = null;
    this.onData = (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.drain();
    };
    this.onError = (error) => {
      this.error = error;
      this.drain();
    };
    this.onClose = () => {
      this.closed = true;
      this.drain();
    };
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
  }

  drain() {
    const waiter = this.waiting;
    if (!waiter) return;
    if (this.buffer.length >= waiter.n) {
      this.waiting = null;
      const out = this.buffer.subarray(0, waiter.n);
      this.buffer = this.buffer.subarray(waiter.n);
      waiter.resolve(out);
      return;
    }
    if (this.error || this.closed) {
      this.waiting = null;
      waiter.reject(this.error || new Error('socket closed'));
    }
  }

  read(n) {
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(out);
    }
    if (this.error || this.closed) return Promise.reject(this.error || new Error('socket closed'));
    return new Promise((resolve, reject) => {
      this.waiting = { n, resolve, reject };
    });
  }

  /** Read until a 0x00 terminator (SOCKS4 user id / hostname). */
  async readUntilZero(max = 512) {
    for (;;) {
      const index = this.buffer.indexOf(0);
      if (index >= 0) {
        const out = this.buffer.subarray(0, index);
        this.buffer = this.buffer.subarray(index + 1);
        return out;
      }
      if (this.buffer.length > max) throw new Error('readUntilZero overflow');
      await this.read(1).catch(() => {});
      if (this.error || this.closed) throw this.error || new Error('socket closed');
    }
  }

  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    if (this.buffer.length) this.socket.unshift(this.buffer);
    this.buffer = Buffer.alloc(0);
  }
}

function createSocksServer(options = {}) {
  const state = {
    username: options.username == null ? null : String(options.username),
    password: options.password == null ? null : String(options.password),
    socks4: !!options.socks4,
    silent: !!options.silent,
    garbage: !!options.garbage,
    rejectConnect: !!options.rejectConnect,
    authStatus: options.authStatus == null ? 0 : options.authStatus,
    log: [],
    stats: { connections: 0, connects: 0, auths: 0, bytesFromClient: 0, bytesToClient: 0 },
    sockets: new Set(),
  };

  const record = (entry) => {
    state.log.push({ ts: Date.now(), ...entry });
    if (state.log.length > 500) state.log.shift();
  };

  async function replyAndDestroy(socket, buffer) {
    await new Promise((resolve) => socket.write(buffer, resolve));
    socket.end();
  }

  async function tunnel(socket, reader, targetHost, targetPort, replyHead) {
    state.stats.connects += 1;
    record({ event: 'connect', target: `${targetHost}:${targetPort}` });
    if (state.rejectConnect) {
      record({ event: 'connect-rejected', target: `${targetHost}:${targetPort}` });
      await replyAndDestroy(socket, Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const upstream = net.connect({ host: targetHost, port: targetPort });
    const onUpstreamError = async (error) => {
      record({ event: 'connect-failed', target: `${targetHost}:${targetPort}`, error: error.code || error.message });
      const rep = error.code === 'ECONNREFUSED' ? 0x05 : error.code === 'ENOTFOUND' ? 0x04 : 0x01;
      await replyAndDestroy(socket, Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    };
    upstream.once('error', onUpstreamError);
    await new Promise((resolve) => upstream.once('connect', resolve));
    upstream.removeListener('error', onUpstreamError);
    record({ event: 'connect-ok', target: `${targetHost}:${targetPort}` });
    await new Promise((resolve) => socket.write(replyHead, resolve));
    reader.detach();
    upstream.on('data', (chunk) => {
      state.stats.bytesToClient += chunk.length;
    });
    socket.on('data', (chunk) => {
      state.stats.bytesFromClient += chunk.length;
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.pipe(socket);
    socket.pipe(upstream);
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  }

  async function handleSocks5(socket, reader) {
    const methodBytes = await reader.read(1);
    const count = methodBytes[0];
    const methods = await reader.read(count);
    const offered = [...methods];
    record({ event: 'greeting', methods: offered.map((m) => `0x${m.toString(16)}`) });
    let chosen;
    if (state.garbage) {
      // Not a SOCKS5 reply at all: wrong protocol version.
      await replyAndDestroy(socket, Buffer.from([0x04, 0x00]));
      return;
    }
    if (state.username != null) chosen = offered.includes(0x02) ? 0x02 : 0xff;
    else chosen = offered.includes(0x00) ? 0x00 : 0xff;
    if (chosen === 0xff) {
      record({ event: 'greeting-rejected', offered: offered.map((m) => `0x${m.toString(16)}`) });
      await replyAndDestroy(socket, Buffer.from([0x05, 0xff]));
      return;
    }
    await new Promise((resolve) => socket.write(Buffer.from([0x05, chosen]), resolve));
    if (chosen === 0x02) {
      const head = await reader.read(2);
      const username = (await reader.read(head[1])).toString('utf8');
      const plen = (await reader.read(1))[0];
      const password = (await reader.read(plen)).toString('utf8');
      state.stats.auths += 1;
      const ok = username === state.username && password === (state.password == null ? '' : state.password);
      const status = ok ? state.authStatus : state.authStatus === 0 ? 0x01 : state.authStatus;
      record({ event: 'auth', username, ok, status });
      await new Promise((resolve) => socket.write(Buffer.from([0x01, status]), resolve));
      if (status !== 0x00) {
        socket.end();
        return;
      }
    }
    const head = await reader.read(4);
    if (head[0] !== 0x05) throw new Error(`bad request version ${head[0]}`);
    if (head[1] !== 0x01) {
      record({ event: 'unsupported-command', cmd: head[1] });
      await replyAndDestroy(socket, Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const atyp = head[3];
    let host;
    if (atyp === 0x01) {
      const raw = await reader.read(4);
      host = [...raw].join('.');
    } else if (atyp === 0x04) {
      const raw = await reader.read(16);
      host = [...raw].join(':');
    } else if (atyp === 0x03) {
      const len = (await reader.read(1))[0];
      host = (await reader.read(len)).toString('utf8');
    } else {
      await replyAndDestroy(socket, Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
      return;
    }
    const port = (await reader.read(2)).readUInt16BE(0);
    record({ event: 'request', atyp, host, port });
    await tunnel(socket, reader, host, port, Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
  }

  async function handleSocks4(socket, reader) {
    const head = await reader.read(7); // CD, DSTPORT(2), DSTIP(4)
    const command = head[0];
    const port = head.readUInt16BE(1);
    const ip = [...head.subarray(3, 7)].join('.');
    const userId = (await reader.readUntilZero()).toString('utf8');
    let host = ip;
    if (ip.startsWith('0.0.0.') && ip !== '0.0.0.0') {
      host = (await reader.readUntilZero()).toString('utf8'); // SOCKS4a
    }
    record({ event: 'socks4-request', command, host, port, user: userId });
    if (command !== 0x01) {
      await new Promise((resolve) => socket.write(Buffer.from([0x00, 0x5b, 0, 0, 0, 0, 0, 0]), resolve));
      socket.end();
      return;
    }
    const upstream = net.connect({ host, port });
    const onError = async (error) => {
      record({ event: 'socks4-connect-failed', host, port, error: error.code || error.message });
      await replyAndDestroy(socket, Buffer.from([0x00, 0x5b, 0, 0, 0, 0, 0, 0]));
    };
    upstream.once('error', onError);
    await new Promise((resolve) => upstream.once('connect', resolve));
    upstream.removeListener('error', onError);
    record({ event: 'socks4-connect-ok', host, port });
    await new Promise((resolve) => socket.write(Buffer.from([0x00, 0x5a, 0, 0, 0, 0, 0, 0]), resolve));
    reader.detach();
    upstream.pipe(socket);
    socket.pipe(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  }

  const server = net.createServer((socket) => {
    state.stats.connections += 1;
    state.sockets.add(socket);
    socket.on('close', () => state.sockets.delete(socket));
    socket.on('error', () => {});
    socket.setNoDelay(true);
    const reader = new Reader(socket);
    (async () => {
      if (state.silent) return; // accept and never answer (timeout scenario)
      const first = await reader.read(1);
      if (first[0] === 0x04) await handleSocks4(socket, reader);
      else if (first[0] === 0x05) await handleSocks5(socket, reader);
      else {
        record({ event: 'bad-version', version: first[0] });
        socket.destroy();
      }
    })().catch((error) => {
      if (!state.silent) record({ event: 'error', error: error.code || error.message });
      socket.destroy();
    });
  });

  function close() {
    for (const socket of state.sockets) socket.destroy();
    state.sockets.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    state,
    log: state.log,
    stats: state.stats,
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(Number(options.port) || 0, '127.0.0.1', () => {
          state.port = server.address().port;
          state.host = '127.0.0.1';
          resolve({ host: state.host, port: state.port });
        });
      });
    },
    close,
    get port() {
      return state.port;
    },
    get host() {
      return state.host;
    },
    async waitFor(predicate, timeoutMs = 3000) {
      const startedAt = Date.now();
      for (;;) {
        if (predicate(state.log, state.stats)) return true;
        if (Date.now() - startedAt > timeoutMs) return false;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

module.exports = { createSocksServer };
