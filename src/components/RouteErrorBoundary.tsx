import React from 'react';
import { AlertTriangle, ArrowLeft, RefreshCw } from 'lucide-react';

interface RouteErrorBoundaryProps {
  resetKey: string;
  onBack: () => void;
  children: React.ReactNode;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
}

/**
 * 懒加载工作区错误边界：
 * - 捕获动态模块加载失败或渲染异常，防止根节点白屏；
 * - 保留返回工作台入口与用户主动刷新入口，绝不强制自动刷新。
 */
export class RouteErrorBoundary extends React.Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  state: RouteErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: RouteErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false });
    }
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      return (
        <div className="wf-loading" role="alert">
          <AlertTriangle size={34} />
          <strong>画布模块暂时未能加载</strong>
          <p style={{ maxWidth: 420, textAlign: 'center', color: '#9c9aa4', margin: 0, lineHeight: 1.65 }}>
            系统可能刚刚发布了新版本或网络出现短暂波动。你可以返回项目列表继续操作，或手动刷新页面加载最新版。
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button type="button" className="secondary" onClick={this.props.onBack}>
              <ArrowLeft size={15} />
              返回我的项目
            </button>
            <button type="button" className="primary" onClick={() => window.location.reload()}>
              <RefreshCw size={15} />
              刷新页面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
