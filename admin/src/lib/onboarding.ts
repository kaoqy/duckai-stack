export const ONBOARDING_DISMISS_KEY = 'dsh.onboarding.dismissed';

export function isOnboardingDismissed(): boolean {
  try {
    return window.localStorage.getItem(ONBOARDING_DISMISS_KEY) === '1';
  } catch {
    return false;
  }
}

export function setOnboardingDismissed(dismissed: boolean): void {
  try {
    if (dismissed) window.localStorage.setItem(ONBOARDING_DISMISS_KEY, '1');
    else window.localStorage.removeItem(ONBOARDING_DISMISS_KEY);
  } catch {
    // 隐私模式 / 存储配额不足时忽略
  }
}

/** 后端给的 href 形如 /admin/keys；react-router 已带 basename=/admin，需要去掉前缀。 */
export function toAppPath(href: string | undefined): string {
  if (!href) return '/';
  const stripped = href.replace(/^\/admin(?=\/|$)/, '');
  return stripped === '' ? '/' : stripped;
}
