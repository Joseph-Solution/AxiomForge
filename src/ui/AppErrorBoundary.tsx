// Top-level React error boundary: keeps an uncaught render error from leaving a blank window.
// It replaces App, and App's page-exit and window-close listeners go with it, so it installs its own:
// what was typed just before the crash is still saved, or kept for the next start.
// See docs/architecture/desktop-shell.md (Uncaught render error).

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { guardUnsavedEdits } from '../app/unsavedGuard';
import { settleBeforeClose } from '../editor/saveScheduler';

interface AppErrorBoundaryProps {
  children: ReactNode;
  onReload?: () => void;
}

/** What was typed before the crash: being saved; saved, or kept for the next start; or neither worked. */
type LatestEdits = 'saving' | 'kept' | 'at risk';

const EDITS_TEXT: Record<LatestEdits, string> = {
  saving: 'Your saved notes are intact. Saving your latest edits…',
  kept: 'Your notes and latest edits are kept. Reload to continue.',
  'at risk': 'Your saved notes are intact, but your latest edits could not be saved. Reload tries once more to keep them.',
};

interface AppErrorBoundaryState {
  error: Error | null;
  edits: LatestEdits;
  /** Why the window stayed open when it was closed. */
  notice: string | null;
}

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  state: AppErrorBoundaryState = { error: null, edits: 'saving', notice: null };
  private stopGuard: (() => void) | null = null;

  static getDerivedStateFromError(error: unknown): Pick<AppErrorBoundaryState, 'error'> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[AxiomForge] uncaught render error', error, info.componentStack);
    this.stopGuard ??= guardUnsavedEdits((e) => this.setState({ notice: e instanceof Error ? e.message : String(e) }));
    void settleBeforeClose().then((kept) => this.setState({ edits: kept ? 'kept' : 'at risk' }));
  }

  componentWillUnmount(): void {
    this.stopGuard?.();
    this.stopGuard = null;
  }

  private handleReload = (): void => {
    if (this.props.onReload) this.props.onReload();
    else window.location.reload();
  };

  render(): ReactNode {
    const { error, edits, notice } = this.state;
    if (!error) return this.props.children;
    const message = error.message.trim() || 'An unexpected error occurred.';
    return (
      <div
        role="alert"
        style={{
          minHeight: '100vh',
          display: 'grid',
          placeItems: 'center',
          padding: '24px',
          background: 'var(--bg)',
          color: 'var(--text)',
          fontFamily: 'var(--font-sans)',
        }}
      >
        <section
          style={{
            maxWidth: '480px',
            width: '100%',
            padding: '24px',
            background: 'var(--surface)',
            border: '1px solid var(--border)',
            borderRadius: 'var(--radius)',
          }}
        >
          <h1 style={{ margin: '0 0 8px', fontSize: '1.15rem' }}>AxiomForge ran into an error</h1>
          <p style={{ margin: '0 0 12px', color: 'var(--text-muted)' }}>{EDITS_TEXT[edits]}</p>
          {notice && <p style={{ margin: '0 0 12px', color: 'var(--danger)' }}>{notice}</p>}
          <p
            style={{
              margin: '0 0 16px',
              padding: '10px 12px',
              background: 'var(--surface-muted)',
              borderRadius: 'var(--radius)',
              fontFamily: 'var(--font-mono)',
              fontSize: '0.85rem',
              overflowWrap: 'anywhere',
            }}
          >
            {message}
          </p>
          <button type="button" onClick={this.handleReload}>
            Reload
          </button>
        </section>
      </div>
    );
  }
}
