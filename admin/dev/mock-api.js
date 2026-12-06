#!/usr/bin/env node
'use strict';

/**
 * 仅开发期使用的 mock 管理后台 API（不参与任何前端打包产物）。
 *
 * 严格按 docs/CONTRACTS.md §5 的路径与字段造数据，用于没有后端时验证 UI。
 * 语法：node dev/mock-api.js [--port 8788]
 *
 * 开发辅助端点（生产后端不存在）：
 *   POST /admin/api/dev/state  {needsSetup?:bool, authed?:bool}  切换引导页/已登录态
 *   GET  /admin/api/dev/state                                    读取当前状态
 *   POST /admin/api/dev/reset                                    重置为默认数据
 */

const http = require('node:http');
const crypto = require('node:crypto');

const portArgIndex = process.argv.indexOf('--port');
const PORT = Number(
  process.env.MOCK_PORT || (portArgIndex > -1 ? process.argv[portArgIndex + 1] : 8788),
);

const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.now();

const jsonHeaders = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function json(res, status, body, extra = {}) {
  res.writeHead(status, { ...jsonHeaders, ...extra });
  res.end(JSON.stringify(body));
}

function err(res, status, message, code, extra = {}) {
  json(res, status, { error: { message, code }, ...extra });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy();
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
  });
}

/* ------------------------------ 造数据 ------------------------------ */

const MODELS = ['duck-image-v2', 'flux-1.1-pro', 'dall-e-3'];

const PROMPTS = [
  '黄昏下的海边灯塔，长曝光，海浪拉成丝绢，冷调青绿与暖橙对比',
  '一只戴着宇航员头盔的柯基漂浮在星云中，赛博朋克光照，超高细节',
  '雨夜霓虹东京街头，湿滑路面倒影，35mm 胶片颗粒',
  '极简主义建筑摄影，清水混凝土，正午硬光，几何切割',
  '水墨风格的雪山与孤舟，留白，宣纸质感的纹理',
  '一只机械蝴蝶停在复古打字机上，黄铜与青绿色氧化层',
  '北欧森林木屋清晨，薄雾与丁达尔光，温暖杂木色调',
  '未来主义地铁站，流线型白色曲面，人群剪影，柔和渐变光',
  '法式甜品店的橱窗，马卡龙色系，柔和自然光，浅景深',
  '深海发光水母群，体积光，克制的青绿色荧光',
  '沙漠公路尽头的复古加油站，午后热浪扭曲，柯达胶片',
  '用青绿与奶油白构成的产品静物摄影，磨砂玻璃质感，硬阴影',
  '赛博农场里的机械鸭群，低饱和工业色，广角畸变',
  '雪山脚下的温泉，水汽弥漫，黄昏侧逆光',
  '抽象流体渐变背景，青绿到深蓝，细腻噪点',
  '咖啡馆角落的笔记本与咖啡，午后窗光，胶片质感',
  '漂浮在云海之上的玻璃图书馆，晨光穿透，超现实比例',
  '复古未来主义海报，几何图形与粗体排版，米色与青绿',
  '微距下的露珠与蕨类叶片，柔焦背景，冷调',
  '城市天际线剪影，日落后蓝调时刻，长曝光车流',
  '陶瓷工作室的手与拉坯机，暖灰环境光，纪实风格',
  '极光下的雪原与孤树，广角，星点清晰',
  '日式庭院枯山水，俯拍，苔藓与白沙纹理',
  '一只橘猫趴在窗台，午后光斑，浅景深，温暖色调',
  '浮世绘风格的巨浪与机械鸟，靛蓝与朱红',
  '工业厂房改造的共享办公空间，裸钢与绿植，广角',
  '玻璃瓶中的微型城市，移轴摄影，暖色灯光',
  '雪夜里的红色灯笼与石阶，竖构图，电影感',
  '数字艺术：青绿色数据流形成的鲸鱼，深空背景',
  '清晨集市的果蔬摊，色彩饱和，抓拍感，35mm',
  '沙丘纹理与风的痕迹，极简构图，侧光',
  '雪山之上的天文台圆顶，银河，长曝光',
];

const SIZES = [
  [1024, 1024],
  [1024, 1536],
  [1536, 1024],
  [832, 1216],
  [1216, 832],
  [768, 1024],
];

function seed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function makeKeys() {
  return [
    {
      id: 'k1',
      name: '生产环境 · 服务端',
      prefix: 'sk-duck-9f3c',
      created_at: NOW - 42 * DAY,
      last_used_at: NOW - 62_000,
      quota_daily: 5000,
      expires_at: null,
      disabled: true,
      request_count: 128_430,
      quota_used_today: 3120,
    },
    {
      id: 'k2',
      name: '生产环境 · 移动端',
      prefix: 'sk-duck-2b71',
      created_at: NOW - 28 * DAY,
      last_used_at: NOW - 14_000,
      quota_daily: 2000,
      expires_at: NOW + 21 * DAY,
      disabled: false,
      request_count: 54_112,
      quota_used_today: 1886,
    },
    {
      id: 'k3',
      name: '内部压测',
      prefix: 'sk-duck-4d08',
      created_at: NOW - 11 * DAY,
      last_used_at: NOW - 3 * HOUR,
      quota_daily: null,
      expires_at: NOW + 60 * DAY,
      disabled: false,
      request_count: 21_908,
      quota_used_today: 233,
    },
    {
      id: 'k4',
      name: '合作方 · 试用',
      prefix: 'sk-duck-7aa5',
      created_at: NOW - 4 * DAY,
      last_used_at: null,
      quota_daily: 200,
      expires_at: NOW - DAY,
      disabled: false,
      request_count: 0,
      quota_used_today: 0,
    },
  ];
}

function makeImages() {
  return Array.from({ length: 36 }).map((_, i) => {
    const [width, height] = SIZES[i % SIZES.length];
    return {
      id: `img-${String(i + 1).padStart(3, '0')}`,
      file: `duckai-${NOW - i * 5 * HOUR}-${i}.png`,
      prompt: PROMPTS[i % PROMPTS.length],
      model: MODELS[i % MODELS.length],
      width,
      height,
      key_id: ['k1', 'k2', 'k3'][i % 3],
      proxy_id: ['p1', 'p2', 'p3', 'p4'][i % 4],
      created_at: NOW - i * 3 * HOUR - 600_000,
    };
  });
}

function makeProxies() {
  const base = [
    ['p1', 'HK-01 · 香港', '10.24.8.11', 1080, 'enabled', true, 82, 12, 0],
    ['p2', 'SG-02 · 新加坡', '10.24.8.12', 1080, 'enabled', true, 121, 9, 0],
    ['p3', 'JP-03 · 东京', '10.24.8.13', 1080, 'enabled', true, 96, 15, 0],
    ['p4', 'US-04 · 洛杉矶', '10.24.8.14', 1080, 'enabled', false, null, 0, 1],
    ['p5', 'DE-05 · 法兰克福', '10.24.8.15', 1080, 'disabled', false, null, 0, 0],
    ['p6', 'TW-06 · 台北', '10.24.8.16', 1080, 'enabled', true, 143, 7, 0],
  ];
  return base.map(([id, label, host, port, mode, ok, latency, errors, unchecked], i) => {
    const jitter = Array.from({ length: 12 }).map((_, n) => {
      if (latency == null) return null;
      return Math.round(latency + Math.sin(n * 1.7 + i) * 14 + (n === 9 ? 26 : 0));
    }).filter((v) => v != null);
    return {
      id,
      label,
      host,
      port,
      type: 'socks5',
      username: i % 2 === 0 ? 'duck' : null,
      weight: [50, 30, 40, 20, 10, 25][i],
      enabled: mode === 'enabled',
      health: {
        ok: Boolean(ok),
        latency_ms: latency,
        checked_at: unchecked ? null : NOW - (i + 1) * 47_000,
        error: ok ? null : unchecked ? null : 'SOCKS5 连接超时（connect ETIMEDOUT）',
        history: jitter,
      },
      stats: {
        requests: [48_210, 31_402, 27_881, 9_320, 0, 12_033][i],
        successRate: ok ? 0.994 - i * 0.002 : 0,
        avgLatencyMs: latency ?? 0,
        todayBytes: [812_000_000, 486_000_000, 391_000_000, 44_000_000, 0, 102_000_000][i],
      },
    };
  });
}

function makeLogs() {
  const templates = [
    ['info', 'request completed', { lane: 'chat', status: 200, ms: 1820, keyId: 'k2' }],
    ['info', 'queue wait observed', { lane: 'chat', queueMs: 42, depth: 7 }],
    ['warn', 'upstream retry', { lane: 'image', attempt: 2, code: 'ERR_CAPTCHA_TIMEOUT' }],
    ['error', 'upstream request failed', { lane: 'chat', status: 502, code: 'ERR_UPSTREAM', ms: 12140 }],
    ['info', 'image persisted', { id: 'img-036', model: 'flux-1.1-pro', bytes: 2_118_332 }],
    ['debug', 'session pool acquired', { pool: 'web', session: 's-17', waitMs: 12 }],
    ['info', 'proxy health check', { proxy: 'HK-01', latencyMs: 82, ok: true }],
    ['warn', 'slow client detected', { lane: 'chat', writeStallMs: 12_800, action: 'abort' }],
    ['info', 'config changed', { key: 'queue.maxGlobal', from: 160, to: 200 }],
    ['error', 'db write batch failed', { retries: 2, code: 'SQLITE_BUSY' }],
    ['info', 'auth accepted', { keyId: 'k2', ip: '203.0.113.24' }],
    ['debug', 'breaker half-open probe', { upstream: 'duckai-web-a', ok: false }],
    ['warn', 'quota near limit', { keyId: 'k2', used: 1886, limit: 2000 }],
    ['info', 'shutdown drain started', { inflight: 4, graceMs: 30000 }],
  ];
  const out = [];
  for (let i = 0; i < 140; i++) {
    const [level, msg, fields] = templates[i % templates.length];
    out.push({
      ts: NOW - (140 - i) * 4000 - (i % 7) * 130,
      level,
      msg,
      fields,
    });
  }
  return out.sort((a, b) => a.ts - b.ts);
}

function makeRequests() {
  const codes = [
    [200, null],
    [200, null],
    [200, null],
    [200, null],
    [200, null],
    [429, 'ERR_QUEUE_TIMEOUT'],
    [502, 'ERR_UPSTREAM'],
    [451, 'ERR_UPSTREAM_POLICY'],
  ];
  const keyNames = { k1: '生产环境 · 服务端', k2: '生产环境 · 移动端', k3: '内部压测' };
  return Array.from({ length: 240 }).map((_, i) => {
    const kind = i % 6 === 0 ? 'image' : 'chat';
    const [status, error_code] = codes[i % codes.length];
    const queue = Math.round(6 + seed(`q${i}`) * 180 + (status === 429 ? 260 : 0));
    const upstream = Math.round(430 + seed(`u${i}`) * 3800 + (kind === 'image' ? 2600 : 0));
    const keyId = ['k1', 'k2', 'k3'][i % 3];
    return {
      id: `req-${String(i + 1).padStart(4, '0')}`,
      ts: NOW - i * 21_000 - (i % 5) * 300,
      kind,
      path: kind === 'image' ? '/v1/images/generations' : '/v1/chat/completions',
      status,
      queue_ms: queue,
      upstream_ms: upstream,
      total_ms: queue + upstream + 12,
      key_id: keyId,
      key_name: keyNames[keyId],
      proxy_id: ['p1', 'p2', 'p3'][i % 3],
      error_code,
    };
  });
}

const SETTING_GROUPS = [
  { id: 'queue', label: '队列与并发', desc: '排队上限、单 key 并发与跨 key 轮转的相关阈值。' },
  { id: 'chat', label: '对话并发', desc: '与图片独立配额的对话链路并发控制。' },
  { id: 'image', label: '图片并发', desc: '图片生成链路独立配额，避免拖慢对话请求。' },
  { id: 'timeouts', label: '超时矩阵', desc: '排队、连接、首字节、空闲、总时长各自独立超时。' },
  { id: 'pool', label: '上游池', desc: '网页会话池规模与自动补充策略。' },
  { id: 'breaker', label: '熔断与重试', desc: '连续失败摘除、半开恢复与整体熔断阈值。' },
  { id: 'proxy', label: '代理与分流', desc: 'SOCKS5 节点选择策略与健康检查频率。' },
  { id: 'log', label: '日志与观测', desc: '日志级别、慢请求阈值与指标采样。' },
  { id: 'admin', label: '后台与安全', desc: '后台会话、登录限流与安全阈值。' },
];

function groupOfKey(key) {
  const prefix = key.includes('.') ? key.split('.')[0] : 'other';
  return prefix === 'metrics' ? 'log' : prefix;
}

function makeSettings() {
  const base = [
    ['queue.maxGlobal', 'int', 200, 1, 5000, '个请求', '全局排队上限', false, false, 'QUEUE_MAX_GLOBAL'],
    ['queue.maxPerKey', 'int', 16, 1, 256, '个请求', '单密钥排队上限', false, false, 'QUEUE_MAX_PER_KEY'],
    ['queue.waitTimeoutMs', 'int', 30_000, 1000, 120_000, '毫秒', '排队超时', false, false, 'QUEUE_WAIT_TIMEOUT_MS'],
    ['chat.maxConcurrency', 'int', 64, 1, 512, '并发', '对话并发上限', false, false, 'CHAT_MAX_CONCURRENCY'],
    ['image.maxConcurrency', 'int', 16, 1, 128, '并发', '图片并发上限', false, false, 'IMAGE_MAX_CONCURRENCY'],
    ['timeouts.connectMs', 'int', 10_000, 1000, 60_000, '毫秒', '连接超时', false, false, 'UPSTREAM_CONNECT_TIMEOUT_MS'],
    ['timeouts.firstByteMs', 'int', 60_000, 5000, 300_000, '毫秒', '首字节超时', false, false, 'UPSTREAM_FIRST_BYTE_TIMEOUT_MS'],
    ['timeouts.idleMs', 'int', 60_000, 5000, 300_000, '毫秒', '流式空闲超时', false, false, 'UPSTREAM_IDLE_TIMEOUT_MS'],
    ['timeouts.totalChatMs', 'int', 300_000, 30_000, 900_000, '毫秒', '对话总时长上限', false, false, 'CHAT_TOTAL_TIMEOUT_MS'],
    ['timeouts.totalImageMs', 'int', 600_000, 60_000, 1_800_000, '毫秒', '图片总时长上限', false, false, 'IMAGE_TOTAL_TIMEOUT_MS'],
    ['pool.size', 'int', 8, 1, 64, '个会话', '网页会话池大小', false, true, 'CROXY_WEB_SIZE'],
    ['pool.spare', 'int', 2, 0, 32, '个会话', '备用会话数', false, true, 'CROXY_WEB_SPARE'],
    ['breaker.errorRate', 'int', 50, 1, 100, '%', '熔断错误率阈值', true, false, 'BREAKER_ERROR_RATE'],
    ['breaker.windowMs', 'int', 30_000, 5000, 120_000, '毫秒', '熔断统计窗口', true, false, 'BREAKER_WINDOW_MS'],
    ['breaker.cooldownMs', 'int', 60_000, 10_000, 600_000, '毫秒', '熔断冷却时间', false, false, 'BREAKER_COOLDOWN_MS'],
    ['proxy.strategy', 'enum', 'weighted', null, null, null, '分流策略', false, false, 'PROXY_STRATEGY'],
    ['proxy.healthIntervalMs', 'int', 60_000, 10_000, 600_000, '毫秒', '健康检查间隔', false, false, 'PROXY_HEALTH_INTERVAL_MS'],
    ['admin.sessionTtlDays', 'int', 7, 1, 30, '天', '后台会话有效期', false, true, 'ADMIN_SESSION_TTL_DAYS'],
    ['admin.loginMaxAttempts', 'int', 5, 1, 20, '次', '登录失败上限', false, false, 'ADMIN_LOGIN_MAX_ATTEMPTS'],
    ['log.level', 'enum', 'info', null, null, null, '日志级别', false, false, 'LOG_LEVEL'],
    ['metrics.slowRequestMs', 'int', 10_000, 1000, 120_000, '毫秒', '慢请求阈值', false, false, 'SLOW_REQUEST_MS'],
  ];

  return base.map(([key, type, value, min, max, unit, label, danger, restart, env], i) => {
    const item = {
      key,
      type,
      value,
      default: value,
      min: min ?? undefined,
      max: max ?? undefined,
      unit: unit ?? undefined,
      label,
      danger,
      restart,
      live: restart ? '重启生效' : '即时生效',
      env,
      source: i === 0 || i === 10 ? 'env' : 'default',
    };
    item.group = groupOfKey(key);
    if (key === 'proxy.strategy') item.values = ['weighted', 'leastconn','random'];
    if (key === 'log.level') item.values = ['debug', 'info', 'warn', 'error'];
    if (key === 'queue.maxGlobal') item.value = 200;
    if (key === 'queue.maxPerKey') item.value = 16;
    return item;
  });
}

const state = {
  needsSetup: false,
  forceAuthed: false,
  forceLoggedOut: false,
  version: '0.1.0-mock',
  admin: { username: 'admin', created_at: NOW - 30 * DAY },
  keys: makeKeys(),
  images: makeImages(),
  proxies: makeProxies(),
  logs: makeLogs(),
  requests: makeRequests(),
  settings: makeSettings(),
  attempts: 0,
  cooldownUntil: 0,
};

function resetState() {
  state.needsSetup = false;
  state.forceAuthed = false;
  state.forceLoggedOut = false;
  state.admin = { username: 'admin', created_at: NOW - 30 * DAY };
  state.keys = makeKeys();
  state.images = makeImages();
  state.proxies = makeProxies();
  state.logs = makeLogs();
  state.requests = makeRequests();
  state.settings = makeSettings();
  state.attempts = 0;
  state.cooldownUntil = 0;
}

function isAuthed(req) {
  if (state.forceLoggedOut) return false;
  if (state.forceAuthed) return true;
  return /(?:^|;\s*)ds_admin=[^;]+/.test(req.headers.cookie || '');
}

function seriesFor(window) {
  const config = {
    '1h': { buckets: 12, step: 5 * 60_000, base: 260 },
    '24h': { buckets: 24, step: HOUR, base: 760 },
    '7d': { buckets: 28, step: 6 * HOUR, base: 2100 },
    '30d': { buckets: 30, step: DAY, base: 6400 },
  }[window] || { buckets: 24, step: HOUR, base: 760 };

  const start = NOW - config.buckets * config.step;
  const points = Array.from({ length: config.buckets }).map((_, i) => {
    const wave = 0.72 + 0.28 * Math.sin((i / config.buckets) * Math.PI * 2 - 1.2);
    const noise = 0.9 + 0.2 * seed(`${window}-${i}`);
    const requests = Math.round(config.base * wave * noise);
    const errors = Math.round(requests * (0.003 + seed(`e${window}-${i}`) * 0.012));
    return {
      t: start + i * config.step,
      requests,
      errors,
      latencyP95: Math.round(2200 + wave * 1400 + seed(`l${window}-${i}`) * 700),
    };
  });

  return { start, points, step: config.step, buckets: config.buckets };
}

function statsFor(window) {
  const { points, start } = seriesFor(window);
  const requests = points.reduce((s, p) => s + p.requests, 0);
  const errors = points.reduce((s, p) => s + p.errors, 0);
  const avgLatency = points.reduce((s, p) => s + p.latencyP95, 0) / Math.max(1, points.length);
  const chatCount = Math.round(requests * 0.84);
  const imageCount = requests - chatCount;

  return {
    window,
    requests,
    successRate: Number((1 - errors / Math.max(1, requests)).toFixed(4)),
    p50Ms: Math.round(avgLatency * 0.31),
    p95Ms: Math.round(avgLatency),
    chatCount,
    imageCount,
    tokensEst: { value: Math.round(requests * 2380), estimated: true },
    queueP95Ms: 128,
    inflight: 18,
    queueDepth: 46,
    queueMax: state.settings.find((s) => s.key === 'queue.maxGlobal')?.value ?? 200,
    lanes: {
      chat: { active: 14, waiting: 6, max: state.settings.find((s) => s.key === 'chat.maxConcurrency')?.value ?? 64 },
      image: { active: 4, waiting: 2, max: state.settings.find((s) => s.key === 'image.maxConcurrency')?.value ?? 16 },
    },
    upstreams: [
      { id: 'duckai-web-a', name: 'duckai-web-a', requests: Math.round(requests * 0.58), successRate: 0.9952 },
      { id: 'duckai-web-b', name: 'duckai-web-b', requests: Math.round(requests * 0.28), successRate: 0.9981 },
      { id: 'duckai-web-c', name: 'duckai-web-c', requests: Math.round(requests * 0.14), successRate: 0.9724 },
    ],
    series: points,
    _start: start,
  };
}

/* ------------------------------ 图片 SVG ------------------------------ */

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function hslToHex(h, s, l) {
  const sat = s / 100;
  const light = l / 100;
  const k = (n) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (v) => Math.round(255 * v).toString(16).padStart(2, '0');
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`;
}

function imageSvg(img) {
  const energy = seed(img.id);
  const hue = Math.round(energy * 360);
  const w = img.width;
  const h = img.height;
  const c0 = hslToHex(hue, 34, 26);
  const c1 = hslToHex((hue + 30) % 360, 38, 12);
  const c2 = hslToHex((hue + 300) % 360, 30, 7);
  const disc = hslToHex((hue + 24) % 360, 42, 38);
  const disc2 = hslToHex((hue + 210) % 360, 38, 30);
  const lines = [];
  const chunk = 16;
  for (let i = 0; i < 2; i++) {
    const part = img.prompt.slice(i * chunk, (i + 1) * chunk);
    if (part) lines.push(part);
  }
  const fontSize = Math.round(w * 0.028);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${c0}"/>
      <stop offset="55%" stop-color="${c1}"/>
      <stop offset="100%" stop-color="${c2}"/>
    </linearGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#g)"/>
  <g stroke="#ffffff" stroke-opacity="0.05" stroke-width="1">
    ${Array.from({ length: 5 }).map((_, i) => `<line x1="0" y1="${(h / 5) * i}" x2="${w}" y2="${(h / 5) * i}"/>`).join('')}
    ${Array.from({ length: 5 }).map((_, i) => `<line x1="${(w / 5) * i}" y1="0" x2="${(w / 5) * i}" y2="${h}"/>`).join('')}
  </g>
  <circle cx="${Math.round(w * (0.3 + energy * 0.4))}" cy="${Math.round(h * 0.4)}" r="${Math.round(Math.min(w, h) * 0.24)}" fill="${disc}"/>
  <circle cx="${Math.round(w * 0.74)}" cy="${Math.round(h * 0.68)}" r="${Math.round(Math.min(w, h) * 0.15)}" fill="${disc2}"/>
  <text x="${Math.round(w * 0.05)}" y="${Math.round(h * 0.09)}" fill="#E8EEF4" fill-opacity="0.72" font-family="ui-monospace, monospace" font-size="${Math.round(fontSize * 0.72)}">${escapeXml(img.model)}</text>
  <text x="${Math.round(w * 0.05)}" y="${Math.round(h * 0.84)}" fill="#FFFFFF" fill-opacity="0.9" font-family="PingFang SC, sans-serif" font-size="${fontSize}">${lines.map((l, i) => `<tspan x="${Math.round(w * 0.05)}" dy="${i === 0 ? 0 : fontSize * 1.5}">${escapeXml(l)}</tspan>`).join('')}</text>
  <text x="${Math.round(w * 0.05)}" y="${Math.round(h * 0.94)}" fill="#FFFFFF" fill-opacity="0.4" font-family="ui-monospace, monospace" font-size="${Math.round(fontSize * 0.66)}">mock · ${img.width}×${img.height}</text>
</svg>`;
}

/* ------------------------------ 路由 ------------------------------ */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method || 'GET';

  // 开发辅助端点
  if (path === '/admin/api/dev/state' && method === 'POST') {
    const body = await readBody(req);
    if (typeof body.needsSetup === 'boolean') state.needsSetup = body.needsSetup;
    if (typeof body.authed === 'boolean') {
      state.forceAuthed = body.authed;
      state.forceLoggedOut = body.authed === false;
    }
    return json(res, 200, { ok: true, needsSetup: state.needsSetup, authed: state.forceAuthed });
  }
  if (path === '/admin/api/dev/state' && method === 'GET') {
    return json(res, 200, { needsSetup: state.needsSetup, authed: isAuthed(req) });
  }
  if (path === '/admin/api/dev/reset' && method === 'POST') {
    resetState();
    return json(res, 200, { ok: true });
  }

  if (!path.startsWith('/admin/api')) {
    return err(res, 404, 'mock 仅提供 /admin/api/*', 'ERR_NOT_FOUND');
  }
  const apiPath = path.slice('/admin/api'.length) || '/';

  // 未鉴权（登录/初始化/dev 除外）
  const publicPaths = ['/bootstrap', '/login', '/setup'];
  if (!publicPaths.includes(apiPath) && !isAuthed(req)) {
    return err(res, 401, '未登录', 'ERR_UNAUTHORIZED');
  }

  if (apiPath === '/bootstrap') {
    return json(res, 200, {
      needsSetup: state.needsSetup,
      authed: isAuthed(req),
      version: state.version,
    });
  }

  if (apiPath === '/setup' && method === 'POST') {
    if (!state.needsSetup) return err(res, 403, '初始化已完成', 'ERR_SETUP_DONE');
    const body = await readBody(req);
    if (!body.username || !body.password) return err(res, 400, '用户名与密码不能为空', 'ERR_BAD_REQUEST');
    state.admin = { username: body.username, created_at: Date.now() };
    state.needsSetup = false;
    return json(res, 201, { ok: true });
  }

  if (apiPath === '/login' && method === 'POST') {
    if (Date.now() < state.cooldownUntil) {
      return err(res, 429, '尝试过于频繁', 'ERR_RATE_LIMITED', {
        retryAfter: Math.ceil((state.cooldownUntil - Date.now()) / 1000),
      });
    }
    const body = await readBody(req);
    const ok = body.username === 'admin' && body.password === 'Str0ng-Pass-123';
    if (!ok) {
      state.attempts += 1;
      if (state.attempts >= 5) {
        state.cooldownUntil = Date.now() + 30_000;
        state.attempts = 0;
        return err(res, 429, '登录失败次数过多，请稍后再试', 'ERR_RATE_LIMITED', { retryAfter: 30 });
      }
      return err(res, 401, '用户名或密码错误', 'ERR_UNAUTHORIZED', {
        attemptsLeft: 5 - state.attempts,
      });
    }
    state.attempts = 0;
    return json(
      res,
      200,
      { username: state.admin.username },
      { 'set-cookie': 'ds_admin=mock-session; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=604800' },
    );
  }

  if (apiPath === '/logout' && method === 'POST') {
    return json(res, 200, { ok: true }, { 'set-cookie': 'ds_admin=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0' });
  }

  if (apiPath === '/me' && method === 'GET') {
    return json(res, 200, state.admin);
  }

  if (apiPath === '/password' && method === 'POST') {
    const body = await readBody(req);
    if (!body.current || !body.password) return err(res, 400, '参数不完整', 'ERR_BAD_REQUEST');
    if (body.current !== 'Str0ng-Pass-123') return err(res, 400, '当前密码不正确', 'ERR_BAD_REQUEST');
    return json(res, 200, { ok: true });
  }

  /* ------------------------------ keys ------------------------------ */
  if (apiPath === '/keys' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const items = q
      ? state.keys.filter((k) => k.name.toLowerCase().includes(q) || k.prefix.toLowerCase().includes(q))
      : state.keys;
    return json(res, 200, { items });
  }

  if (apiPath === '/keys' && method === 'POST') {
    const body = await readBody(req);
    if (!body.name) return err(res, 400, '名称不能为空', 'ERR_BAD_REQUEST');
    const id = `k${Date.now().toString(36)}`;
    const random = crypto.randomBytes(4).toString('hex');
    const item = {
      id,
      name: body.name,
      prefix: `sk-duck-${random.slice(0, 4)}`,
      created_at: Date.now(),
      last_used_at: null,
      quota_daily: body.quota_daily ?? null,
      expires_at: body.expires_at ?? null,
      disabled: false,
      request_count: 0,
      quota_used_today: 0,
    };
    state.keys.unshift(item);
    return json(res, 201, { item, key: `sk-duck-${random}-${crypto.randomBytes(12).toString('hex')}` });
  }

  /* ------------------------------ 内置兼容密钥 ------------------------------ */
  if (apiPath === '/keys/legacy' && method === 'GET') {
    return json(res, 200, {
      present: true,
      source: 'file',
      preview: 'sk-legac…c9f2',
      note: '内置兼容密钥，用于迁移旧调用方；建议迁移完成后停用。',
    });
  }

  if (apiPath === '/keys/legacy/reveal' && method === 'POST') {
    state.logs.push({
      ts: Date.now(),
      level: 'warn',
      msg: 'legacy key revealed via admin',
      fields: { by: 'admin', ip: '127.0.0.1' },
    });
    return json(res, 200, { key: 'sk-legacy-mock-3f9c1d2a7b4e6f8a0c5d9e2f1b7a4c6d' });
  }

  const keyMatch = apiPath.match(/^\/keys\/([^/]+)(\/reset-quota)?$/);
  if (keyMatch) {
    const key = state.keys.find((k) => k.id === decodeURIComponent(keyMatch[1]));
    if (!key) return err(res, 404, '密钥不存在', 'ERR_NOT_FOUND');
    if (keyMatch[2] && method === 'POST') {
      key.quota_used_today = 0;
      return json(res, 200, { item: key });
    }
    if (method === 'PATCH') {
      const body = await readBody(req);
      for (const field of ['name', 'disabled', 'quota_daily', 'expires_at']) {
        if (body[field] !== undefined) key[field] = body[field];
      }
      return json(res, 200, { item: key });
    }
    if (method === 'DELETE') {
      state.keys = state.keys.filter((k) => k.id !== key.id);
      return json(res, 200, { ok: true });
    }
  }

  /* ------------------------------ stats / requests ------------------------------ */
  if (apiPath === '/stats' && method === 'GET') {
    const window = url.searchParams.get('window') || '24h';
    const data = statsFor(window);
    delete data._start;
    return json(res, 200, data);
  }

  if (apiPath === '/requests' && method === 'GET') {
    const limit = Math.min(500, Number(url.searchParams.get('limit') || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    const status = url.searchParams.get('status');
    let items = state.requests;
    if (status) items = items.filter((r) => String(r.status).startsWith(status));
    return json(res, 200, { items: items.slice(offset, offset + limit), total: items.length });
  }

  /* ------------------------------ images ------------------------------ */
  if (apiPath === '/images' && method === 'GET') {
    const limit = Math.min(200, Number(url.searchParams.get('limit') || 50));
    const offset = Math.max(0, Number(url.searchParams.get('offset') || 0));
    const keyId = url.searchParams.get('key_id');
    const model = url.searchParams.get('model');
    const from = Number(url.searchParams.get('from') || 0);
    const to = Number(url.searchParams.get('to') || 0);
    let items = state.images;
    if (keyId) items = items.filter((i) => i.key_id === keyId);
    if (model) items = items.filter((i) => i.model === model);
    if (from) items = items.filter((i) => i.created_at >= from);
    if (to) items = items.filter((i) => i.created_at <= to);
    return json(res, 200, { items: items.slice(offset, offset + limit), total: items.length });
  }

  const rawMatch = apiPath.match(/^\/images\/([^/]+)\/raw$/);
  if (rawMatch && method === 'GET') {
    const img = state.images.find((i) => i.id === decodeURIComponent(rawMatch[1]));
    if (!img) return err(res, 404, '图片不存在', 'ERR_NOT_FOUND');
    const svg = imageSvg(img);
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': 'private, max-age=60',
      'content-length': Buffer.byteLength(svg),
    });
    return res.end(svg);
  }

  const imageMatch = apiPath.match(/^\/images\/([^/]+)$/);
  if (imageMatch && method === 'DELETE') {
    state.images = state.images.filter((i) => i.id !== decodeURIComponent(imageMatch[1]));
    return json(res, 200, { ok: true });
  }

  /* ------------------------------ proxies ------------------------------ */
  if (apiPath === '/proxies' && method === 'GET') {
    return json(res, 200, { items: state.proxies, mode: 'socks' });
  }

  if (apiPath === '/proxies' && method === 'POST') {
    const body = await readBody(req);
    if (!body.label || !body.host || !body.port) {
      return err(res, 400, '名称、主机与端口必填', 'ERR_BAD_REQUEST');
    }
    const item = {
      id: `p${Date.now().toString(36)}`,
      label: body.label,
      host: body.host,
      port: Number(body.port),
      type: body.type || 'socks5',
      username: body.username || null,
      weight: Number(body.weight) || 10,
      enabled: body.enabled !== false,
      health: { ok: false, latency_ms: null, checked_at: null, error: null, history: [] },
      stats: { requests: 0, successRate: 0, avgLatencyMs: 0, todayBytes: 0 },
    };
    state.proxies.push(item);
    return json(res, 201, { item });
  }

  if (apiPath === '/proxies/check-all' && method === 'POST') {
    state.proxies = state.proxies.map((p) => ({
      ...p,
      health: {
        ...p.health,
        checked_at: Date.now(),
        latency_ms: p.health.ok ? Math.round(60 + Math.random() * 120) : p.health.latency_ms,
      },
    }));
    return json(res, 200, { items: state.proxies });
  }

  const proxyMatch = apiPath.match(/^\/proxies\/([^/]+)(\/check)?$/);
  if (proxyMatch) {
    const proxy = state.proxies.find((p) => p.id === decodeURIComponent(proxyMatch[1]));
    if (!proxy) return err(res, 404, '节点不存在', 'ERR_NOT_FOUND');
    if (proxyMatch[2] && method === 'POST') {
      const ok = proxy.id !== 'p4';
      const latency = ok ? Math.round(60 + Math.random() * 140) : null;
      proxy.health = {
        ok,
        latency_ms: latency,
        checked_at: Date.now(),
        error: ok ? null : 'SOCKS5 连接超时（connect ETIMEDOUT）',
        history: [...(proxy.health.history || []), latency].filter((v) => v != null).slice(-24),
      };
      return json(res, 200, { item: proxy });
    }
    if (method === 'PATCH') {
      const body = await readBody(req);
      for (const field of ['label', 'host', 'port', 'type', 'username', 'weight', 'enabled']) {
        if (body[field] !== undefined) proxy[field] = body[field];
      }
      return json(res, 200, { item: proxy });
    }
    if (method === 'DELETE') {
      state.proxies = state.proxies.filter((p) => p.id !== proxy.id);
      return json(res, 200, { ok: true });
    }
  }

  /* ------------------------------ logs ------------------------------ */
  if (apiPath === '/logs' && method === 'GET') {
    const level = url.searchParams.get('level');
    const limit = Math.min(1000, Number(url.searchParams.get('limit') || 200));
    const since = Number(url.searchParams.get('since') || 0);
    let items = state.logs;
    if (level) items = items.filter((l) => l.level === level);
    if (since) items = items.filter((l) => l.ts > since);
    return json(res, 200, { items: items.slice(-limit) });
  }

  /* ------------------------------ settings ------------------------------ */
  if (apiPath === '/settings' && method === 'GET') {
    return json(res, 200, { groups: SETTING_GROUPS, items: state.settings });
  }

  if (apiPath === '/settings' && method === 'PATCH') {
    const body = await readBody(req);
    const changes = Array.isArray(body.items)
      ? body.items
      : body.key !== undefined
        ? [{ key: body.key, value: body.value }]
        : [];
    if (changes.length === 0) return err(res, 400, '缺少 items 或 key', 'ERR_BAD_REQUEST');

    const applyOne = (item, value) => {
      if (item.type === 'int') {
        const numeric = Number(value);
        if (!Number.isInteger(numeric)) return '需要整数';
        if (item.min !== undefined && numeric < item.min) return `不能小于 ${item.min}`;
        if (item.max !== undefined && numeric > item.max) return `不能大于 ${item.max}`;
        item.value = numeric;
      } else if (item.type === 'bool') {
        item.value = Boolean(value);
      } else if (item.type === 'enum') {
        if (!item.values.includes(String(value))) return '取值不合法';
        item.value = String(value);
      } else {
        item.value = String(value);
      }
      item.source = 'db';
      return null;
    };

    const updated = [];
    const errors = [];
    for (const change of changes) {
      const item = state.settings.find((entry) => entry.key === change.key);
      if (!item) {
        errors.push({ key: change.key, message: '参数不存在' });
        continue;
      }
      const message = applyOne(item, change.value);
      if (message) errors.push({ key: change.key, message });
      else updated.push(item);
    }
    // 旧调用（单项）继续返回 item
    if (!Array.isArray(body.items) && updated.length === 1 && errors.length === 0) {
      return json(res, 200, { item: updated[0], updated, errors });
    }
    return json(res, 200, { updated, errors });
  }

  if (apiPath === '/settings/reset' && method === 'POST') {
    const body = await readBody(req);
    const reset = [];
    for (const item of state.settings) {
      if (body.key ? item.key !== body.key : item.danger) continue;
      item.value = item.default;
      item.source = 'default';
      reset.push(item.key);
    }
    return json(res, 200, { reset });
  }

  /* ------------------------------ 系统 ------------------------------ */
  if (apiPath === '/system' && method === 'GET') {
    const mem = process.memoryUsage();
    const alive = state.proxies.filter((p) => p.health.ok).length;
    return json(res, 200, {
      version: '0.2.0-mock',
      nodeVersion: process.version,
      platform: `${process.platform} ${process.arch}`,
      pid: process.pid,
      workers: 1,
      uptimeMs: Math.round(process.uptime() * 1000),
      startedAt: NOW,
      paths: {
        dataDir: '/app/data',
        dbFile: '/app/data/duckai.db',
        outputDir: '/app/duck-main/output',
        adminDist: '/app/admin/dist',
      },
      db: { sizeBytes: 14_336_000, walBytes: 4_194_304, writable: true, migrations: 3 },
      output: { files: state.images.length * 7, bytes: 64_286_720 },
      memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed },
      upstream: {
        mode: 'socks',
        proxies: { total: state.proxies.length, alive },
        defaultModel: 'duck-chat-v2',
      },
      captcha: { url: 'http://127.0.0.1:9977/topk', ok: true, latencyMs: 18, error: null },
      keys: {
        total: state.keys.length,
        legacy: { present: true, source: 'file', preview: 'sk-legac…c9f2' },
      },
    });
  }

  if (apiPath === '/system/selfcheck' && method === 'POST') {
    return json(res, 200, {
      ok: true,
      checkedAt: Date.now(),
      checks: [
        { id: 'db_write', label: '数据库可写', ok: true, detail: '200ms 内写入并回读成功', ms: 3 },
        { id: 'captcha', label: '验证码服务可达', ok: true, detail: '18ms', ms: 18 },
        {
          id: 'upstream',
          label: '上游可用',
          ok: true,
          detail: `socks：${state.proxies.filter((p) => p.health.ok).length}/${state.proxies.length} 节点存活`,
          ms: 8,
        },
        { id: 'output_dir', label: '图片目录可写', ok: true, detail: '/app/duck-main/output', ms: 1 },
        { id: 'admin_bundle', label: '后台静态资源完整', ok: true, detail: 'admin/dist/index.html', ms: 0 },
      ],
    });
  }

  if (apiPath === '/onboarding' && method === 'GET') {
    const firstKeyDone = state.keys.length > 0;
    const items = [
      { id: 'setup', label: '创建管理员', done: true, href: '/admin/setup', desc: '唯一的管理员账号，已创建。' },
      {
        id: 'first_key',
        label: '创建第一个 API 密钥',
        done: firstKeyDone,
        href: '/admin/keys',
        desc: '明文只显示一次，创建后立即保存。',
      },
      {
        id: 'captcha',
        label: '验证码服务就绪',
        done: true,
        href: '/admin/system',
        desc: 'captcha 服务可达（/readyz 依赖）。',
      },
      {
        id: 'upstream',
        label: '上游 / 代理可用',
        done: state.proxies.some((p) => p.health.ok),
        href: '/admin/proxies',
        desc: '至少一个上游会话或代理节点可用。',
      },
      {
        id: 'curl',
        label: '跑通第一条请求',
        done: false,
        href: '/admin/keys',
        desc: '用新密钥调用 /v1/chat/completions。',
        snippet:
          "curl -s http://127.0.0.1:8899/v1/chat/completions \\\n  -H 'Authorization: Bearer sk-YOUR-KEY' \\\n  -H 'Content-Type: application/json' \\\n  -d '{\"model\":\"duck-chat-v2\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}'",
      },
    ];
    return json(res, 200, { done: items.every((item) => item.done), items });
  }

  return err(res, 404, `mock 未实现：${method} ${apiPath}`, 'ERR_NOT_FOUND');
});

server.listen(PORT, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  console.log(`[mock-api] http://127.0.0.1:${PORT}/admin/api  (admin / Str0ng-Pass-123)`);
});
