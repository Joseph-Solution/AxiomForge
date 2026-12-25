// Notion-style `/` command menu (docs/architecture/editor.md#slash-commands).

import { Extension, type Editor, type Range } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Suggestion } from '@tiptap/suggestion';
import { createSuggestionRenderer } from './suggestionRenderer';

export interface SlashItem {
  id: string;
  title: string;
  description: string;
  icon: string;
  aliases: string[];
  run: (editor: Editor, range: Range) => void;
}

const chainAt = (editor: Editor, range: Range) => editor.chain().focus().deleteRange(range);

export const SLASH_ITEMS: SlashItem[] = [
  { id: 'text', title: 'Text', description: 'Plain paragraph', icon: '¶', aliases: ['paragraph', 'p', 'plain'], run: (e, r) => chainAt(e, r).setParagraph().run() },
  { id: 'h1', title: 'Heading 1', description: 'Large section heading', icon: 'H1', aliases: ['#', 'title', 'heading'], run: (e, r) => chainAt(e, r).setHeading({ level: 1 }).run() },
  { id: 'h2', title: 'Heading 2', description: 'Medium section heading', icon: 'H2', aliases: ['##', 'subtitle', 'heading'], run: (e, r) => chainAt(e, r).setHeading({ level: 2 }).run() },
  { id: 'h3', title: 'Heading 3', description: 'Small section heading', icon: 'H3', aliases: ['###', 'heading'], run: (e, r) => chainAt(e, r).setHeading({ level: 3 }).run() },
  { id: 'bullet', title: 'Bulleted list', description: 'Simple bulleted list', icon: '•', aliases: ['ul', 'list', 'bullets', '-'], run: (e, r) => chainAt(e, r).toggleBulletList().run() },
  { id: 'numbered', title: 'Numbered list', description: 'List with numbering', icon: '1.', aliases: ['ol', 'ordered', 'list', 'numbers'], run: (e, r) => chainAt(e, r).toggleOrderedList().run() },
  { id: 'todo', title: 'To-do list', description: 'Track tasks with checkboxes', icon: '☐', aliases: ['task', 'checkbox', 'check', '[]'], run: (e, r) => chainAt(e, r).toggleTaskList().run() },
  { id: 'quote', title: 'Quote', description: 'Capture a quotation', icon: '❝', aliases: ['blockquote', 'citation', '>'], run: (e, r) => chainAt(e, r).toggleBlockquote().run() },
  { id: 'code', title: 'Code block', description: 'Monospaced code', icon: '</>', aliases: ['pre', 'snippet', '```'], run: (e, r) => chainAt(e, r).toggleCodeBlock().run() },
  { id: 'divider', title: 'Divider', description: 'Visual separator', icon: '—', aliases: ['hr', 'rule', 'separator', '---'], run: (e, r) => chainAt(e, r).setHorizontalRule().run() },
];

/** Case-insensitive match on title, id, and aliases. Prefix matches rank before substring matches. */
export function filterSlashItems(query: string, items: readonly SlashItem[] = SLASH_ITEMS): SlashItem[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q) return [...items];
  const score = (item: SlashItem): number => {
    const names = [item.title.toLowerCase(), item.id, ...item.aliases.map((a) => a.toLowerCase())];
    if (names.some((n) => n.startsWith(q))) return 2;
    if (names.some((n) => n.includes(q)) || item.title.toLowerCase().replace(/[\s-]/g, '').includes(q.replace(/[\s-]/g, ''))) return 1;
    return 0;
  };
  return items
    .map((item, index) => ({ item, index, s: score(item) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.index - b.index)
    .map((x) => x.item);
}

export const slashPluginKey = new PluginKey('axiomforgeSlash');

/**
 * The "/" that the block handle's "+" typed (docs/architecture/editor.md#block-handle): its
 * position, mapped through later edits, or null. "+" sets it with `tr.setMeta(plusSlashKey, pos)`.
 */
export const plusSlashKey = new PluginKey<number | null>('axiomforgePlusSlash');

const slashMenuOpen = (state: Parameters<typeof slashPluginKey.getState>[0]) =>
  (slashPluginKey.getState(state) as { active?: boolean } | undefined)?.active === true;

/**
 * When the menu that "+" opened closes without a pick (Esc, or the cursor leaves), its "/" goes,
 * and the new line stays empty. A "/" the user typed, or one followed by a filter, stays: that text
 * is theirs. Not an undo step: undo then removes the whole line "+" added.
 */
const plusSlashCleanup = () =>
  new Plugin<number | null>({
    key: plusSlashKey,
    state: {
      init: () => null,
      apply: (tr, value) => {
        const meta = tr.getMeta(plusSlashKey) as number | null | undefined;
        if (meta !== undefined) return meta;
        if (value === null) return null;
        const mapped = tr.mapping.mapResult(value, 1);
        return mapped.deleted ? null : mapped.pos;
      },
    },
    appendTransaction: (_trs, oldState, newState) => {
      const pos = plusSlashKey.getState(newState);
      if (pos == null || slashMenuOpen(newState)) return null;
      const tr = newState.tr.setMeta(plusSlashKey, null).setMeta('addToHistory', false);
      const $pos = newState.doc.resolve(pos);
      if (slashMenuOpen(oldState) && $pos.parent.isTextblock && $pos.parent.textContent === '/' && $pos.parentOffset === 0) {
        tr.delete(pos, pos + 1);
      }
      return tr;
    },
  });

export const SlashCommands = Extension.create({
  name: 'slashCommands',

  addProseMirrorPlugins() {
    return [
      Suggestion<SlashItem, SlashItem>({
        editor: this.editor,
        pluginKey: slashPluginKey,
        char: '/',
        startOfLine: false,
        allowSpaces: false,
        items: ({ query }) => filterSlashItems(query),
        command: ({ editor, range, props }) => props.run(editor, range),
        // Never in code blocks: "/" is ordinary text there.
        allow: ({ state, range }) => state.doc.resolve(range.from).parent.type.name !== 'codeBlock',
        render: createSuggestionRenderer<SlashItem>({
          pluginKey: slashPluginKey,
          toMenuItem: (item) => ({ key: item.id, title: item.title, description: item.description, icon: item.icon }),
          emptyText: 'No matching blocks',
        }),
      }),
      plusSlashCleanup(),
    ];
  },
});
