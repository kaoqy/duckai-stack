import { memo } from 'react';
import { cn } from '@/lib/cn';

/**
 * 流式渐显文本：新到达的内容 blur(6px) → 0，单字 120ms，字间错开 30ms。
 *
 * 用法：日志新行、请求表新行、骨架→内容切换时包裹首个文本节点。
 * 尊重 prefers-reduced-motion：CSS 里已有全局降级，这里不再判断。
 */
export const StreamText = memo(function StreamText({
  text,
  className,
  stagger = 30,
  duration = 120,
  startDelay = 0,
}: {
  text: string;
  className?: string;
  /** 字间错开毫秒数（默认 30） */
  stagger?: number;
  /** 单字动画时长（默认 120ms） */
  duration?: number;
  /** 整体起始延迟（毫秒） */
  startDelay?: number;
}) {
  if (!text) return null;
  // 按 UTF-16 码点切分，避免把中文/emoji 拆坏
  const chars = Array.from(text);
  return (
    <span className={cn('inline', className)}>
      {chars.map((char, index) => (
        <span
          key={`${index}-${char}`}
          className="stream-char"
          style={{
            // 通过 CSS 变量驱动延迟：120ms 动画 + index*30ms 错开
            ['--i' as string]: `${index}`,
            animationDuration: `${duration}ms`,
            animationDelay: `${startDelay + index * stagger}ms`,
          }}
        >
          {char}
        </span>
      ))}
    </span>
  );
});

/**
 * 整块淡入（不做逐字），用于行级新增（日志行、表格行）。
 */
export function StreamIn({
  children,
  className,
  delay = 0,
}: {
  children: React.ReactNode;
  className?: string;
  delay?: number;
}) {
  return (
    <span className={cn('stream-line inline-block', className)} style={{ animationDelay: `${delay}ms` }}>
      {children}
    </span>
  );
}
