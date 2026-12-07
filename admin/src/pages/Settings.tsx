import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Info,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  SlidersHorizontal,
  Undo2,
} from 'lucide-react';
import { ApiError, api, errorMessage, type SettingItem } from '@/lib/api';
import { cn } from '@/lib/cn';
import { Collapse } from '@/components/ui/Collapse';
import { formatNumber } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { isOnboardingDismissed, setOnboardingDismissed } from '@/lib/onboarding';
import { PageHeader } from '@/components/layout/PageHeader';
import { Button } from '@/components/ui/Button';
import { FieldError, Input, Select, Switch } from '@/components/ui/Field';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { Slider } from '@/components/ui/Slider';
import { Badge, Card } from '@/components/ui/Surface';

const GROUP_META: Record<string, { label: string; desc: string }> = {
  queue: { label: '队列与并发', desc: '排队上限、单 key 并发与跨 key 轮转的相关阈值。' },
  chat: { label: '对话并发', desc: '与图片独立配额的对话链路并发控制。' },
  image: { label: '图片并发', desc: '图片生成链路独立配额，避免拖慢对话请求。' },
  timeouts: { label: '超时矩阵', desc: '排队、连接、首字节、空闲、总时长各自独立超时。' },
  pool: { label: '上游池', desc: '网页会话池规模与自动补充策略。' },
  breaker: { label: '熔断与重试', desc: '连续失败摘除、半开恢复与整体熔断阈值。' },
  proxy: { label: '代理与分流', desc: 'SOCKS5 节点选择策略与健康检查频率。' },
  log: { label: '日志与观测', desc: '日志级别、慢请求阈值与指标采样。' },
  admin: { label: '后台与安全', desc: '后台会话、登录限流与安全阈值。' },
  server: { label: '服务', desc: '服务端口、实例与运行模式。' },
  other: { label: '其它参数', desc: '未归类的运行时参数。' },
};

const GROUP_ORDER = ['queue', 'chat', 'image', 'timeouts', 'pool', 'breaker', 'proxy', 'log', 'admin', 'server'];

const SOURCE_META: Record<string, { label: string; tone: 'neutral' | 'info' | 'warn' | 'success' }> = {
  default: { label: '默认值', tone: 'neutral' },
  env: { label: '环境变量', tone: 'info' },
  db: { label: '面板修改', tone: 'success' },
  runtime: { label: '运行时', tone: 'warn' },
};

function groupOf(item: SettingItem): string {
  if (item.group) return item.group;
  const prefix = item.key.includes('.') ? item.key.split('.')[0] : 'other';
  return prefix === 'metrics' ? 'log' : prefix;
}

function formatValue(item: SettingItem, value: string | number | boolean): string {
  if (item.type === 'bool') return value ? '开' : '关';
  if (value === '' || value === null || value === undefined) return '—';
  return `${value}${item.unit ? ` ${item.unit}` : ''}`;
}

function enumValuesOf(item: SettingItem): string[] {
  if (Array.isArray(item.enumValues) && item.enumValues.length > 0) return item.enumValues;
  if (Array.isArray(item.values) && item.values.length > 0) return item.values;
  return [];
}

type DraftValue = string | number | boolean;
type Drafts = Record<string, DraftValue>;
type Errors = Record<string, string>;

interface GroupView {
  id: string;
  label: string;
  desc: string;
  items: SettingItem[];
}

/* ------------------------------ 单行控件 ------------------------------ */

function SettingControl({
  item,
  value,
  onChange,
  onResetDefault,
  dirty,
}: {
  item: SettingItem;
  value: DraftValue;
  onChange: (next: DraftValue) => void;
  onResetDefault: () => void;
  dirty: boolean;
}) {
  const isInt = item.type === 'int';
  const numeric = typeof value === 'number' ? value : Number(value);
  const min = item.min ?? (isInt ? 0 : undefined);
  const max = item.max ?? (isInt ? 100000 : undefined);
  const sliderMax = max ?? 100;
  const sliderMin = min ?? 0;
  const canSlider = isInt && !(item.min === undefined && item.max === undefined && Number(value) > 100000);

  return (
    <div className="flex w-full flex-wrap items-center gap-2 lg:w-auto lg:justify-end">
      {item.type === 'bool' ? (
        <div className="flex items-center gap-2">
          <span className="text-[12px] text-muted">{value ? '开启' : '关闭'}</span>
          <Switch checked={Boolean(value)} onCheckedChange={(next) => onChange(next)} label={item.label} />
        </div>
      ) : item.type === 'enum' ? (
        <Select
          aria-label={item.label}
          value={String(value)}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-[180px] text-[12px]"
        >
          {enumValuesOf(item).map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </Select>
      ) : item.type === 'string' ? (
        <Input
          aria-label={item.label}
          value={String(value)}
          onChange={(e) => onChange(e.target.value)}
          className="h-9 w-full sm:w-[240px]"
        />
      ) : (
        <div className="flex w-full items-center gap-2 sm:w-auto">
          {canSlider ? (
            <div className="w-[130px] shrink-0 sm:w-[150px]">
              <Slider
                ariaLabel={item.label}
                value={Number.isFinite(numeric) ? Math.min(sliderMax, Math.max(sliderMin, numeric)) : sliderMin}
                min={sliderMin}
                max={sliderMax}
                step={sliderMax - sliderMin > 200 ? Math.max(1, Math.round((sliderMax - sliderMin) / 100)) : 1}
                onValueChange={(v) => onChange(v)}
              />
            </div>
          ) : null}
          <Input
            aria-label={`${item.label}（数值）`}
            inputMode="numeric"
            value={String(value)}
            onChange={(e) => {
              const raw = e.target.value.replace(/[^\d]/g, '');
              onChange(raw === '' ? '' : Number(raw));
            }}
            className="h-9 w-full text-right sm:w-[96px]"
          />
          {item.unit ? <span className="w-14 shrink-0 text-[11px] text-faint">{item.unit}</span> : null}
        </div>
      )}

      {dirty ? (
        <Button
          size="sm"
          variant="ghost"
          className="shrink-0 text-faint hover:text-fg"
          onClick={onResetDefault}
          title={`恢复默认值 ${formatValue(item, item.default)}`}
        >
          <Undo2 className="h-3.5 w-3.5" aria-hidden />
          <span className="hidden sm:inline">恢复默认</span>
        </Button>
      ) : null}
    </div>
  );
}

/* ------------------------------ 单行 ------------------------------ */

function SettingRow({
  item,
  value,
  dirty,
  error,
  onChange,
  onResetDefault,
}: {
  item: SettingItem;
  value: DraftValue;
  dirty: boolean;
  error?: string;
  onChange: (next: DraftValue) => void;
  onResetDefault: () => void;
}) {
  const source = item.source ? SOURCE_META[item.source] : undefined;

  return (
    <div
      id={`setting-${item.key}`}
      className={cn(
        'flex flex-col gap-3 border-b border-line/60 px-5 py-4 last:border-b-0 lg:flex-row lg:items-center lg:justify-between',
        item.danger && dirty && 'bg-danger/[0.03]',
      )}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-[13px] font-medium text-fg">{item.label}</p>
          {dirty ? <Badge tone="info">未保存</Badge> : null}
          {item.restart ? <Badge tone="warn">需重启</Badge> : null}
          {!item.restart && item.live ? <Badge tone="success">{item.live}</Badge> : null}
          {source ? <Badge tone={source.tone}>{source.label}</Badge> : null}
          {item.danger ? <Badge tone="danger">危险</Badge> : null}
        </div>
        <p className="mono mt-1 break-all text-[11px] leading-4 text-faint">
          {item.key}
          {item.env ? ` · ${item.env}` : ''} · 默认 {formatValue(item, item.default)}
          {item.type === 'int' && (item.min !== undefined || item.max !== undefined)
            ? ` · 范围 ${item.min ?? '—'}–${item.max ?? '—'}`
            : ''}
        </p>
        {item.hint ? (
          <p className="mt-1 max-w-[62ch] text-[11.5px] leading-5 text-muted/90">{item.hint}</p>
        ) : null}
        {item.danger ? (
          <p className="mt-1 text-[11.5px] leading-5 text-danger/90">
            调整此项会立即影响在线流量，保存前会二次确认。
          </p>
        ) : null}
        <FieldError>{error}</FieldError>
      </div>

      <SettingControl
        item={item}
        value={value}
        dirty={dirty}
        onChange={onChange}
        onResetDefault={onResetDefault}
      />
    </div>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export default function SettingsPage() {
  const toast = useToast();
  const settings = useAsync((signal) => api.settings(signal), []);
  const [query, setQuery] = useState('');
  const [dirtyOnly, setDirtyOnly] = useState(false);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [confirmDanger, setConfirmDanger] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [quickStartHidden, setQuickStartHidden] = useState(() => isOnboardingDismissed());
  const barRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => settings.data?.items ?? [], [settings.data]);

  const valueOf = useCallback(
    (item: SettingItem): DraftValue => (item.key in drafts ? drafts[item.key] : item.value),
    [drafts],
  );
  const isDirty = useCallback(
    (item: SettingItem) => String(valueOf(item)) !== String(item.value),
    [valueOf],
  );

  const dirtyItems = useMemo(() => items.filter(isDirty), [items, isDirty]);
  const dirtyDanger = dirtyItems.filter((item) => item.danger);

  // 服务端值更新后，丢弃已与服务端一致的草稿
  useEffect(() => {
    setDrafts((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const item of items) {
        if (item.key in next && String(next[item.key]) === String(item.value)) {
          delete next[item.key];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [items]);

  const groups = useMemo<GroupView[]>(() => {
    const provided = settings.data?.groups ?? [];
    const ids = new Map<string, { label: string; desc: string }>();
    for (const group of provided) {
      ids.set(group.id, { label: group.label, desc: group.desc ?? '' });
    }
    for (const item of items) {
      const id = groupOf(item);
      if (!ids.has(id)) {
        const meta = GROUP_META[id] ?? GROUP_META.other;
        ids.set(id, { label: meta.label, desc: meta.desc });
      }
    }
    const order = (id: string) => {
      const index = GROUP_ORDER.indexOf(id);
      return index < 0 ? GROUP_ORDER.length : index;
    };
    const list = [...ids.entries()].map(([id, meta]) => ({ id, ...meta }));
    list.sort((a, b) => order(a.id) - order(b.id) || a.id.localeCompare(b.id));
    return list.map((group) => ({
      ...group,
      items: items.filter((item) => groupOf(item) === group.id),
    }));
  }, [settings.data, items]);

  const q = query.trim().toLowerCase();
  const visibleGroups = useMemo(() => {
    return groups
      .map((group) => ({
        ...group,
        items: group.items.filter((item) => {
          if (dirtyOnly && !isDirty(item)) return false;
          if (!q) return true;
          return (
            item.key.toLowerCase().includes(q) ||
            item.label.toLowerCase().includes(q) ||
            group.label.toLowerCase().includes(q)
          );
        }),
      }))
      .filter((group) => group.items.length > 0);
  }, [groups, dirtyOnly, isDirty, q]);

  const scrollToGroup = (id: string) => {
    const node = document.getElementById(`group-${id}`);
    if (!node) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
  };

  const setDraft = (item: SettingItem, next: DraftValue) => {
    setDrafts((prev) => ({ ...prev, [item.key]: next }));
    setErrors((prev) => {
      if (!(item.key in prev)) return prev;
      const copy = { ...prev };
      delete copy[item.key];
      return copy;
    });
  };

  const validateOne = (item: SettingItem, value: DraftValue): string | null => {
    if (item.type === 'int') {
      const numeric = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(numeric) || !Number.isInteger(numeric)) return '请输入整数';
      if (item.min !== undefined && numeric < item.min) return `不能小于 ${item.min}`;
      if (item.max !== undefined && numeric > item.max) return `不能大于 ${item.max}`;
    }
    if (item.type === 'string' && String(value).trim() === '') return '不能为空';
    if (item.type === 'enum' && !enumValuesOf(item).includes(String(value))) return '请选择有效取值';
    return null;
  };

  const applyResults = (updated: SettingItem[], failed: { key: string; message: string }[]) => {
    const updatedMap = new Map(updated.map((item) => [item.key, item]));
    settings.setData((prev) =>
      prev
        ? {
            ...prev,
            items: prev.items.map((item) => updatedMap.get(item.key) ?? item),
          }
        : prev,
    );
    const errorMap: Errors = {};
    for (const failure of failed) errorMap[failure.key] = failure.message;
    setErrors(errorMap);
    setDrafts((prev) => {
      const next = { ...prev };
      for (const key of Object.keys(errorMap)) delete next[key];
      return next;
    });
    if (failed.length > 0) {
      toast.error(`${failed.length} 项保存失败`, '已在对应参数下内联错误原因');
    } else if (updated.length > 0) {
      toast.success('已保存并即时生效', `${updated.length} 项参数已更新`);
    }
  };

  const saveAll = async () => {
    const changes: { key: string; value: DraftValue }[] = [];
    const clientErrors: Errors = {};
    for (const item of dirtyItems) {
      const value = valueOf(item);
      const message = validateOne(item, value);
      if (message) {
        clientErrors[item.key] = message;
        continue;
      }
      changes.push({ key: item.key, value: item.type === 'int' ? Number(value) : item.type === 'bool' ? Boolean(value) : value });
    }
    if (Object.keys(clientErrors).length > 0) {
      setErrors((prev) => ({ ...prev, ...clientErrors }));
      toast.error('存在不合法取值', '请修正标红的参数后再保存');
      return;
    }
    if (changes.length === 0) return;

    setSaving(true);
    setErrors({});
    try {
      const result = await api.updateSettings(changes);
      applyResults(result.updated, result.errors);
    } catch (err) {
      // 旧后端只支持单项 PATCH：逐个降级保存
      if (err instanceof ApiError && (err.status === 400 || err.status === 404)) {
        const updated: SettingItem[] = [];
        const failed: { key: string; message: string }[] = [];
        for (const change of changes) {
          try {
            const res = await api.updateSetting(change.key, change.value);
            if (res.item) updated.push(res.item);
          } catch (inner) {
            failed.push({ key: change.key, message: errorMessage(inner) });
          }
        }
        applyResults(updated, failed);
      } else {
        toast.error('保存失败', errorMessage(err));
      }
    } finally {
      setSaving(false);
    }
  };

  const onSaveClick = () => {
    if (dirtyDanger.length > 0) {
      setConfirmDanger(true);
      return;
    }
    void saveAll();
  };

  const resetAll = async () => {
    setResetting(true);
    try {
      const res = await api.resetSettings();
      toast.success('已重置为默认值', res.reset?.length ? `${res.reset.length} 项参数已恢复默认` : '全部参数已恢复默认');
      setConfirmReset(false);
      setDrafts({});
      setErrors({});
      settings.reload();
    } catch (err) {
      toast.error('重置失败', errorMessage(err));
    } finally {
      setResetting(false);
    }
  };

  const groupStats = useMemo(() => {
    return {
      total: items.length,
      groups: groups.length,
      env: items.filter((item) => item.source === 'env').length,
      db: items.filter((item) => item.source === 'db').length,
    };
  }, [items, groups]);

  return (
    <div>
      <PageHeader
        title="配置中心"
        description="全部运行时参数集中在此修改：保存后即时生效；标注「需重启」的项在重启后生效。"
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              onClick={settings.reload}
              loading={settings.refreshing}
              icon={<RefreshCw className="h-3.5 w-3.5" />}
            >
              刷新
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-danger hover:bg-danger/10"
              onClick={() => setConfirmReset(true)}
              disabled={items.length === 0}
              icon={<RotateCcw className="h-3.5 w-3.5" />}
            >
              重置全部
            </Button>
            <Button
              size="sm"
              variant="primary"
              onClick={onSaveClick}
              loading={saving}
              disabled={dirtyItems.length === 0}
              icon={<Save className="h-3.5 w-3.5" />}
            >
              保存全部{dirtyItems.length > 0 ? `（${dirtyItems.length}）` : ''}
            </Button>
          </>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-line bg-white/[0.02] px-4 py-3 text-[11.5px] text-faint">
        <span className="flex items-center gap-1.5">
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
          共 <span className="nums text-fg">{formatNumber(groupStats.total)}</span> 项 ·{' '}
          <span className="nums text-fg">{groupStats.groups}</span> 组
        </span>
        <span>
          环境变量覆盖 <span className="nums text-info">{formatNumber(groupStats.env)}</span>
        </span>
        <span>
          面板修改 <span className="nums text-accent">{formatNumber(groupStats.db)}</span>
        </span>
        <span className={cn(dirtyItems.length > 0 ? 'text-warn' : 'text-faint')}>
          未保存 <span className="nums">{formatNumber(dirtyItems.length)}</span>
        </span>
        <span className="flex items-center gap-1.5">
          <Info className="h-3.5 w-3.5" aria-hidden />
          修改会立即推送到队列 / 上游池 / 代理层
        </span>
      </div>

      {settings.status === 'loading' && !settings.data ? (
        <div className="space-y-4">
          {[0, 1, 2].map((g) => (
            <Card key={g}>
              <div className="border-b border-line px-5 py-4">
                <Skeleton className="h-4 w-28" />
                <Skeleton className="mt-2 h-3 w-64" />
              </div>
              <div className="space-y-5 px-5 py-5">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <Skeleton className="h-3.5 w-40" />
                      <Skeleton className="mt-2 h-3 w-56" />
                    </div>
                    <Skeleton className="h-9 w-40" />
                  </div>
                ))}
              </div>
            </Card>
          ))}
        </div>
      ) : settings.status === 'error' && !settings.data ? (
        <Card>
          <ErrorState title="配置加载失败" error={settings.error} onRetry={settings.reload} />
        </Card>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={SlidersHorizontal}
            title="没有可调参数"
            description="服务端 config 没有返回可调项，请检查后端是否暴露了设置清单。"
          />
        </Card>
      ) : (
        <>
          <Card className="mb-4">
            <div className="flex flex-col gap-3 p-4 xl:flex-row xl:items-center xl:justify-between">
              <div className="relative w-full max-w-sm">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="搜索参数 key 或名称"
                  aria-label="搜索配置项"
                  className="h-9 pl-9"
                />
              </div>
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-[12px] text-muted">
                  <Switch checked={dirtyOnly} onCheckedChange={setDirtyOnly} label="只看已修改" />
                  只看已修改
                </label>
                <div className="flex max-w-full items-center gap-1.5 overflow-x-auto no-scrollbar">
                  {groups.map((group) => (
                    <button
                      key={group.id}
                      type="button"
                      onClick={() => scrollToGroup(group.id)}
                      className={cn(
                        'shrink-0 rounded-lg border border-line px-2.5 py-1 text-[11.5px] text-muted transition-colors hover:border-line-strong hover:text-fg',
                        group.items.some(isDirty) && 'border-accent/30 text-accent',
                      )}
                    >
                      {group.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </Card>

          {visibleGroups.length === 0 ? (
            <Card>
              <EmptyState
                icon={Search}
                title={dirtyOnly ? '没有已修改的参数' : '没有匹配的参数'}
                description={dirtyOnly ? '修改任意参数后会出现在这里。' : '换个关键词，或清空「只看已修改」。'}
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setQuery('');
                      setDirtyOnly(false);
                    }}
                  >
                    清除筛选
                  </Button>
                }
              />
            </Card>
          ) : (
            <div className="space-y-4">
              {visibleGroups.map((group) => {
                const isCollapsed = collapsed[group.id] ?? false;
                const groupDirty = group.items.filter(isDirty).length;
                return (
                  <Card key={group.id} id={`group-${group.id}`} className="scroll-mt-20 overflow-hidden">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsed((prev) => ({ ...prev, [group.id]: !(prev[group.id] ?? false) }))
                      }
                      aria-expanded={!isCollapsed}
                      className="flex w-full items-start justify-between gap-3 border-b border-line px-5 py-4 text-left transition-colors hover:bg-white/[0.02]"
                    >
                      <div className="min-w-0">
                        <h3 className="flex flex-wrap items-center gap-2 text-[13.5px] font-semibold text-fg">
                          {group.label}
                          <Badge tone="neutral">{group.items.length} 项</Badge>
                          {groupDirty > 0 ? <Badge tone="info">{groupDirty} 项未保存</Badge> : null}
                        </h3>
                        <p className="mt-1 text-[12px] text-muted">{group.desc}</p>
                      </div>
                      <ChevronDown
                        className={cn('mt-0.5 h-4 w-4 shrink-0 text-faint transition-transform duration-150', isCollapsed ? '-rotate-90' : '')}
                        aria-hidden
                      />
                    </button>
                    <Collapse open={!isCollapsed}>
                      {group.items.map((item) => (
                        <SettingRow
                          key={item.key}
                          item={item}
                          value={valueOf(item)}
                          dirty={isDirty(item)}
                          error={errors[item.key]}
                          onChange={(next) => setDraft(item, next)}
                          onResetDefault={() => setDraft(item, item.default)}
                        />
                      ))}
                    </Collapse>
                  </Card>
                );
              })}
            </div>
          )}

          {/* 底部固定操作条 */}
          <div
            ref={barRef}
            className="sticky bottom-[calc(env(safe-area-inset-bottom)+72px)] z-20 mt-4 md:bottom-4"
          >
            <div className="flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface/95 px-4 py-3 shadow-pop backdrop-blur-xl">
              <span className="flex items-center gap-2 text-[12.5px]">
                {dirtyItems.length > 0 ? (
                  <>
                    <span className="h-2 w-2 rounded-full bg-warn" aria-hidden />
                    <span className="text-fg">{dirtyItems.length} 项未保存</span>
                  </>
                ) : (
                  <>
                    <Check className="h-3.5 w-3.5 text-accent" aria-hidden />
                    <span className="text-muted">全部参数已同步</span>
                  </>
                )}
              </span>
              {dirtyDanger.length > 0 ? (
                <span className="flex items-center gap-1 text-[11.5px] text-danger">
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                  含 {dirtyDanger.length} 个危险参数
                </span>
              ) : null}
              <div className="ml-auto flex items-center gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setDrafts({});
                    setErrors({});
                  }}
                  disabled={dirtyItems.length === 0 || saving}
                >
                  撤销修改
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={onSaveClick}
                  loading={saving}
                  disabled={dirtyItems.length === 0}
                  icon={<Save className="h-3.5 w-3.5" />}
                >
                  保存全部
                </Button>
              </div>
            </div>
          </div>
        </>
      )}

      <ConfirmDialog
        open={confirmDanger}
        onOpenChange={setConfirmDanger}
        title="保存危险参数？"
        description={
          <>
            本次保存包含 {dirtyDanger.length} 个危险参数：
            <span className="mono text-fg">{dirtyDanger.map((item) => item.key).join('、')}</span>。
            这些参数会立即影响在线流量，请确认容量与上游承受能力。
          </>
        }
        confirmLabel="确认保存"
        loading={saving}
        onConfirm={() => {
          setConfirmDanger(false);
          void saveAll();
        }}
      />

      {quickStartHidden ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-white/[0.02] px-4 py-3 text-[11.5px] text-faint">
          <span>总览页的「快速开始」卡片已隐藏。</span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setOnboardingDismissed(false);
              setQuickStartHidden(false);
              toast.success('已恢复快速开始卡片');
            }}
          >
            重新显示
          </Button>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="重置全部配置？"
        description={
          <>
            所有参数将恢复为默认值（非危险项），面板修改会被清空；标注「需重启」的项需要重启服务后生效。
            未保存的草稿会被丢弃。
          </>
        }
        confirmLabel="重置全部"
        loading={resetting}
        onConfirm={() => void resetAll()}
      />
    </div>
  );
}
