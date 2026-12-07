import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bug,
  CircleAlert,
  Dot,
  Download,
  Info,
  ScrollText,
  Search,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react';
import { api, type LogRow } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatNumber } from '@/lib/format';
import { useAsync, useDebouncedValue } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/Button';
import { Input, Switch } from '@/components/ui/Field';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { Card } from '@/components/ui/Surface';
import { StreamText } from '@/components/ui/StreamText';
import { Segmented } from '@/components/ui/Segmented';

type LevelFilter = 'all' | 'debug' | 'info' | 'warn' | 'error';

const LEVELS: { value: LevelFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'debug', label: 'Debug' },
  { value: 'info', label: 'Info' },
  { value: 'warn', label: 'Warn' },
  { value: 'error', label: 'Error' },
];

const LEVEL_STYLE: Record<
  string,
  { icon: LucideIcon; text: string; chip: string }
> = {
  error: { icon: CircleAlert, text: 'text-danger', chip: 'border-danger/25 bg-danger-soft' },
  warn: { icon: TriangleAlert, text: 'text-warn', chip: 'border-warn/25 bg-warn-soft' },
  info: { icon: Info, text: 'text-info', chip: 'border-info/25 bg-info-soft' },
  debug: { icon: Bug, text: 'text-faint', chip: 'border-line bg-white/[0.04]' },
  trace: { icon: Dot, text: 'text-faint', chip: 'border-line bg-white/[0.04]' },
};

function styleFor(level: string) {
  return LEVEL_STYLE[level.toLowerCase()] ?? LEVEL_STYLE.debug;
}

function fieldsToText(fields: LogRow['fields']): string {
  if (!fields) return '';
  try {
    return Object.entries(fields)
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join('  ');
  } catch {
    return '';
  }
}

function LogLevel({ level }: { level: string }) {
  const s = styleFor(level);
  const Icon = s.icon;
  return (
    <span
      className={cn(
        'inline-flex w-[62px] shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase tracking-wide',
        s.chip,
        s.text,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
      {level}
    </span>
  );
}

export default function LogsPage() {
  const [level, setLevel] = useState<LevelFilter>('all');
  const [query, setQuery] = useState('');
  const [autoScroll, setAutoScroll] = useState(true);
  const toast = useToast();
  const [expanded, setExpanded] = useState<string | null>(null);
  const debouncedQuery = useDebouncedValue(query, 250);

  const logs = useAsync(
    (signal) => api.logs({ level: level === 'all' ? undefined : level, limit: 200 }, signal),
    [level],
    { refreshMs: 3000 },
  );

  const scrollerRef = useRef<HTMLDivElement>(null);
  const topTsRef = useRef<number | null>(null);
  const [freshKey, setFreshKey] = useState<string | null>(null);

  const items = useMemo(() => {
    const raw = [...(logs.data?.items ?? [])].sort((a, b) => a.ts - b.ts);
    if (!debouncedQuery.trim()) return raw;
    const q = debouncedQuery.trim().toLowerCase();
    return raw.filter(
      (l) => l.msg?.toLowerCase().includes(q) || fieldsToText(l.fields).toLowerCase().includes(q),
    );
  }, [logs.data, debouncedQuery]);

  const counts = useMemo(() => {
    const raw = logs.data?.items ?? [];
    return {
      error: raw.filter((l) => l.level === 'error').length,
      warn: raw.filter((l) => l.level === 'warn').length,
    };
  }, [logs.data]);

  const downloadLogs = () => {
    if (items.length === 0) return;
    const lines = items.map((log) => {
      const ts = new Date(log.ts).toISOString();
      const level = String(log.level).toUpperCase();
      const fields = log.fields && Object.keys(log.fields).length > 0 ? ` ${JSON.stringify(log.fields)}` : '';
      return `${ts} ${level} ${log.msg}${fields}`;
    });
    const blob = new Blob([`${lines.join('\n')}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const link = document.createElement('a');
    link.href = url;
    link.download = `duckai-logs-${stamp}.log`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast.success('已下载当前日志', `${items.length} 条`);
  };

  useEffect(() => {
    if (!autoScroll) return;
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [items.length, autoScroll]);

  useEffect(() => {
    const top = items[0];
    if (!top) return;
    if (topTsRef.current !== null && top.ts !== topTsRef.current) {
      setFreshKey(`${top.ts}-0`);
    }
    topTsRef.current = top.ts;
  }, [items]);

  return (
    <div>
      <PageHeader
        title="日志"
        description="服务端结构化日志流。级别用颜色与图标双编码，便于快速扫读。"
        actions={
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2 text-[12px] text-muted">
              <Switch checked={autoScroll} onCheckedChange={setAutoScroll} label="自动滚动到底部" />
              <span className="hidden sm:inline">自动滚动</span>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={downloadLogs}
              disabled={items.length === 0}
              icon={<Download className="h-3.5 w-3.5" />}
            >
              下载日志
            </Button>
            <Button size="sm" variant="secondary" onClick={logs.reload} loading={logs.refreshing}>
              刷新
            </Button>
          </div>
        }
      />

      <Card className="mb-4">
        <div className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <Segmented ariaLabel="日志级别筛选" size="sm" value={level} onChange={setLevel} options={LEVELS} />
            <span className="flex items-center gap-1.5 text-[11px] text-faint">
              <span className="relative flex h-1.5 w-1.5" aria-hidden>
                <span className="absolute inset-0 rounded-full bg-accent/60 animate-pulse-dot" />
                <span className="relative h-1.5 w-1.5 rounded-full bg-accent" />
              </span>
              实时 · 每 3 秒
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索消息或字段"
                aria-label="搜索日志"
                className="h-8 pl-9 text-[12px]"
              />
            </div>
            <span className="flex items-center gap-2 text-[11px] text-faint">
              <span className="text-fg">{formatNumber(items.length)}</span> 条
              {counts.error > 0 ? <span className="text-danger">· {counts.error} 错误</span> : null}
              {counts.warn > 0 ? <span className="text-warn">· {counts.warn} 警告</span> : null}
            </span>
          </div>
        </div>
      </Card>

      <Card className="overflow-hidden">
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <div className="flex items-center gap-2 text-[11.5px] text-faint">
            <ScrollText className="h-3.5 w-3.5" aria-hidden />
            最近 200 条 · 点击行展开完整字段
          </div>
          <div className="flex items-center gap-2 text-[11px] text-faint">
            {autoScroll ? (
              <span className="inline-flex items-center gap-1.5 text-accent">
                <span className="h-1.5 w-1.5 rounded-full bg-accent" aria-hidden />
                跟随最新
              </span>
            ) : (
              <span>已暂停跟随</span>
            )}
          </div>
        </div>

        {logs.status === 'loading' && !logs.data ? (
          <div className="p-4">
            {Array.from({ length: 12 }).map((_, i) => (
              <div key={i} className="flex items-center gap-3 border-b border-line/40 py-2">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="h-3 w-12" />
                <Skeleton className="h-3 flex-1" style={{ opacity: 1 - i * 0.05 }} />
              </div>
            ))}
          </div>
        ) : logs.status === 'error' && !logs.data ? (
          <ErrorState title="日志加载失败" error={logs.error} onRetry={logs.reload} />
        ) : items.length === 0 ? (
          <EmptyState
            icon={ScrollText}
            title={debouncedQuery || level !== 'all' ? '没有匹配的日志' : '暂无日志'}
            description={
              debouncedQuery || level !== 'all'
                ? '调整级别筛选或清空搜索关键词。'
                : '服务产生日志后会实时出现在这里。'
            }
            action={
              debouncedQuery || level !== 'all' ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setQuery('');
                    setLevel('all');
                  }}
                >
                  清除筛选
                </Button>
              ) : null
            }
          />
        ) : (
          <div
            ref={scrollerRef}
            className="max-h-[min(640px,calc(100dvh-320px))] min-h-[320px] overflow-y-auto"
            role="log"
            aria-live={autoScroll ? 'polite' : 'off'}
            aria-relevant="additions"
          >
            {items.map((log, i) => {
              const s = styleFor(log.level);
              const fields = fieldsToText(log.fields);
              const expandedRow = expanded === `${log.ts}-${i}`;
              return (
                <Fragment key={`${log.ts}-${i}`}>
                <div
                  className={cn(
                    'group flex items-start gap-2.5 border-b border-line/40 px-3.5 py-2 font-mono text-[11.5px] leading-5 transition-colors',
                    'hover:bg-white/[0.02]',
                    log.level === 'error' && 'bg-danger/[0.03]',
                    log.level === 'warn' && 'bg-warn/[0.02]',
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setExpanded(expandedRow ? null : `${log.ts}-${i}`)}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                    aria-expanded={expandedRow}
                  >
                    <span className="w-[74px] shrink-0 text-faint">{new Date(log.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                    <LogLevel level={log.level} />
                    <span className={cn('min-w-0 flex-1 break-words', s.text === 'text-faint' ? 'text-muted' : 'text-fg')}>
                      {i === 0 && freshKey === `${log.ts}-0` ? (
                        <StreamText text={log.msg} className="text-pretty-wrap" />
                      ) : (
                        log.msg
                      )}
                      {fields ? (
                        <span className="ml-2 hidden break-all text-[10.5px] text-faint sm:inline">{fields}</span>
                      ) : null}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpanded(expandedRow ? null : `${log.ts}-${i}`)}
                    aria-label={expandedRow ? '收起字段' : '展开字段'}
                    className="shrink-0 rounded px-1 text-[10px] text-faint opacity-0 transition-opacity group-hover:opacity-100"
                  >
                    {expandedRow ? '收起' : '展开'}
                  </button>
                </div>
                {expandedRow ? (
                  <pre className="mono overflow-x-auto border-b border-line/40 bg-bg/50 px-3.5 py-2.5 text-[11px] leading-5 text-muted">
{JSON.stringify({ ts: log.ts, level: log.level, msg: log.msg, fields: log.fields }, null, 2)}
                  </pre>
                ) : null}
                </Fragment>
              );
            })}
          </div>
        )}
      </Card>

      <p className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-faint">
        <span>等宽字体 + 级别颜色/图标双编码</span>
        <span>自动滚动可随时关闭以保留阅读位置</span>
        <span>日志不包含完整密钥</span>
      </p>
    </div>
  );
}
