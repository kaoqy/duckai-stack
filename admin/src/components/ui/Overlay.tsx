import * as DialogPrimitive from '@radix-ui/react-dialog';
import { useRef, useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { Button } from './Button';

const SIZE = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
} as const;

function Overlay({ className }: { className?: string }) {
  return (
    <DialogPrimitive.Overlay
      className={cn(
        'fixed inset-0 z-50 bg-bg/75 backdrop-blur-[3px] data-[state=open]:animate-fade-in',
        className,
      )}
    />
  );
}

function CloseButton() {
  return (
    <DialogPrimitive.Close
      aria-label="关闭"
      className="absolute right-3.5 top-3.5 rounded-lg p-1.5 text-faint transition-colors duration-150 hover:bg-white/[0.06] hover:text-fg"
    >
      <X className="h-4 w-4" />
    </DialogPrimitive.Close>
  );
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  size = 'md',
  dismissible = true,
  className,
  bodyClassName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  size?: keyof typeof SIZE;
  dismissible?: boolean;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <Overlay />
        <DialogPrimitive.Content
          onInteractOutside={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          onEscapeKeyDown={(e) => {
            if (!dismissible) e.preventDefault();
          }}
          className={cn(
            'fixed left-1/2 top-1/2 z-50 w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-line bg-surface shadow-pop',
            'max-h-[calc(100dvh-3rem)] overflow-y-auto focus:outline-none data-[state=open]:animate-scale-in',
            SIZE[size],
            className,
          )}
        >
          <div className="px-5 pb-1 pt-5 pr-12">
            <DialogPrimitive.Title className="text-[15px] font-semibold leading-6 text-fg">
              {title}
            </DialogPrimitive.Title>
            {description ? (
              <DialogPrimitive.Description className="mt-1 text-[12.5px] leading-5 text-muted">
                {description}
              </DialogPrimitive.Description>
            ) : (
              <DialogPrimitive.Description className="sr-only">{String(title)}</DialogPrimitive.Description>
            )}
          </div>
          {children ? <div className={cn('px-5 py-4', bodyClassName)}>{children}</div> : null}
          {footer ? (
            <div className="flex items-center justify-end gap-2 border-t border-line bg-surface-2/50 px-5 py-3.5">
              {footer}
            </div>
          ) : null}
          {dismissible ? <CloseButton /> : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** 右侧抽屉（新建 key / 新建代理 / 更多导航）。 */
export function Drawer({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  width = 'max-w-md',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  // 拖拽关闭：拖拽期间 1:1 跟手（无过渡），松手用 1200/80 的零回弹曲线
  const [dragX, setDragX] = useState(0);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef({ startX: 0, startedAt: 0, moved: false });

  const endDrag = () => {
    if (!dragging) return;
    const width = typeof window !== 'undefined' ? window.innerWidth : 400;
    const velocity = dragX / Math.max(1, Date.now() - dragRef.current.startedAt);
    setDragging(false);
    if (dragX > Math.min(160, width * 0.28) || velocity > 0.6) {
      onOpenChange(false);
      setTimeout(() => setDragX(0), 220);
    } else {
      setDragX(0);
    }
  };

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) setDragX(0);
        onOpenChange(next);
      }}
    >
      <DialogPrimitive.Portal>
        <Overlay />
        <DialogPrimitive.Content
          className={cn(
            'fixed inset-y-0 right-0 z-50 flex h-full w-full flex-col border-l border-line bg-surface shadow-pop focus:outline-none',
            'data-[state=open]:animate-slide-in-right',
            width,
          )}
          style={{
            transform: dragX ? `translateX(${dragX}px)` : undefined,
            transition: dragging ? 'none' : 'transform 220ms cubic-bezier(0.22, 0.61, 0.36, 1)',
            touchAction: 'pan-y',
          }}
          onPointerDown={(event) => {
            // 交互元素上的按下不算拖拽
            const target = event.target as HTMLElement | null;
            if (target && target.closest('input,textarea,select,button,a,[role="slider"],[data-no-drag]')) return;
            dragRef.current = { startX: event.clientX, startedAt: Date.now(), moved: false };
            setDragging(true);
          }}
          onPointerMove={(event) => {
            if (!dragging) return;
            const dx = Math.max(0, event.clientX - dragRef.current.startX);
            if (dx > 4) dragRef.current.moved = true;
            setDragX(dx);
          }}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4 pr-12">
            <div className="min-w-0">
              <DialogPrimitive.Title className="text-[15px] font-semibold text-fg">{title}</DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mt-1 text-[12.5px] leading-5 text-muted">
                  {description}
                </DialogPrimitive.Description>
              ) : (
                <DialogPrimitive.Description className="sr-only">{String(title)}</DialogPrimitive.Description>
              )}
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
          {footer ? (
            <div className="flex items-center justify-end gap-2 border-t border-line bg-surface-2/50 px-5 py-3.5 pb-[calc(env(safe-area-inset-bottom)+14px)]">
              {footer}
            </div>
          ) : null}
          <CloseButton />
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** 破坏性操作二次确认。 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = '确认',
  cancelLabel = '取消',
  onConfirm,
  loading = false,
  danger = true,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  onConfirm: () => void;
  loading?: boolean;
  danger?: boolean;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button variant={danger ? 'danger' : 'primary'} loading={loading} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="flex gap-3">
        <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-danger/25 bg-danger-soft">
          <AlertTriangle className="h-4 w-4 text-danger" aria-hidden />
        </div>
        <div className="text-[13px] leading-6 text-muted">{description}</div>
      </div>
    </Dialog>
  );
}
