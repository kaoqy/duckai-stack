'use strict';

/**
 * 演示数据播种（仅用于本地看效果 / 截图，不属于生产代码）。
 *
 *   node test/seed-demo.js --db /tmp/dk/data/duckai.db --output /tmp/dk/out --requests 240 --images 9
 *
 * 为什么需要它：本机连不上 duck.ai 上游（jsdom/WebAssembly 限制，见 README §12），
 * 真实请求只能产生 502 记录，无法把仪表盘/画廊喂出"有数据"的样子。
 * 这里直接往 SQLite 写**结构完全真实**的行（字段、外键、时间分布都按生产语义），
 * 并生成真实 PNG 文件，用来验证前端在有数据时的渲染。
 *
 * 生成的数据会被标注来源：prompt 前缀 "[demo]"、key 名称 demo-*，避免和真实数据混淆。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

function parseArgs(argv) {
  const args = { db: null, output: null, requests: 240, images: 9, windowHours: 24, keyName: 'demo-key' };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith('--')) continue;
    const name = item.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    const next = argv[index + 1];
    if (next === undefined) continue;
    args[name] = /^\d+$/.test(next) ? Number(next) : next;
    index += 1;
  }
  return args;
}

const PROMPTS = [
  '[demo] 一只戴墨镜的柴犬，海边落日，胶片质感',
  '[demo] 赛博朋克城市夜景，霓虹灯反射在雨后的街道',
  '[demo] 极简产品照：青绿色陶瓷咖啡杯，柔和侧光',
  '[demo] 雪山之巅的星空，长曝光，银河清晰可见',
  '[demo] 复古 80 年代街机厅，像素风海报',
  '[demo] 深色 UI 设计稿局部，磨砂玻璃卡片',
  '[demo] 手绘水彩风：京都小巷的清晨',
  '[demo] 抽象数据可视化，青色渐变线条',
  '[demo] 宇航员在月球表面喝咖啡，超现实',
];

const MODELS = ['gpt-6-luna', 'gpt-6-sol', 'axion-1.0-mini'];

/** 纯 Node 写 PNG（本机 ffmpeg 没有 lavfi，无法合成图像，所以自己编码）。 */
function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

/** 生成一张带渐变的 PNG（真实文件、真实尺寸，画廊能真的解码显示）。 */
function makeImage(filePath, rgb, width, height) {
  try {
    const rowBytes = width * 3 + 1;
    const raw = Buffer.alloc(rowBytes * height);
    const [r0, g0, b0] = [
      (rgb >> 16) & 0xff,
      (rgb >> 8) & 0xff,
      rgb & 0xff,
    ];
    for (let y = 0; y < height; y += 1) {
      const rowStart = y * rowBytes;
      raw[rowStart] = 0; // filter: none
      for (let x = 0; x < width; x += 1) {
        const fx = x / width;
        const fy = y / height;
        const offset = rowStart + 1 + x * 3;
        raw[offset] = Math.min(255, Math.round(r0 * (0.55 + 0.45 * fx)));
        raw[offset + 1] = Math.min(255, Math.round(g0 * (0.55 + 0.45 * fy)));
        raw[offset + 2] = Math.min(255, Math.round(b0 * (0.6 + 0.4 * (1 - fx))));
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // color type: truecolor
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
    fs.writeFileSync(filePath, png);
    return true;
  } catch (error) {
    return false;
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const dbFile = args.db || process.env.DB_FILE;
  const outputDir = args.output || process.env.OUTPUT_DIR;
  if (!dbFile || !outputDir) {
    console.error('用法: node test/seed-demo.js --db <sqlite> --output <图片目录>');
    process.exit(1);
  }
  fs.mkdirSync(outputDir, { recursive: true });

  process.env.DB_FILE = dbFile;
  process.env.DATA_DIR = path.dirname(dbFile);
  process.env.OUTPUT_DIR = outputDir;
  process.env.LOG_LEVEL = 'error';
  const config = require('../duck-main/src/config');
  config.init({ envFile: '/nonexistent' });

  const { openDatabase, db } = require('../duck-main/src/db');
  const repo = require('../duck-main/src/db/repo');
  openDatabase({ file: dbFile, busyTimeoutMs: 5000, flushMs: 50, flushRows: 20 });

  const tableInfo = db.all("SELECT name FROM sqlite_master WHERE type='table'");
  const tables = new Set(tableInfo.map((row) => row.name));
  if (!tables.has('request_log')) {
    console.error('不是 duckai 数据库（缺 request_log 表）:', dbFile);
    process.exit(1);
  }

  // 1) 一个演示 key（明文一旦生成就只显示一次，这里直接给出固定值方便联调）
  const plaintext = `sk-demo-${crypto.randomBytes(20).toString('hex')}`;
  const keyId = repo.keys.create({ name: String(args.keyName), quota_daily: 5000 });
  const created = repo.keys.toPublic ? repo.keys.toPublic(repo.keys.get(keyId)) : { id: keyId };

  // 2) 图片 + 元数据
  const colors = ['0x1b3b36', '0x22303f', '0x2c2438', '0x123b2f', '0x302a1c', '0x1d2b3a', '0x2a1d2a', '0x1a3320', '0x2f2118'];
  const now = Date.now();
  const imageRows = [];
  for (let index = 0; index < Number(args.images); index += 1) {
    const width = [1024, 768, 1024, 832][index % 4];
    const height = [1024, 1024, 768, 1216][index % 4];
    const file = `gen-${now - index * 900000}-${crypto.randomBytes(4).toString('hex')}.png`;
    const full = path.join(outputDir, file);
    const ok = makeImage(full, colors[index % colors.length], width, height);
    if (!ok) {
      console.warn('跳过图片（ffmpeg 不可用）:', file);
      continue;
    }
    const bytes = fs.statSync(full).size;
    const id = repo.images.insert({
      file,
      prompt: PROMPTS[index % PROMPTS.length],
      model: MODELS[index % MODELS.length],
      width,
      height,
      key_id: keyId,
      proxy_id: null,
      created_at: now - index * 900000 - 60000,
      bytes,
      mime: 'image/png',
      duration_ms: 4200 + index * 700,
    });
    imageRows.push({ id, file });
  }
  db.flush();

  // 3) 近 24h 的请求日志（带排队/上游/总时长三段、状态分布、429 少量）
  const windowMs = Number(args.windowHours) * 3600 * 1000;
  const total = Number(args.requests);
  let inserted = 0;
  for (let index = 0; index < total; index += 1) {
    const ts = now - Math.floor((index / total) * windowMs) - Math.floor(Math.random() * 30000);
    const kind = index % 5 === 0 ? 'image' : 'chat';
    const roll = Math.random();
    const status = roll > 0.93 ? (roll > 0.985 ? 429 : 502) : 200;
    const queueMs = status === 429 ? 30000 : Math.floor(Math.random() * 400) + (index % 17 === 0 ? 1800 : 0);
    const upstreamMs = status === 200 ? (kind === 'image' ? 8000 + Math.floor(Math.random() * 6000) : 700 + Math.floor(Math.random() * 3500)) : 1200;
    repo.requestLog.insert({
      ts,
      request_id: `seed-${index}`,
      method: 'POST',
      path: kind === 'image' ? '/v1/images/generations' : '/v1/chat/completions',
      kind,
      status,
      queue_ms: queueMs,
      upstream_ms: upstreamMs,
      total_ms: queueMs + upstreamMs + Math.floor(Math.random() * 120),
      client_wait_ms: null,
      stream: kind === 'chat' ? 1 : 0,
      retry_count: status === 502 ? 2 : 0,
      key_id: keyId,
      key_name: String(args.keyName),
      proxy_id: null,
      model: MODELS[index % MODELS.length],
      error_code: status === 429 ? 'ERR_QUEUE_TIMEOUT' : status === 502 ? 'ERR_UPSTREAM' : null,
      err_msg: null,
      prompt_chars: kind === 'image' ? PROMPTS[index % PROMPTS.length].length : 40 + (index % 200),
      completion_chars: kind === 'chat' ? 300 + (index % 900) : 0,
      tokens_est: kind === 'chat' ? Math.floor((300 + (index % 900)) / 4) : 0,
      tokens_actual: null,
      resp_bytes: kind === 'image' ? 48000 : 2400,
    });
    inserted += 1;
  }
  db.flush();

  console.log(
    JSON.stringify(
      {
        db: dbFile,
        output: outputDir,
        key: { id: keyId, name: args.keyName, plaintext, publicKeys: created },
        images: imageRows.length,
        requests: inserted,
      },
      null,
      2,
    ),
  );
  setTimeout(() => process.exit(0), 100);
}

main();
