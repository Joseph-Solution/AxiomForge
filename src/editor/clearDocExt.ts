// Deleting everything leaves a plain line. See docs/architecture/editor.md (Deleting everything).
//
// Tiptap's own keymap does that: when the whole note was selected and is empty after an edit, it turns
// every block into plain text. But it never asks whether anything was deleted. With the blank lines of
// an empty note selected, a heading or a list was taken back at once; and since plain text means no
// block id either, it and our block ids answered each other forever, and the app froze (decision #111).
// A delete leaves a cursor, so here it acts only when no selection is left.

import { extensions } from '@tiptap/core';
import { Plugin } from '@tiptap/pm/state';

/** Tiptap's own keymap, replaced by EditorKeymap: pass this to every editor made with our extensions. */
export const CORE_EXTENSIONS = { keymap: false } as const;

export const EditorKeymap = extensions.Keymap.extend({
  addProseMirrorPlugins() {
    return (this.parent?.() ?? []).map(
      ({ spec }) =>
        new Plugin({
          ...spec,
          appendTransaction: (transactions, oldState, newState) =>
            newState.selection.empty ? spec.appendTransaction?.call(this as never, transactions, oldState, newState) : null,
        }),
    );
  },
});
