// The whiteboard's pan and zoom: drag the background or scroll to pan, Ctrl/⌘+scroll to zoom. Kept
// per board with the database (T1.8, src/ui/viewState.ts).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type RefObject, type SetStateAction } from 'react';
import { graphStore } from '../store';
import { useLatest } from '../ui/useLatest';
import { viewSettings } from '../ui/viewSettings';
import { DEFAULT_VIEWPORT, clampZoom, parseViewport, readSetting, viewportKey, type Viewport } from '../ui/viewState';
import type { BoardNode, Point } from './board';
import { defaultWhiteboardId } from './boardData';
import { waitingFit } from './waitingFit';

/**
 * Each board's pan and zoom as last shown in this session, across editor ↔ whiteboard toggles. The
 * stored copy (viewSettings) is read only when a board first opens after a start.
 */
const sessionViewports = new Map<string, Viewport>();
const sameViewport = (a: Viewport, b: Viewport) => a.x === b.x && a.y === b.y && a.k === b.k;

/** The same world point stays at (px, py) as the zoom changes. */
const zoomAround = (v: Viewport, zoom: number, px: number, py: number): Viewport => {
  const k = clampZoom(zoom);
  return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
};

/** The default whiteboard's id, once its pan and zoom are known, and everything that changes them. `ref`: the element the board is seen through. */
export function useBoardViewport(ref: RefObject<HTMLDivElement | null>, onError: (error: unknown) => void) {
  const [viewId, setViewId] = useState<string | null>(null);
  const [viewport, setViewport] = useState<Viewport>(DEFAULT_VIEWPORT);
  /** The element's size; null until it is measured, before the first paint. */
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  /** The viewport the database holds for this board, as far as this view knows. */
  const kept = useRef<Viewport | null>(null);
  const pan = useRef<{ pointerId: number; startX: number; startY: number; origin: Viewport } | null>(null);
  const latest = useLatest(viewport);
  const [waiting] = useState(() => waitingFit<readonly BoardNode[]>());

  // The board, once its pan and zoom are known: it is never drawn at the default, then moved.
  useEffect(() => {
    let live = true;
    (async () => {
      const id = await defaultWhiteboardId(graphStore);
      const shown = sessionViewports.get(id) ?? (await readSetting(graphStore, viewportKey(id), parseViewport, DEFAULT_VIEWPORT));
      if (!live) return;
      kept.current = sessionViewports.get(id) ?? shown;
      setViewport(shown);
      setViewId(id);
    })().catch(onError);
    return () => {
      live = false;
    };
  }, [onError]);

  // Keep a pan or zoom: for the session at once, and with the database once it stops changing.
  useEffect(() => {
    if (!viewId) return;
    sessionViewports.set(viewId, viewport);
    if (kept.current && sameViewport(kept.current, viewport)) return;
    kept.current = viewport;
    viewSettings.set(viewportKey(viewId), { ...viewport });
  }, [viewId, viewport]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () =>
      setSize((known) => (known?.width === el.clientWidth && known.height === el.clientHeight ? known : { width: el.clientWidth, height: el.clientHeight }));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  /** A pan, a zoom or Show: it wins over a Fit still waiting for the cards. */
  const move = useCallback((next: SetStateAction<Viewport>) => {
    waiting.cancel();
    setViewport(next);
  }, [waiting]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        const rect = el.getBoundingClientRect();
        move((v) => zoomAround(v, v.k * Math.exp(-event.deltaY * 0.002), event.clientX - rect.left, event.clientY - rect.top));
      } else {
        const dx = event.shiftKey ? event.deltaY : event.deltaX;
        const dy = event.shiftKey ? 0 : event.deltaY;
        move((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ref, move]);

  const toWorld = useCallback(
    (clientX: number, clientY: number): Point => {
      const rect = ref.current!.getBoundingClientRect();
      const { x, y, k } = latest.current;
      return { x: (clientX - rect.left - x) / k, y: (clientY - rect.top - y) / k };
    },
    [ref, latest],
  );

  const center = useCallback((): Point => {
    const rect = ref.current!.getBoundingClientRect();
    return toWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, [ref, toWorld]);

  /** What is in the middle of the view stays there. */
  const zoomTo = (zoom: (now: number) => number) => {
    const { width, height } = ref.current!.getBoundingClientRect();
    move((v) => zoomAround(v, zoom(v.k), width / 2, height / 2));
  };
  const zoomBy = (factor: number) => zoomTo((k) => k * factor);
  const resetZoom = () => zoomTo(() => 1);

  /** This world point in the middle, at the same zoom. */
  const centerOn = (point: Point) => {
    const { width, height } = ref.current!.getBoundingClientRect();
    move((v) => ({ ...v, x: width / 2 - point.x * v.k, y: height / 2 - point.y * v.k }));
  };

  /** Frame every node. */
  const frame = (nodes: readonly BoardNode[]) => {
    if (nodes.length === 0) return setViewport(DEFAULT_VIEWPORT);
    const rect = ref.current!.getBoundingClientRect();
    // Not Math.min(...nodes): a call takes only so many arguments.
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const { x, y, w, h } of nodes) {
      [minX, minY] = [Math.min(minX, x), Math.min(minY, y)];
      [maxX, maxY] = [Math.max(maxX, x + w), Math.max(maxY, y + h)];
    }
    const pad = 64;
    const k = clampZoom(Math.min(1, (rect.width - pad * 2) / (maxX - minX), (rect.height - pad * 2) / (maxY - minY)));
    setViewport({ k, x: rect.width / 2 - ((minX + maxX) / 2) * k, y: rect.height / 2 - ((minY + maxY) / 2) * k });
  };
  const fit = (nodes: readonly BoardNode[] | undefined) => waiting.press(nodes, frame);
  const cardsArrived = (nodes: readonly BoardNode[]) => waiting.arrived(nodes, frame);

  const panHandlers = {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.button !== 1) return;
      if ((event.target as HTMLElement).closest('.board-node, .edge-label, .loop-label')) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      pan.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, origin: viewport };
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      const p = pan.current;
      if (!p || p.pointerId !== event.pointerId) return;
      move({ ...p.origin, x: p.origin.x + event.clientX - p.startX, y: p.origin.y + event.clientY - p.startY });
    },
    onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
      if (pan.current?.pointerId === event.pointerId) pan.current = null;
    },
    onPointerCancel: (event: PointerEvent<HTMLDivElement>) => {
      if (pan.current?.pointerId === event.pointerId) pan.current = null;
    },
  };

  return { viewId, viewport, size, toWorld, center, centerOn, zoomBy, resetZoom, fit, cardsArrived, panHandlers };
}
