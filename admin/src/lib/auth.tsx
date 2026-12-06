import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, UNAUTHORIZED_EVENT } from '@/lib/api';

export interface AuthState {
  status: 'loading' | 'ready';
  authed: boolean;
  needsSetup: boolean;
  version: string;
}

interface AuthContextValue extends AuthState {
  refresh: () => Promise<void>;
  markAuthed: (authed: boolean) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    status: 'loading',
    authed: false,
    needsSetup: false,
    version: '',
  });

  const refresh = useCallback(async () => {
    try {
      const b = await api.bootstrap();
      setState({
        status: 'ready',
        authed: Boolean(b.authed),
        needsSetup: Boolean(b.needsSetup),
        version: b.version ?? '',
      });
    } catch {
      // bootstrap 失败按未登录处理，交由登录页展示错误
      setState((prev) => ({ ...prev, status: 'ready', authed: false }));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onUnauthorized = () => {
      setState((prev) => (prev.authed ? { ...prev, authed: false } : prev));
    };
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
  }, []);

  const markAuthed = useCallback((authed: boolean) => {
    setState((prev) => ({ ...prev, authed, status: 'ready', needsSetup: authed ? false : prev.needsSetup }));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ ...state, refresh, markAuthed }),
    [state, refresh, markAuthed],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}
