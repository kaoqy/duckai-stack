import { Suspense, useState } from 'react';
import { Outlet } from 'react-router-dom';
import { useHotkey } from '@/lib/hooks';
import { CommandPalette } from '@/components/CommandPalette';
import { Skeleton } from '@/components/ui/Feedback';
import { MobileTabBar } from './MobileTabBar';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';

function PageSkeleton() {
  return (
    <div aria-busy="true" aria-label="页面加载中" className="animate-fade-in">
      <div className="mb-6 space-y-2">
        <Skeleton className="h-6 w-40" />
        <Skeleton className="h-3.5 w-64" />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="card p-5">
            <Skeleton className="h-3 w-16" />
            <Skeleton className="mt-4 h-7 w-24" />
            <Skeleton className="mt-3 h-3 w-20" />
          </div>
        ))}
      </div>
      <div className="card mt-4 p-5">
        <Skeleton className="h-4 w-24" />
        <div className="mt-5 space-y-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-8 w-full" />
          ))}
        </div>
      </div>
    </div>
  );
}

export function Shell() {
  const [paletteOpen, setPaletteOpen] = useState(false);
  useHotkey({ key: 'k', meta: true }, () => setPaletteOpen(true));

  return (
    <div className="relative min-h-dvh bg-bg">
      {/* 顶部一条极细的强调线：克制的层次提示，避免大面积光晕 */}
      <a
        href="#main"
        className="sr-only rounded-lg bg-accent px-3 py-2 text-sm font-medium text-accent-fg focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100]"
      >
        跳到主要内容
      </a>

      <Sidebar />
      <div className="min-h-dvh md:pl-[72px] xl:pl-[264px]">
        <Topbar onOpenSearch={() => setPaletteOpen(true)} />
        <main
          id="main"
          className="relative z-10 mx-auto w-full max-w-[1560px] px-4 pb-[calc(env(safe-area-inset-bottom)+88px)] pt-6 md:px-7 md:pb-12 md:pt-7 xl:px-10"
        >
          <Suspense fallback={<PageSkeleton />}>
            <Outlet />
          </Suspense>
        </main>
      </div>

      <MobileTabBar />
      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
