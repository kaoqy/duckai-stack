import { Bird } from 'lucide-react';
import { cn } from '@/lib/cn';

export function Logo({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  return (
    <div className={cn('flex items-center gap-2.5', className)}>
      <div
        className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] bg-gradient-to-br from-[#2EE0B3] to-[#0E9C79] shadow-[0_8px_20px_-10px_rgba(34,211,165,0.9)]"
        aria-hidden
      >
        <Bird className="h-[18px] w-[18px] text-[#04140F]" strokeWidth={2.4} />
      </div>
      {compact ? null : (
        <div className="min-w-0 leading-tight">
          <p className="truncate text-[13.5px] font-semibold tracking-[0.01em] text-fg">DuckAI</p>
          <p className="truncate text-[10.5px] tracking-wide text-faint">管理后台</p>
        </div>
      )}
    </div>
  );
}
