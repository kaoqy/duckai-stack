'use strict';

/**
 * 本地图片留存 + 多 socks 自动选路（node:test）
 *
 *   node --test test/images-retention.test.js
 *
 * 覆盖：
 *  - 按天清理（只删自己生成的文件，保留非 gen- 文件）
 *  - 按数量清理（从最旧的开始删）
 *  - 关闭清理时不做事
 *  - 清理同步删除画廊元数据行
 *  - auto 选路：满载节点被跳过；压力相同时延迟低的优先；全满载回退 leastconn
 *  - 新增配置项的校验范围
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { sweep, generatedFiles } = require('../duck-main/src/images/retention');
const { Selector } = require('../duck-main/src/proxy/selection');
const config = require('../duck-main/src/config');

config.init({ envFile: '/nonexistent' });

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'duckai-retention-'));
}

/** 造一个"生成图片"文件：文件名里的时间戳与 mtime 都落在 daysAgo 天前（与生产一致） */
function makeImage(dir, daysAgo, bytes = 1024) {
  const stamp = Date.now() - Math.round(daysAgo * 86400000);
  const name = `gen-${stamp}-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}.png`;
  const full = path.join(dir, name);
  fs.writeFileSync(full, Buffer.alloc(bytes, 1));
  const when = new Date(stamp);
  fs.utimesSync(full, when, when);
  return { full, name };
}

test('retention：按天数删除过期图片，保留新图与非生成文件', async () => {
  const dir = tmpDir();
  try {
    const old = makeImage(dir, 10).full;
    const fresh = makeImage(dir, 1).full;
    const other = path.join(dir, 'README.txt');
    fs.writeFileSync(other, 'keep me');

    const summary = await sweep({ outputDir: dir, days: 7 });
    assert.equal(summary.deletedByAge, 1);
    assert.equal(summary.scanned, 2, '只扫描 gen- 文件');
    assert.ok(!fs.existsSync(old), '过期文件应删除');
    assert.ok(fs.existsSync(fresh), '未过期文件应保留');
    assert.ok(fs.existsSync(other), '非生成文件绝不能动');
    assert.ok(summary.bytesFreed >= 1024);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention：按数量上限从最旧的开始删', async () => {
  const dir = tmpDir();
  try {
    const files = [5, 4, 3, 2, 1].map((days) => makeImage(dir, days).full);
    const summary = await sweep({ outputDir: dir, maxFiles: 2 });
    assert.equal(summary.deletedByCount, 3);
    assert.equal(generatedFiles(dir).length, 2);
    // 剩下的是最新两张（daysAgo 2 和 1）
    assert.ok(!fs.existsSync(files[0]) && !fs.existsSync(files[1]) && !fs.existsSync(files[2]));
    assert.ok(fs.existsSync(files[3]) && fs.existsSync(files[4]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention：days=0 且 maxFiles=0 时不清理（永久保留）', async () => {
  const dir = tmpDir();
  try {
    const { full: file } = makeImage(dir, 400);
    const summary = await sweep({ outputDir: dir, days: 0, maxFiles: 0 });
    assert.equal(summary.skipped, 'retention disabled');
    assert.ok(fs.existsSync(file), '关闭清理时不能删任何东西');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention：删除文件时同步删掉画廊元数据行', async () => {
  const dir = tmpDir();
  try {
    const { name } = makeImage(dir, 30);
    const removed = [];
    const repo = {
      images: {
        getByFile: (file) => (file === name ? { id: 42, file } : null),
        remove: (id) => removed.push(id),
      },
    };
    await sweep({ outputDir: dir, days: 1, repo });
    assert.deepEqual(removed, [42], '应删除对应 image_asset 行');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retention：目录不存在时不抛错', async () => {
  const summary = await sweep({ outputDir: '/nonexistent/definitely/missing', days: 7 });
  assert.equal(summary.scanned, 0);
  assert.equal(summary.errors, 0);
});

test('auto 选路：满载节点被跳过，压力低的优先', () => {
  const selector = new Selector('auto');
  const entries = [
    { key: 'busy', node: { weight: 1 }, inFlight: 8, maxInFlight: 8, health: { latencyMs: 5 } },
    { key: 'idle', node: { weight: 1 }, inFlight: 0, maxInFlight: 8, health: { latencyMs: 200 } },
    { key: 'warm', node: { weight: 1 }, inFlight: 3, maxInFlight: 8, health: { latencyMs: 50 } },
  ];
  const picked = selector.select(entries, { maxInFlight: 8 });
  assert.equal(picked.key, 'idle', '满载节点不应被选中');
});

test('auto 选路：压力相同（都空闲）时延迟低的优先', () => {
  const selector = new Selector('auto');
  const entries = [
    { key: 'far', node: { weight: 1 }, inFlight: 0, maxInFlight: 8, health: { latencyMs: 800 } },
    { key: 'near', node: { weight: 1 }, inFlight: 0, maxInFlight: 8, health: { latencyMs: 20 } },
  ];
  assert.equal(selector.select(entries, { maxInFlight: 8 }).key, 'near');
});

test('auto 选路：高权重节点承担更多并发', () => {
  const selector = new Selector('auto');
  const entries = [
    { key: 'heavy', node: { weight: 4 }, inFlight: 4, maxInFlight: 16, health: { latencyMs: 100 } },
    { key: 'light', node: { weight: 1 }, inFlight: 1, maxInFlight: 16, health: { latencyMs: 100 } },
  ];
  // heavy 压力 (4+1)/4 = 1.25；light (1+1)/1 = 2.0 → 选 heavy
  assert.equal(selector.select(entries, { maxInFlight: 16 }).key, 'heavy');
});

test('auto 选路：全部满载时仍返回一个（调用方去排队，而不是失败）', () => {
  const selector = new Selector('auto');
  const entries = [
    { key: 'a', node: { weight: 1 }, inFlight: 8, maxInFlight: 8, health: { latencyMs: 10 } },
    { key: 'b', node: { weight: 1 }, inFlight: 8, maxInFlight: 8, health: { latencyMs: 20 } },
  ];
  const picked = selector.select(entries, { maxInFlight: 8 });
  assert.ok(picked && ['a', 'b'].includes(picked.key));
});

test('auto 是配置里的默认策略，且新配置项范围有效', () => {
  assert.equal(config.value('proxy.strategy'), 'auto');
  assert.equal(config.set('proxy.strategy', 'nope').ok, false, '未知策略应被拒绝');
  assert.equal(config.set('proxy.strategy', 'auto').ok, true);

  assert.equal(config.set('proxy.maxInFlight', 0).ok, false, '并发上限不能为 0');
  assert.equal(config.set('proxy.maxInFlight', 8).ok, true);

  assert.equal(config.set('image.retentionDays', -1).ok, false, '留存天数不能为负');
  assert.equal(config.set('image.retentionDays', 7).ok, true);

  assert.equal(config.set('image.retentionMaxFiles', 5000).ok, true);
  assert.equal(config.set('image.publicUrls', false).ok, true);
  const snapshot = config.get();
  assert.equal(snapshot.imagePublicUrls, false, '快照应反映配置');
  config.set('image.publicUrls', true);
});
