// The undo step of blocks moved to another note (T1.12, docs/architecture/undo.md#moved-blocks). Undo
// puts them back where they were, with the text they hold now; redo puts them where the undo found them.
// The store refuses either if one of them is gone from the note it should be in.

import type { BlockPlace } from '../core/blockMove';
import type { IGraphStore } from '../store/interface';
import { quoted } from './entitySteps';
import type { UndoStep } from './undoHistory';

export interface BlockMove {
  fromId: string;
  toId: string;
}

/** Blocks that moved, as moveBlocks says. */
export interface MovedBlocks {
  blockIds: readonly string[];
  /** Where they were. */
  place: BlockPlace;
}

/**
 * Recorded as the move starts, so `moved` is its write. `change` runs a write with the open editors held
 * (changeBodies). The step is named after its target by `name`, known once the move has landed.
 */
export function blockMoveStep(
  store: Pick<IGraphStore, 'relocateBlocks'>,
  { fromId, toId }: BlockMove,
  moved: Promise<MovedBlocks>,
  change: (write: () => Promise<void>) => Promise<void>,
): UndoStep & { name(target: string): void } {
  let home: BlockPlace | null = null;
  let away: BlockPlace | null = null;
  return {
    label: 'Moved to another note',
    what: 'the move to another note',
    ids: [fromId, toId],
    inNotes: [fromId, toId],
    name(target) {
      this.label = `Moved to ${quoted(target)}`;
      this.what = `the move to ${quoted(target)}`;
    },
    undo: async () => {
      const { blockIds, place } = await moved;
      await change(async () => {
        away = (await store.relocateBlocks({ fromId: toId, toId: fromId, blockIds, place: home ?? place })).place;
      });
    },
    redo: async () => {
      const { blockIds } = await moved;
      await change(async () => {
        home = (await store.relocateBlocks({ fromId, toId, blockIds, place: away! })).place;
      });
    },
  };
}
