// What the ⋮⋮ menu, its drag and the keys do to several blocks as one (docs/architecture/editor.md#several-blocks).
// Pure: each is one transaction, so one undo step. One block alone is blockActions.ts's.

import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Selection, type Transaction } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import { BLOCK_KINDS, findBlockById, isListKind, turnIntoOptions, turnIntoTr, type BlockAt, type BlockKind, type TurnIntoOption } from './blockActions';
import { BLOCK_ID_ATTR, stripBlockIds } from './blockIdExt';
import { LIST_TYPES } from './blockHandleUtils';
import { blocksBetween, nodesOf, type BlockRange } from './blockRange';
import { BlocksSelection } from './blocksSelection';
import type { Range } from './outline';
import { replaceChanged } from './storedBody';

/** The blocks selected, as the handle selects one. */
export function selectionOf(doc: PMNode, { from, to }: Range): Selection {
  const only = doc.nodeAt(from);
  if (only && from + only.nodeSize === to) return NodeSelection.create(doc, from);
  return BlocksSelection.between(doc, from, to) ?? Selection.near(doc.resolve(from));
}

/** A copy of the blocks right after them, with new block ids, selected. */
export function duplicateBlocks(state: EditorState, { from, to }: Range): Transaction {
  const copy = stripBlockIds(state.doc.slice(from, to)).content;
  const tr = state.tr.insert(to, copy);
  return closeHistory(tr.setSelection(selectionOf(tr.doc, { from: to, to: to + copy.size })).scrollIntoView());
}

/** Removes the blocks, hidden ones too (a list left empty goes with them); the cursor goes to the nearest text. */
export function deleteBlocks(state: EditorState, { from, to }: Range): Transaction {
  const tr = state.tr.deleteRange(from, to);
  const at = Math.min(tr.mapping.map(from), tr.doc.content.size);
  return closeHistory(tr.setSelection(Selection.near(tr.doc.resolve(at), -1)).scrollIntoView());
}

/** Enter on blocks selected whole: the cursor goes to the end of their text, to type on from there. */
export function cursorAfter(state: EditorState, { to }: Range): Transaction {
  const $end = state.doc.resolve(to);
  return state.tr.setSelection(Selection.findFrom($end, -1, true) ?? Selection.near($end)).scrollIntoView();
}

/** The blocks that turn into another kind: each item of a list, and of a folded section its heading, never what is hidden. */
function turning(doc: PMNode, { units }: BlockRange): BlockAt[] {
  return units.flatMap(({ from }) => {
    const node = doc.nodeAt(from)!;
    return LIST_TYPES.has(node.type.name) ? nodesOf(doc, { from: from + 1, to: from + node.nodeSize - 1 }) : [{ pos: from, node }];
  });
}

/** The turn-into choices for all of them: a kind is off when one of them can't become it, and current when all are it. */
export function turnBlocksOptions(doc: PMNode, range: BlockRange): TurnIntoOption[] {
  const choices = turning(doc, range)
    .map(({ pos }) => turnIntoOptions(doc, pos))
    .filter((options) => options.length > 0); // a divider stays what it is
  if (choices.length === 0) return [];
  return BLOCK_KINDS.map((item, i) => {
    const current = choices.every((options) => options[i].current);
    const refused = choices.find((options) => options[i].disabled && !options[i].current)?.[i].disabled;
    const disabled = current ? 'Already this kind' : refused;
    return { ...item, current, ...(disabled ? { disabled } : {}) };
  });
}

/**
 * Turns every one of them into `kind`, each as turnInto does; null if one of them can't. Lists that end
 * up next to each other among them become one list, so a numbered one counts through.
 */
export function turnBlocks(state: EditorState, range: BlockRange, kind: BlockKind): Transaction | null {
  if (turnBlocksOptions(state.doc, range).find((option) => option.kind === kind)?.disabled !== undefined) return null;
  const { doc } = state;
  const blocks = turning(doc, range);
  const next = turnUnits(doc, range, kind) ?? turnItems(doc, blocks, kind);
  if (next.eq(doc)) return null;

  const tr = state.tr;
  replaceChanged(tr, next);
  const now = between(tr.doc, blocks);
  if (now) tr.setSelection(selectionOf(tr.doc, now));
  return closeHistory(tr.scrollIntoView());
}

/** From the first to the last of these blocks, wherever they stand in `doc` now: they keep their ids. */
function between(doc: PMNode, blocks: readonly BlockAt[]): BlockRange | null {
  const [first, last] = [blocks[0], blocks[blocks.length - 1]].map(({ node }) => findBlockById(doc, node.attrs[BLOCK_ID_ATTR] as string));
  return first && last && blocksBetween(doc, first.pos, last.pos, []);
}

/** A block that turned can join the list before it; one that only stands among them (hidden in a fold) can't. */
interface Part {
  node: PMNode;
  turned: boolean;
}

/**
 * Blocks of the note, or all of one list in it: each turns in a note of its own, as none needs its
 * neighbours, so a long note stays quick. Null for items that leave others behind in their list.
 */
function turnUnits(doc: PMNode, range: BlockRange, kind: BlockKind): PMNode | null {
  let { units, from, to } = range;
  if (range.parentPos >= 0) {
    const list = doc.nodeAt(range.parentPos)!;
    const all = { from: range.parentPos, to: range.parentPos + list.nodeSize };
    if (doc.resolve(all.from).depth > 0 || from !== all.from + 1 || to !== all.to - 1) return null;
    ({ from, to } = all);
    units = [all];
  }
  const alone = (node: PMNode): Part[] => {
    const own = doc.type.create(null, node);
    const turned = turnIntoTr(EditorState.create({ doc: own }), LIST_TYPES.has(node.type.name) ? 1 : 0, kind);
    return (turned?.doc ?? own).content.content.map((part) => ({ node: part, turned: true }));
  };
  const parts = units.flatMap((unit) => {
    const [{ node }, ...hidden] = nodesOf(doc, unit);
    const ones = LIST_TYPES.has(node.type.name) ? node.content.content.map((item, i) => node.type.create(i === 0 ? node.attrs : null, item)) : [node];
    return [...ones.flatMap(alone), ...hidden.map((part) => ({ node: part.node, turned: false }))];
  });
  return doc.replace(from, to, new Slice(joined(parts, kind), 0, 0));
}

/** Some items of a list, the last first: what is turned is never before one still to turn, so their positions hold. */
function turnItems(doc: PMNode, blocks: readonly BlockAt[], kind: BlockKind): PMNode {
  let next = doc;
  for (const { pos } of [...blocks].reverse()) next = turnIntoTr(EditorState.create({ doc: next }), pos, kind)?.doc ?? next;
  const range = between(next, blocks);
  if (!range) return next;
  const parts = nodesOf(next, range).map(({ node }) => ({ node, turned: true }));
  return next.replace(range.from, range.to, new Slice(joined(parts, kind), 0, 0));
}

/** The parts in order, neighbouring lists that turned into one kind made one (the first keeps its id). */
function joined(parts: readonly Part[], kind: BlockKind): Fragment {
  const out: PMNode[] = [];
  let open: { list: PMNode; items: PMNode[] } | null = null;
  const close = () => {
    if (open) out.push(open.list.copy(Fragment.from(open.items)));
    open = null;
  };
  for (const { node, turned } of parts) {
    const current = open as { list: PMNode; items: PMNode[] } | null;
    if (!turned || !isListKind(kind) || !LIST_TYPES.has(node.type.name)) {
      close();
      out.push(node);
    } else if (current?.list.type === node.type) {
      current.items.push(...node.content.content);
    } else {
      close();
      open = { list: node, items: node.content.content.slice() };
    }
  }
  close();
  return Fragment.from(out);
}

/**
 * The blocks dropped at `at` (a place dropPoint found for them), with their ids; null when they are there
 * already. Items that land outside a list keep a list of their kind around them: their own when all of it
 * is dragged, else a new one.
 */
export function dropBlocks(state: EditorState, range: Range, at: number): Transaction | null {
  const { doc } = state;
  const $from = doc.resolve(range.from);
  const inList = LIST_TYPES.has($from.parent.type.name);
  const whole = inList && range.from === $from.start() && range.to === $from.end();
  const source = whole ? { from: $from.before(), to: $from.after() } : range;
  if (at >= source.from && at <= source.to) return null;

  let content = doc.slice(range.from, range.to).content;
  const $at = doc.resolve(at);
  const bare = !inList || $at.parent.canReplace($at.index(), $at.index(), content);
  if (!bare) content = Fragment.from(whole ? $from.parent : $from.parent.type.create(null, content));

  const tr = state.tr.delete(source.from, source.to);
  const pos = tr.mapping.map(at);
  tr.replace(pos, pos, new Slice(content, 0, 0));
  const inside = bare ? 0 : 1;
  return closeHistory(tr.setSelection(selectionOf(tr.doc, { from: pos + inside, to: pos + content.size - inside })).scrollIntoView());
}
