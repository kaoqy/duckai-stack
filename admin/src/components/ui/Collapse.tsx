import { cn } from '@/lib/cn';

/**
 * 折叠容器：grid-template-rows 0fr → 1fr（不用 max-height，不会有跳动）。
 *
 * 内容始终挂载（保持表单状态/滚动位置），只靠行高过渡实现展开收起。
 */
export function Collapse({
  open,
  children,
  className,
  id,
}: {
  open: boolean;
  children: React.ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <div id={id} className={cn('collapse-grid', className)} data-open={open ? 'true' : 'false'}>
      <div>{children}</div>
    </div>
  );
}
