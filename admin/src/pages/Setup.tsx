import { Fragment, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Activity,
  AlertCircle,
  ArrowRight,
  Check,
  KeyRound,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { ApiError, api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/cn';
import { useDocumentTitle } from '@/lib/hooks';
import { Logo } from '@/components/Logo';
import { evaluatePassword, PasswordStrength } from '@/components/PasswordStrength';
import { Button } from '@/components/ui/Button';
import { FieldError, Input, Label } from '@/components/ui/Field';

const STEPS = [
  { id: 1, label: '欢迎' },
  { id: 2, label: '创建管理员' },
  { id: 3, label: '完成' },
] as const;

const FEATURES = [
  {
    icon: ShieldCheck,
    title: '管理员账号',
    desc: '唯一的控制台登录凭证，密码经 scrypt 加盐哈希存储，会话走 httpOnly cookie。',
  },
  {
    icon: KeyRound,
    title: 'API 密钥',
    desc: '为不同调用方签发独立密钥，可设置每日配额与过期时间。',
  },
  {
    icon: Activity,
    title: '可观测性',
    desc: '请求、队列、上游与代理状态集中呈现，参数调整即时生效。',
  },
];

export default function SetupPage() {
  useDocumentTitle('初始化');
  const navigate = useNavigate();
  const { markAuthed, refresh } = useAuth();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [reveal, setReveal] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [setupDone, setSetupDone] = useState(false);
  const [signedIn, setSignedIn] = useState(false);

  const evaluation = evaluatePassword(password);
  const usernameError =
    submitted && !/^[A-Za-z0-9_.-]{3,32}$/.test(username.trim())
      ? '3–32 位，仅限字母、数字、下划线、点和中划线'
      : null;
  const passwordError = submitted && !evaluation.valid ? '请设置满足强度要求的密码' : null;
  const confirmError =
    confirm.length > 0 && confirm !== password
      ? '两次输入不一致'
      : submitted && !confirm
        ? '请再次输入密码'
        : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setError(null);
    if (usernameError || !evaluation.valid || password !== confirm) return;

    setBusy(true);
    try {
      await api.setup({ username: username.trim(), password });
      setSetupDone(true);
      try {
        await api.login({ username: username.trim(), password });
        setSignedIn(true);
      } catch {
        setSignedIn(false);
      }
      setStep(3);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ERR_SETUP_DONE') {
        setSetupDone(true);
        setError('管理员账号已存在，初始化已完成。请直接登录。');
      } else {
        setError(errorMessage(err));
      }
    } finally {
      setBusy(false);
    }
  };

  const finish = async () => {
    if (signedIn) {
      markAuthed(true);
      navigate('/admin/onboarding', { replace: true });
      return;
    }
    await refresh();
    navigate('/admin/login', { replace: true });
  };

  return (
    <div className="relative flex min-h-dvh flex-col items-center justify-center overflow-hidden bg-bg px-4 py-10">
      <div className="pointer-events-none absolute inset-0 bg-halo" aria-hidden />
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-[46%]"
        aria-hidden
        style={{ background: 'radial-gradient(60% 100% at 50% 100%, rgba(34,211,165,0.055), rgba(34,211,165,0) 70%)' }}
      />
      <div className="pointer-events-none absolute inset-0 bg-grid-lines" aria-hidden />

      <div className="relative w-full max-w-[560px] animate-fade-up">
        <div className="mb-7 flex flex-col items-center text-center">
          <Logo />
          <h1 className="mt-6 text-[22px] font-semibold tracking-[-0.01em] text-fg">初始化管理后台</h1>
          <p className="mt-1.5 text-[12.5px] leading-5 text-muted">
            创建唯一的管理员账号，完成后即可进入控制台
          </p>
        </div>

        <ol className="mb-6 flex items-start" aria-label="初始化步骤">
          {STEPS.map((s, i) => (
            <Fragment key={s.id}>
              <li className="flex w-20 flex-col items-center gap-2">
                <div
                  className={cn(
                    'flex h-8 w-8 items-center justify-center rounded-full border text-[12px] font-semibold transition-colors duration-200',
                    step > s.id
                      ? 'border-accent bg-accent text-accent-fg'
                      : step === s.id
                        ? 'border-accent/40 bg-accent-100 text-accent'
                        : 'border-line bg-white/[0.02] text-faint',
                  )}
                  aria-current={step === s.id ? 'step' : undefined}
                >
                  {step > s.id ? <Check className="h-4 w-4" aria-hidden /> : s.id}
                </div>
                <span
                  className={cn(
                    'text-center text-[11.5px] leading-4',
                    step === s.id ? 'font-medium text-fg' : 'text-faint',
                  )}
                >
                  {s.label}
                </span>
              </li>
              {i < STEPS.length - 1 ? (
                <div
                  className={cn(
                    'mt-4 h-px flex-1 transition-colors duration-300',
                    step > s.id ? 'bg-accent/40' : 'bg-line',
                  )}
                  aria-hidden
                />
              ) : null}
            </Fragment>
          ))}
        </ol>

        <div className="card bg-surface/85 p-6 shadow-pop backdrop-blur-xl sm:p-7">
          {error ? (
            <div
              role="alert"
              className="mb-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger-soft px-3 py-2.5 text-[12.5px] leading-5 text-danger"
            >
              <AlertCircle className="mt-px h-4 w-4 shrink-0" aria-hidden />
              <span>{error}</span>
            </div>
          ) : null}

          {step === 1 ? (
            <div className="animate-fade-in">
              <h2 className="text-[15px] font-semibold text-fg">欢迎使用 DuckAI 管理后台</h2>
              <p className="mt-1.5 text-[12.5px] leading-6 text-muted">
                这个向导只会执行一次。完成后，所有 <span className="mono text-[11.5px] text-fg">/admin</span>{' '}
                页面都需要使用管理员账号登录。
              </p>

              <ul className="mt-5 space-y-3">
                {FEATURES.map((f) => (
                  <li key={f.title} className="flex gap-3">
                    <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-line bg-white/[0.03]">
                      <f.icon className="h-4 w-4 text-accent" strokeWidth={1.8} aria-hidden />
                    </div>
                    <div className="min-w-0">
                      <p className="text-[13px] font-medium text-fg">{f.title}</p>
                      <p className="mt-0.5 text-[12px] leading-5 text-muted">{f.desc}</p>
                    </div>
                  </li>
                ))}
              </ul>

              <div className="mt-5 rounded-xl border border-warn/20 bg-warn-soft px-3 py-2.5 text-[12px] leading-5 text-warn">
                管理员密码没有找回入口，重置需要在服务器上操作，请使用强密码并妥善保管。
              </div>

              <div className="mt-6 flex justify-end">
                <Button variant="primary" onClick={() => setStep(2)} iconRight={<ArrowRight className="h-4 w-4" />}>
                  开始设置
                </Button>
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <form onSubmit={submit} noValidate className="animate-fade-in">
              <h2 className="text-[15px] font-semibold text-fg">创建管理员账号</h2>
              <p className="mt-1.5 text-[12.5px] leading-5 text-muted">
                至少 12 位，包含大小写字母与数字；符号可选但推荐。
              </p>

              <div className="mt-5 space-y-4">
                <div>
                  <Label htmlFor="setup-username" required>
                    用户名
                  </Label>
                  <Input
                    id="setup-username"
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
                  <Label htmlFor="setup-password" hint="12 位以上" required>
                    密码
                  </Label>
                  <Input
                    id="setup-password"
                    autoComplete="new-password"
                    type={reveal ? 'text' : 'password'}
                    value={password}
                    invalid={Boolean(passwordError)}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••••••"
                    disabled={busy}
                  />
                  <PasswordStrength password={password} />
                  <FieldError>{passwordError}</FieldError>
                </div>

                <div>
                  <Label htmlFor="setup-confirm" required>
                    确认密码
                  </Label>
                  <Input
                    id="setup-confirm"
                    autoComplete="new-password"
                    type={reveal ? 'text' : 'password'}
                    value={confirm}
                    invalid={Boolean(confirmError)}
                    onChange={(e) => setConfirm(e.target.value)}
                    placeholder="••••••••••••"
                    disabled={busy}
                  />
                  <FieldError>{confirmError}</FieldError>
                </div>

                <label className="flex cursor-pointer items-start gap-2.5 text-[12px] leading-5 text-muted">
                  <input
                    type="checkbox"
                    checked={reveal}
                    onChange={(e) => setReveal(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-line accent-accent"
                  />
                  显示密码以便核对
                </label>
              </div>

              <div className="mt-6 flex items-center justify-between gap-2">
                <Button variant="ghost" onClick={() => setStep(1)} disabled={busy}>
                  上一步
                </Button>
                <Button type="submit" variant="primary" loading={busy} iconRight={<ArrowRight className="h-4 w-4" />}>
                  完成初始化
                </Button>
              </div>
            </form>
          ) : null}

          {step === 3 ? (
            <div className="animate-fade-in text-center">
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-accent/30 bg-accent-100">
                <Check className="h-7 w-7 text-accent" strokeWidth={2.2} aria-hidden />
              </div>
              <h2 className="mt-4 text-[16px] font-semibold text-fg">初始化完成</h2>
              <p className="mt-1.5 text-[12.5px] leading-6 text-muted">
                {setupDone
                  ? '管理员账号已创建。之后如需重置密码，请登录后在右上角账号菜单中修改。'
                  : '账号状态已更新，请使用管理员账号登录。'}
              </p>

              <dl className="mx-auto mt-5 max-w-xs space-y-2 rounded-xl border border-line bg-bg/40 px-4 py-3 text-left text-[12.5px]">
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-faint">管理员</dt>
                  <dd className="mono text-fg">{username.trim()}</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-faint">会话有效期</dt>
                  <dd className="text-muted">7 天</dd>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-faint">下一步</dt>
                  <dd className="text-muted">{signedIn ? '快速开始引导' : '登录控制台'}</dd>
                </div>
              </dl>

              <div className="mt-6">
                <Button variant="primary" onClick={() => void finish()} iconRight={<ArrowRight className="h-4 w-4" />}>
                  {signedIn ? '开始快速开始' : '前往登录'}
                </Button>
              </div>
            </div>
          ) : null}
        </div>

        <p className="mt-6 flex items-center justify-center gap-1.5 text-center text-[11px] text-faint">
          <Sparkles className="h-3.5 w-3.5" aria-hidden />
          初始化仅可执行一次，服务端会拒绝重复提交
        </p>
      </div>
    </div>
  );
}
