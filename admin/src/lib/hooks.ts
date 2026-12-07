import { useCallback, useEffect, useRef, useState } from 'react';

export type AsyncStatus = 'loading' | 'success' | 'error';

export interface AsyncState<T> {
  status: AsyncStatus;
  data: T | null;
  error: Error | null;
  /** 后台刷新中（保留旧数据，不闪骨架） */
  refreshing: boolean;
}

export interface UseAsyncResult<T> extends AsyncState<T> {
  reload: () => void;
  /** 本地更新 data（乐观更新 / 局部 patch） */
  setData: (updater: T | ((prev: T | null) => T | null)) => void;
}

/**
 * 极简数据获取 hook：loading / success / error / refreshing + reload + 可选轮询。
 * loader 用 ref 持有，依赖通过 deps 显式声明，避免闭包抖动。
 */
export function useAsync<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
  options: { refreshMs?: number; enabled?: boolean } = {},
): UseAsyncResult<T> {
  const { refreshMs = 0, enabled = true } = options;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const [state, setState] = useState<AsyncState<T>>({
    status: 'loading',
    data: null,
    error: null,
    refreshing: false,
  });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let alive = true;

    setState((prev) => ({
      status: prev.data === null ? 'loading' : 'success',
      data: prev.data,
      error: null,
      refreshing: prev.data !== null,
    }));

    loaderRef
      .current(controller.signal)
      .then((data) => {
        if (!alive) return;
        setState({ status: 'success', data, error: null, refreshing: false });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if ((err as Error)?.name === 'AbortError') return;
        setState((prev) => ({
          status: 'error',
          data: prev.data,
          error: err instanceof Error ? err : new Error(String(err)),
          refreshing: false,
        }));
      });

    return () => {
      alive = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce, enabled]);

  useEffect(() => {
    if (!refreshMs || !enabled) return;
    const timer = window.setInterval(() => setNonce((n) => n + 1), refreshMs);
    return () => window.clearInterval(timer);
  }, [refreshMs, enabled]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  const setData = useCallback((updater: T | ((prev: T | null) => T | null)) => {
    setState((prev) => ({
      ...prev,
      status: 'success',
      data: typeof updater === 'function' ? (updater as (p: T | null) => T | null)(prev.data) : updater,
    }));
  }, []);

  return { ...state, reload, setData };
}

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(query).matches,
  );

  useEffect(() => {
    const mql = window.matchMedia(query);
    const handler = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, [query]);

  return matches;
}

export function useIsMobile(): boolean {
  return useMediaQuery('(max-width: 767px)');
}

export function useIsRail(): boolean {
  return useMediaQuery('(max-width: 1279px)');
}

export function useDebouncedValue<T>(value: T, delay = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delay);
    return () => window.clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

export function useCopy(timeout = 2500) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | undefined>(undefined);

  const copy = useCallback(
    async (text: string): Promise<boolean> => {
      let ok = false;
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        // iOS/非安全上下文回退
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          ok = false;
        }
      }
      if (ok) {
        setCopied(true);
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setCopied(false), timeout);
      }
      return ok;
    },
    [timeout],
  );

  useEffect(() => () => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
  }, []);

  return { copied, copy };
}

export function useDocumentTitle(title?: string) {
  useEffect(() => {
    const prev = document.title;
    if (title) document.title = `${title} · DuckAI 管理后台`;
    return () => {
      document.title = prev;
    };
  }, [title]);
}

/** 键盘事件：Esc 关闭等通用逻辑之外的按键监听 */
export function useHotkey(combo: { key: string; meta?: boolean; ctrl?: boolean }, handler: () => void) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = combo.meta ? e.metaKey || e.ctrlKey : true;
      if (e.key.toLowerCase() === combo.key.toLowerCase() && mod) {
        e.preventDefault();
        handler();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [combo.key, combo.meta, combo.ctrl, handler]);
}
