// Several blocks as one (docs/architecture/editor.md#several-blocks): which whole blocks a selection
// covers (blocksSelection.ts is the selection of whole blocks). Pure, so it is unit-tested headless.
//
// The blocks are always siblings next to each other: the children of the note, or the items of one list.
// A selection from a line into a list takes the whole list, as only the note holds both.

import type { Node as PMNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, type EditorState, type Selection } from '@tiptap/pm/state';
import { BLOCK_ID_ATTR } from './blockIdExt';
import { ITEM_TYPES, LIST_TYPES } from './blockHandleUtils';
import { BlocksSelection, holdsBlocks } from './blocksSelection';
import { unitsOf, type Fold, type Range } from './outline';

export interface BlockRange extends Range {
  /** The list the blocks are in; -1 for the note itself. */
  parentPos: number;
  /** The blocks, each a folded heading with its section, or one node. */
  units: Range[];
}

/** The deepest note or list that holds both positions, and is made of lists all the way up. */
function sharedDepth($a: ResolvedPos, $b: ResolvedPos): number {
  let found = 0;
  for (let depth = 1; depth <= Math.min($a.depth, $b.depth) && $a.start(depth) === $b.start(depth); depth++) {
    const node = $a.node(depth);
    if (LIST_TYPES.has(node.type.name)) found = depth;
    else if (!ITEM_TYPES.has(node.type.name)) break; // a quote is one block, whatever it holds
  }
  return found;
}

/** The blocks from the one at (or around) `a` to the one at `b`, at the closest level that holds both. */
export function blocksBetween(doc: PMNode, a: number, b: number, folds: Fold[]): BlockRange | null {
  const $a = doc.resolve(Math.min(a, b));
  const $b = doc.resolve(Math.max(a, b));
  const depth = sharedDepth($a, $b);
  const parent = $a.node(depth);
  if (parent.childCount === 0) return null;
  const parentPos = depth === 0 ? -1 : $a.before(depth);
  const starts = (index: number) => $a.start(depth) + offsetOf(parent, index);
  const first = starts(Math.min($a.index(depth), parent.childCount - 1));
  const last = starts(Math.min($b.index(depth), parent.childCount - 1));
  const units = unitsOf(parentPos, parent, folds).filter((unit) => unit.to > first && unit.from <= last);
  return { parentPos, units, from: units[0].from, to: units[units.length - 1].to };
}

function offsetOf(parent: PMNode, index: number): number {
  let offset = 0;
  for (let i = 0; i < index; i++) offset += parent.child(i).nodeSize;
  return offset;
}

/**
 * The first and last line the selection has something of. A selection dragged from the end of a line, or
 * to the very start of one (as a triple click and Shift+↓ leave it), takes nothing of that line.
 */
function linesTouched(doc: PMNode, { from, to }: Range): [number, number] | null {
  let first = -1;
  let last = -1;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock && !node.isLeaf) return true;
    const start = node.isTextblock ? pos + 1 : pos;
    const end = node.isTextblock ? start + node.content.size : pos + node.nodeSize;
    if (start === end ? from < start && to > start : Math.max(from, start) < Math.min(to, end)) {
      if (first < 0) first = pos;
      last = pos;
    }
    return false;
  });
  return first < 0 ? null : [first, last];
}

/** The blocks the selection covers, when there are several: what ⋮⋮ on any of them acts on. */
export function selectedBlocks(state: EditorState, folds: Fold[]): BlockRange | null {
  const { selection, doc } = state;
  if (selection.empty || selection instanceof NodeSelection) return null;
  let range: BlockRange | null;
  if (selection instanceof BlocksSelection) {
    const $last = doc.resolve(selection.to);
    range = blocksBetween(doc, selection.from, selection.to - $last.nodeBefore!.nodeSize, folds);
  } else {
    const lines = linesTouched(doc, selection);
    range = lines && blocksBetween(doc, lines[0], lines[1], folds);
  }
  return range && range.units.length > 1 ? range : null;
}

/** Where a selection that Shift+click on another block extends starts from. */
export function anchorBlock({ doc, selection }: EditorState): number {
  if (!(selection instanceof BlocksSelection) || selection.anchor < selection.head) return selection instanceof NodeSelection ? selection.from : selection.anchor;
  return selection.anchor - doc.resolve(selection.anchor).nodeBefore!.nodeSize;
}

/** Shift+click on the ⋮⋮ of the block at `pos`: the blocks from where the selection started to it, as one. */
export function selectTo(state: EditorState, pos: number, folds: Fold[]): Selection | null {
  const start = anchorBlock(state);
  const range = blocksBetween(state.doc, start, pos, folds);
  if (!range) return null;
  if (range.units.length === 1 && state.doc.nodeAt(range.from)) return NodeSelection.create(state.doc, range.from);
  return pos < start ? BlocksSelection.between(state.doc, range.to, range.from) : BlocksSelection.between(state.doc, range.from, range.to);
}

/** The nodes of a range, hidden ones too, with their positions. */
export function nodesOf(doc: PMNode, { from, to }: Range): Array<{ pos: number; node: PMNode }> {
  const nodes: Array<{ pos: number; node: PMNode }> = [];
  for (let pos = from; pos < to; ) {
    const node = doc.nodeAt(pos)!;
    nodes.push({ pos, node });
    pos += node.nodeSize;
  }
  return nodes;
}

/** The ids a range is found by again after an edit elsewhere (rangeOfIds). */
export const idsOf = (doc: PMNode, range: Range): string[] => nodesOf(doc, range).map(({ node }) => (node.attrs[BLOCK_ID_ATTR] as string | null) ?? '');

/**
 * The blocks with these ids, when all of them are still next to each other in this order with nothing
 * between them; null otherwise: acting on what is left, or on a block that came between, isn't what was asked.
 */
export function rangeOfIds(doc: PMNode, ids: readonly string[], folds: Fold[]): BlockRange | null {
  let first = -1;
  doc.descendants((node, pos) => {
    if (first < 0 && node.attrs[BLOCK_ID_ATTR] === ids[0]) first = pos;
    return first < 0 && !node.isTextblock;
  });
  if (first < 0 || !ids[0]) return null;
  const $first = doc.resolve(first);
  if (!holdsBlocks($first.parent)) return null;
  let last = first;
  for (const [i, id] of ids.entries()) {
    const node = $first.index() + i < $first.parent.childCount ? $first.parent.child($first.index() + i) : null;
    if (node?.attrs[BLOCK_ID_ATTR] !== id) return null;
    if (i < ids.length - 1) last += node.nodeSize;
  }
  return blocksBetween(doc, first, last, folds);
}

/** How many blocks that is for a reader: list items each count, a list itself doesn't. */
export function countBlocks(doc: PMNode, { from, to }: Range): number {
  let count = 0;
  doc.nodesBetween(from, to, (node, pos, parent) => {
    if (pos < from || LIST_TYPES.has(node.type.name)) return true;
    if (ITEM_TYPES.has(node.type.name)) {
      count++;
      return true;
    }
    if (!parent || !ITEM_TYPES.has(parent.type.name)) count++;
    return false;
  });
  return count;
}
