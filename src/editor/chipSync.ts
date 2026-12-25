// Applies saveContent() chip remaps back into the live editor (docs/architecture/linking.md).

import type { EditorState, Transaction } from '@tiptap/pm/state';
import { RELATION_LINK_NODE } from '../core/tiptap';
import type { ChipRemap } from '../store/interface';

/** Meta flag on transactions that only mirror store state; they must not trigger another save. */
export const STORE_SYNC_META = 'axiomforge:storeSync';

/**
 * Rewrites the relationId of the nth chip carrying `from` to `to`. Matching by (from, nth) instead
 * of the absolute index stays correct if the user edited elsewhere while the save was in flight.
 * The patch is kept out of undo history, so Undo never "un-syncs" a chip.
 */
export function chipRemapTransaction(state: EditorState, remaps: readonly ChipRemap[]): Transaction | null {
  if (remaps.length === 0) return null;
  const wanted = new Map<string, Map<number, string>>();
  for (const remap of remaps) {
    if (!wanted.has(remap.from)) wanted.set(remap.from, new Map());
    wanted.get(remap.from)!.set(remap.nth, remap.to);
  }
  const counts = new Map<string, number>();
  let tr: Transaction | null = null;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== RELATION_LINK_NODE) return true;
    const id = typeof node.attrs.relationId === 'string' ? node.attrs.relationId : '';
    const nth = counts.get(id) ?? 0;
    counts.set(id, nth + 1);
    const to = wanted.get(id)?.get(nth);
    if (to) {
      tr ??= state.tr;
      tr.setNodeAttribute(pos, 'relationId', to);
    }
    return false;
  });
  if (!tr) return null;
  return (tr as Transaction).setMeta('addToHistory', false).setMeta(STORE_SYNC_META, true);
}
