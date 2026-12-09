import {
  Images,
  KeyRound,
  LayoutDashboard,
  Cpu,
  Network,
  ScrollText,
  SlidersHorizontal,
  type LucideIcon,
} from 'lucide-react';

export interface NavGroup {
  id: string;
  label: string;
  items: NavItem[];
}

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  /** 该页在移动端底部标签栏是否直接露出 */
  primary?: boolean;
}

/** 后台统一前缀（站点根路径留给了公共画廊）。 */
export const ADMIN_BASE = '/admin';
export function adminPath(path: string): string {
  if (!path || path === '/') return ADMIN_BASE;
  return path.startsWith('/admin') ? path : `${ADMIN_BASE}${path.startsWith('/') ? '' : '/'}${path}`;
}

export const NAV_ITEMS: NavItem[] = [
  { to: adminPath('/'), label: '总览', icon: LayoutDashboard, end: true, primary: true },
  { to: adminPath('/keys'), label: '密钥', icon: KeyRound, primary: true },
  { to: adminPath('/gallery'), label: '画廊', icon: Images, primary: true },
  { to: adminPath('/proxies'), label: '代理池', icon: Network, primary: true },
  { to: adminPath('/logs'), label: '日志', icon: ScrollText },
  { to: adminPath('/settings'), label: '配置中心', icon: SlidersHorizontal },
  { to: adminPath('/system'), label: '系统', icon: Cpu },
];

/** 侧栏分组：让导航有层次，而不是一串平铺的入口。 */
export const NAV_GROUPS: NavGroup[] = [
  {
    id: 'monitor',
    label: '监控',
    items: NAV_ITEMS.filter((item) => [adminPath('/'), adminPath('/logs')].includes(item.to)),
  },
  {
    id: 'resource',
    label: '资源',
    items: NAV_ITEMS.filter((item) =>
      [adminPath('/keys'), adminPath('/gallery'), adminPath('/proxies')].includes(item.to),
    ),
  },
  {
    id: 'config',
    label: '配置',
    items: NAV_ITEMS.filter((item) => [adminPath('/settings'), adminPath('/system')].includes(item.to)),
  },
];

/** 当前路径 → 页面标题（顶栏与文档标题）。 */
export function pageTitleFor(pathname: string): string {
  const path = pathname.startsWith('/admin') ? pathname.slice('/admin'.length) || '/' : pathname;
  return pageTitleForStripped(path);
}

function pageTitleForStripped(pathname: string): string {
  if (pathname.startsWith('/keys')) return '密钥';
  if (pathname.startsWith('/gallery')) return '画廊';
  if (pathname.startsWith('/proxies')) return '代理池';
  if (pathname.startsWith('/logs')) return '日志';
  if (pathname.startsWith('/settings')) return '配置中心';
  if (pathname.startsWith('/system')) return '系统';
  if (pathname.startsWith('/onboarding')) return '快速开始';
  return '总览';
}
