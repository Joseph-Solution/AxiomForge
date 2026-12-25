// View settings kept with the database (T1.8): which view the center pane shows, and each
// whiteboard's pan and zoom. Read and written only through IGraphStore.getUiState / setUiState;
// see docs/architecture/store-api.md#ui-state and decision #95.

import type { IGraphStore, JsonValue } from '../store/interface';

/** What the center pane shows. */
export type CenterView = 'editor' | 'whiteboard';

/** A whiteboard's pan (screen pixels) and zoom. */
export interface Viewport {
  x: number;
  y: number;
  k: number;
}

export const CENTER_VIEW_KEY = 'centerView';
export const viewportKey = (viewId: string) => `viewport:${viewId}`;

export const DEFAULT_CENTER_VIEW: CenterView = 'editor';
export const DEFAULT_VIEWPORT: Viewport = { x: 48, y: 48, k: 1 };
/** Low enough for **Fit** to show a board of 10,000 cards whole (docs/architecture/canvas.md#zoomed-far-out). */
export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 2;
export const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k));

/** A pan further than this is no place anyone scrolled to: a broken value. */
const MAX_PAN = 1e7;

/** A stored center view, or null if it isn't one (unset, or written by another version). */
export function parseCenterView(value: JsonValue | null): CenterView | null {
  return value === 'editor' || value === 'whiteboard' ? value : null;
}

/** A stored viewport, its zoom brought into range; null if it isn't one. */
export function parseViewport(value: JsonValue | null): Viewport | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { x, y, k } = value;
  const pan = (n: JsonValue | undefined): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= MAX_PAN;
  if (!pan(x) || !pan(y) || typeof k !== 'number' || !Number.isFinite(k) || k <= 0) return null;
  return { x, y, k: clampZoom(k) };
}

/** A setting read at start: the stored one if it can be read and makes sense, else the default. */
export async function readSetting<T>(
  store: Pick<IGraphStore, 'getUiState'>,
  key: string,
  parse: (value: JsonValue | null) => T | null,
  fallback: T,
): Promise<T> {
  try {
    return parse(await store.getUiState(key)) ?? fallback;
  } catch (error) {
    // A view setting is never worth keeping the app from starting.
    console.warn('[AxiomForge] could not read a view setting; using the default', key, error);
    return fallback;
  }
}

/**
 * Writes view settings a short while after they stop changing, so a pan or a zoom is one write, not
 * one per frame. The newest value of each key wins. A failed write is logged, never shown: the
 * setting is only lost, and the next change writes it again.
 */
export class SettingsWriter {
  private readonly store: Pick<IGraphStore, 'setUiState'>;
  private readonly delayMs: number;
  private readonly pending = new Map<string, JsonValue>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(store: Pick<IGraphStore, 'setUiState'>, delayMs = 300) {
    this.store = store;
    this.delayMs = delayMs;
  }

  set(key: string, value: JsonValue): void {
    this.pending.set(key, value);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.delayMs);
  }

  /** Write every pending setting now. Resolves once they have landed (or failed). */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const writes = [...this.pending].map(([key, value]) =>
      this.store.setUiState(key, value).catch((error: unknown) => console.warn('[AxiomForge] could not keep a view setting', key, error)),
    );
    this.pending.clear();
    await Promise.all(writes);
  }

  /**
   * When the page is about to go away (refresh, close, hidden tab), start writing what is pending.
   * The page won't wait for it: the store finishes a write that was cut off at the next start.
   * Returns a function that removes the listeners.
   */
  flushOnPageExit(target: Window = window): () => void {
    const flush = () => void this.flush();
    const onVisibility = () => target.document.visibilityState === 'hidden' && flush();
    target.addEventListener('beforeunload', flush);
    target.addEventListener('pagehide', flush);
    target.document.addEventListener('visibilitychange', onVisibility);
    return () => {
      target.removeEventListener('beforeunload', flush);
      target.removeEventListener('pagehide', flush);
      target.document.removeEventListener('visibilitychange', onVisibility);
    };
  }
}
