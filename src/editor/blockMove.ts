// Moving a block to another note, the editor's half (docs/architecture/editor.md#moving-a-block-to-another-note):
// which nodes go, and the transaction that takes them out of the open note. The store's half is
// IGraphStore.moveBlocks. Pure, so it is unit-tested headless.

import { Selection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { blockIdsIn } from '../core/blockMove';
import { RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';
import type { EntitySummary } from '../core/types';
import { ITEM_TYPES } from './blockHandleUtils';
import { STORE_SYNC_META } from './chipSync';

export { BLOCK_DRAG_TYPE, MOVE_BLOCK_EVENT, readBlockDrag, requestBlockMove, type BlockDragData, type MoveBlockRequest } from './blockDrag';

export interface BlocksOut {
  /**
   * Takes the blocks out; not a step of the editor's history, whose undo would bring back a copy of what is
   * now in the other note (the graph history undoes the move: docs/architecture/undo.md#moved-blocks).
   */
  tr: Transaction;
  /** What goes to the other note, each able to stand at the top of a body. */
  blocks: JSONNode[];
}

/**
 * The block at `pos`, or `range` (a folded heading's section or several blocks, foldExt's blocksAt), out of
 * this note, for the end of `toId`. A list item goes in a list of its own kind, with what is nested
 * in it. Chips here that link to a block that leaves point into `toId`, as the store makes them.
 */
export function takeBlocksOut(state: EditorState, pos: number, range: { from: number; to: number } | null, fromId: string, toId: string): BlocksOut | null {
  const node = state.doc.nodeAt(pos);
  if (!node || !node.isBlock) return null;
  const { from, to } = range ?? { from: pos, to: pos + node.nodeSize };
  const parent = state.doc.resolve(from).parent;
  const nodes: JSONNode[] = [];
  state.doc.slice(from, to).content.forEach((child) => nodes.push(child.toJSON() as JSONNode));
  // A new list of the same kind around the item; it gets its own id when that note is next opened.
  const blocks = ITEM_TYPES.has(node.type.name) ? [{ type: parent.type.name, content: nodes }] : nodes;

  const tr = state.tr.deleteRange(from, to);
  const leaving = blockIdsIn(nodes);
  tr.doc.descendants((child, at) => {
    if (child.type.name !== RELATION_LINK_NODE) return true;
    const { targetId, targetBlockId } = child.attrs as { targetId?: unknown; targetBlockId?: unknown };
    if (targetId === fromId && typeof targetBlockId === 'string' && leaving.has(targetBlockId)) tr.setNodeAttribute(at, 'targetId', toId);
    return false;
  });
  const at = Math.min(tr.mapping.map(from), tr.doc.content.size);
  tr.setSelection(Selection.near(tr.doc.resolve(at), -1));
  return { tr: tr.setMeta('addToHistory', false).setMeta(STORE_SYNC_META, true), blocks };
}

/** How many notes Move to… offers at once; typing narrows them. */
export const MOVE_CHOICES = 8;
/** What Move to… offers from what the search found: any note or relation but the block's own, at most MOVE_CHOICES. */
export function moveChoices(found: readonly EntitySummary[], noteId: string): EntitySummary[] {
  return found.filter((entity) => entity.id !== noteId && entity.kind !== 'doc').slice(0, MOVE_CHOICES);
}
