/**
 * 免登录公共接口客户端（站点根路径的画廊用）。
 * 只读、无 cookie 依赖；失败返回结构化错误，便于页面显示可重试状态。
 */

export interface PublicImage {
  id: number | string;
  file: string;
  url: string | null;
  prompt: string | null;
  model: string | null;
  width: number | null;
  height: number | null;
  created_at: number;
  bytes: number | null;
}

export interface PublicWindow {
  days: number;
  from: number | null;
  to: number | null;
  label: string;
  key: string;
}

export interface PublicGalleryResponse {
  items: PublicImage[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
  window: PublicWindow;
  models: string[];
  settings: { showPrompt: boolean; publicUrls: boolean; pageSize: number };
}

export class PublicApiError extends Error {
  status: number;
  code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal, headers: { accept: 'application/json' } });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok) {
    const err = (body as { error?: { message?: string; code?: string } } | null)?.error;
    throw new PublicApiError(err?.message || `请求失败（HTTP ${response.status}）`, response.status, err?.code || 'ERR_HTTP');
  }
  return body as T;
}

export const publicApi = {
  gallery: (options: { window?: string; model?: string; limit?: number; offset?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (options.window) params.set('window', options.window);
    if (options.model) params.set('model', options.model);
    if (options.limit) params.set('limit', String(options.limit));
    if (options.offset) params.set('offset', String(options.offset));
    const query = params.toString();
    return getJson<PublicGalleryResponse>(`/public/gallery${query ? `?${query}` : ''}`, signal);
  },
};
