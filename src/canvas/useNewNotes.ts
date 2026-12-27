// The notes being made by "New note here": the fields there are (NewNoteTitle.tsx). A field's note is asked for
// here, at the choosing, so it is made whether the field is still there or not.

import { useCallback, useState } from 'react';
import type { NewCard } from '../app/useEntityActions';
import { newId } from '../core/id';
import { graphStore } from '../store';
import { useLatest } from '../ui/useLatest';
import { HeldTitle } from '../workspace/heldTitle';
import type { Point } from './board';
import { placementAt } from './boardData';

/** `x`, `y`: where its card goes. */
export interface NewNote extends Point {
  held: HeldTitle;
  /** Whether the first write made it. */
  made: Promise<boolean>;
}

interface NewNotesProps {
  viewId: string | null;
  /** A group of cards made since keeps the new note from being selected. */
  grouped: boolean;
  onCreate: (card: NewCard) => Promise<boolean>;
  onError: (error: unknown) => void;
}

/** `start` asks for a note at a point of the board. */
export function useNewNotes({ viewId, grouped, onCreate, onError }: NewNotesProps) {
  const [notes, setNotes] = useState<readonly NewNote[]>([]);
  const isGrouped = useLatest(grouped);
  const start = (at: Point) => {
    if (!viewId) return;
    const id = newId();
    const { x, y } = placementAt(viewId, { id, kind: 'note' }, at);
    const held = new HeldTitle({
      store: graphStore,
      entityId: id,
      onError,
      make: (land) => onCreate({ id, placement: { viewId, x, y }, made: land, keeps: () => !isGrouped.current }),
    });
    const note = { held, x, y, made: held.make() };
    setNotes((current) => [...current, note]);
  };
  const done = useCallback((held: HeldTitle) => setNotes((current) => current.filter((n) => n.held !== held)), []);
  return { notes, start, done };
}
