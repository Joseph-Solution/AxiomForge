// What the app's menus share (T1.17, docs/architecture/menus.md): what an item is, where a menu opens
// and where it fits. Drawn by ContextMenu.tsx.

export interface MenuItem<Action extends string = string> {
  action: Action;
  label: string;
  /** The key that does the same without the menu. */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** A line above it. */
  separated?: boolean;
}

/** What a menu opens at, in viewport pixels: the pointer (top = bottom), or an element's edges. */
export interface MenuAnchor {
  left: number;
  top: number;
  bottom: number;
}

export interface MenuOpening {
  anchor: MenuAnchor;
  /** What had the focus: it gets it back. */
  opener: HTMLElement | null;
}

export const MENU_WIDTH = 240;
/** To the window's edges. */
export const MENU_MARGIN = 8;
/** Between the anchor and the menu, so the pointer is never on an item it didn't go to. */
const GAP = 4;

/** Below the anchor, or above it when there is no room below; always inside the window, wherever the anchor is (a focused row scrolled out of view). */
export function placeMenu(anchor: MenuAnchor, height: number, window: { width: number; height: number }, width = MENU_WIDTH): { left: number; top: number } {
  const inside = (place: number, size: number, room: number) => Math.max(MENU_MARGIN, Math.min(place, room - size - MENU_MARGIN));
  const below = anchor.bottom + GAP;
  const top = below + height + MENU_MARGIN <= window.height ? below : anchor.top - GAP - height;
  return { left: inside(anchor.left, width, window.width), top: inside(top, height, window.height) };
}

/**
 * Where a `contextmenu` event opens a menu. The mouse, the Menu key and Shift+F10 all send it; from the
 * keys it goes to what has the focus, whatever is drawn over that, its button is -1 and its place is the middle of what has the focus, so the menu opens at that
 * element's edge instead, where it doesn't cover it. `beside`: what it opens at then, if not all of that
 * element (a link selected in a note).
 */
export function openingOf({ button, clientX, clientY }: Pick<MouseEvent, 'button' | 'clientX' | 'clientY'>, beside?: Element): MenuOpening {
  const focused = document.activeElement;
  const opener = focused instanceof HTMLElement && focused !== document.body ? focused : null;
  const edge = beside ?? opener;
  if (button === -1 && edge) {
    const { left, top, bottom } = edge.getBoundingClientRect();
    return { anchor: { left, top, bottom }, opener };
  }
  return { anchor: { left: clientX, top: clientY, bottom: clientY }, opener };
}

/**
 * The pointer is on text the user has selected: the system's menu, which can copy it, stays. By its place, not
 * by the element: the pane around a selection holds it too.
 */
export function overSelectedText({ clientX, clientY }: Pick<MouseEvent, 'clientX' | 'clientY'>): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return false;
  return [...selection.getRangeAt(0).getClientRects()].some((r) => clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom);
}
