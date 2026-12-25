// Outline editing (docs/architecture/editor.md#folding-and-moving-blocks): which blocks fold, what a
// fold hides, and moving a block past its neighbour. Pure: it runs on an EditorState in headless
// tests; foldExt.ts keeps the fold state and draws it.
//
// A fold names its block by blockId. A list item with more than its first line folds that rest (its
// sub-items); a heading at the top of the note folds the blocks after it, up to the next heading of
// the same or a higher level. A folded heading and what it hides move as one block.

import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { closeHistory } from '@tiptap/pm/history';
import { BLOCK_ID_ATTR } from './blockIdExt';
import { ITEM_TYPES } from './blockHandleUtils';
import { BlocksSelection } from './blocksSelection';

export interface Range {
  from: number;
  to: number;
}

export interface Fold extends Range {
  /** The folded block, which stays visible. */
  pos: number;
  node: PMNode;
  /** The hidden nodes, each one whole. */
  hidden: Range[];
  /**
   * The block ids of the hidden blocks that have something in them (null for one not given an id
   * yet). Empty lines are left out: hiding one hides nothing (the editor keeps one at the end).
   */
  hiddenIds: Array<string | null>;
}

/** What folding the block at `pos` would hide, or null when it has nothing to hide. */
export function foldAt(doc: PMNode, pos: number): Fold | null {
  const node = doc.nodeAt(pos);
  if (!node) return null;
  const hidden: Range[] = [];
  const hiddenIds: Array<string | null> = [];
  const hide = (child: PMNode, from: number) => {
    hidden.push({ from, to: from + child.nodeSize });
    if (child.isTextblock && child.content.size === 0) return;
    const id = child.attrs[BLOCK_ID_ATTR];
    hiddenIds.push(typeof id === 'string' && id ? id : null);
  };
  if (ITEM_TYPES.has(node.type.name)) {
    let at = pos + 1;
    node.forEach((child, _offset, index) => {
      if (index > 0) hide(child, at);
      at += child.nodeSize;
    });
  } else if (node.type.name === 'heading' && doc.resolve(pos).depth === 0) {
    const level = node.attrs.level as number;
    let at = pos + node.nodeSize;
    for (let index = doc.resolve(pos).index() + 1; index < doc.childCount; index++) {
      const child = doc.child(index);
      if (child.type.name === 'heading' && (child.attrs.level as number) <= level) break;
      hide(child, at);
      at += child.nodeSize;
    }
  }
  if (hidden.length === 0) return null;
  return { pos, node, from: hidden[0].from, to: hidden[hidden.length - 1].to, hidden, hiddenIds };
}

/** The end of a folded block's visible line, where its "…" goes. */
export const lineEndOf = (fold: Fold) =>
  ITEM_TYPES.has(fold.node.type.name) ? fold.pos + fold.node.firstChild!.nodeSize : fold.pos + fold.node.nodeSize - 1;

/**
 * Folding the block whose hidden part holds the cursor puts the cursor at the end of its line, as a
 * code editor does (else the fold would open again at once). Null when the cursor can stay.
 */
export function selectionOutOfFold(state: EditorState, fold: Fold): Selection | null {
  const { from, to } = state.selection;
  if (!inside(fold, from) && !inside(fold, to) && !(from <= fold.from && to >= fold.to && from < to)) return null;
  return TextSelection.create(state.doc, lineEndOf(fold));
}

/** The folds in force: each folded block that still has something to hide, in document order. */
export function activeFolds(doc: PMNode, folded: ReadonlySet<string>): Fold[] {
  if (folded.size === 0) return [];
  const folds: Fold[] = [];
  doc.descendants((node, pos) => {
    const id = node.attrs[BLOCK_ID_ATTR];
    if (typeof id === 'string' && folded.has(id)) {
      const fold = foldAt(doc, pos);
      if (fold) folds.push(fold);
    }
    return !node.isTextblock;
  });
  return folds;
}

/** Whether `pos` is in what a fold hides (its edges count as outside: a cursor there is visible). */
const inside = (fold: Range, pos: number) => pos > fold.from && pos < fold.to;

/**
 * The folds the selection has gone into: they open, as nothing hidden is ever edited. A selection
 * that only spans a fold (Ctrl+A) leaves it shut; what it copies still includes the hidden blocks.
 */
export function foldsEntered(state: EditorState, folds: Fold[]): Fold[] {
  const { from, to } = state.selection;
  return folds.filter((fold) => inside(fold, from) || inside(fold, to));
}

/**
 * The folds an edit made take in a block they didn't hide before: a heading moved or turned into a
 * line leaves the blocks under it to the folded section above, a block moved down past a folded
 * section joins its end, a paste after a folded heading lands in its section. They open: an edit
 * never hides what was visible. A fold that hid nothing before the edit counts too.
 */
export function foldsTakingIn(before: Fold[], after: Fold[]): Fold[] {
  const idOf = (fold: Fold) => fold.node.attrs[BLOCK_ID_ATTR] as string;
  const hidden = new Map(before.map((fold) => [idOf(fold), new Set(fold.hiddenIds)]));
  return after.filter((fold) => {
    const was = hidden.get(idOf(fold));
    return !was || fold.hiddenIds.some((id) => id === null || !was.has(id));
  });
}

/**
 * Where a block dropped at `pos` goes: never into what a fold hides, where it would vanish (just
 * below a folded heading is inside its section), but after it.
 */
export function outsideFolds(pos: number, folds: Fold[]): number {
  let at = pos;
  for (const fold of folds) if (at >= fold.from && at < fold.to) at = fold.to;
  return at;
}

/** The block the cursor is in, as the block handle names blocks: a list item, or a block of the note. */
export function blockAtSelection(state: EditorState): { pos: number; node: PMNode } | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.node.isBlock) {
    const $pos = state.doc.resolve(selection.from);
    if (ITEM_TYPES.has(selection.node.type.name) || $pos.depth === 0) return { pos: selection.from, node: selection.node };
  }
  const $from = selection.$from;
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth);
    if (ITEM_TYPES.has(node.type.name)) return { pos: $from.before(depth), node };
  }
  if ($from.depth === 0) return null;
  return { pos: $from.before(1), node: $from.node(1) };
}

/**
 * The block whose fold the keys toggle: the list item or heading whose first line holds the cursor,
 * whether or not it has something to fold.
 */
export function foldTarget(state: EditorState): { pos: number; node: PMNode } | null {
  const block = blockAtSelection(state);
  if (!block) return null;
  if (ITEM_TYPES.has(block.node.type.name) || block.node.type.name === 'heading') return block;
  return null;
}

/** The units a block moves among: its siblings, a folded heading taking what it hides along. */
export function unitsOf(parentPos: number, parent: PMNode, folds: Fold[]): Range[] {
  const units: Range[] = [];
  const start = parentPos < 0 ? 0 : parentPos + 1;
  let at = start;
  let end = -1;
  parent.forEach((child) => {
    const from = at;
    at += child.nodeSize;
    if (from < end) return; // hidden by the folded heading before it
    const fold = parentPos < 0 ? folds.find((f) => f.pos === from && f.node.type.name === 'heading') : undefined;
    end = fold ? fold.to : at;
    units.push({ from, to: end });
  });
  return units;
}

/**
 * A folded section moves past the whole neighbouring section at its own level (its sibling) in one
 * step, so the two swap and neither takes in the other's blocks. Any other neighbour stays one unit.
 */
function siblingSection(doc: PMNode, heading: PMNode, unit: Range, other: Range, direction: -1 | 1): Range {
  const level = heading.attrs.level as number;
  if (direction > 0) {
    const next = doc.nodeAt(other.from);
    if (next?.type.name !== 'heading' || next.attrs.level !== level) return other;
    return { from: other.from, to: foldAt(doc, other.from)?.to ?? other.to };
  }
  // Up: the nearest heading above at this level or higher; at this level its section ends here.
  let at = unit.from;
  for (let index = doc.resolve(unit.from).index() - 1; index >= 0; index--) {
    const child = doc.child(index);
    at -= child.nodeSize;
    if (child.type.name !== 'heading' || (child.attrs.level as number) > level) continue;
    return child.attrs.level === level ? { from: at, to: unit.from } : other;
  }
  return other;
}

/** The last place for a cursor before `end` that no fold hides. */
function lastSeen(doc: PMNode, end: number, folds: Fold[]): number {
  const at = Selection.findFrom(doc.resolve(end), -1, true)!.head;
  const fold = folds.find((f) => inside(f, at));
  return fold ? lastSeen(doc, fold.from, folds) : at;
}

/** On a transaction of `moveBlock`: its undo step is to end with `markCursor` too (foldExt.ts, redoCursorPlugin). */
export const MOVED_META = 'axiomforgeMoved';

/**
 * A change of nothing in the line the selection is in, for the undo history to take a cursor from. After an
 * undo or a redo of a step, prosemirror-history puts the cursor of the opposite command where the first change
 * it just made ended, going by the steps alone. For a move that is the end of the swapped blocks: another
 * block, or in a folded section a hidden one, which would open the fold. So a move's step starts and ends here.
 */
export function markCursor(tr: Transaction): Transaction {
  const { selection } = tr;
  // A moved gap cursor is in no line, and typing there stays in what moved: a change would push it into a neighbour.
  if (selection instanceof TextSelection && !selection.$head.parent.inlineContent) return tr;
  // Inside the line: at the edge of what moved, the history would join the empty change to the move.
  const at = selection instanceof TextSelection ? selection.head : Selection.near(tr.doc.resolve(selection.from)).head;
  return tr.step(new ReplaceStep(at, at, Slice.empty));
}

/**
 * Moves the block at the cursor up or down past its neighbour, as one undo step; null at the top or
 * the bottom of its list or note. A list item moves among its sibling items, with its sub-items; a
 * folded heading moves with its section, and a block moves past a folded section in one step.
 * Nothing is copied, so block ids and the links in the moved text stay as they are. `several` (blockRange.ts,
 * selectedBlocks) moves as one block, the same way. The selection moves with it; an end of selected text that runs
 * on past what moves comes back to the last place in it that no fold hides.
 */
export function moveBlock(state: EditorState, direction: -1 | 1, folds: Fold[], several: Range | null = null): Transaction | null {
  const from = several?.from ?? blockAtSelection(state)?.pos;
  if (from === undefined) return null;
  const doc = state.doc;
  const $pos = doc.resolve(from);
  const parentPos = $pos.depth === 0 ? -1 : $pos.before();
  const units = unitsOf(parentPos, $pos.parent, folds);
  const start = units.findIndex((u) => u.from === from);
  const end = several ? units.findIndex((u) => u.to === several.to) : start;
  let other = units[direction < 0 ? start - 1 : end + 1];
  if (start < 0 || end < 0 || !other) return null;
  const own = { from, to: units[end].to };
  // The block that meets the neighbour decides: a folded heading passes a whole section of its level.
  const edge = units[direction < 0 ? start : end];
  const node = doc.nodeAt(edge.from)!;
  if (parentPos < 0 && edge.to > edge.from + node.nodeSize) other = siblingSection(doc, node, edge, other, direction);

  const [first, second] = direction < 0 ? [other, own] : [own, other];
  const swapped = Fragment.from(doc.slice(second.from, second.to).content).append(doc.slice(first.from, first.to).content);
  // An end of selected text in a later line or block would stay behind, and what is typed next would replace
  // everything up to it. The other end is where the selection starts, so always in what moves.
  let { selection } = state;
  if (!several && selection instanceof TextSelection && selection.to > own.to) {
    const last = lastSeen(doc, own.to, folds);
    selection = TextSelection.create(doc, Math.min(selection.anchor, last), Math.min(selection.head, last));
  }
  // Selected blocks can start before the line selected in: the history's cursor comes from the blocks themselves.
  const marked = several ? BlocksSelection.between(doc, own.from, own.to)! : selection;
  const tr = markCursor(state.tr.setSelection(marked)).replaceWith(first.from, second.to, swapped);
  // The selection moves with the block.
  const shift = direction < 0 ? first.from - second.from : second.to - first.to;
  if (several) {
    tr.setSelection(BlocksSelection.between(tr.doc, own.from + shift, own.to + shift)!);
  } else if (selection instanceof NodeSelection) {
    tr.setSelection(NodeSelection.create(tr.doc, selection.from + shift));
  } else {
    tr.setSelection(TextSelection.create(tr.doc, selection.anchor + shift, selection.head + shift));
  }
  return closeHistory(tr.setMeta(MOVED_META, true).scrollIntoView());
}

/** The fold whose visible line ends at the cursor, if any. */
export function foldAtLineEnd(state: EditorState, folds: Fold[]): Fold | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const $from = selection.$from;
  if ($from.depth === 0 || $from.parentOffset !== $from.parent.content.size) return null;
  const line = $from.before();
  return folds.find((f) => (ITEM_TYPES.has(f.node.type.name) ? f.pos + 1 === line : f.pos === line)) ?? null;
}

/**
 * Enter at the end of a folded block's line starts a sibling after what the fold hides, as an
 * outliner does: a new item after a folded item, a new heading of the same level after a folded
 * section (a line there would belong to the section). Null anywhere else.
 */
export function enterAfterFold(state: EditorState, folds: Fold[]): Transaction | null {
  const fold = foldAtLineEnd(state, folds);
  if (!fold) return null;
  const { schema } = state;
  const isItem = ITEM_TYPES.has(fold.node.type.name);
  const block = isItem
    ? fold.node.type.createAndFill(fold.node.type.name === 'taskItem' ? { checked: false } : null)
    : schema.nodes.heading.create({ level: fold.node.attrs.level });
  if (!block) return null;
  const at = isItem ? fold.pos + fold.node.nodeSize : fold.to;
  const tr = state.tr.insert(at, block);
  return tr.setSelection(Selection.near(tr.doc.resolve(at + (isItem ? 2 : 1)))).scrollIntoView();
}
