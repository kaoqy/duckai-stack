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

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  end?: boolean;
  /** 该页在移动端底部标签栏是否直接露出 */
  primary?: boolean;
}

export const NAV_ITEMS: NavItem[] = [
  { to: '/', label: '总览', icon: LayoutDashboard, end: true, primary: true },
  { to: '/keys', label: '密钥', icon: KeyRound, primary: true },
  { to: '/gallery', label: '画廊', icon: Images, primary: true },
  { to: '/proxies', label: '代理池', icon: Network, primary: true },
  { to: '/logs', label: '日志', icon: ScrollText },
  { to: '/settings', label: '配置中心', icon: SlidersHorizontal },
  { to: '/system', label: '系统', icon: Cpu },
];

/** 当前路径 → 页面标题（顶栏与文档标题）。 */
export function pageTitleFor(pathname: string): string {
  if (pathname.startsWith('/keys')) return '密钥';
  if (pathname.startsWith('/gallery')) return '画廊';
  if (pathname.startsWith('/proxies')) return '代理池';
  if (pathname.startsWith('/logs')) return '日志';
  if (pathname.startsWith('/settings')) return '配置中心';
  if (pathname.startsWith('/system')) return '系统';
  if (pathname.startsWith('/onboarding')) return '快速开始';
  return '总览';
}
