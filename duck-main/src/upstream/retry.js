'use strict';

/**
 * 可重试错误分类 + 指数退避（带抖动）。
 *
 * 只重试"换一条上游会话真的可能成功"的错误（需求 §2.4）：
 *   418 / captcha / croxy / 网络抖动 / 上游 5xx 临时错误。
 * 绝不重试：参数错误、鉴权、内容策略、客户端已断开、已经 flush 给客户端的流式响应。
 */

const { metrics } = require('../observability/metrics');
const logger = require('../observability/logger');

const RETRIABLE_CODES = new Set([
  'ERR_CAPTCHA_UNAVAILABLE',
  'ERR_CAPTCHA_SOLVE',
  'ERR_CAPTCHA_REJECTED',
  'ERR_CAPTCHA_REQUIRED',
  'ERR_CROXY_WEB',
  'ERR_CROXY_CONFIG',
  'ERR_POOL_BUSY',
  'ERR_NETWORK',
  'ERR_SOCKS_CONNECT',
  'ERR_SOCKS_TIMEOUT',
  'ERR_UPSTREAM_CONNECT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);

const NON_RETRIABLE_CODES = new Set([
  'ERR_CLIENT_CLOSED',
  'ERR_BAD_REQUEST',
  'ERR_BAD_IMAGE',
  'ERR_UPSTREAM_POLICY',
  'ERR_TOO_MANY_IMAGES',
  'ERR_SLOW_CLIENT',
  'ERR_QUOTA_EXCEEDED',
  'ERR_UNAUTHORIZED',
  'ERR_CIRCUIT_OPEN',
]);

function isRetriable(error, options = {}) {
  if (!error) return false;
  if (options.streamingCommitted) return false; // 已经 flush 出去的流式响应禁止重试
  if (error.code && NON_RETRIABLE_CODES.has(error.code)) return false;
  if (error.code && RETRIABLE_CODES.has(error.code)) return true;
  if (error.status === 418) return true; // 验证码异常
  if (error.status === 429 && error.code === 'ERR_POOL_BUSY') return true;
  if (error.status === 502 || error.status === 503 || error.status === 504) return true;
  const message = String(error.message || '');
  if (/captcha|croxy|proxy|__cpc|backend|socket hang up|other side closed|EOF/i.test(message)) return true;
  return false;
}

function backoffMs(attempt, { baseMs = 500, maxMs = 8000, jitter = 0.3 } = {}) {
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitterAmount = exponential * jitter * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(exponential + jitterAmount));
}

function sleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      const error = new Error('aborted during backoff');
      error.code = 'ERR_CLIENT_CLOSED';
      reject(error);
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) {
      if (signal.aborted) {
        cleanup();
        const error = new Error('aborted before backoff');
        error.code = 'ERR_CLIENT_CLOSED';
        reject(error);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * 带退避的重试执行器。
 * @param {(attempt:number)=>Promise<any>} fn
 * @param {{ max?:number, baseMs?:number, maxMs?:number, signal?:AbortSignal,
 *           shouldRetry?:(error:Error, attempt:number)=>boolean, label?:string,
 *           onRetry?:(error:Error, attempt:number, delayMs:number)=>void }} options
 */
async function withRetry(fn, options = {}) {
  const max = options.max == null ? 2 : Math.max(0, Number(options.max));
  const label = options.label || 'retry';
  let attempt = 0;
  let lastError = null;
  while (attempt <= max) {
    attempt += 1;
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      const canRetry =
        attempt <= max &&
        (options.shouldRetry ? options.shouldRetry(error, attempt) : isRetriable(error, options));
      if (!canRetry) throw error;
      const delay = backoffMs(attempt, options);
      metrics.inc('retries_total', { label });
      logger.info('[retry] upstream error, backing off', {
        label,
        attempt,
        delay,
        code: error.code || error.status || error.name,
        message: String(error.message || '').slice(0, 160),
      });
      if (options.onRetry) options.onRetry(error, attempt, delay);
      await sleep(delay, options.signal);
    }
  }
  throw lastError;
}

module.exports = { withRetry, isRetriable, backoffMs, sleep, RETRIABLE_CODES, NON_RETRIABLE_CODES };
