// Body writes, chip reconciliation, conflict copies, and cross-note block moves (moveBlocks /
// relocateBlocks). Follows the 3-phase store write rule: persist and promote incoming bodies first,
// prune removed bare links against persisted rows, and finalize SaveContentResult receipts last.

import { newId } from '../core/id';
import { contentVersion } from '../core/version';
import {
  END_OF_BODY,
  appendBlocks,
  blockIdsIn,
  chipIdsIn,
  movedIds,
  putBlocks,
  retargetBlockChips,
  retargetBodyChips,
  takeBlocks,
  type BlockPlace,
} from '../core/blockMove';
import { extractChips, extractPlainText, getDisplayName, parseContent, rewriteChips, type ChipRef, type JSONNode } from '../core/tiptap';
import type { EntityRow } from './backend';
import { restoreFromChip, softDeleteCascade, type IncomingChips } from './cascades';
import type { GraphTx } from './graphTx';
import {
  EntityNotFoundError,
  MoveBlocksError,
  StateChangedError,
  type MoveBlocksInput,
  type MoveBlocksResult,
  type RelocateBlocksInput,
  type SaveContentResult,
} from './interface';
import { isActive, isBareLink } from './lifecycle';
import { hostSlot, isActiveId, newNoteRow, promoteIfUpgraded, rolesOf, writeChipLink } from './storeHelpers';

/** Persist `content` as `entity`'s body and reconcile its chips with the graph. */
export async function writeBody(
  tx: GraphTx,
  now: () => number,
  entity: EntityRow,
  content: string,
  deferPrune?: string[],
): Promise<SaveContentResult> {
  const entityId = entity.id;
  const result: SaveContentResult = {
    content,
    remapped: [],
    created: [],
    restored: [],
    softDeleted: [],
    unresolved: [],
  };
  const unresolved = new Set<string>();
  const chips = extractChips(content);
  const incoming: IncomingChips = { hostId: entityId, relationIds: new Set(chips.map((chip) => chip.relationId)) };
  // Links this body owns: by hostId, never by role name (renaming 'source' must not disown it).
  const sourcedHere = new Set((await tx.queryEntities({ hostId: entityId })).map((row) => row.id));
  const bound = new Set<string>();
  const patches = new Map<number, Partial<ChipRef>>();
  const seenPerId = new Map<string, number>();

  const remapChip = async (chip: ChipRef, occurrence: number, nth: number) => {
    const relId = chip.relationId;
    if (!(await isActiveId(tx, chip.targetId))) {
      if (relId) unresolved.add(relId);
      return;
    }
    const newRelId = newId();
    if (!writeChipLink(tx, now, newRelId, entity, chip)) unresolved.add(newRelId);
    result.created.push(newRelId);
    result.remapped.push({ occurrence, nth, from: relId, to: newRelId });
    patches.set(occurrence, { relationId: newRelId });
    bound.add(newRelId);
  };

  for (const [occurrence, chip] of chips.entries()) {
    const relId = chip.relationId;
    const nth = seenPerId.get(relId) ?? 0;
    seenPerId.set(relId, nth + 1);

    if (relId && !bound.has(relId)) {
      const rel = await tx.getEntity(relId);
      if (!rel) {
        // Relation row is gone entirely: recreate it under the same id so the chip stays valid.
        if (await isActiveId(tx, chip.targetId)) {
          if (!writeChipLink(tx, now, relId, entity, chip)) unresolved.add(relId);
          result.created.push(relId);
          bound.add(relId);
        } else {
          unresolved.add(relId);
        }
        continue;
      }
      // If a cascade restored the first occurrence meanwhile, this one is a duplicate.
      const restoredSinceFirst = unresolved.has(relId) && isActive(rel);
      if (rel.kind === 'relation' && sourcedHere.has(relId) && !restoredSinceFirst) {
        if (isActive(rel)) {
          bound.add(relId);
        } else if (rel.deleteCause === 'chip' && (await restoreFromChip(tx, now, rel, incoming))) {
          result.restored.push(relId);
          bound.add(relId);
        } else {
          unresolved.add(relId); // deleted by the user or by cascade: chip renders broken
        }
        continue;
      }
      // Fall through to a new link for a paste or duplicate.
    }

    // Pasted from elsewhere, duplicated within this body, or missing a relationId.
    await remapChip(chip, occurrence, nth);
  }

  // A later chip can restore the target of an earlier chip, bringing its link back too.
  const lateRestored = new Map<string, number>();
  for (const relId of unresolved) {
    if (!sourcedHere.has(relId) || bound.has(relId) || !(await isActiveId(tx, relId))) continue;
    unresolved.delete(relId);
    bound.add(relId);
    result.restored.push(relId);
    if (seenPerId.get(relId)! > 1) lateRestored.set(relId, 0);
  }
  // In [K, K, L] both Ks were broken until L returned. Only the first owns K.
  if (lateRestored.size) {
    for (const [occurrence, chip] of chips.entries()) {
      const nth = lateRestored.get(chip.relationId);
      if (nth === undefined) continue;
      lateRestored.set(chip.relationId, nth + 1);
      if (nth > 0 && !patches.has(occurrence)) await remapChip(chip, occurrence, nth);
    }
    result.remapped.sort((a, b) => a.occurrence - b.occurrence);
  }

  result.content = rewriteChips(content, patches);
  // A restore cascade may have touched this row. Saving only its body preserves any deletion.
  const current = (await tx.getEntity(entityId))!;
  tx.putEntity({
    ...current,
    content: result.content,
    plainText: extractPlainText(result.content),
    updatedAt: now(),
  });
  await promoteIfUpgraded(tx, entityId); // relation notes are an upgrade

  // Slot-loss cascades must see the new annotation and promotion, even across a move.
  const removed = deferPrune ?? [];
  for (const relId of sourcedHere) {
    if (!bound.has(relId)) removed.push(relId);
  }
  if (!deferPrune) {
    result.softDeleted.push(...(await pruneRemovedBareLinks(tx, now, removed)));
    await finalizeBodyReceipt(tx, result, unresolved);
  }
  return result;
}

/** Pruning can take down a link we just bound, restored or created. Read the patched body in order. */
export async function finalizeBodyReceipt(
  tx: GraphTx,
  result: SaveContentResult,
  unresolved: ReadonlySet<string>,
): Promise<void> {
  const chipIds = [...new Set(extractChips(result.content).map((chip) => chip.relationId).filter(Boolean))];
  const ids = [...new Set([...chipIds, ...result.restored])];
  const rows = await tx.getEntities(ids);
  const active = new Set(ids.filter((_, i) => isActive(rows[i])));
  result.restored = result.restored.filter((id) => active.has(id));
  // A foreign link can still be active even though its missing target prevented a paste.
  result.unresolved = chipIds.filter((id) => unresolved.has(id) || !active.has(id));
}

export async function pruneRemovedBareLinks(
  tx: GraphTx,
  now: () => number,
  relIds: readonly string[],
): Promise<string[]> {
  const softDeleted: string[] = [];
  for (const relId of relIds) {
    const rel = await tx.getEntity(relId);
    if (!rel || rel.kind !== 'relation' || rel.linkOrigin !== 'inline' || !isActive(rel)) continue;
    if (isBareLink(rel, await rolesOf(tx, relId))) {
      await softDeleteCascade(tx, relId, 'chip', now());
      softDeleted.push(relId);
    }
  }
  return softDeleted;
}

/**
 * A save made from an older body than the one stored (another window saved meanwhile): the stored
 * body stays, and this one becomes a new note, "<name> (conflict copy)", whose chips get links of
 * their own (as pasted chips do). Nothing is lost and nothing is merged.
 */
export async function saveConflictCopy(
  tx: GraphTx,
  now: () => number,
  entity: EntityRow,
  content: string,
): Promise<SaveContentResult> {
  const copy = { ...newNoteRow(now, newId(), `${getDisplayName(entity)} (conflict copy)`), folderId: entity.folderId ?? null };
  tx.putEntity(copy);
  const result = await writeBody(tx, now, copy, content);
  return { ...result, content: entity.content, remapped: [], conflictCopyId: copy.id };
}

/** A link removed from either body can be the other relation's last active member. */
export async function writeMovedBodies(
  tx: GraphTx,
  now: () => number,
  from: EntityRow,
  fromContent: string,
  toId: string,
  toContent: string,
): Promise<{ fromContent: string; toContent: string }> {
  const removed: string[] = [];
  const source = await writeBody(tx, now, from, fromContent, removed);
  const destination = await writeBody(tx, now, (await tx.getEntity(toId))!, toContent, removed);
  await pruneRemovedBareLinks(tx, now, removed);
  // Neither caller returns SaveContentResult (restored/unresolved); only persisted content is returned.
  return { fromContent: source.content, toContent: destination.content };
}

/**
 * `blocks` go from `fromId` to `toId`, leaving the body `left`: the links their chips make and the links
 * to them go with them. Returns how the two bodies and the blocks must change to match.
 */
export async function moveLinks(tx: GraphTx, fromId: string, toId: string, left: JSONNode, blocks: readonly JSONNode[]) {
  // What is still in the body left behind stays (a block or chip id can only be in one place).
  const staying = blockIdsIn([left]);
  const blockIds = new Set([...blockIdsIn(blocks)].filter((id) => !staying.has(id)));
  const chipsStaying = chipIdsIn([left]);

  // The links the moved chips make: their chips are in `to` now, so `to` holds them, as their source.
  for (const relId of chipIdsIn(blocks)) {
    if (chipsStaying.has(relId)) continue;
    const rel = await tx.getEntity(relId);
    if (!rel || rel.kind !== 'relation' || rel.hostId !== fromId) continue;
    tx.putEntity({ ...rel, hostId: toId });
    const source = hostSlot(await rolesOf(tx, relId), fromId);
    if (source) tx.putRole({ ...source, targetId: toId }, source);
  }

  // The links to the moved blocks point into `to` now, and so do their chips, wherever they are.
  const hosts = new Set<string>();
  for (const role of await tx.queryRoles({ targetId: fromId })) {
    if (!role.targetBlockId || !blockIds.has(role.targetBlockId)) continue;
    tx.putRole({ ...role, targetId: toId }, role);
    const hostId = (await tx.getEntity(role.relationId))?.hostId;
    if (hostId && hostId !== fromId && hostId !== toId) hosts.add(hostId);
  }
  const retarget = (content: string) => retargetBodyChips(content, fromId, toId, blockIds);
  for (const row of await tx.getEntities([...hosts])) {
    if (!row) continue;
    const content = retarget(row.content);
    // Not an edit of that note: its date stays, so the list order doesn't change.
    if (content !== row.content) tx.putEntity({ ...row, content, plainText: extractPlainText(content) });
  }
  return { body: retarget, block: (block: JSONNode) => retargetBlockChips(block, fromId, toId, blockIds) };
}

export async function moveBlocksTx(
  tx: GraphTx,
  now: () => number,
  { fromId, toId, blocks, fromContent, baseVersions }: MoveBlocksInput,
): Promise<MoveBlocksResult> {
  if (blocks.length === 0) throw new Error('No blocks to move');
  if (fromId === toId) throw new MoveBlocksError('A block moves to another note, not to the one it is in.');
  const [from, to] = await tx.getEntities([fromId, toId]);
  if (!from) throw new EntityNotFoundError(fromId);
  if (!to) throw new EntityNotFoundError(toId);
  if (!isActive(from)) throw new MoveBlocksError('This note is in the Trash. Nothing was moved.');
  if (!isActive(to)) throw new MoveBlocksError(`“${getDisplayName(to)}” is in the Trash. Nothing was moved.`);
  if (!baseVersions.includes(contentVersion(from.content))) {
    throw new MoveBlocksError('This note was changed in another tab or window. Nothing was moved.');
  }
  const left = parseContent(fromContent);
  if (!left) throw new Error('The body left behind is not a document');
  const moving = await moveLinks(tx, fromId, toId, left, blocks);
  const toContent = appendBlocks(moving.body(to.content), blocks.map(moving.block));
  if (toContent === null) throw new MoveBlocksError(`“${getDisplayName(to)}” can't be added to. Nothing was moved.`);
  const blockIds = movedIds(blocks);
  const place = takeBlocks(from.content, blockIds)?.place ?? END_OF_BODY;
  const saved = await writeMovedBodies(tx, now, from, moving.body(fromContent), toId, toContent);
  return { ...saved, blockIds, place };
}

export async function relocateBlocksTx(
  tx: GraphTx,
  now: () => number,
  { fromId, toId, blockIds, place }: RelocateBlocksInput,
): Promise<{ place: BlockPlace }> {
  const [from, to] = await tx.getEntities([fromId, toId]);
  if (!from || !to || !isActive(from) || !isActive(to)) throw new StateChangedError([fromId, toId]);
  const taken = takeBlocks(from.content, blockIds);
  if (!taken) throw new StateChangedError([fromId]);
  const moving = await moveLinks(tx, fromId, toId, taken.left, taken.blocks.map(({ node }) => node));
  const toContent = putBlocks(
    moving.body(to.content),
    taken.blocks.map(({ node, list }) => ({ node: moving.block(node), list })),
    place,
  );
  if (toContent === null) throw new StateChangedError([toId]);
  await writeMovedBodies(tx, now, from, moving.body(JSON.stringify(taken.left)), toId, toContent);
  return { place: taken.place };
}
