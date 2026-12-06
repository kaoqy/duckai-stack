import { useEffect, useState } from 'react';
import { Eye, EyeOff, KeyRound, ShieldAlert } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { useToast } from '@/lib/toast';
import { Button } from '@/components/ui/Button';
import { CopyButton } from '@/components/ui/CopyButton';
import { ConfirmDialog } from '@/components/ui/Overlay';
import { Badge, Card } from '@/components/ui/Surface';

const SOURCE_LABEL: Record<string, string> = {
  env: '环境变量',
  file: 'data/api_key 文件',
  memory: '运行时内存',
};

/**
 * 「内置兼容密钥」卡片：默认遮罩，显示完整密钥需要二次确认，
 * 显示后 30 秒自动遮回；服务端会写审计日志。
 */
export function LegacyKeyCard() {
  const toast = useToast();
  const legacy = useAsync((signal) => api.legacyKey(signal), []);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [revealed, setRevealed] = useState<{ key: string; until: number } | null>(null);
  const [remaining, setRemaining] = useState(0);

  useEffect(() => {
    if (!revealed) {
      setRemaining(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((revealed.until - Date.now()) / 1000));
      setRemaining(left);
      if (left === 0) setRevealed(null);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [revealed]);

  const reveal = async () => {
    setRevealing(true);
    try {
      const result = await api.revealLegacyKey();
      setRevealed({ key: result.key, until: Date.now() + 30_000 });
      setConfirmOpen(false);
      toast.success('已显示完整密钥', '30 秒后自动遮回，本次操作已记录审计日志');
    } catch (err) {
      toast.error('显示失败', errorMessage(err));
    } finally {
      setRevealing(false);
    }
  };

  // 接口不存在 / 无内置密钥时不占版面
  if (legacy.status === 'error' || (legacy.data && !legacy.data.present)) return null;
  if (!legacy.data) return null;

  const sourceLabel = SOURCE_LABEL[legacy.data.source] ?? legacy.data.source;

  return (
    <Card className="mb-4 overflow-hidden border-warn/20">
      <div className="flex flex-col gap-3 px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-warn/25 bg-warn-soft">
            <KeyRound className="h-4 w-4 text-warn" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[13px] font-semibold text-fg">内置兼容密钥</h3>
              <Badge tone="warn" dot>
                {sourceLabel}
              </Badge>
            </div>
            <p className="mt-1 text-[11.5px] leading-5 text-muted">
              {legacy.data.note ?? '用于兼容旧调用方的内置密钥。显示完整明文会写入审计日志，请仅用于迁移。'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <span className="mono rounded-lg border border-line bg-bg/60 px-2.5 py-1.5 text-[11.5px] text-muted">
            {revealed ? revealed.key : legacy.data.preview}
          </span>
          {revealed ? (
            <>
              <CopyButton text={revealed.key} label="复制" />
              <Button
                size="sm"
                variant="ghost"
                icon={<EyeOff className="h-3.5 w-3.5" />}
                onClick={() => setRevealed(null)}
              >
                隐藏{remaining > 0 ? `（${remaining}s）` : ''}
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              icon={<Eye className="h-3.5 w-3.5" />}
              onClick={() => setConfirmOpen(true)}
            >
              显示完整密钥
            </Button>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="显示内置兼容密钥？"
        description={
          <div className="space-y-2">
            <p>完整明文将在当前页面明文展示 30 秒，服务端会记录一条审计日志（含管理员与会话）。</p>
            <p className="flex items-start gap-1.5 text-warn">
              <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              请在可信环境下操作；迁移完成后建议停用该内置密钥。
            </p>
          </div>
        }
        confirmLabel="显示密钥"
        loading={revealing}
        onConfirm={() => void reveal()}
      />
    </Card>
  );
}
