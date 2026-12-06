import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { AuthProvider, useAuth } from '@/lib/auth';
import { useDocumentTitle } from '@/lib/hooks';
import { pageTitleFor } from '@/lib/nav';
import { ToastProvider } from '@/lib/toast';
import { Logo } from '@/components/Logo';
import { Shell } from '@/components/layout/Shell';
import { Spinner } from '@/components/ui/Feedback';
import { TooltipProvider } from '@/components/ui/Tooltip';

const LoginPage = lazy(() => import(/* webpackChunkName: "page-login" */ '@/pages/Login'));
const SetupPage = lazy(() => import(/* webpackChunkName: "page-setup" */ '@/pages/Setup'));
const DashboardPage = lazy(() => import(/* webpackChunkName: "page-dashboard" */ '@/pages/Dashboard'));
const KeysPage = lazy(() => import(/* webpackChunkName: "page-keys" */ '@/pages/Keys'));
const GalleryPage = lazy(() => import(/* webpackChunkName: "page-gallery" */ '@/pages/Gallery'));
const ProxiesPage = lazy(() => import(/* webpackChunkName: "page-proxies" */ '@/pages/Proxies'));
const LogsPage = lazy(() => import(/* webpackChunkName: "page-logs" */ '@/pages/Logs'));
const SettingsPage = lazy(() => import(/* webpackChunkName: "page-settings" */ '@/pages/Settings'));
const SystemPage = lazy(() => import(/* webpackChunkName: "page-system" */ '@/pages/System'));
const OnboardingPage = lazy(() => import(/* webpackChunkName: "page-onboarding" */ '@/pages/Onboarding'));

function Splash({ label = '加载中…' }: { label?: string }) {
  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center gap-5 overflow-hidden bg-bg px-4">
      <div className="pointer-events-none absolute inset-0 bg-halo opacity-60" aria-hidden />
      <div className="relative flex flex-col items-center gap-5">
        <Logo />
        <div className="flex items-center gap-2.5 text-[12.5px] text-muted">
          <Spinner className="h-3.5 w-3.5" />
          {label}
        </div>
      </div>
    </div>
  );
}

function AppRoutes() {
  const { status, authed, needsSetup } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const pathname = location.pathname;
  const onAuthPage = pathname === '/login' || pathname === '/setup';

  useDocumentTitle(onAuthPage ? (pathname === '/setup' ? '初始化' : '登录') : pageTitleFor(pathname));

  useEffect(() => {
    if (status !== 'ready') return;
    if (needsSetup && pathname !== '/setup') {
      navigate('/setup', { replace: true });
    } else if (!needsSetup && !authed && !onAuthPage) {
      navigate('/login', { replace: true, state: { from: pathname } });
    } else if (!needsSetup && authed && onAuthPage) {
      navigate('/', { replace: true });
    }
  }, [status, authed, needsSetup, pathname, onAuthPage, navigate]);

  if (status === 'loading') return <Splash label="正在检查登录状态…" />;
  if (needsSetup && pathname !== '/setup') return <Splash label="正在跳转初始化…" />;
  if (!needsSetup && !authed && !onAuthPage) return <Splash label="正在跳转登录…" />;
  if (!needsSetup && authed && onAuthPage) return <Splash label="正在进入控制台…" />;

  return (
    <Suspense fallback={<Splash />}>
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/" element={<Shell />}>
          <Route index element={<DashboardPage />} />
          <Route path="keys" element={<KeysPage />} />
          <Route path="gallery" element={<GalleryPage />} />
          <Route path="proxies" element={<ProxiesPage />} />
          <Route path="logs" element={<LogsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="system" element={<SystemPage />} />
          <Route path="onboarding" element={<OnboardingPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <TooltipProvider delayDuration={250} skipDelayDuration={120}>
        <AuthProvider>{children}</AuthProvider>
      </TooltipProvider>
    </ToastProvider>
  );
}

export function App() {
  return (
    <BrowserRouter basename="/admin">
      <Providers>
        <AppRoutes />
      </Providers>
    </BrowserRouter>
  );
}
