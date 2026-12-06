import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/components/ui/Button';

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // 生产环境只在控制台留痕，不上报第三方
    console.error('[admin] UI 渲染异常', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div className="flex min-h-dvh items-center justify-center bg-bg px-4">
          <div className="card w-full max-w-md p-6 text-center">
            <h1 className="text-base font-semibold text-fg">界面出错了</h1>
            <p className="mt-2 text-[13px] leading-6 text-muted">
              渲染过程中发生异常。刷新页面通常可以恢复；如果持续出现，请检查服务端日志。
            </p>
            <pre className="mono mt-4 max-h-40 overflow-auto rounded-xl border border-line bg-bg/70 p-3 text-left text-[11.5px] leading-5 text-faint">
              {this.state.error.message}
            </pre>
            <Button className="mt-5" variant="primary" onClick={() => window.location.reload()}>
              刷新页面
            </Button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
