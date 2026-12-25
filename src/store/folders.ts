// The rules of folders that need no storage (T1.16, docs/architecture/store-api.md#folders). Pure.

import type { Folder } from '../core/types';
import { FolderError } from './interface';

/** In characters, as a name taken from a first line is cut (NAME_LINE_MAX). */
export const FOLDER_NAME_MAX = 300;

/** A folder that exists and isn't deleted. */
export const isLive = (folder: Folder | null | undefined): folder is Folder => !!folder && folder.deletedAt === null;

/** A name as it is kept: one line, without spaces at its ends. A blank one throws FolderError. */
export function folderName(name: string): string {
  const line = Array.from(name.replace(/\s+/g, ' ').trim()).slice(0, FOLDER_NAME_MAX).join('').trim();
  if (!line) throw new FolderError('A folder needs a name.');
  return line;
}

/** Whether `folderId` is `ancestorId` or a folder inside it, at any depth. Stops on a loop. */
export function isWithin(folders: ReadonlyMap<string, Folder>, folderId: string | null, ancestorId: string): boolean {
  for (let at = folderId, steps = 0; at !== null && steps <= folders.size; steps++) {
    if (at === ancestorId) return true;
    at = folders.get(at)?.parentId ?? null;
  }
  return false;
}

/**
 * Folders read from elsewhere (a backup), made to hold together: a live folder whose parent is
 * unknown or deleted, or that is inside itself, goes to the top level.
 */
export function repairFolders(folders: readonly Folder[]): Folder[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const fixed = new Map<string, Folder>();
  for (const folder of folders) {
    const { parentId } = folder;
    const orphan = parentId !== null && (!byId.has(parentId) || (isLive(folder) && !isLive(byId.get(parentId))));
    fixed.set(folder.id, orphan ? { ...folder, parentId: null } : folder);
  }
  // A loop: each folder in it goes to the top level, which ends it, in the order the folders came.
  for (const folder of fixed.values()) {
    if (folder.parentId !== null && isWithin(fixed, folder.parentId, folder.id)) fixed.set(folder.id, { ...folder, parentId: null });
  }
  return [...fixed.values()];
}
