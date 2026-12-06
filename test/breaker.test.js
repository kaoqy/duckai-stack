'use strict';

/**
 * 熔断器验收（需求 §2.4）：
 *  - 错误率 > 阈值且样本足够 → 打开，快速失败 503 + Retry-After
 *  - 打开后 probeMs 到点放 1 个试探；成功关闭；失败重新计时
 *  - 窗口滚动，旧样本会自动过期
 */

const test = require('node:test');
const assert = require('node:assert');
const { CircuitBreaker } = require('../duck-main/src/upstream/breaker');
const config = require('../duck-main/src/config');

config.init({ envFile: '/nonexistent' });
config.set('breaker.errorRate', '0.5');
config.set('breaker.windowMs', 30000);
config.set('breaker.minSamples', 10);
config.set('breaker.probeMs', 1000);
config.set('breaker.windowMs', 30000);

/** 直接把"下次可探测时间"拨到过去，模拟 probeMs 到期（不依赖真实等待）。 */
function fastForwardProbe(breaker) {
  breaker.nextProbeAt = Date.now() - 1;
}

test('错误率超过阈值且样本足够时打开熔断', () => {
  const breaker = new CircuitBreaker({ config, name: 'test' });
  for (let index = 0; index < 10; index += 1) breaker.recordSuccess();
  assert.equal(breaker.snapshot().state, 'closed');
  for (let index = 0; index < 4; index += 1) breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'closed', '14 个样本、错误率 28%，不该打开');
  for (let index = 0; index < 8; index += 1) breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'open', `错误率 ${Math.round((12 / 22) * 100)}% 应打开`);
  assert.throws(
    () => breaker.allow(),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.code, 'ERR_CIRCUIT_OPEN');
      assert.ok(error.retryAfter >= 1, 'Retry-After 必须 ≥ 1 秒');
      return true;
    },
  );
});

test('样本不足时不打开（避免刚启动就熔断）', () => {
  const breaker = new CircuitBreaker({ config, name: 'test' });
  breaker.recordFailure();
  breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'closed');
});

test('半开：探测成功关闭熔断，失败则重新打开', () => {
  const breaker = new CircuitBreaker({ config, name: 'test' });
  for (let index = 0; index < 10; index += 1) breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'open');
  fastForwardProbe(breaker);

  const permit = breaker.allow();
  assert.equal(permit.probe, true);
  assert.throws(() => breaker.allow(), (error) => error.code === 'ERR_CIRCUIT_OPEN', '半开时只允许 1 个探测');
  breaker.recordSuccess();
  assert.equal(breaker.snapshot().state, 'closed');

  // 再打开一次，这次探测失败
  for (let index = 0; index < 10; index += 1) breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'open');
  fastForwardProbe(breaker);
  breaker.allow();
  breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'open');
});

test('滚动窗口会淘汰旧样本', () => {
  config.set('breaker.windowMs', 1000);
  const breaker = new CircuitBreaker({ config, name: 'test' });
  for (let index = 0; index < 10; index += 1) breaker.recordFailure();
  assert.equal(breaker.snapshot().state, 'open');
  // 把桶的时间戳往前挪 40s，等价于"时间过去了"（窗口 1s 内已无样本）
  const entries = [...breaker.buckets.entries()];
  breaker.buckets.clear();
  for (const [second, bucket] of entries) breaker.buckets.set(second - 40, bucket);
  assert.equal(breaker.stats().total, 0, '旧样本应被窗口淘汰');
  fastForwardProbe(breaker);
  const permit = breaker.allow();
  assert.equal(permit.probe, true);
  config.set('breaker.windowMs', 30000);
});

test('snapshot 字段可供 /metrics 与后台使用', () => {
  const breaker = new CircuitBreaker({ config, name: 'test' });
  breaker.recordSuccess();
  breaker.recordFailure();
  const snapshot = breaker.snapshot();
  for (const key of ['name', 'state', 'openedCount', 'threshold', 'windowMs', 'errorRate', 'ok', 'fail', 'total']) {
    assert.ok(key in snapshot, `snapshot 缺字段 ${key}`);
  }
});
