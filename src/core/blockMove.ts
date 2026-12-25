// Pure helpers over Tiptap JSON for moving blocks from one body to another (IGraphStore.moveBlocks and
// relocateBlocks, docs/architecture/linking.md#moving-blocks-between-notes). No editor dependency: the
// store uses them.

import { RELATION_LINK_NODE, parseContent, type JSONNode } from './tiptap';

/** Every `blockId` in these nodes, at any depth. */
export function blockIdsIn(nodes: readonly JSONNode[]): Set<string> {
  const ids = new Set<string>();
  const walk = (node: JSONNode) => {
    const id = node.attrs?.blockId;
    if (typeof id === 'string' && id) ids.add(id);
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  nodes.forEach(walk);
  return ids;
}

/** The `relationId` of every chip in these nodes. */
export function chipIdsIn(nodes: readonly JSONNode[]): Set<string> {
  const ids = new Set<string>();
  const walk = (node: JSONNode) => {
    if (node.type === RELATION_LINK_NODE) {
      const id = node.attrs?.relationId;
      if (typeof id === 'string' && id) ids.add(id);
    }
    if (Array.isArray(node.content)) node.content.forEach(walk);
  };
  nodes.forEach(walk);
  return ids;
}

/**
 * `node` with every chip that links to one of `blockIds` in `fromId` pointing into `toId` instead,
 * where those blocks now are. Returns `node` itself when no chip changes (nothing is copied then).
 */
export function retargetBlockChips(node: JSONNode, fromId: string, toId: string, blockIds: ReadonlySet<string>): JSONNode {
  if (blockIds.size === 0) return node;
  if (node.type === RELATION_LINK_NODE) {
    const { targetId, targetBlockId } = node.attrs ?? {};
    if (targetId !== fromId || typeof targetBlockId !== 'string' || !blockIds.has(targetBlockId)) return node;
    return { ...node, attrs: { ...node.attrs, targetId: toId } };
  }
  if (!Array.isArray(node.content)) return node;
  let changed = false;
  const content = node.content.map((child) => {
    const next = retargetBlockChips(child, fromId, toId, blockIds);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, content } : node;
}

/** retargetBlockChips over a stored body; the same string when nothing changes. */
export function retargetBodyChips(content: string, fromId: string, toId: string, blockIds: ReadonlySet<string>): string {
  const root = parseContent(content);
  if (!root) return content;
  const next = retargetBlockChips(root, fromId, toId, blockIds);
  return next === root ? content : JSON.stringify(next);
}

const isEmptyLine = (node: JSONNode) => node.type === 'paragraph' && (!Array.isArray(node.content) || node.content.length === 0);

/**
 * A body with `blocks` added at its end: after its last line that isn't empty, so the empty lines it
 * ends with (the editor keeps one there) stay last. An empty body becomes the blocks. Null for a body
 * that isn't a Tiptap document: adding to it would lose what it holds.
 */
export function appendBlocks(content: string, blocks: readonly JSONNode[]): string | null {
  const root = parseContent(content);
  if (!root) return content.trim() ? null : JSON.stringify({ type: 'doc', content: [...blocks] });
  if (root.type !== 'doc') return null;
  const children = Array.isArray(root.content) ? root.content : [];
  let end = children.length;
  while (end > 0 && isEmptyLine(children[end - 1])) end--;
  return JSON.stringify({ ...root, content: [...children.slice(0, end), ...blocks, ...children.slice(end)] });
}

// Putting moved blocks back (relocateBlocks; docs/architecture/undo.md#moved-blocks). Where they were is
// remembered by the ids around them, not by a position: either note may have been edited since.

const ITEM_OF: Readonly<Record<string, string>> = { bulletList: 'listItem', orderedList: 'listItem', taskList: 'taskItem' };
const isList = (node: JSONNode) => node.type !== undefined && node.type in ITEM_OF;
const isItem = (node: JSONNode) => node.type === 'listItem' || node.type === 'taskItem';
const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);
const idOf = (node: JSONNode): string | null => (typeof node.attrs?.blockId === 'string' && node.attrs.blockId ? node.attrs.blockId : null);

/** One node the blocks were in, and their neighbours there (or the next level's). */
interface PlaceLevel {
  type: string;
  /** Null for the body itself. */
  id: string | null;
  attrs: Record<string, unknown>;
  /** Ids of the blocks before and after, nearest first. */
  before: string[];
  after: string[];
}

/** Where blocks are in a body: the nodes they are in, the body first, the list (or quote) around them last. */
export type BlockPlace = readonly PlaceLevel[];

/** The end of a body, before the empty lines it ends with. */
export const END_OF_BODY: BlockPlace = [{ type: 'doc', id: null, attrs: {}, before: [], after: [] }];

/** Neighbours remembered on each side: if the nearest are gone when the blocks go back, the next ones tell. */
const NEIGHBOURS = 20;

/** A block taken out of a body, and the kind of list it was an item of. */
export interface TakenBlock {
  node: JSONNode;
  list: string | null;
}

export interface TakenBlocks {
  /** The body without them. */
  left: JSONNode;
  blocks: TakenBlock[];
  /** Where the first of them was. */
  place: BlockPlace;
}

/**
 * The ids relocateBlocks finds these moved blocks by: each block's own, or the items' of a list that was
 * made around them for the move (it has no id).
 */
export function movedIds(blocks: readonly JSONNode[]): string[] {
  return blocks.flatMap((block) => (isList(block) && !idOf(block) ? childrenOf(block) : [block])).flatMap((block) => idOf(block) ?? []);
}

/**
 * The blocks with these ids out of a body, wherever they are in it now, with the text they hold now.
 * Null if one of them is not there. A list or quote left empty goes too; an item whose first line left
 * gets an empty one.
 */
export function takeBlocks(content: string, blockIds: readonly string[]): TakenBlocks | null {
  const root = parseContent(content);
  if (root?.type !== 'doc' || blockIds.length === 0) return null;
  const wanted = new Set(blockIds);
  const missing = new Set(blockIds);
  const blocks: TakenBlock[] = [];
  let place: BlockPlace | null = null;

  const neighbours = (nodes: readonly JSONNode[]) =>
    nodes.flatMap((node) => idOf(node) ?? []).filter((id) => !wanted.has(id)).slice(0, NEIGHBOURS);
  const levelOf = ([node, index]: [JSONNode, number]): PlaceLevel => ({
    type: node.type ?? '',
    id: node === root ? null : idOf(node),
    attrs: node.attrs ?? {},
    before: neighbours(childrenOf(node).slice(0, index).reverse()),
    after: neighbours(childrenOf(node).slice(index + 1)),
  });

  /** `node` without the blocks; null when nothing is left of it. */
  const without = (node: JSONNode, path: Array<[JSONNode, number]>): JSONNode | null => {
    let changed = false;
    const kept: JSONNode[] = [];
    for (const [index, child] of childrenOf(node).entries()) {
      const here: Array<[JSONNode, number]> = [...path, [node, index]];
      const id = idOf(child);
      if (id && wanted.has(id)) {
        for (const inside of blockIdsIn([child])) missing.delete(inside); // one wanted block inside another goes with it
        blocks.push({ node: child, list: isList(node) ? node.type! : null });
        place ??= here.map(levelOf);
        changed = true;
        continue;
      }
      const next = without(child, here);
      if (next !== child) changed = true;
      if (next) kept.push(next);
    }
    if (!changed) return node;
    if (kept.length === 0) {
      if (node !== root) return null;
      kept.push({ type: 'paragraph' });
    }
    if (isItem(node) && kept[0].type !== 'paragraph') kept.unshift({ type: 'paragraph' });
    return { ...node, content: kept };
  };
  const left = without(root, []);
  return left && place && missing.size === 0 ? { left, blocks, place } : null;
}

/**
 * A body with `blocks` put at `place`, as near to it as the body still allows: in the node they were in,
 * beside the nearest neighbour still there. A list or quote that went away with them comes back around
 * them. Null if the body is no document, or holds one of the blocks already.
 */
export function putBlocks(content: string, blocks: readonly TakenBlock[], place: BlockPlace): string | null {
  const root = content.trim() ? parseContent(content) : { type: 'doc', content: [] };
  if (root?.type !== 'doc') return null;
  // The line takeBlocks left because a body can't be empty: no one typed there (it would have an id).
  const only = childrenOf(root).length === 1 ? root.content![0] : null;
  if (only && isEmptyLine(only) && !idOf(only)) root.content = [];
  const present = blockIdsIn([root]);
  for (const id of blockIdsIn(blocks.map(({ node }) => node))) if (present.has(id)) return null;

  for (let depth = place.length - 1; depth >= 0; depth--) {
    const level = place[depth];
    const target = depth === 0 ? root : level.id ? findNode(root, level.id) : null;
    if (!target || !Array.isArray(target.content) || (depth > 0 && target.type !== level.type)) continue;
    // A list holds only its own kind of item (one may have become something else since): then beside the list.
    if (isList(target) && blocks.some(({ node }) => node.type !== ITEM_OF[target.type!])) continue;
    const nodes = isList(target) ? blocks.map(({ node }) => node) : standing(blocks, depth < place.length - 1 ? place.at(-1)! : null, present);
    let index = indexAt(target, root, level, place[depth + 1]);
    if (index === 0 && isItem(target) && nodes[0].type !== 'paragraph') index = 1; // an item starts with its line
    target.content = [...target.content.slice(0, index), ...nodes, ...target.content.slice(index)];
    return JSON.stringify(root); // parsed here, so changed in place
  }
  return null;
}

/** The blocks as nodes that can stand outside a list: in the list or quote they were in, else items in a list of their kind. */
function standing(blocks: readonly TakenBlock[], around: PlaceLevel | null, present: ReadonlySet<string>): JSONNode[] {
  if (around && !(around.id && present.has(around.id))) {
    const { type, attrs } = around;
    const fits = type === 'blockquote' ? blocks.every(({ node }) => !isItem(node)) : type in ITEM_OF && blocks.every(({ node }) => node.type === ITEM_OF[type]);
    if (fits) return [{ type, attrs, content: blocks.map(({ node }) => node) }];
  }
  const nodes: JSONNode[] = [];
  /** The list made for the item before, for the next one of its kind. */
  let made: JSONNode | undefined;
  for (const { node, list } of blocks) {
    if (!isItem(node) || !list) {
      made = undefined;
      nodes.push(node);
    } else if (made?.type === list) {
      made.content!.push(node);
    } else {
      made = { type: list, content: [node] };
      nodes.push(made);
    }
  }
  return nodes;
}

/** Where in `target` the blocks go: by the list they were in (when it can't hold them), then by the nearest neighbour. */
function indexAt(target: JSONNode, root: JSONNode, level: PlaceLevel, inner: PlaceLevel | undefined): number {
  const children = childrenOf(target);
  const at = new Map<string, number>();
  children.forEach((child, index) => blockIdsIn([child]).forEach((id) => at.set(id, index)));
  const around = inner?.id ? at.get(inner.id) : undefined;
  if (around !== undefined) return inner!.before.length > 0 ? around + 1 : around;
  for (let i = 0; i < Math.max(level.before.length, level.after.length); i++) {
    const before = at.get(level.before[i]);
    if (before !== undefined) return before + 1;
    const after = at.get(level.after[i]);
    if (after !== undefined) return after;
  }
  let end = children.length;
  if (target === root) while (end > 0 && isEmptyLine(children[end - 1])) end--;
  return end;
}

function findNode(node: JSONNode, id: string): JSONNode | null {
  if (idOf(node) === id) return node;
  for (const child of childrenOf(node)) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}
