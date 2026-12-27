// Undo steps for the Inspector's member edits: removing a member, adding one, swapping one, renaming
// a role, removing a plain link
// (T1.10 part 2, docs/architecture/undo.md). Each undo and redo says what it expects to find, and
// the store refuses it in the same write if that has changed since (another window, the Trash).

import type { RelationRole } from '../core/types';
import { StateChangedError, type IGraphStore, type LinkRoleInput, type RemovedLink, type RoleWithTarget, type SwapMemberInput, type SwappedMember } from '../store/interface';
import type { UndoStep } from '../ui/undoHistory';
import { quoted } from '../ui/entitySteps';
import { restoredSlot } from './connections';

type Store = Pick<IGraphStore, 'linkRole' | 'unlinkRole' | 'patchRole'>;
/** Runs a write with the open editors held (changeBodies): these steps change a note's text. */
type Change = (write: () => Promise<void>, options?: { startOver: boolean }) => Promise<void>;

/**
 * A member swapped, now, by undo or by redo: a link's target changes. An editor's history can hold the `[[ ]]` as it
 * was, also one deleted since, so every open editor starts over (decision #137).
 */
export async function swapInNotes(change: Change, write: () => Promise<SwappedMember>): Promise<SwappedMember> {
  let swapped!: SwappedMember;
  await change(async () => void (swapped = await write()), { startOver: true });
  return swapped;
}

/**
 * A removed member: undo puts the slot back as `removal` (the remove's own write) found it stored,
 * not as the Inspector last showed it (a rename just before may not have reloaded), and the
 * relation too if the removal auto-deleted it, in one write; redo removes it again.
 */
export function removedMemberStep(store: Store, role: RoleWithTarget, removal: Promise<RelationRole | null>, name: string): UndoStep {
  const removed = async () => {
    const slot = await removal;
    if (!slot) throw new StateChangedError([role.id]); // it was gone already: nothing to put back
    return slot;
  };
  return {
    label: `Removed ${quoted(name)} from the relation`,
    what: `the removal of ${quoted(name)}`,
    ids: [role.relationId, role.targetId],
    undo: async () => {
      await store.linkRole({ ...restoredSlot(await removed()), undoing: true });
    },
    redo: async () => {
      await store.unlinkRole(role.id, { expect: { roleName: (await removed()).roleName } });
    },
  };
}

/**
 * An added member (`slot`, with its id), and the note "+ Add node" made for it, if any: undo takes
 * the slot back, leaving the relation as it was, and sends that note to the Trash; redo brings
 * both back under the same ids. Each is one write, so a step that is refused or fails changes
 * neither. The slot decides whether it is refused: a note already in the Trash, or already back, is
 * left as it is.
 */
export function addedMemberStep(store: Store, slot: LinkRoleInput & { id: string }, name: string, createdId: string | null): UndoStep {
  const madeTarget = createdId !== null;
  return {
    label: `Added ${quoted(name)} to the relation`,
    what: `adding ${quoted(name)}`,
    ids: [slot.relationId, slot.targetId],
    undo: async () => {
      const { roleName, targetId, targetBlockId = null } = slot;
      await store.unlinkRole(slot.id, { expect: { roleName, targetId, targetBlockId }, undoingAdd: true, deleteTarget: madeTarget });
    },
    redo: async () => {
      await store.linkRole({ ...slot, undoing: true, restoreTarget: madeTarget });
    },
  };
}

/** A role renamed from `from` to `to`: undo and redo rename it back and forth. */
export function renamedRoleStep(store: Store, role: Pick<RoleWithTarget, 'id' | 'relationId' | 'targetId'>, from: string, to: string): UndoStep {
  return {
    label: `Renamed the role ${quoted(from)} to ${quoted(to)}`,
    what: `the rename of the role ${quoted(from)}`,
    ids: [role.relationId, role.targetId],
    undo: async () => {
      await store.patchRole(role.id, { roleName: from }, { expect: { roleName: to } });
    },
    redo: async () => {
      await store.patchRole(role.id, { roleName: to }, { expect: { roleName: from } });
    },
  };
}

/**
 * A member swapped for `to`: undo and redo swap it back and forth, with the `[[ ]]` that shows it. A note made for
 * the swap goes to the Trash and comes back in the same write.
 */
export function swappedMemberStep(
  store: Pick<IGraphStore, 'swapMember'>,
  role: Pick<RoleWithTarget, 'id' | 'relationId' | 'targetId'>,
  to: SwapMemberInput,
  done: Promise<SwappedMember>,
  names: { from: string; to: string },
  change: Change,
): UndoStep {
  const made = !!to.newTarget;
  const target = { targetId: to.targetId, targetBlockId: to.targetBlockId };
  const inNotes: string[] = [];
  done.then(({ hostId }) => hostId && inNotes.push(hostId), () => {});
  return {
    label: `Swapped ${quoted(names.from)} for ${quoted(names.to)}`,
    what: `the swap of ${quoted(names.from)}`,
    ids: [role.relationId, role.targetId, to.targetId],
    inNotes,
    undo: async () => {
      const { targetId, targetBlockId } = (await done).replaced;
      await swapInNotes(change, () => store.swapMember(role.id, { targetId, targetBlockId }, { expect: target, allowDeletedTarget: true, deleteReplaced: made }));
    },
    redo: async () => {
      const { targetId, targetBlockId } = (await done).replaced;
      await swapInNotes(change, () => store.swapMember(role.id, target, { expect: { targetId, targetBlockId }, restoreTarget: made }));
    },
  };
}

/** A plain link removed with its `[[ ]]`: undo puts both back, under the same id; redo removes them again. */
export function removedLinkStep(
  store: Pick<IGraphStore, 'removeLink' | 'restoreLink'>,
  roles: ReadonlyArray<Pick<RoleWithTarget, 'relationId' | 'targetId'>>,
  removal: Promise<RemovedLink>,
  name: string,
  change: Change,
): UndoStep {
  let removed = removal;
  const inNotes: string[] = [];
  removal.then(({ hostId }) => hostId && inNotes.push(hostId), () => {});
  return {
    label: `Removed the link ${quoted(name)}`,
    what: `the removal of the link ${quoted(name)}`,
    ids: [...new Set([roles[0].relationId, ...roles.map(({ targetId }) => targetId)])],
    inNotes,
    undo: async () => {
      const link = await removed;
      await change(() => store.restoreLink(link));
    },
    redo: async () => {
      const { relationId } = await removed;
      await change(async () => {
        removed = Promise.resolve(await store.removeLink(relationId));
      });
    },
  };
}
