// Opening a note at one block (docs/architecture/editor.md#opening-at-a-block): a block link's
// Ctrl/⌘-click, or a block named in the Inspector, opens its note with the cursor at the start of
// that block, scrolled into view and briefly highlighted. The highlight is a node decoration, not a
// class on the DOM, so ProseMirror's redraws keep it.

import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { markdownBlockId } from '../markdown/body';
import { BLOCK_ID_ATTR } from './blockIdExt';

export const REVEALED_CLASS = 'block-revealed';
/** How long the highlight stays (the CSS fades it out over this time). */
export const REVEAL_MS = 1800;

export const blockRevealKey = new PluginKey<string | null>('axiomforgeBlockReveal');

/** Position of the block with `blockId` (exact match first, else by Markdown block id), or null. */
export function findBlockPos(doc: PMNode, blockId: string): number | null {
  let found: number | null = null;
  let byMarkdown: number | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    const id = node.attrs[BLOCK_ID_ATTR];
    if (typeof id === 'string' && id) {
      if (id === blockId) {
        found = pos;
        return false;
      }
      if (byMarkdown === null && markdownBlockId(id) === blockId) byMarkdown = pos;
    }
    return !node.isTextblock;
  });
  return found ?? byMarkdown;
}

/** Selection that places the cursor at the block at `pos` (leaf blocks select the node itself). */
export function blockRevealSelection(doc: PMNode, pos: number): Selection {
  const node = doc.nodeAt(pos);
  if (node?.isLeaf) return NodeSelection.isSelectable(node) ? NodeSelection.create(doc, pos) : Selection.near(doc.resolve(pos));
  return TextSelection.near(doc.resolve(pos + 1));
}

export const BlockReveal = Extension.create({
  name: 'blockReveal',

  addProseMirrorPlugins() {
    return [
      new Plugin<string | null>({
        key: blockRevealKey,
        state: {
          init: () => null,
          apply: (tr, value) => {
            const meta: unknown = tr.getMeta(blockRevealKey);
            return meta === undefined ? value : (meta as string | null);
          },
        },
        props: {
          decorations(state) {
            const blockId = blockRevealKey.getState(state);
            if (!blockId) return null;
            const pos = findBlockPos(state.doc, blockId);
            if (pos === null) return null;
            const node = state.doc.nodeAt(pos)!;
            return DecorationSet.create(state.doc, [Decoration.node(pos, pos + node.nodeSize, { class: REVEALED_CLASS })]);
          },
        },
      }),
    ];
  },
});

/**
 * Put the cursor at the start of the block with `blockId`, scroll it to the middle of the pane, and
 * highlight it for REVEAL_MS. False if the note has no such block (it was removed). Not an edit: the
 * selection and the highlight never touch the document or its undo history.
 */
export function revealBlock(editor: Editor, blockId: string): boolean {
  if (editor.isDestroyed) return false;
  const { state, view } = editor;
  const pos = findBlockPos(state.doc, blockId);
  if (pos === null) return false;
  const tr = state.tr
    .setSelection(blockRevealSelection(state.doc, pos))
    .setMeta(blockRevealKey, blockId)
    .setMeta('addToHistory', false);
  view.dispatch(tr);
  view.focus();
  const dom = view.nodeDOM(pos);
  if (dom instanceof HTMLElement) dom.scrollIntoView({ block: 'center' });
  setTimeout(() => {
    if (!editor.isDestroyed && blockRevealKey.getState(editor.state) === blockId) {
      editor.view.dispatch(editor.state.tr.setMeta(blockRevealKey, null).setMeta('addToHistory', false));
    }
  }, REVEAL_MS);
  return true;
}
