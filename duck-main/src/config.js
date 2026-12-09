'use strict';

/**
 * 配置中心。
 *
 * 设计目标（对应需求 §2.5 / §3.3 设置页 / §4 "改完即时生效"）：
 *  1. 老 .env 变量全部继续生效，含义与默认值不变（MAX_QUEUE / MAX_CONCURRENCY /
 *     REQUEST_TIMEOUT_MS / IMAGE_* / CROXY_* ...）。
 *  2. 新增变量一律有默认值，缺失即可跑。
 *  3. 可调参数注册在 SETTINGS 里，后台设置页据此渲染；值可以来自环境变量，
 *     也可以被数据库 setting 表覆盖（loadDbOverrides），运行时 set() 立即生效。
 *  4. 读值不做顶层缓存：模块每次请求/每次调度时取 config.get()，所以调参无需重启。
 *     连续调用返回的是同一个快照对象（变更时才重建），因此热路径没有拷贝开销。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/* ------------------------------- .env 加载 ------------------------------- */

function loadEnvFile(file) {
  if (!file || !fs.existsSync(file)) return false;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return false;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"'))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[match[1]] === undefined) process.env[match[1]] = value;
  }
  return true;
}

/* ------------------------------ 参数注册表 ------------------------------ */
/*
 * key       : 点路径，代码与后台 API 都用它
 * env       : 环境变量名（老变量名写在 legacyEnv 里）
 * type      : int | bool | string | enum
 * default   : 缺省值
 * min/max   : int 范围（后台校验）
 * label     : 中文名（后台展示）
 * unit      : 单位后缀
 * danger    : 修改有风险时为 true（后台二次确认）
 * restart   : true 表示该值只在启动时生效（cluster worker 数）
 * live      : 说明"改完是否即时生效"，后台展示
 */
const SETTINGS = [
  // ---- 队列与并发 ----
  {
    key: 'queue.maxGlobal',
    env: 'QUEUE_MAX_GLOBAL',
    legacyEnv: ['MAX_QUEUE'],
    type: 'int',
    default: 200,
    min: 1,
    max: 5000,
    label: '全局排队上限',
    unit: '个请求',
    live: '即时生效',
  },
  {
    key: 'queue.maxPerKey',
    env: 'QUEUE_MAX_PER_KEY',
    type: 'int',
    default: 16,
    min: 1,
    max: 1000,
    label: '单密钥排队上限',
    unit: '个请求',
    live: '即时生效',
  },
  {
    key: 'queue.timeoutMs',
    env: 'QUEUE_TIMEOUT_MS',
    type: 'int',
    default: 30000,
    min: 1000,
    max: 600000,
    label: '排队超时',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'chat.maxConcurrency',
    env: 'CHAT_CONCURRENCY',
    legacyEnv: ['MAX_CONCURRENCY'],
    type: 'int',
    default: 8,
    min: 1,
    max: 256,
    label: 'chat 并发配额',
    unit: '个请求',
    live: '即时生效',
  },
  {
    key: 'image.maxConcurrency',
    env: 'IMAGE_CONCURRENCY',
    type: 'int',
    default: 2,
    min: 1,
    max: 64,
    label: 'image 并发配额',
    unit: '个请求',
    live: '即时生效',
  },
  // ---- 超时矩阵 ----
  {
    key: 'timeouts.connectMs',
    env: 'TIMEOUT_CONNECT_MS',
    type: 'int',
    default: 10000,
    min: 500,
    max: 120000,
    label: '上游连接超时',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'timeouts.firstByteMs',
    env: 'TIMEOUT_FIRST_BYTE_MS',
    type: 'int',
    default: 60000,
    min: 1000,
    max: 600000,
    label: '上游首字节超时',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'timeouts.idleMs',
    env: 'TIMEOUT_IDLE_MS',
    type: 'int',
    default: 60000,
    min: 1000,
    max: 600000,
    label: '上游空闲超时',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'timeouts.totalMs',
    env: 'TIMEOUT_TOTAL_MS',
    legacyEnv: ['REQUEST_TIMEOUT_MS'],
    type: 'int',
    default: 300000,
    min: 5000,
    max: 1800000,
    label: 'chat 总时长上限',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'timeouts.totalImageMs',
    env: 'TIMEOUT_IMAGE_MS',
    type: 'int',
    default: 600000,
    min: 5000,
    max: 1800000,
    label: 'image 总时长上限',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'timeouts.clientWriteMs',
    env: 'TIMEOUT_CLIENT_WRITE_MS',
    type: 'int',
    default: 30000,
    min: 1000,
    max: 300000,
    label: '慢客户端写超时',
    unit: 'ms',
    danger: true,
    live: '即时生效',
  },
  {
    key: 'stream.pingMs',
    env: 'STREAM_PING_MS',
    type: 'int',
    default: 15000,
    min: 1000,
    max: 120000,
    label: 'SSE 心跳间隔',
    unit: 'ms',
    live: '即时生效',
  },
  // ---- 上游池 ----
  {
    key: 'pool.size',
    env: 'CROXY_WEB_SIZE',
    type: 'int',
    default: 4,
    min: 1,
    max: 64,
    label: '网页会话池大小',
    unit: '个会话',
    live: '重启生效（会话池在启动时构造）',
  },
  {
    key: 'pool.spare',
    env: 'CROXY_WEB_SPARE',
    type: 'int',
    default: 2,
    min: 0,
    max: 64,
    label: '备用会话数',
    unit: '个会话',
    live: '重启生效（会话池在启动时构造）',
  },
  {
    key: 'pool.warmConcurrency',
    env: 'POOL_WARM_CONCURRENCY',
    type: 'int',
    default: 2,
    min: 1,
    max: 32,
    label: '补会话并发上限',
    unit: '个并发',
    danger: true,
    live: '即时生效',
  },
  {
    key: 'session.failThreshold',
    env: 'SESSION_FAIL_THRESHOLD',
    type: 'int',
    default: 3,
    min: 1,
    max: 50,
    label: '会话连续失败摘除阈值',
    unit: '次',
    live: '即时生效',
  },
  {
    key: 'session.halfOpenMs',
    env: 'SESSION_HALF_OPEN_MS',
    type: 'int',
    default: 60000,
    min: 1000,
    max: 1800000,
    label: '摘除后重试间隔',
    unit: 'ms',
    live: '即时生效',
  },
  // ---- 熔断与重试 ----
  {
    key: 'breaker.errorRate',
    env: 'BREAKER_ERROR_RATE',
    type: 'string',
    default: '0.5',
    label: '熔断错误率阈值',
    live: '即时生效',
  },
  {
    key: 'breaker.windowMs',
    env: 'BREAKER_WINDOW_MS',
    type: 'int',
    default: 30000,
    min: 1000,
    max: 600000,
    label: '熔断统计窗口',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'breaker.minSamples',
    env: 'BREAKER_MIN_SAMPLES',
    type: 'int',
    default: 20,
    min: 3,
    max: 10000,
    label: '熔断最小样本数',
    unit: '个请求',
    live: '即时生效',
  },
  {
    key: 'breaker.probeMs',
    env: 'BREAKER_PROBE_MS',
    type: 'int',
    default: 60000,
    min: 1000,
    max: 1800000,
    label: '熔断试探间隔',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'retry.max',
    env: 'RETRY_MAX',
    type: 'int',
    default: 2,
    min: 0,
    max: 10,
    label: '可重试错误最大重试次数',
    unit: '次',
    live: '即时生效',
  },
  {
    key: 'retry.baseMs',
    env: 'RETRY_BASE_MS',
    type: 'int',
    default: 500,
    min: 50,
    max: 30000,
    label: '重试退避基数',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'retry.maxMs',
    env: 'RETRY_MAX_MS',
    type: 'int',
    default: 8000,
    min: 100,
    max: 120000,
    label: '重试退避上限',
    unit: 'ms',
    live: '即时生效',
  },
  // ---- 数据库 ----
  {
    key: 'db.busyTimeoutMs',
    env: 'DB_BUSY_TIMEOUT_MS',
    type: 'int',
    default: 5000,
    min: 100,
    max: 60000,
    label: 'SQLite busy_timeout',
    unit: 'ms',
    live: '重启生效',
    restart: true,
  },
  {
    key: 'db.flushMs',
    env: 'DB_FLUSH_MS',
    type: 'int',
    default: 200,
    min: 20,
    max: 5000,
    label: '埋点批量落库间隔',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'db.flushRows',
    env: 'DB_FLUSH_ROWS',
    type: 'int',
    default: 50,
    min: 1,
    max: 5000,
    label: '埋点批量落库条数',
    unit: '条',
    live: '即时生效',
  },
  // ---- 管理员 ----
  {
    key: 'admin.sessionDays',
    env: 'ADMIN_SESSION_DAYS',
    type: 'int',
    default: 7,
    min: 1,
    max: 90,
    label: '后台会话有效期',
    unit: '天',
    live: '下次登录生效',
  },
  {
    key: 'admin.loginMaxAttempts',
    env: 'ADMIN_LOGIN_MAX_ATTEMPTS',
    type: 'int',
    default: 5,
    min: 3,
    max: 100,
    label: '登录失败次数上限',
    unit: '次/窗口',
    live: '即时生效',
  },
  {
    key: 'admin.loginWindowMs',
    env: 'ADMIN_LOGIN_WINDOW_MS',
    type: 'int',
    default: 900000,
    min: 10000,
    max: 86400000,
    label: '登录限流窗口',
    unit: 'ms',
    live: '即时生效',
  },
  // ---- 代理 ----
  {
    key: 'proxy.strategy',
    env: 'SOCKS_STRATEGY',
    type: 'enum',
    values: ['auto', 'weighted', 'leastconn'],
    default: 'auto',
    label: '出口选择策略',
    live: '即时生效',
    hint: 'auto：按 (在飞+1)/权重 并结合延迟自适应（推荐多节点高并发）；weighted：平滑加权轮询；leastconn：最少连接',
  },
  {
    key: 'proxy.checkIntervalMs',
    env: 'SOCKS_CHECK_INTERVAL_MS',
    type: 'int',
    default: 300000,
    min: 10000,
    max: 3600000,
    label: 'socks 节点自动重检间隔',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'proxy.failThreshold',
    env: 'SOCKS_FAIL_THRESHOLD',
    type: 'int',
    default: 3,
    min: 1,
    max: 50,
    label: 'socks 连续失败摘除阈值',
    unit: '次',
    live: '即时生效',
  },
  {
    key: 'proxy.probeTimeoutMs',
    env: 'SOCKS_PROBE_TIMEOUT_MS',
    type: 'int',
    default: 8000,
    min: 500,
    max: 60000,
    label: 'socks 探测超时',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'proxy.maxInFlight',
    env: 'SOCKS_MAX_INFLIGHT',
    type: 'int',
    default: 8,
    min: 1,
    max: 256,
    label: '单 socks 节点并发上限',
    unit: '个请求',
    live: '即时生效',
    hint: '每个出口同时在飞的请求数；调大可提升吞吐，但要看节点带宽与上游风控',
  },
  {
    key: 'proxy.queueWaitMs',
    env: 'SOCKS_QUEUE_WAIT_MS',
    type: 'int',
    default: 30000,
    min: 1000,
    max: 300000,
    label: '出口满载时等待槽位上限',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'proxy.probeTarget',
    env: 'SOCKS_PROBE_TARGET',
    type: 'string',
    default: 'duck.ai:443',
    label: 'socks 探测目标',
    live: '即时生效',
  },
  // ---- 图片 ----
  {
    key: 'image.cooldownMs',
    env: 'IMAGE_COOLDOWN_MS',
    type: 'int',
    default: 20000,
    min: 0,
    max: 600000,
    label: '图片生成冷却',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'image.retries',
    env: 'IMAGE_RETRIES',
    type: 'int',
    default: 2,
    min: 0,
    max: 5,
    label: '图片异常重试次数',
    unit: '次',
    live: '即时生效',
  },
  {
    key: 'image.retryDelayMs',
    env: 'IMAGE_RETRY_DELAY_MS',
    type: 'int',
    default: 30000,
    min: 0,
    max: 600000,
    label: '图片重试间隔',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'image.cacheMs',
    env: 'IMAGE_CACHE_MS',
    type: 'int',
    default: 60000,
    min: 0,
    max: 3600000,
    label: '图片缓存窗口',
    unit: 'ms',
    live: '即时生效',
  },
  // ---- 日志 ----
  {
    key: 'log.level',
    env: 'LOG_LEVEL',
    type: 'enum',
    values: ['debug', 'info', 'warn', 'error'],
    default: 'info',
    label: '日志级别',
    live: '即时生效',
  },
  {
    key: 'log.slowRequestMs',
    env: 'LOG_SLOW_REQUEST_MS',
    type: 'int',
    default: 10000,
    min: 0,
    max: 600000,
    label: '慢请求阈值',
    unit: 'ms',
    live: '即时生效',
  },
  {
    key: 'log.format',
    env: 'LOG_FORMAT',
    type: 'enum',
    values: ['text', 'json'],
    default: 'text',
    label: '日志格式',
    live: '即时生效',
  },

  // ---- 上游：默认模型与就绪判定 ----
  {
    key: 'upstream.defaultModel',
    env: 'DUCK_MODEL',
    type: 'string',
    default: 'gpt-6-luna',
    label: '默认模型',
    live: '即时生效',
  },
  {
    key: 'upstream.requireForReady',
    env: 'READY_REQUIRE_UPSTREAM',
    type: 'bool',
    default: true,
    label: '/readyz 要求上游可用',
    live: '即时生效',
    danger: true,
  },
  {
    key: 'upstream.systemAsUser',
    env: 'SYSTEM_AS_USER',
    type: 'bool',
    default: true,
    label: 'system 提示词按用户消息注入',
    live: '即时生效',
  },

  // ---- 验证码服务 ----
  {
    key: 'captcha.solverUrl',
    env: 'CAPTCHA_SOLVER',
    type: 'string',
    default: 'http://127.0.0.1:9977/topk',
    label: '验证码服务地址',
    live: '即时生效',
  },
  {
    key: 'captcha.requireForReady',
    env: 'READY_REQUIRE_CAPTCHA',
    type: 'bool',
    default: true,
    label: '/readyz 要求验证码服务可达',
    live: '即时生效',
    danger: true,
  },

  // ---- 接口与安全 ----
  {
    key: 'api.corsOrigin',
    env: 'CORS_ORIGIN',
    type: 'string',
    default: '*',
    label: 'CORS Allow-Origin',
    live: '即时生效',
  },
  {
    key: 'api.publicBaseUrl',
    env: 'PUBLIC_BASE_URL',
    type: 'string',
    default: '',
    label: '对外基础 URL（拼图片绝对地址）',
    live: '即时生效',
  },
  {
    key: 'api.trustProxy',
    env: 'TRUST_PROXY',
    type: 'bool',
    default: true,
    label: '信任反向代理的 X-Forwarded-*',
    live: '即时生效',
  },
  {
    key: 'api.adminCookieSecure',
    env: 'ADMIN_COOKIE_SECURE',
    type: 'bool',
    default: false,
    label: '后台 cookie 加 Secure（HTTPS 必开）',
    live: '下次登录生效',
    danger: true,
  },

  // ---- 流式缓冲与退出 ----
  {
    key: 'stream.maxBufferBytes',
    env: 'STREAM_MAX_BUFFER_BYTES',
    type: 'int',
    default: 4194304,
    min: 65536,
    max: 268435456,
    label: '流式缓冲上限',
    unit: '字节',
    danger: true,
    live: '即时生效',
  },
  {
    key: 'shutdown.drainMs',
    env: 'SHUTDOWN_DRAIN_MS',
    type: 'int',
    default: 30000,
    min: 1000,
    max: 120000,
    label: '优雅退出等待在飞上限',
    unit: 'ms',
    live: '下次退出生效',
  },
  {
    key: 'shutdown.lbGraceMs',
    env: 'SHUTDOWN_LB_GRACE_MS',
    type: 'int',
    default: 300,
    min: 0,
    max: 10000,
    label: '退出前摘流广播窗口',
    unit: 'ms',
    live: '下次退出生效',
  },

  // ---- croxy 网页会话 ----
  {
    key: 'croxy.enabled',
    env: 'CROXY_WEB',
    type: 'bool',
    default: true,
    label: '启用 croxy 网页会话模式',
    live: '重启生效（会话池在启动时构造）',
  },
  {
    key: 'croxy.prewarm',
    env: 'CROXY_WEB_PREWARM',
    type: 'bool',
    default: true,
    label: '启动时预热会话',
    live: '重启生效',
  },
  {
    key: 'croxy.apiUrl',
    env: 'CROXY_API_URL',
    type: 'string',
    default: 'https://www.croxy.network/api/config',
    label: 'croxy 配置接口',
    live: '重启生效',
  },
  {
    key: 'croxy.fronts',
    env: 'CROXY_WEB_FRONTS',
    type: 'string',
    default: '',
    label: 'croxy 前端域名（逗号分隔）',
    live: '重启生效',
  },
  {
    key: 'croxy.ips',
    env: 'CROXY_WEB_IPS',
    type: 'string',
    default: '',
    label: 'croxy IP+SNI 兜底（domain=ip,…）',
    live: '重启生效',
  },
  {
    key: 'croxy.locale',
    env: 'CROXY_WEB_LOCALE',
    type: 'string',
    default: '',
    label: 'croxy 区域（如 ja,zh）',
    live: '重启生效',
  },

  // ---- SOCKS ----
  {
    key: 'socks.enabled',
    env: 'SOCKS_ENABLED',
    type: 'bool',
    default: true,
    label: '启用 SOCKS 分流',
    live: '即时生效',
  },
  {
    key: 'socks.nodes',
    env: 'SOCKS_NODES',
    type: 'string',
    default: '',
    label: 'socks 节点兜底列表（推荐用后台代理池）',
    live: '即时生效',
  },

  // ---- 图片 ----
  {
    key: 'image.includeBase64',
    env: 'INCLUDE_BASE64',
    type: 'bool',
    default: true,
    label: '默认返回 base64 图片',
    live: '即时生效',
  },
  {
    key: 'gallery.public',
    env: 'GALLERY_PUBLIC',
    type: 'bool',
    default: true,
    label: '公共画廊（免登录首页）',
    live: '即时生效',
    hint: '开启后访问站点根路径 / 就是免登录画廊；关闭则根路径提示"画廊未开放"',
  },
  {
    key: 'gallery.showPrompt',
    env: 'GALLERY_SHOW_PROMPT',
    type: 'bool',
    default: true,
    label: '公共画廊显示提示词',
    live: '即时生效',
    hint: '关闭后公共画廊只显示图片与时间，不暴露 prompt',
  },
  {
    key: 'gallery.pageSize',
    env: 'GALLERY_PAGE_SIZE',
    type: 'int',
    default: 24,
    min: 6,
    max: 120,
    label: '公共画廊每页数量',
    unit: '张',
    live: '即时生效',
  },
  {
    key: 'image.publicUrls',
    env: 'IMAGE_PUBLIC_URLS',
    type: 'bool',
    default: true,
    label: '图片 URL 免鉴权访问',
    live: '即时生效',
    hint: '开启后 /files/<文件名> 不需要 API Key（文件名含时间戳+随机串，不可枚举）；关闭则必须带 Key',
  },
  {
    key: 'image.retentionDays',
    env: 'IMAGE_RETENTION_DAYS',
    type: 'int',
    default: 7,
    min: 0,
    max: 3650,
    label: '本地图片留存天数',
    unit: '天',
    live: '即时生效',
    hint: '0 = 永久保留；清理只删本地文件与画廊记录，不影响已返回给客户端的 URL',
  },
  {
    key: 'image.retentionMaxFiles',
    env: 'IMAGE_RETENTION_MAX_FILES',
    type: 'int',
    default: 5000,
    min: 0,
    max: 1000000,
    label: '本地图片数量上限',
    unit: '个',
    live: '即时生效',
    hint: '超出后从最旧的开始删；0 = 不按数量限制',
  },
  {
    key: 'image.retentionSweepMs',
    env: 'IMAGE_RETENTION_SWEEP_MS',
    type: 'int',
    default: 3600000,
    min: 60000,
    max: 86400000,
    label: '清理任务间隔',
    unit: 'ms',
    live: '重启生效',
  },
  {
    key: 'image.maxReferenceImages',
    env: 'IMAGE_MAX_REFS',
    type: 'int',
    default: 3,
    min: 1,
    max: 8,
    label: '最多参考图数量',
    unit: '张',
    live: '即时生效',
  },
];

/** 后台「配置中心」的分组（顺序即展示顺序）。 */
const GROUPS = [
  { id: 'queue', label: '队列与并发', desc: '排队上限、单 key 公平性、chat/image 独立并发配额' },
  { id: 'timeouts', label: '超时矩阵', desc: '每一段独立计时，超时返回 504，不再用一个总超时包打天下' },
  { id: 'stream', label: '流式与背压', desc: '慢客户端保护、心跳、缓冲上限' },
  { id: 'upstream', label: '上游池与熔断', desc: '会话池、健康摘除、熔断阈值、重试退避、默认模型' },
  { id: 'proxy', label: 'SOCKS 分流', desc: '出口选择策略、健康检查间隔、摘除阈值' },
  { id: 'captcha', label: '验证码服务', desc: '本地 ONNX 求解服务地址与就绪判定' },
  { id: 'croxy', label: 'croxy 网页会话', desc: '无 socks 节点时的回退通道（改动需重启）' },
  { id: 'image', label: '图片生成', desc: '冷却、重试、缓存、参考图数量' },
  { id: 'api', label: '接口与安全', desc: 'CORS、对外地址、反向代理、后台 cookie' },
  { id: 'admin', label: '管理员与登录', desc: '会话有效期、登录限流' },
  { id: 'db', label: '数据库', desc: 'SQLite busy_timeout 与埋点批量落库' },
  { id: 'log', label: '日志', desc: '级别、格式、慢请求阈值' },
  { id: 'shutdown', label: '退出与关闭', desc: '优雅退出等待窗口' },
];

const GROUP_PREFIX = {
  queue: ['queue', 'chat'],
  timeouts: ['timeouts'],
  stream: ['stream'],
  upstream: ['pool', 'session', 'breaker', 'retry', 'upstream'],
  proxy: ['proxy', 'socks'],
  captcha: ['captcha'],
  croxy: ['croxy'],
  image: ['image'],
  api: ['api'],
  admin: ['admin'],
  db: ['db'],
  log: ['log'],
  shutdown: ['shutdown'],
};

function groupOf(key) {
  const prefix = String(key).split('.')[0];
  for (const group of GROUPS) {
    if ((GROUP_PREFIX[group.id] || []).includes(prefix)) return group.id;
  }
  return 'misc';
}

const SETTING_BY_KEY = new Map(SETTINGS.map((item) => [item.key, item]));
const ENV_TO_KEY = new Map();
for (const item of SETTINGS) {
  ENV_TO_KEY.set(item.env, item.key);
  for (const legacy of item.legacyEnv || []) ENV_TO_KEY.set(legacy, item.key);
}

/* ------------------------------ 值的解析 ------------------------------ */

function coerce(spec, raw) {
  if (raw === undefined || raw === null || raw === '') return spec.default;
  if (spec.type === 'bool') {
    const text = String(raw).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(text)) return true;
    if (['0', 'false', 'no', 'off'].includes(text)) return false;
    return spec.default;
  }
  if (spec.type === 'int') {
    const value = Number(String(raw).trim());
    if (!Number.isFinite(value)) return spec.default;
    const min = spec.min === undefined ? -Infinity : spec.min;
    const max = spec.max === undefined ? Infinity : spec.max;
    return Math.min(max, Math.max(min, Math.round(value)));
  }
  if (spec.type === 'enum') {
    const text = String(raw).trim();
    return (spec.values || []).includes(text) ? text : spec.default;
  }
  return String(raw);
}

function splitKey(key) {
  return String(key).split('.');
}

function setPath(target, key, value) {
  const parts = splitKey(key);
  let node = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (!node[part] || typeof node[part] !== 'object') node[part] = {};
    node = node[part];
  }
  node[parts[parts.length - 1]] = value;
  return target;
}

function getPath(source, key) {
  const parts = splitKey(key);
  let node = source;
  for (const part of parts) {
    if (node == null || typeof node !== 'object') return undefined;
    node = node[part];
  }
  return node;
}

/* ------------------------------ 静态配置 ------------------------------ */

const ROOT = path.resolve(__dirname, '..', '..'); // 仓库根目录
const APP_DIR = path.resolve(__dirname, '..'); // duck-main/

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

/**
 * 老版本 API Key 解析：env → API_KEY_FILE → data/api_key（首次生成）。
 * 与旧 server.js 行为完全一致（多密钥是叠加，不是替换）。
 */
function resolveLegacyApiKey() {
  const fromEnv = String(process.env.API_KEY || '').trim();
  if (fromEnv) return { key: fromEnv, source: 'env' };
  const file = path.resolve(process.env.API_KEY_FILE || path.join(ROOT, 'data', 'api_key'));
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved) return { key: saved, source: file };
  } catch (error) {
    /* 不存在则生成 */
  }
  const key = `sk-${crypto.randomBytes(24).toString('hex')}`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
    return { key, source: `${file} (generated)` };
  } catch (error) {
    return { key, source: 'memory' };
  }
}

function resolveCroxy(values = {}) {
  const host = process.env.CROXY_HOST;
  const port = process.env.CROXY_PORT;
  const apiUrl =
    getPath(values, 'croxy.apiUrl') ||
    process.env.CROXY_API_URL ||
    'https://www.croxy.network/api/config';
  const fronts = getPath(values, 'croxy.fronts') || process.env.CROXY_WEB_FRONTS || '';
  const ips = getPath(values, 'croxy.ips') || process.env.CROXY_WEB_IPS || '';
  const locale = getPath(values, 'croxy.locale') || process.env.CROXY_WEB_LOCALE || '';
  if (host && port) {
    const server = {
      host,
      port: Number(port),
      secure: process.env.CROXY_SECURE !== '0',
      username: process.env.CROXY_USER || null,
      password: process.env.CROXY_PASS || null,
      sni: process.env.CROXY_SNI || null,
    };
    return {
      servers: [server],
      configProxy: process.env.CROXY_CONFIG_PROXY || null,
      apiUrl,
      fronts,
      ips,
      locale,
    };
  }
  const configProxy =
    process.env.CROXY_CONFIG_PROXY || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || null;
  return { configProxy, apiUrl, fronts, ips, locale };
}

/* ------------------------------ 运行时状态 ------------------------------ */

const envSnapshot = {};
for (const spec of SETTINGS) {
  let raw;
  let source = 'default';
  if (process.env[spec.env] !== undefined && process.env[spec.env] !== '') {
    raw = process.env[spec.env];
    source = spec.env;
  } else {
    for (const legacy of spec.legacyEnv || []) {
      if (process.env[legacy] !== undefined && process.env[legacy] !== '') {
        raw = process.env[legacy];
        source = legacy;
        break;
      }
    }
  }
  const value = coerce(spec, raw);
  let resolved = value;
  // MAX_CONCURRENCY 老默认是 2，未显式设置时采用新默认（8），显式设置则沿用。
  envSnapshot[spec.key] = { value: resolved, raw, source };
}

/** 数据库 setting 表覆盖值（key -> string），由启动流程注入。 */
let dbOverrides = new Map();
/** 运行时手工覆盖（后台 PATCH，内存级，DB 里也会持久化）。 */
const runtimeOverrides = new Map();
let cached = null;

function computeValue(spec) {
  let raw;
  let source = 'default';
  const env = envSnapshot[spec.key];
  if (env && env.raw !== undefined) {
    raw = env.raw;
    source = env.source;
  }
  if (dbOverrides.has(spec.key)) {
    raw = dbOverrides.get(spec.key);
    source = 'db';
  }
  if (runtimeOverrides.has(spec.key)) {
    raw = runtimeOverrides.get(spec.key);
    source = 'runtime';
  }
  return { value: coerce(spec, raw), source, raw };
}

function buildSnapshot() {
  const values = {};
  const sources = {};
  for (const spec of SETTINGS) {
    const resolved = computeValue(spec);
    setPath(values, spec.key, resolved.value);
    sources[spec.key] = resolved.source;
  }

  const cfg = {
    env: process.env.NODE_ENV || 'development',
    production: process.env.NODE_ENV === 'production',
    root: ROOT,
    appDir: APP_DIR,

    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || 8899),
    dataDir: path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data')),
    outputDir: path.resolve(process.env.OUTPUT_DIR || path.join(APP_DIR, 'output')),
    adminDistDir: path.resolve(process.env.ADMIN_DIST_DIR || path.join(ROOT, 'admin', 'dist')),
    dbFile: path.resolve(process.env.DB_FILE || path.join(ROOT, 'data', 'duckai.db')),

    // 这些字段一律从 SETTINGS 派生（可在后台改，env 只作为默认值来源）
    publicBaseUrl: getPath(values, 'api.publicBaseUrl') || '',
    corsOrigin: getPath(values, 'api.corsOrigin') || '*',
    defaultModel: getPath(values, 'upstream.defaultModel') || 'gpt-6-luna',
    captchaSolver: getPath(values, 'captcha.solverUrl') || 'http://127.0.0.1:9977/topk',
    captchaProbeUrl: process.env.CAPTCHA_PROBE_URL || '',

    debug: boolEnv('DUCKAI_DEBUG', false),
    systemAsUser: getPath(values, 'upstream.systemAsUser') === true,
    includeBase64Default: getPath(values, 'image.includeBase64') !== false,
    workers: Math.max(0, Number(process.env.WORKERS || 0)),
    trustProxy: getPath(values, 'api.trustProxy') !== false,
    verifyUpstream: process.env.VERIFY_UPSTREAM !== '0',

    croxy: resolveCroxy(values),
    webProxy: getPath(values, 'croxy.enabled') !== false,
    webPrewarm: getPath(values, 'croxy.prewarm') !== false,
    socksNodes: getPath(values, 'socks.nodes') || '',
    socksEnabled: getPath(values, 'socks.enabled') !== false,
    streamMaxBufferBytes: Number(getPath(values, 'stream.maxBufferBytes')) || 4194304,
    imagePublicUrls: getPath(values, 'image.publicUrls') !== false,
    imageRetentionDays: Number(getPath(values, 'image.retentionDays')) || 0,
    imageRetentionMaxFiles: Number(getPath(values, 'image.retentionMaxFiles')) || 0,
    shutdownDrainMs: Number(getPath(values, 'shutdown.drainMs')) || 30000,
    shutdownLbGraceMs: Number(getPath(values, 'shutdown.lbGraceMs')) || 0,

    // cookie Secure：显式配置优先；未配置时生产环境默认开启
    cookieSecure:
      (sources['api.adminCookieSecure'] || 'default') !== 'default'
        ? getPath(values, 'api.adminCookieSecure') === true
        : process.env.NODE_ENV === 'production',

    values,
    sources,
  };

  // 便捷：把常用的可调参数摊平到 cfg 上（模块里读 cfg.queue.maxGlobal 即可）
  for (const spec of SETTINGS) {
    const parts = splitKey(spec.key);
    if (parts.length === 2) {
      if (!cfg[parts[0]] || typeof cfg[parts[0]] !== 'object') cfg[parts[0]] = {};
      cfg[parts[0]][parts[1]] = getPath(values, spec.key);
    }
  }
  cfg.breaker.errorRate = Math.min(1, Math.max(0.01, Number(getPath(values, 'breaker.errorRate')) || 0.5));
  cfg.settings = values;
  cfg.settingSources = sources;
  return cfg;
}

const listeners = new Set();

function invalidate() {
  cached = null;
  const snapshot = get();
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch (error) {
      // 订阅者异常不应影响配置更新
    }
  }
  return snapshot;
}

function get() {
  if (!cached) cached = buildSnapshot();
  return cached;
}

function value(key) {
  return getPath(get(), key);
}

function describe() {
  const snapshot = get();
  return SETTINGS.map((spec) => ({
    key: spec.key,
    group: groupOf(spec.key),
    type: spec.type,
    values: spec.values,
    value: getPath(snapshot.values, spec.key),
    default: spec.default,
    min: spec.min,
    max: spec.max,
    unit: spec.unit,
    label: spec.label,
    danger: !!spec.danger,
    restart: !!spec.restart,
    live: spec.live || '即时生效',
    hint: spec.hint || null,
    env: spec.env,
    source: snapshot.sources[spec.key],
  }));
}

/** 后台配置页用：分组 + 每组的项数。 */
function groups() {
  const counts = new Map();
  for (const spec of SETTINGS) {
    const id = groupOf(spec.key);
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return GROUPS.filter((group) => counts.has(group.id)).map((group) => ({
    ...group,
    count: counts.get(group.id),
  }));
}

function set(key, raw, options = {}) {
  const spec = SETTING_BY_KEY.get(key);
  if (!spec) return { ok: false, error: `unknown setting: ${key}` };
  const next = coerce(spec, raw);
  if (spec.type === 'int') {
    const numeric = Number(String(raw).trim());
    if (!Number.isFinite(numeric)) return { ok: false, error: `${spec.label} 需要整数` };
    if (spec.min !== undefined && numeric < spec.min) {
      return { ok: false, error: `${spec.label} 不能小于 ${spec.min}` };
    }
    if (spec.max !== undefined && numeric > spec.max) {
      return { ok: false, error: `${spec.label} 不能大于 ${spec.max}` };
    }
  }
  if (spec.type === 'enum' && !(spec.values || []).includes(String(raw))) {
    return { ok: false, error: `${spec.label} 只能是 ${(spec.values || []).join(' / ')}` };
  }
  runtimeOverrides.set(key, next);
  if (!options.silent) invalidate();
  return { ok: true, value: next, spec: describe().find((item) => item.key === key) };
}

function reset(key) {
  if (!SETTING_BY_KEY.has(key)) return { ok: false, error: `unknown setting: ${key}` };
  runtimeOverrides.delete(key);
  dbOverrides.delete(key);
  invalidate();
  return { ok: true };
}

/** 批量重置：key 省略时重置全部非危险项（危险项需要显式点名）。 */
function resetMany(keys) {
  const list = Array.isArray(keys) && keys.length
    ? keys
    : SETTINGS.filter((spec) => !spec.danger).map((spec) => spec.key);
  const reset = [];
  const errors = [];
  for (const key of list) {
    const spec = SETTING_BY_KEY.get(key);
    if (!spec) {
      errors.push({ key, message: '未知配置项' });
      continue;
    }
    runtimeOverrides.delete(key);
    dbOverrides.delete(key);
    reset.push(key);
  }
  invalidate();
  return { reset, errors };
}

function loadDbOverrides(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (row && row.key && SETTING_BY_KEY.has(row.key)) map.set(row.key, row.value);
  }
  dbOverrides = map;
  invalidate();
}

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function init(options = {}) {
  const envFile = options.envFile || process.env.PROXY_ENV_FILE || path.join(ROOT, '.env');
  const loaded = loadEnvFile(envFile);
  // .env 读取后重新计算一遍环境默认值
  for (const spec of SETTINGS) {
    if (envSnapshot[spec.key] && envSnapshot[spec.key].raw !== undefined) continue;
    let raw;
    let source = 'default';
    if (process.env[spec.env] !== undefined && process.env[spec.env] !== '') {
      raw = process.env[spec.env];
      source = spec.env;
    } else {
      for (const legacy of spec.legacyEnv || []) {
        if (process.env[legacy] !== undefined && process.env[legacy] !== '') {
          raw = process.env[legacy];
          source = legacy;
          break;
        }
      }
    }
    envSnapshot[spec.key] = { value: coerce(spec, raw), raw, source };
  }
  invalidate();
  return { loaded, envFile, config: get() };
}

module.exports = {
  init,
  groups,
  resetMany,
  loadEnvFile,
  get,
  value,
  set,
  reset,
  describe,
  onChange,
  loadDbOverrides,
  resolveLegacyApiKey,
  resolveCroxy,
  SETTINGS,
  SETTING_BY_KEY,
  // 兼容旧 server.js 的导出
  loadEnvFile_: loadEnvFile,
};
