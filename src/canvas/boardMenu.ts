// What a right-click on the whiteboard offers (T1.17, docs/architecture/menus.md). Pure. It goes by what the
// board holds (board.ts), never by how it is drawn. Each action runs what the button for it runs (Whiteboard.tsx).

import type { MenuItem } from '../ui/menu';
import type { Board, BoardEdge, BoardLoop, BoardNode } from './board';

export type NodeAction = 'open' | 'inspect' | 'link-to' | 'show-hidden' | 'default-size' | 'remove' | 'delete';
export type GroupAction = 'remove' | 'clear';
export type LineAction = 'inspect' | 'open' | 'expand' | 'delete';
export type SpaceAction = 'new' | 'add' | 'fit' | 'reset-zoom';

/** A card or a hub. */
export function nodeMenu({ entity, hidden, placed, hideOnRemove, sized }: Pick<BoardNode, 'hidden' | 'placed' | 'hideOnRemove' | 'sized'> & { entity: Pick<BoardNode['entity'], 'kind'> }): Array<MenuItem<NodeAction>> {
  const items: Array<MenuItem<NodeAction>> = [
    { action: 'open', label: 'Open' },
    { action: 'inspect', label: 'Show in the Inspector', hint: 'Enter' },
  ];
  if (entity.kind === 'note') items.push({ action: 'link-to', label: 'Link to…' });
  if (hidden.length > 0) items.push({ action: 'show-hidden', label: hidden.length === 1 ? 'Show the hidden member' : `Show the ${hidden.length} hidden members` });
  if (sized) items.push({ action: 'default-size', label: 'Default size' });
  if (placed || hideOnRemove) items.push({ action: 'remove', label: hideOnRemove ? 'Hide on the board' : 'Remove from the board', hint: 'Del', separated: true });
  items.push({ action: 'delete', label: entity.kind === 'relation' ? 'Delete the relation' : 'Delete the note', danger: true, separated: true });
  return items;
}

/** A card or hub of the group of `count` (canvas.md#selecting-several): for all of them, and nothing for one. */
export function groupMenu(count: number): Array<MenuItem<GroupAction>> {
  return [
    { action: 'remove', label: `Remove ${count} from the board`, hint: 'Del' },
    { action: 'clear', label: 'Clear selection' },
  ];
}

/**
 * A line's or a loop's label: the relation it stands for. `expandable`: it can be a hub card instead.
 * `deletable`: a link made explicitly; one that lives in a text is removed in the Inspector, a hub's line not at all.
 */
export function lineMenu(expandable: boolean, deletable = expandable): Array<MenuItem<LineAction>> {
  const items: Array<MenuItem<LineAction>> = [
    { action: 'inspect', label: 'Show in the Inspector' },
    { action: 'open', label: 'Open' },
  ];
  if (expandable) items.push({ action: 'expand', label: 'Show as a hub card', separated: true });
  if (deletable) items.push({ action: 'delete', label: 'Delete the link', danger: true, separated: true });
  return items;
}

/** The empty board. `canAdd`: something is selected, and it isn't on the board. */
export function spaceMenu(canAdd: boolean): Array<MenuItem<SpaceAction>> {
  return [
    { action: 'new', label: 'New note here' },
    { action: 'add', label: 'Add the selected note here', disabled: !canAdd },
    { action: 'fit', label: 'Fit', separated: true },
    { action: 'reset-zoom', label: 'Zoom to 100%' },
  ];
}

export type BoardMenuSubject = { kind: 'node'; node: BoardNode } | { kind: 'edge'; edge: BoardEdge } | { kind: 'loop'; loop: BoardLoop } | { kind: 'space' };

/** What the menu is for, as it is now (`id`: a data-board-id; null: the board itself); null when it is gone, and the menu closes. */
export function boardMenuSubject(id: string | null, board: Board): BoardMenuSubject | null {
  if (id === null) return { kind: 'space' };
  const node = board.nodes.find((n) => n.id === id);
  if (node) return { kind: 'node', node };
  const edge = board.edges.find((e) => e.id === id);
  if (edge) return { kind: 'edge', edge };
  const loop = board.loops.find((l) => l.id === id);
  return loop ? { kind: 'loop', loop } : null;
}
