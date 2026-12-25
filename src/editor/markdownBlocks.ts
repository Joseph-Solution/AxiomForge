// Blocks read from Markdown (src/markdown/readMarkdown.ts), as the editor holds them.

import { Fragment, type Node as PMNode, type Schema } from '@tiptap/pm/model';
import { newId } from '../core/id';
import type { JSONNode } from '../core/tiptap';

/** The blocks as editor nodes, with neighbouring text of the same marks joined. Throws if the schema refuses one. */
export function blocksToFragment(schema: Schema, blocks: readonly JSONNode[]): Fragment {
  const build = ({ content, ...json }: JSONNode): PMNode => {
    const node = schema.nodeFromJSON(json);
    if (!content) return node;
    const filled = node.copy(Fragment.fromArray(content.map(build)));
    filled.check();
    return filled;
  };
  return Fragment.fromArray(blocks.map(build));
}

/**
 * A body exactly as the editor would save it: opening the note then changes nothing, so it keeps its
 * date. The editor ends every body with a paragraph (TrailingNode).
 */
export function blocksToBody(schema: Schema, blocks: readonly JSONNode[]): string {
  if (blocks.length === 0) return '';
  const last = blocks.at(-1)!.type === 'paragraph' ? [] : [{ type: 'paragraph', attrs: { blockId: newId() } }];
  return JSON.stringify(schema.topNodeType.create(null, blocksToFragment(schema, [...blocks, ...last])).toJSON());
}
