// The editor refuses files dragged in from the OS: the pointer shows "no drop" and nothing happens.
// ProseMirror otherwise claims every drag over the editor (preventDefault on dragover), which shows
// a "copy" pointer for a file and then silently drops nothing, and keeps the page-wide guard
// (src/ui/windowGuards.ts) from refusing it. Text and the editor's own block drags are untouched.
// See docs/architecture/desktop-shell.md (Stray drops) and docs/architecture/editor.md.

import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';

/** Whether a drag carrying these `dataTransfer.types` is refused by the editor. */
export function editorRefusesDrag(types: readonly string[] | null | undefined): boolean {
  return !!types && types.includes('Files');
}

function refuse(event: DragEvent): boolean {
  if (!editorRefusesDrag(event.dataTransfer ? [...event.dataTransfer.types] : null)) return false;
  event.preventDefault(); // ours: the page must not open the file either
  if (event.dataTransfer && event.type !== 'drop') event.dataTransfer.dropEffect = 'none';
  return true; // ProseMirror skips its own handler
}

export const FileDropGuard = Extension.create({
  name: 'fileDropGuard',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey('axiomforgeFileDropGuard'),
        props: {
          handleDOMEvents: {
            dragenter: (_view, event) => refuse(event),
            dragover: (_view, event) => refuse(event),
            drop: (_view, event) => refuse(event),
          },
        },
      }),
    ];
  },
});
