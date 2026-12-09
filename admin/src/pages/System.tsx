import { useState, type ComponentType, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Cpu,
  Layers,
  Database,
  FolderOpen,
  HardDrive,
  KeyRound,
  PlayCircle,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react';
import {
  api,
  errorMessage,
  type RetentionSummary,
  type SelfCheckItem,
  type SelfCheckResult,
} from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatBytes, formatDateTime, formatDuration, formatNumber } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { Badge, Card } from '@/components/ui/Surface';

const FAILURE_ADVICE: Record<string, string> = {
  db_write:
    '检查数据目录权限与磁盘空间（DATA_DIR），并查看服务端日志中的 SQLITE_BUSY / disk I/O 错误。',
  captcha:
    '检查 CAPTCHA_SOLVER 指向的验证码服务是否已启动并监听 127.0.0.1；或在配置中心放宽 /readyz 的 captcha 检查。',
  upstream:
    '检查上游凭据与网络；socks 模式请到代理池页批量重测节点，或在配置中心调整 pool.size / 分流策略。',
  output_dir:
    '检查 OUT_DIR 的挂载与写入权限（Docker volume 映射），确认容器内用户可写。',
  admin_bundle:
    '重新构建前端（pnpm --prefix admin run build），确认 admin/dist/index.html 存在且可读。',
};

function adviceFor(check: SelfCheckItem): string {
  return FAILURE_ADVICE[check.id] ?? '查看服务端日志定位具体原因后重试。';
}

function StatCard({
  icon: Icon,
  label,
  value,
  hint,
}: {
  icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  label: string;
  value: ReactNode;
  hint?: ReactNode;
}) {
  return (
    <Card className="flex items-start gap-3 p-5">
      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-white/[0.03] text-faint">
        <Icon className="h-4 w-4" strokeWidth={1.8} aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="text-[11.5px] text-faint">{label}</p>
        <p className="nums mt-0.5 truncate text-[16px] font-semibold text-fg">{value}</p>
        {hint ? <p className="mt-0.5 truncate text-[11px] text-faint">{hint}</p> : null}
      </div>
    </Card>
  );
}

function PathRow({ label, value }: { label: string; value?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/60 py-2.5 last:border-b-0">
      <span className="shrink-0 text-[12px] text-faint">{label}</span>
      <div className="flex min-w-0 items-center gap-1">
        <span className="mono truncate text-[11.5px] text-muted" title={value}>
          {value || '—'}
        </span>
        {value ? <CopyButton text={value} iconOnly variant="ghost" ariaLabel={`复制${label}`} className="h-6 w-6 px-0" /> : null}
      </div>
    </div>
  );
}

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/60 py-2.5 last:border-b-0">
      <span className="shrink-0 text-[12px] text-faint">{label}</span>
      <span className="min-w-0 truncate text-right text-[12px] text-muted">{children}</span>
    </div>
  );
}

function SelfCheckList({ result }: { result: SelfCheckResult }) {
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
        <Badge tone={result.ok ? 'success' : 'danger'} dot>
          {result.ok ? '全部通过' : '存在失败项'}
        </Badge>
        <span className="text-faint">检查时间 {formatDateTime(result.checkedAt)}</span>
      </div>
      <ul className="space-y-2">
        {result.checks.map((check) => (
          <li
            key={check.id}
            className={cn(
              'rounded-xl border px-3.5 py-3',
              check.ok ? 'border-line bg-white/[0.015]' : 'border-danger/25 bg-danger-soft',
            )}
          >
            <div className="flex items-start gap-2.5">
              {check.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-accent" aria-hidden />
              ) : (
                <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-2">
                  <p className="text-[12.5px] font-medium text-fg">{check.label}</p>
                  <span className="mono text-[10.5px] text-faint">{check.id}</span>
                  {typeof check.ms === 'number' ? (
                    <span className="nums ml-auto text-[10.5px] text-faint">{check.ms} ms</span>
                  ) : null}
                </div>
                <p className={cn('mt-1 break-words text-[11.5px] leading-5', check.ok ? 'text-muted' : 'text-danger')}>
                  {check.detail}
                </p>
                {!check.ok ? (
                  <p className="mt-1.5 flex items-start gap-1.5 text-[11px] leading-5 text-warn">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                    下一步：{adviceFor(check)}
                  </p>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function SystemPage() {
  const toast = useToast();
  const navigate = useNavigate();
  const system = useAsync((signal) => api.system(signal), [], { refreshMs: 30_000 });
  const [checking, setChecking] = useState(false);
  const models = useAsync((signal) => api.models(signal), []);
  const [sweeping, setSweeping] = useState(false);
  const [sweepResult, setSweepResult] = useState<RetentionSummary | null>(null);

  const runSweep = async () => {
    if (sweeping) return;
    setSweeping(true);
    try {
      const result = await api.retentionSweep();
      setSweepResult(result.summary);
      toast.show(result.ok ? 'success' : 'info', '清理完成');
      void system.reload();
    } catch (error) {
      toast.show('error', '清理失败', errorMessage(error));
    } finally {
      setSweeping(false);
    }
  };
  const [checkResult, setCheckResult] = useState<SelfCheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  const data = system.data;

  const runSelfCheck = async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const result = await api.selfcheck();
      setCheckResult(result);
      if (result.ok) toast.success('自检通过', `${result.checks.length} 项检查全部正常`);
      else {
        const failed = result.checks.filter((c) => !c.ok).length;
        toast.error(`自检发现 ${failed} 项异常`, '展开对应项查看下一步建议');
      }
    } catch (err) {
      setCheckError(errorMessage(err));
      toast.error('自检失败', errorMessage(err));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="系统"
        description="运行时信息与一键自检。失败项会给出下一步处理建议。"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={system.reload}
              loading={system.refreshing}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            >
              刷新
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={() => void runSelfCheck()}
              loading={checking}
              icon={<PlayCircle className="h-3.5 w-3.5" />}
            >
              一键自检
            </Button>
          </>
        }
      />

      {system.status === 'error' && !data ? (
        <Card>
          <ErrorState title="系统信息加载失败" error={system.error} onRetry={system.reload} />
        </Card>
      ) : !data ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Card key={i} className="p-5">
                <Skeleton className="h-3 w-16" />
                <Skeleton className="mt-3 h-5 w-24" />
              </Card>
            ))}
          </div>
          <Card className="p-5">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="mt-4 h-40 w-full" />
          </Card>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <StatCard
              icon={Cpu}
              label="版本"
              value={data.version ? `v${data.version.replace(/^v/, '')}` : '—'}
              hint={<span className="mono">{data.nodeVersion}</span>}
            />
            <StatCard
              icon={Clock}
              label="运行时长"
              value={formatDuration(data.uptimeMs)}
              hint={data.startedAt ? `启动于 ${formatDateTime(data.startedAt)}` : undefined}
            />
            <StatCard
              icon={Server}
              label="进程"
              value={`PID ${data.pid} · ${data.workers} worker`}
              hint={<span className="mono">{data.platform}</span>}
            />
            <StatCard
              icon={HardDrive}
              label="内存"
              value={formatBytes(data.memory?.rssBytes)}
              hint={`堆 ${formatBytes(data.memory?.heapUsedBytes)}`}
            />
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-2">
            <Card className="p-5">
              <div className="mb-2 flex items-center justify-between">
                <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                  <FolderOpen className="h-4 w-4 text-faint" aria-hidden />
                  路径
                </h3>
                <CopyButton text={JSON.stringify(data.paths ?? {}, null, 2)} size="sm" variant="ghost" label="复制全部" />
              </div>
              <PathRow label="数据目录" value={data.paths?.dataDir} />
              <PathRow label="数据库文件" value={data.paths?.dbFile} />
              <PathRow label="图片目录" value={data.paths?.outputDir} />
              <PathRow label="后台静态资源" value={data.paths?.adminDist} />
            </Card>

            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <Database className="h-4 w-4 text-faint" aria-hidden />
                存储
              </h3>
              <InfoRow label="数据库体积">
                <span className="nums">{formatBytes(data.db?.sizeBytes)}</span>
                {data.db?.walBytes ? <span className="ml-2 text-faint">WAL {formatBytes(data.db.walBytes)}</span> : null}
              </InfoRow>
              <InfoRow label="可写">
                {data.db?.writable ? <Badge tone="success" dot>可写</Badge> : <Badge tone="danger" dot>不可写</Badge>}
              </InfoRow>
              <InfoRow label="迁移版本">
                <span className="nums">{data.db?.migrations ?? '—'}</span>
              </InfoRow>
              <InfoRow label="图片文件">
                <span className="nums">{formatNumber(data.output?.files)}</span> 个 ·{' '}
                <span className="nums">{formatBytes(data.output?.bytes)}</span>
              </InfoRow>
            </Card>
          </div>

          <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <Activity className="h-4 w-4 text-faint" aria-hidden />
                上游
              </h3>
              <InfoRow label="模式">
                <Badge tone={data.upstream?.mode === 'socks' ? 'success' : 'warn'} dot>
                  {data.upstream?.mode ?? '—'}
                </Badge>
              </InfoRow>
              <InfoRow label="代理节点">
                <span className="nums text-fg">{formatNumber(data.upstream?.proxies?.alive)}</span>
                <span className="text-faint"> / {formatNumber(data.upstream?.proxies?.total)} 存活</span>
              </InfoRow>
              <InfoRow label="默认模型">
                <span className="mono">{data.upstream?.defaultModel ?? '—'}</span>
              </InfoRow>
            </Card>

            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <ShieldCheck className="h-4 w-4 text-faint" aria-hidden />
                验证码服务
              </h3>
              <InfoRow label="状态">
                {data.captcha?.ok ? <Badge tone="success" dot>可达</Badge> : <Badge tone="danger" dot>不可用</Badge>}
              </InfoRow>
              <InfoRow label="延迟">
                <span className="nums">{data.captcha?.latencyMs != null ? `${data.captcha.latencyMs} ms` : '—'}</span>
              </InfoRow>
              <InfoRow label="地址">
                <span className="mono break-all">{data.captcha?.url ?? '—'}</span>
              </InfoRow>
              {data.captcha?.error ? (
                <p className="mt-2 rounded-lg border border-danger/20 bg-danger-soft px-2.5 py-1.5 text-[11px] text-danger">
                  {data.captcha.error}
                </p>
              ) : null}
            </Card>

            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <Layers className="h-4 w-4 text-faint" aria-hidden />
                模型
                <Badge tone="neutral">{models.data?.items.length ?? 0} 个</Badge>
              </h3>
              <div className="space-y-1.5">
                {[...(models.data?.items ?? [])]
                  .sort((a, b) => (a.kind === 'image' ? -1 : 0) - (b.kind === 'image' ? -1 : 0))
                  .map((model) => (
                  <div key={model.id} className="flex items-center justify-between gap-2">
                    <span className="mono min-w-0 truncate text-[11.5px] text-muted">{model.id}</span>
                    {model.kind === 'image' ? (
                      <Badge tone="success">图片</Badge>
                    ) : (
                      <Badge tone="neutral">对话</Badge>
                    )}
                  </div>
                  ))}
              </div>
              <p className="mt-2 text-[11px] leading-4 text-faint">
                图片模型可用三种接口调用：generations / edits / chat.completions
              </p>
              <Button size="sm" variant="secondary" className="mt-3 w-full" onClick={() => navigate('/admin/gallery')}>
                去画廊
              </Button>
            </Card>

            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <HardDrive className="h-4 w-4 text-faint" aria-hidden />
                本地图片
              </h3>
              <InfoRow label="留存天数">
                <span className="nums text-fg">
                  {data.output?.retention?.days ? `${data.output.retention.days} 天` : '永久'}
                </span>
              </InfoRow>
              <InfoRow label="数量上限">
                <span className="nums">
                  {data.output?.retention?.maxFiles ? formatNumber(data.output.retention.maxFiles) : '不限'}
                </span>
              </InfoRow>
              <InfoRow label="公开 URL">
                {data.output?.retention?.publicUrls === false ? (
                  <Badge tone="warn" dot>需 API Key</Badge>
                ) : (
                  <Badge tone="success" dot>免鉴权</Badge>
                )}
              </InfoRow>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3 w-full"
                onClick={() => void runSweep()}
                disabled={sweeping}
                icon={sweeping ? <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden /> : undefined}
              >
                {sweeping ? '清理中…' : '立即清理'}
              </Button>
              {sweepResult ? (
                <p className="mt-2 text-[11px] leading-5 text-muted">
                  {sweepResult.skipped
                    ? '留存清理未启用（配置中心里把天数或数量上限设为大于 0 即生效）'
                    : `扫描 ${sweepResult.scanned ?? 0} 个，按天数删 ${sweepResult.deletedByAge ?? 0} 个、按数量删 ${
                        sweepResult.deletedByCount ?? 0
                      } 个，释放 ${formatBytes(sweepResult.bytesFreed ?? 0)}`}
                </p>
              ) : null}
            </Card>

            <Card className="p-5">
              <h3 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                <KeyRound className="h-4 w-4 text-faint" aria-hidden />
                密钥
              </h3>
              <InfoRow label="数量">
                <span className="nums text-fg">{formatNumber(data.keys?.total)}</span>
              </InfoRow>
              <InfoRow label="内置兼容密钥">
                {data.keys?.legacy?.present ? (
                  <Badge tone="warn" dot>
                    {data.keys.legacy.source ?? '存在'}
                  </Badge>
                ) : (
                  <span className="text-faint">未启用</span>
                )}
              </InfoRow>
              {data.keys?.legacy?.preview ? (
                <p className="mono mt-2 text-[11.5px] text-muted">{data.keys.legacy.preview}</p>
              ) : null}
              <Button
                size="sm"
                variant="secondary"
                className="mt-3 w-full"
                onClick={() => navigate('/admin/keys')}
              >
                管理密钥
              </Button>
            </Card>
          </div>

          <Card className="mt-4 p-5">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-[13.5px] font-semibold text-fg">
                  <Check className="h-4 w-4 text-faint" aria-hidden />
                  一键自检
                </h3>
                <p className="mt-1 text-[12px] text-muted">
                  真跑：数据库写入回读、验证码可达、上游可用、图片目录可写、后台资源完整。
                </p>
              </div>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => void runSelfCheck()}
                loading={checking}
                icon={<Terminal className="h-3.5 w-3.5" />}
              >
                {checkResult ? '重新自检' : '开始自检'}
              </Button>
            </div>

            {checkError ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger-soft px-3.5 py-3 text-[12px] text-danger">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <div>
                  <p>自检请求失败：{checkError}</p>
                  <button
                    type="button"
                    className="mt-1 underline underline-offset-2 hover:text-fg"
                    onClick={() => void runSelfCheck()}
                  >
                    重试
                  </button>
                </div>
              </div>
            ) : checkResult ? (
              <SelfCheckList result={checkResult} />
            ) : (
              <EmptyState
                className="py-10"
                icon={Terminal}
                title="尚未自检"
                description="点击「开始自检」真实执行五项检查；失败项会给出下一步处理建议。"
                action={
                  <Button size="sm" variant="primary" onClick={() => void runSelfCheck()} loading={checking}>
                    开始自检
                  </Button>
                }
              />
            )}
          </Card>
        </>
      )}

      <p className="mt-4 flex items-center gap-1.5 text-[11px] text-faint">
        <Copy className="h-3.5 w-3.5" aria-hidden />
        系统信息来自 <span className="mono">GET /admin/api/system</span>，自检来自{' '}
        <span className="mono">POST /admin/api/system/selfcheck</span>。
      </p>
    </div>
  );
}
