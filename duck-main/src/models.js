'use strict';

const MODELS = [
  {
    id: 'gpt-6-luna',
    name: 'GPT-6 Luna',
    kind: 'chat',
    provider: 'OpenAI',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: true,
    webSearch: true,
  },
  {
    id: 'gpt-5.4-mini',
    name: 'GPT-5.4 mini',
    kind: 'chat',
    provider: 'OpenAI',
    reasoningEfforts: ['none', 'low', 'medium'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: true,
    webSearch: true,
  },
  {
    id: 'claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    kind: 'chat',
    provider: 'Anthropic',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
  {
    id: 'mistral-small-2603',
    name: 'Mistral Small 4',
    kind: 'chat',
    provider: 'Mistral AI',
    reasoningEfforts: [],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: false,
  },
  {
    id: 'tinfoil/gpt-oss-120b',
    name: 'gpt-oss 120B',
    kind: 'chat',
    provider: 'OpenAI',
    reasoningEfforts: ['low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
  {
    id: 'tinfoil/gemma4-31b',
    name: 'Gemma 4 31B',
    kind: 'chat',
    provider: 'Google',
    reasoningEfforts: ['none', 'low'],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: false,
    webSearch: true,
  },
  {
    // 图片专用模型：可在 /v1/images/generations、/v1/images/edits
    // 以及 /v1/chat/completions（显式指定该 model）三种接口调用。
    id: 'gpt-image-2',
    name: 'GPT Image 2',
    kind: 'image',
    provider: 'OpenAI',
    reasoningEfforts: [],
    tiers: ['Free', 'Plus', 'Pro'],
    imageGeneration: true,
    webSearch: false,
    // 元数据：给 /v1/models、/models 与前台模型选择器展示
    maxImages: 4,
    sizes: ['1024x1024', '1024x1536', '1536x1024', '1024x768', '768x1024', '832x1216'],
    aspectRatios: ['1:1', '2:3', '3:2', '4:3', '3:4'],
    supportsEdits: true,
    supportsReferenceImages: 3,
    outputFormats: ['url', 'b64_json'],
    description: '图片生成与编辑（生成 / 改图 / 参考图），支持 n、size、aspect_ratio、response_format',
  },
];

const FREE_MODELS = MODELS.filter((model) => model.tiers.includes('Free')).map((model) => model.id);
const IMAGE_MODELS = MODELS.filter((model) => model.kind === 'image').map((model) => model.id);
const DEFAULT_MODEL = 'gpt-6-luna';

function resolveModel(model) {
  if (!model) return DEFAULT_MODEL;
  const found = MODELS.find((item) => item.id === model);
  return found ? found.id : model;
}

function findModel(model) {
  return MODELS.find((item) => item.id === model) || null;
}

/**
 * 模型别名归一化。
 * 用户/旧客户端可能传 `image-2`、`image`、`gpt-image`、`dall-e-3` 这类名字，
 * 统一映射到本服务声明的规范 id，避免库里/界面上出现"image-2"这种半截名字。
 */
const MODEL_ALIASES = {
  'image-2': 'gpt-image-2',
  image2: 'gpt-image-2',
  'gpt-image': 'gpt-image-2',
  'gpt-image-1': 'gpt-image-2',
  'gpt-image-latest': 'gpt-image-2',
  'dall-e-3': 'gpt-image-2',
  'dalle-3': 'gpt-image-2',
  'gpt-4o-image': 'gpt-image-2',
  'gpt-4-image': 'gpt-image-2',
};

const IMAGE_FALLBACK_MODEL = 'gpt-image-2';

function normalizeModelId(model) {
  const raw = typeof model === 'string' ? model.trim() : '';
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (MODEL_ALIASES[lower]) return MODEL_ALIASES[lower];
  const found = MODELS.find((item) => item.id.toLowerCase() === lower);
  if (found) return found.id;
  return raw;
}

/** 图片接口用：未知/别名解析成规范图片模型，回落到默认图片模型。 */
function resolveImageModel(model) {
  const normalized = normalizeModelId(model);
  const found = MODELS.find((item) => item.id === normalized);
  if (found && found.kind === 'image') return found.id;
  return IMAGE_FALLBACK_MODEL;
}

/** 人类可读名字（后台/画廊展示用）。 */
function displayNameFor(model) {
  const id = normalizeModelId(model);
  const found = MODELS.find((item) => item.id === id);
  return found ? found.name : id;
}

/** 是否图片专用模型（决定走 image lane 而不是 chat lane）。 */
function isImageModel(model) {
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id) return false;
  const found = MODELS.find((item) => item.id === id);
  return !!(found && found.kind === 'image');
}

module.exports = {
  MODELS,
  FREE_MODELS,
  IMAGE_MODELS,
  DEFAULT_MODEL,
  IMAGE_FALLBACK_MODEL,
  MODEL_ALIASES,
  resolveModel,
  findModel,
  isImageModel,
  normalizeModelId,
  resolveImageModel,
  displayNameFor,
};
