'use strict';

/**
 * OpenAI 契约 + 代理层自检（需求 §1、§2.2、§2.5、§6）。
 *
 *   node test/v1-check.js
 *
 * 覆盖：
 *  - /v1/models、/models 响应结构不变
 *  - 非流式 chat：字段与旧实现逐字一致（id/object/created/model/choices/usage）
 *  - 流式 chat：SSE 分片顺序、role 首片、finish_reason、[DONE] 结尾
 *  - tool_calls：<__tool_call> 标签解析出 tool_calls 且 finish_reason=tool_calls
 *  - images：url 与 b64_json 两种格式；画廊元数据落库（prompt/model/尺寸）
 *  - /files/:name 只允许 gen- 前缀且拒绝路径穿越
 *  - 队列满 → 429 + Retry-After + X-Queue-Depth（不是 500）
 *  - 排队超时 → 429 ERR_QUEUE_TIMEOUT
 *  - 熔断打开 → 503 ERR_CIRCUIT_OPEN（快速失败）
 *  - 客户端中途断连 → abort 上游
 *  - 参数错误 → 400
 *
 * 上游是测试替身（FakeRunner），用于验证我们自己的代理层；真实 duck.ai 上游在
 * 本机不可达，原因见 README「未验证项」。
 */

const assert = require('node:assert');
const http = require('node:http');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const { FakeRunner, MemoryRepo, buildHarness } = require('./support/harness');

/** 1x1 PNG：edits 用例的参考图 */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const results = [];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function log(message) {
  process.stdout.write(`${message}\n`);
}

async function check(name, fn) {
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    log(`✔ ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    results.push({ name, ok: false, error });
    log(`✖ ${name} (${Date.now() - started}ms)\n   ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n   ') : error}`);
  }
}

/** 极简 fetch 包装：返回 {status, headers, json, text} */
async function request(url, { method = 'GET', headers = {}, body = null, signal } = {}) {
  const response = await fetch(url, {
    method,
    // 测试默认带一个 Key（harness 里 /files 之类的公开路径不校验）
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-key', ...headers },
    body: body == null ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (error) {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** 读取 SSE 流，收集 data: 载荷 */
async function streamRequest(url, body, { abortAfterChunks = null } = {}) {
  const controller = new AbortController();
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  assert.equal(response.status, 200, `流式请求应返回 200，实际 ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events = [];
  let aborted = false;
  while (true) {
    if (abortAfterChunks != null && events.length >= abortAfterChunks) {
      controller.abort();
      aborted = true;
      try {
        await reader.cancel();
      } catch (error) {
        /* ignore */
      }
      break;
    }
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index !== -1) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf('\n\n');
      if (raw.startsWith('data: ')) events.push(raw.slice(6));
      else if (raw.startsWith(':')) events.push(raw);
    }
  }
  return { events, aborted };
}

async function main() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'duckai-v1-'));
  process.env.OUTPUT_DIR = tmpDir;
  process.env.PUBLIC_BASE_URL = '';
  const config = require('../duck-main/src/config');
  config.init({ envFile: '/nonexistent' });
  config.set('image.cooldownMs', 0, { silent: true });
  config.set('image.retries', 0, { silent: true });
  config.set('retry.max', 0, { silent: true });
  config.loadDbOverrides([]);

  const runner = new FakeRunner({ chunks: ['Hello', ', ', 'world'], chatDelayMs: 5 });
  const repo = new MemoryRepo();
  const harness = await buildHarness({
    runner,
    repo,
    settings: {
      'queue.maxGlobal': 200,
      'queue.maxPerKey': 50,
      'queue.timeoutMs': 2000,
      'chat.maxConcurrency': 4,
      'image.maxConcurrency': 1,
      'timeouts.totalMs': 30000,
    },
  });

  const base = harness.url;

  /* ----------------------------- 模型列表 ----------------------------- */
  await check('GET /v1/models 结构与旧版一致', async () => {
    const { status, json } = await request(`${base}/v1/models`);
    assert.equal(status, 200);
    assert.equal(json.object, 'list');
    assert.ok(Array.isArray(json.data) && json.data.length > 0);
    for (const model of json.data) {
      assert.ok(typeof model.id === 'string');
      assert.equal(model.object, 'model');
      assert.ok('created' in model);
      assert.ok('owned_by' in model);
    }
  });

  await check('GET /models 结构与旧版一致', async () => {
    const { status, json } = await request(`${base}/models`);
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.ok(typeof json.default === 'string');
    assert.ok(Array.isArray(json.free));
    assert.ok(Array.isArray(json.models));
  });

  /* ------------------------------ 非流式 ------------------------------ */
  await check('非流式 chat 响应字段与旧契约一致', async () => {
    const { status, json } = await request(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert.equal(status, 200);
    assert.match(json.id, /^chatcmpl-[0-9a-f]{24}$/);
    assert.equal(json.object, 'chat.completion');
    assert.ok(Number.isInteger(json.created));
    assert.ok(typeof json.model === 'string');
    assert.equal(json.choices.length, 1);
    assert.equal(json.choices[0].index, 0);
    assert.equal(json.choices[0].message.role, 'assistant');
    assert.equal(json.choices[0].message.content, 'Hello, world');
    assert.equal(json.choices[0].finish_reason, 'stop');
    assert.ok(Number.isInteger(json.usage.prompt_tokens));
    assert.ok(Number.isInteger(json.usage.completion_tokens));
    assert.ok(Number.isInteger(json.usage.total_tokens));
  });

  await check('messages 为空 → 400 ERR_BAD_REQUEST', async () => {
    const { status, json } = await request(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [] },
    });
    assert.equal(status, 400);
    assert.equal(json.error.code, 'ERR_BAD_REQUEST');
  });

  /* ------------------------------- 流式 ------------------------------- */
  await check('流式 chat 分片顺序与 [DONE] 与旧契约一致', async () => {
    const { events } = await streamRequest(`${base}/v1/chat/completions`, {
      model: 'gpt-6-luna',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
    assert.ok(events.length >= 5, `至少应有 5 条事件，实际 ${events.length}`);
    const payloads = events.filter((item) => item && !item.startsWith(':')).map((item) => item.trim());
    assert.equal(payloads[payloads.length - 1], '[DONE]', '最后一条必须是 [DONE]');

    const chunks = payloads.slice(0, -1).map((item) => JSON.parse(item));
    const first = chunks[0];
    assert.equal(first.object, 'chat.completion.chunk');
    assert.equal(first.choices[0].delta.role, 'assistant');
    const text = chunks
      .map((chunk) => (chunk.choices && chunk.choices[0] && chunk.choices[0].delta && chunk.choices[0].delta.content) || '')
      .join('');
    assert.equal(text, 'Hello, world', `流式拼接内容应一致，实际 ${JSON.stringify(text)}`);
    const finish = chunks[chunks.length - 1];
    assert.equal(finish.choices[0].finish_reason, 'stop');
    // 每个 chunk 必须有统一 id
    for (const chunk of chunks) {
      assert.equal(chunk.id, first.id);
      assert.equal(chunk.model, first.model);
    }
  });

  await check('流式 + stream_options.include_usage 追加 usage 帧', async () => {
    const { events } = await streamRequest(`${base}/v1/chat/completions`, {
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
    });
    const payloads = events.filter((item) => item && !item.startsWith(':'));
    const last = JSON.parse(payloads[payloads.length - 2]);
    assert.ok(last.usage, '应从倒数第二帧拿到 usage');
    assert.ok(Number.isInteger(last.usage.total_tokens));
    assert.deepEqual(last.choices, []);
  });

  /* ----------------------------- tool_calls ----------------------------- */
  await check('tool_calls 解析：finish_reason=tool_calls 且 arguments 为字符串', async () => {
    const toolRunner = new FakeRunner({
      chunks: ['<__tool_call>{"name":"get_weather","arguments":{"city":"Beijing"}}</__tool_call>'],
      chatDelayMs: 1,
    });
    const toolHarness = await buildHarness({ runner: toolRunner, repo: new MemoryRepo() });
    const { status, json } = await request(`${toolHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: {
        messages: [{ role: 'user', content: '北京天气如何' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'get weather for a city',
              parameters: { type: 'object', properties: { city: { type: 'string' } } },
            },
          },
        ],
      },
    });
    assert.equal(status, 200);
    assert.equal(json.choices[0].finish_reason, 'tool_calls');
    const calls = json.choices[0].message.tool_calls;
    assert.ok(Array.isArray(calls) && calls.length === 1);
    assert.equal(calls[0].type, 'function');
    assert.equal(calls[0].function.name, 'get_weather');
    assert.equal(typeof calls[0].function.arguments, 'string');
    assert.deepEqual(JSON.parse(calls[0].function.arguments), { city: 'Beijing' });
    assert.match(calls[0].id, /^call_/);
    await toolHarness.close();
  });

  /* ------------------------------- images ------------------------------- */
  await check('images: url 格式 + 元数据落库（prompt/model/尺寸）', async () => {
    const { status, json } = await request(`${base}/v1/images/generations`, {
      method: 'POST',
      body: { prompt: '一只戴墨镜的柴犬', n: 1, response_format: 'url', size: '1024x1024' },
    });
    assert.equal(status, 200);
    assert.ok(Array.isArray(json.data) && json.data.length === 1);
    assert.ok(typeof json.data[0].url === 'string' && json.data[0].url.startsWith('http'));
    assert.ok(Number.isInteger(json.created));
    const rows = repo.rows.image;
    assert.ok(rows.length >= 1, '应写入 image_asset 元数据');
    const row = rows[rows.length - 1];
    assert.equal(row.prompt, '一只戴墨镜的柴犬');
    assert.equal(row.width, 1);
    assert.equal(row.height, 1);
    assert.ok(row.file.startsWith('gen-'), `文件名应为 gen- 前缀，实际 ${row.file}`);
    assert.ok(row.created_at > 0);
  });

  await check('images: b64_json 格式返回 base64', async () => {
    const { status, json } = await request(`${base}/v1/images/generations`, {
      method: 'POST',
      body: { prompt: 'test', n: 1, response_format: 'b64_json' },
    });
    assert.equal(status, 200);
    assert.ok(typeof json.data[0].b64_json === 'string' && json.data[0].b64_json.length > 20);
    assert.ok(!json.data[0].url, 'b64_json 格式不应带 url');
  });

  await check('images: 缺少 prompt → 400', async () => {
    const { status, json } = await request(`${base}/v1/images/generations`, { method: 'POST', body: {} });
    assert.equal(status, 400);
    assert.equal(json.error.code, 'ERR_BAD_REQUEST');
  });

  /* ------------------- gpt-image-2 与多种接口调用 ------------------- */
  await check('/v1/models 含 gpt-image-2 且带图片元数据', async () => {
    const { status, json } = await request(`${base}/v1/models`);
    assert.equal(status, 200);
    const imageModel = json.data.find((item) => item.id === 'gpt-image-2');
    assert.ok(imageModel, '/v1/models 必须包含 gpt-image-2');
    assert.equal(imageModel.object, 'model');
    assert.equal(imageModel.kind, 'image');
    assert.equal(imageModel.image_generation, true);
    assert.deepEqual(imageModel.endpoints, [
      '/v1/images/generations',
      '/v1/images/edits',
      '/v1/chat/completions',
    ]);
    assert.ok(Array.isArray(imageModel.sizes) && imageModel.sizes.length > 0);
    assert.ok(Array.isArray(imageModel.aspect_ratios));
    assert.equal(imageModel.supports_edits, true);
    const chatModel = json.data.find((item) => item.id === 'gpt-6-luna');
    assert.equal(chatModel.kind, 'chat');
  });

  await check('/models 也返回 gpt-image-2 的 kind 与描述', async () => {
    const { status, json } = await request(`${base}/models`);
    assert.equal(status, 200);
    const imageModel = json.models.find((item) => item.id === 'gpt-image-2');
    assert.ok(imageModel, '/models 必须包含 gpt-image-2');
    assert.equal(imageModel.kind, 'image');
    assert.equal(imageModel.supportsEdits, true);
    assert.ok(imageModel.description);
  });

  await check('接口二：/v1/images/edits（JSON base64 参考图）', async () => {
    const { status, json } = await request(`${base}/v1/images/edits`, {
      method: 'POST',
      body: {
        model: 'gpt-image-2',
        prompt: '把这张图改成水彩风',
        image: `data:image/png;base64,${PNG_BASE64}`,
        response_format: 'b64_json',
        size: '1024x1024',
      },
    });
    assert.equal(status, 200, `edits 应 200，实际 ${status} ${JSON.stringify(json)}`);
    assert.ok(Array.isArray(json.data) && json.data.length === 1);
    assert.ok(typeof json.data[0].b64_json === 'string' && json.data[0].b64_json.length > 20);
    assert.equal(json.model, 'gpt-image-2');
    // 参考图必须真的传到上游
    const upstream = harness.runner.lastParams;
    assert.ok(upstream && upstream.options && Array.isArray(upstream.options.images), '参考图应传给上游');
    assert.equal(upstream.options.images.length, 1);
  });

  await check('接口二：/v1/images/edits（multipart/form-data 上传）', async () => {
    const form = new FormData();
    form.append('model', 'gpt-image-2');
    form.append('prompt', '换成赛博朋克风格');
    form.append('image', new Blob([Buffer.from(PNG_BASE64, 'base64')], { type: 'image/png' }), 'input.png');
    const response = await fetch(`${base}/v1/images/edits`, {
      method: 'POST',
      headers: { authorization: 'Bearer test' },
      body: form,
    });
    const text = await response.text();
    assert.equal(response.status, 200, `multipart edits 应 200，实际 ${response.status} ${text.slice(0, 200)}`);
    const json = JSON.parse(text);
    assert.ok(Array.isArray(json.data) && json.data.length === 1);
    assert.ok(json.data[0].url.startsWith('http'));
  });

  await check('接口三：/v1/chat/completions 指定 gpt-image-2 自动出图', async () => {
    const { status, json } = await request(`${base}/v1/chat/completions`, {
      method: 'POST',
      body: {
        model: 'gpt-image-2',
        messages: [{ role: 'user', content: '画一只戴墨镜的柴犬' }],
      },
    });
    assert.equal(status, 200, `chat+图片模型应 200，实际 ${status} ${JSON.stringify(json)}`);
    assert.equal(json.object, 'chat.completion');
    assert.equal(json.model, 'gpt-image-2');
    assert.ok(json.choices[0].message.content.includes('!['), 'content 里应是 markdown 图片');
    assert.ok(Array.isArray(json.images) && json.images.length === 1);
    assert.ok(json.images[0].url.startsWith('http'));
    assert.ok(json.images[0].file.startsWith('gen-'));
    assert.ok(json.usage.total_tokens > 0);
  });

  await check('图片 URL 默认免鉴权（不带 API Key 也能取）', async () => {
    const rows = repo.rows.image;
    assert.ok(rows.length > 0, '应先有图片记录');
    const file = rows[rows.length - 1].file;
    const open = await fetch(`${base}/files/${file}`); // 故意不带 Authorization
    assert.equal(open.status, 200, '公开图片应可无 Key 访问');
    assert.equal(open.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const bad = await fetch(`${base}/files/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(bad.status, 404, '路径穿越必须 404');
  });

  await check('关闭 image.publicUrls 后 /files 回到鉴权保护', async () => {
    const config = require('../duck-main/src/config');
    config.set('image.publicUrls', false, { silent: true });
    config.loadDbOverrides([]);
    const file = repo.rows.image[repo.rows.image.length - 1].file;
    const noKey = await fetch(`${base}/files/${file}`);
    assert.equal(noKey.status, 401, `关闭公开后应 401，实际 ${noKey.status}`);
    const withKey = await fetch(`${base}/files/${file}`, { headers: { authorization: 'Bearer test' } });
    assert.equal(withKey.status, 200, '带 Key 仍可访问');
    config.set('image.publicUrls', true, { silent: true });
    config.loadDbOverrides([]);
  });

  /* ------------------------------- /files ------------------------------- */
  await check('/files/:name 只放行生成文件，拒绝路径穿越', async () => {
    const bad = await request(`${base}/files/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(bad.status, 404);
    const bad2 = await request(`${base}/files/notgen-1234-abcd1234.png`);
    assert.equal(bad2.status, 404);
    // 真实的文件可读
    const file = repo.rows.image[0].file;
    const ok = await fetch(`${base}/files/${file}`);
    assert.equal(ok.status, 200, `合法文件应可读取：${file}`);
  });

  /* ------------------------------- 排队 ------------------------------- */
  await check('队列满 → 429 + Retry-After + X-Queue-Depth（不是 500）', async () => {
    const slowRunner = new FakeRunner({ chunks: ['x'], chatDelayMs: 150 });
    const slowHarness = await buildHarness({
      runner: slowRunner,
      repo: new MemoryRepo(),
      settings: { 'queue.maxGlobal': 1, 'chat.maxConcurrency': 1, 'queue.timeoutMs': 15000 },
    });
    const inflight = request(`${slowHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'a' }] },
    });
    await wait(30);
    // 第 2 个请求占住队列（上限 1），第 3 个必然被拒
    const queued = request(`${slowHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'b' }] },
    });
    await wait(20);
    const rejected = await request(`${slowHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'c' }] },
    });
    assert.equal(rejected.status, 429, `队列满应 429，实际 ${rejected.status}`);
    assert.equal(rejected.json.error.code, 'ERR_QUEUE_FULL');
    assert.ok(rejected.headers.get('retry-after'), '必须有 Retry-After');
    assert.ok(rejected.headers.get('x-queue-depth'), '必须有 X-Queue-Depth');
    await Promise.allSettled([inflight, queued]);
    await slowHarness.close();
  });

  await check('排队超时 → 429 ERR_QUEUE_TIMEOUT + Retry-After', async () => {
    const slowRunner = new FakeRunner({ chunks: ['x'], chatDelayMs: 3000 });
    const timeoutHarness = await buildHarness({
      runner: slowRunner,
      repo: new MemoryRepo(),
      settings: { 'chat.maxConcurrency': 1, 'queue.timeoutMs': 1000, 'queue.maxGlobal': 10 },
    });
    const inflight = request(`${timeoutHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'a' }] },
    });
    await wait(50);
    const started = Date.now();
    const timedOut = await request(`${timeoutHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'b' }] },
    });
    const elapsed = Date.now() - started;
    assert.equal(timedOut.status, 429, `排队超时应 429，实际 ${timedOut.status}`);
    assert.equal(timedOut.json.error.code, 'ERR_QUEUE_TIMEOUT');
    assert.ok(timedOut.headers.get('retry-after'));
    assert.ok(elapsed < 5000, `不该挂太久，实际 ${elapsed}ms`);
    await Promise.allSettled([inflight]);
    await timeoutHarness.close();
  });

  /* ------------------------------- 熔断 ------------------------------- */
  await check('熔断打开 → 503 ERR_CIRCUIT_OPEN，快速失败不排队', async () => {
    const breakHarness = await buildHarness({ runner: new FakeRunner(), repo: new MemoryRepo() });
    const breaker = breakHarness.breaker;
    for (let index = 0; index < 40; index += 1) breaker.recordFailure();
    const started = Date.now();
    const { status, json, headers } = await request(`${breakHarness.url}/v1/chat/completions`, {
      method: 'POST',
      body: { messages: [{ role: 'user', content: 'hi' }] },
    });
    const elapsed = Date.now() - started;
    assert.equal(status, 503, `熔断应 503，实际 ${status}`);
    assert.equal(json.error.code, 'ERR_CIRCUIT_OPEN');
    assert.ok(headers.get('retry-after'), '必须有 Retry-After');
    assert.ok(elapsed < 1000, `快速失败不应耗时 ${elapsed}ms`);
    await breakHarness.close();
  });

  /* ----------------------------- 客户端断连 ----------------------------- */
  await check('流式客户端断连 → abort 上游', async () => {
    const abortRunner = new FakeRunner({ chunks: Array.from({ length: 200 }, () => 'z'), chatDelayMs: 20 });
    const abortHarness = await buildHarness({ runner: abortRunner, repo: new MemoryRepo() });
    const { aborted } = await streamRequest(
      `${abortHarness.url}/v1/chat/completions`,
      { messages: [{ role: 'user', content: 'hi' }], stream: true },
      { abortAfterChunks: 3 },
    );
    assert.equal(aborted, true);
    for (let attempt = 0; attempt < 40 && abortRunner.aborts === 0; attempt += 1) await wait(50);
    assert.ok(abortRunner.aborts >= 1, '客户端断连后必须 abort 上游（释放会话）');
    await abortHarness.close();
  });

  /* --------------------------- 慢请求三段日志 --------------------------- */
  await check('request_log 记录了 queue_ms / upstream_ms / total_ms', async () => {
    const rows = repo.rows.request;
    assert.ok(rows.length >= 3, `应有请求日志，实际 ${rows.length}`);
    const chatRow = rows.find((row) => row.kind === 'chat' && row.status === 200 && row.stream === 0);
    assert.ok(chatRow, '应有非流式 chat 的成功记录');
    assert.ok(Number.isFinite(chatRow.queue_ms));
    assert.ok(Number.isFinite(chatRow.upstream_ms));
    assert.ok(Number.isFinite(chatRow.total_ms));
    assert.ok(chatRow.total_ms >= chatRow.upstream_ms);
  });

  /* --------------------------------- 汇总 --------------------------------- */
  await harness.close();
  await fsp.rm(tmpDir, { recursive: true, force: true });
  const failed = results.filter((item) => !item.ok);
  log('');
  log(`v1-check: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    log('FAILED:');
    for (const item of failed) log(` - ${item.name}: ${item.error && item.error.message}`);
    setTimeout(() => process.exit(1), 100);
  } else {
    setTimeout(() => process.exit(0), 100);
  }
}

main().catch((error) => {
  console.error('v1-check crashed:', error);
  process.exit(1);
});
