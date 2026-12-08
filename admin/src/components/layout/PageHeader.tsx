import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export function PageHeader({
  title,
  description,
  actions,
  eyebrow,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  eyebrow?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between md:mb-7', className)}>
      <div className="min-w-0">
        {eyebrow ? <div className="label-caps mb-1.5">{eyebrow}</div> : null}
        <h1 className="h-display text-fg">{title}</h1>
        {description ? <p className="mt-1.5 max-w-[74ch] text-[12.5px] leading-5 text-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
