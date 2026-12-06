import { Check, Copy } from 'lucide-react';
import { cn } from '@/lib/cn';
import { useCopy } from '@/lib/hooks';
import { Button, type ButtonProps } from './Button';

export function CopyButton({
  text,
  label = '复制',
  copiedLabel = '已复制',
  size = 'sm',
  variant = 'secondary',
  className,
  iconOnly = false,
  ariaLabel,
  onCopied,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
  className?: string;
  iconOnly?: boolean;
  ariaLabel?: string;
  onCopied?: () => void;
}) {
  const { copied, copy } = useCopy();

  return (
    <Button
      size={size}
      variant={variant}
      aria-label={ariaLabel ?? (copied ? copiedLabel : label)}
      title={copied ? copiedLabel : label}
      className={cn(copied && 'border-accent/30 text-accent', className)}
      icon={
        copied ? (
          <Check className="h-3.5 w-3.5 text-accent" aria-hidden />
        ) : (
          <Copy className="h-3.5 w-3.5" aria-hidden />
        )
      }
      onClick={(e) => {
        e.stopPropagation();
        void copy(text).then((ok) => ok && onCopied?.());
      }}
    >
      {iconOnly ? null : copied ? copiedLabel : label}
    </Button>
  );
}
