// Bulk graph transfer transactions: restoring a full backup and importing a batch of entities.

import { newId } from '../core/id';
import { extractChips, extractPlainText } from '../core/tiptap';
import type { EntityRow } from './backend';
import { BackupError, type GraphBackup } from './backup';
import { folderName, isLive, repairFolders } from './folders';
import type { GraphTx } from './graphTx';
import type { ImportBatch } from './interface';
import { isActive } from './lifecycle';
import { LinkNames } from './linkNames';
import { normalizeAnnotation, seedWhiteboard, writeBinaryLink } from './storeHelpers';

export async function restoreGraphTx(tx: GraphTx, backup: GraphBackup): Promise<void> {
  // First without bodies: a full graph is refused without loading it.
  if ((await tx.listSummaries({ terms: [] })).length > 0) {
    throw new BackupError('A backup can only be restored when there are no notes or relations. Nothing was changed.');
  }
  const left = await tx.readAll();
  if (left.entities.some((row) => row.deleteCause === 'user')) {
    throw new BackupError('The Trash still holds deleted items. Empty it, then restore the backup. Nothing was changed.');
  }
  // A deleted folder is only kept for an undo; one that isn't is the user's, even empty.
  if (left.folders.some(isLive)) {
    throw new BackupError('A backup can only be restored when there are no folders. Delete them, then restore it. Nothing was changed.');
  }
  // What nobody can see or restore any more (e.g. a relation deleted with its last member), and
  // the whiteboard init() seeded.
  for (const role of left.roles) tx.deleteRole(role);
  for (const p of left.placements) await tx.deletePlacement(p.viewId, p.entityId);
  for (const view of left.views) tx.deleteView(view.id);
  for (const row of left.entities) tx.deleteEntity(row.id);
  for (const folder of left.folders) tx.deleteFolderRow(folder.id);

  const folders = repairFolders(backup.folders);
  for (const folder of folders) tx.putFolder(folder);
  const live = new Set(folders.filter(isLive).map((folder) => folder.id));
  const rows = backup.entities.map(
    (entity): EntityRow => normalizeAnnotation({
      ...entity,
      folderId: entity.folderId && live.has(entity.folderId) ? entity.folderId : null,
      plainText: extractPlainText(entity.content),
      linkTargets: [],
    }),
  );
  for (const row of rows) tx.putEntity(row);
  // IndexedDB can hold a slot or a card of something that is gone; SQLite can't.
  const ids = new Set(rows.map((row) => row.id));
  const views = new Set(backup.views.map((view) => view.id));
  for (const role of backup.roles) if (ids.has(role.relationId) && ids.has(role.targetId)) tx.putRole(role);
  for (const view of backup.views) tx.putView(view);
  await seedWhiteboard(tx);
  for (const p of backup.placements) if (views.has(p.viewId) && ids.has(p.entityId)) tx.putPlacement(p);
  await new LinkNames(tx).deriveAll(rows);
}

export async function importEntitiesTx(
  tx: GraphTx,
  now: () => number,
  { entities, roles, folders = [] }: ImportBatch,
): Promise<void> {
  const known = await tx.folders();
  const ts = now();
  const made = new Set<string>();
  for (const { id, name, parentId } of folders) {
    if (known.has(id)) throw new Error('An imported id is already in use');
    const parent = parentId !== null && (made.has(parentId) || isLive(known.get(parentId))) ? parentId : null;
    tx.putFolder({ id, name: folderName(name), parentId: parent, createdAt: ts, updatedAt: ts, deletedAt: null });
    made.add(id);
  }
  const inFolder = (folderId: string | null | undefined) =>
    folderId && (made.has(folderId) || isLive(known.get(folderId))) ? folderId : null;
  const rows = entities.map((entity): EntityRow => ({
    ...entity,
    folderId: inFolder(entity.folderId),
    parentId: null,
    linkOrigin: entity.kind === 'relation' ? 'explicit' : null,
    createdAt: Math.round(entity.createdAt),
    updatedAt: Math.round(entity.updatedAt),
    deletedAt: null,
    deleteCause: null,
    hostId: null,
    plainText: extractPlainText(entity.content),
    linkTargets: [],
  }));
  const chips = rows.flatMap((host) => extractChips(host.content).map((chip) => ({ host, chip })));
  const ids = [...rows.map((row) => row.id), ...chips.map(({ chip }) => chip.relationId), ...made];
  if (new Set(ids).size < ids.length || (await tx.getEntities(ids)).some((row) => row)) throw new Error('An imported id is already in use');

  for (const row of rows) tx.putEntity(row);
  // A link may point at a note that was here before, and may be gone by now: its chip is then broken.
  const targets = [...new Set([...chips.map(({ chip }) => chip.targetId), ...roles.map((role) => role.targetId)])];
  const found = await tx.getEntities(targets);
  const active = new Set(targets.filter((_, i) => isActive(found[i])));
  for (const { host, chip } of chips) {
    if (!active.has(chip.targetId)) continue;
    const link = writeBinaryLink(tx, now, chip.relationId, host.id, chip);
    tx.putEntity({ ...link, createdAt: host.createdAt, updatedAt: host.updatedAt });
  }
  for (const role of roles) if (active.has(role.targetId)) tx.putRole({ ...role, id: newId() });
  // Nothing stored links to a new id yet, so only these bodies need their names.
  await new LinkNames(tx).deriveAll(rows);
}
