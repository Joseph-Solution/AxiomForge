// The pure parts of dragging a card's link handle (docs/architecture/canvas.md#the-link-handle).

import type { BoardNode, Point } from './board';

/** A press becomes a drag once the pointer has gone this far on the screen. */
export const isDrag = (dx: number, dy: number): boolean => Math.hypot(dx, dy) >= 4;

/** Where the line begins: the middle of the card's bottom edge, where its handle is. */
export const linkStart = ({ x, y, w, h }: Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>): Point => ({ x: x + w / 2, y: y + h });
