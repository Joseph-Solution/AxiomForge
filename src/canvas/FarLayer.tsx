// The canvas a large board is painted on when zoomed far out (farBoard.ts, docs/architecture/canvas.md#zoomed-far-out).
// It takes no input: the board under it does, and what is pointed at is an element over it (Whiteboard.tsx).

import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Viewport } from '../ui/viewState';
import { paintBoard, type FarColours } from './farBoard';
import type { DrawnBoard } from './visibleBoard';

interface FarLayerProps {
  drawn: DrawnBoard;
  viewport: Viewport;
  size: { width: number; height: number };
  selectedId: string | null;
  focusId: string | null;
  /** The page can't paint: the board goes back to elements. */
  onUnavailable: () => void;
}

function readColours(element: Element): FarColours {
  const style = getComputedStyle(element);
  const token = (name: string) => style.getPropertyValue(name).trim();
  return { surface: token('--surface'), line: token('--text-muted'), text: token('--text'), relation: token('--relation'), accent: token('--accent'), font: style.fontFamily };
}

export const FarLayer = memo(function FarLayer({ drawn, viewport, size, selectedId, focusId, onUnavailable }: FarLayerProps) {
  const ref = useRef<HTMLCanvasElement>(null);
  /** Raised when the same board must be painted again: another theme, another screen, or a canvas that lost its contents. */
  const [look, setLook] = useState(0);
  const colours = useRef<{ look: number; read: FarColours } | null>(null);

  useEffect(() => {
    const canvas = ref.current!;
    const again = () => setLook((n) => n + 1);
    const queries = [matchMedia('(prefers-color-scheme: dark)'), matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)];
    for (const query of queries) query.addEventListener('change', again);
    canvas.addEventListener('contextrestored', again);
    return () => {
      for (const query of queries) query.removeEventListener('change', again);
      canvas.removeEventListener('contextrestored', again);
    };
  }, [look]);

  // Before the page is shown, so the painting and the elements over it never come apart by a frame.
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const ctx = canvas.getContext('2d');
    if (!ctx) return onUnavailable();
    const ratio = window.devicePixelRatio;
    const [width, height] = [Math.round(size.width * ratio), Math.round(size.height * ratio)];
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    if (colours.current?.look !== look) colours.current = { look, read: readColours(canvas) };
    paintBoard(ctx, drawn, viewport, size, ratio, colours.current.read, (id) => id === selectedId || id === focusId);
  }, [drawn, viewport, size, selectedId, focusId, look, onUnavailable]);

  return <canvas ref={ref} className="canvas-far" style={{ width: size.width, height: size.height }} role="img" aria-label="The whiteboard, zoomed far out" />;
});
