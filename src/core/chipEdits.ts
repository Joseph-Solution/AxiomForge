// Pure helpers over Tiptap JSON for changing or taking out a link's chips from outside the editor
// (IGraphStore.swapMember, removeLink and restoreLink, docs/architecture/inspector.md#members-and-upgrading).

import { RELATION_LINK_NODE, extractChips, parseContent, rewriteChips, type JSONNode } from './tiptap';

export interface ChipTarget {
  targetId: string;
  targetBlockId: string | null;
}

/** The body with this link's chips pointing at `to`. A chip's label stays: the user typed it. */
export function retargetChips(content: string, relationId: string, to: ChipTarget): string {
  const patches = extractChips(content).flatMap((chip, i) => (chip.relationId === relationId ? [[i, { ...to }] as const] : []));
  return rewriteChips(content, new Map(patches));
}

/** One text block that lost chips: where it is, and how it read before and after. */
export interface BlockEdit {
  /** Null for a block no editor has given an id yet: found by `path` then. */
  blockId: string | null;
  path: number[];
  before: JSONNode;
  after: JSONNode;
}

const idOf = (node: JSONNode) => (typeof node.attrs?.blockId === 'string' && node.attrs.blockId ? node.attrs.blockId : null);

/** The body without this link's chips, and what was changed; null if it has none. Nothing else is touched. */
export function takeChips(content: string, relationId: string): { content: string; edits: BlockEdit[] } | null {
  const root = parseContent(content);
  if (!root) return null;
  const isTaken = (node: JSONNode) => node.type === RELATION_LINK_NODE && node.attrs?.relationId === relationId;
  const edits: BlockEdit[] = [];
  const walk = (node: JSONNode, path: number[]): JSONNode => {
    if (!Array.isArray(node.content)) return node;
    if (!node.content.some(isTaken)) return { ...node, content: node.content.map((child, i) => walk(child, [...path, i])) };
    const { content: inline, ...rest } = node;
    const kept = joinText(inline.filter((child) => !isTaken(child)));
    const after: JSONNode = kept.length ? { ...node, content: kept } : rest;
    edits.push({ blockId: idOf(node), path, before: node, after });
    return after;
  };
  const left = walk(root, []);
  return edits.length ? { content: JSON.stringify(left), edits } : null;
}

/** Text on both sides of a chip is one text without it, as the editor has it. */
function joinText(nodes: readonly JSONNode[]): JSONNode[] {
  const joined: JSONNode[] = [];
  for (const node of nodes) {
    const last = joined.at(-1);
    if (last?.type === 'text' && node.type === 'text' && same(last.marks ?? [], node.marks ?? [])) joined[joined.length - 1] = { ...last, text: `${last.text ?? ''}${node.text ?? ''}` };
    else joined.push(node);
  }
  return joined;
}

/** Puts the blocks back as they were, wherever they are now; null if one is gone or reads differently since. */
export function putChipsBack(content: string, edits: readonly BlockEdit[]): string | null {
  const root = parseContent(content);
  if (!root) return null;
  const left = new Set(edits);
  const walk = (node: JSONNode, path: number[]): JSONNode => {
    for (const edit of left) {
      const here = edit.blockId ? idOf(node) === edit.blockId : path.join() === edit.path.join();
      if (!here || !same(withoutId(node), withoutId(edit.after))) continue;
      left.delete(edit);
      return idOf(node) ? { ...edit.before, attrs: { ...edit.before.attrs, blockId: idOf(node) } } : edit.before;
    }
    return Array.isArray(node.content) ? { ...node, content: node.content.map((child, i) => walk(child, [...path, i])) } : node;
  };
  const back = walk(root, []);
  return left.size ? null : JSON.stringify(back);
}

const withoutId = (node: JSONNode): JSONNode => ({ ...node, attrs: { ...node.attrs, blockId: null } });

/** Equal, whatever the order of the keys; one that is null reads as one left out. */
function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([, inner]) => inner != null)
            .sort(([x], [y]) => (x < y ? -1 : 1)),
        )
      : v,
  );
}
