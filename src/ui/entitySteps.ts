// Undo steps for changes that delete entities or bring them back: a delete in the list, a restore
// from the Trash, a new note or relation, an import (T1.10, docs/architecture/undo.md); and for pins
// (T1.14). Each undo or redo says what it expects to find, so a change made meanwhile elsewhere is
// refused, not overwritten.

import type { FolderMoved, IGraphStore } from '../store/interface';
import type { UndoStep } from './undoHistory';

type Store = Pick<IGraphStore, 'deleteEntities' | 'restoreEntities' | 'setPinned'>;

interface Words {
  /** "Deleted “Alpha”" */
  label: string;
  /** "the delete of “Alpha”" */
  what: string;
}

/** The user deleted these: undo restores them, redo deletes them again. */
export function deletedStep(store: Store, ids: readonly string[], words: Words): UndoStep {
  return {
    ...words,
    ids,
    undo: () => store.restoreEntities(ids, { expect: 'deleted' }),
    redo: async () => {
      await store.deleteEntities(ids, { expect: 'active' });
    },
  };
}

/**
 * These became active (created, restored, imported): undo puts them in the Trash, redo brings them
 * back. `folders`: folders made with them (an import), deleted and brought back in the same writes.
 */
export function activatedStep(store: Store, ids: readonly string[], words: Words, folders: readonly string[] = []): UndoStep {
  let moved: FolderMoved[] = [];
  return {
    ...words,
    ids,
    undo: async () => {
      moved = await store.deleteEntities(ids, { expect: 'active', folders });
    },
    redo: () => store.restoreEntities(ids, { expect: 'deleted', folders, moved }),
  };
}

/** It was pinned to the top of the list, or unpinned. */
export function pinnedStep(store: Pick<Store, 'setPinned'>, id: string, name: string, pinned: boolean): UndoStep {
  const set = async (value: boolean) => {
    await store.setPinned(id, value, { undoing: true });
  };
  return {
    label: `${pinned ? 'Pinned' : 'Unpinned'} ${quoted(name)}`,
    what: `${pinned ? 'pinning' : 'unpinning'} ${quoted(name)}`,
    ids: [id],
    undo: () => set(!pinned),
    redo: () => set(pinned),
  };
}

/** “Alpha” */
export const quoted = (name: string) => `“${name}”`;
