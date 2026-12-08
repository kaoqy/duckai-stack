import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export function Card({
  children,
  className,
  id,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn('card', className)}>
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-4 px-5 pt-5', className)}>
      <div className="min-w-0">
        <h3 className="text-[13.5px] font-semibold tracking-[0.01em] text-fg">{title}</h3>
        {description ? <p className="mt-1 text-[12.5px] leading-5 text-muted">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function CardContent({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('px-5 pb-5 pt-4', className)}>{children}</div>;
}

/* --------------------------------- Badge --------------------------------- */

type BadgeTone = 'neutral' | 'success' | 'warn' | 'danger' | 'info';

const TONE: Record<BadgeTone, string> = {
  neutral: 'border-white/[0.08] bg-white/[0.05] text-muted',
  success: 'border-accent/25 bg-accent-100 text-accent',
  warn: 'border-warn/25 bg-warn-soft text-warn',
  danger: 'border-danger/25 bg-danger-soft text-danger',
  info: 'border-info/25 bg-info-soft text-info',
};

const DOT: Record<BadgeTone, string> = {
  neutral: 'bg-faint',
  success: 'bg-accent',
  warn: 'bg-warn',
  danger: 'bg-danger',
  info: 'bg-info',
};

export function Badge({
  tone = 'neutral',
  children,
  dot = false,
  className,
}: {
  tone?: BadgeTone;
  children: ReactNode;
  dot?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11.5px] font-medium leading-4',
        TONE[tone],
        className,
      )}
    >
      {dot ? <span className={cn('h-1.5 w-1.5 rounded-full', DOT[tone])} aria-hidden /> : null}
      {children}
    </span>
  );
}

export function Separator({ className }: { className?: string }) {
  return <div role="separator" className={cn('h-px w-full bg-line', className)} />;
}

/** 键值行（详情/摘要） */
export function StatLine({
  label,
  children,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex items-baseline justify-between gap-3 py-1.5 text-[12.5px]', className)}>
      <span className="text-faint">{label}</span>
      <span className="text-right text-muted">{children}</span>
    </div>
  );
}
