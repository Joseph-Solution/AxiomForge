// Several cards selected together on the whiteboard: the group (docs/architecture/canvas.md#selecting-several). Pure.
// It is beside the ordinary selection, never instead of it: nothing here selects, saves or reads.

import { OPEN_KEY } from '../editor/url';
import { keyLetter, type UndoKeyEvent } from '../ui/undoKeys';
import type { BoardNode, Point } from './board';

/** Ids of cards and hubs: two or more, or none. */
export type Group = ReadonlySet<string>;
export const NO_GROUP: Group = new Set();

/**
 * A click that adds a card to the group or takes it out: with Shift, or with Ctrl, which is ⌘ on Apple, where
 * Ctrl+click is the right button.
 */
export const togglesGroup = (event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, openKey = OPEN_KEY): boolean =>
  event.shiftKey || (openKey === '⌘' ? event.metaKey : event.ctrlKey);

export const sameIds = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((id) => b.has(id));

/** The group cut down to what is on the board now. One that left it is still kept, and an Undo brings it back. */
export function groupOnBoard(group: Group, nodes: { has: (id: string) => boolean }): Group {
  const there = [...group].filter((id) => nodes.has(id));
  if (there.length < 2) return NO_GROUP;
  return there.length === group.size ? group : new Set(there);
}

/**
 * The group after `id` is added or taken out. With no group yet, it starts with `selected`: the selected card, if
 * the board has it. One card left is no group, and `select` says to select that card in the ordinary way.
 */
export function toggled(group: Group, id: string, selected: string | null): Selection {
  const ids = new Set(group.size > 0 ? group : selected ? [selected] : []);
  if (!ids.delete(id)) ids.add(id);
  return ids.size > 1 ? { ids } : { ids: NO_GROUP, select: [...ids][0] };
}

/** What the board outlines: the group, or with none the selected entity and the relation in the Inspector. */
export function outlinedIds(group: Group, selectedId: string | undefined, focusId: string | null): ReadonlySet<string> {
  if (group.size > 0) return group;
  return new Set([selectedId, focusId].filter((id) => id != null));
}

/** A group, or `select`: the one card to select in the ordinary way instead. */
export interface Selection {
  ids: Group;
  select?: string;
}

/** Ctrl+A (⌘A): selects every card. */
export const selectsAll = (event: Omit<UndoKeyEvent, 'target'>): boolean =>
  (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing && keyLetter(event) === 'a';

/** The cards and placed hubs that a box with these two opposite corners touches. An automatic hub is never taken. */
export function touched(nodes: readonly Pick<BoardNode, 'id' | 'x' | 'y' | 'w' | 'h' | 'placed'>[], a: Point, b: Point): string[] {
  const [left, right, top, bottom] = [Math.min(a.x, b.x), Math.max(a.x, b.x), Math.min(a.y, b.y), Math.max(a.y, b.y)];
  return nodes.filter((n) => n.placed && n.x <= right && n.x + n.w >= left && n.y <= bottom && n.y + n.h >= top).map((n) => n.id);
}

/**
 * What a box, or Ctrl+A, selects: what it touched, or when it `adds`, that and the group, which with none starts
 * with `selected`, the selected card if the board has it. Null: it changes nothing.
 */
export function boxed(group: Group, hit: readonly string[], adds: boolean, selected: string | null): Selection | null {
  if (adds && hit.length === 0) return null;
  const ids = new Set(!adds ? [] : group.size > 0 ? group : selected ? [selected] : []);
  for (const id of hit) ids.add(id);
  return ids.size > 1 ? { ids } : { ids: NO_GROUP, select: [...ids][0] };
}
