// Which rows of a long list are drawn (decision #73). Pure: no React, no DOM.

/** Height of one list row in px. Set on the rows themselves, so it is always what they measure. */
export const ROW_HEIGHT = 38;

/**
 * Rows drawn beyond each edge, so scrolling shows no gap; and on each side of the focused row, wherever
 * it is, so Tab and Shift+Tab always have the next row to move to, even many presses ahead of the
 * scrolling (I-20).
 */
export const OVERSCAN = 8;

export interface ListViewport {
  /** Index of the row at the top edge. May be past the end just after the list got shorter. */
  top: number;
  /** In px. */
  height: number;
}

/**
 * Indexes of the rows to draw, ascending: those in view, and `pinned` (the row with focus, or -1) with
 * the rows around it.
 */
export function visibleRows(count: number, { top, height }: ListViewport, pinned: number): number[] {
  const inView = Math.ceil(height / ROW_HEIGHT) + 1; // one is cut off at each edge
  const first = Math.max(0, Math.min(top, count - inView) - OVERSCAN);
  const last = Math.min(count, Math.max(0, Math.min(top, count - inView)) + inView + OVERSCAN);
  const rows = new Set(Array.from({ length: last - first }, (_, i) => first + i));
  if (pinned >= 0 && pinned < count) {
    for (let row = Math.max(0, pinned - OVERSCAN); row <= Math.min(count - 1, pinned + OVERSCAN); row++) rows.add(row);
  }
  return [...rows].sort((a, b) => a - b);
}
