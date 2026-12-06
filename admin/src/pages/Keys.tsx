import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Copy,
  KeyRound,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { ApiError, api, errorMessage, type AdminKey } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatDateTime, formatNumber, formatRelative } from '@/lib/format';
import { useAsync, useDebouncedValue } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { LegacyKeyCard } from '@/components/LegacyKeyCard';
import { CopyButton } from '@/components/ui/CopyButton';
import { Button, IconButton } from '@/components/ui/Button';
import { FieldError, Input, Label, Switch } from '@/components/ui/Field';
import { EmptyState, ErrorState, SkeletonTable } from '@/components/ui/Feedback';
import { ConfirmDialog, Drawer, Dialog } from '@/components/ui/Overlay';
import { MenuContent, MenuItem, MenuTrigger, DropdownMenu } from '@/components/ui/Menu';
import { Badge, Card } from '@/components/ui/Surface';
import { Segmented } from '@/components/ui/Segmented';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type StatusFilter = 'all' | 'active' | 'disabled';

function keyState(key: AdminKey): 'active' | 'disabled' | 'expired' {
  if (key.disabled) return 'disabled';
  if (key.expires_at && key.expires_at < Date.now()) return 'expired';
  return 'active';
}

function StateBadge({ record }: { record: AdminKey }) {
  const state = keyState(record);
  if (state === 'disabled') return <Badge tone="neutral" dot>已禁用</Badge>;
  if (state === 'expired') return <Badge tone="warn" dot>已过期</Badge>;
  return <Badge tone="success" dot>启用中</Badge>;
}

function QuotaCell({ item }: { item: AdminKey }) {
  if (!item.quota_daily) {
    return <span className="text-[11.5px] text-faint">不限制</span>;
  }
  const used = item.quota_used_today ?? 0;
  const pct = Math.min(100, (used / item.quota_daily) * 100);
  const tone = pct >= 100 ? 'bg-danger' : pct >= 80 ? 'bg-warn' : 'bg-accent/80';
  return (
    <div className="min-w-[110px] max-w-[150px]">
      <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
        <span className="nums text-muted">
          {formatNumber(used)}
          <span className="text-faint"> / {formatNumber(item.quota_daily)}</span>
        </span>
      </div>
      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]">
        <div className={cn('h-full rounded-full', tone)} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export default function KeysPage() {
  const toast = useToast();
  const [searchParams] = useSearchParams();
  const [query, setQuery] = useState(searchParams.get('q') ?? '');
  const [status, setStatus] = useState<StatusFilter>('all');
  const [createOpen, setCreateOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<AdminKey | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<{ name: string; plaintext: string } | null>(null);

  const debouncedQuery = useDebouncedValue(query, 280);
  const keys = useAsync((signal) => api.keys(debouncedQuery.trim() || undefined, signal), [debouncedQuery]);

  const items = keys.data?.items ?? [];
  const filtered = items.filter((k) => {
    if (status === 'active') return keyState(k) === 'active';
    if (status === 'disabled') return keyState(k) !== 'active';
    return true;
  });

  const patchKey = async (item: AdminKey, patch: Partial<Pick<AdminKey, 'disabled'>>) => {
    setBusyId(item.id);
    try {
      const res = await api.updateKey(item.id, patch);
      keys.setData((prev) =>
        prev ? { ...prev, items: prev.items.map((k) => (k.id === item.id ? { ...k, ...res.item } : k)) } : prev,
      );
      toast.success(patch.disabled === true ? '密钥已禁用' : '密钥已启用', item.name);
    } catch (err) {
      toast.error('操作失败', errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const resetQuota = async (item: AdminKey) => {
    setBusyId(item.id);
    try {
      const res = await api.resetQuota(item.id);
      keys.setData((prev) =>
        prev ? { ...prev, items: prev.items.map((k) => (k.id === item.id ? { ...k, ...res.item } : k)) } : prev,
      );
      toast.success('今日配额已重置', item.name);
    } catch (err) {
      toast.error('重置失败', errorMessage(err));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await api.deleteKey(pendingDelete.id);
      keys.setData((prev) =>
        prev ? { ...prev, items: prev.items.filter((k) => k.id !== pendingDelete.id) } : prev,
      );
      toast.success('密钥已删除', pendingDelete.name);
      setPendingDelete(null);
    } catch (err) {
      toast.error('删除失败', errorMessage(err));
    } finally {
      setDeleting(false);
    }
  };

  const activeCount = items.filter((k) => keyState(k) === 'active').length;

  return (
    <div>
      <PageHeader
        title="密钥"
        description="签发与管理 API 密钥。明文只在创建时显示一次，服务端仅存 sha256 哈希。"
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={keys.reload}
              icon={<RefreshCw className={cn('h-3.5 w-3.5', keys.refreshing && 'animate-spin')} />}
            >
              刷新
            </Button>
            <Button variant="primary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreateOpen(true)}>
              新建密钥
            </Button>
          </>
        }
      />

      <LegacyKeyCard />

      <Card className="overflow-hidden">
        <div className="flex flex-col gap-3 border-b border-line px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索名称或前缀"
              aria-label="搜索密钥"
              className="h-9 pl-9"
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              ariaLabel="密钥状态筛选"
              size="sm"
              value={status}
              onChange={setStatus}
              options={[
                { value: 'all', label: '全部' },
                { value: 'active', label: '启用' },
                { value: 'disabled', label: '禁用/过期' },
              ]}
            />
            <span className="text-[11.5px] text-faint">
              共 {formatNumber(items.length)} 个 · 启用 {formatNumber(activeCount)} 个
            </span>
          </div>
        </div>

        {keys.status === 'loading' && !keys.data ? (
          <SkeletonTable rows={6} cols={6} />
        ) : keys.status === 'error' && !keys.data ? (
          <ErrorState title="密钥列表加载失败" error={keys.error} onRetry={keys.reload} />
        ) : filtered.length === 0 ? (
          items.length === 0 ? (
            <EmptyState
              icon={KeyRound}
              title={debouncedQuery ? '没有匹配的密钥' : '还没有密钥'}
              description={
                debouncedQuery
                  ? '换个关键词试试，或清除搜索条件。'
                  : '创建第一个密钥，用于调用 /v1 接口。每个密钥可单独设置配额与过期时间。'
              }
              action={
                debouncedQuery ? (
                  <Button size="sm" variant="secondary" onClick={() => setQuery('')}>
                    清除搜索
                  </Button>
                ) : (
                  <Button size="sm" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreateOpen(true)}>
                    新建密钥
                  </Button>
                )
              }
            />
          ) : (
            <EmptyState
              icon={KeyRound}
              title="当前筛选下没有密钥"
              description="切换筛选条件查看其他状态的密钥。"
              action={
                <Button size="sm" variant="secondary" onClick={() => setStatus('all')}>
                  查看全部
                </Button>
              }
            />
          )
        ) : (
          <>
            {/* 桌面表格 */}
            <div className="hidden md:block">
              <Table className="min-w-0">
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH className="w-[180px]">名称</TH>
                    <TH className="w-[150px]">密钥</TH>
                    <TH className="w-[92px]">状态</TH>
                    <TH className="w-[150px]">今日配额</TH>
                    <TH className="w-[88px] text-right">累计请求</TH>
                    <TH className="hidden w-[118px] xl:table-cell">最后使用</TH>
                    <TH className="hidden w-[110px] xl:table-cell">过期</TH>
                    <TH className="w-[132px] text-right">操作</TH>
                  </TR>
                </THead>
                <TBody>
                  {filtered.map((item) => {
                    const state = keyState(item);
                    return (
                      <TR key={item.id}>
                        <TD>
                          <div className="flex items-center gap-2.5">
                            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-line bg-white/[0.03] text-[11px] font-semibold text-muted">
                              {item.name.slice(0, 1).toUpperCase()}
                            </span>
                            <span className="truncate font-medium text-fg">{item.name}</span>
                          </div>
                        </TD>
                        <TD>
                          <div className="flex items-center gap-1.5">
                            <span className="mono whitespace-nowrap text-[11.5px] text-muted">{item.prefix}…</span>
                            <CopyButton
                              text={item.prefix}
                              iconOnly
                              ariaLabel="复制密钥前缀"
                              label="复制前缀"
                              copiedLabel="已复制"
                              variant="ghost"
                              className="h-6 w-6 px-0"
                            />
                          </div>
                        </TD>
                        <TD>
                          <StateBadge record={item} />
                        </TD>
                        <TD>
                          <QuotaCell item={item} />
                        </TD>
                        <TD className="nums text-right text-fg">{formatNumber(item.request_count)}</TD>
                        <TD className="hidden text-[12px] xl:table-cell">{formatRelative(item.last_used_at)}</TD>
                        <TD className="hidden text-[12px] xl:table-cell">
                          {item.expires_at ? (
                            <span className={cn(state === 'expired' && 'text-warn')}>{formatDateTime(item.expires_at)}</span>
                          ) : (
                            <span className="text-faint">永久</span>
                          )}
                        </TD>
                        <TD>
                          <div className="flex items-center justify-end gap-1">
                            <Switch
                              checked={!item.disabled}
                              disabled={busyId === item.id}
                              onCheckedChange={(next) => void patchKey(item, { disabled: !next })}
                              label={`${item.disabled ? '启用' : '禁用'}密钥 ${item.name}`}
                            />
                            <IconButton
                              label={`重置 ${item.name} 的今日配额`}
                              onClick={() => void resetQuota(item)}
                              disabled={busyId === item.id}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                            </IconButton>
                            <DropdownMenu>
                              <MenuTrigger>
                                <button
                                  type="button"
                                  aria-label={`${item.name} 的更多操作`}
                                  className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-white/[0.05] hover:text-fg"
                                >
                                  <MoreHorizontal className="h-4 w-4" />
                                </button>
                              </MenuTrigger>
                              <MenuContent>
                                <MenuItem
                                  icon={<Copy className="h-3.5 w-3.5" />}
                                  onSelect={() => {
                                    void navigator.clipboard?.writeText(item.prefix);
                                    toast.success('已复制密钥前缀', item.prefix);
                                  }}
                                >
                                  复制前缀
                                </MenuItem>
                                <MenuItem
                                  icon={<RotateCcw className="h-3.5 w-3.5" />}
                                  onSelect={() => void resetQuota(item)}
                                >
                                  重置今日配额
                                </MenuItem>
                                <MenuItem
                                  danger
                                  icon={<Trash2 className="h-3.5 w-3.5" />}
                                  onSelect={() => setPendingDelete(item)}
                                >
                                  删除密钥
                                </MenuItem>
                              </MenuContent>
                            </DropdownMenu>
                          </div>
                        </TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            </div>

            {/* 移动卡片 */}
            <ul className="divide-y divide-line/70 md:hidden">
              {filtered.map((item) => {
                const state = keyState(item);
                return (
                  <li key={item.id} className="px-4 py-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="truncate text-[13.5px] font-medium text-fg">{item.name}</p>
                        <p className="mono mt-1 text-[11.5px] text-faint">{item.prefix}…</p>
                      </div>
                      <StateBadge record={item} />
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-2 text-[11.5px]">
                      <div className="text-faint">
                        累计请求 <span className="nums ml-1 text-muted">{formatNumber(item.request_count)}</span>
                      </div>
                      <div className="text-faint">
                        最后使用 <span className="ml-1 text-muted">{formatRelative(item.last_used_at)}</span>
                      </div>
                      <div className="text-faint">
                        过期{' '}
                        <span className={cn('ml-1', state === 'expired' ? 'text-warn' : 'text-muted')}>
                          {item.expires_at ? formatDateTime(item.expires_at) : '永久'}
                        </span>
                      </div>
                      <div className="text-faint">
                        配额{' '}
                        <span className="nums ml-1 text-muted">
                          {item.quota_daily ? `${formatNumber(item.quota_used_today ?? 0)}/${formatNumber(item.quota_daily)}` : '不限'}
                        </span>
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between">
                      <div className="flex items-center gap-2 text-[12px] text-muted">
                        <Switch
                          checked={!item.disabled}
                          disabled={busyId === item.id}
                          onCheckedChange={(next) => void patchKey(item, { disabled: !next })}
                          label={`${item.disabled ? '启用' : '禁用'}密钥 ${item.name}`}
                        />
                        <span>{item.disabled ? '已禁用' : '启用中'}</span>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button size="sm" variant="ghost" onClick={() => void resetQuota(item)} disabled={busyId === item.id}>
                          重置配额
                        </Button>
                        <Button size="sm" variant="ghost" className="text-danger hover:bg-danger/10" onClick={() => setPendingDelete(item)}>
                          删除
                        </Button>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        )}

        <div className="flex items-center gap-2 border-t border-line px-5 py-3 text-[11.5px] text-faint">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
          服务端只存 sha256 哈希，日志与接口响应永不包含完整密钥。
        </div>
      </Card>

      <CreateKeyDrawer
        open={createOpen}
        onOpenChange={setCreateOpen}
        onCreated={(payload) => {
          setCreateOpen(false);
          setCreatedKey(payload);
          keys.reload();
        }}
      />

      <OneTimeKeyDialog createdKey={createdKey} onClose={() => setCreatedKey(null)} />

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        title="删除密钥？"
        description={
          <>
            密钥 <span className="mono text-fg">{pendingDelete?.name}</span> 将立即失效，调用方会收到 401。
            历史请求日志会保留，但无法恢复该密钥。
          </>
        }
        confirmLabel="删除"
        loading={deleting}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

/* ------------------------------ 新建抽屉 ------------------------------ */

function CreateKeyDrawer({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (payload: { name: string; plaintext: string }) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [quota, setQuota] = useState('');
  const [expires, setExpires] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setName('');
      setQuota('');
      setExpires('');
      setSubmitted(false);
      setServerError(null);
    }
  }, [open]);

  const nameError = submitted && !name.trim() ? '请输入密钥名称' : null;
  const quotaError =
    submitted && quota.trim() !== '' && (!/^\d+$/.test(quota.trim()) || Number(quota) <= 0)
      ? '每日配额需为正整数'
      : null;
  const expiresError =
    submitted && expires.trim() !== '' && Number.isNaN(new Date(expires).getTime())
      ? '请选择有效的过期时间'
      : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (nameError || quotaError || expiresError || !name.trim()) return;

    setBusy(true);
    try {
      const res = await api.createKey({
        name: name.trim(),
        quota_daily: quota.trim() === '' ? null : Number(quota),
        expires_at: expires.trim() === '' ? null : new Date(expires).getTime(),
      });
      toast.success('密钥已创建', res.item.name);
      onCreated({ name: res.item.name, plaintext: res.key });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ERR_BAD_REQUEST') {
        setServerError(err.message);
      } else {
        setServerError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="新建密钥"
      description="明文仅在创建成功后显示一次，请立即保存。"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" loading={busy} type="submit" form="create-key-form">
            创建密钥
          </Button>
        </>
      }
    >
      <form id="create-key-form" onSubmit={submit} noValidate className="space-y-4">
        <div>
          <Label htmlFor="key-name" required>
            名称
          </Label>
          <Input
            id="key-name"
            value={name}
            invalid={Boolean(nameError)}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：生产环境 · 客户端 A"
            autoFocus
            maxLength={64}
            disabled={busy}
          />
          <FieldError>{nameError}</FieldError>
        </div>

        <div>
          <Label htmlFor="key-quota" hint="留空表示不限制">
            每日配额
          </Label>
          <Input
            id="key-quota"
            inputMode="numeric"
            value={quota}
            invalid={Boolean(quotaError)}
            onChange={(e) => setQuota(e.target.value.replace(/[^\d]/g, ''))}
            placeholder="1000"
            disabled={busy}
          />
          <FieldError>{quotaError}</FieldError>
          <p className="mt-1.5 text-[11.5px] leading-5 text-faint">按自然日统计，超出后返回 429 ERR_QUOTA_EXCEEDED。</p>
        </div>

        <div>
          <Label htmlFor="key-expires" hint="留空表示永久">
            过期时间
          </Label>
          <Input
            id="key-expires"
            type="datetime-local"
            value={expires}
            invalid={Boolean(expiresError)}
            onChange={(e) => setExpires(e.target.value)}
            disabled={busy}
            className="[color-scheme:dark]"
          />
          <FieldError>{expiresError}</FieldError>
        </div>

        <div className="rounded-xl border border-line bg-white/[0.02] px-3.5 py-3 text-[11.5px] leading-5 text-faint">
          <p className="mb-1 flex items-center gap-1.5 font-medium text-muted">
            <AlertTriangle className="h-3.5 w-3.5 text-warn" aria-hidden />
            创建后注意
          </p>
          密钥明文不会再次展示；如需轮换，请创建新密钥并停用旧密钥，避免直接删除导致调用方中断。
        </div>

        <FieldError>{serverError}</FieldError>
      </form>
    </Drawer>
  );
}

/* ------------------------------ 一次性明文 ------------------------------ */

function OneTimeKeyDialog({
  createdKey,
  onClose,
}: {
  createdKey: { name: string; plaintext: string } | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (createdKey) setSaved(false);
  }, [createdKey]);

  return (
    <Dialog
      open={Boolean(createdKey)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="密钥已创建"
      description={createdKey ? `「${createdKey.name}」的明文密钥` : undefined}
      dismissible={false}
      footer={
        <Button variant="primary" disabled={!saved} onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="space-y-3">
        <div className="flex items-start gap-2.5 rounded-xl border border-warn/25 bg-warn-soft px-3.5 py-3 text-[12px] leading-5 text-warn">
          <AlertTriangle className="mt-px h-4 w-4 shrink-0" aria-hidden />
          <span>只显示这一次。关闭后无法再次查看，只能重新创建。</span>
        </div>

        <div className="relative rounded-xl border border-line bg-bg/80 p-3">
          <code className="mono block break-all pr-10 text-[12.5px] leading-6 text-accent">{createdKey?.plaintext}</code>
          <div className="absolute right-2 top-2">
            <CopyButton
              text={createdKey?.plaintext ?? ''}
              iconOnly
              variant="ghost"
              ariaLabel="复制密钥明文"
              onCopied={() => toast.success('已复制到剪贴板')}
            />
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon={<Copy className="h-3.5 w-3.5" />}
            onClick={() => {
              void navigator.clipboard?.writeText(createdKey?.plaintext ?? '');
              toast.success('已复制到剪贴板');
            }}
          >
            复制密钥
          </Button>
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-white/[0.02] px-3.5 py-3 text-[12.5px] leading-5 text-muted">
          <input
            type="checkbox"
            checked={saved}
            onChange={(e) => setSaved(e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-line accent-accent"
          />
          <span>我已知晓：关闭后无法再次查看该密钥，只能重新创建。</span>
        </label>
      </div>
    </Dialog>
  );
}
