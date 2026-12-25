// Shows a body the store changed in an open editor (docs/architecture/editor.md#moving-a-block-to-another-note):
// only what differs is replaced, outside undo history, so the typing before it can still be undone after a
// change in the Inspector (a moved block empties the history: docs/architecture/undo.md#moved-blocks).
// Pure, so it is unit-tested headless.

import type { Node as PMNode } from '@tiptap/pm/model';
import { closeHistory } from '@tiptap/pm/history';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { blockIdsIn } from '../core/blockMove';
import { RELATION_LINK_NODE, parseContent, type JSONNode } from '../core/tiptap';
import { STORE_SYNC_META } from './chipSync';

/** The transaction that makes the note read as `stored`; null when it already does, or `stored` can't be drawn. */
export function storedBodyTransaction(state: EditorState, stored: string): Transaction | null {
  const json = parseContent(stored);
  const next = json ? state.schema.nodeFromJSON(json) : state.schema.topNodeType.createAndFill();
  if (!next || next.eq(state.doc)) return null;

  const tr = state.tr;
  // Chips that point elsewhere now (a block they link to moved) first, each on its own: they can be
  // anywhere, and one range from the first to the last change would replace all the text between.
  const targets = chipTargets(next);
  state.doc.descendants((node, pos) => {
    if (node.type.name !== RELATION_LINK_NODE) return true;
    const target = targets.get(node.attrs.relationId as string);
    if (target !== undefined && target !== node.attrs.targetId) tr.setNodeAttribute(pos, 'targetId', target);
    return false;
  });

  replaceChanged(tr, next);
  return closeHistory(tr.setMeta('addToHistory', false).setMeta(STORE_SYNC_META, true));
}

/**
 * Whether one of the two has a block with something in it that the other lacks. An empty line doesn't count:
 * the editor adds one after a list at the end that the store hasn't seen. One whose text was taken out stays,
 * under its id.
 */
export function blocksDiffer(doc: PMNode, stored: string): boolean {
  const json = parseContent(stored);
  const [mine, theirs] = [[doc.toJSON() as JSONNode], json ? [json] : []];
  const filled = (node: JSONNode): JSONNode[] =>
    node.type === 'paragraph' && !node.content ? [] : [{ ...node, content: node.content?.flatMap(filled) }];
  const lacks = (from: JSONNode[], other: JSONNode[]) => {
    const all = blockIdsIn(other);
    return [...blockIdsIn(from.flatMap(filled))].some((id) => !all.has(id));
  };
  return lacks(mine, theirs) || lacks(theirs, mine);
}

/** Makes the document read as `next`, replacing only from the first difference to the last. */
export function replaceChanged(tr: Transaction, next: PMNode): void {
  const start = tr.doc.content.findDiffStart(next.content);
  if (start === null) return;
  const end = tr.doc.content.findDiffEnd(next.content)!;
  const overlap = Math.max(0, start - Math.min(end.a, end.b)); // the same text on both sides of the change
  tr.replace(start, end.a + overlap, next.slice(start, end.b + overlap));
  if (!tr.doc.eq(next)) tr.replaceWith(0, tr.doc.content.size, next.content);
}

function chipTargets(doc: PMNode): Map<string, string> {
  const targets = new Map<string, string>();
  doc.descendants((node) => {
    if (node.type.name === RELATION_LINK_NODE) targets.set(node.attrs.relationId as string, node.attrs.targetId as string);
    return true;
  });
  return targets;
}
