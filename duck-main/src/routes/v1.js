'use strict';

/**
 * OpenAI 兼容路由（契约不可破坏，需求 §1）。
 *
 * 相对原实现的**唯一**变化是"怎么跑"而不是"跑什么"：
 *   - 排队换成公平调度器（跨 key 轮转、per-key 上限、排队超时、chat/image 独立配额）；
 *   - 上游耗时用超时矩阵约束（连接/首字节/空闲/总时长分开算）；
 *   - 流式回写换成带背压与慢客户端保护的 SseWriter；
 *   - 每个请求写一条 request_log（直接调 repo，不阻塞事件循环）；
 *   - 图片落盘时写 image_asset 元数据（画库需要）。
 * 响应体字段、分片顺序、tool_calls、b64_json 行为与原来逐字一致。
 */

const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const express = require('express');

const config = require('../config');
const logger = require('../observability/logger');
const { metrics } = require('../observability/metrics');
const { SseWriter } = require('../http/sse-writer');
const { UpstreamDeadline } = require('../http/deadline');
const { withRetry, isRetriable, sleep } = require('../upstream/retry');
const { CircuitOpenError } = require('../upstream/breaker');
const openai = require('../openai');
const { detectImageMime, imageExtension } = require('./../index');
const { imageDimensions } = require('../images/meta');
const { boundaryOf, readBody, parseMultipart } = require('../http/multipart');

/** 该请求是否是 multipart/form-data（express.json/raw 都不会消费它）。 */
function isMultipart(req) {
  return /^multipart\/form-data/i.test(String(req.get('content-type') || ''));
}

/** 读取并解析 multipart body（用于 /v1/images/edits）。 */
async function parseMultipartBody(req) {
  const boundary = boundaryOf(req.get('content-type'));
  if (!boundary) {
    throw httpError(400, 'ERR_BAD_REQUEST', 'multipart boundary is missing');
  }
  const buffer = await readBody(req, 60 * 1024 * 1024);
  return parseMultipart(buffer, boundary);
}

function createV1Router(deps) {
  const {
    scheduler,
    breaker,
    runner,
    repo,
    proxyManager = null,
    models = [],
    freeModels = [],
  } = deps;

  const router = express.Router();
  const { httpError, short, route } = openai;

  /* ------------------------------ 小工具 ------------------------------ */

  function cfg() {
    return config.get();
  }

  function outputDir() {
    return cfg().outputDir;
  }

  function modelList() {
    const list = models && models.length ? models : require('./../index').MODELS;
    return list;
  }

  function freeModelList() {
    const list = freeModels && freeModels.length ? freeModels : require('./../index').FREE_MODELS;
    return list;
  }

  function proxyId() {
    if (!proxyManager || typeof proxyManager.activeProxyId !== 'function') return null;
    try {
      return proxyManager.activeProxyId();
    } catch (error) {
      return null;
    }
  }

  function recordRequest(entry) {
    if (!repo || !repo.requestLog) return;
    try {
      repo.requestLog.insert({ ts: Date.now(), ...entry });
    } catch (error) {
      logger.warn('[v1] failed to record request log', { error: error.message });
    }
  }

  function observeRequest({ kind, stream, startedAt, queueMs, upstreamMs, status, errorCode, keyId, retryCount }) {
    const totalMs = Date.now() - startedAt;
    metrics.observe('total_ms', totalMs, { kind });
    if (queueMs != null) metrics.observe('queue_wait_ms', queueMs, { lane: kind });
    if (upstreamMs != null) metrics.observe('upstream_ms', upstreamMs, { lane: kind });
    metrics.inc('requests_total', { lane: kind, status: `${Math.floor(status / 100)}xx` });
    recordRequest({
      path: kind === 'image' ? '/v1/images/generations' : '/v1/chat/completions',
      kind,
      stream: stream ? 1 : 0,
      status,
      queue_ms: queueMs == null ? null : Math.round(queueMs),
      upstream_ms: upstreamMs == null ? null : Math.round(upstreamMs),
      total_ms: totalMs,
      client_wait_ms: null,
      key_id: keyId || null,
      proxy_id: proxyId(),
      error_code: errorCode || null,
      retry_count: retryCount || 0,
    });
    const slowMs = Number(config.value('log.slowRequestMs')) || 10000;
    if (totalMs >= slowMs) {
      logger.info('[slow] request exceeded threshold', {
        kind,
        stream: !!stream,
        totalMs,
        queueMs: queueMs == null ? null : Math.round(queueMs),
        upstreamMs: upstreamMs == null ? null : Math.round(upstreamMs),
        writeMs: Math.max(0, totalMs - (queueMs || 0) - (upstreamMs || 0)),
      });
    }
    return totalMs;
  }

  function statusOf(error) {
    if (!error) return 500;
    if (error instanceof CircuitOpenError) return 503;
    const status = Number(error.status);
    if (Number.isFinite(status) && status >= 400 && status <= 599) return status;
    if (error.code === 'ERR_UPSTREAM_TIMEOUT') return 504;
    if (error.code === 'ERR_CIRCUIT_OPEN') return 503;
    if (error.code === 'ERR_QUEUE_TIMEOUT' || error.code === 'ERR_QUEUE_FULL') return 429;
    return 502;
  }

  function sendError(res, error, extraHeaders = {}) {
    const status = statusOf(error);
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (value != null) res.set(name, String(value));
    }
    if (error && error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    if (error && error.queueDepth != null) res.set('X-Queue-Depth', String(error.queueDepth));
    res.status(status).json({
      error: {
        message: (error && error.message) || String(error),
        type:
          status === 401
            ? 'authentication_error'
            : status === 429
              ? 'rate_limit_error'
              : status === 400 || status === 404 || status === 422
                ? 'invalid_request_error'
                : status === 503
                  ? 'service_unavailable'
                  : 'upstream_error',
        param: null,
        code: (error && error.code) || 'ERR_UPSTREAM',
      },
    });
  }

  /* ------------------------------ /health 等 ------------------------------ */

  router.get('/v1/models', (req, res) => {
    const data = modelList().map((model) => ({
      id: model.id,
      object: 'model',
      created: 0,
      owned_by: model.provider || 'duck.ai',
      // 扩展字段（OpenAI 客户端会忽略未知字段）：便于客户端区分 chat / image
      kind: model.kind || (model.imageGeneration ? 'image-capable' : 'chat'),
      image_generation: !!model.imageGeneration,
      web_search: !!model.webSearch,
      ...(model.kind === 'image'
        ? {
            endpoints: ['/v1/images/generations', '/v1/images/edits', '/v1/chat/completions'],
            sizes: model.sizes || null,
            aspect_ratios: model.aspectRatios || null,
            max_images: model.maxImages || 1,
            supports_edits: !!model.supportsEdits,
          }
        : {}),
    }));
    res.json({ object: 'list', data });
  });

  router.get('/models', (req, res) => {
    res.json({
      ok: true,
      default: cfg().defaultModel,
      free: freeModelList(),
      models: modelList().map((model) => ({
        id: model.id,
        name: model.name,
        kind: model.kind || 'chat',
        provider: model.provider,
        imageGeneration: model.imageGeneration,
        webSearch: model.webSearch,
        reasoningEfforts: model.reasoningEfforts,
        ...(model.kind === 'image'
          ? {
              sizes: model.sizes || null,
              aspectRatios: model.aspectRatios || null,
              maxImages: model.maxImages || 1,
              supportsEdits: !!model.supportsEdits,
              description: model.description || null,
            }
          : {}),
      })),
    });
  });

  /* --------------------------- 图片落盘（含元数据） --------------------------- */

  async function persistImages(images, prefix, includeBase64, meta = {}) {
    await fsp.mkdir(outputDir(), { recursive: true });
    const saved = [];
    for (const image of images) {
      const bytes = Buffer.from(image.b64Image, 'base64');
      const mimeType = detectImageMime(bytes) || 'image/jpeg';
      const name = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${imageExtension(mimeType)}`;
      await fsp.writeFile(path.join(outputDir(), name), bytes);
      const item = { name, url: `/files/${name}`, mimeType, bytes: bytes.length };
      if (includeBase64) item.base64 = bytes.toString('base64');
      saved.push(item);

      if (repo && repo.images) {
        let size = { width: null, height: null };
        try {
          size = imageDimensions(bytes) || size;
        } catch (error) {
          /* 尺寸解析失败不影响落盘 */
        }
        try {
          repo.images.insert({
            file: name,
            prompt: meta.prompt || '',
            model: meta.model || null,
            width: size.width,
            height: size.height,
            key_id: meta.keyId || null,
            proxy_id: meta.proxyId || null,
            created_at: Date.now(),
            bytes: bytes.length,
            mime: mimeType,
            duration_ms: meta.durationMs || null,
          });
        } catch (error) {
          logger.warn('[images] failed to record metadata', { file: name, error: error.message });
        }
      }
    }
    return saved;
  }

  /* --------------------------------- chat --------------------------------- */

  router.post(
    '/v1/chat/completions',
    route(async (req, res) => {
      const startedAt = Date.now();
      const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
      const sourceMessages = Array.isArray(body.messages) ? body.messages : [];
      if (sourceMessages.length === 0) {
        throw httpError(400, 'ERR_BAD_REQUEST', 'messages is required');
      }

      const tools = openai.normalizeOpenAITools(body.tools);
      const toolChoice = openai.openAIToolChoice(body.tool_choice, tools);
      const useTools = tools.length > 0 && toolChoice.mode !== 'none';
      const { messages, hintName, instructionLength } = await openai.openAIChatParams(
        sourceMessages,
        tools,
        toolChoice,
      );
      const model = openai.openAIModel(body.model);
      const options = openai.chatOptions({ ...body, model });
      const effort = body.reasoning_effort || body.reasoningEffort;
      if (effort) options.reasoningEffort = effort;
      if (useTools) {
        options.canUseTools = false;
        if (body.web_search === undefined) options.canUseWebSearch = false;
      } else if (body.web_search !== undefined) {
        options.canUseWebSearch = Boolean(body.web_search);
      }
      const params = { ...options, messages };
      const id = openai.openAIChatId();
      const created = Math.floor(Date.now() / 1000);
      const promptText = messages.map((message) => openai.contentText(message.content)).join('\n');
      const stream = body.stream === true;
      const keyId = req.apiKeyId || null;
      const includeUsage = !!(body.stream_options && body.stream_options.include_usage);

      // 图片专用模型（如 gpt-image-2）走 chat 接口：把最后一条 user 消息当 prompt 出图。
      if (
        require('../models').isImageModel(model) ||
        require('../models').isImageModel(require('../models').normalizeModelId(model))
      ) {
        const lastUser = [...sourceMessages].reverse().find((message) => String(message.role || '') === 'user');
        const imagePrompt = lastUser ? openai.openAIContent(lastUser.content).text.trim() : '';
        const imageRefs = [];
        if (lastUser) imageRefs.push(...openai.openAIContent(lastUser.content).images);
        return chatWithImageModel(req, res, {
          startedAt,
          prompt: imagePrompt || '生成一张图片',
          model,
          keyId,
          id: openai.openAIChatId(),
          created: Math.floor(Date.now() / 1000),
          ratio: openai.normalizeAspectRatio(body.aspect_ratio || body.size || ''),
          count: Math.min(4, Math.max(1, Number(body.n || 1))),
          references: imageRefs,
        });
      }


      const clientGone = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) clientGone.abort();
      };
      res.on('close', onClose);

      // 熔断在入队之前判断：整体不可用时快速失败，不占用队列
      try {
        breaker.allow();
      } catch (error) {
        res.removeListener('close', onClose);
        observeRequest({
          kind: 'chat',
          stream,
          startedAt,
          queueMs: 0,
          upstreamMs: 0,
          status: 503,
          errorCode: error.code,
          keyId,
        });
        return sendError(res, error);
      }

      if (!stream) {
        try {
          const { result, queueMs, upstreamMs } = await scheduler.run(
            { lane: 'chat', keyId, label: `${req.id} chat`, signal: clientGone.signal },
            async (ctx) => {
              const deadline = new UpstreamDeadline({
                connectMs: config.value('timeouts.connectMs'),
                firstByteMs: config.value('timeouts.firstByteMs'),
                idleMs: config.value('timeouts.idleMs'),
                totalMs: config.value('timeouts.totalMs'),
                label: `${req.id} chat`,
              });
              const upstreamStarted = Date.now();
              try {
                const value = await withRetry(
                  () => runner.chat({ ...params, signal: deadline.signal }),
                  {
                    max: Number(config.value('retry.max')) || 0,
                    baseMs: Number(config.value('retry.baseMs')) || 500,
                    maxMs: Number(config.value('retry.maxMs')) || 8000,
                    signal: deadline.signal,
                    label: 'chat',
                    shouldRetry: (error) => isRetriable(error),
                  },
                );
                deadline.firstByte();
                breaker.recordSuccess();
                metrics.observe('ttfb_ms', Date.now() - upstreamStarted, { lane: 'chat' });
                return { result: value, queueMs: ctx.waited, upstreamMs: Date.now() - upstreamStarted };
              } catch (error) {
                deadline.clear();
                if (!isClientError(error)) breaker.recordFailure();
                metrics.inc('upstream_errors_total', { code: (error && error.code) || 'ERR_UPSTREAM' });
                throw error;
              } finally {
                deadline.clear();
              }
            },
          );

          const toolCalls = [];
          let content;
          if (useTools) {
            let accumulated = '';
            const parser = new openai.OpenAIToolStream({
              tools,
              onText(value) {
                accumulated += value;
              },
              onToolCall(calls) {
                toolCalls.push(...calls);
              },
            });
            parser.push(result.text || '');
            parser.end();
            content = accumulated;
          } else {
            content = result.text || '';
          }

          // 响应头必须在写出 body 之前设置
          const totalMs = Date.now() - startedAt;
          res.set('X-Queue-Ms', String(Math.round(queueMs)));
          res.set('X-Upstream-Ms', String(Math.round(upstreamMs)));
          res.set('X-Total-Ms', String(totalMs));

          if (toolCalls.length > 0) {
            res.json({
              id,
              object: 'chat.completion',
              created,
              model,
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: content || null,
                    tool_calls: openai.openAIToolCalls(toolCalls),
                  },
                  finish_reason: 'tool_calls',
                },
              ],
              usage: openai.openAIUsage(promptText, result.text || content),
            });
          } else {
            res.json({
              id,
              object: 'chat.completion',
              created,
              model,
              choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
              usage: openai.openAIUsage(promptText, content),
            });
          }
          observeRequest({
            kind: 'chat',
            stream: false,
            startedAt,
            queueMs,
            upstreamMs,
            status: 200,
            keyId,
          });
          return;
        } catch (error) {
          // 注意：上游失败已在 scheduler task 内计入熔断器；这里只处理
          // 入队失败（队列满/超时）与客户端断开，避免错误率被双计。
          const status = statusOf(error);
          observeRequest({
            kind: 'chat',
            stream: false,
            startedAt,
            queueMs: error.queueMs || null,
            upstreamMs: null,
            status,
            errorCode: error.code,
            keyId,
          });
          if (res.headersSent) return;
          return sendError(res, error);
        } finally {
          res.removeListener('close', onClose);
        }
      }

      /* ------------------------------ 流式 ------------------------------ */
      try {
        await scheduler.run(
          { lane: 'chat', keyId, label: `${req.id} chat(stream)`, signal: clientGone.signal },
          async (ctx) => {
            const writer = new SseWriter(res, {
              clientWriteMs: config.value('timeouts.clientWriteMs'),
              pingMs: config.value('stream.pingMs'),
              label: 'chat',
              onAbort: () => clientGone.abort(),
            });
            const deadline = new UpstreamDeadline({
              connectMs: config.value('timeouts.connectMs'),
              firstByteMs: config.value('timeouts.firstByteMs'),
              idleMs: config.value('timeouts.idleMs'),
              totalMs: config.value('timeouts.totalMs'),
              label: `${req.id} chat(stream)`,
            });
            const abortUpstream = () => {
              deadline.cancel('client closed');
            };
            const closeWatcher = () => {
              if (!res.writableEnded) abortUpstream();
            };
            res.on('close', closeWatcher);

            let committed = false;
            let text = '';
            let retryCount = 0;
            const toolCalls = [];

            const writeChunk = (payload) => {
              if (committed && payload.choices && payload.choices[0] && payload.choices[0].delta) {
                const delta = payload.choices[0].delta;
                if (delta.content || delta.reasoning_content || delta.tool_calls) committed = true;
              }
              writer.writeData(payload).catch(() => {});
            };
            const chunk = (delta, finishReason = null) => ({
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta, finish_reason: finishReason }],
            });

            const parser = useTools
              ? new openai.OpenAIToolStream({
                  tools,
                  onText(value) {
                    if (!value) return;
                    text += value;
                    writeChunk(chunk({ content: value }));
                  },
                  onToolCall(calls) {
                    toolCalls.push(...calls);
                  },
                })
              : null;

            res.status(200).set({
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
            });
            res.set('X-Queue-Ms', String(Math.round(ctx.waited)));
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
            logger.info('[chat] stream start', {
              model,
              tools: tools.length,
              hint: hintName || '-',
              instruction: instructionLength,
              queueMs: Math.round(ctx.waited),
            });
            writeChunk(chunk({ role: 'assistant', content: '' }));

            const upstreamStarted = Date.now();
            let upstreamMs = 0;
            let firstByteAt = 0;
            try {
              const result = await withRetry(
                () =>
                  runner.chat({
                    ...params,
                    signal: deadline.signal,
                    onText(delta) {
                      if (!firstByteAt) {
                        firstByteAt = Date.now();
                        deadline.firstByte();
                        metrics.observe('ttfb_ms', firstByteAt - upstreamStarted, { lane: 'chat' });
                      } else {
                        deadline.touch();
                      }
                      if (parser) parser.push(delta);
                      else if (delta) {
                        text += delta;
                        writeChunk(chunk({ content: delta }));
                      }
                    },
                    onReasoning(delta) {
                      if (delta) writeChunk(chunk({ reasoning_content: delta }));
                    },
                  }),
                {
                  max: Number(config.value('retry.max')) || 0,
                  baseMs: Number(config.value('retry.baseMs')) || 500,
                  maxMs: Number(config.value('retry.maxMs')) || 8000,
                  signal: deadline.signal,
                  label: 'chat-stream',
                  // 已经 flush 给客户端的流式响应禁止重试（需求 §2.4）
                  get streamingCommitted() {
                    return committed || !writer.writable;
                  },
                  shouldRetry: (error) => isRetriable(error, { streamingCommitted: committed }),
                  onRetry: () => {
                    retryCount += 1;
                  },
                },
              );
              upstreamMs = Date.now() - upstreamStarted;
              breaker.recordSuccess();
              if (parser) parser.end();
              if (!text && toolCalls.length === 0 && result.text) {
                text = result.text;
                writeChunk(chunk({ content: text }));
              }
              if (toolCalls.length > 0) {
                for (let index = 0; index < toolCalls.length; index += 1) {
                  const call = toolCalls[index];
                  writeChunk(
                    chunk({
                      tool_calls: [
                        {
                          index,
                          id: call.id || openai.openAIToolCallId(),
                          type: 'function',
                          function: { name: call.name, arguments: call.arguments },
                        },
                      ],
                    }),
                  );
                }
                writeChunk(chunk({}, 'tool_calls'));
              } else {
                writeChunk(chunk({}, 'stop'));
              }
              if (includeUsage) {
                writeChunk({
                  id,
                  object: 'chat.completion.chunk',
                  created,
                  model,
                  choices: [],
                  usage: openai.openAIUsage(promptText, text),
                });
              }
              await writer.writeRaw('data: [DONE]\n\n').catch(() => {});
              await writer.end();
              observeRequest({
                kind: 'chat',
                stream: true,
                startedAt,
                queueMs: ctx.waited,
                upstreamMs,
                status: 200,
                keyId,
                retryCount,
              });
            } catch (error) {
              if (!isClientError(error)) breaker.recordFailure();
              metrics.inc('upstream_errors_total', { code: (error && error.code) || 'ERR_UPSTREAM' });
              const status = statusOf(error);
              const errorPayload = {
                error: {
                  message: (error && error.message) || String(error),
                  type: status === 429 ? 'rate_limit_error' : 'server_error',
                  code: (error && error.code) || 'ERR_SERVER',
                },
              };
              if (writer.writable) {
                await writer.writeData(errorPayload).catch(() => {});
                await writer.writeRaw('data: [DONE]\n\n').catch(() => {});
                await writer.end();
              } else {
                await writer.abortWith(error);
              }
              observeRequest({
                kind: 'chat',
                stream: true,
                startedAt,
                queueMs: ctx.waited,
                upstreamMs: upstreamMs || Date.now() - upstreamStarted,
                status,
                errorCode: error.code,
                keyId,
                retryCount,
              });
            } finally {
              deadline.clear();
              res.removeListener('close', closeWatcher);
            }
            return true;
          },
        );
      } catch (error) {
        // 入队失败（队列满/排队超时/熔断/客户端断开）：此时还没写过任何响应
        const status = statusOf(error);
        if (!isClientError(error)) {
          observeRequest({
            kind: 'chat',
            stream: true,
            startedAt,
            queueMs: null,
            upstreamMs: null,
            status,
            errorCode: error.code,
            keyId,
          });
        }
        if (!res.headersSent && !res.writableEnded) {
          if (error.code === 'ERR_QUEUE_FULL' || error.code === 'ERR_QUEUE_TIMEOUT' || error.code === 'ERR_RATE_LIMITED') {
            res.set('X-Queue-Depth', String(error.queueDepth == null ? scheduler.snapshot().queueDepth : error.queueDepth));
            return sendError(res, error, { 'Retry-After': error.retryAfter });
          }
          return sendError(res, error);
        }
      } finally {
        res.removeListener('close', onClose);
      }
    }),
  );

  /* -------------------------------- images -------------------------------- */

  /**
   * 图片主流程（生成 / 改图 / chat 里指定图片模型，三种接口共用）。
   * 返回 { saved:[{name,url,mimeType,bytes,base64?}], text, queueMs, upstreamMs }。
   */
  async function runImage({
    req,
    prompt,
    model,
    count,
    ratio,
    references,
    keyId,
    includeBase64,
    signal,
  }) {
    const finalPrompt = openai.withAspectRatio(prompt, ratio);
    const normalized = await Promise.all((references || []).map(openai.normalizeReferenceInput));
    const createImagePart = require('./../index').createImagePart;
    const parts = normalized.map((item) => createImagePart(item));
    logger.info('[image] start', {
      id: req.id,
      model,
      count,
      ratio: ratio || 'auto',
      refs: parts.length,
      prompt: short(prompt),
    });

    const { results, queueMs, upstreamMs } = await scheduler.run(
      { lane: 'image', keyId, label: `${req.id} image`, signal },
      async (ctx) => {
        const deadline = new UpstreamDeadline({
          connectMs: config.value('timeouts.connectMs'),
          firstByteMs: config.value('timeouts.firstByteMs'),
          idleMs: config.value('timeouts.idleMs'),
          totalMs: config.value('timeouts.totalImageMs'),
          label: `${req.id} image`,
        });
        const upstreamStarted = Date.now();
        const out = [];
        try {
          for (let index = 0; index < count; index += 1) {
            out.push(
              await imageWithRetry(req, `${req.id} image#${index + 1}`, () =>
                runner.generateImage(finalPrompt, {
                  ...openai.chatOptions({ model }),
                  ...(parts.length ? { images: parts } : {}),
                  signal: deadline.signal,
                }),
              ),
            );
            deadline.touch();
          }
          breaker.recordSuccess();
          return { results: out, queueMs: ctx.waited, upstreamMs: Date.now() - upstreamStarted };
        } catch (error) {
          if (!isClientError(error)) breaker.recordFailure();
          metrics.inc('upstream_errors_total', { code: (error && error.code) || 'ERR_UPSTREAM' });
          throw error;
        } finally {
          deadline.clear();
        }
      },
    );

    const images = results.flatMap((result) => result.images || []);
    if (images.length === 0) {
      const policy = openai.upstreamPolicyReason(results);
      if (policy) {
        logger.info('[image] blocked by upstream policy', { reason: short(policy, 180) });
        throw httpError(451, 'ERR_UPSTREAM_POLICY', '图片生成被上游内容策略拒绝，请调整提示词后重试');
      }
      throw httpError(502, 'ERR_NO_IMAGE', 'no image was generated');
    }
    const saved = await persistImages(images, 'gen', includeBase64, {
      prompt,
      model: require('../models').normalizeModelId(model),
      keyId,
      proxyId: proxyId(),
      durationMs: upstreamMs,
    });
    const text = results
      .map((result) => result.text || '')
      .filter(Boolean)
      .join('\n');
    return { saved, text, queueMs, upstreamMs };
  }

  function imageErrorOf(error) {
    const status = statusOf(error);
    return {
      status,
      body: {
        error: {
          message: (error && error.message) || String(error),
          type: status === 429 ? 'rate_limit_error' : status === 451 ? 'invalid_request_error' : 'upstream_error',
          param: null,
          code: (error && error.code) || 'ERR_UPSTREAM',
        },
      },
    };
  }

  /** POST /v1/images/generations —— 纯文本出图（OpenAI 兼容）。 */
  router.post(
    '/v1/images/generations',
    route(async (req, res) => {
      const startedAt = Date.now();
      const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) throw httpError(400, 'ERR_BAD_REQUEST', 'prompt is required');
      const references = openai.imageInputs(req);
      openai.assertReferenceLimit(references);
      // 图片接口：别名（image-2 / gpt-image / dall-e-3 …）统一解析成规范 id gpt-image-2
      const model = require('../models').resolveImageModel(body.model);
      const responseFormat = body.response_format === 'b64_json' ? 'b64_json' : 'url';
      const ratio =
        openai.normalizeAspectRatio(body.aspect_ratio || body.aspectRatio || body.ratio) ||
        openai.sizeToRatio(body.size);
      const keyId = req.apiKeyId || null;
      const count = Math.min(4, Math.max(1, Number(body.n || 1)));

      const clientGone = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) clientGone.abort();
      };
      res.on('close', onClose);
      try {
        breaker.allow();
      } catch (error) {
        res.removeListener('close', onClose);
        observeRequest({
          kind: 'image',
          stream: false,
          startedAt,
          queueMs: 0,
          upstreamMs: 0,
          status: 503,
          errorCode: error.code,
          keyId,
        });
        return sendError(res, error);
      }

      try {
        const { saved, text, queueMs, upstreamMs } = await runImage({
          req,
          prompt,
          model,
          count,
          ratio,
          references,
          keyId,
          includeBase64: responseFormat === 'b64_json' || openai.wantsBase64(req, cfg().includeBase64Default),
          signal: clientGone.signal,
        });
        const data = saved.map((item) =>
          responseFormat === 'b64_json' ? { b64_json: item.base64 || '' } : { url: publicUrl(req, item.url) },
        );
        const payload = { created: Math.floor(Date.now() / 1000), data };
        if (text) payload.revised_prompt = text;
        res.json(payload);
        observeRequest({ kind: 'image', stream: false, startedAt, queueMs, upstreamMs, status: 200, keyId });
      } catch (error) {
        observeRequest({
          kind: 'image',
          stream: false,
          startedAt,
          queueMs: null,
          upstreamMs: null,
          status: statusOf(error),
          errorCode: error.code,
          keyId,
        });
        if (!res.headersSent) sendError(res, error);
      } finally {
        res.removeListener('close', onClose);
      }
    }),
  );

  /**
   * POST /v1/images/edits —— 改图（OpenAI 兼容）。
   * 支持两种客户端：
   *   - JSON：{"image":"<base64|data-url|公网URL>" | "images":[...], "prompt":"...", ...}
   *   - multipart/form-data：image=<文件>（可多个）+ prompt/model/n/size 等字段
   */
  router.post(
    '/v1/images/edits',
    route(async (req, res) => {
      const startedAt = Date.now();
      let body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
      let references = [];

      if (isMultipart(req)) {
        const parsed = await parseMultipartBody(req);
        body = parsed.fields;
        references = parsed.files.map((file) => file.data);
      } else if (Buffer.isBuffer(req.body)) {
        references = [req.body];
      }

      const jsonImages = [];
      if (body.image !== undefined) jsonImages.push(body.image);
      if (Array.isArray(body.images)) jsonImages.push(...body.images);
      for (const item of jsonImages) {
        references.push(openai.asImageInput(item));
      }
      if (references.length === 0) throw httpError(400, 'ERR_BAD_IMAGE', 'image is required');
      openai.assertReferenceLimit(references);

      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) throw httpError(400, 'ERR_BAD_REQUEST', 'prompt is required');
      const model = require('../models').resolveImageModel(body.model);
      const responseFormat = body.response_format === 'b64_json' ? 'b64_json' : 'url';
      const ratio =
        openai.normalizeAspectRatio(body.aspect_ratio || body.aspectRatio || body.ratio) ||
        openai.sizeToRatio(body.size);
      const keyId = req.apiKeyId || null;
      const count = Math.min(4, Math.max(1, Number(body.n || 1)));

      const clientGone = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) clientGone.abort();
      };
      res.on('close', onClose);
      try {
        breaker.allow();
      } catch (error) {
        res.removeListener('close', onClose);
        return sendError(res, error);
      }

      try {
        const { saved, text, queueMs, upstreamMs } = await runImage({
          req,
          prompt,
          model,
          count,
          ratio,
          references,
          keyId,
          includeBase64: responseFormat === 'b64_json' || openai.wantsBase64(req, cfg().includeBase64Default),
          signal: clientGone.signal,
        });
        const data = saved.map((item) =>
          responseFormat === 'b64_json' ? { b64_json: item.base64 || '' } : { url: publicUrl(req, item.url) },
        );
        const payload = { created: Math.floor(Date.now() / 1000), data, model };
        if (text) payload.revised_prompt = text;
        res.json(payload);
        observeRequest({ kind: 'image', stream: false, startedAt, queueMs, upstreamMs, status: 200, keyId });
      } catch (error) {
        observeRequest({
          kind: 'image',
          stream: false,
          startedAt,
          queueMs: null,
          upstreamMs: null,
          status: statusOf(error),
          errorCode: error.code,
          keyId,
        });
        if (!res.headersSent) sendError(res, error);
      } finally {
        res.removeListener('close', onClose);
      }
    }),
  );

  /**
   * 图片模型走 /v1/chat/completions：
   * `model: "gpt-image-2"` 时把最后一条 user 消息当 prompt，出图后按 chat 形状返回
   * （content 里给 markdown 图片，另附 `images` 数组），方便只支持 chat 的客户端调用。
   */
  async function chatWithImageModel(req, res, {
    startedAt,
    prompt,
    model,
    keyId,
    id,
    created,
    ratio,
    count,
    references,
  }) {
    const clientGone = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) clientGone.abort();
    };
    res.on('close', onClose);
    try {
      breaker.allow();
    } catch (error) {
      res.removeListener('close', onClose);
      observeRequest({ kind: 'image', stream: true, startedAt, queueMs: 0, upstreamMs: 0, status: 503, errorCode: error.code, keyId });
      return sendError(res, error);
    }
    try {
      const { saved, text, queueMs, upstreamMs } = await runImage({
        req,
        prompt,
        model,
        count,
        ratio,
        references,
        keyId,
        includeBase64: false,
        signal: clientGone.signal,
      });
      const urls = saved.map((item) => publicUrl(req, item.url));
      const markdown = urls.map((url, index) => `![image ${index + 1}](${url})`).join('\n');
      res.json({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: markdown },
            finish_reason: 'stop',
          },
        ],
        images: saved.map((item, index) => ({
          index,
          url: urls[index],
          file: item.name,
          mime_type: item.mimeType,
          bytes: item.bytes,
        })),
        ...(text ? { revised_prompt: text } : {}),
        usage: openai.openAIUsage(prompt, markdown),
      });
      observeRequest({ kind: 'image', stream: false, startedAt, queueMs, upstreamMs, status: 200, keyId });
    } catch (error) {
      observeRequest({
        kind: 'image',
        stream: false,
        startedAt,
        queueMs: null,
        upstreamMs: null,
        status: statusOf(error),
        errorCode: error.code,
        keyId,
      });
      if (!res.headersSent) sendError(res, error);
    } finally {
      res.removeListener('close', onClose);
    }
  }

  /* ------------------------------ 图片重试 ------------------------------ */

  let lastImageAt = 0;

  function isAnomaly(error) {
    return !!error && (error.status === 418 || error.code === 'ERR_CAPTCHA_UNAVAILABLE');
  }

  async function imageCooldown(label) {
    const cooldownMs = Number(config.value('image.cooldownMs')) || 0;
    const wait = lastImageAt + cooldownMs - Date.now();
    if (wait > 0) {
      logger.debug('[image] cooldown', { label, wait });
      await sleep(wait);
    }
    lastImageAt = Date.now();
  }

  async function imageWithRetry(req, label, task) {
    const maxRetries = Math.max(0, Number(config.value('image.retries')) || 0);
    const retryDelayMs = Math.max(0, Number(config.value('image.retryDelayMs')) || 0);
    let attempt = 0;
    for (;;) {
      await imageCooldown(label);
      try {
        const result = await task();
        lastImageAt = Date.now();
        if (attempt > 0) logger.info('[image] retry succeeded', { label, attempt });
        return result;
      } catch (error) {
        if (!isAnomaly(error) || attempt >= maxRetries) throw error;
        attempt += 1;
        logger.info('[image] anomaly, retrying', {
          label,
          attempt,
          max: maxRetries,
          status: error.status,
          code: error.code,
          delayMs: retryDelayMs,
        });
        await sleep(retryDelayMs);
      }
    }
  }

  /* ------------------------------- 文件读取 ------------------------------- */

  const GENERATED_FILE_RE = /^gen-\d+-[0-9a-f]{8}\.(?:jpg|jpeg|png|webp|gif)$/i;

  router.get('/files/:name', (req, res) => {
    const name = req.params.name;
    if (!GENERATED_FILE_RE.test(name) || name !== path.basename(name)) {
      return res
        .status(404)
        .json({ error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' } });
    }
    res.sendFile(name, { root: outputDir(), dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) {
        res
          .status(404)
          .json({ error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' } });
      }
    });
  });

  function publicUrl(req, pathname) {
    const base = cfg().publicBaseUrl;
    if (base) return `${base.replace(/\/$/, '')}${pathname}`;
    const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
    const host = req.get('x-forwarded-host') || req.get('host') || `127.0.0.1:${cfg().port}`;
    return `${proto}://${host}${pathname}`;
  }

  function isClientError(error) {
    if (!error) return false;
    return (
      error.code === 'ERR_CLIENT_CLOSED' ||
      error.code === 'ERR_SLOW_CLIENT' ||
      error.name === 'ClientClosedError' ||
      error.name === 'SlowClientError' ||
      error.name === 'AbortError'
    );
  }

  router.__persistImages = persistImages;
  router.__runImage = runImage;
  return router;
}

/**
 * 公开图片路由：`GET /files/:name` 不带 API Key 也能访问（默认开启）。
 *
 * 为什么安全：文件名是 `gen-<时间戳>-<8 位随机 hex>.<扩展名>`，不可枚举；
 * 且只允许该正则 + basename，杜绝路径穿越。若在配置中心把
 * `image.publicUrls` 关掉，这里直接 next()，由鉴权后的 /v1 路由兜住。
 */
function createPublicFilesRouter(deps = {}) {
  const express = require('express');
  const router = express.Router();
  const { config } = deps;
  const GENERATED_FILE_RE = /^gen-\d+-[0-9a-f]{8}\.(?:jpg|jpeg|png|webp|gif)$/i;

  router.get('/files/:name', (req, res, next) => {
    let enabled = true;
    try {
      enabled = config.get().imagePublicUrls !== false;
    } catch (error) {
      enabled = true;
    }
    if (!enabled) return next();
    const name = req.params.name;
    if (!GENERATED_FILE_RE.test(name) || name !== path.basename(name)) {
      return res.status(404).json({
        error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' },
      });
    }
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.sendFile(name, { root: config.get().outputDir, dotfiles: 'deny' }, (error) => {
      if (error && !res.headersSent) {
        res.status(404).json({
          error: { message: 'file not found', type: 'invalid_request_error', code: 'ERR_NOT_FOUND' },
        });
      }
    });
  });

  return router;
}

module.exports = { createV1Router, createPublicFilesRouter };
