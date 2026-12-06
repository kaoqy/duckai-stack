'use strict';

/**
 * SOCKS5/4a via a custom undici connector (contract §7, requirement §4.5 option a).
 *
 * undici's built-in ProxyAgent only speaks HTTP/HTTPS CONNECT. To route through a
 * SOCKS node we give undici.Agent our own `connect(opts, cb)` implementation:
 *
 *   net.connect(proxy) -> SOCKS5 greeting -> optional RFC1929 auth
 *     -> CONNECT target:port (domain sent to the proxy, socks5h semantics, no local DNS)
 *     -> if opts.protocol === 'https:' tls.connect({ socket, servername }) -> cb(null, socket)
 *
 * Everything here is deliberately dependency free apart from `undici` (required lazily).
 */

const net = require('node:net');
const tls = require('node:tls');

const SOCKS5_VERSION = 0x05;
const SOCKS4_VERSION = 0x04;
const DEFAULT_CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_PROBE_TIMEOUT_MS = 8000;

/** Error codes surfaced to the manager / admin UI. */
const SOCKS_ERROR_CODES = {
  AUTH: 'ERR_SOCKS_AUTH',
  CONNECT: 'ERR_SOCKS_CONNECT',
  TIMEOUT: 'ERR_SOCKS_TIMEOUT',
  PROTOCOL: 'ERR_SOCKS_PROTOCOL',
  UNSUPPORTED: 'ERR_SOCKS_UNSUPPORTED',
  DNS: 'ERR_SOCKS_DNS',
  CLOSED: 'ERR_SOCKS_CLOSED',
};

class SocksError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'SocksError';
    this.code = options.code || SOCKS_ERROR_CODES.PROTOCOL;
    this.status = options.status == null ? 502 : options.status;
    this.retriable = options.retriable == null ? isRetriableCode(this.code) : options.retriable;
    this.proxy = options.proxy || null;
    this.target = options.target || null;
    this.stage = options.stage || null;
    this.replyCode = options.replyCode;
    if (options.cause) this.cause = options.cause;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      stage: this.stage,
      replyCode: this.replyCode,
      retriable: this.retriable,
      proxy: this.proxy && `${this.proxy.host}:${this.proxy.port}`,
      target: this.target && `${this.target.host}:${this.target.port}`,
    };
  }
}

function isRetriableCode(code) {
  // Mis-configuration (auth / protocol / unsupported) is not helped by retrying the
  // same node; network-ish failures are.
  if (code === SOCKS_ERROR_CODES.AUTH) return false;
  if (code === SOCKS_ERROR_CODES.PROTOCOL) return false;
  if (code === SOCKS_ERROR_CODES.UNSUPPORTED) return false;
  return true;
}

const SOCKS5_REPLY_MESSAGES = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/** Lazily resolve undici from this module's own location (duck-main/node_modules). */
let undiciModule = null;
function loadUndici() {
  if (undiciModule) return undiciModule;
  try {
    // eslint-disable-next-line global-require
    undiciModule = require('undici');
  } catch (error) {
    throw new SocksError(
      `socks support requires undici (install with: pnpm add undici): ${error.message}`,
      { code: SOCKS_ERROR_CODES.UNSUPPORTED, cause: error, retriable: false },
    );
  }
  return undiciModule;
}

function parsePort(value, fallback) {
  const port = value == null || value === '' ? fallback : Number(value);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new SocksError(`invalid port: ${value}`, { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  }
  return port;
}

/** Normalise a proxy node coming from the DB row, env var or admin API. */
function normalizeNode(raw) {
  if (!raw) throw new SocksError('proxy node is required', { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  if (typeof raw === 'string') return normalizeNode(parseNodeSpec(raw));
  const host = String(raw.host || raw.hostname || '').trim();
  if (!host) {
    throw new SocksError('proxy node host is required', { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  }
  let type = String(raw.type || raw.scheme || 'socks5').toLowerCase().replace(/^socks/, 'socks');
  if (type === 'socks' || type === 'socks5h' || type === 'socks5') type = 'socks5';
  else if (type === 'socks4' || type === 'socks4a') type = 'socks4';
  const enabled = raw.enabled == null ? true : !!raw.enabled;
  return {
    id: raw.id == null ? null : raw.id,
    label: raw.label || raw.name || `${host}:${parsePort(raw.port, 1080)}`,
    host,
    port: parsePort(raw.port, 1080),
    type,
    username: raw.username == null || raw.username === '' ? null : String(raw.username),
    password: raw.password == null || raw.password === '' ? null : String(raw.password),
    weight: raw.weight == null ? 1 : Math.max(0, Number(raw.weight) || 0),
    enabled,
    timeoutMs: raw.timeoutMs == null ? DEFAULT_CONNECT_TIMEOUT_MS : Number(raw.timeoutMs),
  };
}

/**
 * Parse `host:port`, `host:port:user:pass`, `socks5://user:pass@host:port` or
 * `host:port:user:pass@tag` (env `SOCKS_NODES` default format).
 */
function parseNodeSpec(spec) {
  const text = String(spec).trim();
  if (!text) throw new SocksError('empty socks node spec', { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  if (/^socks[45][ah]?:\/\//i.test(text) || /^https?:\/\//i.test(text)) {
    let url;
    try {
      url = new URL(text);
    } catch (error) {
      throw new SocksError(`invalid socks node url "${text}": ${error.message}`, {
        code: SOCKS_ERROR_CODES.PROTOCOL,
        retriable: false,
      });
    }
    const scheme = url.protocol.replace(':', '').toLowerCase();
    return {
      type: scheme.startsWith('socks4') ? 'socks4' : scheme === 'socks5h' ? 'socks5' : scheme,
      host: url.hostname,
      port: parsePort(url.port, 1080),
      username: url.username ? decodeURIComponent(url.username) : null,
      password: url.password ? decodeURIComponent(url.password) : null,
      label: decodeURIComponent(url.hash ? url.hash.slice(1) : '') || undefined,
    };
  }
  // host:port[:user[:pass]][@tag]
  const [body, tag] = text.split('@');
  const parts = body.split(':');
  if (parts.length < 2) {
    throw new SocksError(`invalid socks node "${text}" (expected host:port)`, {
      code: SOCKS_ERROR_CODES.PROTOCOL,
      retriable: false,
    });
  }
  return {
    host: parts[0],
    port: parsePort(parts[1], 1080),
    username: parts[2] || null,
    password: parts.length > 3 ? parts.slice(3).join(':') : null,
    label: tag || undefined,
  };
}

/** Parse the `SOCKS_NODES` env value: comma separated node specs. */
function parseSocksNodes(value) {
  if (value == null || String(value).trim() === '') return [];
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item, index) => {
      try {
        const spec = parseNodeSpec(item);
        return normalizeNode({ ...spec, id: `env-${index + 1}`, label: spec.label || `env-${index + 1}` });
      } catch (error) {
        throw new SocksError(`SOCKS_NODES entry #${index + 1} ("${item}") is invalid: ${error.message}`, {
          code: SOCKS_ERROR_CODES.PROTOCOL,
          retriable: false,
        });
      }
    });
}

function normalizeTarget(target) {
  if (!target) throw new SocksError('target is required', { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  const host = String(target.host || target.hostname || '').trim();
  if (!host) throw new SocksError('target host is required', { code: SOCKS_ERROR_CODES.PROTOCOL, retriable: false });
  return { host, port: parsePort(target.port || target.defaultPort, 443) };
}

/**
 * Tiny buffered reader: resolves `read(n)` once n bytes are available.
 * Keeps a single 'data' listener so no byte is lost between reads.
 */
class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.closed = false;
    this.waiting = null;
    this._onData = (chunk) => {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
      this._drain();
    };
    this._onError = (error) => {
      this.error = error;
      this._drain();
    };
    this._onClose = () => {
      this.closed = true;
      this._drain();
    };
    socket.on('data', this._onData);
    socket.on('error', this._onError);
    socket.on('close', this._onClose);
  }

  _drain() {
    const waiter = this.waiting;
    if (!waiter) return;
    if (this.buffer.length >= waiter.n) {
      this.waiting = null;
      const out = this.buffer.subarray(0, waiter.n);
      this.buffer = this.buffer.subarray(waiter.n);
      waiter.resolve(out);
      return;
    }
    if (this.error) {
      this.waiting = null;
      waiter.reject(this.error);
      return;
    }
    if (this.closed) {
      this.waiting = null;
      waiter.reject(
        new SocksError('socks server closed the connection during the handshake', {
          code: SOCKS_ERROR_CODES.CLOSED,
          stage: 'read',
        }),
      );
    }
  }

  read(n) {
    if (this.buffer.length >= n) {
      const out = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(out);
    }
    if (this.error) return Promise.reject(this.error);
    if (this.closed) {
      return Promise.reject(
        new SocksError('socks server closed the connection during the handshake', {
          code: SOCKS_ERROR_CODES.CLOSED,
          stage: 'read',
        }),
      );
    }
    return new Promise((resolve, reject) => {
      this.waiting = { n, resolve, reject };
    });
  }

  /** Stop observing the socket and hand it (plus any extra bytes) back to undici. */
  detach() {
    this.socket.removeListener('data', this._onData);
    this.socket.removeListener('error', this._onError);
    this.socket.removeListener('close', this._onClose);
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    if (rest.length) this.socket.unshift(rest);
    return rest.length;
  }
}

/** Write a buffer and wait for the kernel to accept it. */
function writeAll(socket, buffer) {
  return new Promise((resolve, reject) => {
    socket.write(buffer, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function withTimeout(promise, timeoutMs, makeError) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(makeError()), timeoutMs);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function encodeSocks5Connect(target) {
  // ATYP 0x03 = domain name: the *proxy* resolves it (socks5h semantics, no DNS leak).
  const host = Buffer.from(target.host, 'utf8');
  if (host.length > 255) {
    throw new SocksError(`target hostname too long for SOCKS5: ${target.host}`, {
      code: SOCKS_ERROR_CODES.PROTOCOL,
      retriable: false,
    });
  }
  const out = Buffer.alloc(4 + 1 + host.length + 2);
  out[0] = SOCKS5_VERSION;
  out[1] = 0x01; // CONNECT
  out[2] = 0x00; // RSV
  out[3] = 0x03; // ATYP domain
  out[4] = host.length;
  host.copy(out, 5);
  out.writeUInt16BE(target.port, 5 + host.length);
  return out;
}

function encodeSocks4aConnect(target, username) {
  const host = Buffer.from(target.host, 'utf8');
  const user = Buffer.from(username || '', 'utf8');
  const out = Buffer.alloc(8 + user.length + 1 + host.length + 1);
  out[0] = SOCKS4_VERSION;
  out[1] = 0x01; // CONNECT
  out.writeUInt16BE(target.port, 2);
  // 0.0.0.1 => SOCKS4a: hostname follows the user id
  out[4] = 0;
  out[5] = 0;
  out[6] = 0;
  out[7] = 1;
  user.copy(out, 8);
  out[8 + user.length] = 0x00;
  host.copy(out, 8 + user.length + 1);
  out[8 + user.length + 1 + host.length] = 0x00;
  return out;
}

async function socks5Handshake(reader, socket, node, target) {
  const methods = node.username ? [0x00, 0x02] : [0x00];
  const greeting = Buffer.from([SOCKS5_VERSION, methods.length, ...methods]);
  await writeAll(socket, greeting);
  const first = await reader.read(2);
  if (first[0] !== SOCKS5_VERSION) {
    throw new SocksError(
      `not a SOCKS5 server: greeting reply version=0x${first[0].toString(16)} (${node.host}:${node.port})`,
      { code: SOCKS_ERROR_CODES.PROTOCOL, stage: 'greeting', proxy: node, target },
    );
  }
  const method = first[1];
  if (method === 0xff) {
    throw new SocksError(
      `socks proxy ${node.host}:${node.port} rejected all offered auth methods (${node.username ? 'username/password + no-auth' : 'no-auth only'})`,
      { code: SOCKS_ERROR_CODES.AUTH, stage: 'greeting', proxy: node, target, replyCode: method },
    );
  }
  if (method === 0x02) {
    if (!node.username) {
      throw new SocksError(
        `socks proxy ${node.host}:${node.port} requires username/password authentication but no credentials are configured`,
        { code: SOCKS_ERROR_CODES.AUTH, stage: 'auth', proxy: node, target, replyCode: method },
      );
    }
    const user = Buffer.from(node.username, 'utf8');
    const pass = Buffer.from(node.password || '', 'utf8');
    if (user.length > 255 || pass.length > 255) {
      throw new SocksError('SOCKS5 username/password must be at most 255 bytes each', {
        code: SOCKS_ERROR_CODES.AUTH,
        stage: 'auth',
        proxy: node,
        target,
        retriable: false,
      });
    }
    const auth = Buffer.concat([
      Buffer.from([0x01, user.length]),
      user,
      Buffer.from([pass.length]),
      pass,
    ]);
    await writeAll(socket, auth);
    const reply = await reader.read(2);
    if (reply[1] !== 0x00) {
      throw new SocksError(
        `SOCKS5 authentication failed at ${node.host}:${node.port} (status=0x${reply[1].toString(16)}; check username/password)`,
        { code: SOCKS_ERROR_CODES.AUTH, stage: 'auth', proxy: node, target, replyCode: reply[1] },
      );
    }
  } else if (method !== 0x00) {
    throw new SocksError(`unsupported SOCKS5 auth method 0x${method.toString(16)} from ${node.host}:${node.port}`, {
      code: SOCKS_ERROR_CODES.UNSUPPORTED,
      stage: 'greeting',
      proxy: node,
      target,
      retriable: false,
      replyCode: method,
    });
  }

  await writeAll(socket, encodeSocks5Connect(target));
  const head = await reader.read(4);
  if (head[0] !== SOCKS5_VERSION) {
    throw new SocksError(`malformed SOCKS5 CONNECT reply (version=0x${head[0].toString(16)})`, {
      code: SOCKS_ERROR_CODES.PROTOCOL,
      stage: 'connect',
      proxy: node,
      target,
    });
  }
  const rep = head[1];
  const atyp = head[3];
  // Consume BND.ADDR + BND.PORT so the socket is positioned at the tunnel payload.
  if (atyp === 0x01) await reader.read(4 + 2);
  else if (atyp === 0x04) await reader.read(16 + 2);
  else if (atyp === 0x03) {
    const len = (await reader.read(1))[0];
    await reader.read(len + 2);
  } else {
    throw new SocksError(`malformed SOCKS5 CONNECT reply (atyp=0x${atyp.toString(16)})`, {
      code: SOCKS_ERROR_CODES.PROTOCOL,
      stage: 'connect',
      proxy: node,
      target,
    });
  }
  if (rep !== 0x00) {
    const reason = SOCKS5_REPLY_MESSAGES[rep] || `unknown reply code 0x${rep.toString(16)}`;
    let code = SOCKS_ERROR_CODES.CONNECT;
    if (rep === 0x07 || rep === 0x08) code = SOCKS_ERROR_CODES.UNSUPPORTED;
    throw new SocksError(
      `SOCKS5 CONNECT ${target.host}:${target.port} via ${node.host}:${node.port} failed: ${reason}`,
      { code, stage: 'connect', proxy: node, target, replyCode: rep, retriable: code === SOCKS_ERROR_CODES.CONNECT },
    );
  }
}

async function socks4aHandshake(reader, socket, node, target) {
  const ipv4 = net.isIPv4(target.host) ? target.host : null;
  if (ipv4) {
    // Plain SOCKS4 with a literal IPv4 destination.
    const parts = ipv4.split('.').map(Number);
    const user = Buffer.from(node.username || '', 'utf8');
    const out = Buffer.alloc(8 + user.length + 1);
    out[0] = SOCKS4_VERSION;
    out[1] = 0x01;
    out.writeUInt16BE(target.port, 2);
    out[4] = parts[0];
    out[5] = parts[1];
    out[6] = parts[2];
    out[7] = parts[3];
    user.copy(out, 8);
    out[8 + user.length] = 0x00;
    await writeAll(socket, out);
  } else {
    await writeAll(socket, encodeSocks4aConnect(target, node.username));
  }
  const reply = await reader.read(8);
  const vn = reply[0];
  const cd = reply[1];
  if (vn !== 0x00 && vn !== SOCKS4_VERSION) {
    throw new SocksError(`not a SOCKS4 server: reply version=0x${vn.toString(16)} (${node.host}:${node.port})`, {
      code: SOCKS_ERROR_CODES.PROTOCOL,
      stage: 'greeting',
      proxy: node,
      target,
    });
  }
  if (cd === 0x5a) return;
  if (cd === 0x5b) {
    throw new SocksError(`SOCKS4 request rejected at ${node.host}:${node.port} (0x5b: request failed or identd denied)`, {
      code: SOCKS_ERROR_CODES.CONNECT,
      stage: 'connect',
      proxy: node,
      target,
      replyCode: cd,
    });
  }
  if (cd === 0x5c || cd === 0x5d) {
    throw new SocksError(
      `SOCKS4 authentication failed at ${node.host}:${node.port} (0x${cd.toString(16)}: identd ${cd === 0x5c ? 'not reachable' : 'user id mismatch'})`,
      { code: SOCKS_ERROR_CODES.AUTH, stage: 'auth', proxy: node, target, replyCode: cd },
    );
  }
  throw new SocksError(`SOCKS4 CONNECT failed: unknown reply code 0x${cd.toString(16)}`, {
    code: SOCKS_ERROR_CODES.CONNECT,
    stage: 'connect',
    proxy: node,
    target,
    replyCode: cd,
  });
}

/**
 * Open a raw TCP tunnel to `target` through the SOCKS node.
 * Resolves with a connected (and positioned) net.Socket; caller owns it.
 */
async function connectViaSocks(options = {}) {
  const node = normalizeNode(options.node);
  const target = normalizeTarget(options.target);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : node.timeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;

  if (node.type !== 'socks5' && node.type !== 'socks4') {
    throw new SocksError(`unsupported proxy type "${node.type}" (supported: socks5, socks4)`, {
      code: SOCKS_ERROR_CODES.UNSUPPORTED,
      proxy: node,
      target,
      retriable: false,
    });
  }
  if (node.type === 'socks4' && node.password) {
    // Fail fast, before dialling: SOCKS4 has no password field at all.
    throw new SocksError(
      `SOCKS4 does not support password authentication (node ${node.host}:${node.port} has a password configured); use socks5 for this node`,
      { code: SOCKS_ERROR_CODES.UNSUPPORTED, stage: 'config', proxy: node, target, retriable: false },
    );
  }
  if (options.signal && options.signal.aborted) {
    throw abortError(node, target);
  }

  const socket = net.connect({ host: node.host, port: node.port });
  socket.setNoDelay(true);
  const reader = new SocketReader(socket);
  let aborted = null;
  const onAbort = () => {
    aborted = abortError(node, target);
    socket.destroy(aborted);
  };
  if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

  const fail = (error) => {
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
    reader.detach();
    socket.destroy();
    return error;
  };

  // One deadline covers TCP connect *and* the whole SOCKS handshake: a proxy that
  // accepts the TCP connection but never answers must not hang the caller.
  const handshake = (async () => {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    if (node.type === 'socks5') await socks5Handshake(reader, socket, node, target);
    else await socks4aHandshake(reader, socket, node, target);
  })();
  // Swallow late rejections after the race below has already settled.
  handshake.catch(() => {});

  try {
    await withTimeout(handshake, timeoutMs, () =>
      new SocksError(
        `SOCKS handshake timeout after ${timeoutMs}ms (${node.host}:${node.port} -> ${target.host}:${target.port})`,
        { code: SOCKS_ERROR_CODES.TIMEOUT, stage: 'handshake', proxy: node, target, retriable: true },
      ),
    );
    if (aborted) throw aborted;
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
    reader.detach();
    return socket;
  } catch (cause) {
    const error = fail(asSocksError(cause, node, target, timeoutMs));
    throw error;
  }
}

function abortError(node, target) {
  const error = new SocksError(`SOCKS request aborted (${node.host}:${node.port} -> ${target.host}:${target.port})`, {
    code: SOCKS_ERROR_CODES.CLOSED,
    proxy: node,
    target,
  });
  error.name = 'AbortError';
  return error;
}

function asSocksError(cause, node, target, timeoutMs) {
  if (cause instanceof SocksError) return cause;
  const raw = String((cause && cause.code) || '');
  if (raw === 'ETIMEDOUT' || raw === 'UND_ERR_CONNECT_TIMEOUT') {
    return new SocksError(`SOCKS connect timeout after ${timeoutMs}ms (${node.host}:${node.port})`, {
      code: SOCKS_ERROR_CODES.TIMEOUT,
      stage: 'tcp',
      proxy: node,
      target,
      cause,
      retriable: true,
    });
  }
  if (raw === 'ENOTFOUND') {
    return new SocksError(`cannot resolve socks proxy host ${node.host}: ${cause.message}`, {
      code: SOCKS_ERROR_CODES.DNS,
      stage: 'tcp',
      proxy: node,
      target,
      cause,
    });
  }
  if (raw === 'ECONNREFUSED' || raw === 'EHOSTUNREACH' || raw === 'ENETUNREACH' || raw === 'ECONNRESET') {
    return new SocksError(`cannot reach socks proxy ${node.host}:${node.port}: ${cause.message}`, {
      code: SOCKS_ERROR_CODES.CONNECT,
      stage: 'tcp',
      proxy: node,
      target,
      cause,
      retriable: true,
    });
  }
  return new SocksError(`SOCKS error at ${node.host}:${node.port}: ${cause && cause.message ? cause.message : cause}`, {
    code: SOCKS_ERROR_CODES.PROTOCOL,
    stage: 'unknown',
    proxy: node,
    target,
    cause,
    retriable: false,
  });
}

function tlsServername(opts, target) {
  if (opts.servername) return opts.servername;
  if (net.isIP(target.host)) return undefined;
  return target.host;
}

/**
 * Build the `connect(opts, callback)` function undici.Agent expects.
 * socks -> TLS is done here so undici sees a normal HTTPS socket.
 */
function createSocksConnector(nodeLike, options = {}) {
  const node = normalizeNode(nodeLike);
  const timeoutMs =
    Number(options.connectTimeoutMs) > 0
      ? Number(options.connectTimeoutMs)
      : Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : node.timeoutMs;

  return function connect(opts, callback) {
    let finished = false;
    const done = (error, socket) => {
      if (finished) {
        if (socket) socket.destroy();
        return;
      }
      finished = true;
      callback(error, socket);
    };
    const target = {
      host: opts.hostname || opts.host || '',
      port: opts.port || (opts.protocol === 'https:' ? 443 : 80),
    };
    connectViaSocks({ node, target, timeoutMs, signal: opts.signal })
      .then((socket) => {
        if (opts.protocol !== 'https:') {
          done(null, socket);
          return;
        }
        const tlsOptions = {
          socket,
          servername: tlsServername(opts, target),
          ALPNProtocols: opts.ALPNProtocols || ['http/1.1'],
          ...(opts.rejectUnauthorized === false ? { rejectUnauthorized: false } : {}),
          ...(opts.ca ? { ca: opts.ca } : {}),
        };
        if (tlsOptions.servername === undefined) delete tlsOptions.servername;
        const tlsSocket = tls.connect(tlsOptions);
        const onError = (error) => {
          tlsSocket.removeListener('secureConnect', onSecure);
          tlsSocket.destroy();
          done(
            new SocksError(
              `TLS handshake with ${target.host}:${target.port} through ${node.host}:${node.port} failed: ${error.message}`,
              {
                code: SOCKS_ERROR_CODES.CONNECT,
                stage: 'tls',
                proxy: node,
                target,
                cause: error,
                retriable: true,
              },
            ),
          );
        };
        const onSecure = () => {
          tlsSocket.removeListener('error', onError);
          done(null, tlsSocket);
        };
        tlsSocket.once('error', onError);
        tlsSocket.once('secureConnect', onSecure);
      })
      .catch((error) => done(error));
  };
}

/** Create an undici dispatcher (Agent) that egresses through one SOCKS node. */
function createSocksAgent(nodeLike, options = {}) {
  const undici = options.undici || loadUndici();
  const node = normalizeNode(nodeLike);
  const connect = createSocksConnector(node, options);
  const agent = new undici.Agent({
    connect,
    pipelining: options.pipelining == null ? 1 : options.pipelining,
    connections: options.connections == null ? 10 : options.connections,
    keepAliveTimeout: options.keepAliveTimeout == null ? 10000 : options.keepAliveTimeout,
    keepAliveMaxTimeout: options.keepAliveMaxTimeout == null ? 60000 : options.keepAliveMaxTimeout,
    connectTimeout: options.connectTimeoutMs == null ? DEFAULT_CONNECT_TIMEOUT_MS : options.connectTimeoutMs,
  });
  agent.__socksNode = node;
  return agent;
}

/** Health probe: connect to the node and CONNECT through it to `target`. */
async function probeSocksNode(nodeLike, options = {}) {
  const node = normalizeNode(nodeLike);
  const target = normalizeTarget(options.target || { host: 'duck.ai', port: 443 });
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_PROBE_TIMEOUT_MS;
  const startedAt = Date.now();
  let socket = null;
  try {
    socket = await connectViaSocks({ node, target, timeoutMs, signal: options.signal });
    const latencyMs = Date.now() - startedAt;
    return { ok: true, latencyMs, checkedAt: Date.now(), error: null, target };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      checkedAt: Date.now(),
      error: {
        code: error.code || SOCKS_ERROR_CODES.PROTOCOL,
        message: error.message,
        stage: error.stage || null,
        retriable: error.retriable !== false,
      },
      target,
    };
  } finally {
    if (socket) socket.destroy();
  }
}

module.exports = {
  SocksError,
  SOCKS_ERROR_CODES,
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  loadUndici,
  normalizeNode,
  normalizeTarget,
  parseNodeSpec,
  parseSocksNodes,
  connectViaSocks,
  createSocksConnector,
  createSocksAgent,
  probeSocksNode,
  SocketReader,
};
