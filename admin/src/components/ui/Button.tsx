import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/cn';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
export type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

const VARIANT: Record<ButtonVariant, string> = {
  primary:
    'bg-gradient-to-b from-[#3BE7B8] to-[#1FC99B] text-[#04140F] shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_1px_2px_rgba(4,20,15,0.5),0_12px_30px_-16px_rgba(34,211,165,0.55)] hover:from-[#4BEDC0] hover:to-[#25D3A4] hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.5),0_14px_34px_-16px_rgba(34,211,165,0.65)]',
  secondary:
    'border border-white/[0.09] bg-white/[0.045] text-fg shadow-[inset_0_1px_0_rgba(255,255,255,0.05)] hover:border-white/[0.16] hover:bg-white/[0.075]',
  ghost: 'text-muted hover:bg-white/[0.06] hover:text-fg',
  outline: 'border border-line-strong text-fg hover:bg-white/[0.05]',
  danger:
    'border border-danger/30 bg-danger/10 text-danger hover:border-danger/50 hover:bg-danger/15',
};

const SIZE: Record<ButtonSize, string> = {
  sm: 'h-8 gap-1.5 rounded-lg px-2.5 text-[12.5px]',
  md: 'h-9 gap-2 rounded-[10px] px-3.5 text-[13px]',
  lg: 'h-10 gap-2 rounded-xl px-4 text-[13.5px]',
  icon: 'h-9 w-9 rounded-xl',
};

export function buttonStyles(
  opts: { variant?: ButtonVariant; size?: ButtonSize; className?: string } = {},
): string {
  const { variant = 'secondary', size = 'md', className } = opts;
  return cn(
    'inline-flex select-none items-center justify-center whitespace-nowrap font-medium transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-out',
    'disabled:pointer-events-none disabled:opacity-45 active:scale-[0.985]',
    VARIANT[variant],
    SIZE[size],
    className,
  );
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
  iconRight?: ReactNode;
}

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  iconRight,
  className,
  children,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={buttonStyles({ variant, size, className })}
      {...rest}
    >
      {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : icon}
      {children}
      {iconRight}
    </button>
  );
}

export function IconButton({
  label,
  children,
  className,
  variant = 'ghost',
  size = 'icon',
  ...rest
}: ButtonProps & { label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={buttonStyles({ variant, size, className })}
      {...rest}
    >
      {children}
    </button>
  );
}
