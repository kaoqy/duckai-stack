import { useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { AlertCircle, ArrowRight, Eye, EyeOff, ShieldCheck } from 'lucide-react';
import { ApiError, api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/cn';
import { useDocumentTitle } from '@/lib/hooks';
import { Logo } from '@/components/Logo';
import { Button } from '@/components/ui/Button';
import { FieldError, Input, Label } from '@/components/ui/Field';

export default function LoginPage() {
  useDocumentTitle('登录');
  const navigate = useNavigate();
  const location = useLocation();
  const { markAuthed, version } = useAuth();

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [reveal, setReveal] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [cooldown, setCooldown] = useState(0);
  const [shaking, setShaking] = useState(false);

  const from = (location.state as { from?: string } | null)?.from ?? '/';

  const triggerShake = () => {
    setShaking(false);
    window.setTimeout(() => setShaking(true), 10);
    window.setTimeout(() => setShaking(false), 460);
  };

  const startCooldown = (seconds: number) => {
    setCooldown(seconds);
    const timer = window.setInterval(() => {
      setCooldown((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setError(null);
    setAttemptsLeft(null);
    if (!username.trim() || !password) return;
    if (cooldown > 0) return;

    setBusy(true);
    try {
      await api.login({ username: username.trim(), password });
      markAuthed(true);
      navigate(from, { replace: true });
    } catch (err) {
      triggerShake();
      if (err instanceof ApiError && err.status === 429) {
        const retryAfter = Number(err.body.retryAfter ?? 60);
        setError('尝试次数过多，请稍后再试。');
        startCooldown(Number.isFinite(retryAfter) ? Math.max(1, retryAfter) : 60);
      } else if (err instanceof ApiError && err.status === 401) {
        const left = typeof err.body.attemptsLeft === 'number' ? err.body.attemptsLeft : null;
        setAttemptsLeft(left);
        setError(left !== null && left > 0 ? '用户名或密码错误。' : '用户名或密码错误，请确认后重试。');
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const usernameError = submitted && !username.trim() ? '请输入用户名' : null;
  const passwordError = submitted && !password ? '请输入密码' : null;

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden bg-bg px-4 py-10">
      <div className="pointer-events-none absolute inset-0 bg-halo" aria-hidden />
      <div className="pointer-events-none absolute inset-0 bg-grid-lines opacity-80" aria-hidden />
      <div className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-accent/40 to-transparent" aria-hidden />
      {/* 底部反光：让居中的卡片"浮"在深色背景上 */}
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[46%]"
        aria-hidden
        style={{ background: 'radial-gradient(60% 100% at 50% 100%, rgba(34,211,165,0.06), rgba(34,211,165,0) 70%)' }}
      />

      <div className="relative w-full max-w-[404px] animate-fade-up">
        <div className="mb-7 flex flex-col items-center text-center">
          <Logo />
          <h1 className="mt-6 text-[24px] font-semibold tracking-[-0.022em] text-fg">登录管理后台</h1>
          <p className="mt-1.5 text-[12.5px] leading-5 text-muted">
            使用管理员账号访问控制台
          </p>
        </div>

        <div
          className={cn(
            'card border-white/[0.08] bg-[rgb(16_22_29/0.86)] p-6 shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_40px_90px_-50px_rgba(3,7,11,0.95)] backdrop-blur-2xl sm:p-7',
            shaking && 'animate-shake',
          )}
        >
          <form onSubmit={submit} noValidate className="space-y-4">
            {error ? (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2.5"
              >
                <AlertCircle className="mt-px h-4 w-4 shrink-0 text-danger" aria-hidden />
                <div className="min-w-0 text-[12.5px] leading-5 text-danger">
                  <p>{error}</p>
                  {attemptsLeft !== null && attemptsLeft > 0 ? (
                    <p className="mt-0.5 text-danger/80">还可尝试 {attemptsLeft} 次，连续失败会触发限流。</p>
                  ) : null}
                  {cooldown > 0 ? <p className="mt-0.5 text-danger/80">{cooldown} 秒后可再次尝试。</p> : null}
                </div>
              </div>
            ) : null}

            <div>
              <Label htmlFor="login-username" required>
                用户名
              </Label>
              <Input
                id="login-username"
                name="username"
                autoComplete="username"
                autoFocus
                value={username}
                invalid={Boolean(usernameError)}
                onChange={(e) => setUsername(e.target.value)}
                placeholder="admin"
                disabled={busy}
              />
              <FieldError>{usernameError}</FieldError>
            </div>

            <div>
              <Label htmlFor="login-password" required>
                密码
              </Label>
              <div className="relative">
                <Input
                  id="login-password"
                  name="password"
                  type={reveal ? 'text' : 'password'}
                  autoComplete="current-password"
                  value={password}
                  invalid={Boolean(passwordError)}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••••••"
                  disabled={busy}
                  className="pr-10"
                />
                <button
                  type="button"
                  onClick={() => setReveal((v) => !v)}
                  aria-label={reveal ? '隐藏密码' : '显示密码'}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-faint transition-colors duration-150 hover:bg-white/[0.05] hover:text-fg"
                >
                  {reveal ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
              <FieldError>{passwordError}</FieldError>
            </div>

            <Button
              type="submit"
              variant="primary"
              size="lg"
              className="w-full"
              loading={busy}
              disabled={cooldown > 0}
              iconRight={<ArrowRight className="h-4 w-4" aria-hidden />}
            >
              {cooldown > 0 ? `请等待 ${cooldown} 秒` : '登录'}
            </Button>
          </form>

          <div className="mt-5 flex items-center justify-center gap-1.5 border-t border-line pt-4 text-[11.5px] text-faint">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
            登录状态保持 7 天，同一 IP 连续失败会触发限流
          </div>
        </div>

        <p className="mt-6 text-center text-[11px] text-faint">
          DuckAI 管理后台{version ? ` · v${version.replace(/^v/, '')}` : ''}
        </p>
      </div>
    </div>
  );
}
