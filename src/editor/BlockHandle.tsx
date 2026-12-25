// Notion-style block handle: hover a block to show "+" (insert below) and "⋮⋮" (drag to move,
// click to select it and open the block menu, BlockMenu.tsx; a right-click opens it and selects nothing). Dragging uses ProseMirror's native drop with `move: true`, so a moved block
// keeps its blockId (see blockIdExt.ts). The drag also names the block (BLOCK_DRAG_TYPE), so a row
// of the list can take it to another note. On one of several selected blocks, the click and the drag act
// on all of them; Shift+click selects up to a block (docs/architecture/editor.md#several-blocks).

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { Transaction } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { NodeSelection } from '@tiptap/pm/state';
import { BLOCK_ID_ATTR } from './blockIdExt';
import { endBlockDrag, findBlockAt, insertBlockBelow, startBlockDrag } from './blockHandleUtils';
import { BlockMenu, type BlockMenuTarget, type MoveTargets } from './BlockMenu';
import { BLOCK_DRAG_TYPE, type BlockDragData } from './blockMove';
import { countBlocks, idsOf, selectTo } from './blockRange';
import { selectionOf } from './blockRangeActions';
import { blocksAt, canFold, foldKey, foldState, isFolded, setFolded } from './foldExt';

interface HandlePosition {
  pos: number;
  top: number;
  left: number;
  /** The block has something to fold: the handle shows its arrow. */
  foldable: boolean;
}

const HANDLE_WIDTH = 44;
const FOLD_WIDTH = 20;

interface BlockHandleProps {
  editor: Editor | null;
  shellRef: RefObject<HTMLDivElement | null>;
  /** The note being edited, and how its blocks move to another (BlockEditor). */
  moveTargets: MoveTargets;
}

export function BlockHandle({ editor, shellRef, moveTargets }: BlockHandleProps) {
  const [hover, setHover] = useState<HandlePosition | null>(null);
  const hoverRef = useRef<HandlePosition | null>(null);
  const draggingRef = useRef(false);
  const [menu, setMenu] = useState<BlockMenuTarget | null>(null);
  const [, setFoldTick] = useState(0);
  const menuOpenRef = useRef(false); // read by the listeners below: the handle stays put while it is open
  useEffect(() => {
    menuOpenRef.current = menu !== null;
  }, [menu]);
  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    const shell = shellRef.current;
    if (!editor || !shell) return;

    const show = (next: HandlePosition | null) => {
      const prev = hoverRef.current;
      if (prev?.pos === next?.pos && prev?.top === next?.top && prev?.left === next?.left && prev?.foldable === next?.foldable) return;
      hoverRef.current = next;
      setHover(next);
    };

    const onMove = (event: MouseEvent) => {
      if (draggingRef.current || menuOpenRef.current || editor.isDestroyed || !editor.isEditable) return;
      // A button is down: the grip was grabbed, and the drag starts only after the pointer has moved. A quick
      // movement reaches another line by then, which would be dragged instead.
      if (event.buttons !== 0) return;
      if ((event.target as HTMLElement).closest('.block-handle')) return; // keep it steady while using it
      const { view } = editor;
      const hit = findBlockAt(view.state.doc, event.clientY, (pos) => {
        const dom = view.nodeDOM(pos);
        return dom instanceof HTMLElement ? dom.getBoundingClientRect() : null;
      });
      if (!hit) return; // between blocks: keep the current handle
      const dom = view.nodeDOM(hit.pos) as HTMLElement;
      const rect = dom.getBoundingClientRect();
      const shellRect = shell.getBoundingClientRect();
      const lineHeight = parseFloat(getComputedStyle(dom).lineHeight) || 24;
      const foldable = canFold(view.state, hit.pos);
      show({
        pos: hit.pos,
        top: rect.top - shellRect.top + Math.max(0, (Math.min(lineHeight, rect.height) - 24) / 2),
        left: rect.left - shellRect.left - HANDLE_WIDTH - (foldable ? FOLD_WIDTH : 0),
        foldable,
      });
    };
    const onLeave = () => {
      if (!draggingRef.current && !menuOpenRef.current) show(null);
    };
    const onEdit = () => show(null); // hide while typing, like Notion
    // A drop ends the drag here, before it edits the note. The edit hides the handle, so the grip is
    // gone by the time the browser sends it dragend (a later task) and would never hear it: the
    // handle stayed switched off until the note was reopened (docs/architecture/editor.md#block-handle).
    // A drag that ends without a drop (Esc, outside the window) edits nothing; its grip gets dragend.
    const onDrop = () => {
      draggingRef.current = false;
    };

    shell.addEventListener('mousemove', onMove);
    shell.addEventListener('mouseleave', onLeave);
    window.addEventListener('drop', onDrop, true);
    editor.on('update', onEdit);
    return () => {
      shell.removeEventListener('mousemove', onMove);
      shell.removeEventListener('mouseleave', onLeave);
      window.removeEventListener('drop', onDrop, true);
      editor.off('update', onEdit);
    };
  }, [editor, shellRef]);

  // The editor changed (another note): a menu for the old one has nothing to act on.
  useEffect(() => closeMenu, [editor, closeMenu]);

  // A fold from the keys or the "…" turns the arrow too: a fold is not an edit, so 'update' misses it.
  useEffect(() => {
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.getMeta(foldKey)) setFoldTick((n) => n + 1);
    };
    if (!editor) return;
    editor.on('transaction', onTransaction);
    return () => {
      editor.off('transaction', onTransaction);
    };
  }, [editor]);

  const menuView = editor && menu ? <BlockMenu editor={editor} target={menu} onClose={closeMenu} moveTargets={moveTargets} /> : null;
  if (!editor || !hover) return menuView;

  const currentBlock = () => {
    const pos = hoverRef.current?.pos;
    if (pos == null || editor.isDestroyed) return null;
    const node = editor.state.doc.nodeAt(pos);
    return node ? { pos, node } : null;
  };

  const onInsert = () => {
    const block = currentBlock();
    if (!block) return;
    const tr = insertBlockBelow(editor.state, block.pos);
    if (tr) editor.view.dispatch(tr);
    editor.view.focus();
  };

  const onSelect = (event: React.MouseEvent<HTMLButtonElement>) => {
    const block = currentBlock();
    if (!block) return;
    if (event.shiftKey) {
      const selection = selectTo(editor.state, block.pos, foldState(editor.state)?.folds ?? []);
      if (selection) editor.view.dispatch(editor.state.tr.setSelection(selection));
      editor.view.focus();
      return;
    }
    const { several } = blocksAt(editor.state, block.pos);
    const { doc } = editor.state;
    editor.view.dispatch(editor.state.tr.setSelection(several ? selectionOf(doc, several) : NodeSelection.create(doc, block.pos)));
    editor.view.focus();
    openMenu(event.currentTarget);
  };

  /** The menu for the block at the handle, or for the several selected ones it is among. */
  const openMenu = (grip: Element, outlined = false) => {
    const block = currentBlock();
    if (!block) return;
    const { several } = blocksAt(editor.state, block.pos);
    const blockIds = several ? idsOf(editor.state.doc, several) : [blockIdOf(block) ?? ''];
    if (!blockIds.every(Boolean)) return;
    const { left, top, bottom } = grip.getBoundingClientRect();
    setMenu({ blockIds, anchor: { left, top, bottom }, outlined });
  };

  /** A right-click only asks: the selection stays as it is (docs/architecture/menus.md). */
  const onContextMenu = (event: React.MouseEvent) => {
    event.preventDefault();
    openMenu(event.currentTarget.querySelector('.grip')!, true);
  };

  const blockIdOf = (block: { node: { attrs: Record<string, unknown> } }) => {
    const id = block.node.attrs[BLOCK_ID_ATTR];
    return typeof id === 'string' && id ? id : null;
  };
  const folded = (() => {
    const node = editor.isDestroyed ? null : editor.state.doc.nodeAt(hover.pos);
    const id = node && blockIdOf({ node });
    return !!id && isFolded(editor.state, id);
  })();

  const onFold = () => {
    const block = currentBlock();
    const id = block && blockIdOf(block);
    if (!id) return;
    setFolded(editor.view, id, !isFolded(editor.state, id));
  };

  const onDragStart = (event: React.DragEvent) => {
    const block = currentBlock();
    if (!block || !event.dataTransfer) return;
    const { range, several } = blocksAt(editor.state, block.pos);
    const { doc } = editor.state;
    const blockIds = several ? idsOf(doc, several) : [blockIdOf(block) ?? ''];
    startBlockDrag(editor.view, block.pos, event.dataTransfer, range, several ? countBlocks(doc, several) : undefined);
    if (blockIds.every(Boolean)) event.dataTransfer.setData(BLOCK_DRAG_TYPE, JSON.stringify({ noteId: moveTargets.noteId, blockIds } satisfies BlockDragData));
    draggingRef.current = true;
  };

  const onDragEnd = () => {
    if (!editor.isDestroyed) endBlockDrag(editor.view);
    draggingRef.current = false;
    hoverRef.current = null;
    setHover(null);
  };

  return (
    <>
      <div className={hover.foldable ? 'block-handle foldable' : 'block-handle'} style={{ top: hover.top, left: hover.left }} contentEditable={false} data-undo="editor" onContextMenu={onContextMenu}>
        {hover.foldable && (
          <button
            type="button"
            className="block-handle-button fold"
            title={folded ? 'Unfold (Ctrl+Shift+])' : 'Fold (Ctrl+Shift+[)'}
            aria-label={folded ? 'Unfold block' : 'Fold block'}
            aria-expanded={!folded}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onFold}
          >
            {folded ? '▸' : '▾'}
          </button>
        )}
        <button
          type="button"
          className="block-handle-button"
          title="Insert block below"
          aria-label="Insert block below"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onInsert}
        >
          +
        </button>
        <button
          type="button"
          className="block-handle-button grip"
          title="Drag to move · click for options · Shift+click to select up to here"
          aria-label="Drag to move block"
          aria-haspopup="menu"
          aria-expanded={menu !== null}
          draggable
          onMouseDown={(e) => {
            e.stopPropagation();
            if (e.shiftKey) e.preventDefault(); // the browser would stretch the text selection to here
          }}
          onClick={onSelect}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
        >
          ⋮⋮
        </button>
      </div>
      {menuView}
    </>
  );
}
