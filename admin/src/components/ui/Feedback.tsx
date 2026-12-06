import type { CSSProperties, ReactNode } from 'react';
import { AlertTriangle, Loader2, RefreshCw, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/cn';
import { Button } from './Button';

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('h-4 w-4 animate-spin text-muted', className)} aria-hidden />;
}

export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <div className={cn('skeleton h-4 w-full', className)} style={style} aria-hidden />;
}

export function SkeletonText({ lines = 3, className }: { lines?: number; className?: string }) {
  return (
    <div className={cn('space-y-2.5', className)} aria-hidden>
      {Array.from({ length: lines }).map((_, i) => (
        <div key={i} className="skeleton h-3.5" style={{ width: `${92 - i * 8}%` }} />
      ))}
    </div>
  );
}

/** 表格行骨架（含表头占位） */
export function SkeletonTable({ rows = 6, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" className="w-full">
      <div className="flex items-center gap-4 border-b border-line px-4 py-3">
        {Array.from({ length: cols }).map((_, i) => (
          <div key={i} className="skeleton h-3 flex-1" />
        ))}
      </div>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="flex items-center gap-4 border-b border-line/60 px-4 py-3.5">
          {Array.from({ length: cols }).map((_, c) => (
            <div key={c} className="skeleton h-3.5 flex-1" style={{ opacity: 1 - r * 0.1 }} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-16 text-center', className)}>
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-white/[0.02]">
        <Icon className="h-5 w-5 text-faint" aria-hidden />
      </div>
      <p className="mt-4 text-sm font-medium text-fg">{title}</p>
      {description ? <p className="mt-1.5 max-w-sm text-[12.5px] leading-5 text-muted">{description}</p> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  title = '加载失败',
  error,
  onRetry,
  className,
}: {
  title?: string;
  error?: Error | string | null;
  onRetry?: () => void;
  className?: string;
}) {
  const message = typeof error === 'string' ? error : error?.message;
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-14 text-center', className)} role="alert">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-danger/25 bg-danger-soft">
        <AlertTriangle className="h-5 w-5 text-danger" aria-hidden />
      </div>
      <p className="mt-4 text-sm font-medium text-fg">{title}</p>
      <p className="mt-1.5 max-w-sm text-[12.5px] leading-5 text-muted">{message ?? '请稍后重试。'}</p>
      {onRetry ? (
        <Button className="mt-5" variant="secondary" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  );
}
