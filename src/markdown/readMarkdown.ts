// Markdown as editor blocks (Tiptap JSON): the other direction of body.ts and inline.ts, for import and
// paste. Pure: no DOM, no store. markdown-it does the parsing; what the editor has no block or mark for
// stays as the text it was. See docs/architecture/markdown.md (Reading Markdown).

import MarkdownIt, { type StateBlock, type StateInline, type Token } from 'markdown-it';
import { RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';
import { openableUrl } from '../editor/url';

/**
 * A link to another file: a chip without ids, until the import knows every file. The caller turns `node`
 * into a chip, or into `raw` as text (`keepAsText`).
 */
export interface PendingLink {
  node: JSONNode;
  /** `[[target#part|label]]`, or `[label](target#part)`, whose target is a path. */
  kind: 'wiki' | 'path';
  target: string;
  /** What follows the `#`: a heading, or `^` and a block id. */
  part: string;
  label: string;
  raw: string;
}

export interface MarkdownBlocks {
  blocks: JSONNode[];
  links: PendingLink[];
  /** Blocks by their Obsidian id (`^id`), as a link names them: a list item, not its first line. */
  blockIds: Map<string, JSONNode>;
  headings: Array<{ text: string; node: JSONNode }>;
}

/** `linked`: links to other files become PendingLinks and `^id` names its block. Otherwise both stay text. */
export function readMarkdown(markdown: string, { linked }: { linked: boolean }): MarkdownBlocks {
  const source = markdown.replace(/\r\n?/g, '\n');
  const used = new Set<string | symbol>();
  const env: ReadEnv = {
    linked,
    used,
    references: new Proxy({}, { get: (all: Record<string, never>, label) => (used.add(label), all[label as string]) }),
  };
  const builder = new Builder(source.split('\n'), env);
  return builder.build(parser.parse(source, env));
}

/** Turns a pending link back into the text it was. */
export function keepAsText(link: PendingLink): void {
  link.node.type = 'text';
  link.node.text = link.raw;
  delete link.node.attrs;
}

// ---------------------------------------------------------------- the parser

interface ReadEnv {
  linked: boolean;
  /** Labels looked up by links: a definition (`[label]: url`) nothing uses stays text. */
  used: Set<string | symbol>;
  references: Record<string, never>;
  [key: string | symbol]: unknown;
}

const parser = new MarkdownIt({ html: true, linkify: true });
parser.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
// Tables have no block: their rows stay lines of text, with working links. HTML stays text.
// Link definitions are kept to see which ones nothing uses.
parser.disable(['table', 'html_block', 'strip_references']);
// URLs as written: the editor and the exporter encode them where needed.
parser.normalizeLink = (url) => url;
parser.normalizeLinkText = (text) => text;
parser.inline.ruler.before('link', 'wikilink', wikilink);
parser.inline.ruler.before('escape', 'math', math);
parser.block.ruler.before('fence', 'math_block', mathBlock, { alt: ['paragraph', 'blockquote', 'list'] });
parser.block.ruler.before('reference', 'footnote', footnote);
parser.core.ruler.before('inline', 'line_markers', lineMarkers);

/**
 * `[[target|label]]` and `![[target]]`, of any length on one line: the exporter writes a long title in
 * full as the label. Not `[[1]](https://…)`: that is a web link named "[1]".
 */
function wikilink(state: StateInline, silent: boolean): boolean {
  const match = wikilinkAt(state.src, state.pos);
  if (!match || /^\(<?(https?|mailto):/i.test(state.src.slice(state.pos + match[0].length, state.pos + match[0].length + 10))) return false;
  if (!silent) {
    const token = state.push((state.env as unknown as ReadEnv).linked ? 'wikilink' : 'verbatim', '', 0);
    token.content = match[0];
    token.info = match[1];
  }
  state.pos += match[0].length;
  return true;
}

/**
 * The wikilink at `pos`: [whole, inside], or null. Its inside runs to the first bracket or line break,
 * which must be `]]`, and isn't blank. Each call reads up to that character only, and the next `[[` starts
 * past it, so a line of brackets that never close is read in linear time.
 */
function wikilinkAt(src: string, pos: number): [string, string] | null {
  const open = src.startsWith('![[', pos) ? pos + 3 : src.startsWith('[[', pos) ? pos + 2 : -1;
  if (open < 0) return null;
  let end = open;
  while (end < src.length && src[end] !== '[' && src[end] !== ']' && src[end] !== '\n') end++;
  if (!src.startsWith(']]', end)) return null;
  const inside = src.slice(open, end);
  return /\S/.test(inside) ? [src.slice(pos, end + 2), inside] : null;
}

/** `$x$` and `$$x$$` stay as written: their `*`, `_` and `\` are not Markdown. `$5 and $10` is no math. */
function math(state: StateInline, silent: boolean): boolean {
  if (state.src[state.pos] !== '$') return false;
  MATH.lastIndex = state.pos;
  const match = MATH.exec(state.src);
  if (!match || match[0].includes('[[')) return false;
  if (!silent) state.push('verbatim', '', 0).content = match[0];
  state.pos += match[0].length;
  return true;
}
const MATH = /\$\$[^$]+\$\$|\$(?![\s$])(?:[^$\n\\]|\\[^\n]){0,999}(?<!\s)\$(?!\d)/y;

/** Lines from one that opens `$$` to the one that closes it, as written. */
function mathBlock(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  const line = (n: number) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]).trimEnd();
  if (state.sCount[start] - state.blkIndent >= 4 || !/^\$\$(?!.*\$\$)/.test(line(start))) return false;
  let last = start + 1;
  while (last < end && !line(last).includes('$$') && (state.isEmpty(last) || state.sCount[last] >= state.blkIndent)) last++;
  if (last >= end || !/^[^$]*\$\$$/.test(line(last))) return false;
  if (silent) return true;
  state.push('verbatim_block', '', 0).content = state.getLines(start, last + 1, state.blkIndent, false).trimEnd();
  state.line = last + 1;
  return true;
}

/** `[^1]: text` is a footnote, which stays text, not the definition of a link called "^1". */
function footnote(state: StateBlock, start: number, end: number, silent: boolean): boolean {
  if (silent || !state.src.startsWith('[^', state.bMarks[start] + state.tShift[start])) return false;
  if (state.sCount[start] - state.blkIndent >= 4) return false;
  return paragraphRule(state, start, end, silent);
}
const paragraphRule = parser.block.ruler.getRules('').at(-1)!;

/** Before the text is parsed (so escaped ones don't count): an item's `[ ]`, and a block's `^id` at its end. */
function lineMarkers({ tokens, env }: { tokens: Token[]; env: object }): void {
  (env as ReadEnv).used.clear(); // the definitions looked themselves up
  tokens.forEach((token, i) => {
    if (token.type !== 'inline') return;
    const task = tokens[i - 2]?.type === 'list_item_open' && /^\[([ xX])\](?:\s+|$)/.exec(token.content);
    if (task) {
      tokens[i - 2].meta = { checked: task[1] !== ' ' };
      token.content = token.content.slice(task[0].length);
    }
    const id = (env as ReadEnv).linked && blockIdAtEnd(token.content);
    if (!id) return;
    token.meta = { blockId: id.blockId, raw: token.content, task: !!task };
    token.content = token.content.slice(0, id.start);
  });
}

/**
 * A `^id` that ends a line after a space (or alone), and where the text before it ends. Linear: as a
 * regex, `(?:^|\s+)\^id\s*$` retried its `\s+` from each space of a long run, quadratic in its length.
 */
function blockIdAtEnd(content: string): { blockId: string; start: number } | null {
  const match = /\^([A-Za-z0-9-]+)\s*$/.exec(content);
  if (!match || (match.index > 0 && !/\s/.test(content[match.index - 1]))) return null;
  let start = match.index;
  while (start > 0 && /\s/.test(content[start - 1])) start--;
  return { blockId: match[1], start };
}

// ---------------------------------------------------------------- tokens to blocks

const paragraph = (content: JSONNode[] = []): JSONNode => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' });

class Builder {
  private readonly lines: string[];
  private readonly env: ReadEnv;
  private readonly result: MarkdownBlocks = { blocks: [], links: [], blockIds: new Map(), headings: [] };

  constructor(lines: string[], env: ReadEnv) {
    this.lines = lines;
    this.env = env;
  }

  build(tokens: Token[]): MarkdownBlocks {
    const root: JSONNode[] = this.result.blocks;
    const open: JSONNode[][] = [root];
    const opened: Token[] = [];
    for (const [i, token] of tokens.entries()) {
      const siblings = open.at(-1)!;
      switch (token.type) {
        case 'blockquote_open':
        case 'bullet_list_open':
        case 'ordered_list_open':
        case 'list_item_open':
          open.push([]);
          opened.push(token);
          break;
        case 'blockquote_close':
        case 'bullet_list_close':
        case 'ordered_list_close':
        case 'list_item_close': {
          const content = open.pop()!;
          open.at(-1)!.push(...this.container(opened.pop()!, content));
          break;
        }
        case 'inline':
          this.textBlock(tokens[i - 1], token, siblings);
          break;
        case 'fence':
        case 'code_block': {
          const code = token.content.replace(/\n$/, '');
          const language = token.info.trim() || null; // all of it: `js title="x"`
          siblings.push({ type: 'codeBlock', attrs: { language }, ...(code ? { content: [{ type: 'text', text: code }] } : {}) });
          break;
        }
        case 'hr':
          siblings.push({ type: 'horizontalRule' });
          break;
        case 'verbatim_block':
          siblings.push(paragraph(textLines(token.content, [])));
          break;
        case 'reference_definition':
          if (!this.env.used.has(String(token.meta?.label))) {
            const lines = this.lines.slice(...token.map!).join('\n');
            siblings.push(paragraph(textLines(lines.slice(lines.indexOf('[')).trim(), [])));
          }
          break;
      }
    }
    return this.result;
  }

  private container(token: Token, content: JSONNode[]): JSONNode[] {
    if (token.type === 'blockquote_open') return [{ type: 'blockquote', content: content.length ? content : [paragraph()] }];
    if (token.type === 'list_item_open') {
      // An item starts with a paragraph, which stands for it.
      if (content[0]?.type !== 'paragraph') content.unshift(paragraph());
      const item: JSONNode = token.meta ? { type: 'taskItem', attrs: { checked: token.meta.checked }, content } : { type: 'listItem', content };
      for (const [id, node] of this.result.blockIds) if (node === content[0]) this.result.blockIds.set(id, item);
      return [item];
    }
    // To-dos and other items have lists of their own.
    const ordered = token.type === 'ordered_list_open';
    const lists: JSONNode[] = [];
    content.forEach((item, i) => {
      const type = item.type === 'taskItem' ? 'taskList' : ordered ? 'orderedList' : 'bulletList';
      if (lists.at(-1)?.type === type) lists.at(-1)!.content!.push(item);
      else lists.push({ type, ...(type === 'orderedList' ? { attrs: { start: Number(token.attrGet('start') ?? 1) + i } } : {}), content: [item] });
    });
    return lists;
  }

  private textBlock(opening: Token, token: Token, siblings: JSONNode[]): void {
    const id = token.meta?.blockId as string | undefined;
    const before = siblings.at(-1);
    // An empty task's id is its own: there is no block above it to name.
    if (id && !token.content && opening.type === 'paragraph_open' && !token.meta!.task) {
      // `^id` on a line of its own names the block above it.
      if (before) this.result.blockIds.set(id, before);
      else siblings.push(paragraph([{ type: 'text', text: String(token.meta!.raw) }]));
      return;
    }
    const content = this.inline(token.children ?? []);
    const node = paragraph(content);
    if (opening.type === 'heading_open') {
      node.type = 'heading';
      node.attrs = { level: Number(opening.tag.slice(1)) };
      this.result.headings.push({ text: content.map((child) => child.text ?? this.linkText(child)).join(''), node });
    }
    if (id) this.result.blockIds.set(id, node);
    siblings.push(node);
  }

  private linkText(node: JSONNode): string {
    const link = node.type === RELATION_LINK_NODE ? this.result.links.find((l) => l.node === node) : undefined;
    return link ? link.label || link.target : ' ';
  }

  // -------------------------------------------------------------- inline

  private inline(tokens: Token[]): JSONNode[] {
    const out: JSONNode[] = [];
    const marks: JSONNode[] = [];
    const current = () => marks.filter((mark, i) => marks.findIndex((m) => m.type === mark.type) === i);
    const add = (text: string, only = current()) => out.push(...textLines(text, only));
    const unmark = (type: string) => {
      const at = marks.findLastIndex((mark) => mark.type === type);
      if (at !== -1) marks.splice(at, 1);
    };
    const tags = pairedTags(tokens);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const mark = MARKS[token.type.replace(/_(open|close)$/, '')];
      if (mark) {
        if (token.nesting === 1) marks.push({ type: mark });
        else unmark(mark);
        continue;
      }
      switch (token.type) {
        case 'softbreak': // shown as a line break, as Obsidian does
        case 'hardbreak':
          out.push({ type: 'hardBreak' });
          break;
        case 'code_inline': {
          // The editor's code has no other marks: a linked piece of code keeps its link.
          const link = marks.find((m) => m.type === 'link');
          add(token.content, [link ?? { type: 'code' }]);
          break;
        }
        case 'html_inline': {
          const tag = tags.get(token);
          if (tag === 'br') out.push({ type: 'hardBreak' });
          else if (!tag) add(token.content);
          else if (token.content.startsWith('</')) unmark(tag);
          else marks.push({ type: tag });
          break;
        }
        case 'image': {
          const src = String(token.attrGet('src') ?? '');
          if (marks.some((m) => m.type === 'link')) add(token.content || src);
          else if (openableUrl(src)) add(token.content || src, [...current(), { type: 'link', attrs: { href: src } }]);
          else add(`![${token.content}](${src}${titleOf(token)})`);
          break;
        }
        case 'link_open': {
          const href = String(token.attrGet('href') ?? '');
          if (openableUrl(href)) {
            marks.push({ type: 'link', attrs: { href } });
            if (tokens[i + 1].type === 'link_close') add(href); // no text to click on
            break;
          }
          const end = tokens.findIndex((t, at) => at > i && t.type === 'link_close');
          const label = tokens.slice(i + 1, end).map((t) => t.content || (t.type === 'softbreak' ? ' ' : '')).join('');
          const path = this.env.linked && label.trim() ? pathLink(href) : null;
          if (path) {
            out.push(this.pending({ kind: 'path', ...path, label: label.trim(), raw: `[${label}](${href}${titleOf(token)})` }, current()));
            i = end;
            break;
          }
          add('[');
          tokens[end].content = `](${href}${titleOf(token)})`;
          break;
        }
        case 'link_close':
          if (token.content) add(token.content);
          else unmark('link');
          break;
        case 'wikilink': {
          const [whole, ...labels] = token.info.replace(/\\\|/g, '|').split('|'); // `\|` in a table
          const [target, ...part] = whole.split('#');
          out.push(this.pending({ kind: 'wiki', target: target.trim(), part: part.join('#').trim(), label: labels.join('|').trim(), raw: token.content }, current()));
          break;
        }
        default:
          if (token.content) add(token.content);
      }
    }
    return out;
  }

  private pending(link: Omit<PendingLink, 'node'>, marks: JSONNode[]): JSONNode {
    const node: JSONNode = { type: RELATION_LINK_NODE, ...(marks.length ? { marks } : {}) };
    this.result.links.push({ ...link, node });
    return node;
  }
}

/** Parser token types and HTML tags, as editor marks. */
const MARKS: Record<string, string> = { strong: 'bold', em: 'italic', s: 'strike' };
const TAG_MARKS: Record<string, string> = { strong: 'bold', b: 'bold', em: 'italic', i: 'italic', del: 'strike', s: 'strike', u: 'underline' };

/** The HTML tags that mean something here: `<br>`, and marks that are opened and closed. Others are text. */
function pairedTags(tokens: Token[]): Map<Token, string> {
  const tags = new Map<Token, string>();
  const open: Record<string, Token[]> = {};
  for (const token of tokens) {
    if (token.type !== 'html_inline') continue;
    const [, closing, name] = /^<(\/?)([a-z]+)\s*\/?>$/i.exec(token.content.toLowerCase()) ?? [];
    if (name === 'br') tags.set(token, 'br');
    if (!name || !Object.hasOwn(TAG_MARKS, name)) continue;
    if (!closing) (open[name] ??= []).push(token);
    else {
      const start = open[name]?.pop();
      if (start) for (const end of [start, token]) tags.set(end, TAG_MARKS[name]);
    }
  }
  return tags;
}

/** A relative link to a Markdown file, as a path and the part after its `#`; null for anything else. */
function pathLink(href: string): { target: string; part: string } | null {
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  const decode = (text: string) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  const [target, ...part] = href.split('#');
  return /\.(md|markdown)$/i.test(decode(target)) ? { target: decode(target), part: decode(part.join('#')) } : null;
}

function titleOf(token: Token): string {
  const title = token.attrGet('title');
  return title ? ` "${title}"` : '';
}

/** Text nodes with a hard break between lines. */
function textLines(text: string, marks: JSONNode[]): JSONNode[] {
  return text.split('\n').flatMap((line, i): JSONNode[] => [
    ...(i > 0 ? [{ type: 'hardBreak' }] : []),
    ...(line ? [{ type: 'text', text: line, ...(marks.length ? { marks } : {}) }] : []),
  ]);
}
