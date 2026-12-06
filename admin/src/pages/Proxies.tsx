import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Activity,
  AlertTriangle,
  Globe2,
  Network,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Trash2,
  Zap,
} from 'lucide-react';
import { api, errorMessage, type ProxyNode } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatBytes, formatMs, formatNumber, formatPercent, formatRelative, toPercent } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/Button';
import { FieldError, Input, Label, Switch } from '@/components/ui/Field';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { ConfirmDialog, Drawer } from '@/components/ui/Overlay';
import { Slider } from '@/components/ui/Slider';
import { Badge, Card } from '@/components/ui/Surface';

/* ------------------------------ 健康点 ------------------------------ */

function HealthDot({ health }: { health: ProxyNode['health'] }) {
  const ok = health.ok;
  const checked = Boolean(health.checked_at);
  return (
    <span className="relative flex h-2.5 w-2.5 shrink-0" aria-hidden>
      {ok && checked ? (
        <span className="absolute inset-0 rounded-full bg-accent/50 animate-pulse-dot" />
      ) : null}
      <span
        className={cn(
          'relative h-2.5 w-2.5 rounded-full',
          ok ? 'bg-accent' : checked ? 'bg-danger' : 'bg-faint',
        )}
      />
    </span>
  );
}

/* ------------------------------ Sparkline ------------------------------ */

function Sparkline({ values, ok, id }: { values: number[]; ok: boolean; id: string }) {
  const valid = values.filter((v) => Number.isFinite(v));
  if (valid.length < 2) {
    return (
      <span className="flex h-[38px] w-[132px] items-center justify-end text-[10px] text-faint">
        暂无采样
      </span>
    );
  }
  const data = valid;
  const w = 132;
  const h = 38;
  const max = Math.max(...data);
  const min = Math.min(...data);
  const span = Math.max(1, max - min);
  const points = data.map((v, i) => {
    const x = (i / (data.length - 1)) * w;
    const y = h - 3 - ((v - min) / span) * (h - 8);
    return [x, y] as const;
  });
  const line = points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${w},${h} L0,${h} Z`;
  const color = ok ? '#22D3A5' : '#F87171';
  const gradientId = `spark-${id}`;

  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label="延迟采样趋势" className="overflow-visible">
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity={0.24} />
          <stop offset="100%" stopColor={color} stopOpacity={0} />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${gradientId})`} />
      <path d={line} fill="none" stroke={color} strokeWidth={1.4} strokeLinecap="round" strokeLinejoin="round" />
      {points.length > 0 ? (
        <circle cx={points[points.length - 1][0]} cy={points[points.length - 1][1]} r={2} fill={color} />
      ) : null}
    </svg>
  );
}

/* ------------------------------ 节点卡片 ------------------------------ */

function ProxyCard({
  proxy,
  history,
  checking,
  busy,
  onCheck,
  onToggle,
  onWeight,
  onDelete,
}: {
  proxy: ProxyNode;
  history: number[];
  checking: boolean;
  busy: boolean;
  onCheck: () => void;
  onToggle: (enabled: boolean) => void;
  onWeight: (weight: number) => void;
  onDelete: () => void;
}) {
  const [weight, setWeight] = useState(proxy.weight);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    setWeight(proxy.weight);
    setDirty(false);
  }, [proxy.weight]);

  const rate = toPercent(proxy.stats.successRate);
  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <HealthDot health={proxy.health} />
            <p className="truncate text-[13.5px] font-semibold text-fg">{proxy.label}</p>
            {!proxy.enabled ? <Badge tone="neutral">已停用</Badge> : null}
          </div>
          <p className="mono mt-1.5 truncate text-[11.5px] text-faint">
            {proxy.host}:{proxy.port} · {proxy.type}
            {proxy.username ? ' · 已认证' : ''}
          </p>
        </div>
        <Switch
          checked={proxy.enabled}
          disabled={busy}
          onCheckedChange={onToggle}
          label={`${proxy.enabled ? '停用' : '启用'}节点 ${proxy.label}`}
        />
      </div>

      <div className="mt-4 flex items-end justify-between gap-3">
        <div>
          <p className="text-[11px] text-faint">当前延迟</p>
          <p
            className={cn(
              'nums text-[21px] font-semibold leading-7',
              proxy.health.ok ? 'text-fg' : 'text-muted',
            )}
          >
            {proxy.health.latency_ms != null ? formatMs(proxy.health.latency_ms) : '—'}
          </p>
          <p className="mt-0.5 text-[10.5px] text-faint">
            {proxy.health.ok ? '健康' : proxy.health.checked_at ? '异常' : '未检测'}
            {proxy.health.checked_at ? ` · ${formatRelative(proxy.health.checked_at)}` : ''}
          </p>
        </div>
        <Sparkline values={history} ok={proxy.health.ok} id={proxy.id} />
      </div>

      {proxy.health.error ? (
        <p className="mt-2 line-clamp-2 rounded-lg border border-danger/20 bg-danger-soft px-2.5 py-1.5 text-[11px] leading-4 text-danger">
          {proxy.health.error}
        </p>
      ) : null}

      <dl className="mt-4 grid grid-cols-3 gap-2 rounded-xl border border-line bg-white/[0.015] px-3 py-2.5 text-[11px]">
        <div>
          <dt className="text-faint">请求</dt>
          <dd className="nums mt-0.5 text-[12.5px] text-fg">{formatNumber(proxy.stats.requests)}</dd>
        </div>
        <div>
          <dt className="text-faint">成功率</dt>
          <dd
            className={cn(
              'nums mt-0.5 text-[12.5px]',
              rate >= 99 ? 'text-accent' : rate >= 95 ? 'text-warn' : 'text-danger',
            )}
          >
            {formatPercent(proxy.stats.successRate)}
          </dd>
        </div>
        <div>
          <dt className="text-faint">今日流量</dt>
          <dd className="nums mt-0.5 text-[12.5px] text-fg">{formatBytes(proxy.stats.todayBytes)}</dd>
        </div>
      </dl>

      <div className="mt-4">
        <div className="flex items-center justify-between text-[11.5px]">
          <span className="text-faint">分流权重</span>
          <span className="nums text-muted">{weight}</span>
        </div>
        <div className="mt-2">
          <Slider
            ariaLabel={`${proxy.label} 的分流权重`}
            value={weight}
            min={1}
            max={100}
            step={1}
            disabled={busy}
            onValueChange={(v) => {
              setWeight(v);
              setDirty(v !== proxy.weight);
            }}
            onValueCommit={(v) => {
              if (v !== proxy.weight) onWeight(v);
              setDirty(false);
            }}
          />
        </div>
        <p className="mt-1 text-[10.5px] text-faint">{dirty ? '松手后即时生效' : '加权轮询按此比例分流'}</p>
      </div>

      <div className="mt-4 flex items-center justify-between border-t border-line pt-3">
        <span className="text-[11px] text-faint">
          {proxy.health.checked_at ? `上次检测 ${formatRelative(proxy.health.checked_at)}` : '尚未检测'}
        </span>
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant="secondary"
            loading={checking}
            onClick={onCheck}
            icon={<Zap className="h-3.5 w-3.5" />}
          >
            {checking ? '检测中' : '重测'}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="text-danger hover:bg-danger/10"
            onClick={onDelete}
            icon={<Trash2 className="h-3.5 w-3.5" />}
            aria-label={`删除节点 ${proxy.label}`}
          >
            删除
          </Button>
        </div>
      </div>
    </Card>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export default function ProxiesPage() {
  const toast = useToast();
  const proxies = useAsync((signal) => api.proxies(signal), [], { refreshMs: 30_000 });
  const [history, setHistory] = useState<Record<string, number[]>>({});
  const lastCheckRef = useRef<Record<string, number>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<ProxyNode | null>(null);
  const [deleting, setDeleting] = useState(false);

  const items = proxies.data?.items ?? [];
  const mode = proxies.data?.mode ?? 'socks';

  // 客户端采样延迟趋势：mock 可直接给 health.history，真实后端随时间累积
  useEffect(() => {
    const list = proxies.data?.items ?? [];
    if (list.length === 0) return;
    setHistory((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const p of list) {
        const lat = p.health.history?.length ? p.health.history : p.health.latency_ms;
        if (lat == null) continue;
        const checkedAt = p.health.checked_at ?? 0;
        if ((lastCheckRef.current[p.id] ?? -1) === checkedAt) continue;
        lastCheckRef.current[p.id] = checkedAt;
        const series = next[p.id] ?? [];
        const values = Array.isArray(lat) ? lat : [...series, lat];
        next[p.id] = values.slice(-24);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [proxies.data]);

  const healthy = items.filter((p) => p.health.ok && p.enabled).length;
  const avgLatency = (() => {
    const ok = items.filter((p) => p.health.ok && p.health.latency_ms != null);
    if (ok.length === 0) return null;
    return ok.reduce((sum, p) => sum + (p.health.latency_ms ?? 0), 0) / ok.length;
  })();
  const totalBytes = items.reduce((sum, p) => sum + (p.stats.todayBytes ?? 0), 0);

  const applyItem = (item: ProxyNode) => {
    proxies.setData((prev) =>
      prev ? { ...prev, items: prev.items.map((p) => (p.id === item.id ? item : p)) } : prev,
    );
  };

  const checkOne = async (proxy: ProxyNode) => {
    setCheckingId(proxy.id);
    try {
      const res = await api.checkProxy(proxy.id);
      applyItem(res.item);
      toast.success(
        res.item.health.ok ? '节点可用' : '节点异常',
        res.item.health.ok
          ? `${proxy.label} · ${formatMs(res.item.health.latency_ms)}`
          : res.item.health.error ?? proxy.label,
      );
    } catch (err) {
      toast.error('检测失败', errorMessage(err));
    } finally {
      setCheckingId(null);
    }
  };

  const checkAll = async () => {
    setCheckingAll(true);
    try {
      const res = await api.checkAllProxies();
      proxies.setData((prev) => (prev ? { ...prev, items: res.items } : prev));
      const ok = res.items.filter((i) => i.health.ok).length;
      toast.success('批量重测完成', `${ok} / ${res.items.length} 个节点可用`);
    } catch (err) {
      toast.error('批量重测失败', errorMessage(err));
    } finally {
      setCheckingAll(false);
    }
  };

  const toggle = async (proxy: ProxyNode, enabled: boolean) => {
    setBusyId(proxy.id);
    try {
      const res = await api.updateProxy(proxy.id, { enabled });
      applyItem(res.item);
      toast.success(enabled ? '节点已启用' : '节点已停用', proxy.label);
    } catch (err) {
      toast.error('操作失败', errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const updateWeight = async (proxy: ProxyNode, weight: number) => {
    setBusyId(proxy.id);
    try {
      const res = await api.updateProxy(proxy.id, { weight });
      applyItem(res.item);
    } catch (err) {
      toast.error('权重保存失败', errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await api.deleteProxy(pendingDelete.id);
      proxies.setData((prev) =>
        prev ? { ...prev, items: prev.items.filter((p) => p.id !== pendingDelete.id) } : prev,
      );
      toast.success('节点已删除', pendingDelete.label);
      setPendingDelete(null);
    } catch (err) {
      toast.error('删除失败', errorMessage(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div>
      <PageHeader
        title="代理池"
        description="SOCKS5 节点健康、权重与当日流量。修改即时生效，无需重启。"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              loading={checkingAll}
              onClick={() => void checkAll()}
              icon={<RefreshCw className={cn('h-3.5 w-3.5', checkingAll && 'animate-spin')} />}
            >
              批量重测
            </Button>
            <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAddOpen(true)}>
              新增节点
            </Button>
          </>
        }
      />

      {mode === 'croxy' ? (
        <div className="mb-4 flex items-start gap-2.5 rounded-xl border border-warn/25 bg-warn-soft px-3.5 py-3 text-[12px] leading-5 text-warn">
          <ShieldAlert className="mt-px h-4 w-4 shrink-0" aria-hidden />
          <p>
            当前已回退到 <span className="mono">croxy</span> 网页会话模式：池内没有可用 SOCKS5
            节点。新增并启用健康节点后会自动切回 socks 分流。
          </p>
        </div>
      ) : null}

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          { label: '节点总数', value: formatNumber(items.length), icon: Server },
          { label: '健康节点', value: formatNumber(healthy), icon: Activity },
          { label: '平均延迟', value: avgLatency === null ? '—' : formatMs(avgLatency), icon: Zap },
          { label: '今日流量', value: formatBytes(totalBytes), icon: Globe2 },
        ].map((s) => (
          <Card key={s.label} className="flex items-center gap-3 px-4 py-3.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-white/[0.03] text-faint">
              <s.icon className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="text-[11px] text-faint">{s.label}</p>
              <p className="nums truncate text-[16px] font-semibold text-fg">{s.value}</p>
            </div>
          </Card>
        ))}
      </div>

      {proxies.status === 'loading' && !proxies.data ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Card key={i} className="p-5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="mt-2 h-3 w-40" />
              <Skeleton className="mt-6 h-8 w-24" />
              <Skeleton className="mt-4 h-16 w-full" />
              <Skeleton className="mt-4 h-4 w-full" />
            </Card>
          ))}
        </div>
      ) : proxies.status === 'error' && !proxies.data ? (
        <Card>
          <ErrorState title="代理节点加载失败" error={proxies.error} onRetry={proxies.reload} />
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={Network}
            title="还没有代理节点"
            description="添加 SOCKS5 节点后，上游请求会按权重轮询分流；全部节点失效时自动回退 croxy 网页会话。"
            action={
              <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAddOpen(true)}>
                新增节点
              </Button>
            }
          />
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {items.map((p) => (
              <ProxyCard
                key={p.id}
                proxy={p}
                history={history[p.id] ?? []}
                checking={checkingId === p.id}
                busy={busyId === p.id}
                onCheck={() => void checkOne(p)}
                onToggle={(enabled) => void toggle(p, enabled)}
                onWeight={(w) => void updateWeight(p, w)}
                onDelete={() => setPendingDelete(p)}
              />
            ))}
          </div>

          <p className="mt-4 flex items-center gap-1.5 text-[11px] text-faint">
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
            延迟 sparkline 为客户端采样趋势；服务端只保留最近一次健康检测结果。
          </p>
        </>
      )}

      <AddProxyDrawer open={addOpen} onOpenChange={setAddOpen} onCreated={() => proxies.reload()} />

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title="删除代理节点？"
        description={
          <>
            节点 <span className="mono text-fg">{pendingDelete?.label}</span>（{pendingDelete?.host}:
            {pendingDelete?.port}）将立即停止参与分流，正在进行的请求可能失败。
          </>
        }
        confirmLabel="删除"
        loading={deleting}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

/* ------------------------------ 新增节点抽屉 ------------------------------ */

function AddProxyDrawer({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: () => void;
}) {
  const toast = useToast();
  const [label, setLabel] = useState('');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [weight, setWeight] = useState(50);
  const [enabled, setEnabled] = useState(true);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setLabel('');
      setHost('');
      setPort('');
      setUsername('');
      setPassword('');
      setWeight(50);
      setEnabled(true);
      setSubmitted(false);
      setServerError(null);
    }
  }, [open]);

  const labelError = submitted && !label.trim() ? '请输入节点名称' : null;
  const hostError = submitted && !host.trim() ? '请输入主机地址' : null;
  const portError =
    submitted && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
      ? '端口需在 1–65535 之间'
      : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (labelError || hostError || portError) return;
    setBusy(true);
    try {
      await api.createProxy({
        label: label.trim(),
        host: host.trim(),
        port: Number(port),
        type: 'socks5',
        username: username.trim() || undefined,
        password: password || undefined,
        weight,
        enabled,
      });
      toast.success('节点已添加', label.trim());
      onCreated();
      onOpenChange(false);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="新增代理节点"
      description="仅支持 SOCKS5（可选账号密码）。保存后立即参与分流。"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" loading={busy} type="submit" form="add-proxy-form">
            添加并启用
          </Button>
        </>
      }
    >
      <form id="add-proxy-form" onSubmit={submit} noValidate className="space-y-4">
        <div>
          <Label htmlFor="proxy-label" required>
            名称
          </Label>
          <Input
            id="proxy-label"
            value={label}
            invalid={Boolean(labelError)}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="例如：HK-01"
            autoFocus
            disabled={busy}
          />
          <FieldError>{labelError}</FieldError>
        </div>

        <div className="grid grid-cols-[1fr_104px] gap-3">
          <div>
            <Label htmlFor="proxy-host" required>
              主机
            </Label>
            <Input
              id="proxy-host"
              value={host}
              invalid={Boolean(hostError)}
              onChange={(e) => setHost(e.target.value)}
              placeholder="127.0.0.1 或域名"
              className="mono"
              disabled={busy}
            />
            <FieldError>{hostError}</FieldError>
          </div>
          <div>
            <Label htmlFor="proxy-port" required>
              端口
            </Label>
            <Input
              id="proxy-port"
              inputMode="numeric"
              value={port}
              invalid={Boolean(portError)}
              onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))}
              placeholder="1080"
              disabled={busy}
            />
            <FieldError>{portError}</FieldError>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="proxy-user" hint="可选">
              用户名
            </Label>
            <Input
              id="proxy-user"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="off"
              disabled={busy}
            />
          </div>
          <div>
            <Label htmlFor="proxy-pass" hint="可选">
              密码
            </Label>
            <Input
              id="proxy-pass"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              disabled={busy}
            />
          </div>
        </div>

        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12.5px] font-medium text-muted">分流权重</span>
            <span className="nums text-[12.5px] text-fg">{weight}</span>
          </div>
          <Slider ariaLabel="新节点分流权重" value={weight} min={1} max={100} step={1} onValueChange={setWeight} />
          <p className="mt-1.5 text-[11.5px] text-faint">加权轮询按比例分配流量，权重越高承接越多。</p>
        </div>

        <div className="flex items-center justify-between rounded-xl border border-line bg-white/[0.02] px-3.5 py-3">
          <div>
            <p className="text-[12.5px] text-fg">立即启用</p>
            <p className="mt-0.5 text-[11.5px] text-faint">关闭时只保存配置，不参与分流。</p>
          </div>
          <Switch checked={enabled} onCheckedChange={setEnabled} label="立即启用节点" />
        </div>

        <FieldError>{serverError}</FieldError>
      </form>
    </Drawer>
  );
}
