import { useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Clock,
  Gauge,
  MessageSquare,
  Image as ImageIcon,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as ReTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { api, type RequestRow, type SeriesPoint, type Stats, type UpstreamStat } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatCompact, formatMs, formatNumber, formatPercent, formatTime, toPercent, shortId } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { isOnboardingDismissed, setOnboardingDismissed } from '@/lib/onboarding';
import { QuickStartCard } from '@/components/QuickStartCard';
import { PageHeader } from '@/components/layout/PageHeader';
import { Badge, Card } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorState, Skeleton, SkeletonTable } from '@/components/ui/Feedback';
import { Segmented } from '@/components/ui/Segmented';
import { Dialog } from '@/components/ui/Overlay';

const WINDOWS = [
  { value: '1h', label: '1 小时' },
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
] as const;

type WindowValue = (typeof WINDOWS)[number]['value'];

/* ------------------------------ 指标卡 ------------------------------ */

function MiniBars({ values, tone = 'accent' }: { values: number[]; tone?: 'accent' | 'danger' }) {
  const max = Math.max(1, ...values);
  const sliced = values.slice(-16);
  return (
    <div className="flex h-7 items-end gap-[3px]" aria-hidden>
      {sliced.map((v, i) => (
        <span
          key={i}
          className={cn(
            'w-[3px] rounded-sm transition-[height] duration-200',
            tone === 'danger' ? 'bg-danger/60' : 'bg-accent/70',
            i === sliced.length - 1 && (tone === 'danger' ? 'bg-danger' : 'bg-accent'),
          )}
          style={{ height: `${Math.max(8, (v / max) * 100)}%` }}
        />
      ))}
    </div>
  );
}

function MetricCard({
  label,
  value,
  hint,
  icon: Icon,
  spark,
  sparkTone,
  children,
}: {
  label: string;
  value: string;
  hint: ReactNode;
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  spark?: number[];
  sparkTone?: 'accent' | 'danger';
  children?: ReactNode;
}) {
  return (
    <Card className="card-lift group relative overflow-hidden p-5">
      {/* 顶部一条极细的强调线：比满屏光晕克制，也不产生色块 */}
      <span className="absolute inset-x-0 top-0 h-px accent-rule opacity-45" aria-hidden />
      <div className="relative flex items-start justify-between gap-3">
        <p className="label-caps">{label}</p>
        <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/[0.08] bg-white/[0.045] text-faint transition-colors group-hover:text-accent">
          <Icon className="h-[15px] w-[15px]" strokeWidth={1.8} />
        </span>
      </div>
      <p className="num-hero relative mt-3 text-fg">{value}</p>
      <div className="relative mt-2 flex items-end justify-between gap-3">
        <p className="min-w-0 text-[11.5px] leading-5 text-faint">{hint}</p>
        {spark ? <MiniBars values={spark} tone={sparkTone} /> : null}
      </div>
      {children}
    </Card>
  );
}

/* ------------------------------ 队列水位 ------------------------------ */

function QueueWaterLevel({ stats }: { stats: Stats }) {
  const max = Math.max(1, stats.queueMax || 200);
  const depth = Math.max(0, stats.queueDepth);
  const ratio = depth / max;
  const pct = Math.min(100, ratio * 100);
  const tone = ratio >= 1 ? 'danger' : ratio >= 0.8 ? 'warn' : 'accent';
  const fill =
    tone === 'danger'
      ? 'bg-danger'
      : tone === 'warn'
        ? 'bg-gradient-to-r from-accent to-warn'
        : 'bg-gradient-to-r from-accent/70 to-accent';

  return (
    <Card className="flex h-full flex-col p-5 xl:col-span-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[13.5px] font-semibold text-fg">队列水位</h3>
          <p className="mt-1 text-[12.5px] text-muted">
            全局排队上限 {formatNumber(stats.queueMax)}，排队超时 P95 {formatMs(stats.queueP95Ms)}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone={tone === 'danger' ? 'danger' : tone === 'warn' ? 'warn' : 'success'} dot>
            {tone === 'danger' ? '已达上限' : tone === 'warn' ? '接近告警' : '正常'}
          </Badge>
          <span className="nums text-[13px] font-medium text-fg">
            {formatNumber(depth)}
            <span className="text-faint"> / {formatNumber(max)}</span>
          </span>
        </div>
      </div>

      <div className="mt-5">
        <div className="relative h-3 w-full overflow-hidden rounded-full bg-white/[0.06]">
          <div
            className={cn('h-full rounded-full transition-[width] duration-200 ease-out', fill)}
            style={{ width: `${Math.max(depth > 0 ? 1.5 : 0, pct)}%` }}
          />
          <div
            className="absolute inset-y-0 w-px bg-warn/60"
            style={{ left: '80%' }}
            aria-hidden
          />
          <div className="absolute inset-y-0 right-0 w-px bg-danger/60" aria-hidden />
        </div>
        <div className="relative mt-2 h-4 text-[10.5px] text-faint">
          <span className="absolute left-0 top-0">0</span>
          <span className="absolute left-[80%] top-0 -translate-x-1/2 whitespace-nowrap text-warn/90">80% 告警</span>
          <span className="absolute right-0 top-0 whitespace-nowrap text-danger/90">100% 拒绝</span>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-2">
        {(['chat', 'image'] as const).map((lane) => {
          const l = stats.lanes[lane];
          const laneMax = Math.max(1, l.max);
          const used = Math.min(100, (l.active / laneMax) * 100);
          return (
            <div key={lane} className="rounded-xl border border-line bg-white/[0.015] px-3.5 py-3">
              <div className="flex items-center justify-between text-[12px]">
                <span className="flex items-center gap-1.5 text-muted">
                  {lane === 'chat' ? (
                    <MessageSquare className="h-3.5 w-3.5" aria-hidden />
                  ) : (
                    <ImageIcon className="h-3.5 w-3.5" aria-hidden />
                  )}
                  {lane === 'chat' ? '对话' : '图片'}
                </span>
                <span className="nums text-fg">
                  {formatNumber(l.active)} 在飞
                  <span className="text-faint"> · {formatNumber(l.waiting)} 排队</span>
                </span>
              </div>
              <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                <div className="h-full rounded-full bg-accent/80" style={{ width: `${used}%` }} />
              </div>
              <p className="mt-1.5 text-[10.5px] text-faint">上限 {formatNumber(l.max)}</p>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

/* ------------------------------ 上游成功率 ------------------------------ */

function UpstreamCard({ upstreams }: { upstreams: UpstreamStat[] }) {
  return (
    <Card className="flex h-full flex-col p-5">
      <div className="flex items-center justify-between">
        <h3 className="text-[13.5px] font-semibold text-fg">各上游成功率</h3>
        <Badge tone="neutral">{upstreams.length} 个</Badge>
      </div>
      {upstreams.length === 0 ? (
        <EmptyState
          className="flex-1"
          icon={Activity}
          title="暂无上游数据"
          description="当前窗口没有可统计的上游请求。"
        />
      ) : (
        <ul className="mt-4 space-y-3.5">
          {upstreams.map((u) => {
            const rate = toPercent(u.successRate);
            const tone = rate >= 99 ? 'bg-accent' : rate >= 95 ? 'bg-warn' : 'bg-danger';
            return (
              <li key={u.id}>
                <div className="flex items-baseline justify-between gap-2 text-[12px]">
                  <span className="truncate text-muted">{u.name}</span>
                  <span className="nums shrink-0 text-fg">{formatPercent(u.successRate)}</span>
                </div>
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
                  <div className={cn('h-full rounded-full', tone)} style={{ width: `${Math.min(100, rate)}%` }} />
                </div>
                <p className="mt-1 text-[10.5px] text-faint">{formatNumber(u.requests)} 次请求</p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/* ------------------------------ 图表 ------------------------------ */

function axisMs(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
  return String(value);
}

function axisTime(t: number, window: WindowValue): string {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  if (window === '7d' || window === '30d') return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

interface ChartTooltipPayload {
  dataKey?: string | number;
  name?: string;
  value?: number | string;
  color?: string;
}

function ChartTooltip({
  active,
  payload,
  label,
  window,
  suffix,
}: {
  active?: boolean;
  payload?: ChartTooltipPayload[];
  label?: number | string;
  window: WindowValue;
  suffix?: string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-xl border border-line bg-[#0B0F14]/95 px-3 py-2 shadow-pop backdrop-blur">
      <p className="nums text-[11px] text-faint">{axisTime(Number(label), window)}</p>
      <ul className="mt-1 space-y-0.5">
        {payload.map((p) => (
          <li key={String(p.dataKey)} className="flex items-center gap-2 text-[11.5px]">
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: p.color }} aria-hidden />
            <span className="text-muted">{p.name}</span>
            <span className="nums ml-auto font-medium text-fg">
              {formatNumber(Number(p.value))}
              {suffix}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ChartsRow({
  series,
  window,
  totalRequests,
}: {
  series: SeriesPoint[];
  window: WindowValue;
  totalRequests: number;
}) {
  const hasData = series.length > 0;
  const peak = useMemo(() => series.reduce((m, s) => Math.max(m, Number(s.requests) || 0), 0), [series]);
  const seriesTotal = useMemo(
    () => series.reduce((sum, s) => sum + (Number(s.requests) || 0), 0),
    [series],
  );
  const inconsistent = series.length > 0 && seriesTotal === 0 && totalRequests > 0;

  return (
    <>
      {inconsistent ? (
        <p className="mb-3 flex items-start gap-1.5 rounded-xl border border-warn/20 bg-warn-soft px-3.5 py-2.5 text-[11.5px] leading-5 text-warn">
          <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
          汇总显示 {formatNumber(totalRequests)} 次请求，但后端返回的 series 分桶全为 0（窗口与桶起点不一致或后端聚合异常），图表暂无可绘制数据。
        </p>
      ) : null}
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-[13.5px] font-semibold text-fg">请求量</h3>
            <p className="mt-1 text-[12px] text-muted">按时间桶聚合的请求与错误数</p>
          </div>
          <div className="flex items-center gap-3 text-[11px] text-muted">
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
              请求
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-1.5 w-1.5 rounded-full bg-danger" aria-hidden />
              错误
            </span>
            <span className="nums text-faint">峰值 {formatCompact(peak)}</span>
          </div>
        </div>
        {hasData ? (
          <div className="mt-4 h-[220px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="fillRequests" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#22D3A5" stopOpacity={0.22} />
                    <stop offset="100%" stopColor="#22D3A5" stopOpacity={0.01} />
                  </linearGradient>
                  <linearGradient id="fillErrors" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#F87171" stopOpacity={0.22} />
                    <stop offset="100%" stopColor="#F87171" stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.045)" vertical={false} strokeDasharray="3 6" />
                <XAxis
                  dataKey="t"
                  tickFormatter={(v: number) => axisTime(v, window)}
                  stroke="rgba(255,255,255,0.12)"
                  tick={{ fill: '#6E7B89', fontSize: 10.5 }}
                  tickLine={false}
                  minTickGap={28}
                />
                <YAxis
                  stroke="rgba(255,255,255,0.12)"
                  tick={{ fill: '#6E7B89', fontSize: 10.5 }}
                  tickLine={false}
                  axisLine={false}
                  width={46}
                  tickFormatter={(v: number) => formatCompact(v)}
                />
                <ReTooltip
                  cursor={{ stroke: 'rgba(255,255,255,0.16)', strokeDasharray: '3 3' }}
                  content={<ChartTooltip window={window} />}
                />
                <Area
                  type="monotone"
                  dataKey="requests"
                  name="请求"
                  stroke="#22D3A5"
                  strokeWidth={1.6}
                  fill="url(#fillRequests)"
                  activeDot={{ r: 3, strokeWidth: 0, fill: '#22D3A5' }}
                />
                <Area
                  type="monotone"
                  dataKey="errors"
                  name="错误"
                  stroke="#F87171"
                  strokeWidth={1.4}
                  fill="url(#fillErrors)"
                  activeDot={{ r: 3, strokeWidth: 0, fill: '#F87171' }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <EmptyState className="py-10" icon={Activity} title="暂无可绘制的数据" description="该时间窗口内还没有请求记录。" />
        )}
      </Card>

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-[13.5px] font-semibold text-fg">延迟 P95</h3>
            <p className="mt-1 text-[12px] text-muted">端到端总耗时（含排队与上游）</p>
          </div>
          <span className="flex items-center gap-1.5 text-[11px] text-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
            P95 (ms)
          </span>
        </div>
        {hasData ? (
          <div className="mt-4 h-[220px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={series} margin={{ top: 4, right: 8, bottom: 0, left: 0 }}>
                <defs>
                  <linearGradient id="fillLatency" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="#22D3A5" stopOpacity={0.18} />
                    <stop offset="100%" stopColor="#22D3A5" stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.045)" vertical={false} strokeDasharray="3 6" />
                <XAxis
                  dataKey="t"
                  tickFormatter={(v: number) => axisTime(v, window)}
                  stroke="rgba(255,255,255,0.12)"
                  tick={{ fill: '#6E7B89', fontSize: 10.5 }}
                  tickLine={false}
                  minTickGap={28}
                />
                <YAxis
                  stroke="rgba(255,255,255,0.12)"
                  tick={{ fill: '#6E7B89', fontSize: 10.5 }}
                  tickLine={false}
                  axisLine={false}
                  width={44}
                  tickFormatter={(v: number) => axisMs(v)}
                />
                <ReTooltip
                  cursor={{ stroke: 'rgba(255,255,255,0.16)', strokeDasharray: '3 3' }}
                  content={<ChartTooltip window={window} suffix=" ms" />}
                />
                <Area
                  type="monotone"
                  dataKey="latencyP95"
                  name="P95"
                  stroke="#22D3A5"
                  strokeWidth={1.6}
                  fill="url(#fillLatency)"
                  connectNulls
                  activeDot={{ r: 3, strokeWidth: 0, fill: '#22D3A5' }}
                />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <EmptyState className="py-10" icon={Clock} title="暂无延迟数据" description="该时间窗口内还没有请求记录。" />
        )}
      </Card>
    </div>
    </>
  );
}

/* ------------------------------ 最近请求（虚拟滚动） ------------------------------ */

const ROW_HEIGHT = 44;

function statusTone(status: number): { tone: 'success' | 'warn' | 'danger'; label: string } {
  if (status >= 500) return { tone: 'danger', label: String(status) };
  if (status >= 400) return { tone: 'warn', label: String(status) };
  return { tone: 'success', label: String(status) };
}

function RequestsTable({ items, loading, onSelect }: { items: RequestRow[]; loading: boolean; onSelect: (row: RequestRow) => void }) {
  const [scrollTop, setScrollTop] = useState(0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const viewportHeight = 352;
  const overscan = 6;

  if (loading && items.length === 0) {
    return <SkeletonTable rows={7} cols={6} />;
  }
  if (items.length === 0) {
    return (
      <EmptyState
        icon={Activity}
        title="暂无请求"
        description="该时间窗口还没有请求记录，发起一次调用后即可看到。"
      />
    );
  }

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - overscan);
  const end = Math.min(items.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + overscan);
  const visible = items.slice(start, end);

  const gridCols =
    'grid grid-cols-[76px_64px_72px_minmax(0,1fr)_68px_68px_120px] items-center gap-2 px-4';

  return (
    <div>
      {/* 桌面端：虚拟滚动表格 */}
      <div className="hidden md:block">
        <div
          className={cn(
            gridCols,
            'border-b border-line py-2.5 text-[11px] font-medium uppercase tracking-[0.04em] text-faint',
          )}
        >
          <span>时间</span>
          <span>类型</span>
          <span>状态</span>
          <span>路径</span>
          <span className="text-right">排队</span>
          <span className="text-right">上游</span>
          <span className="text-right">密钥</span>
        </div>
        <div
          ref={viewportRef}
          onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
          className="h-[352px] overflow-y-auto overscroll-contain"
          aria-label="最近请求"
        >
          <div className="relative" style={{ height: items.length * ROW_HEIGHT }}>
            {visible.map((row, i) => {
              const index = start + i;
              const s = statusTone(row.status);
              return (
                <button
                  key={row.id}
                  type="button"
                  onClick={() => onSelect(row)}
                  style={{ position: 'absolute', top: index * ROW_HEIGHT, left: 0, right: 0, height: ROW_HEIGHT }}
                  className={cn(
                    gridCols,
                    'border-b border-line/60 text-left transition-colors duration-100 hover:bg-white/[0.025] focus-visible:bg-white/[0.03]',
                  )}
                >
                  <span className="nums text-[11.5px] text-faint">{formatTime(row.ts)}</span>
                  <span>
                    <Badge tone={row.kind === 'image' ? 'info' : 'neutral'}>
                      {row.kind === 'image' ? '图片' : row.kind === 'chat' ? '对话' : '其他'}
                    </Badge>
                  </span>
                  <span>
                    <span
                      className={cn(
                        'nums inline-flex items-center gap-1 text-[11.5px] font-medium',
                        s.tone === 'success' ? 'text-accent' : s.tone === 'warn' ? 'text-warn' : 'text-danger',
                      )}
                    >
                      <span
                        className={cn(
                          'h-1.5 w-1.5 rounded-full',
                          s.tone === 'success' ? 'bg-accent' : s.tone === 'warn' ? 'bg-warn' : 'bg-danger',
                        )}
                        aria-hidden
                      />
                      {s.label}
                    </span>
                  </span>
                  <span className="mono truncate text-[11.5px] text-muted">{row.path}</span>
                  <span className="nums text-right text-[11.5px] text-faint">{formatMs(row.queue_ms)}</span>
                  <span className="nums text-right text-[11.5px] text-faint">{formatMs(row.upstream_ms)}</span>
                  <span className="truncate text-right text-[11.5px] text-muted">
                    {row.key_name ?? shortId(row.key_id)}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 移动端：卡片列表 */}
      <div className="divide-y divide-line/60 md:hidden">
        {items.slice(0, 60).map((row) => {
          const s = statusTone(row.status);
          return (
            <button
              key={row.id}
              type="button"
              onClick={() => onSelect(row)}
              className="w-full px-4 py-3 text-left transition-colors hover:bg-white/[0.025]"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Badge tone={row.kind === 'image' ? 'info' : 'neutral'}>
                    {row.kind === 'image' ? '图片' : row.kind === 'chat' ? '对话' : '其他'}
                  </Badge>
                  <span className="mono truncate text-[11px] text-faint">{row.path}</span>
                </div>
                <span
                  className={cn(
                    'nums text-[11.5px] font-medium',
                    s.tone === 'success' ? 'text-accent' : s.tone === 'warn' ? 'text-warn' : 'text-danger',
                  )}
                >
                  {row.status}
                </span>
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[11px] text-faint">
                <span className="nums">{formatTime(row.ts)}</span>
                <span className="nums">
                  排队 {formatMs(row.queue_ms)} · 上游 {formatMs(row.upstream_ms)}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ------------------------------ 页面 ------------------------------ */

const AUTO_REFRESH_OPTIONS = [
  { value: '10000', label: '10 秒' },
  { value: '30000', label: '30 秒' },
  { value: '0', label: '关闭' },
] as const;

export default function DashboardPage() {
  const toast = useToast();
  const [window, setWindow] = useState<WindowValue>('24h');
  const [selected, setSelected] = useState<RequestRow | null>(null);
  const [refreshMs, setRefreshMs] = useState(30_000);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [onboardingHidden, setOnboardingHidden] = useState(() => isOnboardingDismissed());

  const stats = useAsync(
    (signal) =>
      api.stats(window, signal).then((result) => {
        setLastUpdated(Date.now());
        return result;
      }),
    [window],
    { refreshMs },
  );
  const requests = useAsync((signal) => api.requests({ limit: 200 }, signal), [], {
    refreshMs: refreshMs || 0,
  });
  const onboarding = useAsync((signal) => api.onboarding(signal), [], { refreshMs: 60_000 });

  const s = stats.data;

  const metrics = useMemo(() => {
    if (!s) return null;
    const series = s.series;
    return {
      requests: series.map((p) => p.requests),
      errors: series.map((p) => p.errors),
      latency: series.map((p) => p.latencyP95),
      failures: Math.max(0, s.requests - Math.round((s.requests * toPercent(s.successRate)) / 100)),
    };
  }, [s]);

  return (
    <div>
      <PageHeader
        title="总览"
        description="请求、队列与上游的实时状况"
        actions={
          <>
            <div className="flex items-center gap-1.5">
              <span className="hidden text-[11px] text-faint sm:inline">自动刷新</span>
              <Segmented
                ariaLabel="自动刷新频率"
                size="sm"
                value={String(refreshMs)}
                onChange={(v) => setRefreshMs(Number(v))}
                options={AUTO_REFRESH_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
              />
            </div>
            <Segmented
              ariaLabel="统计窗口"
              size="sm"
              value={window}
              onChange={(v) => setWindow(v)}
              options={WINDOWS.map((w) => ({ value: w.value, label: w.label }))}
            />
            <Button
              size="sm"
              variant="secondary"
              aria-label="刷新数据"
              onClick={() => {
                stats.reload();
                requests.reload();
              }}
              icon={<RefreshCw className={cn('h-3.5 w-3.5', stats.refreshing && 'animate-spin')} />}
            >
              刷新
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-faint">
        <span className="flex items-center gap-1.5">
          <span className={cn('h-1.5 w-1.5 rounded-full', refreshMs > 0 ? 'bg-accent' : 'bg-faint')} aria-hidden />
          上次更新 {lastUpdated ? formatTime(lastUpdated) : '—'}
        </span>
        <span>{refreshMs > 0 ? `每 ${Math.round(refreshMs / 1000)} 秒自动刷新` : '自动刷新已关闭'}</span>
        {stats.refreshing ? <span className="text-accent">更新中…</span> : null}
      </div>

      {onboarding.data && !onboarding.data.done && !onboardingHidden ? (
        <QuickStartCard
          state={onboarding.data}
          onDismiss={() => {
            setOnboardingDismissed(true);
            setOnboardingHidden(true);
            toast.info('已隐藏快速开始', '可在「配置中心」页脚重新显示');
          }}
        />
      ) : null}

      {stats.status === 'error' ? (
        <Card>
          <ErrorState
            title="统计数据加载失败"
            error={stats.error}
            onRetry={stats.reload}
          />
        </Card>
      ) : stats.status === 'loading' || !s || !metrics ? (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Card key={i} className="p-5">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="mt-4 h-7 w-24" />
                <Skeleton className="mt-3 h-3 w-20" />
              </Card>
            ))}
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="p-5 xl:col-span-2">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="mt-5 h-3 w-full" />
              <Skeleton className="mt-4 h-3 w-2/3" />
            </Card>
            <Card className="p-5">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="mt-5 h-3 w-full" />
            </Card>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
            {[0, 1].map((i) => (
              <Card key={i} className="p-5">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="mt-6 h-[200px] w-full" />
              </Card>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="请求总数"
              value={formatNumber(s.requests)}
              hint={
                <>
                  对话 {formatCompact(s.chatCount)} · 图片 {formatCompact(s.imageCount)}
                </>
              }
              icon={ArrowUpRight}
              spark={metrics.requests}
            />
            <MetricCard
              label="成功率"
              value={formatPercent(s.successRate)}
              hint={<>失败 {formatNumber(metrics.failures)} 次</>}
              icon={ShieldCheck}
              spark={metrics.errors}
              sparkTone="danger"
            />
            <MetricCard
              label="P95 延迟"
              value={formatMs(s.p95Ms)}
              hint={<>P50 {formatMs(s.p50Ms)}</>}
              icon={Clock}
              spark={metrics.latency}
            />
            <MetricCard
              label="在飞请求"
              value={formatNumber(s.inflight)}
              hint={
                <>
                  排队 {formatNumber(s.queueDepth)} / {formatNumber(s.queueMax)}
                </>
              }
              icon={Gauge}
            >
              <div className="mt-2.5 flex gap-1.5">
                <span className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-line bg-white/[0.02] px-1.5 py-1 text-[10.5px] text-muted">
                  <MessageSquare className="h-3 w-3" aria-hidden />
                  对话 {formatNumber(s.lanes.chat.active)}
                </span>
                <span className="inline-flex flex-1 items-center justify-center gap-1 rounded-md border border-line bg-white/[0.02] px-1.5 py-1 text-[10.5px] text-muted">
                  <ImageIcon className="h-3 w-3" aria-hidden />
                  图片 {formatNumber(s.lanes.image.active)}
                </span>
              </div>
            </MetricCard>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
            <QueueWaterLevel stats={s} />
            <UpstreamCard upstreams={s.upstreams} />
          </div>

          <div className="mt-4">
            <ChartsRow series={s.series} window={window} totalRequests={s.requests} />
          </div>
        </>
      )}

      <Card className="mt-4 overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-3 pt-5">
          <div>
            <h3 className="text-[13.5px] font-semibold text-fg">最近请求</h3>
            <p className="mt-1 flex items-center gap-1.5 text-[12px] text-muted">
              虚拟滚动仅渲染可视行 · 最近 200 条
              {requests.refreshing ? (
                <span className="flex items-center gap-1 text-[11px] text-faint">
                  <RefreshCw className="h-3 w-3 animate-spin" aria-hidden />
                  更新中
                </span>
              ) : null}
            </p>
          </div>
          <Link
            to="/logs"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[12px] text-muted transition-colors hover:bg-white/[0.05] hover:text-fg"
          >
            查看日志
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </div>

        {requests.status === 'error' && !requests.data ? (
          <ErrorState title="最近请求加载失败" error={requests.error} onRetry={requests.reload} />
        ) : (
          <RequestsTable
            items={requests.data?.items ?? []}
            loading={requests.status === 'loading'}
            onSelect={setSelected}
          />
        )}
      </Card>

      <Dialog
        open={Boolean(selected)}
        onOpenChange={(open) => !open && setSelected(null)}
        title="请求详情"
        description={selected ? formatTime(selected.ts) : undefined}
        size="md"
      >
        {selected ? (
          <dl className="space-y-2 text-[12.5px]">
            {[
              ['路径', selected.path],
              ['状态码', String(selected.status)],
              ['类型', selected.kind],
              ['排队耗时', formatMs(selected.queue_ms)],
              ['上游耗时', formatMs(selected.upstream_ms)],
              ['总耗时', formatMs(selected.total_ms)],
              ['密钥', selected.key_name ?? shortId(selected.key_id)],
              ['代理', selected.proxy_id ?? '—'],
              ['错误码', selected.error_code ?? '—'],
            ].map(([label, value]) => (
              <div key={label} className="flex items-baseline justify-between gap-4 border-b border-line/60 pb-2 last:border-b-0">
                <dt className="text-faint">{label}</dt>
                <dd className={cn('truncate text-right text-muted', label === '路径' && 'mono text-[11.5px]')}>{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
      </Dialog>

      {stats.status === 'success' && s && s.series.length === 0 ? (
        <div className="mt-4 flex items-center gap-2 rounded-xl border border-warn/20 bg-warn-soft px-3.5 py-2.5 text-[12px] text-warn">
          <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden />
          当前窗口内没有请求数据，图表与统计将以 0 显示。
        </div>
      ) : null}
    </div>
  );
}
