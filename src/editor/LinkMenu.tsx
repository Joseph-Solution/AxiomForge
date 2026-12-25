// The right-click menu of a `[[ ]]` chip (docs/architecture/menus.md), in the note and in the Inspector's
// small editor. It holds the chip's element, not its ids or its place: a save gives a pasted chip a new
// link, and an edit elsewhere moves it. If the chip goes, the menu closes.

import { useCallback, useEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { NodeSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/react';
import { RELATION_LINK_NODE } from '../core/tiptap';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, type MenuOpening } from '../ui/menu';
import { inLongerSelection, linkMenu, removeChip, type LinkAction } from './chipMenu';
import { dispatchOwnStep } from './ownStep';
import { OPEN_LINK_EVENT, chipLink } from './relationLinkExt';

const CHIP = '.relation-chip';

/** Where the chip drawn as `element` is in the document now; null once it is gone. */
function chipPos(view: EditorView, element: Element): number | null {
  let found: number | null = null;
  view.state.doc.descendants((node, pos) => {
    if (found === null && node.type.name === RELATION_LINK_NODE && view.nodeDOM(pos)?.contains(element)) found = pos;
    return found === null;
  });
  return found;
}

/** The chip a `contextmenu` event is about: the one clicked, or, from the keys, the one selected. */
function chipOf(view: EditorView, event: MouseEvent): Element | null {
  if (event.button !== -1) return (event.target as Element).closest(CHIP);
  const { selection } = view.state;
  if (!(selection instanceof NodeSelection) || !view.dom.contains(event.target as Node)) return null;
  const dom = view.nodeDOM(selection.from);
  return dom instanceof Element ? (dom.matches(CHIP) ? dom : dom.querySelector(CHIP)) : null;
}

export function LinkMenu({ editor, shellRef }: { editor: Editor | null; shellRef: RefObject<HTMLDivElement | null> }) {
  const [menu, setMenu] = useState<{ chip: Element; opening: MenuOpening } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const near = useCallback(() => shellRef.current, [shellRef]);

  useEffect(() => {
    const shell = shellRef.current;
    if (!editor || !shell) return;
    // The browser would move the cursor to the chip, and drop the selection it is not in.
    const onDown = (event: MouseEvent) => {
      if (event.button === 2 && (event.target as Element).closest(CHIP)) event.preventDefault();
    };
    const onContextMenu = (event: MouseEvent) => {
      if (editor.isDestroyed) return;
      const chip = chipOf(editor.view, event);
      const pos = chip && chipPos(editor.view, chip);
      if (!chip || pos === null) return;
      if (editor.view.hasFocus() && inLongerSelection(editor.state, pos)) return; // the system's menu, which can copy it
      event.preventDefault();
      setMenu({ chip, opening: openingOf(event, chip) });
    };
    shell.addEventListener('mousedown', onDown);
    shell.addEventListener('contextmenu', onContextMenu);
    return () => {
      shell.removeEventListener('mousedown', onDown);
      shell.removeEventListener('contextmenu', onContextMenu);
      closeMenu();
    };
  }, [editor, shellRef, closeMenu]);

  const chip = menu?.chip;
  useEffect(() => {
    if (!editor || !chip) return;
    const onTransaction = () => {
      if (chipPos(editor.view, chip) === null) closeMenu();
    };
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor, chip, closeMenu]);

  if (!editor || !menu) return null;

  const onPick = (action: LinkAction) => {
    const pos = editor.isDestroyed ? null : chipPos(editor.view, menu.chip);
    if (pos === null) return;
    if (action !== 'remove') {
      const detail = chipLink(editor.state.doc.nodeAt(pos)!, action === 'open');
      menu.chip.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT, { bubbles: true, detail }));
      return;
    }
    const tr = editor.isEditable ? removeChip(editor.state, pos) : null;
    if (tr) dispatchOwnStep(editor.view, tr);
    editor.view.focus(); // so Ctrl+Z is this note's, and brings it back
  };

  return (
    <>
      {createPortal(
        // A frame per line, for a link that wraps.
        [...menu.chip.getClientRects()].map(({ left, top, width, height }, i) => (
          <div key={i} className="menu-outline" style={{ left: left - 2, top: top - 2, width: width + 4, height: height + 4 }} />
        )),
        document.body,
      )}
      <ContextMenu
        label={`Menu of the link ${menu.chip.textContent}`}
        opening={menu.opening}
        near={near}
        items={linkMenu({ missing: menu.chip.hasAttribute('data-target-missing'), editable: editor.isEditable })}
        onPick={onPick}
        onClose={closeMenu}
      />
    </>
  );
}
