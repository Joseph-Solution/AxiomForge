// The selection of several whole blocks (docs/architecture/editor.md#several-blocks), as NodeSelection is of
// one: copy, cut, typing and undo treat them as selected like any text. Pure.

import type { Node as PMNode } from '@tiptap/pm/model';
import { Selection, type SelectionBookmark } from '@tiptap/pm/state';
import type { Mappable } from '@tiptap/pm/transform';
import { LIST_TYPES } from './blockHandleUtils';

/** Whether ⋮⋮ acts on this node's children one by one: the note, and a list. */
export const holdsBlocks = (node: PMNode) => node.type.name === 'doc' || LIST_TYPES.has(node.type.name);

/** Whole blocks next to each other, selected as one: by ⋮⋮ and Shift+click, or by an action on several. */
export class BlocksSelection extends Selection {
  /** Null unless both positions are between children of the same note or list, with one at least between them. */
  static between(doc: PMNode, anchor: number, head: number): BlocksSelection | null {
    if (anchor === head || Math.min(anchor, head) < 0 || Math.max(anchor, head) > doc.content.size) return null;
    const [$anchor, $head] = [doc.resolve(anchor), doc.resolve(head)];
    return $anchor.sameParent($head) && holdsBlocks($anchor.parent) ? new BlocksSelection($anchor, $head) : null;
  }

  map(doc: PMNode, mapping: Mappable): Selection {
    const forward = this.anchor < this.head;
    const anchor = mapping.map(this.anchor, forward ? 1 : -1);
    const head = mapping.map(this.head, forward ? -1 : 1);
    return (anchor < head === forward ? BlocksSelection.between(doc, anchor, head) : null) ?? Selection.near(doc.resolve(anchor));
  }

  eq(other: Selection): boolean {
    return other instanceof BlocksSelection && other.anchor === this.anchor && other.head === this.head;
  }

  toJSON() {
    return { type: 'blocks', anchor: this.anchor, head: this.head };
  }

  getBookmark(): SelectionBookmark {
    return new BlocksBookmark(this.anchor, this.head);
  }
}
// The blocks are tinted; the browser's own highlight stays hidden.
BlocksSelection.prototype.visible = false;

class BlocksBookmark implements SelectionBookmark {
  readonly anchor: number;
  readonly head: number;
  constructor(anchor: number, head: number) {
    this.anchor = anchor;
    this.head = head;
  }
  map(mapping: Mappable) {
    return new BlocksBookmark(mapping.map(this.anchor), mapping.map(this.head));
  }
  resolve(doc: PMNode): Selection {
    return BlocksSelection.between(doc, this.anchor, this.head) ?? Selection.near(doc.resolve(Math.min(this.anchor, doc.content.size)));
  }
}
