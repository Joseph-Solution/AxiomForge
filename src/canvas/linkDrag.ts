// The pure parts of dragging a card's link handle (docs/architecture/canvas.md#the-link-handle).

import type { BoardNode, Point } from './board';

/** A press becomes a drag once the pointer has gone this far on the screen. */
export const isDrag = (dx: number, dy: number): boolean => Math.hypot(dx, dy) >= 4;

/** Where the line begins: the middle of the card's bottom edge, where its handle is. */
export const linkStart = ({ x, y, w, h }: Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>): Point => ({ x: x + w / 2, y: y + h });

/**
 * The note card that letting go at `at` (on the board) would link `sourceId` to: the topmost node there, as drawn
 * (the last in the board's order), if it is another note's card. Null for anything else.
 */
export function linkTarget<T extends Pick<BoardNode, 'id' | 'shape' | 'x' | 'y' | 'w' | 'h'>>(nodes: Iterable<T>, sourceId: string, { x, y }: Point): T | null {
  let top: T | null = null;
  for (const n of nodes) if (x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h) top = n;
  return top && top.shape === 'card' && top.id !== sourceId ? top : null;
}
