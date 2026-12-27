// The ⋮⋮ menu (docs/architecture/editor.md#block-menu), by a click or a right-click, for one block or several as one
// (docs/architecture/editor.md#several-blocks). It names them by blockId, not by position, so an edit that lands while it is open (a save's chip remap, another tab's body) never
// makes it act on another block; if the block is gone, it closes. The actions are in blockActions.ts;
// **Move to…** asks for a note (MovePicker) and hands the move to BlockEditor (moveTargets). Its place,
// focus and keys are the app's one menu's (src/ui/ContextMenu.tsx).

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Editor } from '@tiptap/react';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { EntitySummary } from '../core/types';
import { MenuFrame } from '../ui/ContextMenu';
import type { MenuAnchor } from '../ui/menu';
import { moveChoices } from './blockMove';
import { deleteBlock, duplicateBlock, turnInto, turnIntoOptions, type BlockKind } from './blockActions';
import { countBlocks, nodesOf, type BlockRange } from './blockRange';
import { deleteBlocks, duplicateBlocks, turnBlocks, turnBlocksOptions } from './blockRangeActions';
import { blocksByIds } from './foldExt';
import { dispatchOwnStep } from './ownStep';

export interface BlockMenuTarget {
  /** One block, or several next to each other, in order. */
  blockIds: readonly string[];
  /** Where the grip was. */
  anchor: MenuAnchor;
  /** Opened by a right-click, which selects nothing: the blocks are outlined instead. */
  outlined?: boolean;
}

/** Where a block can move, and how (BlockEditor). */
export interface MoveTargets {
  /** The note the block is in: never offered. */
  noteId: string;
  /** Notes and relations whose name or text matches every word, as the list finds them. */
  find: (search: string) => Promise<EntitySummary[]>;
  /** Moves the blocks to the end of `toId`, and reports how it went. */
  move: (blockIds: readonly string[], toId: string) => Promise<void>;
}

interface BlockMenuProps {
  editor: Editor;
  target: BlockMenuTarget;
  onClose: () => void;
  moveTargets: MoveTargets;
}

export function BlockMenu({ editor, target, onClose, moveTargets }: BlockMenuProps) {
  const [, redraw] = useState(0);
  /** Move to… is asking for a note. */
  const [picking, setPicking] = useState(false);

  const block = useCallback(() => (editor.isDestroyed ? null : blocksByIds(editor.state, target.blockIds)), [editor, target.blockIds]);
  const found = block();
  const several = found?.several ?? null;
  const options = several ? turnBlocksOptions(editor.state.doc, several) : found ? turnIntoOptions(editor.state.doc, found.pos) : [];

  // Typing never re-renders React, so follow the document here: the choices can change (a chip
  // arrives, Code is no longer possible), and a block that is gone (deleted elsewhere, or the body
  // replaced after a conflict) leaves nothing to act on.
  useEffect(() => {
    const onUpdate = () => {
      if (!block()) onClose();
      else redraw((n) => n + 1);
    };
    if (!block()) onClose();
    editor.on('update', onUpdate);
    return () => {
      editor.off('update', onUpdate);
    };
  }, [editor, block, onClose]);

  const backToEditor = useCallback(() => {
    onClose();
    editor.view.focus(); // what was selected stays so: after a click, the block, so Delete or Ctrl+C acts on it as before
  }, [editor, onClose]);

  // Shift held while the mouse moves: on the way to Shift+click another ⋮⋮, which the menu may cover.
  useEffect(() => {
    if (picking) return;
    const onMove = (event: MouseEvent) => {
      if (event.shiftKey && event.buttons === 0) backToEditor();
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [picking, backToEditor]);

  // The block scrolling away closes it.
  const near = useCallback(() => (editor.isDestroyed ? null : editor.view.dom), [editor]);

  /** Acts on the one block, or on the several as one. */
  const run = (one: (state: EditorState, pos: number) => Transaction | null, all: (state: EditorState, range: BlockRange) => Transaction | null) => {
    const hit = block();
    const tr = hit && (hit.several ? all(editor.state, hit.several) : one(editor.state, hit.pos));
    onClose();
    if (tr) dispatchOwnStep(editor.view, tr); // apart from what is typed next, over the copy or in the heading
    editor.view.focus();
  };


  const moveTo = (toId: string) => {
    onClose();
    editor.view.focus();
    void moveTargets.move(target.blockIds, toId);
  };

  const onKey = (key: string) => {
    if (key !== 'Delete' && key !== 'Backspace') return false;
    run(deleteBlock, deleteBlocks);
    return true;
  };

  if (!found) return null;

  const items = picking ? (
    <MovePicker targets={moveTargets} onPick={moveTo} onCancel={backToEditor} />
  ) : (
    <>
      {several && <div className="block-menu-count">{countBlocks(editor.state.doc, several)} blocks</div>}
      <button type="button" role="menuitem" className="block-menu-item" onClick={() => run(duplicateBlock, duplicateBlocks)}>
        <span className="block-menu-icon">⧉</span>
        <span className="block-menu-title">Duplicate</span>
      </button>
      <button type="button" role="menuitem" className="block-menu-item" aria-haspopup="listbox" onClick={() => setPicking(true)}>
        <span className="block-menu-icon">↗</span>
        <span className="block-menu-title">Move to…</span>
      </button>
      <button type="button" role="menuitem" className="block-menu-item delete" onClick={() => run(deleteBlock, deleteBlocks)}>
        <span className="block-menu-icon">🗑</span>
        <span className="block-menu-title">Delete</span>
        <span className="block-menu-key">Del</span>
      </button>
      {options.length > 0 && (
        <>
          <div className="block-menu-section" role="presentation">
            Turn into
          </div>
          {options.map((option) => (
            <button
              key={option.kind}
              type="button"
              role="menuitemradio"
              aria-checked={option.current}
              className={option.current ? 'block-menu-item current' : 'block-menu-item'}
              disabled={!!option.disabled}
              title={option.disabled && !option.current ? option.disabled : undefined}
              data-kind={option.kind}
              onClick={() => run((state, pos) => turnInto(state, pos, option.kind as BlockKind), (state, range) => turnBlocks(state, range, option.kind as BlockKind))}
            >
              <span className="block-menu-icon">{option.icon}</span>
              <span className="block-menu-title">{option.title}</span>
              {option.current && <span className="block-menu-key">✓</span>}
            </button>
          ))}
        </>
      )}
    </>
  );

  return (
    <>
      {target.outlined && <BlockOutline editor={editor} at={several ? nodesOf(editor.state.doc, several).map(({ pos }) => pos) : [found.pos]} />}
      <MenuFrame label="Block menu" anchor={target.anchor} near={near} searching={picking} onClose={onClose} onCancel={backToEditor} onKey={onKey}>
        {items}
      </MenuFrame>
    </>
  );
}

/** A frame round the blocks the menu is for. The menu closes before they scroll, so it can stay where it is. */
function BlockOutline({ editor, at }: { editor: Editor; at: readonly number[] }) {
  const boxes = at.map((pos) => editor.view.nodeDOM(pos)).flatMap((dom) => (dom instanceof HTMLElement ? [dom.getBoundingClientRect()] : []));
  const pane = editor.view.dom.closest('.pane')?.getBoundingClientRect();
  if (boxes.length === 0 || !pane) return null;
  const top = Math.max(pane.top, Math.min(...boxes.map((box) => box.top)) - 2);
  const bottom = Math.min(pane.bottom, Math.max(...boxes.map((box) => box.bottom)) + 2);
  const left = Math.min(...boxes.map((box) => box.left)) - 4;
  const right = Math.max(...boxes.map((box) => box.right)) + 4;
  return createPortal(<div className="menu-outline" style={{ left, top, width: right - left, height: bottom - top }} />, document.body);
}

/**
 * Move to…: a search box over the notes, newest first as in the list. ↑/↓ choose, Enter moves, Esc goes back
 * to the note. The note the block is in is never offered.
 */
export function MovePicker({ targets, onPick, onCancel }: { targets: MoveTargets; onPick: (toId: string) => void; onCancel: () => void }) {
  const [search, setSearch] = useState('');
  const [found, setFound] = useState<EntitySummary[] | null>(null);
  const [active, setActive] = useState(0);
  const request = useRef(0);

  useEffect(() => {
    const asked = ++request.current;
    targets
      .find(search)
      .then((all) => {
        if (asked !== request.current) return; // a newer search is on its way
        setFound(moveChoices(all, targets.noteId));
        setActive(0);
      })
      .catch(() => asked === request.current && setFound([]));
  }, [targets, search]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
    const count = found?.length ?? 0;
    if (event.key === 'ArrowDown' && count > 0) setActive((i) => (i + 1) % count);
    else if (event.key === 'ArrowUp' && count > 0) setActive((i) => (i - 1 + count) % count);
    else if (event.key === 'Enter' && found?.[active]) onPick(found[active].id);
    else if (event.key === 'Escape') onCancel();
    else {
      event.stopPropagation(); // a key for the search box, never for the note
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div className="move-picker">
      <input
        type="text"
        className="move-picker-search"
        placeholder="Move to…"
        aria-label="Move to note"
        role="combobox"
        aria-expanded
        aria-controls="move-picker-choices"
        aria-activedescendant={found?.[active] ? `move-choice-${found[active].id}` : undefined}
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div id="move-picker-choices" role="listbox" aria-label="Notes">
        {found?.length === 0 && <div className="move-picker-empty">{search.trim() ? 'No notes match.' : 'There is no other note yet.'}</div>}
        {found?.map((entity, i) => (
          <div
            key={entity.id}
            id={`move-choice-${entity.id}`}
            role="option"
            aria-selected={i === active}
            className={i === active ? 'block-menu-item active' : 'block-menu-item'}
            onMouseDown={(event) => event.preventDefault()} // the search box keeps the focus
            onMouseEnter={() => setActive(i)}
            onClick={() => onPick(entity.id)}
          >
            <span className={`kind kind-${entity.kind}`}>{entity.kind}</span>
            <span className="block-menu-title">{entity.name}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

