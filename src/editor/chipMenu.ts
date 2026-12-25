// What a right-click on a `[[ ]]` chip offers, and what its Remove does (T1.17, docs/architecture/menus.md).
// Pure; opened by LinkMenu.tsx. Each action does what a key does on a selected chip.

import { NodeSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { RELATION_LINK_NODE } from '../core/tiptap';
import type { MenuItem } from '../ui/menu';
import { OPEN_KEY } from './url';

export type LinkAction = 'inspect' | 'open' | 'remove';

export function linkMenu({ missing, editable }: { missing: boolean; editable: boolean }): Array<MenuItem<LinkAction>> {
  return [
    { action: 'inspect', label: 'Inspect link', hint: 'Enter' },
    { action: 'open', label: 'Open the note', hint: `${OPEN_KEY}+Enter`, disabled: missing },
    { action: 'remove', label: 'Remove link', hint: 'Del', danger: true, separated: true, disabled: !editable },
  ];
}

/** The chip at `pos` is part of a longer selection, whose menu is the system's (Copy). A chip selected alone is not. */
export function inLongerSelection({ selection }: Pick<EditorState, 'selection'>, pos: number): boolean {
  if (selection instanceof NodeSelection && selection.from === pos) return false;
  return selection.ranges.some(({ $from, $to }) => $from.pos <= pos && $to.pos > pos);
}

/** Takes the chip at `pos` out; null if there is none. The cursor stays where it is. For `dispatchOwnStep`. */
export function removeChip(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  return node?.type.name === RELATION_LINK_NODE ? state.tr.delete(pos, pos + node.nodeSize) : null;
}
