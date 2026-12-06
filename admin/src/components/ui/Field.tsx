import { forwardRef, useId, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { AlertCircle, ChevronDown } from 'lucide-react';
import { cn } from '@/lib/cn';

/* ---------------------------------- Label --------------------------------- */

export function Label({
  children,
  htmlFor,
  hint,
  required,
  className,
}: {
  children: ReactNode;
  htmlFor?: string;
  hint?: ReactNode;
  required?: boolean;
  className?: string;
}) {
  return (
    <div className={cn('mb-2 flex items-baseline justify-between gap-2', className)}>
      <label htmlFor={htmlFor} className="text-[12.5px] font-medium text-muted">
        {children}
        {required ? <span className="ml-0.5 text-accent">*</span> : null}
      </label>
      {hint ? <span className="text-[11.5px] text-faint">{hint}</span> : null}
    </div>
  );
}

/* --------------------------------- Input --------------------------------- */

const fieldBase =
  'w-full rounded-xl border bg-bg/60 text-sm text-fg placeholder:text-faint transition-[border-color,box-shadow] duration-150 ease-out focus:outline-none disabled:cursor-not-allowed disabled:opacity-50';

export function inputClass(invalid?: boolean, className?: string) {
  return cn(
    fieldBase,
    'h-10 px-3',
    invalid
      ? 'border-danger/55 focus:border-danger/70 focus:ring-2 focus:ring-danger/15'
      : 'border-line hover:border-line-strong focus:border-accent/55 focus:ring-2 focus:ring-accent/15',
    className,
  );
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean;
  leading?: ReactNode;
  trailing?: ReactNode;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { invalid, leading, trailing, className, ...rest },
  ref,
) {
  if (!leading && !trailing) {
    return <input ref={ref} aria-invalid={invalid || undefined} className={inputClass(invalid, className)} {...rest} />;
  }
  return (
    <div className="relative">
      {leading ? (
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-faint">{leading}</span>
      ) : null}
      <input
        ref={ref}
        aria-invalid={invalid || undefined}
        className={inputClass(invalid, cn(leading && 'pl-9', trailing && 'pr-10', className))}
        {...rest}
      />
      {trailing ? (
        <span className="absolute right-1.5 top-1/2 -translate-y-1/2">{trailing}</span>
      ) : null}
    </div>
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }>(
  function Textarea({ invalid, className, ...rest }, ref) {
    return (
      <textarea
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(fieldBase, 'min-h-[88px] px-3 py-2.5 leading-6', invalid ? 'border-danger/55' : 'border-line hover:border-line-strong focus:border-accent/55', className)}
        {...rest}
      />
    );
  },
);

/* --------------------------------- Select -------------------------------- */

export interface SelectProps extends SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean;
}

export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(
  { invalid, className, children, ...rest },
  ref,
) {
  return (
    <div className="relative">
      <select
        ref={ref}
        aria-invalid={invalid || undefined}
        className={cn(inputClass(invalid), 'appearance-none pr-9', className)}
        {...rest}
      >
        {children}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-faint" />
    </div>
  );
});

/* -------------------------------- FieldError ------------------------------ */

export function FieldError({ children }: { children?: ReactNode }) {
  if (!children) return null;
  return (
    <p role="alert" className="mt-1.5 flex items-start gap-1.5 text-[12px] leading-4 text-danger">
      <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/* --------------------------------- Switch --------------------------------- */

export function Switch({
  checked,
  onCheckedChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onCheckedChange: (next: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  const autoId = useId();
  const switchId = id ?? autoId;
  return (
    <button
      type="button"
      id={switchId}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border transition-colors duration-150 ease-out disabled:opacity-40',
        checked ? 'border-accent/40 bg-accent/90' : 'border-line bg-white/[0.08] hover:bg-white/[0.12]',
      )}
    >
      <span
        className={cn(
          'pointer-events-none block h-4 w-4 rounded-full bg-white shadow transition-transform duration-150 ease-out',
          checked ? 'translate-x-[19px]' : 'translate-x-[3px]',
        )}
      />
    </button>
  );
}

/* -------------------------------- Checkbox -------------------------------- */

export function Checkbox({
  checked,
  onChange,
  label,
  className,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  className?: string;
}) {
  const id = useId();
  return (
    <div className={cn('flex items-center gap-2', className)}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 cursor-pointer rounded border-line bg-bg accent-accent"
      />
      <label htmlFor={id} className="cursor-pointer text-[13px] text-muted">
        {label}
      </label>
    </div>
  );
}
