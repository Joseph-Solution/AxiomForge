// Undo steps for the whiteboard: a card moved, added, removed or hidden, and hidden members shown
// (T1.10 part 3, docs/architecture/undo.md). Each is a set of placements written in one call; its
// undo puts back what that call found stored, and its redo writes the same placements again. Each
// says what it expects to find, so a change made meanwhile (another window) is refused, never overwritten.

import type { ViewPlacement } from '../core/types';
import type { IGraphStore, PlacementWrite } from '../store/interface';
import type { UndoStep } from '../ui/undoHistory';

type Store = Pick<IGraphStore, 'setPlacements'>;

/** What the whiteboard writes: each entity's new placement (or parts of it), or `null` to take it off the board. */
export type PlacementChange = Pick<PlacementWrite, 'entityId' | 'placement' | 'only'>;

/**
 * `changes`, written by `written` (setPlacements, which gives back what each was before): undo
 * expects the changes still there and puts back the placements as stored before them, not as the
 * board last showed them (a move just before may not have reloaded); redo expects those back.
 */
export function placementStep(
  store: Store,
  viewId: string,
  changes: readonly PlacementChange[],
  written: Promise<ReadonlyArray<ViewPlacement | null>>,
  text: Pick<UndoStep, 'label' | 'what'>,
): UndoStep {
  return {
    ...text,
    ids: changes.map((c) => c.entityId),
    undo: async () => {
      const before = await written;
      await store.setPlacements(viewId, changes.map((c, i) => ({ entityId: c.entityId, placement: before[i], expect: c.placement, only: c.only })));
    },
    redo: async () => {
      const before = await written;
      await store.setPlacements(viewId, changes.map((c, i) => ({ entityId: c.entityId, placement: c.placement, expect: before[i], only: c.only })));
    },
  };
}
