// The muted hint in the empty block the cursor is in. See docs/architecture/editor.md (Hints).
//
// Tiptap's Placeholder asks for the hint while an edit is being applied, when `editor.state` is still
// the document before it: the hint was often the wrong one, and a paste that ended in an empty block
// past the old document's end threw and was lost (decision #110). This one reads only the state it draws.

import { Extension, isNodeEmpty } from '@tiptap/core';
import { AllSelection, Plugin, PluginKey, Selection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

export const SLASH_HINT = "Type '/' for commands, '[[' to link";

/** The empty block the cursor is in, and its hint; null when the cursor is in text. */
export function hintAt({ doc, selection }: EditorState, emptyNoteHint: string): { from: number; to: number; text: string } | null {
  // Ctrl+A selects the document itself, not a place in a block.
  const { $anchor } = selection instanceof AllSelection ? Selection.atStart(doc) : selection;
  const block = $anchor.parent;
  if (!block.isTextblock || block.content.size > 0) return null;
  const holder = $anchor.node(-1).type.name;
  const text =
    block.type.name === 'heading' ? `Heading ${block.attrs.level}`
    : holder === 'taskItem' ? 'To-do'
    : holder === 'listItem' ? 'List'
    : isNodeEmpty(doc) ? emptyNoteHint
    : SLASH_HINT;
  return { from: $anchor.before(), to: $anchor.after(), text };
}

export const Hints = Extension.create<{ emptyNote: string }>({
  name: 'hints',

  addOptions() {
    return { emptyNote: SLASH_HINT };
  },

  addProseMirrorPlugins() {
    const { emptyNote } = this.options;
    return [
      new Plugin({
        key: new PluginKey('axiomforgeHints'),
        props: {
          decorations: (state) => {
            const hint = hintAt(state, emptyNote);
            return hint && DecorationSet.create(state.doc, [Decoration.node(hint.from, hint.to, { class: 'is-empty', 'data-placeholder': hint.text })]);
          },
        },
      }),
    ];
  },
});
