// A relation's role slots: rename roles, open, swap or remove members, and "+ Add node" with a role.
// A right-click on a member opens its menu (inspectorMenu.ts, docs/architecture/menus.md).
// Renaming a role to anything but source/target, or adding a 3rd node, upgrades a bare link.

import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { newId } from '../core/id';
import type { Entity } from '../core/types';
import type { LinkItem } from '../editor/linkModel';
import { changeBodies } from '../editor/openEditors';
import { graphStore, type RoleWithTarget } from '../store';
import { MemberError, StateChangedError, type SwapMemberInput } from '../store/interface';
import { ContextMenu } from '../ui/ContextMenu';
import { openingOf, overSelectedText, type MenuOpening } from '../ui/menu';
import { UserNotice } from '../ui/notice';
import type { RecordUndo } from '../ui/undoHistory';
import { DEFAULT_ROLE, chipHolder, isBare, isBlockMissing, memberName, newMemberInput, relationName, suggestRoleNames } from './connections';
import { memberMenu, type MemberAction } from './inspectorMenu';
import { addedMemberStep, removedLinkStep, removedMemberStep, renamedRoleStep, swappedMemberStep, swapInNotes } from './memberSteps';
import { NodePicker } from './NodePicker';
import { RoleInput } from './RoleInput';

interface RelationMembersProps {
  relation: Entity;
  roles: RoleWithTarget[];
  /** Open a node; with a block, show that block (a block link). */
  onOpen: (id: string, blockId?: string | null) => void;
  onError: (error: unknown) => void;
  /** Each member edit is an undo step (T1.10, docs/architecture/undo.md). */
  onUndoable: RecordUndo;
}

/** Runs a write that changes a note's text with the open editors held, and gives what it returns. */
async function changing<T>(write: () => Promise<T>): Promise<T> {
  let result!: T;
  await changeBodies(graphStore, async () => {
    result = await write();
  });
  return result;
}
const change = (write: () => Promise<void>, options?: { startOver: boolean }) => changeBodies(graphStore, write, options);

export function RelationMembers({ relation, roles, onOpen, onError, onUndoable }: RelationMembersProps) {
  const roleNames = suggestRoleNames(roles);
  const bare = isBare(relation);
  const holder = chipHolder(relation, roles);

  const refused = (error: unknown) => {
    if (error instanceof MemberError) onError(new UserNotice(error.message));
    else if (error instanceof StateChangedError) onError(new UserNotice('This has changed since, in another window or in the Trash. Nothing was changed.'));
    else onError(error);
  };

  /** A plain link goes whole, with its [[ ]]. */
  const removeLink = () => {
    const removal = changing(() => graphStore.removeLink(relation.id));
    onUndoable(removedLinkStep(graphStore, roles, removal, relationName(relation, roles), change), removal, { toast: true });
    removal.catch(async (error: unknown) => {
      // The second click of a double-click finds it gone.
      const gone = error instanceof StateChangedError && (await graphStore.getEntity(relation.id).catch(() => null))?.deletedAt != null;
      if (!gone) refused(error);
    });
  };

  const removeMember = (role: RoleWithTarget) => {
    const removal = graphStore.unlinkRole(role.id);
    // A second click before the row goes (a double-click) finds nothing to remove: no step for it.
    const removed = removal.then((slot) => {
      if (!slot) throw new Error('Already removed');
      return slot;
    });
    onUndoable(removedMemberStep(graphStore, role, removal, memberName(role)), removed, { toast: true });
    removal.catch(onError);
  };

  const remove = (role: RoleWithTarget) => (bare ? removeLink() : removeMember(role));

  /** The slot whose picker is open. */
  const [swapping, setSwapping] = useState<string | null>(null);
  const swapButton = (roleId: string) => list.current?.querySelector<HTMLElement>(`li[data-role-id="${CSS.escape(roleId)}"] .member-swap`);
  const cancelSwap = () => {
    // Esc: the focus goes back to ⇄. Left with the mouse or Tab, it is elsewhere already.
    if (swapping && document.activeElement?.closest('.node-picker')) swapButton(swapping)?.focus();
    setSwapping(null);
  };
  const swap = (role: RoleWithTarget, picked: LinkItem) => {
    swapButton(role.id)?.focus(); // Ctrl+Z is then the swap's
    setSwapping(null);
    const targetId = picked.kind === 'create' ? newId() : picked.entity.id;
    const { targetBlockId = null } = newMemberInput(relation.id, picked, targetId, '');
    if (targetId === role.targetId && targetBlockId === (role.targetBlockId || null)) return;
    const to: SwapMemberInput = { targetId, targetBlockId, ...(picked.kind === 'create' ? { newTarget: { title: picked.title } } : {}) };
    const done = swapInNotes(change, () => graphStore.swapMember(role.id, to));
    const names = { from: memberName(role), to: picked.kind === 'create' ? picked.title : picked.name };
    onUndoable(swappedMemberStep(graphStore, role, to, done, names, change), done, { toast: true });
    done.catch(refused);
  };

  const list = useRef<HTMLUListElement>(null);
  /** The right-click menu, by the id of the slot it is for. */
  const [menu, setMenu] = useState<{ roleId: string; opening: MenuOpening } | null>(null);
  const menuRole = menu && roles.find(({ id }) => id === menu.roleId);
  if (menu && !menuRole) setMenu(null); // removed in another window, or another relation is shown
  const closeMenu = useCallback(() => setMenu(null), []);
  const nearMenu = useCallback(() => list.current, []);
  const onContextMenu = (event: MouseEvent) => {
    const clicked = event.target as Element;
    if (clicked.closest('.role-combobox') || overSelectedText(event)) return; // text: the system's menu
    const roleId = clicked.closest<HTMLElement>('li[data-role-id]')?.dataset.roleId;
    if (!roleId) return;
    event.preventDefault();
    setMenu({ roleId, opening: openingOf(event) });
  };
  const onPick = (role: RoleWithTarget, action: MemberAction) => {
    if (action === 'open') onOpen(role.targetId, role.targetBlockId);
    else if (action === 'remove') remove(role);
    else if (action === 'swap') setSwapping(role.id);
    else {
      const field = list.current?.querySelector<HTMLInputElement>(`li[data-role-id="${CSS.escape(role.id)}"] .role-input`);
      field?.focus();
      field?.select();
    }
  };

  return (
    <section className="inspector-section" aria-label="Members">
      <h3 className="section-title">
        Members <span className="count">{roles.length}</span>
      </h3>
      {roles.length === 0 ? (
        <p className="muted small">No members yet. Add a node below.</p>
      ) : (
        <ul className="member-list" ref={list} onContextMenu={onContextMenu}>
          {roles.map((role) => (
            <li key={role.id} data-role-id={role.id} className={['member-row', role.active ? '' : 'inactive', role.id === menu?.roleId ? 'menu-target' : ''].join(' ').trim()}>
              <RoleNameInput role={role} suggestions={roleNames} onError={onError} onUndoable={onUndoable} />
              <button
                className="link-button member-name"
                onClick={() => onOpen(role.targetId, role.targetBlockId)}
                disabled={!role.target}
                title={role.target ? `Open “${memberName(role)}”` : undefined}
              >
                {memberName(role)}
              </button>
              {!role.active && role.target && <span className="badge-deleted">deleted</span>}
              {role.active && isBlockMissing(role) && <span className="badge-deleted">block removed</span>}
              <button
                className="icon-button small member-swap"
                onClick={() => setSwapping(role.id)}
                disabled={role.id === holder?.id}
                title={role.id === holder?.id ? 'The [[ ]] of this link is in this note, so it stays' : 'Swap for another note'}
                aria-label={`Swap ${memberName(role)}`}
              >
                ⇄
              </button>
              <button
                className="icon-button small"
                onClick={() => remove(role)}
                title={bare ? 'Remove the link and its [[ ]]' : 'Remove from relation'}
                aria-label={bare ? `Remove the link to ${memberName(role)}` : `Remove ${memberName(role)}`}
              >
                ×
              </button>
              {role.id === swapping && role.id !== holder?.id && (
                <NodePicker
                  label={`Swap ${memberName(role)} for`}
                  excludeId={relation.id}
                  picked={null}
                  onPick={(item) => item && swap(role, item)}
                  onSubmit={() => {}}
                  onError={onError}
                  onCancel={cancelSwap}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {menu && menuRole && (
        <ContextMenu
          label={`Menu of ${memberName(menuRole)}`}
          opening={menu.opening}
          near={nearMenu}
          items={memberMenu({ missing: !menuRole.target, bare, fixed: menuRole.id === holder?.id })}
          onPick={(action) => onPick(menuRole, action)}
          onClose={closeMenu}
        />
      )}
      {holder && (
        <p className="muted small">
          The [[ ]] of this link is in “{memberName(holder)}”, so that end can’t be swapped. Once the link has a title, notes, another
          node or a custom role, it can.
        </p>
      )}
      <AddMember relation={relation} suggestions={roleNames} onError={onError} onUndoable={onUndoable} />
    </section>
  );
}

interface RoleNameInputProps {
  role: RoleWithTarget;
  suggestions: readonly string[];
  onError: (e: unknown) => void;
  onUndoable: RecordUndo;
}

function RoleNameInput({ role, suggestions, onError, onUndoable }: RoleNameInputProps) {
  // The field shows the stored name, except while the user types (`draft`) and, after a commit,
  // the name just written until the Inspector reloads (a newer `role`). Then it is the store's
  // again, even when an undo landed in between and put back the very name `role` had: an input
  // keyed by that name would keep showing the undone one.
  const [draft, setDraft] = useState<string | null>(null);
  const [written, setWritten] = useState<{ name: string; base: RoleWithTarget } | null>(null);
  const stored = written?.base === role ? written.name : role.roleName;
  const value = draft ?? stored;
  // The newest text, so a commit right after picking a suggestion doesn't use a stale value; null
  // once committed, so the blur after a pick writes (and records) nothing more.
  const latest = useRef<string | null>(null);
  const update = (next: string) => {
    latest.current = next;
    setDraft(next);
  };
  const discard = () => {
    latest.current = null;
    setDraft(null);
  };
  const commit = () => {
    const typed = latest.current?.trim();
    discard();
    if (!typed || typed === stored) return; // a role name is required
    setWritten({ name: typed, base: role });
    const done = graphStore.patchRole(role.id, { roleName: typed });
    onUndoable(renamedRoleStep(graphStore, role, stored, typed), done);
    done.catch((e) => {
      setWritten(null);
      onError(e);
    });
  };
  return (
    <RoleInput
      className="role-input"
      value={value}
      onChange={update}
      suggestions={suggestions}
      onPick={commit}
      aria-label={`Role of ${memberName(role)}`}
      title="Rename the role"
      size={Math.max(4, Math.min(value.length, 12))}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        if (e.key === 'Escape') {
          discard();
          e.currentTarget.blur();
        }
      }}
    />
  );
}

interface AddMemberProps {
  relation: Entity;
  suggestions: readonly string[];
  onError: (e: unknown) => void;
  onUndoable: RecordUndo;
}

function AddMember({ relation, suggestions, onError, onUndoable }: AddMemberProps) {
  const [picked, setPicked] = useState<LinkItem | null>(null);
  const [roleName, setRoleName] = useState('');
  const [busy, setBusy] = useState(false);
  const [pickerKey, setPickerKey] = useState(0);

  const add = async () => {
    if (!picked || busy) return;
    setBusy(true);
    try {
      // The ids are made here, so the undo step knows them before the writes land.
      const targetId = picked.kind === 'create' ? newId() : picked.entity.id;
      const createdId = picked.kind === 'create' ? targetId : null;
      const slot = { ...newMemberInput(relation.id, picked, targetId, roleName), id: newId() };
      const done = graphStore.linkRole(picked.kind === 'create' ? { ...slot, newTarget: { title: picked.title } } : slot);
      onUndoable(addedMemberStep(graphStore, slot, picked.kind === 'create' ? picked.title : picked.name, createdId), done, { toast: true });
      await done;
      setPicked(null);
      setRoleName('');
      setPickerKey((k) => k + 1); // reset the picker's text
    } catch (e) {
      onError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="add-member"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <NodePicker key={pickerKey} excludeId={relation.id} picked={picked} onPick={setPicked} onSubmit={() => void add()} onError={onError} />
      <div className="add-member-row">
        <RoleInput
          className="field"
          wrapperClassName="role-field"
          value={roleName}
          onChange={setRoleName}
          suggestions={suggestions}
          showToggle
          placeholder={`Role (default “${DEFAULT_ROLE}”)`}
          aria-label="Role of the new node"
        />
        <button type="submit" disabled={!picked || busy}>
          + Add node
        </button>
      </div>
    </form>
  );
}
