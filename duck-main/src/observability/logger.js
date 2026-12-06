'use strict';

/**
 * 结构化日志 + 内存环形缓冲。
 *
 * - 进程日志：默认人读格式；LOG_FORMAT=json 时输出单行 JSON（适合 docker json-file）。
 * - 环形缓冲：最近 LOG_BUFFER_SIZE(默认 1000) 条保存在内存里，供后台日志页读取，
 *   不做磁盘写入，不会阻塞事件循环。
 * - 级别：debug < info < warn < error，由 config.log.level 控制（运行时可改）。
 */

const config = require('../config');

const LEVEL_WEIGHT = { debug: 10, info: 20, warn: 30, error: 40 };
const BUFFER_SIZE = Math.max(100, Number(process.env.LOG_BUFFER_SIZE || 1000));

const buffer = [];
let seq = 0;
const MAX_FIELD_LEN = 600;

function currentLevel() {
  try {
    return config.value('log.level') || 'info';
  } catch (error) {
    return 'info';
  }
}

function jsonFormat() {
  try {
    return config.value('log.format') === 'json';
  } catch (error) {
    return String(process.env.LOG_FORMAT || '').toLowerCase() === 'json';
  }
}

function safeFields(fields) {
  if (!fields || typeof fields !== 'object') return undefined;
  const output = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (typeof value === 'string') {
      output[key] = value.length > MAX_FIELD_LEN ? `${value.slice(0, MAX_FIELD_LEN)}...` : value;
      continue;
    }
    if (value instanceof Error) {
      output[key] = value.message;
      continue;
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      output[key] = value;
      continue;
    }
    try {
      const text = JSON.stringify(value);
      output[key] = text && text.length > MAX_FIELD_LEN ? `${text.slice(0, MAX_FIELD_LEN)}...` : JSON.parse(text);
    } catch (error) {
      output[key] = String(value);
    }
  }
  return Object.keys(output).length ? output : undefined;
}

function emit(level, message, fields) {
  const weight = LEVEL_WEIGHT[level] || LEVEL_WEIGHT.info;
  const threshold = LEVEL_WEIGHT[currentLevel()] || LEVEL_WEIGHT.info;
  const cleanFields = safeFields(fields);
  const ts = Date.now();

  // 环形缓冲不按级别过滤（后台日志页自己过滤），但要限长
  seq += 1;
  buffer.push({ id: seq, ts, level, msg: String(message), fields: cleanFields });
  if (buffer.length > BUFFER_SIZE) buffer.splice(0, buffer.length - BUFFER_SIZE);

  if (weight < threshold) return;

  if (jsonFormat()) {
    const line = JSON.stringify({ ts, level, msg: String(message), ...(cleanFields || {}) });
    // eslint-disable-next-line no-console
    console.log(line);
    return;
  }
  const suffix = cleanFields
    ? ` ${Object.entries(cleanFields)
        .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join(' ')}`
    : '';
  const out = `[${new Date(ts).toISOString()}] ${level.toUpperCase()} ${message}${suffix}`;
  if (level === 'error' || level === 'warn') {
    // eslint-disable-next-line no-console
    console.error(out);
  } else {
    // eslint-disable-next-line no-console
    console.log(out);
  }
}

const logger = {
  debug(message, fields) {
    emit('debug', message, fields);
  },
  info(message, fields) {
    emit('info', message, fields);
  },
  warn(message, fields) {
    emit('warn', message, fields);
  },
  error(message, fields) {
    emit('error', message, fields);
  },
  /** 读取最近的日志（后台 /admin/api/logs 用）。since 为 epoch ms。 */
  query({ level, limit = 200, since } = {}) {
    const threshold = LEVEL_WEIGHT[level] || 0;
    let items = buffer;
    if (level && threshold) items = items.filter((item) => (LEVEL_WEIGHT[item.level] || 0) >= threshold);
    if (since) items = items.filter((item) => item.ts >= since);
    const max = Math.min(2000, Math.max(1, Number(limit) || 200));
    return items.slice(-max);
  },
  bufferSize() {
    return buffer.length;
  },
};

module.exports = logger;
module.exports.logger = logger;
