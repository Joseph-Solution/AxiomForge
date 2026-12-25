// Soft-delete cascades, restore cascades (from Trash and chip undo), and permanent purge.
// Rules live in ./lifecycle.ts; see docs/architecture/lifecycle-rules.md.

import { extractChips } from '../core/tiptap';
import type { EntityRow } from './backend';
import { isLive } from './folders';
import type { GraphTx } from './graphTx';
import { isActive, isAnnotated, isBareLink, shouldAutoDelete, type DeleteCause } from './lifecycle';
import { countActive, relationIdsTargeting, rolesOf } from './storeHelpers';

export type IncomingChips = { hostId: string; relationIds: ReadonlySet<string> };

/** Whether the body that owns this link still holds its chip (true for a link no body owns). */
export async function hasChip(tx: GraphTx, rel: EntityRow, incoming?: IncomingChips): Promise<boolean> {
  if (!rel.hostId) return true;
  if (rel.hostId === incoming?.hostId) return incoming.relationIds.has(rel.id);
  const host = await tx.getEntity(rel.hostId);
  return !!host && extractChips(host.content).some((chip) => chip.relationId === rel.id);
}

/**
 * Restore a chip-deleted relation (Tiptap undo), and the relations auto-deleted with it (e.g. a
 * link targeting it), as restoreEntity would. If a member was deleted meanwhile, the
 * relation becomes an 'auto' delete, so restoring the member brings it back.
 */
export async function restoreFromChip(
  tx: GraphTx,
  now: () => number,
  rel: EntityRow,
  incoming: IncomingChips,
): Promise<boolean> {
  const roles = await rolesOf(tx, rel.id);
  if (shouldAutoDelete(rel, roles, await countActive(tx, roles))) {
    await tx.updateEntity(rel.id, { deleteCause: 'auto' });
    return false;
  }
  await tx.updateEntity(rel.id, { deletedAt: null, deleteCause: null, updatedAt: now() });
  await restoreAutoDeletedWith(tx, now, rel.id, incoming);
  return true;
}

export async function softDeleteCascade(tx: GraphTx, rootId: string, cause: DeleteCause, ts: number): Promise<void> {
  const root = await tx.getEntity(rootId);
  if (!root || !isActive(root)) return;
  await tx.updateEntity(rootId, { deletedAt: ts, deleteCause: cause, updatedAt: ts });

  const queue = [rootId];
  while (queue.length > 0) {
    const lostMember = queue.shift()!;
    for (const relId of await relationIdsTargeting(tx, lostMember)) {
      const rel = await tx.getEntity(relId);
      if (!rel || rel.kind !== 'relation' || !isActive(rel)) continue;
      const roles = await rolesOf(tx, relId);
      if (shouldAutoDelete(rel, roles, await countActive(tx, roles))) {
        await tx.updateEntity(relId, { deletedAt: ts, deleteCause: 'auto', updatedAt: ts });
        queue.push(relId);
      }
    }
  }
}

export async function restoreCascade(tx: GraphTx, now: () => number, rootId: string): Promise<void> {
  const root = await tx.getEntity(rootId);
  if (!root || isActive(root)) return;
  const changes: Partial<EntityRow> = { deletedAt: null, deleteCause: null, updatedAt: now() };
  // Its folder is gone (nothing should point at one): the top level.
  if (root.folderId && !isLive((await tx.folders()).get(root.folderId))) changes.folderId = null;
  const roles = await rolesOf(tx, rootId);
  if (isBareLink(root, roles)) {
    if (shouldAutoDelete(root, roles, await countActive(tx, roles))) {
      await tx.updateEntity(rootId, { deleteCause: 'auto' }); // comes back with its deleted end
      return;
    }
    // The user wants it back though no chip holds it: a bare link would go with the next save.
    if (!(await hasChip(tx, root))) changes.linkOrigin = 'explicit';
  }
  await tx.updateEntity(rootId, changes);
  await restoreAutoDeletedWith(tx, now, rootId);
}

/**
 * After `rootId` is active again: re-activate every 'auto' relation it is a member of that now
 * passes the keep rule, recursively, whichever member's delete took it down (members come back
 * from the Trash in any order). A bare link whose chip was removed meanwhile stays deleted, now as
 * a chip removal, so undoing that removal still restores it.
 */
export async function restoreAutoDeletedWith(
  tx: GraphTx,
  now: () => number,
  rootId: string,
  incoming?: IncomingChips,
): Promise<void> {
  const queue = [rootId];
  while (queue.length > 0) {
    const regained = queue.shift()!;
    for (const relId of await relationIdsTargeting(tx, regained)) {
      const rel = await tx.getEntity(relId);
      if (!rel || isActive(rel) || rel.deleteCause !== 'auto') continue;
      const roles = await rolesOf(tx, relId);
      if (shouldAutoDelete(rel, roles, await countActive(tx, roles))) continue;
      if (isBareLink(rel, roles) && !(await hasChip(tx, rel, incoming))) {
        await tx.updateEntity(relId, { deleteCause: 'chip' });
        continue;
      }
      await tx.updateEntity(relId, { deletedAt: null, deleteCause: null, updatedAt: now() });
      queue.push(relId);
    }
  }
}

/**
 * Permanent delete (docs/architecture/lifecycle-rules.md#permanent-delete). Returns the ids purged:
 * the soft-deleted ones asked for, the bare links that lose an end, and auto-deleted relations left
 * with nothing. Other relations lose the slot and stay.
 */
export async function purge(tx: GraphTx, ids: readonly string[]): Promise<string[]> {
  const queue = (await tx.getEntities(ids)).flatMap((row) => (row && !isActive(row) ? [row.id] : []));
  if (queue.length === 0) return [];
  const placements = (await Promise.all((await tx.listViews()).map((view) => tx.queryPlacements(view.id)))).flat();
  const purged = new Map<string, EntityRow>();

  while (queue.length > 0) {
    const id = queue.shift()!;
    const row = await tx.getEntity(id);
    if (!row) continue; // already purged
    for (const relId of await relationIdsTargeting(tx, id)) {
      const rel = await tx.getEntity(relId);
      const roles = await rolesOf(tx, relId);
      const left = roles.filter((role) => role.targetId !== id);
      const bare = !!rel && isBareLink(rel, roles);
      for (const role of roles) if (role.targetId === id) tx.deleteRole(role);
      if (rel && (bare || (rel.deleteCause === 'auto' && left.length === 0 && !isAnnotated(rel)))) queue.push(relId);
    }
    for (const role of await rolesOf(tx, id)) tx.deleteRole(role);
    for (const rel of await tx.queryEntities({ hostId: id })) {
      if (isBareLink(rel, await rolesOf(tx, rel.id))) queue.push(rel.id);
      else tx.putEntity({ ...rel, hostId: null });
    }
    for (const p of placements) if (p.entityId === id) await tx.deletePlacement(p.viewId, id);
    tx.deleteEntity(id);
    purged.set(id, row);
  }

  // A link whose chip is still in a note, pointing at something that exists: without a row, the
  // note's next save would recreate it. Keep an emptied, deleted row that nothing can restore (it
  // has no members) and the Trash doesn't list; it goes with the note.
  for (const row of purged.values()) {
    const host = row.kind === 'relation' && row.hostId ? await tx.getEntity(row.hostId) : null;
    const chip = host && extractChips(host.content).find((c) => c.relationId === row.id);
    if (!chip || !(await tx.getEntity(chip.targetId))) continue;
    const { title: _title, ...rest } = row;
    tx.putEntity({ ...rest, content: '', props: {}, plainText: '', linkTargets: [], linkOrigin: 'inline', deleteCause: 'auto' });
  }
  return [...purged.keys()];
}
