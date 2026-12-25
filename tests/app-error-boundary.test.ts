import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SaveScheduler } from '../src/editor/saveScheduler';
import { AppErrorBoundary } from '../src/ui/AppErrorBoundary';

/** A boundary React doesn't run: its state changes at once. */
const crashable = () => {
  const boundary = new AppErrorBoundary({ children: null });
  boundary.setState = (change: unknown) => void Object.assign(boundary.state, change);
  return boundary;
};
const textOf = (boundary: AppErrorBoundary) => renderToStaticMarkup(createElement('div', null, boundary.render()));

describe('AppErrorBoundary', () => {
  it('renders children normally when no error has been thrown', () => {
    const html = renderToStaticMarkup(createElement(AppErrorBoundary, null, createElement('main', null, 'AxiomForge content')));
    expect(html).toContain('<main>AxiomForge content</main>');
    expect(html).not.toContain('role="alert"');
  });

  it('normalizes Error and non-Error values in getDerivedStateFromError', () => {
    const err = new Error('boom');
    expect(AppErrorBoundary.getDerivedStateFromError(err)).toEqual({ error: err });

    const fromString = AppErrorBoundary.getDerivedStateFromError('string failure');
    expect(fromString.error).toBeInstanceOf(Error);
    expect(fromString.error?.message).toBe('string failure');
  });

  it('renders an accessible fallback with the error message and Reload button when an error is held', () => {
    const boundary = new AppErrorBoundary({ children: createElement('div', null, 'hidden') });
    Object.assign(boundary.state, AppErrorBoundary.getDerivedStateFromError(new Error('Whiteboard crashed')));

    const fallback = boundary.render();
    const html = renderToStaticMarkup(createElement('div', null, fallback));
    expect(html).toContain('role="alert"');
    expect(html).toContain('AxiomForge ran into an error');
    expect(html).toContain('Whiteboard crashed');
    expect(html).toContain('>Reload<');
    expect(html).not.toContain('hidden');
  });

  it('falls back to a default message when the thrown error has an empty message', () => {
    const boundary = new AppErrorBoundary({ children: null });
    Object.assign(boundary.state, AppErrorBoundary.getDerivedStateFromError(new Error('   ')));

    const html = renderToStaticMarkup(createElement('div', null, boundary.render()));
    expect(html).toContain('An unexpected error occurred.');
  });

  it('invokes onReload when the fallback Reload button handler runs', () => {
    let reloads = 0;
    const boundary = new AppErrorBoundary({ children: null, onReload: () => reloads++ });
    Object.assign(boundary.state, AppErrorBoundary.getDerivedStateFromError(new Error('oops')));

    const fallback = boundary.render() as { props: { children: { props: { children: Array<{ type?: string; props?: { onClick?: () => void } } | null> } } } };
    const button = fallback.props.children.props.children.find((node) => node?.type === 'button');
    expect(button?.props?.onClick).toBeTypeOf('function');
    button?.props?.onClick?.();
    expect(reloads).toBe(1);
  });
});

describe('edits still unsaved when the app crashes', () => {
  const realWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    if (realWindow) Object.defineProperty(globalThis, 'window', realWindow);
    else delete (globalThis as { window?: unknown }).window;
  });

  /** Typed, then crashed. `save` is what the store does with it, `stage` what keeps it for the next start. */
  function crash(save: () => Promise<void>, stage: (value: string) => void) {
    const page = Object.assign(new EventTarget(), { document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) });
    Object.defineProperty(globalThis, 'window', { value: page, configurable: true });
    const log = spyOn(console, 'error').mockImplementation(() => {});
    let works = false;
    const scheduler = new SaveScheduler<string>({ snapshot: () => 'typed', task: () => (works ? Promise.resolve() : save()), stage, onError: () => {} });
    scheduler.schedule();
    const boundary = crashable();
    const error = new Error('crash');
    boundary.setState(AppErrorBoundary.getDerivedStateFromError(error));
    boundary.componentDidCatch(error, { componentStack: '' });
    cleanups.push(() => {
      boundary.componentWillUnmount();
      works = true;
      void scheduler.flush().catch(() => {}); // leaves nothing unsaved for the next test
      log.mockRestore();
    });
    return { boundary, page };
  }

  it('stages a save that has not finished, again on Reload, and says it is still saving', async () => {
    const staged: string[] = [];
    let finish = () => {};
    const { boundary, page } = crash(() => new Promise((resolve) => (finish = resolve)), (value) => void staged.push(value));
    expect(staged).toEqual(['typed']);
    await Bun.sleep(5);
    expect(textOf(boundary)).toContain('Saving your latest edits');
    page.dispatchEvent(new Event('beforeunload'));
    expect(staged).toEqual(['typed', 'typed']);
    finish();
    await Bun.sleep(5);
    expect(textOf(boundary)).toContain('latest edits are kept');
  });

  it('keeps an edit whose save fails, and stops listening once it is gone', async () => {
    const staged: string[] = [];
    const { boundary, page } = crash(() => Promise.reject(new Error('disk full')), (value) => void staged.push(value));
    await Bun.sleep(5);
    expect(textOf(boundary)).toContain('latest edits are kept');
    const before = staged.length;
    page.dispatchEvent(new Event('beforeunload'));
    expect(staged.length).toBe(before + 1);
    boundary.componentWillUnmount();
    page.dispatchEvent(new Event('beforeunload'));
    expect(staged.length).toBe(before + 1);
  });

  it('never says an edit is kept that could be neither saved nor staged', async () => {
    const fail = () => {
      throw new Error('storage full');
    };
    const { boundary } = crash(() => Promise.reject(new Error('disk full')), fail);
    await Bun.sleep(5);
    expect(textOf(boundary)).toContain('could not be saved');
    expect(textOf(boundary)).not.toContain('are kept');
  });
});
