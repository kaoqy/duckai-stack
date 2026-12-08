/**
 * 管理后台 HTTP 客户端（见 docs/CONTRACTS.md §5）。
 * - 同源 cookie 会话：credentials: 'same-origin'
 * - 401 统一广播 admin:unauthorized（App 负责跳 /admin/login）
 * - 错误体形如 {error:{message,code}}，非 2xx 抛 ApiError
 */

export const UNAUTHORIZED_EVENT = 'admin:unauthorized';

export interface ApiErrorBody {
  error?: { message?: string; code?: string; [k: string]: unknown };
  attemptsLeft?: number;
  retryAfter?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: ApiErrorBody;

  constructor(status: number, message: string, code: string, body: ApiErrorBody = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

export interface Bootstrap {
  needsSetup: boolean;
  authed: boolean;
  version: string;
}

export interface AdminKey {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  quota_daily: number | null;
  expires_at: number | null;
  disabled: boolean;
  request_count: number;
  quota_used_today: number;
}

export interface ImageAsset {
  id: string;
  file: string;
  prompt: string;
  model: string;
  width: number;
  height: number;
  key_id: string | number | null;
  proxy_id: string | number | null;
  created_at: number;
}

export interface ProxyHealth {
  ok: boolean;
  latency_ms: number | null;
  checked_at: number | null;
  error: string | null;
  /** 可选：延迟采样历史（mock / 未来后端可提供），用于 sparkline */
  history?: number[];
}

export interface ProxyStats {
  requests: number;
  successRate: number;
  avgLatencyMs: number;
  todayBytes: number;
}

export interface ProxyNode {
  id: string;
  label: string;
  host: string;
  port: number;
  type: string;
  username: string | null;
  weight: number;
  enabled: boolean;
  health: ProxyHealth;
  stats: ProxyStats;
}

export interface UpstreamStat {
  id: string;
  name: string;
  requests: number;
  successRate: number;
}

export interface SeriesPoint {
  t: number;
  requests: number;
  errors: number;
  latencyP95: number;
}

export interface LaneSnapshot {
  active: number;
  waiting: number;
  max: number;
}

export interface Stats {
  window: string;
  requests: number;
  successRate: number;
  p50Ms: number;
  p95Ms: number;
  chatCount: number;
  imageCount: number;
  tokensEst: { value: number; estimated: boolean };
  queueP95Ms: number;
  inflight: number;
  queueDepth: number;
  queueMax: number;
  lanes: { chat: LaneSnapshot; image: LaneSnapshot };
  upstreams: UpstreamStat[];
  series: SeriesPoint[];
}

export interface RequestRow {
  id: string;
  ts: number;
  kind: 'chat' | 'image' | 'other';
  path: string;
  status: number;
  queue_ms: number;
  upstream_ms: number;
  total_ms: number;
  key_id: string | number | null;
  key_name: string | null;
  proxy_id: string | number | null;
  error_code: string | null;
}

export interface LogRow {
  ts: number;
  level: string;
  msg: string;
  fields: Record<string, unknown> | null;
}

export type SettingType = 'int' | 'bool' | 'string' | 'enum';

export interface SettingGroup {
  id: string;
  label: string;
  desc?: string;
}

export interface SettingItem {
  key: string;
  /** 所属分组 id（新接口提供；缺失时前端按 key 前缀降级推导） */
  group?: string;
  type: SettingType;
  value: string | number | boolean;
  default: string | number | boolean;
  min?: number;
  max?: number;
  unit?: string;
  label: string;
  danger?: boolean;
  restart?: boolean;
  live?: boolean;
  env?: boolean;
  source?: 'default' | 'env' | 'db' | 'runtime' | string;
  values?: string[];
  /** 新接口的枚举值别名，与 values 二选一 */
  enumValues?: string[] | null;
  /** 一行说明（新接口提供）：这条配置在做什么 / 改动的影响 */
  hint?: string | null;
}

export interface SettingsResponse {
  groups?: SettingGroup[];
  items: SettingItem[];
}

export interface SettingError {
  key: string;
  message: string;
}

export interface SettingsBatchResult {
  updated: SettingItem[];
  errors: SettingError[];
}

export interface SystemPaths {
  dataDir?: string;
  dbFile?: string;
  outputDir?: string;
  adminDist?: string;
}

export interface SystemInfo {
  version: string;
  nodeVersion: string;
  platform: string;
  pid: number;
  workers: number;
  uptimeMs: number;
  startedAt: number;
  paths?: SystemPaths;
  db?: {
    sizeBytes?: number;
    walBytes?: number;
    writable?: boolean;
    migrations?: number;
  };
  output?: {
    files?: number;
    bytes?: number;
    retention?: {
      days?: number;
      maxFiles?: number;
      sweepMs?: number;
      publicUrls?: boolean;
    };
  };
  memory?: { rssBytes?: number; heapUsedBytes?: number };
  upstream?: {
    mode?: 'socks' | 'croxy' | string;
    proxies?: { total?: number; alive?: number };
    defaultModel?: string;
  };
  captcha?: { url?: string; ok?: boolean; latencyMs?: number | null; error?: string | null };
  keys?: {
    total?: number;
    legacy?: { present?: boolean; source?: string; preview?: string };
  };
}

export interface ModelInfo {
  id: string;
  name?: string;
  kind?: 'chat' | 'image' | string;
  provider?: string;
  imageGeneration?: boolean;
  webSearch?: boolean;
  sizes?: string[] | null;
  aspectRatios?: string[] | null;
  maxImages?: number;
  supportsEdits?: boolean;
  description?: string | null;
}

export interface RetentionSummary {
  outputDir?: string;
  days?: number;
  maxFiles?: number;
  scanned?: number;
  deletedByAge?: number;
  deletedByCount?: number;
  bytesFreed?: number;
  errors?: number;
  durationMs?: number;
  skipped?: string;
  error?: string;
}

export interface SelfCheckItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

export interface SelfCheckResult {
  ok: boolean;
  checkedAt: number;
  checks: SelfCheckItem[];
}

export interface LegacyKey {
  present: boolean;
  source: 'env' | 'file' | 'memory' | string;
  preview: string;
  note?: string;
}

export interface OnboardingStep {
  id: string;
  label: string;
  done: boolean;
  href: string;
  desc?: string;
  snippet?: string;
}

export interface OnboardingState {
  done: boolean;
  items: OnboardingStep[];
}

export interface Paged<T> {
  items: T[];
  total: number;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  /** 登录/初始化接口不触发全局 401 跳转 */
  skipAuthRedirect?: boolean;
  query?: Record<string, string | number | undefined | null>;
}

function buildQuery(query?: RequestOptions['query']): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, signal, skipAuthRedirect, query } = options;

  let res: Response;
  try {
    res = await fetch(`/admin/api${path}${buildQuery(query)}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') throw err;
    throw new ApiError(0, '网络异常，无法连接服务', 'ERR_NETWORK');
  }

  const contentType = res.headers.get('content-type') ?? '';
  const payload: unknown = contentType.includes('application/json') ? await res.json().catch(() => ({})) : {};

  if (res.status === 401 && !skipAuthRedirect) {
    window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
  }

  if (!res.ok) {
    const parsed = (payload ?? {}) as ApiErrorBody;
    const message =
      parsed.error?.message ??
      (res.status === 401
        ? '登录已失效，请重新登录'
        : res.status === 429
          ? '尝试过于频繁，请稍后再试'
          : `请求失败（HTTP ${res.status}）`);
    const code = parsed.error?.code ?? `ERR_HTTP_${res.status}`;
    throw new ApiError(res.status, message, code, parsed);
  }

  return payload as T;
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

function normalizeStats(raw: Partial<Stats> & Record<string, unknown>): Stats {
  const lanes = (raw.lanes ?? {}) as Partial<Stats['lanes']>;
  const lane = (l?: Partial<LaneSnapshot>): LaneSnapshot => ({
    active: num(l?.active),
    waiting: num(l?.waiting),
    max: num(l?.max),
  });
  const tokensEst = (raw.tokensEst ?? {}) as Partial<Stats['tokensEst']>;
  return {
    window: typeof raw.window === 'string' ? raw.window : '24h',
    requests: num(raw.requests),
    successRate: num(raw.successRate),
    p50Ms: num(raw.p50Ms),
    p95Ms: num(raw.p95Ms),
    chatCount: num(raw.chatCount),
    imageCount: num(raw.imageCount),
    tokensEst: { value: num(tokensEst.value), estimated: tokensEst.estimated !== false },
    queueP95Ms: num(raw.queueP95Ms),
    inflight: num(raw.inflight),
    queueDepth: num(raw.queueDepth),
    queueMax: num(raw.queueMax),
    lanes: { chat: lane(lanes.chat), image: lane(lanes.image) },
    upstreams: Array.isArray(raw.upstreams) ? raw.upstreams : [],
    series: Array.isArray(raw.series)
      ? raw.series
          .filter((p) => p && typeof p === 'object')
          .map((p) => {
            const point = p as Partial<SeriesPoint>;
            return {
              t: num(point.t),
              requests: num(point.requests),
              errors: num(point.errors),
              // 空桶的 latencyP95 可能是 null，保留 null 让折线断开而不是画成 0
              latencyP95:
                point.latencyP95 === null || point.latencyP95 === undefined
                  ? null
                  : num(point.latencyP95),
            } as unknown as SeriesPoint;
          })
      : [],
  };
}

export const api = {
  bootstrap: (signal?: AbortSignal) =>
    request<Bootstrap>('/bootstrap', { signal, skipAuthRedirect: true }),

  setup: (payload: { username: string; password: string }, signal?: AbortSignal) =>
    request<{ ok: true }>('/setup', {
      method: 'POST',
      body: payload,
      signal,
      skipAuthRedirect: true,
    }),

  login: (payload: { username: string; password: string }, signal?: AbortSignal) =>
    request<{ username: string }>('/login', {
      method: 'POST',
      body: payload,
      signal,
      skipAuthRedirect: true,
    }),

  logout: () => request<{ ok: true }>('/logout', { method: 'POST' }),

  me: (signal?: AbortSignal) => request<{ username: string; created_at: number }>('/me', { signal }),

  changePassword: (payload: { current: string; password: string }) =>
    request<{ ok: true }>('/password', { method: 'POST', body: payload }),

  keys: (q?: string, signal?: AbortSignal) =>
    request<{ items: AdminKey[] }>('/keys', { query: { q }, signal }).then((r) => ({
      items: (r.items ?? []).map((k) => ({ ...k, disabled: Boolean(k.disabled) })),
    })),

  createKey: (payload: {
    name: string;
    quota_daily?: number | null;
    expires_at?: number | null;
  }) => request<{ item: AdminKey; key: string }>('/keys', { method: 'POST', body: payload }),

  updateKey: (
    id: string,
    patch: Partial<Pick<AdminKey, 'name' | 'disabled' | 'quota_daily' | 'expires_at'>>,
  ) => request<{ item: AdminKey }>(`/keys/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),

  resetQuota: (id: string) =>
    request<{ item: AdminKey }>(`/keys/${encodeURIComponent(id)}/reset-quota`, { method: 'POST' }),

  deleteKey: (id: string) =>
    request<{ ok: true }>(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  stats: (window: string, signal?: AbortSignal) =>
    request<Stats>('/stats', { query: { window }, signal }).then((r) =>
      normalizeStats(r as unknown as Partial<Stats> & Record<string, unknown>),
    ),

  requests: (
    params: { limit?: number; offset?: number; status?: string },
    signal?: AbortSignal,
  ) => request<{ items: RequestRow[]; total: number }>('/requests', { query: params, signal }),

  images: (
    params: {
      limit?: number;
      offset?: number;
      key_id?: string | number;
      model?: string;
      from?: number;
      to?: number;
    },
    signal?: AbortSignal,
  ) =>
    request<Paged<ImageAsset>>('/images', { query: params, signal }).then((r) => ({
      items: r.items ?? [],
      total: num(r.total),
    })),

  imageRawUrl: (id: string) => `/admin/api/images/${encodeURIComponent(id)}/raw`,

  deleteImage: (id: string) =>
    request<{ ok: true }>(`/images/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  proxies: (signal?: AbortSignal) =>
    request<{ items: ProxyNode[]; mode: 'socks' | 'croxy' }>('/proxies', { signal }).then((r) => ({
      items: (r.items ?? []).map((p) => ({
        ...p,
        enabled: Boolean(p.enabled),
        health: p.health ?? { ok: false, latency_ms: null, checked_at: null, error: null },
        stats: p.stats ?? { requests: 0, successRate: 0, avgLatencyMs: 0, todayBytes: 0 },
      })),
      mode: r.mode === 'croxy' ? ('croxy' as const) : ('socks' as const),
    })),

  createProxy: (payload: {
    label: string;
    host: string;
    port: number;
    type: string;
    username?: string;
    password?: string;
    weight?: number;
    enabled?: boolean;
  }) => request<{ item: ProxyNode }>('/proxies', { method: 'POST', body: payload }),

  updateProxy: (
    id: string,
    patch: Partial<{
      label: string;
      host: string;
      port: number;
      type: string;
      username: string;
      password: string;
      weight: number;
      enabled: boolean;
    }>,
  ) => request<{ item: ProxyNode }>(`/proxies/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),

  deleteProxy: (id: string) =>
    request<{ ok: true }>(`/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  checkProxy: (id: string) =>
    request<{ item: ProxyNode }>(`/proxies/${encodeURIComponent(id)}/check`, { method: 'POST' }),

  checkAllProxies: () =>
    request<{ items: ProxyNode[] }>('/proxies/check-all', { method: 'POST' }),

  logs: (params: { level?: string; limit?: number; since?: number }, signal?: AbortSignal) =>
    request<{ items: LogRow[] }>('/logs', { query: params, signal }).then((r) => ({
      items: r.items ?? [],
    })),

  settings: (signal?: AbortSignal) =>
    request<SettingsResponse>('/settings', { signal }).then((r) => ({
      groups: Array.isArray(r.groups) ? r.groups : undefined,
      items: r.items ?? [],
    })),

  /** 单项保存（旧接口兼容用） */
  updateSetting: (key: string, value: string | number | boolean) =>
    request<{ item: SettingItem }>('/settings', { method: 'PATCH', body: { key, value } }),

  /**
   * 批量保存。新后端返回 {updated, errors}；旧后端只支持单项，返回 {item}。
   * 这里统一归一化，调用方只关心 SettingsBatchResult。
   */
  updateSettings: async (changes: { key: string; value: string | number | boolean }[]) => {
    if (changes.length === 0) return { updated: [], errors: [] } as SettingsBatchResult;
    const res = await request<{
      updated?: SettingItem[];
      errors?: SettingError[];
      item?: SettingItem | null;
    }>('/settings', { method: 'PATCH', body: { items: changes } });
    if (Array.isArray(res.updated)) {
      return { updated: res.updated, errors: Array.isArray(res.errors) ? res.errors : [] } as SettingsBatchResult;
    }
    if (res.item) return { updated: [res.item], errors: [] } as SettingsBatchResult;
    return { updated: [], errors: [] } as SettingsBatchResult;
  },

  resetSettings: (key?: string) =>
    request<{ reset: string[] }>('/settings/reset', {
      method: 'POST',
      body: key ? { key } : {},
    }),

  system: (signal?: AbortSignal) => request<SystemInfo>('/system', { signal }),

  /** 模型清单（含 kind 与图片模型元数据），用于画廊筛选等 */
  models: (signal?: AbortSignal) =>
    request<{ items: ModelInfo[]; default: string }>('/models', { signal }),

  selfcheck: () => request<SelfCheckResult>('/system/selfcheck', { method: 'POST' }),

  /** 手动触发一轮图片留存清理 */
  retentionSweep: () =>
    request<{ ok: boolean; summary: RetentionSummary }>('/system/retention/sweep', { method: 'POST' }),

  legacyKey: (signal?: AbortSignal) => request<LegacyKey>('/keys/legacy', { signal }),

  revealLegacyKey: () => request<{ key: string }>('/keys/legacy/reveal', { method: 'POST' }),

  onboarding: (signal?: AbortSignal) => request<OnboardingState>('/onboarding', { signal }),
};

/** 把任意异常转成人类可读文案。 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return '未知错误';
}
