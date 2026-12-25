// Several blocks as one, in the editor (docs/architecture/editor.md#several-blocks): tints them, and lets
// Delete, Backspace and Enter act on the ones selected whole. The rules are in blockRange.ts and blockRangeActions.ts.

import { Extension } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { cursorAfter, deleteBlocks } from './blockRangeActions';
import { nodesOf } from './blockRange';
import { BlocksSelection } from './blocksSelection';
import { severalBlocks } from './foldExt';
import type { Range } from './outline';

export const SELECTED_CLASS = 'block-selected';

/** What the tint covers: the blocks ⋮⋮ would take together, and any selected whole. */
function tinted(state: EditorState): Range | null {
  return severalBlocks(state) ?? (state.selection instanceof BlocksSelection ? state.selection : null);
}

export const SeveralBlocks = Extension.create({
  name: 'severalBlocks',
  priority: 1200, // before the lists' and the folds' own keys

  addProseMirrorPlugins() {
    // Selecting with the mouse redraws on every movement: the tint is built again only when it changes.
    let last: { doc: PMNode; from: number; to: number; set: DecorationSet } | null = null;
    return [
      new Plugin({
        key: new PluginKey('axiomforgeSeveralBlocks'),
        props: {
          decorations: (state) => {
            const range = tinted(state);
            if (!range) return null;
            if (last?.doc !== state.doc || last.from !== range.from || last.to !== range.to) {
              const blocks = nodesOf(state.doc, range).map(({ pos, node }) => Decoration.node(pos, pos + node.nodeSize, { class: SELECTED_CLASS }));
              last = { doc: state.doc, from: range.from, to: range.to, set: DecorationSet.create(state.doc, blocks) };
            }
            return last.set;
          },
        },
      }),
    ];
  },

  addKeyboardShortcuts() {
    const onBlocks = (act: typeof deleteBlocks) => () => {
      const { state, view } = this.editor;
      if (!(state.selection instanceof BlocksSelection)) return false;
      view.dispatch(act(state, state.selection));
      return true;
    };
    // Enter's own commands take any selection for one in text: they split the list, or fail (nested items).
    return { Delete: onBlocks(deleteBlocks), Backspace: onBlocks(deleteBlocks), Enter: onBlocks(cursorAfter) };
  },
});
