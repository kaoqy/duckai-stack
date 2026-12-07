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

/** 是否图片专用模型（决定走 image lane 而不是 chat lane）。 */
function isImageModel(model) {
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id) return false;
  const found = MODELS.find((item) => item.id === id);
  return !!(found && found.kind === 'image');
}

module.exports = { MODELS, FREE_MODELS, IMAGE_MODELS, DEFAULT_MODEL, resolveModel, findModel, isImageModel };
