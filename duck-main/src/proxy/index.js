'use strict';

/**
 * duck-main/src/proxy —— SOCKS5 分流 + 上游管理（契约 §7 / 需求 §4.5）。
 *
 * 公开入口：
 *   const { UpstreamManager } = require('./src/proxy');      // server.js 用 manager.js
 *   const { createSocksAgent } = require('./src/proxy');    // 单独用 SOCKS 出口
 *
 * 文件职责：
 *   socks5.js   自定义 undici connector：SOCKS5（无认证 / RFC1929）+ SOCKS4a（尽力）
 *                + 目标域名交给代理解析（socks5h，无本地 DNS 泄漏）+ TLS 升级
 *   selection.js 加权平滑轮询 / 最少连接
 *   health.js    TCP + CONNECT 探测、连续失败摘除、恢复、定时重检
 *   manager.js   UpstreamManager（节点池、重试、croxy 回退、snapshot、applyConfig）
 *   testing/     仅测试用的真实 SOCKS 服务器（生产不 require）
 */

const socks5 = require('./socks5');
const selection = require('./selection');
const health = require('./health');
const manager = require('./manager');

module.exports = {
  // manager（契约 §7）
  UpstreamManager: manager.UpstreamManager,
  createRepoAdapter: manager.createRepoAdapter,
  isNodeError: manager.isNodeError,
  backoffMs: manager.backoffMs,

  // socks connector
  SocksError: socks5.SocksError,
  SOCKS_ERROR_CODES: socks5.SOCKS_ERROR_CODES,
  createSocksConnector: socks5.createSocksConnector,
  createSocksAgent: socks5.createSocksAgent,
  connectViaSocks: socks5.connectViaSocks,
  probeSocksNode: socks5.probeSocksNode,
  normalizeNode: socks5.normalizeNode,
  parseNodeSpec: socks5.parseNodeSpec,
  parseSocksNodes: socks5.parseSocksNodes,
  loadUndici: socks5.loadUndici,

  // selection / health
  Selector: selection.Selector,
  HealthMonitor: health.HealthMonitor,
  applyProbeResult: health.applyProbeResult,
  entryIsAlive: health.entryIsAlive,
  parseProbeTarget: health.parseProbeTarget,
};
