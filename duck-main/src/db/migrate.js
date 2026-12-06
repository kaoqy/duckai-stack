'use strict';

/**
 * 极简迁移器：按文件名顺序执行 db/migrations/*.sql，用 schema_migrations 记录版本。
 *
 * - 幂等：已记录的版本跳过；openDatabase 里自动执行，也可随时手动 db.migrate()。
 * - 每个文件在一个事务里执行 + 记录版本；失败整体回滚，进程启动就失败（宁可起不来，
 *   也不要带着半套表结构跑）。
 * - 记录 checksum，便于以后发现"改历史迁移"的情况（只告警，不阻断）。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DIR = path.join(__dirname, 'migrations');

function checksum(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function ensureTable(sqlite) {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL,
    checksum   TEXT
  )`);
}

function listMigrations(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    throw new Error(`迁移目录不可读: ${dir} (${error.message})`);
  }
  return entries
    .filter((name) => /^\d+.*\.sql$/i.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'))
    .map((name) => ({
      version: name.replace(/\.sql$/i, ''),
      file: path.join(dir, name),
      sql: fs.readFileSync(path.join(dir, name), 'utf8'),
    }));
}

function migrate(sqlite, options = {}) {
  const dir = options.dir || DEFAULT_DIR;
  const logger = options.logger || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;

  ensureTable(sqlite);
  const applied = sqlite.all('SELECT version, checksum FROM schema_migrations');
  const seen = new Map(applied.map((row) => [row.version, row.checksum]));

  const result = { applied: [], skipped: [], mismatched: [] };
  for (const migration of listMigrations(dir)) {
    const sum = checksum(migration.sql);
    if (seen.has(migration.version)) {
      result.skipped.push(migration.version);
      if (seen.get(migration.version) && seen.get(migration.version) !== sum) {
        result.mismatched.push(migration.version);
        if (logger && typeof logger.warn === 'function') {
          logger.warn('db migration checksum mismatch (migration file changed after applied)', {
            version: migration.version,
          });
        }
      }
      continue;
    }
    sqlite.transaction(() => {
      sqlite.exec(migration.sql);
      sqlite.run('INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (?, ?, ?)', [
        migration.version,
        now(),
        sum,
      ]);
    });
    result.applied.push(migration.version);
    if (logger && typeof logger.info === 'function') {
      logger.info('db migration applied', { version: migration.version });
    }
  }
  return result;
}

module.exports = { migrate, listMigrations, DEFAULT_DIR };
