// Suspense + error boundary for lazily loaded views (Whiteboard, EntityPane, EntityEditor).

import { Component, Suspense, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  compact: boolean;
  onError?: (error: unknown) => void;
  /** Recreates the React.lazy wrapper so Retry / remounts don't hit a cached chunk rejection. */
  onRetry?: () => void;
  children: ReactNode;
}

class ChunkErrorBoundary extends Component<ErrorBoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError?.(error);
  }

  override componentWillUnmount(): void {
    // Switching views/notes after a chunk failure should drop the cached rejected lazy wrapper too.
    if (this.state.failed) this.props.onRetry?.();
  }

  private retry = () => {
    this.props.onRetry?.();
    this.setState({ failed: false });
  };

  override render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.compact) {
      return (
        <div className="muted small">
          Could not load editor.{' '}
          <button className="link-button small" onClick={this.retry}>
            Retry
          </button>
        </div>
      );
    }
    return (
      <section className="pane editor-pane empty-state">
        <p className="muted">Could not load this view.</p>
        <button onClick={this.retry}>Retry</button>
      </section>
    );
  }
}

interface LazyBoundaryProps {
  fallback: ReactNode;
  compact?: boolean;
  onError?: (error: unknown) => void;
  onRetry?: () => void;
  children: ReactNode;
}

export function LazyBoundary({ fallback, compact = false, onError, onRetry, children }: LazyBoundaryProps) {
  return (
    <ChunkErrorBoundary compact={compact} onError={onError} onRetry={onRetry}>
      <Suspense fallback={fallback}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}
