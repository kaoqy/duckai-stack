'use strict';

/**
 * 数据层验收（契约 §3、提示词 §2.9 / §4.2 / §4.3 / §5）。
 *
 *   node --test test/db.test.js
 *
 * 覆盖：驱动选择与 PRAGMA、迁移幂等、批处理写入（阈值/定时/flush/环形缓冲/异常）、
 *       keys CRUD+配额+过期+禁用、管理员 setup 只一次、会话、请求日志、统计口径、
 *       画廊元数据、代理节点、设置持久化。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { openDatabase, closeDatabase, db } = require('../duck-main/src/db');
const { BatchWriter } = require('../duck-main/src/db/writer');
const repo = require('../duck-main/src/db/repo');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-db-test-'));
const dbFile = path.join(tmpDir, 'test.db');

const CLEARABLE = [
  'request_log',
  'image_asset',
  'proxy_health',
  'proxy_node',
  'api_key',
  'admin_session',
  'admin_user',
  'setting',
];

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
  for (const table of CLEARABLE) db.run(`DELETE FROM ${table}`);
  repo.keys.resetRuntimeState();
});

/* ------------------------------- 驱动 & 迁移 ------------------------------- */

test('驱动：本机走 node:sqlite，WAL/NORMAL/foreign_keys/busy_timeout 生效', () => {
  const info = db.info();
  assert.equal(info.driver, 'node:sqlite', '本机必须用 Node 内置 node:sqlite（better-sqlite3 原生二进制不可用）');
  assert.equal(db.pragma('journal_mode'), 'wal');
  assert.equal(db.pragma('synchronous'), 1, 'synchronous=NORMAL');
  assert.equal(db.pragma('foreign_keys'), 1);
  assert.equal(db.pragma('busy_timeout'), 5000);
});

test('迁移：8 张业务表齐备，重复执行幂等', () => {
  const tables = db
    .all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .map((row) => row.name);
  for (const expected of [
    'admin_user',
    'admin_session',
    'api_key',
    'request_log',
    'image_asset',
    'proxy_node',
    'proxy_health',
    'setting',
    'schema_migrations',
  ]) {
    assert.ok(tables.includes(expected), `缺少表 ${expected}`);
  }

  const first = db.get('SELECT COUNT(*) AS n FROM schema_migrations');
  const migrationCount = Number(first.n);
  assert.ok(migrationCount >= 1, `至少应有一条迁移记录，实际 ${migrationCount}`);

  const again = db.migrate();
  assert.deepEqual(again.applied, [], '重复执行不应再应用迁移');
  assert.ok(again.skipped.includes('001_init'), '已应用的迁移应被跳过');
  assert.equal(
    Number(db.get('SELECT COUNT(*) AS n FROM schema_migrations').n),
    migrationCount,
    '重复执行不应新增迁移记录（幂等）',
  );

  // request_log 的观测维度必须在（契约 §3）
  const columns = db.all('PRAGMA table_info(request_log)').map((row) => row.name);
  for (const column of [
    'kind',
    'stream',
    'client_wait_ms',
    'retry_count',
    'err_msg',
    'queue_ms',
    'upstream_ms',
    'total_ms',
    'key_id',
    'proxy_id',
    'error_code',
    'tokens_est',
    'tokens_actual',
    'resp_bytes',
  ]) {
    assert.ok(columns.includes(column), `request_log 缺少字段 ${column}`);
  }

  const indexes = db.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((row) => row.name);
  for (const index of [
    'idx_request_log_ts',
    'idx_request_log_key_ts',
    'idx_api_key_hash',
    'idx_image_asset_created',
    'idx_proxy_health_proxy_checked',
    'idx_admin_session_expires',
  ]) {
    assert.ok(indexes.includes(index), `缺少索引 ${index}`);
  }
});

test('迁移：同一文件重复 openDatabase 幂等（不重复建表/不丢数据）', () => {
  repo.keys.create({ name: 'reopen-key' });
  db.flush();
  const before = db.all('SELECT COUNT(*) AS n FROM api_key')[0].n;

  closeDatabase();
  openDatabase({ file: dbFile, flushMs: 200, flushRows: 50 });

  assert.equal(db.all('SELECT COUNT(*) AS n FROM api_key')[0].n, before);
  // 重复打开不应重复应用迁移：记录数保持"当前迁移文件数"而不是翻倍
  const applied = db.all('SELECT COUNT(*) AS n FROM schema_migrations')[0].n;
  assert.ok(applied >= 1);
  const distinctVersions = db.all('SELECT COUNT(DISTINCT version) AS n FROM schema_migrations')[0].n;
  assert.equal(applied, distinctVersions, '同一 version 不应出现两条记录');
});

/* --------------------------------- 批处理写 -------------------------------- */

test('writer：db.write 不立即落库，flush 后可见（每 200ms / 50 条）', () => {
  db.write('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', ['a', '1', Date.now()]);
  db.write('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', ['b', '2', Date.now()]);
  assert.equal(db.pending(), 2, '入队后还没有落库');
  assert.equal(db.all('SELECT * FROM setting').length, 0, '未到 flush 窗口，表里应看不到');

  const result = db.flush();
  assert.equal(result.ok, true);
  assert.equal(result.written, 2);
  assert.equal(db.pending(), 0);
  assert.equal(db.all('SELECT * FROM setting').length, 2);
});

test('writer：攒够 50 条立即落库，不必等定时器', () => {
  for (let i = 0; i < 50; i += 1) {
    db.write('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', [`k${i}`, String(i), Date.now()]);
  }
  // 第 50 条入队时同步触发 flush
  assert.equal(db.all('SELECT COUNT(*) AS n FROM setting')[0].n, 50);
  assert.equal(db.pending(), 0);
});

test('writer：未满 50 条时 200ms 定时器自动落库', async () => {
  db.write('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', ['timer', '1', Date.now()]);
  assert.equal(db.all('SELECT COUNT(*) AS n FROM setting')[0].n, 0);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(db.all('SELECT COUNT(*) AS n FROM setting')[0].n, 1);
});

test('writer：落库异常不抛到调用方，healthy() 变 false 且下次成功可恢复', () => {
  assert.equal(db.healthy(), true);
  db.write('INSERT INTO table_that_does_not_exist (x) VALUES (?)', [1]);
  let result;
  assert.doesNotThrow(() => {
    result = db.flush();
  });
  assert.equal(result.ok, false);
  assert.equal(result.failed, 1);
  assert.equal(db.healthy(), false, '/readyz 据此返回 503');

  db.write('INSERT INTO setting (key, value, updated_at) VALUES (?, ?, ?)', ['ok', '1', Date.now()]);
  const recovered = db.flush();
  assert.equal(recovered.ok, true);
  assert.equal(db.healthy(), true);
});

test('writer：环形缓冲满时丢最旧的一条并计数（埋点可丢，进程不能垮）', () => {
  const calls = [];
  const fake = {
    transaction(fn) {
      fn();
    },
    run(sql, params) {
      calls.push([sql, params]);
    },
  };
  const writer = new BatchWriter({ sqlite: fake, capacity: 3, flushRows: 100, flushMs: 60000 });
  for (let i = 0; i < 5; i += 1) writer.write(`SQL${i}`, [i]);
  assert.equal(writer.pending, 3);
  assert.equal(writer.stats().dropped, 2);
  writer.flush();
  assert.deepEqual(
    calls.map((entry) => entry[0]),
    ['SQL2', 'SQL3', 'SQL4'],
  );
  writer.close();
});

/* ---------------------------------- keys ---------------------------------- */

test('keys：创建返回一次性明文 + sha256 入库 + 掩码前缀', () => {
  const created = repo.keys.create({ name: '生产 key', quota_daily: 100, expires_at: null });
  assert.ok(Number.isInteger(created.id));
  assert.match(created.plaintext, /^sk-[0-9a-f]{48}$/);
  assert.equal(created.prefix.length, 13, 'sk-xxxxxxxx…xxxx');
  assert.ok(created.prefix.startsWith('sk-'));
  assert.ok(created.prefix.includes('…'));
  assert.ok(created.prefix.endsWith(created.plaintext.slice(-4)));

  const row = repo.keys.get(created.id);
  assert.equal(row.key_hash, repo.keys.hashKey(created.plaintext));
  assert.notEqual(row.key_hash, created.plaintext);
  assert.ok(!JSON.stringify(row).includes(created.plaintext), 'DB 行里不能出现明文');

  const found = repo.keys.findByHash(repo.keys.hashKey(created.plaintext));
  assert.equal(found.id, created.id);
  assert.equal(repo.keys.findByHash('deadbeef'), null);

  const list = repo.keys.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, '生产 key');
  assert.equal(list[0].quota_daily, 100);
  assert.equal(list[0].disabled, false);
  assert.equal(list[0].quota_used_today, 0);

  assert.equal(repo.keys.list({ q: '生产' }).length, 1);
  assert.equal(repo.keys.list({ q: '不存在' }).length, 0);
});

test('keys：配额按 UTC 日计数，超限拒绝，重置/跨日恢复', () => {
  const now = Date.UTC(2026, 11, 6, 10, 0, 0);
  const created = repo.keys.create({ name: 'quota-key', quota_daily: 2, now });

  assert.equal(repo.keys.consume(created.id, { now }).ok, true);
  assert.equal(repo.keys.consume(created.id, { now }).ok, true);
  const third = repo.keys.consume(created.id, { now });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'quota');
  assert.equal(third.used, 2);
  assert.equal(third.quota, 2);
  assert.ok(third.retryAfter > 0 && third.retryAfter <= 86400, 'Retry-After 应指向下一个 UTC 0 点');

  db.flush();
  const row = repo.keys.get(created.id);
  assert.equal(row.quota_used_today, 2);
  assert.equal(row.quota_day, '2026-12-06');
  assert.equal(row.request_count, 2);

  // 下一个 UTC 日：计数从 0 重新开始
  const tomorrow = now + 86400000;
  assert.equal(repo.keys.consume(created.id, { now: tomorrow }).ok, true);

  // reset-quota 立刻恢复
  repo.keys.resetQuota(created.id, tomorrow);
  assert.equal(repo.keys.consume(created.id, { now: tomorrow }).ok, true);
  db.flush();
  assert.equal(repo.keys.get(created.id).quota_used_today, 1);
});

test('keys：禁用 / 过期状态反映在 toPublic 与鉴权判断', () => {
  const now = Date.UTC(2026, 11, 6, 12, 0, 0);
  const created = repo.keys.create({ name: 'expire-me', expires_at: now - 1000, now });
  let item = repo.keys.getPublic(created.id, now);
  assert.equal(item.expired, true);
  assert.equal(item.disabled, false);

  repo.keys.update(created.id, { disabled: true });
  item = repo.keys.getPublic(created.id, now);
  assert.equal(item.disabled, true);

  repo.keys.update(created.id, { disabled: false, expires_at: now + 60000 });
  item = repo.keys.getPublic(created.id, now);
  assert.equal(item.disabled, false);
  assert.equal(item.expired, false);

  assert.equal(repo.keys.toPublic(null), null);
  assert.equal(repo.keys.maskKey('sk-abcdefghijklmnop'), 'sk-abcde…mnop');
});

test('keys：update 只允许白名单字段，delete 幂等', () => {
  const created = repo.keys.create({ name: 'patch-me' });
  const updated = repo.keys.update(created.id, { name: 'renamed', bogus: 'x' });
  assert.equal(updated.name, 'renamed');
  assert.equal(repo.keys.get(created.id).bogus, undefined);

  assert.equal(repo.keys.remove(created.id), true);
  assert.equal(repo.keys.remove(created.id), false);
  assert.equal(repo.keys.get(created.id), null);
  assert.equal(repo.keys.update(created.id, {}), null);
});

/* ------------------------------ 管理员 / 会话 ------------------------------ */

test('admins：setup 只能成功一次（并发安全）', () => {
  assert.equal(repo.admins.count(), 0);
  assert.equal(repo.admins.exists(), false);

  const first = repo.admins.createFirst({ username: 'admin', password_hash: 'scrypt$fake' });
  assert.ok(first && first.id);
  assert.equal(repo.admins.count(), 1);

  const second = repo.admins.createFirst({ username: 'admin2', password_hash: 'scrypt$fake2' });
  assert.equal(second, null, '已存在管理员时必须失败，路由据此返回 403 ERR_SETUP_DONE');
  assert.equal(repo.admins.count(), 1);

  assert.equal(repo.admins.findByUsername('admin').id, first.id);
  assert.equal(repo.admins.findByUsername('nobody'), null);
});

test('sessions：创建 / 查找 / 过期清理 / 作废其它会话', () => {
  const user = repo.admins.createFirst({ username: 'admin', password_hash: 'hash' });
  const now = Date.UTC(2026, 11, 6, 0, 0, 0);
  const hashA = 'hash-a';
  repo.sessions.create({ token_hash: hashA, user_id: user.id, expires_at: now + 1000, created_at: now });
  const row = repo.sessions.findByTokenHash(hashA);
  assert.equal(row.username, 'admin');
  assert.equal(row.user_id, user.id);

  assert.equal(repo.sessions.purgeExpired(now + 2000), 1);
  assert.equal(repo.sessions.findByTokenHash(hashA), null);

  repo.sessions.create({ token_hash: 'hash-b', user_id: user.id, expires_at: now + 999999, created_at: now });
  repo.sessions.create({ token_hash: 'hash-c', user_id: user.id, expires_at: now + 999999, created_at: now });
  assert.equal(repo.sessions.countForUser(user.id), 2);
  assert.equal(repo.sessions.removeOthers(user.id, 'hash-b'), 1);
  assert.ok(repo.sessions.findByTokenHash('hash-b'));
  assert.equal(repo.sessions.findByTokenHash('hash-c'), null);
  assert.equal(repo.sessions.removeByTokenHash('hash-b'), true);
  assert.equal(repo.sessions.removeByTokenHash('hash-b'), false);
});

/* -------------------------------- 请求日志 -------------------------------- */

test('requestLog：批处理插入 + 过滤 + 分页', () => {
  const now = Date.UTC(2026, 11, 6, 8, 0, 0);
  repo.requestLog.insert({
    ts: now,
    kind: 'chat',
    status: 200,
    path: '/v1/chat/completions',
    total_ms: 120,
    queue_ms: 10,
    key_id: 7,
    key_name: 'k7',
    stream: true,
    retry_count: 1,
    tokens_est: 12,
  });
  repo.requestLog.insert({ ts: now + 1000, kind: 'image', status: 500, path: '/v1/images/generations', total_ms: 900 });
  repo.requestLog.insert({ ts: now + 2000, kind: 'weird-kind', status: 404, total_ms: 5 });
  db.flush();

  const all = repo.requestLog.list({ limit: 50 });
  assert.equal(all.total, 3);
  assert.equal(all.items[0].ts, now + 2000, '默认按 ts DESC');
  assert.equal(all.items[1].status, 500);
  assert.equal(all.items[1].kind, 'image');
  assert.equal(all.items[2].stream, true);
  assert.equal(all.items[2].retry_count, 1);

  // 非法 kind 归一化成 other
  const other = repo.requestLog.list({ kind: 'other' });
  assert.equal(other.total, 1);

  assert.equal(repo.requestLog.list({ status: 'error' }).total, 2);
  assert.equal(repo.requestLog.list({ status: 'ok' }).total, 1);
  assert.equal(repo.requestLog.list({ status: '5xx' }).total, 1);
  assert.equal(repo.requestLog.list({ status: 404 }).total, 1);
  assert.equal(repo.requestLog.list({ since: now + 1500 }).total, 1);
  assert.equal(repo.requestLog.list({ limit: 1, offset: 1 }).items[0].ts, now + 1000);
  assert.equal(repo.requestLog.count(), 3);
});

/* --------------------------------- 统计 ---------------------------------- */

test('stats：口径可解释（P50/P95、成功率、chat/image、tokens 估算、queueP95、series、upstreams、lanes）', () => {
  const base = Date.UTC(2026, 11, 6, 12, 0, 0);
  const proxy = repo.proxies.create({ label: '节点A', host: '10.0.0.1', port: 1080, type: 'socks5' });

  // 10 条 chat：total_ms 10..100，仅最后一条 500；queue_ms 2..20；1 条走 proxy，其余直连
  for (let i = 0; i < 10; i += 1) {
    repo.requestLog.insert({
      ts: base - (i + 1) * 1000,
      kind: 'chat',
      status: i === 9 ? 500 : 200,
      total_ms: (i + 1) * 10,
      queue_ms: (i + 1) * 2,
      tokens_est: 5,
      tokens_actual: null,
      proxy_id: i === 0 ? proxy.id : null,
    });
  }
  db.flush();

  const snapshot = {
    lanes: { chat: { active: 2, waiting: 1, max: 8 }, image: { active: 0, waiting: 0, max: 2 } },
    global: { active: 2, pending: 1, max: 200 },
    queueDepth: 1,
  };
  const stats = repo.stats.query({ window: '1h', now: base, snapshot });

  assert.equal(stats.window, '1h');
  assert.equal(stats.requests, 10);
  assert.equal(stats.successRate, 0.9);
  // nearest-rank：10 个样本，P50 = 第 5 个 = 50ms，P95 = 第 10 个 = 100ms
  assert.equal(stats.p50Ms, 50);
  assert.equal(stats.p95Ms, 100);
  assert.equal(stats.chatCount, 10);
  assert.equal(stats.imageCount, 0);
  assert.deepEqual(stats.tokensEst, { value: 50, estimated: true });
  assert.equal(stats.queueP95Ms, 20);
  assert.equal(stats.inflight, 2);
  assert.equal(stats.queueDepth, 1);
  assert.equal(stats.queueMax, 200);
  assert.deepEqual(stats.lanes, {
    chat: { active: 2, waiting: 1, max: 8 },
    image: { active: 0, waiting: 0, max: 2 },
  });

  // upstreams：1 条走节点A（成功），9 条直连（8 成功）
  const nodeA = stats.upstreams.find((item) => item.id === proxy.id);
  assert.ok(nodeA, 'upstreams 里应包含节点A');
  assert.equal(nodeA.name, '节点A');
  assert.equal(nodeA.requests, 1);
  assert.equal(nodeA.successRate, 1);
  const direct = stats.upstreams.find((item) => item.id === 'direct');
  assert.equal(direct.requests, 9);
  assert.equal(direct.successRate, 0.8889);

  // series：1h → 60 个 1 分钟桶，请求数/错误数对得上
  assert.equal(stats.series.length, 60);
  assert.equal(stats.series.reduce((sum, item) => sum + item.requests, 0), 10);
  assert.equal(stats.series.reduce((sum, item) => sum + item.errors, 0), 1);
  const nonEmpty = stats.series.filter((item) => item.requests > 0);
  assert.ok(nonEmpty.length >= 1);
  assert.ok(nonEmpty.every((item) => item.latencyP95 !== null));

  // 7d 窗口的桶宽是 6h，30d 是 1d
  assert.equal(repo.stats.query({ window: '7d', now: base, snapshot }).bucketMs, 6 * 3600000);
  assert.equal(repo.stats.query({ window: '30d', now: base, snapshot }).bucketMs, 86400000);
  assert.equal(repo.stats.query({ window: '24h', now: base, snapshot }).bucketMs, 3600000);

  // 非法窗口 -> 400 ERR_BAD_REQUEST
  assert.throws(() => repo.stats.query({ window: '2h' }), (error) => error.status === 400);
});

test('stats：空库不炸，scheduler 快照缺失时给 0', () => {
  const stats = repo.stats.query({ window: '24h', now: Date.UTC(2026, 11, 6) });
  assert.equal(stats.requests, 0);
  assert.equal(stats.successRate, 0);
  assert.equal(stats.p50Ms, null);
  assert.equal(stats.p95Ms, null);
  assert.equal(stats.queueP95Ms, null);
  assert.equal(stats.inflight, 0);
  assert.equal(stats.queueDepth, 0);
  assert.equal(stats.queueMax, 0);
  assert.deepEqual(stats.lanes, {
    chat: { active: 0, waiting: 0, max: 0 },
    image: { active: 0, waiting: 0, max: 0 },
  });
  assert.equal(stats.series.length, 24);
  assert.equal(stats.tokensEst.estimated, true);
});

/* --------------------------------- 画廊 ---------------------------------- */

test('images：元数据入库、过滤、历史文件回填、删除', () => {
  const now = Date.UTC(2026, 11, 6, 9, 0, 0);
  const id = repo.images.insert({
    file: 'gen-1-aaaaaaaa.jpg',
    prompt: '一只鸭子',
    model: 'gpt-6-luna',
    width: 1024,
    height: 1024,
    key_id: 3,
    proxy_id: 9,
    created_at: now,
    bytes: 1234,
    mime: 'image/jpeg',
    duration_ms: 800,
  });
  assert.ok(id > 0);
  const item = repo.images.get(id);
  assert.equal(item.file, 'gen-1-aaaaaaaa.jpg');
  assert.equal(repo.images.getByFile('gen-1-aaaaaaaa.jpg').id, id);

  repo.images.insert({ file: 'gen-2-bbbbbbbb.png', prompt: '第二张', model: 'other', created_at: now + 1000 });
  const list = repo.images.list({ limit: 10 });
  assert.equal(list.total, 2);
  assert.equal(list.items[0].file, 'gen-2-bbbbbbbb.png');
  assert.equal(repo.images.list({ model: 'gpt-6-luna' }).total, 1);
  assert.equal(repo.images.list({ from: now + 500 }).total, 1);
  assert.equal(repo.images.list({ q: '鸭子' }).total, 1);

  // 历史文件回填：已存在的不重复插，新的按"未知"插入
  assert.equal(repo.images.ensure({ file: 'gen-1-aaaaaaaa.jpg' }), false);
  assert.equal(repo.images.ensure({ file: 'legacy-0001.png' }), true);
  assert.equal(repo.images.getByFile('legacy-0001.png').prompt, '未知');
  assert.equal(repo.images.count(), 3);

  assert.equal(repo.images.remove(id), true);
  assert.equal(repo.images.remove(id), false);
  assert.equal(repo.images.count(), 2);
});

/* ------------------------------ 代理 / 设置 ------------------------------- */

test('proxies：CRUD + 健康记录 + 24h 统计 + 密码不外泄', () => {
  const node = repo.proxies.create({
    label: 'HK-1',
    host: '1.2.3.4',
    port: 1080,
    type: 'socks5',
    username: 'u',
    password: 'p',
    weight: 3,
    enabled: true,
  });
  assert.ok(node.id > 0);
  assert.equal(node.password, undefined, 'toPublic 不能返回密码');
  assert.equal(node.weight, 3);
  assert.equal(node.enabled, true);
  assert.deepEqual(node.health, { ok: null, latency_ms: null, checked_at: null, error: null });
  assert.equal(node.stats.requests, 0);

  const raw = repo.proxies.get(node.id);
  assert.equal(raw.password, 'p');
  assert.equal(repo.proxies.listRaw().length, 1);

  repo.proxies.setHealth(node.id, { ok: true, latency_ms: 42 });
  repo.proxies.setHealth(node.id, { ok: false, latency_ms: null, error: 'timeout' });
  const latest = repo.proxies.latestHealth(node.id);
  assert.equal(Boolean(latest.ok), false);
  assert.equal(latest.error, 'timeout');

  const now = Date.UTC(2026, 11, 6, 10, 0, 0);
  for (let i = 0; i < 3; i += 1) {
    repo.requestLog.insert({
      ts: now - i * 1000,
      kind: 'chat',
      status: i === 0 ? 500 : 200,
      total_ms: 100 + i,
      proxy_id: node.id,
      resp_bytes: 10,
    });
  }
  db.flush();
  const stats = repo.proxies.statsFor(node.id, now);
  assert.equal(stats.requests, 3);
  assert.equal(stats.successRate, 0.6667);
  assert.ok(stats.avgLatencyMs > 100);
  assert.equal(stats.todayBytes, 30);

  const updated = repo.proxies.update(node.id, { label: 'HK-2', enabled: false, type: 'http' });
  assert.equal(updated.label, 'HK-2');
  assert.equal(updated.enabled, false);
  assert.equal(updated.type, 'http');

  assert.equal(repo.proxies.list({ includeDisabled: false }).length, 0);
  assert.equal(repo.proxies.list().length, 1);

  assert.equal(repo.proxies.remove(node.id), true);
  assert.equal(repo.proxies.remove(node.id), false);
  // ON DELETE CASCADE
  assert.equal(db.all('SELECT * FROM proxy_health').length, 0);
});

test('settings：all/set/get 保持 JSON 类型，且可被 config.loadDbOverrides 消费', () => {
  repo.settings.set('queue.maxGlobal', '400');
  repo.settings.set('log.level', 'debug');
  const all = repo.settings.all();
  assert.equal(all.length, 2);
  const byKey = Object.fromEntries(all.map((row) => [row.key, row.value]));
  assert.equal(byKey['queue.maxGlobal'], '400');
  assert.equal(byKey['log.level'], 'debug');

  repo.settings.set('queue.maxGlobal', '500');
  assert.equal(repo.settings.get('queue.maxGlobal').value, '500');
  assert.equal(repo.settings.get('missing'), null);
  assert.equal(repo.settings.remove('log.level'), true);
  assert.equal(repo.settings.remove('log.level'), false);
});
