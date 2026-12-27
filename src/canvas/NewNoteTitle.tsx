// "New note here": a title field at the card's place from the moment it is asked for, one field until it is
// closed. It stands over the card once the board has it, and for it until then (docs/architecture/canvas.md#new-note-here).

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { ViewPlacement } from '../core/types';
import type { Viewport } from '../ui/viewState';
import type { HeldTitle } from '../workspace/heldTitle';
import { CARD_H, CARD_W, type BoardNode } from './board';
import type { NewNote } from './useNewNotes';

interface NewNoteTitlesProps {
  notes: readonly NewNote[];
  viewport: Viewport;
  size: { width: number; height: number };
  font: number;
  nodes: ReadonlyMap<string, BoardNode>;
  placements: readonly ViewPlacement[] | undefined;
  /** The board's element: it gets the focus back from a field closed by a key. */
  board: RefObject<HTMLDivElement | null>;
  onDone: (held: HeldTitle) => void;
}

export function NewNoteTitles({ notes, nodes, placements, ...props }: NewNoteTitlesProps) {
  return notes.map((note) => {
    const id = note.held.entityId;
    return <NewNoteTitle key={id} note={note} node={nodes.get(id)} stored={placements?.some((p) => p.entityId === id) ?? false} {...props} />;
  });
}
interface NewNoteTitleProps {
  note: NewNote;
  /** Its card, once the board has it. */
  node: BoardNode | undefined;
  /** The board has read its placement. */
  stored: boolean;
  viewport: Viewport;
  size: { width: number; height: number };
  font: number;
  board: RefObject<HTMLDivElement | null>;
  onDone: (held: HeldTitle) => void;
}

/** Kept inside the board's edges, whatever of the card is past them. */
const inside = (at: number, room: number) => Math.max(4, Math.min(at, room - 4));

function NewNoteTitle({ note, node, stored, viewport, size, font, board, onDone }: NewNoteTitleProps) {
  const { held } = note;
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(true);
  /** The board has had the card: gone since, it was taken off, or its note is in the Trash. */
  const [seen, setSeen] = useState(false);
  if (node && !seen) setSeen(true);
  const gone = !node && (stored || seen);
  // For good: the field doesn't come back with the card. Adjusted during render, so it is never drawn there.
  if (gone && open) setOpen(false);
  const hasFocus = () => document.activeElement === input.current;
  const toBoard = () => board.current?.focus({ preventScroll: true });
  /** Saved now, or when the note is there. A failure is reported by the saver, and kept for retry. */
  const save = useCallback(() => void held.flush().catch(() => {}), [held]);
  const shut = () => {
    save();
    setOpen(false);
  };

  useLayoutEffect(() => input.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    held.showAs((title) => {
      if (input.current) input.current.value = title;
    });
    return save; // the board is left: saved first
  }, [held, save]);
  // Not made: there is no field and no card. What was typed is in the message (HeldTitle).
  useEffect(() => {
    void note.made.then((made) => {
      if (made) return;
      if (document.activeElement === input.current) board.current?.focus({ preventScroll: true });
      onDone(held);
    });
  }, [note.made, held, board, onDone]);
  // Its card gone: saved, and the focus it may have had is the board's.
  useEffect(() => {
    if (!gone) return;
    save();
    if (document.activeElement === document.body) board.current?.focus({ preventScroll: true });
  }, [gone, save, board]);
  useEffect(() => {
    if (!open && (stored || gone)) onDone(held);
  }, [open, stored, gone, held, onDone]);

  const onBlur = () => {
    // A title that can't be saved keeps its field. The window left: the field has the focus still, and stands.
    held.flush().then(
      () => hasFocus() || shut(),
      () => {},
    );
  };
  const onKeyDown = (event: KeyboardEvent) => {
    event.stopPropagation(); // the field's keys never reach the board
    if (event.nativeEvent.isComposing || event.keyCode === 229) return; // an input method's own Enter or Escape
    if (event.key === 'Enter') {
      held.flush().then(
        () => hasFocus() && toBoard(),
        () => {},
      );
    } else if (event.key === 'Escape') {
      shut();
      toBoard();
    } else return;
    event.preventDefault();
  };
  const at = node ?? note;
  const width = Math.min(CARD_W * Math.max(viewport.k, 1), size.width - 8);
  const height = Math.min(CARD_H * viewport.k, size.height - 8);
  const left = inside(viewport.x + at.x * viewport.k, size.width - width);
  const top = inside(viewport.y + at.y * viewport.k, size.height - Math.max(height, Math.ceil(18 + 1.25 * font)));
  return (
    <div
      className="new-note"
      style={{ left, top, width, minHeight: height }}
      // A press here is the field's: no drag, box or pan, and the focus stays in it.
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.target === input.current || event.preventDefault()}
      onContextMenu={(event) => event.stopPropagation()} // the system's menu, as for any text
    >
      {open ? (
        <input ref={input} aria-label="Title" placeholder="Title (optional)" defaultValue={held.value} onChange={(event) => held.type(event.target.value)} onKeyDown={onKeyDown} onBlur={onBlur} />
      ) : (
        <div className="card-title">{held.value.trim() || 'Untitled'}</div>
      )}
    </div>
  );
}
