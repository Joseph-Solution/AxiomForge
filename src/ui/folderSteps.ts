// Undo steps for folders (T1.16, docs/architecture/undo.md): made, renamed, moved into, deleted. Each
// undo or redo says what it expects to find, so a change made meanwhile elsewhere is refused, not
// overwritten.

import type { FolderMove, FolderMoved, IGraphStore } from '../store/interface';
import { quoted } from './entitySteps';
import type { UndoStep } from './undoHistory';

type Store = Pick<IGraphStore, 'deleteFolders' | 'restoreFolders' | 'renameFolder' | 'setFolder'>;

/** A new folder: undo deletes it (what was put in it meanwhile moves up), redo brings it back with that. */
export function createdFolderStep(store: Store, id: string, name: string): UndoStep {
  let moved: FolderMoved[] = [];
  return {
    label: `New folder ${quoted(name)}`,
    what: `the new folder ${quoted(name)}`,
    ids: [id],
    undo: async () => {
      moved = await store.deleteFolders([id]);
    },
    redo: () => store.restoreFolders([id], moved),
  };
}

export function renamedFolderStep(store: Store, id: string, from: string, to: string): UndoStep {
  const rename = async (name: string, expect: string) => {
    await store.renameFolder(id, name, { expect });
  };
  return {
    label: `Renamed ${quoted(from)} to ${quoted(to)}`,
    what: `the rename of ${quoted(from)}`,
    ids: [id],
    undo: () => rename(from, to),
    redo: () => rename(to, from),
  };
}

/**
 * Notes or folders put in another folder. `previous` is filled with where each was once the move
 * lands (setFolder's answer): an undo waits for that.
 */
export function movedStep(store: Store, moves: readonly FolderMove[], previous: Array<string | null>, label: string, what: string): UndoStep {
  return {
    label,
    what,
    ids: moves.map((move) => move.id),
    undo: async () => {
      await store.setFolder(moves.map((move, i) => ({ id: move.id, folderId: previous[i], expect: move.folderId })));
    },
    redo: async () => {
      await store.setFolder(moves.map((move, i) => ({ id: move.id, folderId: move.folderId, expect: previous[i] })));
    },
  };
}

/** A deleted folder: undo brings it back and puts back what moved out of it, unless that moved again since. */
export function deletedFolderStep(store: Store, id: string, name: string, moved: { current: FolderMoved[] }): UndoStep {
  return {
    label: `Deleted folder ${quoted(name)}`,
    what: `the delete of folder ${quoted(name)}`,
    ids: [id],
    undo: () => store.restoreFolders([id], moved.current),
    redo: async () => {
      moved.current = await store.deleteFolders([id]);
    },
  };
}
