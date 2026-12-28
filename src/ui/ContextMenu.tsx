// The app's one menu (T1.17, docs/architecture/menus.md): its place, focus, keys and closing. MenuFrame
// holds whatever it is given (the block menu, BlockMenu.tsx); ContextMenu holds a list of items (menu.ts).

import { useCallback, useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { MENU_WIDTH, placeMenu, type MenuAnchor, type MenuItem, type MenuOpening } from './menu';
import { undoCommand } from './undoKeys';

interface MenuFrameProps {
  label: string;
  anchor: MenuAnchor;
  /** Where it was opened: when that scrolls, the menu closes rather than point at the wrong place. A scroll elsewhere leaves it. */
  near: () => Element | null;
  /** `near()` is a button that opens and closes it: a press on it, or the focus going there, doesn't close it. */
  toggledThere?: boolean;
  /** Holds a search box instead of items, which gets the focus and has its own keys. */
  searching?: boolean;
  role?: 'menu' | 'dialog';
  width?: number;
  /** Closed without a choice: a click elsewhere, a scroll, the focus gone. The focus stays where the user put it. */
  onClose: () => void;
  /** Esc: closed, and the focus goes back. */
  onCancel: () => void;
  /** A key of its own; true if it took it. */
  onKey?: (key: string) => boolean;
  children: ReactNode;
}

export function MenuFrame({ label, anchor, near, toggledThere = false, searching = false, role = 'menu', width = MENU_WIDTH, onClose, onCancel, onKey, children }: MenuFrameProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const position = () => {
      const { left, top } = placeMenu(anchor, menu.offsetHeight, { width: window.innerWidth, height: window.innerHeight }, width);
      Object.assign(menu.style, { left: `${left}px`, top: `${top}px`, visibility: 'visible' });
    };
    // Shown now, before the paint: a hidden button can't take the focus, which then stayed in the
    // editor, so the menu's keys went to the text.
    position();
    (menu.querySelector<HTMLElement>(searching ? 'input' : 'button:not(:disabled)') ?? menu).focus();
    if (role === 'dialog') {
      const observer = new ResizeObserver(position);
      observer.observe(menu);
      return () => observer.disconnect();
    }
  }, [anchor, role, searching, width]);

  const inside = useCallback(
    (target: Node | null) => !!menuRef.current?.contains(target) || (toggledThere && !!near()?.contains(target)),
    [near, toggledThere],
  );

  useEffect(() => {
    // By its place, not by the event: one that was still on its way when the menu opened moves nothing.
    const places = new Map<Element, readonly [number, number]>();
    for (let element = near(); element; element = element.parentElement) places.set(element, [element.scrollLeft, element.scrollTop]);
    const onScroll = (event: Event) => {
      const scrolled = event.target instanceof Document ? event.target.documentElement : (event.target as Element);
      const place = places.get(scrolled);
      if (place && (place[0] !== scrolled.scrollLeft || place[1] !== scrolled.scrollTop)) onClose();
    };
    const onDown = (event: MouseEvent) => {
      if (!inside(event.target as Node)) onClose();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onClose);
    };
  }, [near, inside, onClose]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (searching) return; // the search box's own keys (Backspace edits the search)
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const focusAt = (i: number) => buttons[(i + buttons.length) % buttons.length]?.focus();
    const previous = index === -1 ? -1 : index - 1;
    switch (event.key) {
      case 'ArrowDown':
        focusAt(index + 1);
        break;
      case 'ArrowUp':
        focusAt(previous);
        break;
      case 'Home':
        focusAt(0);
        break;
      case 'End':
        focusAt(buttons.length - 1);
        break;
      case 'Tab':
        focusAt(event.shiftKey ? previous : index + 1);
        break;
      case 'Escape':
        onCancel();
        break;
      default:
        // Undo and redo do nothing here. Left alone, the browser's own would undo the field typed in last.
        if (!onKey?.(event.key) && !undoCommand(event.nativeEvent)) return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return createPortal(
    <div
      ref={menuRef}
      className="block-menu"
      role={role}
      aria-label={label}
      tabIndex={-1} // a click beside its items leaves the focus in it
      // Ctrl+Z here never undoes a change of the graph behind it (docs/architecture/undo.md).
      data-undo="menu"
      style={{ width, visibility: 'hidden' }}
      onKeyDown={onKeyDown}
      onMouseDown={searching ? (event) => { if (!(event.target instanceof HTMLInputElement)) event.preventDefault(); } : undefined}
      onContextMenu={(event) => event.preventDefault()} // never the system's menu over it
      // Focus gone elsewhere (a click outside, Alt+Tab): the menu must not stay open over a page
      // that takes keys again.
      onBlur={(event) => {
        if (!inside(event.relatedTarget as Node | null)) onClose();
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

interface ContextMenuProps<Action extends string> {
  label: string;
  opening: MenuOpening;
  near: () => Element | null;
  items: ReadonlyArray<MenuItem<Action>>;
  onPick: (action: Action) => void;
  onClose: () => void;
}

/**
 * The focus goes back to where it was before the chosen action runs, never after: an action that opens a
 * field (Rename, Move to folder…) takes it from there, and that field gives it back when it is done.
 */
export function ContextMenu<Action extends string>({ label, opening, near, items, onPick, onClose }: ContextMenuProps<Action>) {
  const backToOpener = () => {
    onClose();
    opening.opener?.focus({ preventScroll: true });
  };
  return (
    <MenuFrame label={label} anchor={opening.anchor} near={near} onClose={onClose} onCancel={backToOpener}>
      {items.map((item, index) => (
        <button
          key={index} // Pin becomes Unpin in place, so the focus stays on it
          type="button"
          role="menuitem"
          className={['block-menu-item', item.danger ? 'delete' : '', item.separated ? 'separated' : ''].join(' ').trim()}
          disabled={item.disabled}
          onClick={() => {
            backToOpener();
            onPick(item.action);
          }}
        >
          <span className="block-menu-title">{item.label}</span>
          {item.hint && <span className="block-menu-key">{item.hint}</span>}
        </button>
      ))}
    </MenuFrame>
  );
}
