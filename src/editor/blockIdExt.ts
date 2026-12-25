// Persistent block IDs (docs/architecture/editor.md#block-ids).
// A Note's body is a sequence of Blocks: paragraphs, headings, code blocks, quotes, lists and
// list items, rules, tables. Every block node (at any depth) carries a `blockId` ULID that survives
// edits, splits, undo, and drag-moves, so a link can point at one block (RelationRole.targetBlockId)
// and blocks can be dragged one by one.

import { Extension } from '@tiptap/core';
import { Fragment, Slice, type Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { newId } from '../core/id';

export const BLOCK_ID_ATTR = 'blockId';

/** Block node types that get an ID. Types not in the current schema are ignored. */
export const BLOCK_ID_TYPES = [
  'paragraph',
  'heading',
  'codeBlock',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'horizontalRule',
  'table',
  'image',
];

const isBlockIdType = (node: PMNode) => BLOCK_ID_TYPES.includes(node.type.name);

export const blockIdPluginKey = new PluginKey('axiomforgeBlockId');

/**
 * Transaction that gives every block node a unique blockId, or null if nothing is missing.
 * On duplicates the first node in document order keeps the ID. Not added to undo history.
 */
export function assignBlockIds(state: EditorState, makeId: () => string = newId): Transaction | null {
  const seen = new Set<string>();
  let tr: Transaction | null = null;
  state.doc.descendants((node, pos) => {
    if (isBlockIdType(node)) {
      const id: unknown = node.attrs[BLOCK_ID_ATTR];
      if (typeof id === 'string' && id && !seen.has(id)) {
        seen.add(id);
      } else {
        const fresh = makeId();
        seen.add(fresh);
        tr ??= state.tr;
        tr.setNodeAttribute(pos, BLOCK_ID_ATTR, fresh); // attr change: positions stay valid
      }
    }
    return !node.isTextblock; // descend into lists and quotes; textblocks hold only inline content
  });
  if (!tr) return null;
  return (tr as Transaction).setMeta('addToHistory', false).setMeta(blockIdPluginKey, true);
}

/** Clears every blockId in a slice so pasted/duplicated blocks get fresh IDs. */
export function stripBlockIds(slice: Slice): Slice {
  const strip = (fragment: Fragment): Fragment => {
    const nodes: PMNode[] = [];
    fragment.forEach((node) => {
      // Text (e.g. plain text pasted into a code block, whose slice is bare text) carries no id, and
      // NodeType.create can't build it: keep it as it is.
      if (node.isText) return void nodes.push(node);
      const content = node.isTextblock || node.content.size === 0 ? node.content : strip(node.content);
      const attrs = isBlockIdType(node) ? { ...node.attrs, [BLOCK_ID_ATTR]: null } : node.attrs;
      nodes.push(node.type.create(attrs, content, node.marks));
    });
    return Fragment.fromArray(nodes);
  };
  return new Slice(strip(slice.content), slice.openStart, slice.openEnd);
}

export function createBlockIdPlugin(makeId: () => string = newId): Plugin {
  return new Plugin({
    key: blockIdPluginKey,
    appendTransaction: (transactions, _oldState, newState) =>
      transactions.some((tr) => tr.docChanged) ? assignBlockIds(newState, makeId) : null,
    props: {
      // Paste and duplicate always mint new IDs. A drag-move inside the same editor keeps them
      // (the original is removed), so moving a block never changes its identity.
      transformPasted: (slice, view) => (view.dragging?.move ? slice : stripBlockIds(slice)),
    },
  });
}

export const BlockId = Extension.create({
  name: 'blockId',

  addGlobalAttributes() {
    return [
      {
        types: BLOCK_ID_TYPES,
        attributes: {
          [BLOCK_ID_ATTR]: {
            default: null,
            keepOnSplit: false, // the half after a split gets a fresh ID
            parseHTML: (element: HTMLElement) => element.getAttribute('data-block-id'),
            renderHTML: (attributes: Record<string, unknown>) =>
              attributes[BLOCK_ID_ATTR] ? { 'data-block-id': attributes[BLOCK_ID_ATTR] } : {},
          },
        },
      },
    ];
  },

  addProseMirrorPlugins() {
    return [createBlockIdPlugin()];
  },

  onCreate() {
    // Content loaded from the store (or a brand-new empty body) may lack IDs.
    const tr = assignBlockIds(this.editor.state);
    if (tr) this.editor.view.dispatch(tr);
  },
});

/** Item nodes whose first paragraph stands for the item (as `listBlocks` in core/tiptap.ts reads them). */
const ITEM_TYPES = new Set(['listItem', 'taskItem']);

/**
 * Enter at the very start of a non-empty block: an empty block goes in before it, and the text keeps
 * its blockId. A plain split would keep the id on the (empty) first half and give the text a new
 * one, so a link to the block (T1.3) would end up pointing at the empty line. In a list or to-do
 * item's first line, the new block is an empty item; elsewhere, an empty paragraph (also above a
 * heading). Null when this doesn't apply: a selection, mid-text, an empty block, or a code block.
 */
export function insertBlockBefore(state: EditorState): Transaction | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  const block = $from.parent;
  if (!block.isTextblock || block.type.spec.code || $from.parentOffset !== 0 || block.content.size === 0) return null;

  let depth = $from.depth;
  if (depth > 1 && ITEM_TYPES.has($from.node(depth - 1).type.name) && $from.index(depth - 1) === 0) depth -= 1;
  const node = $from.node(depth);
  const parent = $from.node(depth - 1);
  const index = $from.index(depth - 1);
  const paragraph = state.schema.nodes.paragraph;
  const type = depth < $from.depth ? node.type : paragraph && parent.canReplaceWith(index, index, paragraph) ? paragraph : node.type;
  const empty = type.createAndFill(type.name === 'taskItem' ? { checked: false } : null);
  if (!empty || !parent.canReplaceWith(index, index, type)) return null;
  return state.tr.insert($from.before(depth), empty).scrollIntoView();
}

/**
 * Enter at the start of a block keeps the block's identity (insertBlockBefore). Runs before the
 * list and paragraph Enter handlers; an open `[[` or `/` menu never sees it, since its cursor is
 * always after the typed trigger.
 */
export const KeepBlockOnEnter = Extension.create({
  name: 'keepBlockOnEnter',
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      Enter: ({ editor }) => {
        const tr = insertBlockBefore(editor.state);
        if (!tr) return false;
        editor.view.dispatch(tr);
        return true;
      },
    };
  },
});
