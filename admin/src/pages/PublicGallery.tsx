import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Download,
  ImageOff,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { publicApi, type PublicGalleryResponse, type PublicImage } from '@/lib/public-api';
import { cn } from '@/lib/cn';
import { formatDateTime, formatRelative } from '@/lib/format';
import { Logo } from '@/components/Logo';

/**
 * 免登录公共画廊 —— 站点根路径 `/` 的首屏。
 *
 * 设计（frontend-design 手册 01「编辑排版」思路）：
 *  - 图是主角，不再给每张图套卡片；caption 放在图下，靠留白和字号分组；
 *  - 首屏只有一个焦点：标题目录 + 一排筛选 + 图片本身；
 *  - 全站只用一个强调色（青绿），只出现在主操作与当前筛选项上。
 *
 * 数据来自 `GET /public/gallery`：窗口 = 后台配置的本地留存天数。
 */

type WindowKey = 'auto' | '24h' | '7d' | '30d';

const WINDOW_LABELS: Record<WindowKey, string> = {
  auto: '留存期内',
  '24h': '24 小时',
  '7d': '7 天',
  '30d': '30 天',
};

export default function PublicGalleryPage() {
  const [windowKey, setWindowKey] = useState<WindowKey>('auto');
  const [model, setModel] = useState('');
  const [data, setData] = useState<PublicGalleryResponse | null>(null);
  const [extra, setExtra] = useState<PublicImage[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [lightbox, setLightbox] = useState<number | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setStatus('loading');
      setError(null);
      try {
        const result = await publicApi.gallery({ window: windowKey, model: model || undefined }, signal);
        setData(result);
        setExtra([]);
        setStatus('ready');
      } catch (err) {
        if ((err as Error).name === 'AbortError') return;
        setError((err as Error).message || '加载失败');
        setStatus('error');
      }
    },
    [windowKey, model],
  );

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const items = useMemo(() => [...(data?.items ?? []), ...extra], [data, extra]);

  const loadMore = async () => {
    if (!data || loadingMore) return;
    setLoadingMore(true);
    try {
      const next = await publicApi.gallery({
        window: windowKey,
        model: model || undefined,
        offset: items.length,
      });
      setExtra((prev) => [...prev, ...next.items]);
    } catch (err) {
      setError((err as Error).message || '加载更多失败');
    } finally {
      setLoadingMore(false);
    }
  };

  const total = data?.total ?? 0;
  const windowLabel = data?.window?.label ?? WINDOW_LABELS[windowKey];
  const closed = error?.includes('未开放');

  return (
    <div className="min-h-dvh bg-bg text-fg">
      {/* 顶栏：只有品牌、一句 meta 和一个入口 */}
      <header className="sticky top-0 z-30 border-b border-line bg-bg/92 backdrop-blur-sm">
        <div className="mx-auto flex h-16 w-full max-w-[1440px] items-center gap-4 px-5 md:px-8 xl:px-12">
          <a href="/" className="shrink-0" aria-label="DuckAI 画廊首页">
            <Logo />
          </a>
          <span className="hidden h-4 w-px bg-line sm:block" aria-hidden />
          <p className="hidden min-w-0 truncate text-[12.5px] text-faint sm:block">
            {status === 'ready' ? `${windowLabel} · ${total} 张图` : '图片画廊'}
          </p>
          <a
            href="/admin"
            className="ml-auto inline-flex h-9 items-center gap-1.5 rounded-[10px] border border-line px-3 text-[12.5px] text-muted transition-colors hover:border-line-strong hover:text-fg"
          >
            进入后台
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
          </a>
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1440px] px-5 pb-24 pt-10 md:px-8 md:pt-14 xl:px-12">
        {/* 标题目录：一屏一个焦点 */}
        <section className="max-w-[64ch]">
          <p className="label-caps mb-3">Gallery · 生成图片</p>
          <h1 className="text-[34px] font-[420] leading-[1.12] tracking-[-0.03em] text-fg md:text-[42px]">
            留在这里的每一张图
          </h1>
          <p className="mt-3 max-w-[52ch] text-[14px] leading-7 text-muted">
            这是免登录的公共画廊，展示服务在留存期内生成的图片。
            需要管理密钥、队列与上游，请从右上角进入后台。
          </p>
        </section>

        {/* 筛选：一段文字 + 下拉，没有容器框 */}
        <div className="mt-9 flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-line pb-4">
          <div className="flex items-center gap-1" role="group" aria-label="按时间筛选">
            {(Object.keys(WINDOW_LABELS) as WindowKey[]).map((key) => {
              const active = windowKey === key;
              // 超过留存窗口的选项直接隐藏（列出来会误导）
              if (key !== 'auto' && data?.window?.days && Number(key.replace(/\D/g, '')) > data.window.days) {
                return null;
              }
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setWindowKey(key)}
                  className={cn(
                    'h-8 rounded-full px-3 text-[12.5px] transition-colors duration-150',
                    active ? 'bg-accent-100 text-accent' : 'text-muted hover:bg-white/[0.05] hover:text-fg',
                  )}
                >
                  {WINDOW_LABELS[key]}
                </button>
              );
            })}
          </div>

          <label className="ml-auto flex items-center gap-2 text-[12.5px] text-faint">
            <span className="hidden sm:inline">模型</span>
            <select
              value={model}
              onChange={(event) => setModel(event.target.value)}
              className="h-8 rounded-lg border border-line bg-transparent px-2.5 text-[12.5px] text-fg"
              aria-label="按模型筛选"
            >
              <option value="">全部</option>
              {(data?.models ?? []).map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>

          <button
            type="button"
            onClick={() => void load()}
            className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-muted transition-colors hover:bg-white/[0.05] hover:text-fg"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', status === 'loading' && 'animate-spin')} aria-hidden />
            刷新
          </button>
        </div>

        {/* 内容区 */}
        {status === 'loading' && items.length === 0 ? (
          <div className="mt-8 grid grid-cols-1 gap-x-5 gap-y-8 sm:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }).map((_, index) => (
              <div key={index}>
                <div className="skeleton aspect-[4/3] w-full rounded-md" />
                <div className="skeleton mt-3 h-3 w-2/3" />
              </div>
            ))}
          </div>
        ) : status === 'error' ? (
          <div className="mt-16 flex flex-col items-start gap-3">
            <p className="text-[15px] text-fg">{closed ? '公共画廊未开放' : '暂时读不到画廊'}</p>
            <p className="max-w-[52ch] text-[13px] leading-6 text-muted">
              {closed
                ? '管理员在后台关闭了公共画廊。你仍然可以进入后台查看。'
                : `${error}${data?.settings?.publicUrls === false ? '（图片 URL 已被设为需要鉴权）' : ''}`}
            </p>
            <div className="mt-1 flex gap-2">
              <button
                type="button"
                onClick={() => void load()}
                className="h-9 rounded-[10px] border border-line px-3.5 text-[12.5px] text-fg hover:bg-white/[0.05]"
              >
                重试
              </button>
              <a
                href="/admin"
                className="inline-flex h-9 items-center gap-1.5 rounded-[10px] bg-gradient-to-b from-[#3BE7B8] to-[#1FC99B] px-3.5 text-[12.5px] font-medium text-[#04140F]"
              >
                进入后台
                <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
              </a>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="mt-16 flex flex-col items-start gap-3">
            <span className="flex h-11 w-11 items-center justify-center rounded-full border border-line text-faint">
              <ImageOff className="h-4.5 w-4.5" aria-hidden />
            </span>
            <p className="text-[15px] text-fg">这段时间还没有图片</p>
            <p className="max-w-[46ch] text-[13px] leading-6 text-muted">
              调用 <code className="mono text-[12px] text-accent">/v1/images/generations</code> 生成第一张图，
              它会自动出现在这里（窗口：{windowLabel}）。
            </p>
          </div>
        ) : (
          <>
            <div className="mt-8 columns-1 gap-x-5 sm:columns-2 xl:columns-3 [column-fill:_balance]">
              {items.map((item, index) => (
                <PublicCard key={`${item.id}-${index}`} item={item} onOpen={() => setLightbox(index)} />
              ))}
            </div>

            {data?.hasMore || extra.length > 0 ? (
              <div className="mt-12 flex items-center justify-center">
                {data?.hasMore ? (
                  <button
                    type="button"
                    onClick={() => void loadMore()}
                    disabled={loadingMore}
                    className="inline-flex h-10 items-center gap-2 rounded-full border border-line px-5 text-[13px] text-muted transition-colors hover:border-line-strong hover:text-fg disabled:opacity-50"
                  >
                    {loadingMore ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : null}
                    {loadingMore ? '加载中…' : `继续加载（还有 ${total - items.length} 张）`}
                  </button>
                ) : (
                  <p className="text-[12px] text-faint">已经到底了 · 共 {total} 张</p>
                )}
              </div>
            ) : null}
          </>
        )}
      </main>

      <footer className="border-t border-line">
        <div className="mx-auto flex w-full max-w-[1440px] flex-wrap items-center gap-x-4 gap-y-1 px-5 py-6 text-[11.5px] text-faint md:px-8 xl:px-12">
          <span>DuckAI</span>
          <span>·</span>
          <span>窗口 {windowLabel}</span>
          <span>·</span>
          <span>图片按留存策略自动清理</span>
          <a href="/admin" className="ml-auto text-muted transition-colors hover:text-fg">
            管理后台 →
          </a>
        </div>
      </footer>

      {lightbox !== null && items[lightbox] ? (
        <Lightbox
          items={items}
          index={lightbox}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------- 图片单元 ------------------------------- */

function PublicCard({ item, onOpen }: { item: PublicImage; onOpen: () => void }) {
  const ratio = item.width && item.height ? `${item.width} / ${item.height}` : '4 / 3';
  return (
    <figure className="group mb-9 break-inside-avoid">
      <button
        type="button"
        onClick={onOpen}
        className="block w-full overflow-hidden rounded-md bg-surface outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
        aria-label={`查看图片${item.prompt ? `：${item.prompt.slice(0, 24)}` : ''}`}
      >
        <div className="w-full bg-surface" style={{ aspectRatio: ratio }}>
          {item.url ? (
            <img
              src={item.url}
              alt={item.prompt || item.file}
              loading="lazy"
              className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.015]"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-[12px] text-faint">
              图片需鉴权访问
            </div>
          )}
        </div>
      </button>
      <figcaption className="mt-2.5 flex items-baseline gap-2 text-[12px] text-faint">
        <time dateTime={new Date(item.created_at).toISOString()} className="nums shrink-0">
          {formatRelative(item.created_at)}
        </time>
        {item.model ? <span className="mono truncate text-[11.5px] text-muted">{item.model}</span> : null}
        {item.width && item.height ? (
          <span className="nums ml-auto shrink-0 text-[11px]">
            {item.width}×{item.height}
          </span>
        ) : null}
      </figcaption>
      {item.prompt ? (
        <p className="mt-1 line-clamp-1 text-[12.5px] leading-5 text-muted">{item.prompt}</p>
      ) : null}
    </figure>
  );
}

/* -------------------------------- Lightbox -------------------------------- */

function Lightbox({
  items,
  index,
  onIndexChange,
  onClose,
}: {
  items: PublicImage[];
  index: number;
  onIndexChange: (next: number) => void;
  onClose: () => void;
}) {
  const current = items[index];
  const closeRef = useRef<HTMLButtonElement | null>(null);

  const go = useCallback(
    (delta: number) => {
      const next = index + delta;
      if (next >= 0 && next < items.length) onIndexChange(next);
    },
    [index, items.length, onIndexChange],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
      else if (event.key === 'ArrowLeft') go(-1);
      else if (event.key === 'ArrowRight') go(1);
    };
    window.addEventListener('keydown', onKey);
    closeRef.current?.focus();
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previous;
    };
  }, [go, onClose]);

  if (!current) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      className="fixed inset-0 z-[80] flex flex-col bg-bg/96"
    >
      <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4 md:px-8">
        <div className="min-w-0">
          <p className="truncate text-[13.5px] text-fg">{current.prompt || '（无提示词）'}</p>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-faint">
            <span className="nums">{formatDateTime(current.created_at)}</span>
            <span className="mono">{current.model}</span>
            <span className="nums">
              {current.width}×{current.height}
            </span>
            <span className="nums">
              {index + 1} / {items.length}
            </span>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {current.url ? (
            <a
              href={current.url}
              download={current.file}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line px-3 text-[12.5px] text-muted transition-colors hover:text-fg"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              下载
            </a>
          ) : null}
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="关闭预览"
            className="flex h-9 w-9 items-center justify-center rounded-lg border border-line text-muted transition-colors hover:text-fg"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 items-center justify-center p-4 md:p-8">
        <button
          type="button"
          onClick={() => go(-1)}
          disabled={index === 0}
          aria-label="上一张"
          className="absolute left-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface/80 text-muted transition-colors hover:text-fg disabled:opacity-25"
        >
          <ChevronLeft className="h-5 w-5" aria-hidden />
        </button>
        {current.url ? (
          <img
            src={current.url}
            alt={current.prompt || current.file}
            className="max-h-full max-w-full rounded-lg object-contain"
          />
        ) : (
          <p className="text-[13px] text-muted">该图片的 URL 需要鉴权，无法在这里直接显示。</p>
        )}
        <button
          type="button"
          onClick={() => go(1)}
          disabled={index >= items.length - 1}
          aria-label="下一张"
          className="absolute right-3 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface/80 text-muted transition-colors hover:text-fg disabled:opacity-25"
        >
          <ChevronRight className="h-5 w-5" aria-hidden />
        </button>
      </div>

      <div className="border-t border-line px-5 py-3 text-[11px] text-faint md:px-8">
        ← / → 切换 · Esc 关闭 · {current.file}
      </div>
    </div>
  );
}
