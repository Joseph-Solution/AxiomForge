// What the list shows, in order: pinned items first, then the folders and the rest under their dates
// (T1.14, T1.16, docs/architecture/list.md). Pure: no React, no DOM.

import type { EntitySummary, Folder } from '../core/types';
import { repairFolders } from '../store/folders';
import type { JsonValue } from '../store/interface';

export type SortBy = 'edited' | 'created' | 'name';

export type ListSort = {
  by: SortBy;
  /** For a date, descending is newest first; for a name, ascending is A to Z. */
  descending: boolean;
};

export const LIST_SORT_KEY = 'listSort';
export const DEFAULT_SORT: ListSort = { by: 'edited', descending: true };

export const SORT_LABELS: Record<SortBy, string> = { edited: 'Last edited', created: 'Created', name: 'Name' };

/** Sorting by something else starts the way it is usually read: newest first, or A to Z. */
export const sortBy = (by: SortBy): ListSort => ({ by, descending: by !== 'name' });

export function directionLabel({ by, descending }: ListSort): string {
  if (by === 'name') return descending ? 'Z to A' : 'A to Z';
  return descending ? 'Newest first' : 'Oldest first';
}

/** A stored sort, or null if it isn't one (unset, or written by another version). */
export function parseSort(value: JsonValue | null): ListSort | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { by, descending } = value;
  if ((by !== 'edited' && by !== 'created' && by !== 'name') || typeof descending !== 'boolean') return null;
  return { by, descending };
}

/** The open folders, by id: kept with the database, so they are open after a restart (T1.16). */
export const OPEN_FOLDERS_KEY = 'openFolders';
export const NO_OPEN_FOLDERS: string[] = [];

/** Stored open folders, or null if they aren't (unset, or written by another version). */
export function parseOpenFolders(value: JsonValue | null): string[] | null {
  return Array.isArray(value) && value.every((id) => typeof id === 'string') ? (value as string[]) : null;
}

export type ListRow =
  /** `key`: unique in the list, as a label can repeat (each folder has its own "Today"). */
  | { kind: 'header'; label: string; depth: number; key: string }
  /** `count`: the items shown inside it when it is open, at any depth. */
  | { kind: 'folder'; folder: Folder; depth: number; open: boolean; count: number }
  /**
   * `position`: its place among the items, from 1; headers and folders don't count. `path`: its
   * folder, as "Work › Plans", where the list isn't a tree (a search, the pinned items); else null.
   */
  | { kind: 'item'; entity: EntitySummary; position: number; depth: number; path: string | null };

/** The folders as the list shows them (T1.16). */
export interface FolderView {
  /** The live ones. */
  folders: readonly Folder[];
  /** The ids of the open ones. */
  open: ReadonlySet<string>;
  /** A search: one list, without folders, each item with its folder's path. */
  flat: boolean;
}

export const NO_FOLDERS: FolderView = { folders: [], open: new Set(), flat: false };

const names = new Intl.Collator(undefined, { numeric: true });

/** The date an item is sorted and grouped by. Sorted by name, the list still shows when it was edited. */
export const dateOf = (entity: EntitySummary, by: SortBy) => (by === 'created' ? entity.createdAt : entity.updatedAt);

/** A new array. Equal names or dates are in a fixed order, so the list never shuffles by itself. */
export function sortEntities(entities: readonly EntitySummary[], { by, descending }: ListSort): EntitySummary[] {
  const way = descending ? -1 : 1;
  return [...entities].sort(
    by === 'name' ? (a, b) => way * (names.compare(a.name, b.name) || byId(a, b)) : (a, b) => way * (dateOf(a, by) - dateOf(b, by) || byId(a, b)),
  );
}

/** Adds to a key's list in place: copying it for each item made grouping quadratic. */
function pushTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Folders A to Z, whatever the order of the notes, as a file manager has them. */
export const byFolderName = (a: Folder, b: Folder) => names.compare(a.name, b.name) || byId(a, b);

/**
 * The live folders as a tree. One whose parent isn't among them is at the top level, and so is one
 * inside itself (the store never makes one: repairFolders), so no folder or note is ever out of sight.
 */
export function folderTree(live: readonly Folder[]) {
  const folders = repairFolders(live);
  const byIdMap = new Map(folders.map((folder) => [folder.id, folder]));
  const children = new Map<string | null, Folder[]>();
  for (const folder of folders) {
    const parent = folder.parentId !== null && byIdMap.has(folder.parentId) ? folder.parentId : null;
    pushTo(children, parent, folder);
  }
  for (const list of children.values()) list.sort(byFolderName);
  const place = (folderId: string | null | undefined): string | null => (folderId && byIdMap.has(folderId) ? folderId : null);
  /** "Work › Plans"; null at the top level. */
  const path = (folderId: string | null | undefined): string | null => {
    const parts: string[] = [];
    for (let at = place(folderId); at !== null; at = place(byIdMap.get(at)!.parentId)) parts.unshift(byIdMap.get(at)!.name);
    return parts.length > 0 ? parts.join(' › ') : null;
  };
  return { byId: byIdMap, children: (id: string | null) => children.get(id) ?? [], place, path };
}

/**
 * Every row of the list. Pinned items are first whatever the order, in that order among themselves.
 * Then the folders, each open one with what is in it, indented: its folders, then its items in the
 * order and date groups of the list. Then the items at the top level.
 */
export function listRows(entities: readonly EntitySummary[], sort: ListSort, now: Date, view: FolderView = NO_FOLDERS): ListRow[] {
  const sorted = sortEntities(entities, sort);
  const pinned = sorted.filter((e) => e.pinnedAt !== null);
  const rest = sorted.filter((e) => e.pinnedAt === null);
  const tree = folderTree(view.folders);
  const flat = view.flat || view.folders.length === 0;
  const rows: ListRow[] = [];
  let position = 0;
  const labelOf = sort.by === 'name' ? null : dateLabels(now);
  const add = (label: string, key: string, items: readonly EntitySummary[], depth: number, withPath: boolean) => {
    if (items.length === 0) return;
    if (label) rows.push({ kind: 'header', label, depth, key });
    for (const entity of items) rows.push({ kind: 'item', entity, position: ++position, depth, path: withPath ? tree.path(entity.folderId) : null });
  };
  /** Items in their date groups, or under `label` when sorted by name. */
  const addDated = (items: readonly EntitySummary[], depth: number, under: string, label: string, withPath: boolean) => {
    if (!labelOf) return add(label, `${under} #`, items, depth, withPath);
    for (let from = 0; from < items.length; ) {
      const group = labelOf(dateOf(items[from], sort.by));
      let to = from + 1;
      while (to < items.length && labelOf(dateOf(items[to], sort.by)) === group) to++;
      add(group, `${under} ${group}`, items.slice(from, to), depth, withPath);
      from = to;
    }
  };

  add('Pinned', 'pinned', pinned, 0, true);
  if (flat) {
    addDated(rest, 0, 'top', pinned.length > 0 ? 'Others' : '', view.flat);
    return rows;
  }
  const inFolder = new Map<string | null, EntitySummary[]>();
  for (const entity of rest) pushTo(inFolder, tree.place(entity.folderId), entity);
  const counts = new Map<string, number>();
  const count = (folderId: string): number => {
    if (counts.has(folderId)) return counts.get(folderId)!;
    const total = (inFolder.get(folderId)?.length ?? 0) + tree.children(folderId).reduce((sum, f) => sum + count(f.id), 0);
    counts.set(folderId, total);
    return total;
  };
  const emit = (parentId: string | null, depth: number) => {
    for (const folder of tree.children(parentId)) {
      const open = view.open.has(folder.id);
      rows.push({ kind: 'folder', folder, depth, open, count: count(folder.id) });
      if (open) emit(folder.id, depth + 1);
    }
    addDated(inFolder.get(parentId) ?? [], depth, parentId ?? 'top', parentId === null && pinned.length > 0 ? 'Others' : '', false);
  };
  if (pinned.length > 0 && tree.children(null).length > 0) rows.push({ kind: 'header', label: 'Folders', depth: 0, key: 'folders' });
  emit(null, 0);
  return rows;
}

/** The start of the local day `days` before the one `now` is in. By the calendar, so a day of 23 or 25 hours counts as one. */
export const startOfDay = (now: Date, days = 0): number => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days).getTime();

/** Names the group a date is in. Each group is one stretch of time, so a list sorted by date never opens one twice. */
export function dateLabels(now: Date): (date: number) => string {
  const tomorrow = startOfDay(now, -1);
  const today = startOfDay(now);
  const yesterday = startOfDay(now, 1);
  const week = startOfDay(now, 6);
  return (date) => {
    if (date >= tomorrow) return 'Later'; // a wrong clock, or a file from one
    if (date >= today) return 'Today';
    if (date >= yesterday) return 'Yesterday';
    if (date >= week) return 'Last 7 days';
    const day = new Date(date);
    return `${MONTHS[day.getMonth()]} ${day.getFullYear()}`;
  };
}

// The app's own words are English, whatever the system's language.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
