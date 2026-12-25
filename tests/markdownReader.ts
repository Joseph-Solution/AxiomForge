// Reads Markdown with a parser that isn't ours (Bun's: CommonMark and GitHub's extensions, plus
// wikilinks and $ math), and writes what it understood, and what a body holds, in one notation: a line
// per text line, "path|text", with each marked character as <marks:c>. Spaces are collapsed.

import type { JSONNode } from '../src/core/tiptap';

const MARKS: Record<string, string> = { strong: 'b', em: 'i', del: 's', u: 'u', code: 'c', a: 'l' };
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', nbsp: ' ' };

class Lines {
  readonly all: string[] = [];
  private line: Array<[char: string, marks: string]> = [];

  add(text: string, marks: string[]): void {
    for (const char of text) this.line.push([char, [...new Set(marks)].sort().join('')]);
  }

  end(path: string): void {
    const text = this.line
      .map(([char, marks]) => (/\s/.test(char) ? ' ' : marks ? `<${marks}:${char}>` : char))
      .join('')
      .replace(/ +/g, ' ')
      .trim();
    if (text) this.all.push(`${path}|${text}`);
    this.line = [];
  }
}

export function readMarkdown(markdown: string): string[] {
  const html = Bun.markdown.html(markdown, { tables: true, strikethrough: true, tasklists: true, wikiLinks: true, latexMath: true });
  const lines = new Lines();
  const path: string[] = [];
  const marks: string[] = [];
  const end = () => lines.end(path.join('/'));
  for (const [token, closing, tag, attrs] of html.matchAll(/<(\/?)([a-z][a-z0-9-]*)([^>]*)>|[^<]+/g)) {
    const inCode = path.at(-1) === 'pre';
    if (!tag) {
      const text = token.replace(/&(\w+);/g, (entity, name: string) => ENTITIES[name] ?? entity);
      if (!inCode) lines.add(text, marks);
      else {
        for (const [i, line] of text.split('\n').entries()) {
          if (i > 0) end();
          lines.add(line, []);
        }
      }
    } else if (tag === 'br') end();
    else if (tag === 'hr') lines.all.push(`${path.join('/')}|---`);
    else if (tag === 'input') path[path.length - 1] = attrs.includes(' checked') ? 'done' : 'todo';
    else if (tag in MARKS && !inCode) {
      if (closing) marks.splice(marks.lastIndexOf(MARKS[tag]), 1);
      else marks.push(MARKS[tag]);
    } else if (tag === 'p' || tag === 'code') end();
    else {
      end();
      if (closing) path.pop();
      else path.push(tag);
    }
  }
  return lines.all;
}

const MARK_OF: Record<string, string> = { bold: 'b', italic: 'i', strike: 's', underline: 'u', code: 'c', link: 'l' };
const TAG_OF: Record<string, string> = { blockquote: 'blockquote', bulletList: 'ul', taskList: 'ul', orderedList: 'ol', listItem: 'li', codeBlock: 'pre' };

/** What the body says, in the same notation. Chips are left to their own tests. */
export function readBody(root: JSONNode): string[] {
  const lines = new Lines();
  const walk = (node: JSONNode, path: string[]) => {
    if (node.type === 'text') {
      const marks = ((node.marks ?? []) as JSONNode[]).map((mark) => MARK_OF[mark.type!]);
      node.text!.split('\n').forEach((text, i) => (i > 0 && lines.end(path.join('/')), lines.add(text, marks)));
    } else if (node.type === 'hardBreak') lines.end(path.join('/'));
    else if (node.type === 'horizontalRule') lines.all.push(`${path.join('/')}|---`);
    else {
      const tag =
        node.type === 'heading' ? `h${String(node.attrs?.level)}` : node.type === 'taskItem' ? (node.attrs?.checked ? 'done' : 'todo') : TAG_OF[node.type!];
      const inside = tag ? [...path, tag] : path;
      for (const child of node.content ?? []) walk(child, inside);
      lines.end(inside.join('/'));
    }
  };
  walk(root, []);
  return lines.all;
}
