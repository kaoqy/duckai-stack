'use strict';

/**
 * 本地图片留存清理（需求："支持配置本地存多久"）。
 *
 * 规则（全部在后台「配置中心」可改，改完下一轮清理即生效）：
 *   - `image.retentionDays`     > 0 时删除超过该天数的图片（按文件 mtime）
 *   - `image.retentionMaxFiles` > 0 时按数量上限从最旧的开始删
 *   - `image.retentionSweepMs`  清理间隔（重启生效）
 *
 * 只处理**本服务自己生成的文件**（`gen-<ts>-<8hex>.<ext>`），不动 output/ 里的其它内容；
 * 删除时同步删掉画廊元数据行，避免"列表里有、打开 404"。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const GENERATED_RE = /^gen-(\d+)-[0-9a-f]{8}\.(?:jpg|jpeg|png|webp|gif)$/i;

function generatedFiles(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = GENERATED_RE.exec(entry.name);
    if (!match) continue;
    const full = path.join(dir, entry.name);
    let stat = null;
    try {
      stat = fs.statSync(full);
    } catch (error) {
      continue;
    }
    // 文件名里的时间戳与 mtime 取较新者，避免复制/恢复后时间错乱
    const stamped = Number(match[1]);
    const mtime = Number.isFinite(stamped) && stamped > 0 ? Math.max(stat.mtimeMs, stamped) : stat.mtimeMs;
    out.push({ name: entry.name, full, bytes: stat.size, mtime });
  }
  out.sort((a, b) => a.mtime - b.mtime);
  return out;
}

/**
 * 执行一轮清理。
 * @param {{outputDir:string, days?:number, maxFiles?:number, repo?:object, logger?:object, now?:number}} options
 */
async function sweep(options = {}) {
  const started = Date.now();
  const outputDir = options.outputDir;
  const days = Math.max(0, Number(options.days) || 0);
  const maxFiles = Math.max(0, Number(options.maxFiles) || 0);
  const now = options.now || Date.now();
  const repo = options.repo || null;
  const logger = options.logger || null;

  const summary = {
    outputDir,
    days,
    maxFiles,
    scanned: 0,
    deletedByAge: 0,
    deletedByCount: 0,
    bytesFreed: 0,
    errors: 0,
    durationMs: 0,
  };
  if (!outputDir) return { ...summary, error: 'missing outputDir' };
  if (days === 0 && maxFiles === 0) return { ...summary, skipped: 'retention disabled' };

  const files = generatedFiles(outputDir);
  summary.scanned = files.length;
  const cutoff = days > 0 ? now - days * 86400000 : -Infinity;
  const doomed = new Set();

  if (days > 0) {
    for (const file of files) {
      if (file.mtime >= cutoff) continue;
      doomed.add(file.name);
      summary.deletedByAge += 1;
    }
  }

  if (maxFiles > 0) {
    const remaining = files.filter((file) => !doomed.has(file.name));
    const overflow = remaining.length - maxFiles;
    if (overflow > 0) {
      for (const file of remaining.slice(0, overflow)) {
        doomed.add(file.name);
        summary.deletedByCount += 1;
      }
    }
  }

  for (const file of files) {
    if (!doomed.has(file.name)) continue;
    try {
      await fsp.unlink(file.full);
      summary.bytesFreed += file.bytes;
      if (repo && repo.images) {
        try {
          const row = typeof repo.images.getByFile === 'function' ? repo.images.getByFile(file.name) : null;
          if (row && typeof repo.images.remove === 'function') repo.images.remove(row.id);
        } catch (error) {
          /* 元数据删除失败不影响文件清理 */
        }
      }
    } catch (error) {
      summary.errors += 1;
      if (logger && logger.warn) logger.warn('[images] retention unlink failed', { file: file.name, error: error.message });
    }
  }

  summary.durationMs = Date.now() - started;
  if (logger && logger.info && (summary.deletedByAge || summary.deletedByCount)) {
    logger.info('[images] retention sweep', {
      deletedByAge: summary.deletedByAge,
      deletedByCount: summary.deletedByCount,
      bytesFreed: summary.bytesFreed,
      durationMs: summary.durationMs,
    });
  }
  return summary;
}

/** 起一个定时清理器；返回 stop()。 */
function startRetention(options = {}) {
  const config = options.config;
  const read = () => ({
    outputDir: options.outputDir,
    days: Number(config.value('image.retentionDays')) || 0,
    maxFiles: Number(config.value('image.retentionMaxFiles')) || 0,
    intervalMs: Math.max(60000, Number(config.value('image.retentionSweepMs')) || 3600000),
  });

  let timer = null;
  let running = false;

  const runOnce = async () => {
    if (running) return { skipped: 'already running' };
    running = true;
    try {
      const current = read();
      return await sweep({
        outputDir: current.outputDir,
        days: current.days,
        maxFiles: current.maxFiles,
        repo: options.repo,
        logger: options.logger,
      });
    } finally {
      running = false;
    }
  };

  const schedule = () => {
    if (timer) clearInterval(timer);
    const { intervalMs } = read();
    timer = setInterval(() => {
      runOnce().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    // 启动后错峰跑一次（不阻塞服务启动）
    setTimeout(() => {
      runOnce().catch(() => {});
    }, 15000).unref?.();
  };

  schedule();
  return {
    runOnce,
    /** 配置变更后重排间隔 */
    refresh() {
      schedule();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

module.exports = { sweep, startRetention, generatedFiles, GENERATED_RE };
