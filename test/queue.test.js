'use strict';

/**
 * 调度器验收（需求 §2.2 的硬要求）：
 *  - 单 key 不能吃满队列（跨 key 轮转 / per-key 上限）
 *  - 队列满立即 429 + Retry-After
 *  - 排队超时 429 + Retry-After，不会无限期挂着
 *  - chat / image 独立配额
 *  - 优雅退出：排队中的请求被 503，不悬挂
 */

const test = require('node:test');
const assert = require('node:assert');
const { Scheduler } = require('../duck-main/src/queue/scheduler');
const config = require('../duck-main/src/config');

config.init({ envFile: '/nonexistent' });

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freshScheduler(overrides = {}) {
  const defaults = {
    'queue.maxGlobal': 200,
    'queue.maxPerKey': 16,
    'queue.timeoutMs': 30000,
    'chat.maxConcurrency': 8,
    'image.maxConcurrency': 2,
  };
  for (const [key, value] of Object.entries({ ...defaults, ...overrides })) {
    const result = config.set(key, value);
    assert.ok(result.ok, `${key}: ${result.error}`);
  }
  return new Scheduler({ config });
}

test('队列满立即 429，并带 Retry-After 与 X-Queue-Depth 所需的深度', async () => {
  const scheduler = freshScheduler({ 'queue.maxGlobal': 2, 'chat.maxConcurrency': 1 });
  const release = [];
  const blocker = scheduler.run({ lane: 'chat', keyId: 'k1', label: 'block' }, async () => {
    await new Promise((resolve) => release.push(resolve));
    return 'done';
  });
  await sleep(10);
  const queued1 = scheduler.run({ lane: 'chat', keyId: 'k2', label: 'q1' }, async () => 'q1');
  const queued2 = scheduler.run({ lane: 'chat', keyId: 'k3', label: 'q2' }, async () => 'q2');
  await sleep(10);
  assert.equal(scheduler.snapshot().queueDepth, 2);

  await assert.rejects(
    () => scheduler.run({ lane: 'chat', keyId: 'k4', label: 'overflow' }, async () => 'x'),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, 'ERR_QUEUE_FULL');
      assert.ok(error.retryAfter >= 1, 'Retry-After 必须 ≥ 1 秒');
      assert.ok(error.queueDepth >= 2);
      return true;
    },
  );

  release.forEach((fn) => fn());
  await Promise.allSettled([blocker, queued1, queued2]);
  scheduler.close();
});

test('单 key 超过 per-key 上限被 429（ERR_RATE_LIMITED）', async () => {
  const scheduler = freshScheduler({ 'queue.maxPerKey': 2, 'chat.maxConcurrency': 1 });
  let release;
  const running = scheduler.run({ lane: 'chat', keyId: 'hog', label: 'running' }, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return 'ok';
  });
  await sleep(5);
  const q1 = scheduler.run({ lane: 'chat', keyId: 'hog', label: 'q1' }, async () => 'q1');
  const q2 = scheduler.run({ lane: 'chat', keyId: 'hog', label: 'q2' }, async () => 'q2');
  await sleep(5);
  await assert.rejects(
    () => scheduler.run({ lane: 'chat', keyId: 'hog', label: 'q3' }, async () => 'q3'),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, 'ERR_RATE_LIMITED');
      return true;
    },
  );
  release();
  await Promise.all([running, q1, q2]);
  scheduler.close();
});

test('跨 key 轮转：一个 key 灌满队列也不会饿死另一个 key', async () => {
  const scheduler = freshScheduler({ 'chat.maxConcurrency': 1, 'queue.maxPerKey': 50, 'queue.maxGlobal': 200 });
  const order = [];
  let releaseFirst;
  const first = scheduler.run({ lane: 'chat', keyId: 'A', label: 'first' }, async () => {
    order.push('A:first');
    await new Promise((resolve) => {
      releaseFirst = resolve;
    });
    return 'ok';
  });
  await sleep(5);
  // 灌 5 个 A
  const hog = [];
  for (let index = 0; index < 5; index += 1) {
    hog.push(scheduler.run({ lane: 'chat', keyId: 'A', label: `hog${index}` }, async () => order.push(`A:${index}`)));
  }
  // 再排 1 个 B
  const victim = scheduler.run({ lane: 'chat', keyId: 'B', label: 'victim' }, async () => order.push('B:0'));
  await sleep(5);
  releaseFirst();
  await Promise.allSettled([first, victim, ...hog]);
  const position = order.indexOf('B:0');
  assert.ok(position >= 0, 'B 必须被调度');
  assert.ok(position <= 2, `B 应在第二/三轮就拿到槽位，实际排在第 ${position + 1} 位：${order.join(',')}`);
  scheduler.close();
});

test('排队超时返回 429 + Retry-After，不无限期挂着', async () => {
  const scheduler = freshScheduler({ 'queue.timeoutMs': 1000, 'chat.maxConcurrency': 1 });
  let release;
  const running = scheduler.run({ lane: 'chat', keyId: 'k1', label: 'running' }, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return 'ok';
  });
  await sleep(5);
  const started = Date.now();
  await assert.rejects(
    () => scheduler.run({ lane: 'chat', keyId: 'k2', label: 'timeout' }, async () => 'never'),
    (error) => {
      assert.equal(error.status, 429);
      assert.equal(error.code, 'ERR_QUEUE_TIMEOUT');
      assert.ok(error.retryAfter >= 1);
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 950 && elapsed < 3000, `排队应在 1000ms 左右超时，实际 ${elapsed}ms`);
  release();
  await running;
  scheduler.close();
});

test('chat 与 image 使用独立配额，慢图片不阻塞 chat', async () => {
  const scheduler = freshScheduler({ 'chat.maxConcurrency': 2, 'image.maxConcurrency': 1 });
  let releaseImage;
  const slowImage = scheduler.run({ lane: 'image', keyId: 'k1', label: 'slow-image' }, async () => {
    await new Promise((resolve) => {
      releaseImage = resolve;
    });
    return 'img';
  });
  await sleep(5);
  // image 配额已满，第二张图应该排队
  const secondImage = scheduler.run({ lane: 'image', keyId: 'k1', label: 'image2' }, async () => 'img2');
  await sleep(5);
  const snapshot = scheduler.snapshot();
  assert.equal(snapshot.lanes.image.active, 1);
  assert.equal(snapshot.lanes.image.waiting, 1);

  // chat 完全不受影响
  const chatStarted = Date.now();
  await scheduler.run({ lane: 'chat', keyId: 'k2', label: 'chat' }, async () => 'chat-ok');
  const chatElapsed = Date.now() - chatStarted;
  assert.ok(chatElapsed < 500, `chat 被图片拖慢了 ${chatElapsed}ms`);

  releaseImage();
  await Promise.all([slowImage, secondImage]);
  scheduler.close();
});

test('等待时长统计（P50/P95）与指标可用', async () => {
  const scheduler = freshScheduler({ 'chat.maxConcurrency': 1 });
  let release;
  const running = scheduler.run({ lane: 'chat', keyId: 'k1', label: 'running' }, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  await sleep(5);
  const queued = scheduler.run({ lane: 'chat', keyId: 'k2', label: 'queued' }, async () => 'ok');
  await sleep(30);
  release();
  await Promise.all([running, queued]);
  const snapshot = scheduler.snapshot();
  assert.ok(snapshot.waitP95Ms >= 20, `P95 等待应 ≥ 20ms，实际 ${snapshot.waitP95Ms}`);
  assert.equal(snapshot.completed, 2);
  scheduler.close();
});

test('优雅退出：排队中的请求得到 503，在飞请求能跑完', async () => {
  const scheduler = freshScheduler({ 'chat.maxConcurrency': 1 });
  let release;
  const running = scheduler.run({ lane: 'chat', keyId: 'k1', label: 'running' }, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
    return 'done';
  });
  await sleep(5);
  const queued = scheduler.run({ lane: 'chat', keyId: 'k2', label: 'queued' }, async () => 'never');
  await sleep(5);

  const drainPromise = scheduler.drain(5000);
  await assert.rejects(() => queued, (error) => {
    assert.equal(error.status, 503);
    assert.equal(error.code, 'ERR_SHUTTING_DOWN');
    return true;
  });
  release();
  const result = await drainPromise;
  assert.equal(await running, 'done');
  assert.equal(result.drained, true);
});

test('客户端断连（AbortSignal）时排队请求立即退出', async () => {
  const scheduler = freshScheduler({ 'chat.maxConcurrency': 1 });
  let release;
  const running = scheduler.run({ lane: 'chat', keyId: 'k1', label: 'running' }, async () => {
    await new Promise((resolve) => {
      release = resolve;
    });
  });
  await sleep(5);
  const controller = new AbortController();
  const queued = scheduler.run({ lane: 'chat', keyId: 'k2', signal: controller.signal, label: 'queued' }, async () => 'x');
  await sleep(5);
  controller.abort();
  await assert.rejects(() => queued, (error) => {
    assert.equal(error.code, 'ERR_CLIENT_CLOSED');
    return true;
  });
  release();
  await running;
  scheduler.close();
});
