// A relation's member swapped for another, and a plain link taken out with its chip or put back
// (docs/architecture/lifecycle-rules.md#swapping-a-member-removing-a-link). Each is one write: the slots and
// the note that shows the link never disagree.

import { putChipsBack, retargetChips, takeChips } from '../core/chipEdits';
import { extractChips, extractPlainText, getDisplayName, type ChipRef } from '../core/tiptap';
import { ROLE_TARGET, type RelationRole } from '../core/types';
import { writeBody } from './bodyWrites';
import { restoreCascade, softDeleteCascade } from './cascades';
import type { GraphTx } from './graphTx';
import { MemberError, StateChangedError, type RemovedLink, type SwapMemberInput, type SwapMemberOptions, type SwappedMember } from './interface';
import { isActive, isBareLink, shouldAutoDelete } from './lifecycle';
import { countActive, hostSlot, isActiveId, putNewNote, rolesOf } from './storeHelpers';

const pointsAt = (role: RelationRole, targetId: string, blockId: string | null | undefined) =>
  role.targetId === targetId && (role.targetBlockId || null) === (blockId || null);

/**
 * The slot a chip shows. Several can point where it does (a self-link, two members alike): then it is the
 * link's own second one, by its place, its name, or as the one the chip's note doesn't hold.
 */
function chipSlot(roles: readonly RelationRole[], chip: ChipRef, hostId: string): RelationRole | undefined {
  const shown = roles.filter((slot) => pointsAt(slot, chip.targetId, chip.targetBlockId));
  const held = hostSlot(roles, hostId);
  return shown.find(({ sortOrder }) => sortOrder === 1) ?? shown.find(({ roleName }) => roleName === ROLE_TARGET) ?? shown.find(({ id }) => id !== held?.id);
}

export async function swapMemberTx(
  tx: GraphTx,
  now: () => number,
  roleId: string,
  { targetId, targetBlockId = null, newTarget }: SwapMemberInput,
  { expect, allowDeletedTarget, deleteReplaced, restoreTarget }: SwapMemberOptions,
  titleStamp: number,
): Promise<SwappedMember> {
  const role = await tx.getRole(roleId);
  const rel = role && (await tx.getEntity(role.relationId));
  if (!role || !rel || !isActive(rel) || (expect && !pointsAt(role, expect.targetId, expect.targetBlockId))) throw new StateChangedError([roleId]);
  const roles = await rolesOf(tx, rel.id);
  const bare = isBareLink(rel, roles);
  const host = rel.hostId ? await tx.getEntity(rel.hostId) : null;
  // Its text can't follow into another note: moving the block there is what does that.
  if (bare && host && hostSlot(roles, host.id)?.id === role.id) {
    throw new MemberError(`“${getDisplayName(host)}” holds the [[ ]] of this link, so it can’t be swapped. Give the link a title, notes or a custom role first.`);
  }
  if (newTarget) await putNewNote(tx, now, targetId, newTarget.title, titleStamp);
  if (restoreTarget) await restoreCascade(tx, now, targetId);
  const target = await tx.getEntity(targetId);
  if (!target || (!isActive(target) && !allowDeletedTarget)) throw new StateChangedError([targetId]);
  if (pointsAt(role, targetId, targetBlockId)) return { replaced: role, hostId: null };

  const swapped = { ...role, targetId, targetBlockId: targetBlockId || null };
  tx.putRole(swapped, role);
  await tx.updateEntity(rel.id, { updatedAt: now() });
  // The chip follows the slot it shows, and only that one. A link whose member was removed may show none.
  const chip = host && extractChips(host.content).find(({ relationId }) => relationId === rel.id);
  const follows = host && chip && chipSlot(roles, chip, host.id)?.id === role.id;
  if (follows) {
    const content = retargetChips(host.content, rel.id, { targetId, targetBlockId: targetBlockId || null });
    tx.putEntity({ ...host, content, plainText: extractPlainText(content), updatedAt: now() });
  }
  if (deleteReplaced) await softDeleteCascade(tx, role.targetId, 'user', now());
  // An undo can bring back a member that is in the Trash: a bare link needs both ends, any other relation one.
  const left = await rolesOf(tx, rel.id);
  if (!(await isActiveId(tx, rel.id)) || shouldAutoDelete(rel, left, await countActive(tx, left))) throw new StateChangedError([rel.id]);
  return { replaced: role, hostId: follows ? host.id : null };
}

export async function removeLinkTx(tx: GraphTx, now: () => number, relationId: string): Promise<RemovedLink> {
  const rel = await tx.getEntity(relationId);
  if (!rel || !isActive(rel) || !isBareLink(rel, await rolesOf(tx, relationId))) throw new StateChangedError([relationId]);
  const host = rel.hostId ? await tx.getEntity(rel.hostId) : null;
  const taken = host && takeChips(host.content, relationId);
  if (!host || !taken) {
    await softDeleteCascade(tx, relationId, 'user', now()); // no text shows it
    return { relationId, hostId: null, edits: [] };
  }
  await writeBody(tx, now, host, taken.content);
  return { relationId, hostId: host.id, edits: taken.edits };
}

export async function restoreLinkTx(tx: GraphTx, now: () => number, { relationId, hostId, edits }: RemovedLink): Promise<void> {
  const rel = await tx.getEntity(relationId);
  if (!rel || isActive(rel)) throw new StateChangedError([relationId]);
  if (hostId === null) {
    if (rel.deleteCause !== 'user') throw new StateChangedError([relationId]);
    await restoreCascade(tx, now, relationId);
  } else {
    const host = await tx.getEntity(hostId);
    const content = host && putChipsBack(host.content, edits);
    if (!host || !content) throw new StateChangedError([hostId]);
    await writeBody(tx, now, host, content);
  }
  // Either end can be in the Trash by now: a chip that reads as broken is no undo.
  if (!(await isActiveId(tx, relationId))) throw new StateChangedError([relationId]);
}
