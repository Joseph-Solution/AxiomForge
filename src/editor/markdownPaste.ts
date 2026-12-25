// Pasted plain text that is Markdown becomes blocks and links (docs/architecture/editor.md#pasting-markdown).
// Pure conversion logic; the Tiptap extension lives in ./markdownPasteExt.ts so markdown-it is loaded only
// on the first Markdown-like paste.

import { Slice } from '@tiptap/pm/model';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { JSONNode } from '../core/tiptap';
import { readMarkdown } from '../markdown/readMarkdown';
import { blocksToFragment } from './markdownBlocks';

const hasText = (node: JSONNode): boolean => !!node.text?.trim() || (node.content ?? []).some(hasText);
/** Code only between fences: people indent plain text too. */
const isBlockSyntax = (node: JSONNode, text: string) => node.type !== 'paragraph' && hasText(node) && (node.type !== 'codeBlock' || /^\s*(```|~~~)/m.test(text));
/** A link written as Markdown: `[text](url)`, not a bare URL, which the editor links itself. */
const hasNamedLink = (node: JSONNode): boolean =>
  ((node.marks ?? []) as JSONNode[]).some((mark) => mark.type === 'link' && mark.attrs?.href !== node.text) || (node.content ?? []).some(hasNamedLink);

/**
 * The paste of `text` as Markdown, or null to paste it as plain text: the cursor is in code, or the text
 * has no Markdown blocks and no `[text](url)` (`isMarkdown`: it is Markdown all the same). One line
 * pasted into a line that has text stays in it: there "- 5" and "# 1" are no list and no heading.
 */
export function pasteMarkdown(state: EditorState, text: string, isMarkdown = false): Transaction | null {
  const { $from, $to } = state.selection;
  if ($from.parent.type.spec.code || $to.parent.type.spec.code || !text.trim()) return null;
  let { blocks } = readMarkdown(text, { linked: false });
  const isInline = blocks.length === 1 && blocks[0].type === 'paragraph';
  // With the whole note (Ctrl+A) or a divider selected, there is no line to go into.
  const left = $from.parent.isTextblock ? $from.parentOffset + $to.parent.content.size - $to.parentOffset : 0;
  if (left > 0 && !text.trim().includes('\n')) {
    if (!isMarkdown && !(isInline && hasNamedLink(blocks[0]))) return null;
    // The spaces at its ends belong to the sentence it goes into.
    const spaces = (found: RegExpExecArray | null): JSONNode[] => (found ? [{ type: 'text', text: ' ' }] : []);
    const line = (isInline && blocks[0].content) || [{ type: 'text', text: text.trim() }];
    blocks = [{ type: 'paragraph', content: [...spaces(/^\s/.exec(text)), ...line, ...spaces(/\s$/.exec(text))] }];
  } else if (!isMarkdown && !blocks.some((block) => isBlockSyntax(block, text) || hasNamedLink(block))) {
    return null;
  }
  return state.tr.replaceSelection(Slice.maxOpen(blocksToFragment(state.schema, blocks))).scrollIntoView().setMeta('paste', true);
}
