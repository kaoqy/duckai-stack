'use strict';

/**
 * 鉴权层验收（契约 §5、提示词 §4.1 / §4.2）。
 *
 *   node --test test/auth.test.js
 *
 * 覆盖：scrypt 哈希与强度校验、登录失败限流与指数退避、会话 cookie 属性/过期/作废、
 *       requireAdmin 只认 cookie、API Key 中间件（DB 多密钥 + 旧 key 叠加、禁用/过期/
 *       配额 429、掩码日志、last_used_at 批处理）。
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDatabase, closeDatabase, db } = require('../duck-main/src/db');
const repo = require('../duck-main/src/db/repo');
const password = require('../duck-main/src/auth/password');
const sessions = require('../duck-main/src/auth/admin-session');
const { createRequireAdmin } = require('../duck-main/src/auth/admin-session');
const { createApiKeyAuth } = require('../duck-main/src/auth/api-key');
const { createLoginLimiter } = require('../duck-main/src/auth/login-limit');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-auth-test-'));
const dbFile = path.join(tmpDir, 'auth.db');

const config = {
  value(key) {
    if (key === 'admin.sessionDays') return 7;
    if (key === 'admin.loginMaxAttempts') return 5;
    if (key === 'admin.loginWindowMs') return 900000;
    return undefined;
  },
  get() {
    return { cookieSecure: false };
  },
};

const secureConfig = {
  value: config.value,
  get() {
    return { cookieSecure: true };
  },
};

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    headersSent: false,
    set(name, value) {
      this.headers[String(name).toLowerCase()] = String(value);
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
  };
}

/** 调用一个同步 express 中间件。 */
function invoke(middleware, req) {
  const res = fakeRes();
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  return { res, nextCalled, status: res.statusCode, body: res.body, headers: res.headers };
}

function reqWith({ cookie, headers = {}, ip = '1.2.3.4', method = 'GET', url = '/v1/models' } = {}) {
  return {
    ip,
    method,
    originalUrl: url,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
  };
}

test.before(() => {
  openDatabase({ file: dbFile, flushMs: 200, flushRows: 50 });
});

test.after(() => {
  try {
    closeDatabase();
  } catch (error) {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test.beforeEach(() => {
  db.flush();
  for (const table of ['admin_session', 'admin_user', 'api_key']) db.run(`DELETE FROM ${table}`);
  repo.keys.resetRuntimeState();
});

/* --------------------------------- 密码 ---------------------------------- */

test('password：scrypt 参数写入哈希串，verify 正确/错误密码', async () => {
  const hash = await password.hash('Str0ng-Password');
  assert.match(hash, /^scrypt\$N=16384,r=8,p=1\$[^$]+\$[^$]+$/);
  assert.equal(password.verifySync('Str0ng-Password', hash), true);
  assert.equal(password.verifySync('wrong-password', hash), false);
  assert.equal(await password.verify('Str0ng-Password', hash), true);
  assert.equal(await password.verify('Str0ng-Passwore', hash), false);

  // 每次盐不同
  const other = await password.hash('Str0ng-Password');
  assert.notEqual(other, hash);

  // 损坏/伪造的哈希不能抛错，只能返回 false
  for (const broken of ['', 'plain', 'bcrypt$abc', 'scrypt$N=1$bad', null, undefined, 42]) {
    assert.equal(password.verifySync('x', broken), false);
    assert.equal(await password.verify('x', broken), false);
  }
});

test('password：强度校验（>=10 位、字母+数字、弱口令表、用户名同名）', () => {
  const cases = [
    ['', false],
    ['short1', false],
    ['1234567890', false], // 没有字母（同时在弱口令表里）
    ['abcdefghij', false], // 没有数字
    ['password123', false], // 弱口令表
    ['Password123', false], // 大小写不敏感命中弱口令
    ['admin123456', false],
    ['Str0ng-Pass', true],
    ['duckai-2026', true],
  ];
  for (const [value, expected] of cases) {
    const result = password.strength(value);
    assert.equal(result.ok, expected, `${value}: ${result.error || 'ok'}`);
  }
  assert.equal(password.strength('aaaaaaaaaa').ok, false, '重复字符且缺数字');
  assert.equal(password.strength('Str0ng-Pass', { username: 'str0ng-pass' }).ok, false);
  assert.equal(password.verifyDummy, password.verifyDummy);
});

test('password：verifyDummy 恒为 false（抗用户名枚举的耗时对齐）', async () => {
  const started = Date.now();
  const result = await password.verifyDummy('anything-123');
  assert.equal(result, false);
  assert.ok(Date.now() - started < 2000);
});

/* -------------------------------- 限流 ---------------------------------- */

test('login-limit：15 分钟 5 次失败后锁定，返回剩余次数与 retryAfter', () => {
  const limiter = createLoginLimiter({ maxAttempts: 5, windowMs: 900000 });
  const now = Date.UTC(2026, 11, 6, 0, 0, 0);

  assert.deepEqual(limiter.check('1.1.1.1', now), {
    allowed: true,
    attemptsLeft: 5,
    retryAfter: 0,
    blocked: false,
  });

  let last = null;
  for (let i = 1; i <= 4; i += 1) {
    last = limiter.fail('1.1.1.1', now + i * 1000);
    assert.equal(last.allowed, true);
    assert.equal(last.attemptsLeft, 5 - i);
  }
  last = limiter.fail('1.1.1.1', now + 5000);
  assert.equal(last.allowed, false);
  assert.equal(last.attemptsLeft, 0);
  assert.equal(last.retryAfter, 900, '第一次锁定 = 一个窗口 15 分钟');

  const blocked = limiter.check('1.1.1.1', now + 6000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 899);

  // 其它 IP 不受影响
  assert.equal(limiter.check('2.2.2.2', now + 6000).allowed, true);

  // 登录成功清零
  limiter.success('1.1.1.1');
  assert.equal(limiter.check('1.1.1.1', now + 7000).allowed, true);
});

test('login-limit：重复锁定指数退避（15min → 30min），成功后清零', () => {
  const limiter = createLoginLimiter({ maxAttempts: 3, windowMs: 900000 });
  let now = Date.UTC(2026, 11, 6, 0, 0, 0);

  for (let i = 0; i < 3; i += 1) limiter.fail('3.3.3.3', now + i * 1000);
  let state = limiter.check('3.3.3.3', now + 2000);
  assert.equal(state.allowed, false);
  assert.equal(state.retryAfter, 900);

  // 等锁定结束，再来 3 次失败：锁定时长翻倍
  now += 2000 + 900 * 1000 + 1;
  assert.equal(limiter.check('3.3.3.3', now).allowed, true);
  for (let i = 0; i < 3; i += 1) limiter.fail('3.3.3.3', now + i * 1000);
  state = limiter.check('3.3.3.3', now + 2000);
  assert.equal(state.allowed, false);
  assert.equal(state.retryAfter, 1800, '第二次锁定 30 分钟');

  limiter.success('3.3.3.3');
  assert.equal(limiter.check('3.3.3.3', now + 3000).allowed, true);
});

/* -------------------------------- 会话 ---------------------------------- */

test('session：cookie 属性（HttpOnly / SameSite=Lax / Path / 7 天 / 生产 Secure）', () => {
  const user = repo.admins.createFirst({ username: 'admin', password_hash: 'h' });
  const req = reqWith({ ip: '9.9.9.9', headers: { 'user-agent': 'test-agent' } });

  const session = sessions.createSession(req, user, { repo, config });
  assert.match(session.cookie, /^ds_admin=/);
  assert.match(session.cookie, /HttpOnly/);
  assert.match(session.cookie, /SameSite=Lax/);
  assert.match(session.cookie, /Path=\//);
  assert.match(session.cookie, /Max-Age=604800/);
  assert.doesNotMatch(session.cookie, /Secure/);

  const secure = sessions.createSession(req, user, { repo, config: secureConfig });
  assert.match(secure.cookie, /Secure/);

  // 只存 hash，不存 token 明文
  const row = repo.sessions.findByTokenHash(sessions.hashToken(session.token));
  assert.ok(row);
  assert.equal(row.ip, '9.9.9.9');
  assert.equal(row.ua, 'test-agent');
  assert.notEqual(row.token_hash, session.token);
});

test('session：getSession 校验过期并从 cookie 恢复身份', () => {
  const user = repo.admins.createFirst({ username: 'admin', password_hash: 'h' });
  const req = reqWith({});
  const session = sessions.createSession(req, user, { repo, config });
  const cookie = `ds_admin=${encodeURIComponent(session.token)}`;

  const restored = sessions.getSession(reqWith({ cookie }), { repo, config });
  assert.equal(restored.username, 'admin');
  assert.equal(restored.user_id, user.id);
  assert.equal(sessions.getSession(reqWith({}), { repo, config }), null);
  assert.equal(sessions.getSession(reqWith({ cookie: 'ds_admin=bogus' }), { repo, config }), null);

  // 过期的会话：查不到，并且顺手删掉
  const expiredToken = crypto.randomBytes(32).toString('base64url');
  repo.sessions.create({
    token_hash: sessions.hashToken(expiredToken),
    user_id: user.id,
    expires_at: Date.now() - 1000,
  });
  assert.equal(
    sessions.getSession(reqWith({ cookie: `ds_admin=${expiredToken}` }), { repo, config }),
    null,
  );
  assert.equal(repo.sessions.findByTokenHash(sessions.hashToken(expiredToken)), null);

  // 注销
  assert.equal(sessions.destroySession(reqWith({ cookie }), { repo, config }), true);
  assert.equal(sessions.getSession(reqWith({ cookie }), { repo, config }), null);
});

test('session：改密码作废其它会话，当前会话仍然有效', () => {
  const user = repo.admins.createFirst({ username: 'admin', password_hash: 'h' });
  const a = sessions.createSession(reqWith({}), user, { repo, config });
  const b = sessions.createSession(reqWith({}), user, { repo, config });
  assert.equal(repo.sessions.countForUser(user.id), 2);

  // 复刻生产路由的顺序（auth-routes.js POST /password）：
  // updatePassword → 给当前会话重盖时间戳 → 删其它会话。
  // 少盖时间戳会让"当前会话"被 password_changed_at 判定为过期（跨毫秒时必现）。
  const changedAt = Date.now();
  repo.admins.updatePassword(user.id, 'new-hash', changedAt);
  repo.sessions.stampAfterPasswordChange(sessions.hashToken(a.token), changedAt);
  const removed = repo.sessions.removeOthers(user.id, sessions.hashToken(a.token));
  assert.equal(removed, 1);

  assert.ok(sessions.getSession(reqWith({ cookie: `ds_admin=${a.token}` }), { repo, config }));
  assert.equal(sessions.getSession(reqWith({ cookie: `ds_admin=${b.token}` }), { repo, config }), null);

  // password_changed_at 晚于会话创建时间时，即使没删也会失效（多进程兜底）
  const stale = sessions.createSession(reqWith({}), user, { repo, config });
  db.run('UPDATE admin_user SET password_changed_at = ? WHERE id = ?', [Date.now() + 1000, user.id]);
  assert.equal(
    sessions.getSession(reqWith({ cookie: `ds_admin=${stale.token}` }), { repo, config }),
    null,
  );
});

test('requireAdmin：只认 cookie，无 cookie 401 ERR_UNAUTHORIZED，API Key 不能冒充', () => {
  const user = repo.admins.createFirst({ username: 'admin', password_hash: 'h' });
  const session = sessions.createSession(reqWith({}), user, { repo, config });
  const requireAdmin = createRequireAdmin({ repo, config });

  const denied = invoke(requireAdmin, reqWith({}));
  assert.equal(denied.nextCalled, false);
  assert.equal(denied.status, 401);
  assert.equal(denied.body.error.code, 'ERR_UNAUTHORIZED');

  // API Key 不能当后台凭证
  const withKey = invoke(requireAdmin, reqWith({ headers: { authorization: 'Bearer sk-legacy' } }));
  assert.equal(withKey.nextCalled, false);
  assert.equal(withKey.status, 401);

  const req = reqWith({ cookie: `ds_admin=${session.token}` });
  const allowed = invoke(requireAdmin, req);
  assert.equal(allowed.nextCalled, true);
  assert.equal(allowed.status, 200);
  assert.equal(req.admin.username, 'admin');
  assert.ok(req.admin.expires_at > Date.now());
});

/* -------------------------------- API Key -------------------------------- */

function buildAuth(overrides = {}) {
  return createApiKeyAuth({
    repo,
    config,
    legacyKey: 'sk-legacy-key',
    ...overrides,
  });
}

test('api-key：DB key 与旧 env/文件 key 叠加可用，未知 key 401', () => {
  const created = repo.keys.create({ name: 'k1' });
  const auth = buildAuth();

  const dbKey = invoke(auth, reqWith({ headers: { 'x-api-key': created.plaintext } }));
  assert.equal(dbKey.nextCalled, true);
  assert.equal(dbKey.status, 200);
  assert.equal(dbKey.res.body, null);

  const bearer = invoke(auth, reqWith({ headers: { authorization: `Bearer ${created.plaintext}` } }));
  assert.equal(bearer.nextCalled, true);

  const legacy = reqWith({ headers: { authorization: 'Bearer sk-legacy-key' } });
  const legacyResult = invoke(auth, legacy);
  assert.equal(legacyResult.nextCalled, true);
  assert.equal(legacy.apiKey.legacy, true);

  const unknown = invoke(auth, reqWith({ headers: { 'x-api-key': 'sk-nope' } }));
  assert.equal(unknown.nextCalled, false);
  assert.equal(unknown.status, 401);
  assert.equal(unknown.body.error.code, 'ERR_UNAUTHORIZED');
  assert.equal(unknown.body.error.type, 'authentication_error');

  const missing = invoke(auth, reqWith({}));
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, 'ERR_UNAUTHORIZED');

  // 后台 cookie 不能访问 /v1/*
  const cookieOnly = invoke(auth, reqWith({ cookie: 'ds_admin=whatever' }));
  assert.equal(cookieOnly.nextCalled, false);
  assert.equal(cookieOnly.status, 401);
});

test('api-key：禁用 / 过期 key 401，提示可区分但 code 统一', () => {
  const disabled = repo.keys.create({ name: 'disabled' });
  repo.keys.update(disabled.id, { disabled: true });
  let result = invoke(buildAuth(), reqWith({ headers: { 'x-api-key': disabled.plaintext } }));
  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, 'ERR_UNAUTHORIZED');
  assert.match(result.body.error.message, /disabled/);

  const expired = repo.keys.create({ name: 'expired', expires_at: Date.now() - 1000 });
  result = invoke(buildAuth(), reqWith({ headers: { 'x-api-key': expired.plaintext } }));
  assert.equal(result.status, 401);
  assert.equal(result.body.error.code, 'ERR_UNAUTHORIZED');
  assert.match(result.body.error.message, /expired/);
});

test('api-key：配额超限 429 ERR_QUOTA_EXCEEDED + Retry-After', () => {
  const created = repo.keys.create({ name: 'quota', quota_daily: 2 });
  const auth = buildAuth();

  assert.equal(invoke(auth, reqWith({ headers: { 'x-api-key': created.plaintext } })).nextCalled, true);
  const second = invoke(auth, reqWith({ headers: { 'x-api-key': created.plaintext } }));
  assert.equal(second.nextCalled, true);
  assert.equal(second.headers['x-quota-limit'], '2');
  assert.equal(second.headers['x-quota-remaining'], '0');

  const third = invoke(auth, reqWith({ headers: { 'x-api-key': created.plaintext } }));
  assert.equal(third.nextCalled, false);
  assert.equal(third.status, 429);
  assert.equal(third.body.error.code, 'ERR_QUOTA_EXCEEDED');
  assert.equal(third.body.error.limit, 2);
  assert.ok(Number(third.headers['retry-after']) > 0);
  assert.ok(Number(third.headers['retry-after']) <= 86400);
});

test('api-key：日志只打印前后缀，绝不打印完整 key；last_used_at 走批处理', () => {
  const calls = [];
  const logger = {
    debug() {},
    info() {},
    warn(message, fields) {
      calls.push({ message, fields });
    },
    error() {},
  };
  const created = repo.keys.create({ name: 'audit' });
  const auth = buildAuth({ logger });

  invoke(auth, reqWith({ headers: { 'x-api-key': created.plaintext } }));
  db.flush();
  const row = repo.keys.get(created.id);
  assert.ok(row.last_used_at > 0, 'last_used_at 应在 flush 后落库');
  assert.equal(row.request_count, 1);

  const secret = 'sk-very-secret-value-1234567890';
  invoke(auth, reqWith({ headers: { 'x-api-key': secret } }));
  assert.ok(calls.length >= 1);
  const serialized = JSON.stringify(calls);
  assert.ok(!serialized.includes(secret), '日志里不能出现完整 key');
  const rejected = calls.find((entry) => entry.fields && entry.fields.prefix);
  assert.equal(rejected.fields.prefix, 'sk-very-…7890');

  // Authorization 头同样只打掩码
  calls.length = 0;
  invoke(auth, reqWith({ headers: { authorization: `Bearer ${secret}` } }));
  assert.ok(!JSON.stringify(calls).includes(secret));
});
