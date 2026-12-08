import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Heart,
  Image as ImageIcon,
  Search,
  Trash2,
  X,
  ZoomIn,
} from 'lucide-react';
import { api, errorMessage, type AdminKey, type ImageAsset } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatDateTime, formatRelative, shortId } from '@/lib/format';
import { useAsync, useDebouncedValue } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Surface';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorState, Skeleton } from '@/components/ui/Feedback';
import { Input, Select } from '@/components/ui/Field';
import { CopyButton } from '@/components/ui/CopyButton';
import { Segmented } from '@/components/ui/Segmented';

const RANGES = [
  { value: 'all', label: '全部' },
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
] as const;

type RangeValue = (typeof RANGES)[number]['value'];

function rangeToFrom(range: RangeValue): number | undefined {
  const now = Date.now();
  switch (range) {
    case '24h':
      return now - 24 * 3600_000;
    case '7d':
      return now - 7 * 24 * 3600_000;
    case '30d':
      return now - 30 * 24 * 3600_000;
    default:
      return undefined;
  }
}

/* ------------------------------ 懒加载图片 ------------------------------ */

function LazyImage({
  src,
  alt,
  ratio,
  className,
}: {
  src: string;
  alt: string;
  ratio: number;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisible(true);
          io.disconnect();
        }
      },
      { rootMargin: '320px 0px' },
    );
    io.observe(node);
    return () => io.disconnect();
  }, []);

  return (
    <div
      ref={ref}
      className={cn('relative w-full overflow-hidden bg-white/[0.03]', className)}
      style={{ aspectRatio: String(ratio) }}
    >
      {!loaded ? (
        <div className="absolute inset-0 flex items-center justify-center">
          <ImageIcon className="h-5 w-5 text-white/15" aria-hidden />
        </div>
      ) : null}
      {visible ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          onLoad={() => setLoaded(true)}
          className={cn(
            'absolute inset-0 h-full w-full object-cover transition-opacity duration-200 ease-out',
            loaded ? 'opacity-100' : 'opacity-0',
          )}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------ Lightbox ------------------------------ */

function Lightbox({
  items,
  index,
  onIndexChange,
  onClose,
  onDeleted,
  keys,
  liked,
  onToggleLike,
}: {
  items: ImageAsset[];
  index: number | null;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  onDeleted: (id: string) => void;
  keys: AdminKey[];
  liked: Set<string>;
  onToggleLike: (id: string) => void;
}) {
  const toast = useToast();
  const current = index !== null ? items[index] : null;
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const toggleLike = onToggleLike;

  useEffect(() => {
    setConfirming(false);
  }, [index]);

  const go = useCallback(
    (delta: number) => {
      if (index === null || items.length === 0) return;
      const next = index + delta;
      if (next < 0 || next >= items.length) return;
      onIndexChange(next);
    },
    [index, items.length, onIndexChange],
  );

  useEffect(() => {
    if (index === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        go(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        go(1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, go]);

  const keyName = useMemo(() => {
    if (!current?.key_id) return null;
    return keys.find((k) => String(k.id) === String(current.key_id))?.name ?? shortId(current.key_id);
  }, [current, keys]);

  const remove = async () => {
    if (!current) return;
    setDeleting(true);
    try {
      await api.deleteImage(current.id);
      toast.success('图片已删除', current.prompt ? current.prompt.slice(0, 24) : current.file);
      onDeleted(current.id);
      setConfirming(false);
      if (items.length <= 1) {
        onClose();
      } else {
        onIndexChange(Math.min(index ?? 0, items.length - 2));
      }
    } catch (err) {
      toast.error('删除失败', errorMessage(err));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <DialogPrimitive.Root open={index !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-[78] bg-bg/90 backdrop-blur-[2px] data-[state=open]:animate-fade-in" />
        <DialogPrimitive.Content
          className="fixed inset-0 z-[79] flex flex-col focus:outline-none"
          onOpenAutoFocus={(e) => e.preventDefault()}
        >
          <DialogPrimitive.Title className="sr-only">图片预览</DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            使用左右方向键切换，Esc 关闭，查看图片详情或下载删除。
          </DialogPrimitive.Description>

          <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3">
            <div className="min-w-0">
              <p className="truncate text-[13px] font-medium text-fg">
                {current?.prompt || '（无提示词）'}
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
                <span>{current ? formatDateTime(current.created_at) : ''}</span>
                <span className="mono">{current?.model}</span>
                <span>
                  {current?.width}×{current?.height}
                </span>
                <span>{index !== null ? `${index + 1} / ${items.length}` : ''}</span>
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              {current ? (
                <>
                  <button
                    type="button"
                    aria-pressed={liked.has(current.id)}
                    aria-label={liked.has(current.id) ? '取消喜欢' : '喜欢'}
                    onClick={() => toggleLike(current.id)}
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-white/[0.04] text-muted transition-[transform,background-color,color] duration-120 ease-pop hover:bg-white/[0.08]',
                      liked.has(current.id) && 'border-accent/30 text-accent',
                    )}
                  >
                    <Heart
                      className={cn('h-3.5 w-3.5 transition-transform duration-120 ease-pop', liked.has(current.id) && 'scale-110')}
                      fill={liked.has(current.id) ? 'currentColor' : 'none'}
                      aria-hidden
                    />
                  </button>
                  <CopyButton
                    text={`${window.location.origin}/files/${current.file}`}
                    label="复制链接"
                    copiedLabel="已复制"
                    ariaLabel="复制公开图片链接"
                  />
                  <a
                    href={api.imageRawUrl(current.id)}
                    download={current.file}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-line bg-white/[0.04] px-2.5 text-[12px] text-muted transition-colors hover:bg-white/[0.08] hover:text-fg"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden />
                    下载
                  </a>
                </>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭预览"
                className="flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-white/[0.04] text-muted transition-colors hover:bg-white/[0.08] hover:text-fg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="relative flex min-h-0 flex-1 items-center justify-center p-4">
            <button
              type="button"
              onClick={() => go(-1)}
              disabled={index === 0 || index === null}
              aria-label="上一张"
              className="absolute left-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-surface/70 text-white/80 backdrop-blur-xl transition-colors hover:bg-surface-3/90 hover:text-white disabled:opacity-30"
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
            {current ? (
              <img
                src={api.imageRawUrl(current.id)}
                alt={current.prompt || current.file}
                className="max-h-full max-w-full rounded-xl object-contain shadow-pop"
              />
            ) : null}
            <button
              type="button"
              onClick={() => go(1)}
              disabled={index === null || index >= items.length - 1}
              aria-label="下一张"
              className="absolute right-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-white/15 bg-surface/70 text-white/80 backdrop-blur-xl transition-colors hover:bg-surface-3/90 hover:text-white disabled:opacity-30"
            >
              <ChevronRight className="h-5 w-5" />
            </button>
          </div>

          <div className="border-t border-white/10 px-4 py-3">
            {confirming ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[12px] text-danger">删除后不可恢复，确认删除这张图片？</p>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setConfirming(false)} disabled={deleting}>
                    取消
                  </Button>
                  <Button size="sm" variant="danger" loading={deleting} onClick={() => void remove()}>
                    确认删除
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-faint">
                  <span>
                    密钥：<span className="text-muted">{keyName ?? '未知'}</span>
                  </span>
                  <span>
                    出口：<span className="mono text-muted">{current?.proxy_id ?? '—'}</span>
                  </span>
                  <span className="mono">{current?.file}</span>
                </div>
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-danger hover:bg-danger/10"
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => setConfirming(true)}
                >
                  删除
                </Button>
              </div>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/* ------------------------------ 页面 ------------------------------ */

export default function GalleryPage() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [range, setRange] = useState<RangeValue>('all');
  const [model, setModel] = useState('');
  const [keyId, setKeyId] = useState('');
  const [query, setQuery] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  // 点赞：UI-only（localStorage），380/18 微弹；不落库、不影响服务端数据
  const [liked, setLiked] = useState<Set<string>>(() => {
    try {
      const raw = window.localStorage.getItem('duckai.liked');
      return new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
    } catch {
      return new Set<string>();
    }
  });
  const toggleLike = (id: string) => {
    setLiked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      try {
        window.localStorage.setItem('duckai.liked', JSON.stringify([...next]));
      } catch {
        /* 隐私模式忽略 */
      }
      return next;
    });
  };
  const [extra, setExtra] = useState<ImageAsset[]>([]);
  const [loadingMore, setLoadingMore] = useState(false);

  const debouncedQuery = useDebouncedValue(query, 280);
  const from = useMemo(() => rangeToFrom(range), [range]);

  const images = useAsync(
    (signal) => api.images({ limit: 60, offset: 0, key_id: keyId || undefined, model: model || undefined, from, to: undefined }, signal),
    [keyId, model, from],
  );
  const keysQuery = useAsync((signal) => api.keys(undefined, signal), []);

  const items = useMemo(() => {
    const base = images.data?.items ?? [];
    const map = new Map<string, ImageAsset>();
    [...base, ...extra].forEach((i) => map.set(i.id, i));
    const list = Array.from(map.values());
    if (!debouncedQuery.trim()) return list;
    const q = debouncedQuery.trim().toLowerCase();
    return list.filter((i) => i.prompt?.toLowerCase().includes(q) || i.model?.toLowerCase().includes(q));
  }, [images.data, extra, debouncedQuery]);

  // 模型筛选：合并「库里已有的模型」与「服务端声明的模型」，
  // 这样 gpt-image-2 这类图片模型即使还没有历史图片也能出现在筛选里。
  const modelsQuery = useAsync(() => api.models(), []);
  const models = useMemo(() => {
    const used = (images.data?.items ?? []).map((i) => i.model).filter(Boolean) as string[];
    const declared = (modelsQuery.data?.items ?? []).map((m) => m.id).filter(Boolean);
    const imageModels = (modelsQuery.data?.items ?? []).filter((m) => m.kind === 'image').map((m) => m.id);
    return Array.from(new Set([...imageModels, ...declared, ...used])).sort();
  }, [images.data, modelsQuery.data]);

  const total = images.data?.total ?? items.length;

  useEffect(() => {
    setExtra([]);
  }, [keyId, model, from]);

  // ⌘K 跳转：/gallery?image=<id>
  const imageParam = params.get('image');
  useEffect(() => {
    if (!imageParam || items.length === 0) return;
    const idx = items.findIndex((i) => i.id === imageParam);
    if (idx >= 0) {
      setLightboxIndex(idx);
      const next = new URLSearchParams(params);
      next.delete('image');
      setParams(next, { replace: true });
    }
  }, [imageParam, items, params, setParams]);

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const res = await api.images({ limit: 60, offset: items.length, key_id: keyId || undefined, model: model || undefined, from });
      setExtra((prev) => [...prev, ...res.items]);
    } catch (err) {
      toast.error('加载更多失败', errorMessage(err));
    } finally {
      setLoadingMore(false);
    }
  };

  const onDeleted = (id: string) => {
    images.setData((prev) => (prev ? { ...prev, items: prev.items.filter((i) => i.id !== id) } : prev));
    setExtra((prev) => prev.filter((i) => i.id !== id));
  };

  const hasFilters = Boolean(model || keyId || range !== 'all' || debouncedQuery);
  const showSkeleton = images.status === 'loading' && !images.data;

  return (
    <div>
      <PageHeader
        title="画廊"
        description="生成图片与元数据。图片经鉴权接口读取，不静态暴露输出目录。"
        actions={
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              images.reload();
              keysQuery.reload();
            }}
            className={cn(images.refreshing && 'opacity-70')}
          >
            刷新
          </Button>
        }
      />

      <Card className="mb-4">
        <div className="flex flex-col gap-3 p-4 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-wrap items-center gap-2.5">
            <Segmented
              ariaLabel="时间范围"
              size="sm"
              value={range}
              onChange={setRange}
              options={RANGES.map((r) => ({ value: r.value, label: r.label }))}
            />
            <Select
              aria-label="按模型筛选"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="h-8 w-auto min-w-[132px] text-[12px]"
            >
              <option value="">全部模型</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </Select>
            <Select
              aria-label="按密钥筛选"
              value={keyId}
              onChange={(e) => setKeyId(e.target.value)}
              className="h-8 w-auto min-w-[132px] text-[12px]"
            >
              <option value="">全部密钥</option>
              {(keysQuery.data?.items ?? []).map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </Select>
          </div>

          <div className="flex items-center gap-3">
            <div className="relative w-full sm:w-56">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-faint" aria-hidden />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索提示词"
                aria-label="搜索提示词"
                className="h-8 pl-9 text-[12px]"
              />
            </div>
            <span className="shrink-0 text-[11.5px] text-faint">
              {items.length} / {total} 张
            </span>
          </div>
        </div>
      </Card>

      {images.status === 'error' && !images.data ? (
        <Card>
          <ErrorState title="图片列表加载失败" error={images.error} onRetry={images.reload} />
        </Card>
      ) : showSkeleton ? (
        <div className="columns-2 gap-3 sm:columns-3 lg:columns-4 xl:columns-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="mb-3 break-inside-avoid">
              <Skeleton className="w-full rounded-xl" style={{ height: 140 + ((i * 37) % 120) }} />
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={ImageIcon}
            title={hasFilters ? '没有匹配的图片' : '还没有生成图片'}
            description={
              hasFilters
                ? '尝试放宽时间范围、切换模型或清空搜索关键词。'
                : '通过 /v1/images/generations 生成图片后，这里会自动出现缩略图与提示词。'
            }
            action={
              hasFilters ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setRange('all');
                    setModel('');
                    setKeyId('');
                    setQuery('');
                  }}
                >
                  清除筛选
                </Button>
              ) : null
            }
          />
        </Card>
      ) : (
        <>
          <div className="columns-2 gap-3 sm:columns-3 lg:columns-4 xl:columns-5">
            {items.map((img, i) => {
              const ratio = img.width && img.height ? img.width / img.height : 1;
              return (
                <button
                  key={img.id}
                  type="button"
                  onClick={() => setLightboxIndex(i)}
                  className="group relative mb-3 block w-full break-inside-avoid overflow-hidden rounded-xl border border-line bg-surface text-left transition-[border-color,transform] duration-150 ease-out hover:border-line-strong focus-visible:border-accent/50"
                  aria-label={`查看图片：${img.prompt || img.file}`}
                >
                  <LazyImage
                    src={api.imageRawUrl(img.id)}
                    alt={img.prompt || img.file}
                    ratio={ratio}
                  />
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/10 to-transparent opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100" />
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 translate-y-1 p-2.5 opacity-0 transition-[opacity,transform] duration-150 ease-out group-hover:translate-y-0 group-hover:opacity-100 group-focus-visible:translate-y-0 group-focus-visible:opacity-100">
                    <p className="line-clamp-2 text-[11px] leading-4 text-white/90">{img.prompt || '（无提示词）'}</p>
                    <div className="mt-1.5 flex items-center justify-between gap-2">
                      <span className="mono truncate text-[10px] text-white/60">{img.model}</span>
                      <span className="shrink-0 text-[10px] text-white/60">{formatRelative(img.created_at)}</span>
                    </div>
                  </div>
                  <span className="pointer-events-none absolute left-2 top-2 flex items-center gap-1 rounded-md border border-white/15 bg-bg/70 px-1.5 py-0.5 text-[10px] text-white/80 opacity-0 backdrop-blur transition-opacity group-hover:opacity-100">
                    <ZoomIn className="h-3 w-3" aria-hidden />
                    {img.width}×{img.height}
                  </span>
                </button>
              );
            })}
          </div>

          {items.length < total ? (
            <div className="mt-4 flex justify-center">
              <Button variant="secondary" size="sm" loading={loadingMore} onClick={() => void loadMore()}>
                加载更多（还有 {Math.max(0, total - items.length)} 张）
              </Button>
            </div>
          ) : null}
        </>
      )}

      <Lightbox
        items={items}
        index={lightboxIndex}
        keys={keysQuery.data?.items ?? []}
        onIndexChange={setLightboxIndex}
        onClose={() => setLightboxIndex(null)}
        onDeleted={onDeleted}
        liked={liked}
        onToggleLike={toggleLike}
      />

      <p className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-faint">
        <span>← / → 切换</span>
        <span>Esc 关闭</span>
        <span>删除需二次确认</span>
        <span className="text-faint/80">历史文件缺元数据时 prompt 标记为「未知」</span>
      </p>
    </div>
  );
}
