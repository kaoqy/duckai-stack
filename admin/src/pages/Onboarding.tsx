import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  PartyPopper,
  RefreshCw,
  Rocket,
  Sparkles,
} from 'lucide-react';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useAsync } from '@/lib/hooks';
import { toAppPath } from '@/lib/onboarding';
import { PageHeader } from '@/components/layout/PageHeader';
import { CurlSnippet } from '@/components/QuickStartCard';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { Badge, Card } from '@/components/ui/Surface';

export default function OnboardingPage() {
  const navigate = useNavigate();
  const onboarding = useAsync((signal) => api.onboarding(signal), []);
  const state = onboarding.data;

  const done = state?.items.filter((item) => item.done).length ?? 0;
  const total = state?.items.length ?? 0;
  const percent = total === 0 ? 0 : Math.round((done / total) * 100);
  const nextStep = state?.items.find((item) => !item.done);
  const snippet = state ? [...state.items].reverse().find((item) => item.snippet)?.snippet : undefined;

  return (
    <div>
      <PageHeader
        title="快速开始"
        description="从已运行的服务到跑通第一条请求：按顺序完成这些步骤即可。"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={onboarding.reload}
              loading={onboarding.refreshing}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            >
              刷新状态
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => navigate('/admin')}
              iconRight={<ArrowRight className="h-3.5 w-3.5" />}
            >
              进入控制台
            </Button>
          </>
        }
      />

      {onboarding.status === 'error' && !state ? (
        <Card>
          <ErrorState title="引导状态加载失败" error={onboarding.error} onRetry={onboarding.reload} />
        </Card>
      ) : !state ? (
        <Card className="p-6">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-3 h-3 w-80" />
          <div className="mt-6 space-y-4">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3">
                <Skeleton className="h-6 w-6 rounded-full" />
                <Skeleton className="h-4 flex-1" />
              </div>
            ))}
          </div>
        </Card>
      ) : total === 0 ? (
        <Card>
          <EmptyState
            icon={Sparkles}
            title="暂无引导步骤"
            description="服务端没有返回引导清单；你可以直接进入控制台开始使用。"
            action={
              <Button size="sm" variant="primary" onClick={() => navigate('/admin')}>
                进入控制台
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
          <Card className="overflow-hidden">
            <div className="border-b border-line px-5 pb-4 pt-5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl border border-accent/25 bg-accent-100">
                  <Rocket className="h-4 w-4 text-accent" aria-hidden />
                </span>
                <div>
                  <h3 className="text-[13.5px] font-semibold text-fg">初始化清单</h3>
                  <p className="mt-0.5 text-[12px] text-muted">
                    已完成 {done} / {total} 步
                  </p>
                </div>
                <Badge className="ml-auto" tone={state.done ? 'success' : 'info'}>
                  {state.done ? '全部完成' : `${percent}%`}
                </Badge>
              </div>
              <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-accent/70 to-accent transition-[width] duration-200"
                  style={{ width: `${percent}%` }}
                />
              </div>
            </div>

            <ol className="px-5">
              {state.items.map((step, index) => (
                <li
                  key={step.id}
                  className="flex items-start gap-3 border-b border-line/60 py-3.5 last:border-b-0"
                >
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
                    <p className={cn('text-[13px] font-medium', step.done ? 'text-muted' : 'text-fg')}>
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
              ))}
            </ol>
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-5 py-3 text-[11.5px] text-faint">
              <span>清单状态由服务端返回，完成操作后点「刷新状态」</span>
              {nextStep ? (
                <button
                  type="button"
                  onClick={() => navigate(toAppPath(nextStep.href))}
                  className="text-muted underline-offset-2 hover:text-fg hover:underline"
                >
                  下一步：{nextStep.label}
                </button>
              ) : null}
            </div>
          </Card>

          <div className="space-y-4">
            <Card className="p-5">
              <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <Sparkles className="h-4 w-4 text-faint" aria-hidden />
                说明
              </h3>
              <ul className="mt-3 space-y-2 text-[12px] leading-5 text-muted">
                <li>· 服务只需 `docker run` 启动，其余配置都在后台完成。</li>
                <li>· API 密钥明文只显示一次，创建后请立即保存。</li>
                <li>· 所有参数在「配置中心」可改，保存即时生效。</li>
                <li>· 遇到服务异常，到「系统」页做一次一键自检。</li>
              </ul>
            </Card>

            {state.done ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-accent/25 bg-accent-100 px-3.5 py-3 text-[12px] leading-5 text-accent">
                <PartyPopper className="mt-px h-4 w-4 shrink-0" aria-hidden />
                <span>引导已全部完成，可以开始接入业务了。</span>
              </div>
            ) : (
              <div className="flex items-start gap-2.5 rounded-xl border border-line bg-white/[0.02] px-3.5 py-3 text-[12px] leading-5 text-muted">
                <CheckCircle2 className="mt-px h-4 w-4 shrink-0 text-faint" aria-hidden />
                <span>完成最后一个步骤后，总览页的「快速开始」卡片会自动消失。</span>
              </div>
            )}
          </div>

          {snippet ? (
            <div className="xl:col-span-2">
              <Card className="p-5">
                <h3 className="mb-3 text-[13.5px] font-semibold text-fg">跑通第一条请求</h3>
                <CurlSnippet snippet={snippet} />
                <p className="mt-3 text-[11.5px] leading-5 text-faint">
                  把 <span className="mono">sk-...</span> 替换成刚创建的密钥；服务地址按实际部署填写。
                </p>
              </Card>
            </div>
          ) : null}
        </div>
      )}

      <p className="mt-4 flex items-center gap-1.5 text-[11px] text-faint">
        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden />
        引导状态来自 <span className="mono">GET /admin/api/onboarding</span>
        ；如关闭了总览的快速开始卡片，可在「配置中心」页脚重新开启。
      </p>
    </div>
  );
}
