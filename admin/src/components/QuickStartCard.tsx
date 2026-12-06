import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  Circle,
  Copy,
  Rocket,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import type { OnboardingState, OnboardingStep } from '@/lib/api';
import { toAppPath } from '@/lib/onboarding';
import { cn } from '@/lib/cn';
import { useCopy } from '@/lib/hooks';
import { Badge, Card } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';

function StepRow({ step, index }: { step: OnboardingStep; index: number }) {
  return (
    <li className="flex items-start gap-3 border-b border-line/60 py-3 last:border-b-0">
      <span
        className={cn(
          'mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
          step.done
            ? 'border-accent bg-accent text-accent-fg'
            : 'border-line bg-white/[0.03] text-faint',
        )}
        aria-hidden
      >
        {step.done ? <Check className="h-3.5 w-3.5" /> : index + 1}
      </span>
      <div className="min-w-0 flex-1">
        <p className={cn('text-[13px] font-medium', step.done ? 'text-muted line-through decoration-line' : 'text-fg')}>
          {step.label}
        </p>
        {step.desc ? <p className="mt-0.5 text-[11.5px] leading-5 text-faint">{step.desc}</p> : null}
      </div>
      {step.done ? (
        <Badge tone="success">已完成</Badge>
      ) : (
        <Link
          to={toAppPath(step.href)}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line px-2 py-1 text-[11.5px] text-muted transition-colors hover:border-line-strong hover:text-fg"
        >
          去完成
          <ArrowRight className="h-3 w-3" aria-hidden />
        </Link>
      )}
    </li>
  );
}

export function CurlSnippet({ snippet }: { snippet: string }) {
  const { copied, copy } = useCopy();
  return (
    <div className="rounded-xl border border-line bg-bg/70">
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <span className="flex items-center gap-1.5 text-[11.5px] text-faint">
          <Terminal className="h-3.5 w-3.5" aria-hidden />
          curl 示例
        </span>
        <Button
          size="sm"
          variant="ghost"
          className={cn(copied && 'text-accent')}
          onClick={() => void copy(snippet)}
          icon={copied ? <Check className="h-3.5 w-3.5 text-accent" /> : <Copy className="h-3.5 w-3.5" />}
        >
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      <pre className="mono overflow-x-auto px-3 py-2.5 text-[11px] leading-5 text-muted">{snippet}</pre>
    </div>
  );
}

/** 总览页的「快速开始」卡片：可折叠、可关闭（localStorage 记录）。 */
export function QuickStartCard({
  state,
  onDismiss,
}: {
  state: OnboardingState;
  onDismiss: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const done = state.items.filter((item) => item.done).length;
  const total = state.items.length;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const nextStep = state.items.find((item) => !item.done);
  const snippet = [...state.items].reverse().find((item) => item.snippet)?.snippet;

  return (
    <Card className={cn('mb-4 overflow-hidden', mounted && 'animate-fade-up')}>
      <div className="flex items-start gap-3 px-5 pt-5">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent-100">
          <Rocket className="h-4 w-4 text-accent" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[13.5px] font-semibold text-fg">快速开始</h3>
            <Badge tone="info">
              {done}/{total}
            </Badge>
            {nextStep ? <span className="text-[11.5px] text-faint">下一步：{nextStep.label}</span> : null}
          </div>
          <p className="mt-1 text-[12px] leading-5 text-muted">
            服务已经跑起来了。按下面几步完成初始化，即可用 curl 跑通第一条请求。
          </p>
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
            <div
              className="h-full rounded-full bg-gradient-to-r from-accent/70 to-accent transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-label={open ? '收起快速开始' : '展开快速开始'}
            className="rounded-lg px-2 py-1 text-[11.5px] text-faint transition-colors hover:bg-white/[0.05] hover:text-fg"
          >
            {open ? '收起' : '展开'}
          </button>
          <button
            type="button"
            onClick={onDismiss}
            aria-label="关闭快速开始（可在配置中心重新打开）"
            className="rounded-lg p-1.5 text-faint transition-colors hover:bg-white/[0.05] hover:text-fg"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {open ? (
        <div className="px-5 pb-5 pt-3">
          <ul className="rounded-xl border border-line bg-white/[0.015] px-3.5">
            {state.items.map((step, index) => (
              <StepRow key={step.id} step={step} index={index} />
            ))}
          </ul>
          {snippet ? (
            <div className="mt-3">
              <CurlSnippet snippet={snippet} />
            </div>
          ) : null}
          <div className="mt-3 flex items-center justify-between gap-2">
            <Link
              to="/onboarding"
              className="inline-flex items-center gap-1 text-[12px] text-muted transition-colors hover:text-fg"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden />
              查看完整引导
              <ArrowRight className="h-3 w-3" aria-hidden />
            </Link>
            <span className="flex items-center gap-1 text-[11px] text-faint">
              <Circle className="h-2 w-2 fill-current" aria-hidden />
              关闭后可在「配置中心」页脚重新打开
            </span>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
