// What a right-click in the list and in the Trash offers (T1.17, docs/architecture/menus.md). Pure. Each
// action runs what the button for it runs (EntityRows.tsx, TrashView.tsx).

import type { EntitySummary, Folder } from '../core/types';
import type { MenuItem } from '../ui/menu';

/** What was clicked, by id: a row can move, or its item change, while the menu is open. */
export type ListMenuTarget = { kind: 'entity'; id: string } | { kind: 'folder'; id: string } | { kind: 'space' };

export type EntityAction = 'open' | 'show-on-board' | 'pin' | 'unpin' | 'move' | 'delete';
export type FolderAction = 'toggle' | 'new-note' | 'new-folder' | 'rename' | 'move' | 'delete';
export type SpaceAction = 'new-note' | 'new-relation' | 'new-folder';
export type TrashAction = 'restore' | 'purge';

export function entityMenu({ pinnedAt }: Pick<EntitySummary, 'pinnedAt'>): Array<MenuItem<EntityAction>> {
  return [
    { action: 'open', label: 'Open' },
    { action: 'show-on-board', label: 'Show on the whiteboard' },
    // Two actions, not a switch: what was read is what is done, if another window changes it meanwhile.
    pinnedAt === null ? { action: 'pin', label: 'Pin to the top' } : { action: 'unpin', label: 'Unpin' },
    { action: 'move', label: 'Move to folder…' },
    { action: 'delete', label: 'Delete', danger: true, separated: true },
  ];
}

export function folderMenu(open: boolean): Array<MenuItem<FolderAction>> {
  return [
    { action: 'toggle', label: open ? 'Close' : 'Open' },
    { action: 'new-note', label: 'New note in it', separated: true },
    { action: 'new-folder', label: 'New folder in it' },
    { action: 'rename', label: 'Rename', hint: 'F2', separated: true },
    { action: 'move', label: 'Move to folder…' },
    { action: 'delete', label: 'Delete the folder (its notes stay)', danger: true, separated: true },
  ];
}

export const SPACE_MENU: ReadonlyArray<MenuItem<SpaceAction>> = [
  { action: 'new-note', label: 'New note' },
  { action: 'new-relation', label: 'New relation' },
  { action: 'new-folder', label: 'New folder' },
];

/** `busy`: a restore or a permanent delete is still running, and the buttons do nothing either. */
export function trashMenu(busy: boolean): Array<MenuItem<TrashAction>> {
  return [
    { action: 'restore', label: 'Restore', disabled: busy },
    { action: 'purge', label: 'Delete forever…', danger: true, separated: true, disabled: busy },
  ];
}

export interface ListMenuData {
  entities: readonly EntitySummary[];
  folders: readonly Folder[];
}

/** What the menu is for, as it is now; null when it is gone (deleted, or in another window) and the menu closes. */
export function menuSubject(
  target: ListMenuTarget,
  { entities, folders }: ListMenuData,
): { kind: 'entity'; entity: EntitySummary } | { kind: 'folder'; folder: Folder } | { kind: 'space' } | null {
  if (target.kind === 'space') return target;
  if (target.kind === 'entity') {
    const entity = entities.find(({ id }) => id === target.id);
    return entity ? { kind: 'entity', entity } : null;
  }
  const folder = folders.find(({ id }) => id === target.id);
  return folder ? { kind: 'folder', folder } : null;
}
