// Where Move to folder… can put a note or a folder (T1.16, docs/architecture/list.md#folders). Pure.

import type { Folder } from '../core/types';
import { folderTree } from './listRows';

export interface FolderChoice {
  /** null: the top level. */
  id: string | null;
  name: string;
  /** Its depth in the tree; 0 in a search. */
  depth: number;
  /** In a search: the folders it is in, as "Work › Plans"; else null. */
  path: string | null;
}

export const TOP_LEVEL = 'Top level';

/**
 * The top level, then every folder as a tree, A to Z at each level. With a search, the folders whose
 * name holds every word (whatever the case), with where they are. `moving`: a folder being moved,
 * which can't go inside itself: it and the folders in it are left out.
 */
export function folderChoices(folders: readonly Folder[], search: string, moving: string | null): FolderChoice[] {
  const tree = folderTree(folders);
  const tops: Folder[] = [];
  const choices: FolderChoice[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const folder of tree.children(parentId)) {
      if (folder.id === moving) continue;
      tops.push(folder);
      choices.push({ id: folder.id, name: folder.name, depth, path: null });
      walk(folder.id, depth + 1);
    }
  };
  walk(null, 0);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [{ id: null, name: TOP_LEVEL, depth: 0, path: null }, ...choices];
  const matches = (name: string) => words.every((word) => name.toLowerCase().includes(word));
  return [
    ...(matches(TOP_LEVEL) ? [{ id: null, name: TOP_LEVEL, depth: 0, path: null }] : []),
    ...tops.filter((folder) => matches(folder.name)).map((folder) => ({ id: folder.id, name: folder.name, depth: 0, path: tree.path(folder.parentId) })),
  ];
}
