import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from '@/lib/cn';

export type ToastKind = 'success' | 'error' | 'info';

interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  description?: string;
}

interface ToastApi {
  show: (kind: ToastKind, title: string, description?: string) => void;
  success: (title: string, description?: string) => void;
  error: (title: string, description?: string) => void;
  info: (title: string, description?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const KIND_STYLE: Record<ToastKind, { icon: typeof CheckCircle2; wrap: string; iconCls: string }> = {
  success: {
    icon: CheckCircle2,
    wrap: 'border-accent/25',
    iconCls: 'text-accent',
  },
  error: {
    icon: AlertCircle,
    wrap: 'border-danger/30',
    iconCls: 'text-danger',
  },
  info: {
    icon: Info,
    wrap: 'border-info/25',
    iconCls: 'text-info',
  },
};

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => {
    setItems((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const show = useCallback(
    (kind: ToastKind, title: string, description?: string) => {
      const id = ++seq.current;
      setItems((prev) => [...prev.slice(-3), { id, kind, title, description }]);
      window.setTimeout(() => dismiss(id), kind === 'error' ? 5200 : 3200);
    },
    [dismiss],
  );

  const apiValue = useMemo<ToastApi>(
    () => ({
      show,
      success: (t, d) => show('success', t, d),
      error: (t, d) => show('error', t, d),
      info: (t, d) => show('info', t, d),
    }),
    [show],
  );

  return (
    <ToastContext.Provider value={apiValue}>
      {children}
      <div
        aria-live="polite"
        aria-atomic="false"
        className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+76px)] z-[90] flex flex-col items-center gap-2 px-4 md:inset-x-auto md:bottom-6 md:right-6 md:items-end md:px-0"
      >
        {items.map((item) => {
          const kind = KIND_STYLE[item.kind];
          const Icon = kind.icon;
          return (
            <div
              key={item.id}
              role="status"
              className={cn(
                'toast-enter pointer-events-auto flex w-full max-w-sm items-start gap-3 rounded-xl border bg-surface/95 px-3.5 py-3 text-sm shadow-pop backdrop-blur-md',
                kind.wrap,
              )}
            >
              <Icon className={cn('mt-0.5 h-4 w-4 shrink-0', kind.iconCls)} strokeWidth={2} />
              <div className="min-w-0 flex-1">
                <p className="font-medium leading-5 text-fg">{item.title}</p>
                {item.description ? (
                  <p className="mt-0.5 text-[12.5px] leading-5 text-muted">{item.description}</p>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="关闭提示"
                onClick={() => dismiss(item.id)}
                className="-m-1 rounded-md p-1 text-faint transition-colors hover:text-fg"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用');
  return ctx;
}
