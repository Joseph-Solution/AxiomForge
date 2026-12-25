// Pure helpers behind the block handle (docs/architecture/editor.md#block-handle).
// No DOM access here, so they run in headless tests; BlockHandle.tsx supplies real rects.

import type { Node as PMNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { BlocksSelection } from './blocksSelection';
import { plusSlashKey } from './slashCommands';

export const LIST_TYPES = new Set(['bulletList', 'orderedList', 'taskList']);
export const ITEM_TYPES = new Set(['listItem', 'taskItem']);

export interface VerticalRect {
  top: number;
  bottom: number;
}

export interface BlockHit {
  pos: number;
  node: PMNode;
}

/**
 * The block a handle should attach to at vertical position `y`: a top-level block, or, inside a
 * list, the list item under the pointer (nested lists included). A list itself is never the
 * target; its items are, like in Notion.
 */
export function findBlockAt(doc: PMNode, y: number, rectOf: (pos: number) => VerticalRect | null): BlockHit | null {
  const within = (pos: number) => {
    const r = rectOf(pos);
    return !!r && y >= r.top && y <= r.bottom;
  };

  const search = (parent: PMNode, firstChildPos: number): BlockHit | null => {
    let hit: BlockHit | null = null;
    parent.forEach((child, offset) => {
      if (hit) return;
      const pos = firstChildPos + offset;
      if (!within(pos)) return;
      hit = { pos, node: child };
      if (LIST_TYPES.has(child.type.name)) {
        hit = search(child, pos + 1) ?? hit;
      } else if (ITEM_TYPES.has(child.type.name)) {
        // An item's own text targets the item; a nested list inside it targets its nested items.
        child.forEach((grandchild, grandOffset) => {
          const grandPos = pos + 1 + grandOffset;
          if (LIST_TYPES.has(grandchild.type.name) && within(grandPos)) {
            hit = search(grandchild, grandPos + 1) ?? hit;
          }
        });
      }
    });
    return hit;
  };

  const hit = search(doc, 0);
  // A bare list hit (pointer between items) is not a useful target.
  return hit && LIST_TYPES.has((hit as BlockHit).node.type.name) ? null : hit;
}

/**
 * "+" on a block: put the cursor on a new line below it, pre-filled with "/" so the command menu
 * opens. An empty paragraph is reused instead of adding another. List items get a sibling item.
 * The "/" is marked (plusSlashKey), so closing the menu without a pick removes it again.
 */
export function insertBlockBelow(state: EditorState, pos: number): Transaction | null {
  const node = state.doc.nodeAt(pos);
  if (!node) return null;
  const { schema } = state;
  const slash = () => schema.nodes.paragraph.create(null, schema.text('/'));

  if (node.type.name === 'paragraph' && node.content.size === 0) {
    const tr = state.tr.insertText('/', pos + 1).setMeta(plusSlashKey, pos + 1);
    return tr.setSelection(TextSelection.create(tr.doc, pos + 2)).scrollIntoView();
  }

  const at = pos + node.nodeSize;
  let block: PMNode | null;
  let cursor: number;
  if (ITEM_TYPES.has(node.type.name)) {
    block = node.type.createAndFill(node.type.name === 'taskItem' ? { checked: false } : null, slash());
    cursor = at + 3; // into item, into paragraph, after "/"
  } else {
    block = slash();
    cursor = at + 2; // into paragraph, after "/"
  }
  if (!block) return null;
  const tr = state.tr.insert(at, block).setMeta(plusSlashKey, cursor - 1);
  return tr.setSelection(TextSelection.create(tr.doc, cursor)).scrollIntoView();
}

/**
 * Starts a native ProseMirror drag of the block at `pos`: selects it, fills the drag payload, and
 * marks the drag as a move, so ProseMirror's own drop handler removes the original and the block
 * keeps its blockId (blockIdExt.ts only strips IDs from copies).
 */
export function startBlockDrag(view: EditorView, pos: number, dataTransfer: DataTransfer, section?: { from: number; to: number } | null, several?: number): void {
  const { doc } = view.state;
  const selection = (several && section && BlocksSelection.between(doc, section.from, section.to)) || NodeSelection.create(doc, pos);
  view.dispatch(view.state.tr.setSelection(selection));
  // A folded heading is dragged with what it hides, and `several` blocks (so many) together: the fold
  // plugin's drop moves the whole section.
  const slice = section ? doc.slice(section.from, section.to) : selection.content();
  const { dom, text } = view.serializeForClipboard(slice);
  dataTransfer.clearData();
  dataTransfer.setData('text/html', dom.innerHTML);
  dataTransfer.setData('text/plain', text);
  dataTransfer.effectAllowed = 'copyMove';
  const image = several ? countImage(`${several} blocks`) : view.nodeDOM(pos);
  if (image instanceof HTMLElement) dataTransfer.setDragImage(image, 0, 0);
  view.dragging = Object.assign({ slice, move: true }, section ? { section } : {});
}

/** What the pointer carries for several blocks: how many. The browser draws it once, as the drag starts. */
function countImage(text: string): HTMLElement {
  const image = document.createElement('div');
  image.className = 'drag-count';
  image.textContent = text;
  document.body.append(image);
  setTimeout(() => image.remove());
  return image;
}

/**
 * The block's drag is over. A drop outside the note (a row of the list, or nowhere) leaves
 * ProseMirror's drag set, and its next drop of something else would then delete the selection as if
 * it were this block moving.
 */
export function endBlockDrag(view: EditorView): void {
  view.dragging = null;
}
