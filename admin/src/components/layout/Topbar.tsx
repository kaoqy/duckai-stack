import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ChevronRight, KeyRound, LogOut, Search } from 'lucide-react';
import { api, errorMessage } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { useAsync } from '@/lib/hooks';
import { pageTitleFor } from '@/lib/nav';
import { useToast } from '@/lib/toast';
import { Logo } from '@/components/Logo';
import { PasswordDialog } from '@/components/PasswordDialog';
import { MenuContent, MenuItem, MenuLabel, MenuSeparator, MenuTrigger, DropdownMenu } from '@/components/ui/Menu';

export function Topbar({ onOpenSearch }: { onOpenSearch: () => void }) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const { markAuthed } = useAuth();
  const [passwordOpen, setPasswordOpen] = useState(false);
  const me = useAsync((signal) => api.me(signal), []);

  const username = me.data?.username ?? '管理员';
  const initial = username.slice(0, 1).toUpperCase();

  const logout = async () => {
    try {
      await api.logout();
    } catch (err) {
      toast.error('退出失败', errorMessage(err));
      return;
    }
    markAuthed(false);
    navigate('/admin/login', { replace: true });
  };

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-line bg-[#0B0F14]/92 px-4 md:px-6 xl:px-8">
      <div className="md:hidden">
        <Logo compact />
      </div>

      <div className="hidden min-w-0 items-center gap-2 text-[13px] md:flex">
        <span className="rounded-md bg-white/[0.04] px-1.5 py-0.5 text-[11.5px] text-faint">控制台</span>
        <ChevronRight className="h-3.5 w-3.5 text-faint/70" aria-hidden />
        <span className="truncate font-medium tracking-[-0.005em] text-fg">{pageTitleFor(pathname)}</span>
      </div>

      <div className="ml-auto flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenSearch}
          className="hidden h-9 w-56 items-center gap-2 rounded-[10px] border border-white/[0.08] bg-white/[0.035] px-3 text-[12.5px] text-faint shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition-[background-color,border-color,color] duration-150 hover:border-white/[0.14] hover:bg-white/[0.06] hover:text-muted lg:flex xl:w-72"
        >
          <Search className="h-3.5 w-3.5" aria-hidden />
          <span>搜索或跳转</span>
          <span className="kbd ml-auto">⌘K</span>
        </button>
        <button
          type="button"
          onClick={onOpenSearch}
          aria-label="搜索或跳转"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-line bg-white/[0.03] text-faint transition-colors hover:text-fg lg:hidden"
        >
          <Search className="h-4 w-4" aria-hidden />
        </button>

        <a
          href="/"
          className="hidden h-9 items-center rounded-[10px] px-2.5 text-[12.5px] text-muted transition-colors hover:bg-white/[0.05] hover:text-fg sm:flex"
        >
          画廊
        </a>

        <DropdownMenu>
          <MenuTrigger>
            <button
              type="button"
              className="flex items-center gap-2 rounded-xl px-1 py-1 transition-colors duration-150 hover:bg-white/[0.05]"
              aria-label="账号菜单"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-full border border-line bg-white/[0.05] text-[12px] font-semibold text-fg">
                {initial}
              </span>
              <span className="hidden max-w-[120px] truncate text-[12.5px] text-muted sm:inline">{username}</span>
            </button>
          </MenuTrigger>
          <MenuContent>
            <MenuLabel>{username}</MenuLabel>
            <MenuItem icon={<KeyRound className="h-3.5 w-3.5" />} onSelect={() => setPasswordOpen(true)}>
              修改密码
            </MenuItem>
            <MenuSeparator />
            <MenuItem danger icon={<LogOut className="h-3.5 w-3.5" />} onSelect={() => void logout()}>
              退出登录
            </MenuItem>
          </MenuContent>
        </DropdownMenu>
      </div>

      <PasswordDialog open={passwordOpen} onOpenChange={setPasswordOpen} />
    </header>
  );
}
