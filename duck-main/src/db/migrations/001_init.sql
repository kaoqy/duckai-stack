-- 001_init.sql —— duckai-stack 初始表结构（契约 §3、提示词 §5）
--
-- 约定：
--   * 时间一律 epoch 毫秒 INTEGER（不用 TEXT/DATETIME，避免时区歧义）。
--   * 只存密钥哈希，不存明文（api_key.key_hash / admin_session.token_hash）。
--   * request_log / image_asset 的 key_id、proxy_id 故意不加外键：
--     后台删 key / 节点后历史统计仍要能查。
--   * 迁移由 schema_migrations 记录版本，文件只执行一次；IF NOT EXISTS 保证
--     对"半旧"数据目录也能安全跑。

CREATE TABLE IF NOT EXISTS admin_user (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  username            TEXT    NOT NULL UNIQUE,
  password_hash       TEXT    NOT NULL,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER,
  password_changed_at INTEGER
);

CREATE TABLE IF NOT EXISTS admin_session (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash   TEXT    NOT NULL UNIQUE,
  user_id      INTEGER NOT NULL REFERENCES admin_user(id) ON DELETE CASCADE,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  ip           TEXT,
  ua           TEXT
);
CREATE INDEX IF NOT EXISTS idx_admin_session_expires ON admin_session(expires_at);
CREATE INDEX IF NOT EXISTS idx_admin_session_user ON admin_session(user_id);

CREATE TABLE IF NOT EXISTS api_key (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  name             TEXT    NOT NULL,
  key_hash         TEXT    NOT NULL UNIQUE,
  prefix           TEXT    NOT NULL,              -- 展示用掩码：sk-1a2b3c…9f0e（不含完整明文）
  created_at       INTEGER NOT NULL,
  last_used_at     INTEGER,
  quota_daily      INTEGER,                       -- NULL = 不限量；0 = 当日不可用
  expires_at       INTEGER,                       -- NULL = 永不过期
  disabled         INTEGER NOT NULL DEFAULT 0,
  request_count    INTEGER NOT NULL DEFAULT 0,
  quota_day        TEXT,                          -- 配额计数所属 UTC 日 YYYY-MM-DD
  quota_used_today INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_key_hash ON api_key(key_hash);
CREATE INDEX IF NOT EXISTS idx_api_key_created ON api_key(created_at);

CREATE TABLE IF NOT EXISTS request_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  ts               INTEGER NOT NULL,
  request_id       TEXT,
  method           TEXT,
  path             TEXT,
  kind             TEXT    NOT NULL DEFAULT 'other', -- chat | image | other
  status           INTEGER NOT NULL,
  queue_ms         REAL,
  upstream_ms      REAL,
  total_ms         REAL,
  client_wait_ms   REAL,
  stream           INTEGER NOT NULL DEFAULT 0,
  retry_count      INTEGER NOT NULL DEFAULT 0,
  key_id           INTEGER,
  key_name         TEXT,
  proxy_id         INTEGER,
  model            TEXT,
  error_code       TEXT,
  err_msg          TEXT,
  prompt_chars     INTEGER,
  completion_chars INTEGER,
  tokens_est       INTEGER,                        -- 上游没给 usage 时按字符估算
  tokens_actual    INTEGER,                        -- 上游给了 usage 的真实值
  resp_bytes       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_request_log_ts ON request_log(ts);
CREATE INDEX IF NOT EXISTS idx_request_log_key_ts ON request_log(key_id, ts);
CREATE INDEX IF NOT EXISTS idx_request_log_status_ts ON request_log(status, ts);
CREATE INDEX IF NOT EXISTS idx_request_log_proxy_ts ON request_log(proxy_id, ts);

CREATE TABLE IF NOT EXISTS image_asset (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  file        TEXT    NOT NULL UNIQUE,             -- output/ 下的文件名（不含路径）
  prompt      TEXT,
  model       TEXT,
  width       INTEGER,
  height      INTEGER,
  bytes       INTEGER,
  mime        TEXT,
  origin      TEXT,                                 -- gen | edit | upload（默认 gen）
  key_id      INTEGER,
  proxy_id    INTEGER,
  duration_ms REAL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_image_asset_created ON image_asset(created_at);
CREATE INDEX IF NOT EXISTS idx_image_asset_key ON image_asset(key_id, created_at);
CREATE INDEX IF NOT EXISTS idx_image_asset_model ON image_asset(model, created_at);

CREATE TABLE IF NOT EXISTS proxy_node (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  label      TEXT    NOT NULL,
  host       TEXT    NOT NULL,
  port       INTEGER NOT NULL,
  type       TEXT    NOT NULL DEFAULT 'socks5',     -- socks5 | socks4 | http
  username   TEXT,
  password   TEXT,
  weight     INTEGER NOT NULL DEFAULT 1,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_proxy_node_enabled ON proxy_node(enabled);

CREATE TABLE IF NOT EXISTS proxy_health (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  proxy_id   INTEGER NOT NULL REFERENCES proxy_node(id) ON DELETE CASCADE,
  checked_at INTEGER NOT NULL,
  ok         INTEGER NOT NULL,
  latency_ms REAL,
  error      TEXT
);
CREATE INDEX IF NOT EXISTS idx_proxy_health_proxy_checked ON proxy_health(proxy_id, checked_at);

CREATE TABLE IF NOT EXISTS setting (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at INTEGER NOT NULL
);
