'use strict';

/**
 * OpenAI 契约层的纯函数（从原 server.js 逐字迁移，禁止改动行为）。
 *
 * 迁移时只做了两件事：
 *  1. 把 `DEFAULT_MODEL_NAME` 改成读 config（默认模型可配）；
 *  2. `wantsBase64()` 的默认值改成入参，方便测试。
 * 其余逻辑与原实现保持一致：tool_call 标签解析、图片输入校验、SSRF 防护、
 * usage 估算、tool 选择启发式等，一律不动。
 */

const crypto = require('node:crypto');
const net = require('node:net');
const dns = require('node:dns').promises;
const { detectImageMime, findModel } = require('./index');
const config = require('./config');

/* ------------------------------- 通用小工具 ------------------------------- */

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function short(value, limit = 160) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text == null) return '';
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function route(handler) {
  return (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(next);
  };
}

function chatOptions(body) {
  const source = body && !Buffer.isBuffer(body) ? body : {};
  const options = { model: source.model || DEFAULT_MODEL_NAME };
  for (const key of ['reasoningEffort', 'canUseTools', 'canUseWebSearch', 'canUseApproxLocation', 'metadata']) {
    if (source[key] !== undefined) options[key] = source[key];
  }
  if (source.webSearch !== undefined) options.canUseWebSearch = Boolean(source.webSearch);
  if (source.system_as_user !== undefined) options.systemAsUser = Boolean(source.system_as_user);
  if (process.env.SYSTEM_AS_USER === '1') options.systemAsUser = true;
  return options;
}

/* --------------------------- OpenAI tool-call 解析 --------------------------- */

/* --------------------------- OpenAI tool-call parsing --------------------------- */

const OPENAI_TOOL_OPEN = '<__tool_call>';
const OPENAI_TOOL_CLOSE = '</__tool_call>';
const OPENAI_TOOL_TAGS = [
  [OPENAI_TOOL_OPEN.toLowerCase(), OPENAI_TOOL_CLOSE.toLowerCase()],
  ['<tool_call>', '</tool_call>'],
  ['<toolcall>', '</toolcall>'],
];
const OPENAI_TOOL_OPEN_TAGS = OPENAI_TOOL_TAGS.map(([open]) => open);
const OPENAI_TOOL_CLOSE_TAGS = OPENAI_TOOL_TAGS.map(([, close]) => close);

function longestSuffixPrefix(text, tags) {
  const lower = text.toLowerCase();
  let max = 0;
  for (const tag of tags) max = Math.max(max, tag.length - 1);
  const limit = Math.min(lower.length, max);
  for (let size = limit; size > 0; size -= 1) {
    const suffix = lower.slice(-size);
    if (tags.some((tag) => tag.startsWith(suffix))) return size;
  }
  return 0;
}

function parseToolPayload(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch (error) {}
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try {
      return JSON.parse(fence[1].trim());
    } catch (error) {}
  }
  const start = trimmed.search(/[[{]/);
  if (start !== -1) {
    for (let end = trimmed.length; end > start; end -= 1) {
      try {
        return JSON.parse(trimmed.slice(start, end));
      } catch (error) {}
    }
  }
  return null;
}

function parseOpenAIToolCalls(text, toolNames) {
  const payload = parseToolPayload(text);
  if (payload == null) return [];
  const calls = [];
  const push = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const fn = entry.function && typeof entry.function === 'object' ? entry.function : entry;
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name || (toolNames.size > 0 && !toolNames.has(name))) return;
    let args = fn.arguments !== undefined ? fn.arguments : entry.arguments;
    if (args === undefined || args === null) args = {};
    if (typeof args === 'string') {
      const raw = args.trim();
      if (!raw) args = '{}';
      else {
        try {
          args = JSON.stringify(JSON.parse(raw));
        } catch (error) {
          return;
        }
      }
    } else {
      args = JSON.stringify(args);
    }
    calls.push({ name, arguments: args });
  };
  const walk = (value) => {
    if (!value) return;
    if (Array.isArray(value)) return value.forEach(walk);
    if (typeof value !== 'object') return;
    if (Array.isArray(value.tool_calls)) return value.tool_calls.forEach(walk);
    if (value.tool_call) return walk(value.tool_call);
    push(value);
  };
  walk(payload);
  return calls;
}

class OpenAIToolStream {
  constructor({ tools = [], onText, onToolCall } = {}) {
    this.toolNames = new Set(tools.map((tool) => tool.function && tool.function.name).filter(Boolean));
    this.onText = onText || (() => {});
    this.onToolCall = onToolCall || (() => {});
    this.pending = '';
    this.inside = false;
    this.body = '';
    this.openTag = '';
  }

  push(chunk) {
    if (!chunk) return;
    this.pending += String(chunk);
    this.drain(false);
  }

  end() {
    this.drain(true);
    if (this.inside) {
      this.onText(this.openTag + this.body + this.pending);
      this.pending = '';
      this.inside = false;
      this.body = '';
      this.openTag = '';
    } else if (this.pending) {
      this.onText(this.pending);
      this.pending = '';
    }
  }

  drain(final) {
    while (true) {
      const lower = this.pending.toLowerCase();
      if (this.inside) {
        let found = null;
        for (const close of OPENAI_TOOL_CLOSE_TAGS) {
          const index = lower.indexOf(close);
          if (index !== -1 && (!found || index < found.index)) found = { index, close };
        }
        if (found) {
          const closeRaw = this.pending.slice(found.index, found.index + found.close.length);
          this.body += this.pending.slice(0, found.index);
          this.pending = this.pending.slice(found.index + found.close.length);
          this.flushTool(this.openTag + this.body + closeRaw);
          continue;
        }
        if (final) {
          this.body += this.pending;
          this.pending = '';
        } else {
          const keep = longestSuffixPrefix(this.pending, OPENAI_TOOL_CLOSE_TAGS);
          if (keep < this.pending.length) {
            this.body += this.pending.slice(0, this.pending.length - keep);
            this.pending = this.pending.slice(this.pending.length - keep);
          }
        }
        return;
      }
      let found = null;
      for (const open of OPENAI_TOOL_OPEN_TAGS) {
        const index = lower.indexOf(open);
        if (index !== -1 && (!found || index < found.index)) found = { index, open };
      }
      if (found) {
        if (found.index > 0) this.onText(this.pending.slice(0, found.index));
        this.openTag = this.pending.slice(found.index, found.index + found.open.length);
        this.pending = this.pending.slice(found.index + found.open.length);
        this.inside = true;
        this.body = '';
        continue;
      }
      if (final) {
        if (this.pending) this.onText(this.pending);
        this.pending = '';
        return;
      }
      const keep = longestSuffixPrefix(this.pending, OPENAI_TOOL_OPEN_TAGS);
      if (keep < this.pending.length) {
        this.onText(this.pending.slice(0, this.pending.length - keep));
        this.pending = this.pending.slice(this.pending.length - keep);
      }
      return;
    }
  }

  flushTool(raw) {
    const calls = parseOpenAIToolCalls(this.body, this.toolNames);
    this.inside = false;
    this.body = '';
    this.openTag = '';
    if (calls.length) this.onToolCall(calls);
    else this.onText(raw);
  }
}

/* ------------------------------ 工具/内容归一 ------------------------------ */

function normalizeOpenAITools(tools) {
  if (!Array.isArray(tools)) return [];
  const result = [];
  for (const item of tools.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const fn = item.function && typeof item.function === 'object' ? item.function : item;
    if (typeof fn.name !== 'string' || !fn.name.trim()) continue;
    result.push({
      type: 'function',
      function: {
        name: fn.name.trim(),
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters:
          fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      },
    });
  }
  return result;
}

function openAIToolChoice(choice, tools) {
  if (!tools.length) return { mode: 'none' };
  if (choice === 'none') return { mode: 'none' };
  if (choice === 'required') return { mode: 'required' };
  if (choice && typeof choice === 'object') {
    const name = (choice.function && choice.function.name) || choice.name;
    if (typeof name === 'string' && name.trim()) return { mode: 'specific', name: name.trim() };
  }
  return { mode: 'auto' };
}

const TOOL_WORD_SYNONYMS = {
  find: ['search', 'lookup'],
  look: ['search', 'lookup'],
  lookup: ['search', 'find'],
  search: ['find', 'lookup'],
  get: ['fetch', 'retrieve'],
  fetch: ['get', 'retrieve'],
  retrieve: ['get', 'fetch'],
  weather: ['temperature', 'forecast'],
  temperature: ['weather', 'forecast'],
  forecast: ['weather', 'temperature'],
  create: ['make', 'add'],
  make: ['create', 'add'],
  delete: ['remove'],
  remove: ['delete'],
};

function toolMatchScore(tool, text) {
  const fn = tool.function || tool;
  const haystack = String(text || '').toLowerCase();
  if (!haystack) return 0;
  const words = new Set();
  const add = (value) => {
    const parts = String(value || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3);
    for (const word of parts) {
      words.add(word);
      for (const synonym of TOOL_WORD_SYNONYMS[word] || []) words.add(synonym);
    }
  };
  add(fn.name);
  add(fn.description);
  const parameters = fn.parameters && fn.parameters.properties;
  if (parameters && typeof parameters === 'object') Object.keys(parameters).forEach(add);
  let score = 0;
  for (const word of words) {
    if (haystack.includes(word)) score += 1;
  }
  return score;
}

function pickOpenAIToolName(tools, choice, text) {
  if (!tools.length || choice.mode === 'none') return '';
  if (choice.mode === 'specific') {
    const match = tools.find((tool) => (tool.function || tool).name === choice.name);
    return match ? choice.name : '';
  }
  const scored = tools
    .map((tool) => ({ name: (tool.function || tool).name, score: toolMatchScore(tool, text) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score > 0) return scored[0].name;
  if (choice.mode === 'required') return scored[0] ? scored[0].name : '';
  return '';
}

function openAIToolInstruction(tools, choice, hintName, afterToolResult) {
  if (!tools.length || choice.mode === 'none') return '';
  const signatures = tools.map((tool) => {
    const fn = tool.function;
    const schema = fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : {};
    const properties = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    const required = new Set(Array.isArray(schema.required) ? schema.required : []);
    const names = Object.keys(properties).map((name) => (required.has(name) ? name : `${name}?`));
    return `- ${fn.name}(${names.join(', ')})`;
  });
  const lines = [
    'You are a tool-call formatter. Available tools:',
    ...signatures,
    'Call format (exactly one block):',
    `${OPENAI_TOOL_OPEN}{"name":"TOOL_NAME","arguments":{...}}${OPENAI_TOOL_CLOSE}`,
    'Only call a tool when the user explicitly asks to execute, read, search, edit, fetch, or check something.',
    'Do not call a tool to print, format, summarize, explain, or answer. Never use bash/printf to output an answer.',
    'Never suggest deleting files unless the user explicitly asks.',
  ];
  if (afterToolResult) {
    lines.push(
      'The last message is a tool result. Answer it in plain text. Only call another tool if a follow-up action is clearly required.',
    );
  }
  if (hintName) lines.push(`If this is an action request, use "${hintName}".`);
  lines.push('If no tool is needed, answer normally in plain text without any <__tool_call> tags.');
  return lines.join('\n');
}

function openAIContent(content) {
  const result = { text: '', images: [] };
  if (typeof content === 'string') {
    result.text = content;
    return result;
  }
  if (!Array.isArray(content)) return result;
  const texts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      texts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'input_text') {
      if (typeof part.text === 'string') texts.push(part.text);
      continue;
    }
    if (part.type === 'image_url' || part.type === 'input_image') {
      const url =
        typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url;
      if (url) result.images.push(url);
      continue;
    }
    if (part.type === 'image' && part.image) result.images.push(part.image);
  }
  result.text = texts.join('\n');
  return result;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

/* --------------------------- 图片输入与消息组装 --------------------------- */

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const p = ip.split('.').map(Number);
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return true;
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80')) return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) {
      const v4 = lower.slice('::ffff:'.length);
      if (net.isIPv4(v4)) return isPrivateIp(v4);
    }
    return false;
  }
  return true;
}

async function assertPublicImageHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is required');
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
    return;
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
  }
  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch (error) {
    throw httpError(400, 'ERR_BAD_IMAGE', 'failed to resolve image url host');
  }
  if (!addresses.length) throw httpError(400, 'ERR_BAD_IMAGE', 'failed to resolve image url host');
  for (const entry of addresses) {
    if (isPrivateIp(entry.address)) throw httpError(400, 'ERR_BAD_IMAGE', 'image url host is not allowed');
  }
}

async function openAIImageInput(url) {
  const value = String(url || '').trim();
  if (!value) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image url');
  if (/^data:image\//i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      throw httpError(400, 'ERR_BAD_IMAGE', 'invalid image url');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw httpError(400, 'ERR_BAD_IMAGE', 'unsupported image url scheme');
    }
    await assertPublicImageHost(parsed.hostname);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(parsed.href, { signal: controller.signal, redirect: 'manual' });
      if (response.status >= 300 && response.status < 400) {
        throw httpError(400, 'ERR_BAD_IMAGE', 'image url redirects are not allowed');
      }
      if (!response.ok) throw httpError(400, 'ERR_BAD_IMAGE', `failed to fetch image: ${response.status}`);
      const length = Number(response.headers.get('content-length') || 0);
      if (length > 20 * 1024 * 1024) throw httpError(400, 'ERR_BAD_IMAGE', 'image too large');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > 20 * 1024 * 1024) throw httpError(400, 'ERR_BAD_IMAGE', 'image too large');
      const type = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const mime = /^image\//.test(type) ? type : detectImageMime(bytes);
      if (!mime) throw httpError(400, 'ERR_BAD_IMAGE', 'remote url did not return an image');
      return `data:${mime};base64,${bytes.toString('base64')}`;
    } finally {
      clearTimeout(timer);
    }
  }
  return `data:image/jpeg;base64,${value.replace(/\s+/g, '')}`;
}

async function openAIChatParams(sourceMessages, tools, toolChoice) {
  const systemTexts = [];
  const lastSource = sourceMessages[sourceMessages.length - 1];
  const lastRole = lastSource ? String(lastSource.role || 'user') : 'user';
  let lastUserText = '';
  for (let index = sourceMessages.length - 1; index >= 0; index -= 1) {
    const message = sourceMessages[index];
    if (message && String(message.role || '') === 'user') {
      lastUserText = openAIContent(message.content).text;
      break;
    }
  }
  const hintName =
    lastRole === 'tool' || lastRole === 'function' ? '' : pickOpenAIToolName(tools, toolChoice, lastUserText);
  const instruction = openAIToolInstruction(
    tools,
    toolChoice,
    hintName,
    lastRole === 'tool' || lastRole === 'function',
  );
  if (instruction) systemTexts.push(instruction);
  const messages = [];
  let imageCount = 0;
  for (const message of sourceMessages) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || 'user');
    const { text, images: imageUrls } = openAIContent(message.content);
    if (role === 'system' || role === 'developer') {
      if (text.trim()) systemTexts.push(text.trim());
      continue;
    }
    if (role === 'tool' || role === 'function') {
      const id = message.tool_call_id || message.name || '';
      messages.push({ role: 'user', content: `[tool result${id ? ` ${id}` : ''}]\n${text}` });
      continue;
    }
    if (role === 'assistant') {
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      const blocks = calls
        .map((call) => {
          const fn = call && call.function ? call.function : call || {};
          let args = fn.arguments;
          if (typeof args === 'string') {
            try {
              args = JSON.parse(args);
            } catch (error) {}
          }
          return `${OPENAI_TOOL_OPEN}${JSON.stringify({ name: fn.name, arguments: args == null ? {} : args })}${OPENAI_TOOL_CLOSE}`;
        })
        .join('\n');
      messages.push({ role: 'assistant', content: [text, blocks].filter(Boolean).join('\n') });
      continue;
    }
    if (role === 'user') {
      const parts = [];
      if (text) parts.push({ type: 'text', text });
      for (const imageUrl of imageUrls) {
        parts.push({ type: 'image', image: await openAIImageInput(imageUrl) });
        imageCount += 1;
      }
      messages.push({ role: 'user', content: parts.length ? parts : text });
      continue;
    }
    messages.push({ role: 'user', content: text });
  }
  if (hintName) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index].role === 'user') {
        if (Array.isArray(messages[index].content)) {
          messages[index].content.push({ type: 'text', text: `If this is an action request, use the "${hintName}" tool.` });
        } else {
          messages[index].content = `${messages[index].content}\n\nIf this is an action request, use the "${hintName}" tool.`;
        }
        break;
      }
    }
  }
  if (systemTexts.length) {
    messages.unshift({ role: 'system', content: systemTexts.join('\n\n') });
  }
  if (!messages.length) messages.push({ role: 'user', content: '' });
  return { messages, imageCount, hintName, instructionLength: instruction.length };
}

/* -------------------------------- OpenAI 编码 -------------------------------- */

function defaultModelName() {
  try {
    return config.get().defaultModel;
  } catch (error) {
    return 'gpt-6-luna';
  }
}

function openAIModel(requested) {
  const name = typeof requested === 'string' ? requested.trim() : '';
  const fallback = defaultModelName();
  if (!name) return fallback;
  if (findModel(name)) return name;
  return fallback;
}

function openAIChatId() {
  return `chatcmpl-${crypto.randomBytes(12).toString('hex')}`;
}

function openAIToolCallId() {
  return `call_${crypto.randomBytes(12).toString('hex')}`;
}

function estimateTokens(text) {
  return Math.max(0, Math.ceil(String(text || '').length / 4));
}

function openAIUsage(promptText, completionText) {
  const promptTokens = estimateTokens(promptText);
  const completionTokens = estimateTokens(completionText);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

function openAIToolCalls(calls) {
  return calls.map((call) => ({
    id: call.id || openAIToolCallId(),
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }));
}

/* -------------------------------- image helpers -------------------------------- */

function wantsBase64(req, includeBase64Default) {
  const body = req.body && !Buffer.isBuffer(req.body) ? req.body : {};
  if (body.includeBase64 !== undefined) return Boolean(body.includeBase64);
  if (req.query.base64 !== undefined) return req.query.base64 !== '0';
  if (req.method === 'GET') return false;
  return includeBase64Default !== false;
}
function isBufferLike(value) {
  return Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

function asImageInput(item) {
  if (typeof item === 'string') return item;
  if (!item || typeof item !== 'object') return item;
  if (item.type === 'image' && item.image) return item.image;
  if (item.dataUrl) return item.dataUrl;
  if (item.base64) {
    const mimeType = item.mimeType || 'image/jpeg';
    const base64 = String(item.base64).replace(/^data:[^;]+;base64,/, '');
    return `data:${mimeType};base64,${base64}`;
  }
  if (isBufferLike(item.data)) return item.data;
  return item;
}

function imageInputs(req) {
  if (Buffer.isBuffer(req.body)) return [req.body];
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const items = [];
  if (body.image !== undefined) items.push(body.image);
  if (Array.isArray(body.images)) items.push(...body.images);
  return items.filter(Boolean).map(asImageInput);
}

// Only accept Buffer / data URL / public http(s) URL / raw base64.
// Never treat a plain string as a local file path.
async function normalizeReferenceInput(item) {
  if (item == null) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image');
  if (isBufferLike(item)) return item;
  const source = asImageInput(item);
  if (isBufferLike(source)) return source;
  if (typeof source !== 'string') throw httpError(400, 'ERR_BAD_IMAGE', 'unsupported image input');
  const value = source.trim();
  if (!value) throw httpError(400, 'ERR_BAD_IMAGE', 'empty image');
  if (/^data:image\//i.test(value)) return value;
  if (/^https?:\/\//i.test(value)) return openAIImageInput(value);
  return `data:image/jpeg;base64,${value.replace(/\s+/g, '')}`;
}

const MAX_REFERENCE_IMAGES = 3;

function assertReferenceLimit(images) {
  if (images.length > MAX_REFERENCE_IMAGES) {
    throw httpError(400, 'ERR_TOO_MANY_IMAGES', `最多支持 ${MAX_REFERENCE_IMAGES} 张参考图`);
  }
}

function gcd(a, b) {
  a = Math.abs(Math.round(a));
  b = Math.abs(Math.round(b));
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a || 1;
}

function sizeToRatio(size) {
  if (!size || typeof size !== 'string') return '';
  const match = size.trim().match(/^(\d+)\s*[xX*]\s*(\d+)$/);
  if (!match) return '';
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!(width > 0 && height > 0)) return '';
  const factor = gcd(width, height);
  return `${width / factor}:${height / factor}`;
}

function normalizeAspectRatio(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text || text === 'auto') return '';
  const match = text.match(/^(\d+(?:\.\d+)?)\s*[:x/*]\s*(\d+(?:\.\d+)?)$/);
  if (match) {
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (width > 0 && height > 0 && width / height >= 0.2 && width / height <= 5) {
      return `${width}:${height}`;
    }
    return '';
  }
  const ratio = Number(text);
  if (ratio >= 0.2 && ratio <= 5) return String(Math.round(ratio * 1000) / 1000);
  return '';
}

function withAspectRatio(prompt, ratio) {
  if (!ratio) return prompt;
  return `${prompt}\n\nOutput image aspect ratio: ${ratio}.`;
}

/* ------------------------------- 上游策略原因 ------------------------------- */

function upstreamPolicyReason(results) {
  const list = Array.isArray(results) ? results : [results];
  for (const item of list) {
    for (const event of (item && item.events) || []) {
      if (!event || typeof event !== 'object') continue;
      if (
        event.role === 'tool-invocation' &&
        event.state === 'result' &&
        typeof event.result === 'string' &&
        /content policy/i.test(event.result)
      ) {
        return event.result;
      }
      const data = event.data;
      if (data && (data.error === 'content_policy' || /content policy/i.test(String(data.message || '')))) {
        return String(data.message || 'content policy');
      }
    }
  }
  return '';
}
module.exports = {
  httpError,
  short,
  route,
  chatOptions,
  defaultModelName,
  OpenAIToolStream,
  parseOpenAIToolCalls,
  normalizeOpenAITools,
  openAIToolChoice,
  pickOpenAIToolName,
  openAIToolInstruction,
  openAIContent,
  contentText,
  isPrivateIp,
  assertPublicImageHost,
  openAIImageInput,
  openAIChatParams,
  openAIModel,
  openAIChatId,
  openAIToolCallId,
  estimateTokens,
  openAIUsage,
  openAIToolCalls,
  wantsBase64,
  isBufferLike,
  asImageInput,
  imageInputs,
  normalizeReferenceInput,
  assertReferenceLimit,
  MAX_REFERENCE_IMAGES,
  gcd,
  sizeToRatio,
  normalizeAspectRatio,
  withAspectRatio,
  upstreamPolicyReason,
  OPENAI_TOOL_OPEN,
  OPENAI_TOOL_CLOSE,
};
