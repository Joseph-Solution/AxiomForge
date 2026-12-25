// `[[ ]]` links (docs/architecture/linking.md): the inline chip node and the `[[` search popup.
//
// Flow: typing `[[` also inserts the closing `]]` (linkBrackets.ts) and opens SuggestionMenu with
// fuzzy-ranked notes (+ "Create"). Picking one replaces the whole `[[…]]`. It mints
// the relation id (and the new note id) up front, inserts the chip immediately, then persists
// with store.createBinaryLink(source, target, { id }). If the debounced save reaches the store
// first, saveContent recreates the relation under the same id and createBinaryLink is a no-op.
// `[[Note#text` lists the note's blocks instead; picking one makes a block link, whose chip and
// link carry the block's id (`targetBlockId`, docs/architecture/linking.md#block-links).
// `[[Note|label` gives the chip a label (`alias`) shown instead of the name (#aliases). Typing the
// `]]` that closes the link completes it without a pick (#completing-with-). A selected chip
// answers Enter (inspect) and Ctrl/⌘+Enter (open), as a click and a Ctrl/⌘-click do (ChipKeys).

import { Extension, Node, mergeAttributes, type Editor, type Range } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { Suggestion } from '@tiptap/suggestion';
import { newId } from '../core/id';
import { RELATION_LINK_NODE, blockSnippet } from '../core/tiptap';
import type { EntitySummary } from '../core/types';
import type { IGraphStore } from '../store/interface';
import {
  closeLinkBrackets,
  closedLinkBefore,
  deleteBracketPair,
  isOpenLinkText,
  hasFullWidthBracket,
  linkRange,
  normalizeFullWidth,
  replaceClosedLink,
  stepOverLinkBracket,
} from './linkBrackets';
import { blockNote, buildLinkItems, completeLink, type LinkItem } from './linkModel';
import { dispatchOwnStep } from './ownStep';
import { RelationChip } from './RelationChip';
import { createSuggestionRenderer } from './suggestionRenderer';

export interface RelationLinkOptions {
  store: IGraphStore | null;
  /** The entity being edited: a chip linking to one of its own blocks reads the live document. */
  getHostId: () => string | null;
}

/**
 * DOM events the editor raises for its React host (BlockEditor listens on its shell element):
 * a chip click, and a link write that failed. A plain click inspects the relation; Ctrl/⌘-click
 * (`openTarget`) opens the target note.
 */
export const OPEN_LINK_EVENT = 'axiomforge:open-link';
export const LINK_ERROR_EVENT = 'axiomforge:link-error';
export interface OpenLinkDetail {
  relationId: string;
  targetId: string;
  /** The block a block link points at: opening the target shows that block. */
  targetBlockId: string | null;
  openTarget: boolean;
}

export const RelationLink = Node.create<RelationLinkOptions>({
  name: RELATION_LINK_NODE,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return { store: null, getHostId: () => null };
  },

  addAttributes() {
    return {
      relationId: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-relation-id') ?? '',
        renderHTML: (attributes: Record<string, unknown>) => ({ 'data-relation-id': attributes.relationId }),
      },
      targetId: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-target-id') ?? '',
        renderHTML: (attributes: Record<string, unknown>) => ({ 'data-target-id': attributes.targetId }),
      },
      // A block link: the target's block (its blockId). Absent on whole-note links and on chips
      // saved before T1.3, which read as null.
      targetBlockId: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-target-block-id') || null,
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.targetBlockId ? { 'data-target-block-id': attributes.targetBlockId } : {},
      },
      // `[[Note|label]]`: the label the chip shows instead of the target's name. Kept in the body with
      // the chip (it travels with copy and paste), never on the link: a label is not an upgrade.
      alias: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-alias') || null,
        renderHTML: (attributes: Record<string, unknown>) => (attributes.alias ? { 'data-alias': attributes.alias } : {}),
      },
    };
  },

  // Copy/paste keeps the ids; saveContent then gives a pasted chip its own relation (remap).
  parseHTML() {
    return [{ tag: `span[data-type="${RELATION_LINK_NODE}"]` }];
  },

  renderHTML({ HTMLAttributes }) {
    return ['span', mergeAttributes({ 'data-type': RELATION_LINK_NODE, class: 'relation-chip' }, HTMLAttributes), '[[link]]'];
  },

  renderText() {
    return '[[link]]';
  },

  addNodeView() {
    return ReactNodeViewRenderer(RelationChip);
  },
});

export interface LinkSuggestionOptions {
  store: IGraphStore | null;
  /** The entity being edited: the link's `source`. */
  getSourceId: () => string | null;
}

export const linkPluginKey = new PluginKey('axiomforgeLink');

/** The chip's attributes for a picked item, with fresh ids (and a new note's id for Create). */
function chipAttrs(item: LinkItem): { relationId: string; targetId: string; targetBlockId: string | null; alias: string | null } {
  return {
    relationId: newId(),
    targetId: item.kind === 'create' ? newId() : item.entity.id,
    targetBlockId: item.kind === 'block' ? item.block.blockId : null,
    alias: item.alias || null,
  };
}

/**
 * Writes the chip's link (and the new note, for Create). A failure reaches the app as LINK_ERROR_EVENT.
 * Two writes, on purpose: the chip is in the text already, so when only the link fails (the note being
 * written was deleted elsewhere, say), the new note must stay for the next save to link the chip to it.
 */
function persistLink(editor: Editor, store: IGraphStore, sourceId: string, item: LinkItem, attrs: ReturnType<typeof chipAttrs>): void {
  const { relationId, targetId, targetBlockId } = attrs;
  void (async () => {
    if (item.kind === 'create') await store.createNote({ id: targetId, title: item.title });
    await store.createBinaryLink(sourceId, targetId, { id: relationId, targetBlockId });
  })().catch((error: unknown) => {
    if (editor.isDestroyed) console.error('[AxiomForge] link failed', error);
    else editor.view.dom.dispatchEvent(new CustomEvent(LINK_ERROR_EVENT, { bubbles: true, detail: error }));
  });
}

function insertLink(editor: Editor, range: Range, item: LinkItem, options: LinkSuggestionOptions): void {
  const { store } = options;
  const sourceId = options.getSourceId();
  if (!store || !sourceId) return;

  const attrs = chipAttrs(item);
  editor
    .chain()
    .focus()
    .insertContentAt(linkRange(editor.state, range), [
      { type: RELATION_LINK_NODE, attrs },
      { type: 'text', text: ' ' },
    ])
    .run();
  persistLink(editor, store, sourceId, item, attrs);
}

/** The body of the note a `Note#text` query asks for; `liveBody` is the current note's, as it is in the editor. */
async function loadBlockBody(
  store: IGraphStore,
  query: string,
  entities: readonly EntitySummary[],
  sourceId: string | null,
  liveBody: () => string,
): Promise<string | undefined> {
  const note = blockNote(query, entities, sourceId);
  if (!note) return undefined;
  return note.id === sourceId ? liveBody() : (await store.getEntity(note.id))?.content;
}

/** The `[[` menu's items for a query; the current note's blocks come from the live document. */
async function linkItems(store: IGraphStore, editor: Editor, query: string, sourceId: string | null, limit: number): Promise<LinkItem[]> {
  const entities = await store.listSummaries();
  const blockBody = await loadBlockBody(store, query, entities, sourceId, () => JSON.stringify(editor.getJSON()));
  return buildLinkItems(query, entities, sourceId, limit, blockBody);
}

/**
 * Typing `]]` closed `[[query]]` at `link`: link what the query names without a pick
 * (linkModel.completeLink). The target is found after a store read, so the chip replaces the text
 * only if it is still there, unchanged; typing after the `]]` meanwhile is kept. The chip is its own
 * undo step, apart from what is typed next: Ctrl+Z gives back the typed `[[query]]`. No space is
 * added after it (you typed the brackets, so the next key is yours).
 */
async function completeTypedLink(
  editor: Editor,
  link: { from: number; to: number; query: string },
  options: LinkSuggestionOptions,
): Promise<void> {
  const { store } = options;
  const sourceId = options.getSourceId();
  if (!store || !sourceId) return;
  const entities = await store.listSummaries();
  if (editor.isDestroyed) return;
  // The live document without the typed `[[…]]`, whose own text would otherwise match its query
  // and make every `[[#text]]` look ambiguous.
  const liveBody = () => JSON.stringify(withoutRange(editor.state, link).toJSON());
  const blockBody = await loadBlockBody(store, link.query, entities, sourceId, liveBody);
  const item = completeLink(link.query, entities, sourceId, blockBody);
  if (!item || editor.isDestroyed) return;
  const { state } = editor;
  const dismissed = (linkPluginKey.getState(state) as { dismissedRange?: Range | null } | undefined)?.dismissedRange;
  if (dismissed && dismissed.from === link.from) return; // Esc: the brackets stay as text
  const attrs = chipAttrs(item);
  const tr = replaceClosedLink(state, link, state.schema.nodes[RELATION_LINK_NODE]!.create(attrs));
  if (!tr) return;
  dispatchOwnStep(editor.view, tr);
  persistLink(editor, store, sourceId, item, attrs);
}

/** The link of the chip the selection holds (← / → onto a chip selects it), or null. */
export function selectedChipLink(state: EditorState, openTarget: boolean): OpenLinkDetail | null {
  const { selection } = state;
  return selection instanceof NodeSelection ? chipLink(selection.node, openTarget) : null;
}

/** The link of this node, or null if it isn't a chip. */
export function chipLink(node: PMNode, openTarget: boolean): OpenLinkDetail | null {
  if (node.type.name !== RELATION_LINK_NODE) return null;
  const { relationId, targetId, targetBlockId } = node.attrs as Record<string, unknown>;
  return {
    relationId: String(relationId ?? ''),
    targetId: String(targetId ?? ''),
    targetBlockId: typeof targetBlockId === 'string' && targetBlockId ? targetBlockId : null,
    openTarget,
  };
}

/** The document with `range` deleted, or as it is if the range no longer fits. */
function withoutRange(state: EditorState, range: Range) {
  return range.to <= state.doc.content.size ? state.tr.delete(range.from, range.to).doc : state.doc;
}

/** Enter / Ctrl/⌘+Enter on a selected chip: what a click / Ctrl/⌘-click does. */
function openSelectedChip(view: EditorView, openTarget: boolean): boolean {
  const detail = selectedChipLink(view.state, openTarget);
  if (!detail) return false;
  view.dom.dispatchEvent(new CustomEvent(OPEN_LINK_EVENT, { bubbles: true, detail }));
  return true;
}

/**
 * Chips by keyboard: ← / → select a chip (ProseMirror's own behaviour for a selectable atom), and
 * then Enter inspects it and Ctrl/⌘+Enter opens its note, instead of splitting the line or adding a
 * line break. Above StarterKit, whose hard break also takes Mod-Enter.
 */
export const ChipKeys = Extension.create({
  name: 'chipKeys',
  priority: 1000,
  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => openSelectedChip(editor.view, false),
      'Mod-Enter': ({ editor }) => openSelectedChip(editor.view, true),
    };
  },
});

export const LinkSuggestion = Extension.create<LinkSuggestionOptions>({
  name: 'linkSuggestion',

  addOptions() {
    return { store: null, getSourceId: () => null };
  },

  addProseMirrorPlugins() {
    const options = this.options;
    const editor = this.editor;
    const { store } = options;
    if (!store) return []; // headless schema/tests: no store, no popup

    const isMenuOpen = (state: EditorState) => !!(linkPluginKey.getState(state) as { active?: boolean } | undefined)?.active;
    /** A `]]` just closed `[[query]]` at the cursor: link it (completeTypedLink). */
    const completeIfClosed = (view: EditorView) => {
      const link = closedLinkBefore(view.state, view.state.selection.from);
      if (!link) return;
      completeTypedLink(editor, link, options).catch((error: unknown) => {
        if (!editor.isDestroyed) view.dom.dispatchEvent(new CustomEvent(LINK_ERROR_EVENT, { bubbles: true, detail: error }));
      });
    };
    /**
     * Once an input method's text is in the document (and its composition has ended), correct a
     * full-width bracket before the cursor; a `】` that closes a link completes it, as `]` does.
     */
    const afterInputMethod = (view: EditorView, tries = 0) => {
      setTimeout(() => {
        if (editor.isDestroyed) return;
        // ProseMirror ends a composition a moment after `compositionend`: wait for it (about 1 s at most).
        if (view.composing) {
          if (tries < 50) afterInputMethod(view, tries + 1);
          return;
        }
        const menuOpen = isMenuOpen(view.state);
        const tr = normalizeFullWidth(view.state);
        if (!tr) return;
        view.dispatch(tr);
        if (menuOpen) completeIfClosed(view);
      }, tries === 0 ? 0 : 20);
    };

    return [
      Suggestion<LinkItem, LinkItem>({
        editor,
        pluginKey: linkPluginKey,
        char: '[[',
        allowSpaces: true, // note titles have spaces
        allowedPrefixes: null, // like Obsidian: `word[[` works too
        startOfLine: false,
        // Not in code blocks, and not on a `[[…]]` that is already closed (linkBrackets.ts).
        allow: ({ state, range }) =>
          state.doc.resolve(range.from).parent.type.name !== 'codeBlock' &&
          isOpenLinkText(state.doc.textBetween(range.from, range.to, '\uFFFC', '\uFFFC')),
        // The current note's blocks come from the live document: its newest ones may not be saved yet.
        items: ({ query, editor }) => linkItems(store, editor, query, options.getSourceId(), 8),
        command: ({ editor, range, props }) => insertLink(editor, range, props, options),
        render: createSuggestionRenderer<LinkItem>({
          pluginKey: linkPluginKey,
          emptyText: 'Type a note name to link or create it; Note#text links one of its blocks; Note|label shows a label',
          toMenuItem: (item) => {
            const shown = item.alias ? ` · shown as “${item.alias}”` : '';
            const key = item.alias ? `|${item.alias}` : '';
            return item.kind === 'create'
              ? { key: `__create${key}`, title: `Create “${item.title}”`, description: `New note, linked here${shown}`, icon: '+' }
              : item.kind === 'block'
                ? {
                    key: `block:${item.block.blockId}${key}`,
                    title: blockSnippet(item.block.text, 60),
                    description: (item.isSelf ? 'Block in this note' : `Block in “${item.noteName}”`) + shown,
                    icon: item.block.type === 'heading' ? 'H' : '¶',
                  }
                : {
                    key: `${item.entity.id}${key}`,
                    title: item.name,
                    description: (item.isSelf ? 'This note (self-link)' : item.entity.kind === 'relation' ? 'Relation' : 'Note') + shown,
                    icon: item.entity.kind === 'relation' ? '⟷' : '▤',
                  };
          },
        }),
      }),
      // After the popup, so its keys (Enter, Esc, and cancelling a waiting Enter) come first.
      // `[[` → `[[|]]`, step over a typed `]`, Backspace deletes an empty `[]` pair; the `]]` that
      // closes an open link (while its menu is open, so not after Esc) completes it. A full-width
      // bracket from an input method goes in as committed, then is corrected (normalizeFullWidth).
      new Plugin({
        // Undo that gives back a closed `[[…]]` (a completed link undone) dismisses the menu, as Esc
        // does, so the next Enter is a new line, not the same link again. Dismissed, it stays shut
        // through the selection updates that follow. ("history$" is prosemirror-history's meta key.)
        appendTransaction: (transactions, _old, state) => {
          if (!transactions.some((tr) => tr.getMeta('history$'))) return null;
          const menu = linkPluginKey.getState(state) as { active?: boolean; text?: string | null } | undefined;
          return menu?.active && menu.text?.endsWith(']]') ? state.tr.setMeta(linkPluginKey, { exit: true }) : null;
        },
        props: {
          handleTextInput: (view, from, to, text) => {
            if (hasFullWidthBracket(text)) {
              afterInputMethod(view);
              return false;
            }
            const menuOpen = isMenuOpen(view.state);
            const tr = closeLinkBrackets(view.state, from, to, text) ?? stepOverLinkBracket(view.state, from, to, text);
            if (tr) view.dispatch(tr);
            if (!(menuOpen && from === to && text.endsWith(']'))) return !!tr;
            if (!tr) view.dispatch(view.state.tr.insertText(text, from, to));
            completeIfClosed(view);
            return true;
          },
          handleDOMEvents: {
            compositionend: (view) => {
              afterInputMethod(view);
              return false;
            },
          },
          handleKeyDown: (view, event) => {
            if (event.key !== 'Backspace' || event.ctrlKey || event.metaKey || event.altKey) return false;
            const tr = deleteBracketPair(view.state);
            if (!tr) return false;
            view.dispatch(tr);
            return true;
          },
        },
      }),
    ];
  },
});
