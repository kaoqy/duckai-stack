import { NavLink } from 'react-router-dom';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/cn';
import { useIsRail } from '@/lib/hooks';
import { NAV_GROUPS } from '@/lib/nav';
import { Logo } from '@/components/Logo';

export function Sidebar() {
  const isRail = useIsRail();
  const { version } = useAuth();

  return (
    <aside
      aria-label="主导航"
      className="fixed inset-y-0 left-0 z-40 hidden flex-col border-r border-line bg-[#0A0E13]/95 md:flex md:w-[72px] xl:w-[264px]"
    >
      <div className="flex h-16 shrink-0 items-center border-b border-line px-3 xl:px-4">
        <span className="mx-auto xl:mx-0">
          <span className="xl:hidden">
            <Logo compact />
          </span>
          <span className="hidden xl:block">
            <Logo />
          </span>
        </span>
      </div>

      <nav className="min-h-0 flex-1 overflow-y-auto px-2.5 py-4 xl:px-3">
        {NAV_GROUPS.map((group, groupIndex) => (
          <div key={group.id} className={cn(groupIndex > 0 && 'mt-7')}>
            <div className="mb-2 hidden px-3 xl:block">
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-faint/80">{group.label}</span>
            </div>
            <ul className="space-y-0.5">
              {group.items.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    end={item.end}
                    title={isRail ? item.label : undefined}
                    className={({ isActive }) =>
                      cn(
                        'group relative flex h-10 items-center rounded-[10px] text-[13px] transition-[background-color,color,box-shadow] duration-150 ease-out',
                        'justify-center xl:justify-start xl:gap-3 xl:px-3',
                        isActive ? 'text-fg' : 'text-muted hover:text-fg',
                      )
                    }
                  >
                    {({ isActive }) => (
                      <>
                        <span
                          className={cn(
                            'absolute left-0 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-full bg-accent transition-opacity duration-150',
                            isActive ? 'opacity-100' : 'opacity-0',
                          )}
                          aria-hidden
                        />
                        <item.icon
                          className={cn('h-[17px] w-[17px] shrink-0', isActive ? 'text-accent' : 'text-current')}
                          strokeWidth={isActive ? 2.1 : 1.9}
                          aria-hidden
                        />
                        <span className={cn('hidden xl:inline', isActive && 'font-medium')}>{item.label}</span>
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>

      <div className="shrink-0 border-t border-line px-2.5 py-3.5 xl:px-3">
        <div
          className="flex items-center justify-center rounded-lg py-1.5 xl:justify-between xl:px-2"
          title={isRail ? `版本 ${version || '—'}` : undefined}
        >
            <span className="hidden text-[11px] text-faint xl:inline">版本</span>
            <span className="mono max-w-full truncate text-[10px] text-muted">{version ? `v${version.replace(/^v/, '')}` : '—'}</span>
        </div>
      </div>
    </aside>
  );
}
