import { useEffect, useState, type FormEvent } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useToast } from '@/lib/toast';
import { evaluatePassword, PasswordStrength } from '@/components/PasswordStrength';
import { Button } from '@/components/ui/Button';
import { FieldError, Input, Label } from '@/components/ui/Field';
import { Dialog } from '@/components/ui/Overlay';

export function PasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const toast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [reveal, setReveal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    if (!open) {
      setCurrent('');
      setNext('');
      setConfirm('');
      setReveal(false);
      setServerError(null);
      setSubmitted(false);
    }
  }, [open]);

  const evaluation = evaluatePassword(next);
  const mismatch = confirm.length > 0 && confirm !== next;
  const currentError = submitted && !current ? '请输入当前密码' : null;
  const nextError = submitted && !evaluation.valid ? '新密码不满足强度要求' : null;
  const confirmError = submitted && !mismatch && !confirm ? '请再次输入新密码' : mismatch ? '两次输入不一致' : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (!current || !evaluation.valid || next !== confirm) return;
    setBusy(true);
    try {
      await api.changePassword({ current, password: next });
      toast.success('密码已更新', '其他设备的登录会话已失效');
      onOpenChange(false);
    } catch (err) {
      setServerError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="修改密码"
      description="更新后其他会话将立即失效，需要使用新密码重新登录。"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" loading={busy} onClick={submit} type="submit" form="password-form">
            更新密码
          </Button>
        </>
      }
    >
      <form id="password-form" onSubmit={submit} noValidate className="space-y-4">
        <div>
          <Label htmlFor="pwd-current" required>
            当前密码
          </Label>
          <div className="relative">
            <Input
              id="pwd-current"
              type={reveal ? 'text' : 'password'}
              autoComplete="current-password"
              value={current}
              invalid={Boolean(currentError)}
              onChange={(e) => setCurrent(e.target.value)}
              className="pr-10"
            />
            <button
              type="button"
              onClick={() => setReveal((v) => !v)}
              aria-label={reveal ? '隐藏密码' : '显示密码'}
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded-lg p-1.5 text-faint transition-colors hover:text-fg"
            >
              {reveal ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
          <FieldError>{currentError}</FieldError>
        </div>
        <div>
          <Label htmlFor="pwd-next" hint="至少 12 位，含大小写字母与数字" required>
            新密码
          </Label>
          <Input
            id="pwd-next"
            type={reveal ? 'text' : 'password'}
            autoComplete="new-password"
            value={next}
            invalid={Boolean(nextError)}
            onChange={(e) => setNext(e.target.value)}
          />
          <PasswordStrength password={next} />
          <FieldError>{nextError}</FieldError>
        </div>
        <div>
          <Label htmlFor="pwd-confirm" required>
            确认新密码
          </Label>
          <Input
            id="pwd-confirm"
            type={reveal ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirm}
            invalid={Boolean(confirmError)}
            onChange={(e) => setConfirm(e.target.value)}
          />
          <FieldError>{confirmError}</FieldError>
        </div>
        <FieldError>{serverError}</FieldError>
      </form>
    </Dialog>
  );
}
