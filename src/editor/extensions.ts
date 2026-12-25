// The editor's extension list, shared by BlockEditor and the headless tests.

import type { AnyExtension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { OrderedList, TaskItem, TaskList } from '@tiptap/extension-list';
import type { IGraphStore } from '../store/interface';
import { BlockId, KeepBlockOnEnter } from './blockIdExt';
import { BlockReveal } from './blockReveal';
import { EditorKeymap } from './clearDocExt';
import { ChipKeys, LinkSuggestion, RelationLink } from './relationLinkExt';
import { FileDropGuard } from './fileDropExt';
import { FindInNote } from './findExt';
import { Folding } from './foldExt';
import { Hints, SLASH_HINT } from './hintExt';
import { MarkdownPaste } from './markdownPasteExt';
import { WebLinkOpen } from './webLinkExt';
import { SeveralBlocks } from './blocksExt';
import { SlashCommands } from './slashCommands';

/**
 * A numbered list whose pasted `start` is empty or no number starts at 1, as a browser shows it: Tiptap's
 * own reads it as NaN, which is saved as null (I-22). See docs/architecture/editor.md.
 */
export const PastedStartList = OrderedList.extend({
  addAttributes() {
    const own = this.parent?.() ?? {};
    return {
      ...own,
      start: {
        ...own.start,
        parseHTML: (element: HTMLElement) => {
          const start = parseInt(element.getAttribute('start') ?? '', 10);
          return Number.isFinite(start) ? start : 1;
        },
      },
    };
  },
});

export interface EditorExtensionOptions {
  emptyPlaceholder?: string;
  /** Graph store for `[[ ]]` search, link creation, and live chip labels. Omitted in headless tests. */
  store?: IGraphStore | null;
  /** The entity being edited (the `source` of links typed here). */
  entityId?: string | null;
}

export function createEditorExtensions(options: EditorExtensionOptions = {}): AnyExtension[] {
  const emptyPlaceholder = options.emptyPlaceholder ?? `Start writing… ${SLASH_HINT.toLowerCase()}`;
  const store = options.store ?? null;
  return [
    EditorKeymap, // first, where Tiptap's own is: every other extension's keys come before it
    StarterKit.configure({
      // Ctrl/⌘-click opens a web link (WebLinkOpen); a plain click edits it. No hover hint through
      // HTMLAttributes: `title` is a stored link attribute, so a copied link would keep the hint.
      link: { openOnClick: false, autolink: true, defaultProtocol: 'https' },
      dropcursor: { color: 'var(--accent)', width: 2 },
      orderedList: false,
    }),
    PastedStartList,
    TaskList,
    TaskItem.configure({ nested: true }),
    BlockId,
    KeepBlockOnEnter,
    Folding.configure({ getNoteId: () => options.entityId ?? null }),
    SeveralBlocks,
    BlockReveal,
    FindInNote,
    Hints.configure({ emptyNote: emptyPlaceholder }),
    SlashCommands,
    WebLinkOpen,
    FileDropGuard,
    MarkdownPaste,
    RelationLink.configure({ store, getHostId: () => options.entityId ?? null }),
    LinkSuggestion.configure({ store, getSourceId: () => options.entityId ?? null }),
    ChipKeys,
  ];
}
