import { useState } from 'react';
import { NavLink, useNavigate } from 'react-router-dom';
import { LogOut, MoreHorizontal } from 'lucide-react';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/cn';
import { NAV_ITEMS } from '@/lib/nav';
import { Drawer } from '@/components/ui/Overlay';
import { Separator } from '@/components/ui/Surface';
import { PasswordDialog } from '@/components/PasswordDialog';
import { KeyRound } from 'lucide-react';

const PRIMARY = NAV_ITEMS.filter((i) => i.primary);
const SECONDARY = NAV_ITEMS.filter((i) => !i.primary);

export function MobileTabBar() {
  const [moreOpen, setMoreOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const { markAuthed, version } = useAuth();
  const navigate = useNavigate();

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      /* 忽略：本地状态照样清空 */
    }
    markAuthed(false);
    navigate('/login', { replace: true });
  };

  return (
    <>
      <nav
        aria-label="底部导航"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-line bg-surface/90 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl md:hidden"
      >
        <div className="grid grid-cols-5">
          {PRIMARY.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) =>
                cn(
                  'flex flex-col items-center gap-1 pb-2 pt-2.5 text-[10.5px] transition-colors duration-150',
                  isActive ? 'text-accent' : 'text-faint hover:text-muted',
                )
              }
            >
              <item.icon className="h-[18px] w-[18px]" strokeWidth={1.9} aria-hidden />
              <span>{item.label}</span>
            </NavLink>
          ))}
          <button
            type="button"
            onClick={() => setMoreOpen(true)}
            className="flex flex-col items-center gap-1 pb-2 pt-2.5 text-[10.5px] text-faint transition-colors duration-150 hover:text-muted"
            aria-haspopup="dialog"
          >
            <MoreHorizontal className="h-[18px] w-[18px]" strokeWidth={1.9} aria-hidden />
            <span>更多</span>
          </button>
        </div>
      </nav>

      <Drawer
        open={moreOpen}
        onOpenChange={setMoreOpen}
        title="更多"
        description="其余页面与账号操作"
      >
        <div className="space-y-1">
          {SECONDARY.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              onClick={() => setMoreOpen(false)}
              className={({ isActive }) =>
                cn(
                  'flex items-center gap-3 rounded-xl px-3 py-3 text-[13.5px] transition-colors',
                  isActive ? 'bg-accent-100 text-accent' : 'text-muted hover:bg-white/[0.04] hover:text-fg',
                )
              }
            >
              <item.icon className="h-4 w-4" aria-hidden />
              {item.label}
            </NavLink>
          ))}
          <button
            type="button"
            onClick={() => {
              setMoreOpen(false);
              setPasswordOpen(true);
            }}
            className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-[13.5px] text-muted transition-colors hover:bg-white/[0.04] hover:text-fg"
          >
            <KeyRound className="h-4 w-4" aria-hidden />
            修改密码
          </button>
        </div>

        <Separator className="my-4" />

        <div className="mb-4 flex items-center justify-between px-3 text-[12px] text-faint">
          <span>版本</span>
          <span className="mono text-muted">{version || '—'}</span>
        </div>

        <button
          type="button"
          onClick={() => void logout()}
          className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left text-[13.5px] text-danger transition-colors hover:bg-danger/10"
        >
          <LogOut className="h-4 w-4" aria-hidden />
          退出登录
        </button>
      </Drawer>

      <PasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} />
    </>
  );
}
