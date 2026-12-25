// What the ⋮⋮ block menu does (docs/architecture/editor.md#block-menu): turn a block into another
// kind, duplicate it, delete it. Pure: each action is one transaction on an EditorState, so it is
// one undo step, and it runs in headless tests. BlockMenu.tsx draws the menu.
//
// A block's identity is its "standing" id: a list item's own id (its first line stands for it, as
// listBlocks in core/tiptap.ts reads it), otherwise the block's. Turning a block into another kind
// keeps that id on whatever now stands for the block, so a link to it still finds it.

import { Fragment, NodeRange, Slice, type Node as PMNode, type NodeType } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type Command, type EditorState, type Transaction } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import { liftListItem } from '@tiptap/pm/schema-list';
import { findWrapping, liftTarget } from '@tiptap/pm/transform';
import { BLOCK_ID_ATTR, stripBlockIds } from './blockIdExt';
import { ITEM_TYPES, LIST_TYPES } from './blockHandleUtils';
import { SLASH_ITEMS } from './slashCommands';

export type BlockKind = 'text' | 'h1' | 'h2' | 'h3' | 'bullet' | 'numbered' | 'todo' | 'quote' | 'code';

/** The kinds a block can be turned into, in menu order, titled and drawn as the `/` menu shows them. */
export const BLOCK_KINDS: ReadonlyArray<{ kind: BlockKind; title: string; icon: string }> = (
  ['text', 'h1', 'h2', 'h3', 'bullet', 'numbered', 'todo', 'quote', 'code'] as const
).map((kind) => {
  const item = SLASH_ITEMS.find((i) => i.id === kind);
  return { kind, title: item?.title ?? kind, icon: item?.icon ?? '' };
});

const LIST_KINDS: Record<string, BlockKind> = { bulletList: 'bullet', orderedList: 'numbered', taskList: 'todo' };
export const isListKind = (kind: BlockKind) => kind === 'bullet' || kind === 'numbered' || kind === 'todo';

export interface BlockAt {
  pos: number;
  node: PMNode;
}

/** The first node carrying this blockId, as the editor resolves duplicates; null if none does. */
export function findBlockById(doc: PMNode, blockId: string): BlockAt | null {
  let found: BlockAt | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.attrs[BLOCK_ID_ATTR] === blockId) {
      found = { pos, node };
      return false;
    }
    return !node.isTextblock;
  });
  return found;
}

/** What kind of block is at `pos` (a handle target), or null for one no kind describes (a divider, a heading 4–6). */
export function blockKindOf(doc: PMNode, pos: number): BlockKind | null {
  const node = doc.nodeAt(pos);
  if (!node) return null;
  if (ITEM_TYPES.has(node.type.name)) return LIST_KINDS[doc.resolve(pos).parent.type.name] ?? null;
  switch (node.type.name) {
    case 'paragraph':
      return 'text';
    case 'heading':
      return (['h1', 'h2', 'h3'] as const)[(node.attrs.level as number) - 1] ?? null;
    case 'codeBlock':
      return 'code';
    case 'blockquote':
      return 'quote';
    default:
      return null;
  }
}

export interface TurnIntoOption {
  kind: BlockKind;
  title: string;
  icon: string;
  current: boolean;
  /** Why it can't be picked; undefined when it can. */
  disabled?: string;
}

/** The block's first line: the textblock a turn-into converts. */
function lineOf(node: PMNode, pos: number): BlockAt | null {
  if (node.isTextblock) return { pos, node };
  if (ITEM_TYPES.has(node.type.name) || node.type.name === 'blockquote') {
    const first = node.firstChild;
    return first?.isTextblock ? { pos: pos + 1, node: first } : null;
  }
  return null;
}

const hasChips = (node: PMNode) => {
  let found = false;
  node.descendants((child) => {
    if (child.type.name === 'relationLink') found = true;
    return !found;
  });
  return found;
};

/** The turn-into choices for the block at `pos`; empty for a block that has none (a divider). */
export function turnIntoOptions(doc: PMNode, pos: number): TurnIntoOption[] {
  const node = doc.nodeAt(pos);
  const current = blockKindOf(doc, pos);
  // A heading 4–6 (from an import) is no kind on the menu, but can still become one.
  if (!node || (!current && node.type.name !== 'heading')) return [];
  const line = lineOf(node, pos);
  // A quote of several blocks (or of a list) can only be unwrapped: which one would become a heading?
  const wholeQuote = node.type.name === 'blockquote' && (node.childCount !== 1 || !line);
  return BLOCK_KINDS.map(({ kind, title, icon }) => {
    let disabled: string | undefined;
    if (kind === current) disabled = 'Already this kind';
    else if (wholeQuote && kind !== 'text') disabled = 'A quote of several blocks can only become text';
    else if (kind === 'code' && line && hasChips(line.node)) disabled = 'Code can’t hold links';
    return { kind, title, icon, current: kind === current, ...(disabled ? { disabled } : {}) };
  });
}

/**
 * Every menu action is an undo step of its own. The history merges edits made within half a second
 * that touch each other, so a duplicate followed quickly by deleting the next block was undone by
 * one Ctrl+Z together (F44).
 */
const ownStep = (tr: Transaction | null) => (tr ? closeHistory(tr) : null);

/** Runs a ProseMirror command at `at` on the transaction's current document, and keeps its steps. */
function runAt(state: EditorState, tr: Transaction, at: number, command: Command): boolean {
  const here = state.apply(tr);
  const there = here.apply(here.tr.setSelection(TextSelection.create(here.doc, at)));
  let result: Transaction | null = null;
  if (!command(there, (t) => void (result = t)) || !result) return false;
  for (const step of (result as Transaction).steps) tr.step(step);
  return true;
}

/** The node that stands for the block whose first line is at `at`: its item, or the line itself. */
function standingAt(doc: PMNode, at: number): BlockAt {
  const $at = doc.resolve(at);
  const depth = $at.depth;
  if (depth > 1 && ITEM_TYPES.has($at.node(depth - 1).type.name) && $at.index(depth - 1) === 0) {
    return { pos: $at.before(depth - 1), node: $at.node(depth - 1) };
  }
  return { pos: $at.before(depth), node: $at.parent };
}

/** Puts `id` on the node at `pos`, taking it off any other node that has it. */
function giveId(tr: Transaction, pos: number, id: unknown) {
  if (typeof id !== 'string' || !id || tr.doc.nodeAt(pos)?.attrs[BLOCK_ID_ATTR] === id) return;
  tr.doc.descendants((node, p) => {
    if (p !== pos && node.attrs[BLOCK_ID_ATTR] === id) tr.setNodeAttribute(p, BLOCK_ID_ATTR, null);
    return !node.isTextblock;
  });
  tr.setNodeAttribute(pos, BLOCK_ID_ATTR, id);
}

const endOfLine = (tr: Transaction, at: number) => {
  const $at = tr.doc.resolve(at);
  return TextSelection.create(tr.doc, $at.end());
};

/**
 * One list item into another list kind: only that item changes, so its list is split around it
 * (a numbered list after it keeps counting). Its sub-items stay as they were.
 */
function itemIntoList(state: EditorState, pos: number, kind: BlockKind): Transaction | null {
  const { schema } = state;
  const $item = state.doc.resolve(pos);
  const list = $item.parent;
  const listPos = $item.before();
  const index = $item.index();
  const listType: NodeType | undefined =
    kind === 'bullet' ? schema.nodes.bulletList : kind === 'numbered' ? schema.nodes.orderedList : schema.nodes.taskList;
  const itemType: NodeType | undefined = kind === 'todo' ? schema.nodes.taskItem : schema.nodes.listItem;
  if (!listType || !itemType) return null;
  const item = list.child(index);
  const converted = itemType.create({ ...item.attrs, checked: item.attrs.checked ?? false }, item.content, item.marks);

  let before = Fragment.empty;
  let after = Fragment.empty;
  list.forEach((child, _offset, i) => {
    if (i < index) before = before.addToEnd(child);
    if (i > index) after = after.addToEnd(child);
  });
  const parts: PMNode[] = [];
  if (before.childCount) parts.push(list.type.create(list.attrs, before));
  parts.push(listType.create(before.childCount ? { [BLOCK_ID_ATTR]: null } : { [BLOCK_ID_ATTR]: list.attrs[BLOCK_ID_ATTR] }, converted));
  if (after.childCount) {
    const start = list.type.name === 'orderedList' ? ((list.attrs.start as number) ?? 1) + index + 1 : undefined;
    parts.push(list.type.create({ ...list.attrs, [BLOCK_ID_ATTR]: null, ...(start ? { start } : {}) }, after));
  }
  for (const part of parts) if (!part.type.validContent(part.content)) return null;

  const tr = state.tr.replaceWith(listPos, listPos + list.nodeSize, parts);
  const line = listPos + (before.childCount ? parts[0].nodeSize : 0) + 3; // into the new list, its item, its line
  return tr.setSelection(endOfLine(tr, line));
}

/**
 * Turns the block at `pos` into `kind`, as one transaction (one undo step); null if it can't.
 * A list item that becomes something other than a list item leaves its list, one level at a time
 * as Shift+Tab does, and its sub-items stay a list below it.
 */
export function turnInto(state: EditorState, pos: number, kind: BlockKind): Transaction | null {
  return ownStep(turnIntoTr(state, pos, kind));
}

/** turnInto, without the undo step of its own (blockRangeActions.ts turns several in one). */
export function turnIntoTr(state: EditorState, pos: number, kind: BlockKind): Transaction | null {
  const option = turnIntoOptions(state.doc, pos).find((o) => o.kind === kind);
  if (!option || option.disabled) return null;
  const node = state.doc.nodeAt(pos)!;
  const { schema } = state;
  const isItem = ITEM_TYPES.has(node.type.name);

  if (isItem && isListKind(kind)) return itemIntoList(state, pos, kind);

  const tr = state.tr;
  if (node.type.name === 'blockquote') {
    // Unwrap the quote; its blocks keep their ids.
    const $from = tr.doc.resolve(pos + 1);
    const range = $from.blockRange(tr.doc.resolve(pos + node.nodeSize - 1));
    const target = range ? liftTarget(range) : null;
    if (!range || target == null) return null;
    tr.lift(range, target);
    // A quote of several blocks only unwraps (turnIntoOptions allows nothing else).
    if (node.childCount !== 1 || !lineOf(node, pos)) return tr.setSelection(Selection.near(tr.doc.resolve(tr.mapping.map(pos))));
  }

  const line = lineOf(node, pos);
  if (!line) return null;
  const standingId = isItem ? node.attrs[BLOCK_ID_ATTR] : line.node.attrs[BLOCK_ID_ATTR];
  let at = tr.mapping.map(line.pos + 1);

  // Out of every list it is in.
  for (let guard = 0; isItem && guard < 50; guard++) {
    const $at = tr.doc.resolve(at);
    const item = $at.depth > 1 ? $at.node($at.depth - 1) : null;
    if (!item || !ITEM_TYPES.has(item.type.name)) break;
    const mark = tr.mapping.maps.length;
    const depth = $at.depth - 1;
    if ($at.index(depth) === 0) {
      if (!runAt(state, tr, at, liftListItem(item.type))) return null;
    } else {
      // Out of a list of another kind than the one around it, it is a block of the item that held that list.
      // Only it leaves that item, with what follows it there: the item keeps its own line and its bullet.
      tr.lift(new NodeRange($at, tr.doc.resolve($at.end(depth)), depth), depth - 2);
    }
    at = tr.mapping.slice(mark).map(at);
  }

  const lineNode = tr.doc.resolve(at).parent;
  const keep = { [BLOCK_ID_ATTR]: lineNode.attrs[BLOCK_ID_ATTR] };
  const setLine = (type: NodeType | undefined, attrs: Record<string, unknown> = {}) => {
    if (!type) return false;
    const $at = tr.doc.resolve(at);
    if (!$at.parent.hasMarkup(type, { ...$at.parent.attrs, ...attrs })) tr.setBlockType(at, at, type, { ...keep, ...attrs });
    return true;
  };
  const wrapLine = (type: NodeType | undefined) => {
    if (!type) return false;
    const range = tr.doc.resolve(at).blockRange();
    const wrapping = range && findWrapping(range, type);
    if (!range || !wrapping) return false;
    const mark = tr.mapping.maps.length;
    tr.wrap(range, wrapping);
    at = tr.mapping.slice(mark).map(at);
    return true;
  };

  let ok: boolean;
  switch (kind) {
    case 'text':
      ok = setLine(schema.nodes.paragraph);
      break;
    case 'h1':
    case 'h2':
    case 'h3':
      ok = setLine(schema.nodes.heading, { level: Number(kind[1]) });
      break;
    case 'code':
      ok = setLine(schema.nodes.codeBlock);
      break;
    case 'quote':
      ok = wrapLine(schema.nodes.blockquote);
      break;
    default:
      // A list item's first line must be a paragraph.
      ok =
        setLine(schema.nodes.paragraph) &&
        wrapLine(kind === 'bullet' ? schema.nodes.bulletList : kind === 'numbered' ? schema.nodes.orderedList : schema.nodes.taskList);
  }
  if (!ok) return null;

  // The block's id goes to whatever stands for it now: a new list item, or the line that left one.
  giveId(tr, standingAt(tr.doc, at).pos, standingId);
  return tr.setSelection(endOfLine(tr, at));
}

/** A copy of the block right after it, with new block ids, selected. Its chips get new links when it is saved. */
export function duplicateBlock(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node || !node.isBlock) return null;
  const copy = stripBlockIds(new Slice(Fragment.from(node), 0, 0)).content.firstChild;
  if (!copy) return null;
  const at = pos + node.nodeSize;
  const tr = state.tr.insert(at, copy);
  return ownStep(tr.setSelection(NodeSelection.create(tr.doc, at)).scrollIntoView());
}

/** Removes the block (a list left empty goes with it); the cursor goes to the nearest text. */
export function deleteBlock(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node || !node.isBlock) return null;
  const tr = state.tr.deleteRange(pos, pos + node.nodeSize);
  const at = Math.min(tr.mapping.map(pos), tr.doc.content.size);
  return ownStep(tr.setSelection(Selection.near(tr.doc.resolve(at), -1)).scrollIntoView());
}

/** Whether `node` is one the block handle can target (so the menu can act on it). */
export const isMenuBlock = (node: PMNode) => node.isBlock && !LIST_TYPES.has(node.type.name) && node.type.name !== 'doc';
