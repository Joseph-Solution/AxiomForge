// Inline content (text, marks, chips, line breaks) as Markdown. Pure. What the user typed must read the
// same in a Markdown app, so text is escaped wherever it could mean something there, and a mark that
// Markdown can't express where it stands becomes an HTML tag. See docs/architecture/markdown.md.

import { RELATION_LINK_NODE, type JSONNode } from '../core/tiptap';

/** A chip as Markdown. */
export type ChipMarkdown = (chip: JSONNode) => string;

interface Mark {
  type: string;
  /** Web links only. */
  href: string;
}

/** Text with the same marks throughout; `markdown` is text already converted (a chip). */
interface Piece {
  text: string;
  markdown?: string;
  marks: Mark[];
}

/** The content's lines as Markdown, split at its line breaks, without blank lines at either end. */
export function inlineLines(content: readonly JSONNode[], chip: ChipMarkdown): string[] {
  const lines: Piece[][] = [[]];
  for (const node of content) {
    if (node.type === RELATION_LINK_NODE) {
      lines.at(-1)!.push({ text: '', markdown: chip(node), marks: marksOf(node).filter((m) => m.type !== 'link') });
    } else if (node.type === 'hardBreak') {
      lines.push([]);
    } else if (typeof node.text === 'string') {
      const marks = marksOf(node);
      node.text.split(/\r\n?|\n/).forEach((text, i) => {
        if (i > 0) lines.push([]);
        const line = lines.at(-1)!;
        const last = line.at(-1);
        if (last && last.markdown === undefined && sameMarks(last.marks, marks)) last.text += text;
        else if (text) line.push({ text, marks });
      });
    }
  }
  const rendered = lines.map((line) => lineStart(renderPieces(line).trim()));
  while (rendered.length && !rendered[0]) rendered.shift();
  while (rendered.length && !rendered.at(-1)) rendered.pop();
  return rendered;
}

/** One line of plain text as Markdown that reads as exactly that text. */
export function textToMarkdown(text: string): string {
  return lineStart(escapeText(text.replace(/\s+/g, ' ').trim()));
}

// ---------------------------------------------------------------- marks

const DELIMITERS: Record<string, string> = { bold: '**', italic: '*', strike: '~~' };
const TAGS: Record<string, string> = { bold: 'strong', italic: 'em', strike: 'del', underline: 'u' };

function marksOf(node: JSONNode): Mark[] {
  const marks = Array.isArray(node.marks) ? (node.marks as JSONNode[]) : [];
  return marks.flatMap((mark): Mark[] => {
    const type = String(mark.type);
    if (type === 'link') {
      const href = mark.attrs?.href;
      return typeof href === 'string' && href.trim() && !/^\s*(javascript|data|vbscript):/i.test(href) ? [{ type, href: href.trim() }] : [];
    }
    return type === 'code' || type in TAGS ? [{ type, href: '' }] : [];
  });
}

const sameMark = (a: Mark, b: Mark) => a.type === b.type && a.href === b.href;
const sameMarks = (a: Mark[], b: Mark[]) => a.length === b.length && a.every((mark) => b.some((other) => sameMark(mark, other)));

/** Rendered text, or a marked group still to be written with a delimiter or a tag. */
type Part = string | { mark: string; inner: string; pieces: Piece[] };

function renderPieces(pieces: Piece[]): string {
  const parts: Part[] = [];
  for (let i = 0; i < pieces.length; ) {
    const piece = pieces[i];
    const wraps = piece.marks.filter((mark) => mark.type !== 'code');
    if (wraps.length === 0) {
      parts.push(piece.markdown ?? (piece.marks.length ? codeSpan(piece.text) : escapeText(piece.text)));
      i++;
      continue;
    }
    // The mark that reaches furthest goes outside, so each is opened once.
    const reach = (mark: Mark) => {
      let end = i + 1;
      while (end < pieces.length && pieces[end].marks.some((m) => sameMark(m, mark))) end++;
      return end;
    };
    const outer = wraps.reduce((best, mark) => (reach(mark) > reach(best) || (mark.type === 'link' && reach(mark) === reach(best)) ? mark : best));
    const end = reach(outer);
    const group = pieces.slice(i, end).map((p) => ({ ...p, marks: p.marks.filter((m) => !sameMark(m, outer)) }));
    i = end;
    // Markdown has no marked spaces at a group's ends: they go outside it.
    const [before, inner, after] = splitSpaces(renderPieces(group));
    if (before) parts.push(before);
    if (inner) parts.push(outer.type === 'link' ? webLink(inner, group, outer.href) : { mark: outer.type, inner, pieces: group });
    if (after) parts.push(after);
  }

  let out = '';
  parts.forEach((part, i) => {
    if (typeof part === 'string') {
      // "wow!" before a link would make it an image or an embedded note.
      if (part.startsWith('[') && out.endsWith('!')) out = `${out.slice(0, -1)}\\!`;
      out += part;
      return;
    }
    const next = parts[i + 1];
    const delimiter = DELIMITERS[part.mark];
    if (delimiter && delimiterWorks(delimiter[0], out, part, next === undefined ? '' : typeof next === 'string' ? next : '*')) {
      out += delimiter + part.inner + delimiter;
    } else {
      out += `<${TAGS[part.mark]}>${part.inner}</${TAGS[part.mark]}>`;
    }
  });
  return out;
}

const firstChar = (text: string) => String.fromCodePoint(text.codePointAt(0)!);
/**
 * The spaces at the start, the rest, and the spaces at the end. Linear: as `/^(\s*)([^]*?)(\s*)$/`, a
 * long run of spaces inside the text was tried from each of its characters.
 */
function splitSpaces(text: string): [string, string, string] {
  const before = /^\s*/.exec(text)![0];
  let end = text.length;
  while (end > before.length && /\s/.test(text[end - 1])) end--;
  return [before, text.slice(before.length, end), text.slice(end)];
}

const lastChar = (text: string) => /[^]$/u.exec(text)![0];
/** Parsers differ on symbols such as € or emoji: inside a mark they count as punctuation, outside not. */
const maybePunctuation = (char: string) => /[\p{P}\p{S}]/u.test(char);
const isBoundary = (text: string, at: (text: string) => string) => text === '' || /[\s!-/:-@[-`{-~\p{P}]/u.test(at(text));

/** A run of a delimiter ending a text, unless it is an escaped character. */
const END_RUN: Record<string, RegExp> = { '*': /((?:^|[^\\])(?:\\\\)*)\*+$/, '~': /((?:^|[^\\])(?:\\\\)*)~+$/ };

/**
 * Whether `**inner**` is read as a mark between `before` and `after` (CommonMark's flanking rules): not
 * for `a**"b"**c`, common in text without spaces, such as Chinese. A run of the same character right
 * before would join this one.
 */
function delimiterWorks(char: string, before: string, { inner, pieces }: Exclude<Part, string>, after: string): boolean {
  if (END_RUN[char].test(before)) return false;
  let text = inner;
  if (char === '~') {
    // Not inside a word (some parsers refuse it there).
    if (/^~|~$/.test(inner) || !isBoundary(before, lastChar) || !isBoundary(after, firstChar)) return false;
  } else {
    // A mark nested at an end, or over all of it, writes one longer run, judged by the text beyond it.
    // Two or more nested ones could pair with the wrong run.
    text = inner.replace(/^\*+/, '').replace(END_RUN[char], '$1');
    const nested = (piece: Piece) => piece.marks.some((mark) => DELIMITERS[mark.type]?.[0] === char);
    if (pieces.filter((piece, i) => nested(piece) && (i === 0 || !nested(pieces[i - 1]))).length > 1) return false;
  }
  if (!text || /^\s|\s$/.test(text)) return false;
  return (!maybePunctuation(firstChar(text)) || isBoundary(before, lastChar)) && (!maybePunctuation(lastChar(text)) || isBoundary(after, firstChar));
}

function webLink(inner: string, group: Piece[], href: string): string {
  const plain = group.length === 1 && group[0].marks.length === 0 ? group[0].text.trim() : null;
  if (plain === href && /^https?:\/\/[^\s<>\\]+$/i.test(href)) return `<${href}>`;
  const url = href.replace(/[\s()<>\\]/g, (c) => (c === '(' ? '%28' : c === ')' ? '%29' : encodeURIComponent(c))).replace(/&(?=#?\w+;)/g, '&amp;');
  return `[${inner}](${url})`;
}

/** Text between backticks, with more of them than the text has in a row. */
function codeSpan(text: string): string {
  const fence = '`'.repeat(longestRun(text) + 1);
  const pad = /^`|`$|^ .*[^ ].* $/.test(text) ? ' ' : '';
  return fence + pad + text + pad + fence;
}

/** The longest run of backticks in a text. */
export function longestRun(text: string): number {
  return (text.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length), 0);
}

// ---------------------------------------------------------------- text

/**
 * Escapes what CommonMark, GitHub or Obsidian (== highlights, %% comments, $ math) would read as syntax
 * inside a line. A character whose neighbour is in another piece is escaped to be safe.
 */
function escapeText(text: string): string {
  // Spaces at the ends may end up elsewhere (renderPieces), so they don't keep a character apart.
  const start = text.search(/\S/);
  const end = text.trimEnd().length;
  return text.replace(/\\|[*_~`[\]<$]|==+|%%+|&(?=#?\w+;)/g, (found, at: number) => {
    const before = text[at - 1] ?? '';
    const after = text[at + found.length] ?? '';
    const apart = at > start && at + 1 < end && /\s/.test(before) && /\s/.test(after);
    switch (found[0]) {
      case '\\':
        return !after || /[\s!-/:-@[-`{-~]/.test(after) ? '\\\\' : found; // C:\Users stays as it is
      case '*':
        return apart ? found : '\\*';
      case '_':
        return apart || (/[\p{L}\p{N}]/u.test(before) && /[\p{L}\p{N}]/u.test(after)) ? found : '\\_'; // snake_case stays as it is
      case '~':
        return at > start && /\s/.test(before) && after && after !== '~' ? found : '\\~'; // "about ~5" can't close a strike
      case '<':
        return !after || /[a-z/!?]/i.test(after) ? '\\<' : found;
      default:
        return found.replace(/[^]/g, '\\$&');
    }
  });
}

/** Escapes what only means something at the start of a line (or fills one), or at its end. */
function lineStart(line: string): string {
  return line
    .replace(/^(#{1,6}|[-+*_])(?=\s|$)/, '\\$1')
    .replace(/^>/, '\\>')
    .replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2')
    .replace(/^[-=:|][-=:|\s]*$/, '\\$&') // a heading's underline, a rule or a table
    .replace(/(^|\s)\^(?=[\w-]+$)/, '$1\\^'); // Obsidian's block id
}
