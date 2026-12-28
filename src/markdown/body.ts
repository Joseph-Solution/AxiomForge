// A body (Tiptap JSON) as Markdown. Pure. See docs/architecture/markdown.md.

import { parseContent, type JSONNode } from '../core/tiptap';
import { inlineLines, longestRun, textToMarkdown, type ChipMarkdown } from './inline';

export interface BodyOptions {
  chip: ChipMarkdown;
  /** Links point at this block: it gets an Obsidian block id (`^id`). */
  isLinked: (blockId: string) => boolean;
  /** Written before each block id, for a caller that has to find them again. */
  sign?: string;
}

/** A block id as Obsidian allows them: letters, digits and dashes. */
export const markdownBlockId = (blockId: string) => blockId.replace(/[^A-Za-z0-9-]/g, '-');

export function bodyToMarkdown(content: string | JSONNode, options: BodyOptions): string {
  const root = typeof content === 'string' ? parseContent(content) : content;
  if (root) return blocks(childrenOf(root), options);
  const raw = content as string; // what isn't parsed is a string
  if (raw.trim().startsWith('{')) return '';
  return raw.split(/\n+/).map(textToMarkdown).filter(Boolean).join('\n\n'); // stray raw text, as search reads it
}

const LISTS = new Set(['bulletList', 'orderedList', 'taskList']);
const NO_BREAK_SPACE = '\u00a0';
const INLINE = new Set(['text', 'hardBreak', 'relationLink']);

const childrenOf = (node: JSONNode): JSONNode[] => (Array.isArray(node.content) ? node.content : []);

function blocks(nodes: readonly JSONNode[], options: BodyOptions): string {
  const out: string[] = [];
  let lists = 0; // in a row: two lists with one marker would be read as one
  for (const node of nodes) {
    const markdown = block(node, options, lists % 2 === 1);
    if (!markdown) continue; // an empty line
    lists = LISTS.has(node.type ?? '') ? lists + 1 : 0;
    out.push(markdown);
    const id = lists > 0 || node.type === 'blockquote' || node.type === 'codeBlock' || node.type === 'horizontalRule' ? idOf(node, options) : '';
    if (id) {
      out.push(id);
      lists = 0;
    }
  }
  return out.join('\n\n');
}

function idOf(node: JSONNode | undefined, { isLinked, sign = '' }: BodyOptions): string {
  const id = node?.attrs?.blockId;
  return typeof id === 'string' && id && isLinked(id) ? `${sign}^${markdownBlockId(id)}` : '';
}

function block(node: JSONNode, options: BodyOptions, otherMarker: boolean): string {
  switch (node.type) {
    case 'heading': {
      const text = inlineLines(childrenOf(node), options.chip).join('<br>');
      if (!text) return '';
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return withId(`${'#'.repeat(level)} ${text.replace(/(^|\s)(#+)$/, '$1\\$2')}`, idOf(node, options));
    }
    case 'codeBlock':
      return codeBlock(node);
    case 'horizontalRule':
      return '***'; // at the top of a file, --- would start its properties
    case 'blockquote':
      return blocks(childrenOf(node), options).replace(/^.*/gm, (line, _at: number, all: string) => (line ? `> ${line}` : all ? '>' : ''));
    case 'bulletList':
    case 'taskList':
      return list(node, options, () => (otherMarker ? '*' : '-'));
    case 'orderedList': {
      const start = Math.min(999_999_999, Math.max(0, Math.trunc(Number(node.attrs?.start ?? 1)) || 0));
      return list(node, options, (i) => `${Math.min(999_999_999, start + i)}${otherMarker ? ')' : '.'}`);
    }
    default: {
      const children = childrenOf(node);
      if (!children.every((child) => INLINE.has(child.type ?? ''))) return blocks(children, options);
      return paragraph(children, options, idOf(node, options));
    }
  }
}

const withId = (text: string, id: string) => (text && id ? `${text} ${id}` : text);

/**
 * Lines end with two spaces, a line break everywhere. An empty line would end the paragraph: it is a tag
 * before the next line's text (on a line of its own, Obsidian shows two).
 */
function paragraph(content: readonly JSONNode[], options: BodyOptions, id: string): string {
  return withId(inlineLines(content, options.chip).join('  \n').replace(/(?<=\n)  \n/g, '<br>'), id);
}

function codeBlock(node: JSONNode): string {
  const code = childrenOf(node)
    .map((child) => (child.type === 'hardBreak' ? '\n' : (child.text ?? '')))
    .join('');
  const fence = '`'.repeat(Math.max(3, longestRun(code) + 1));
  const language = typeof node.attrs?.language === 'string' ? node.attrs.language.replace(/`/g, '').replace(/\s+/g, ' ').trim() : '';
  return `${fence}${language}\n${code}${code ? '\n' : ''}${fence}`;
}

function list(node: JSONNode, options: BodyOptions, markerOf: (index: number) => string): string {
  let loose = false; // a blank line in one item means blank lines between all
  const items = childrenOf(node).map((item, i) => {
    const marker = markerOf(i);
    const isTask = item.type === 'taskItem';
    const [first, ...rest] = childrenOf(item);
    const inside = blocks(rest, options);
    let text = first ? paragraph(childrenOf(first), options, idOf(item, options) || idOf(first, options)) : '';
    // An empty first line can't hold what follows it, and an empty to-do isn't one everywhere.
    if (!text && (inside || isTask)) text = withId(NO_BREAK_SPACE, idOf(item, options) || idOf(first, options));
    // A list may follow its item's line directly, unless it starts empty or at another number than 1.
    const tight = LISTS.has(rest[0]?.type ?? '') && /^([-*]|1[.)]) +[^ \n]/.exec(inside)?.index === 0;
    const body = inside ? `${text}${tight ? '\n' : '\n\n'}${inside}` : text;
    loose ||= body.includes('\n\n');
    const indented = body.replace(/\n(?=[^\n])/g, `\n${' '.repeat(marker.length + 1)}`);
    return `${marker} ${isTask ? (item.attrs?.checked ? '[x] ' : '[ ] ') : ''}${indented}`.replace(/ +$/, '');
  });
  return items.join(loose ? '\n\n' : '\n');
}
