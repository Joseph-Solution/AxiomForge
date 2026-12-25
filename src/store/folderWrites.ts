// Folder store transactions: create, rename, move, delete, and restore.
// Pure folder helpers remain in ./folders.ts (shared with UI).

import { newId } from '../core/id';
import type { Folder } from '../core/types';
import { folderName, isLive, isWithin } from './folders';
import type { GraphTx } from './graphTx';
import {
  EntityNotFoundError,
  FolderError,
  StateChangedError,
  type CreateFolderInput,
  type FolderMove,
  type FolderMoved,
  type RenameFolderOptions,
} from './interface';

export async function createFolderTx(
  tx: GraphTx,
  now: () => number,
  { id = newId(), name, parentId = null }: CreateFolderInput,
): Promise<Folder> {
  const named = folderName(name);
  const folders = await tx.folders();
  if (folders.has(id) || (await tx.existingIds([id])).size > 0) throw new StateChangedError([id]);
  if (parentId !== null && !isLive(folders.get(parentId))) throw new StateChangedError([parentId]);
  const ts = now();
  const folder: Folder = { id, name: named, parentId, createdAt: ts, updatedAt: ts, deletedAt: null };
  tx.putFolder(folder);
  return folder;
}

export async function renameFolderTx(
  tx: GraphTx,
  now: () => number,
  id: string,
  name: string,
  { expect }: RenameFolderOptions = {},
): Promise<Folder> {
  const named = folderName(name);
  const folder = (await tx.folders()).get(id);
  if (!isLive(folder) || (expect !== undefined && folder.name !== expect)) throw new StateChangedError([id]);
  if (folder.name === named) return folder;
  const renamed = { ...folder, name: named, updatedAt: now() };
  tx.putFolder(renamed);
  return renamed;
}

export async function setFolderTx(
  tx: GraphTx,
  now: () => number,
  moves: readonly FolderMove[],
): Promise<Array<string | null>> {
  const folders = await tx.folders();
  const previous: Array<string | null> = [];
  for (const { id, folderId, expect } of moves) {
    if (folderId !== null && !isLive(folders.get(folderId))) throw new StateChangedError([folderId]);
    const folder = folders.get(id);
    let current: string | null;
    if (folder) {
      if (!isLive(folder)) throw new StateChangedError([id]);
      current = folder.parentId;
    } else {
      const row = await tx.getEntity(id);
      if (!row) throw new EntityNotFoundError(id);
      current = row.folderId ?? null;
    }
    if (expect !== undefined && current !== expect) throw new StateChangedError([id]);
    previous.push(current);
    if (current === folderId) continue;
    if (folder) {
      if (isWithin(folders, folderId, id)) throw new FolderError('A folder can’t go inside itself.');
      const moved = { ...folder, parentId: folderId, updatedAt: now() };
      folders.set(id, moved);
      tx.putFolder(moved);
    } else {
      tx.setEntityFolder(id, folderId);
    }
  }
  return previous;
}

/** deleteFolders, in a write of its caller's. */
export async function removeFolders(
  tx: GraphTx,
  now: () => number,
  ids: readonly string[],
): Promise<FolderMoved[]> {
  const doomed = new Set(ids);
  if (doomed.size === 0) return [];
  const folders = await tx.folders();
  const gone = [...doomed].filter((id) => !isLive(folders.get(id)));
  if (gone.length > 0) throw new StateChangedError(gone);
  /** The nearest folder above that stays, or null. */
  const keeper = (id: string | null): string | null => {
    let at = id;
    for (let steps = 0; at !== null && doomed.has(at) && steps <= folders.size; steps++) at = folders.get(at)!.parentId;
    return at !== null && doomed.has(at) ? null : at;
  };
  const ts = now();
  const moved: FolderMoved[] = [];
  for (const folder of folders.values()) {
    if (!isLive(folder) || doomed.has(folder.id) || folder.parentId === null || !doomed.has(folder.parentId)) continue;
    const to = keeper(folder.parentId);
    moved.push({ id: folder.id, from: folder.parentId, to });
    tx.putFolder({ ...folder, parentId: to, updatedAt: ts });
  }
  for (const { id, folderId } of await tx.entityFolders({ folderIds: [...doomed] })) {
    const to = keeper(folderId);
    moved.push({ id, from: folderId!, to });
    tx.setEntityFolder(id, to);
  }
  for (const id of doomed) tx.putFolder({ ...folders.get(id)!, deletedAt: ts, updatedAt: ts });
  return moved;
}

/** restoreFolders, in a write of its caller's. */
export async function bringBackFolders(
  tx: GraphTx,
  now: () => number,
  ids: readonly string[],
  moved: readonly FolderMoved[],
): Promise<void> {
  const back = new Set(ids);
  if (back.size === 0) return;
  const folders = await tx.folders();
  const live = [...back].filter((id) => !folders.has(id) || isLive(folders.get(id)));
  if (live.length > 0) throw new StateChangedError(live);
  const ts = now();
  for (const id of back) folders.set(id, { ...folders.get(id)!, deletedAt: null, updatedAt: ts });
  // A folder above that stays deleted: the top level. And never a loop, whatever happened meanwhile.
  for (const id of back) {
    const folder = folders.get(id)!;
    if (folder.parentId !== null && (!isLive(folders.get(folder.parentId)) || isWithin(folders, folder.parentId, id))) {
      folders.set(id, { ...folder, parentId: null });
    }
  }
  for (const id of back) tx.putFolder(folders.get(id)!);
  // What the delete moved goes back, unless it was moved again since.
  const returning = moved.filter(({ from }) => back.has(from));
  const entities = returning.filter(({ id }) => !folders.has(id)).map(({ id }) => id);
  const where = new Map((await tx.entityFolders({ ids: entities })).map(({ id, folderId }) => [id, folderId]));
  for (const { id, from, to } of returning) {
    const folder = folders.get(id);
    if (!folder) {
      if (where.has(id) && where.get(id) === to) tx.setEntityFolder(id, from);
      continue;
    }
    if (!isLive(folder) || folder.parentId !== to || isWithin(folders, from, id)) continue;
    const put = { ...folder, parentId: from, updatedAt: ts };
    folders.set(id, put);
    tx.putFolder(put);
  }
}
