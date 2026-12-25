// Bracket pairing for `[[ ]]` links (docs/architecture/linking.md#using-it). Pure: each rule takes
// an EditorState and returns the transaction to dispatch, or null to let the editor type normally.
//
// - Typing the second `[` adds the closing `]]` after the cursor: `[[|]]`. The `[[` popup opens
//   as before; its query is the text before the cursor, so the `]]` never reaches the search.
// - Typing `]` right before a `]` of an open `[[` steps over it, so typing `]]` out of habit
//   doesn't leave `[[Dev]]]]`.
// - Backspace between `[` and `]` deletes both, so backing out of `[[|]]` leaves nothing behind.
// - Picking a note replaces the whole `[[…]]`, including the closing brackets (linkRange).
// - Typing the `]]` that closes an open `[[…` completes the link (closedLinkBefore finds it; the
//   editor picks the target, linkModel.completeLink).
// - A CJK input method types `【` / `［` for `[` and `】` / `］` for `]` (e.g. Microsoft Pinyin with
//   Chinese punctuation): two opening ones make `[[` (a single one stays as typed), and a closing
//   one inside an open link is a `]` (normalizeFullWidth). This runs *after* the bracket is in the
//   document: an input method's commit can't be cancelled, so replacing it while it is typed left
//   the bracket in as well (`[[【]]`, seen on 2026-12-07 with Microsoft Pinyin).

import { closeHistory } from '@tiptap/pm/history';
import type { Node as PmNode } from '@tiptap/pm/model';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import type { Range } from '@tiptap/core';

export const LEAF = '￼'; // stands in for inline atoms (chips) when reading text around the cursor

/** No pairing inside code blocks, where `[[` doesn't open the link popup either. */
function inCodeBlock(state: EditorState, pos: number): boolean {
  return state.doc.resolve(pos).parent.type.name === 'codeBlock';
}

/** Text of the cursor's block before `pos`, or the `n` characters after it. */
function textBefore(state: EditorState, pos: number): string {
  const $pos = state.doc.resolve(pos);
  return state.doc.textBetween($pos.start(), pos, LEAF, LEAF);
}
function textAfter(state: EditorState, pos: number, n: number): string {
  const $pos = state.doc.resolve(pos);
  return state.doc.textBetween(pos, Math.min($pos.end(), pos + n), LEAF, LEAF);
}

/** What a CJK input method types for `[` and `]` (full-width and lenticular brackets). */
const OPEN_BRACKETS = new Set(['[', '【', '［']);
const FULL_WIDTH_CLOSE = new Set(['】', '］']);

/** Whether `text` holds a bracket only an input method types (normalizeFullWidth handles it). */
export function hasFullWidthBracket(text: string): boolean {
  return /[【［】］]/.test(text);
}

/** Whether the text before the cursor has a `[[` that no `]]` has closed yet. */
function inOpenLink(before: string): boolean {
  return before.lastIndexOf('[[') > before.lastIndexOf(']]');
}

/** Leading `]` characters of `text`, up to 2. */
function closingCount(text: string): number {
  return text.startsWith(']]') ? 2 : text.startsWith(']') ? 1 : 0;
}

/**
 * handleTextInput: input that completes `[[` also inserts the missing `]]`, cursor in between.
 * Usually one typed `[`; some input methods commit several characters at once (e.g. "see [[").
 */
export function closeLinkBrackets(state: EditorState, from: number, to: number, text: string): Transaction | null {
  if (!text.endsWith('[') || from !== to || inCodeBlock(state, from)) return null;
  const typed = textBefore(state, from) + text;
  if (!typed.endsWith('[[') || typed.endsWith('[[[')) return null; // the 2nd bracket, not a 3rd
  const missing = 2 - closingCount(textAfter(state, to, 2));
  if (missing === 0) return null;
  const tr = state.tr.insertText(text + ']'.repeat(missing), from, to);
  return tr.setSelection(TextSelection.create(tr.doc, from + text.length));
}

/** handleTextInput: `]` typed right before a `]` that closes an open `[[` moves past it. */
export function stepOverLinkBracket(state: EditorState, from: number, to: number, text: string): Transaction | null {
  if (text !== ']' || from !== to || inCodeBlock(state, from)) return null;
  if (!textAfter(state, from, 1).startsWith(']')) return null;
  if (!inOpenLink(textBefore(state, from))) return null; // no open link here
  return state.tr.setSelection(TextSelection.create(state.doc, from + 1));
}

/**
 * After an input method has put a full-width bracket before the cursor: what a `[` or `]` there
 * would have done. Two opening brackets (any mix of `[`, `【`, `［`, at least one full-width, not a
 * third before them) become `[[`, closed with `]]` as typing them does; a `】` / `］` in an open
 * link is a `]`, stepping over a `]` after it. A single full-width bracket stays. Null when there is
 * nothing to change.
 */
export function normalizeFullWidth(state: EditorState): Transaction | null {
  const { empty, from: pos } = state.selection;
  if (!empty || inCodeBlock(state, pos)) return null;
  const before = textBefore(state, pos);
  const chars = [...before];
  const n = chars.length;
  const last = chars[n - 1] ?? '';
  // The closing brackets just before the cursor, as one run: an input method may commit several at
  // once ("】】"). Each acts as a typed `]`: it steps over a `]` after it, or is one.
  let run = 0;
  while (run < n && (FULL_WIDTH_CLOSE.has(chars[n - 1 - run]!) || chars[n - 1 - run] === ']')) run++;
  if (FULL_WIDTH_CLOSE.has(last)) {
    if (!inOpenLink(before.slice(0, before.length - run))) return null;
    const tr = state.tr.delete(pos - run, pos);
    let cursor = pos - run;
    for (let i = 0; i < run; i++) {
      if (tr.doc.textBetween(cursor, Math.min(cursor + 1, tr.doc.resolve(cursor).end()), LEAF, LEAF) !== ']') tr.insertText(']', cursor);
      cursor++;
    }
    return tr.setSelection(TextSelection.create(tr.doc, cursor));
  }
  const pair = n >= 2 && OPEN_BRACKETS.has(last) && OPEN_BRACKETS.has(chars[n - 2]!);
  if (!pair || (last === '[' && chars[n - 2] === '[') || (n >= 3 && OPEN_BRACKETS.has(chars[n - 3]!))) return null;
  const missing = 2 - closingCount(textAfter(state, pos, 2));
  const tr = state.tr.insertText('[[' + ']'.repeat(missing), pos - 2, pos);
  return tr.setSelection(TextSelection.create(tr.doc, pos));
}

/**
 * The link the cursor has just closed: a `[[query]]` ending at `pos`, with a query that isn't
 * empty and holds no chip. Null otherwise. `from`/`to` span the brackets.
 */
export function closedLinkBefore(state: EditorState, pos: number): { from: number; to: number; query: string } | null {
  if (inCodeBlock(state, pos)) return null;
  const before = textBefore(state, pos);
  if (!before.endsWith(']]')) return null;
  const inner = before.slice(0, -2);
  const open = inner.lastIndexOf('[[');
  if (open === -1 || inner.lastIndexOf(']]') > open) return null;
  const query = inner.slice(open + 2);
  if (!query.trim() || query.includes(LEAF) || query.endsWith(']')) return null;
  const $pos = state.doc.resolve(pos);
  return { from: $pos.start() + open, to: pos, query };
}

/** Backspace with the cursor between `[` and `]`: delete both. */
export function deleteBracketPair(state: EditorState): Transaction | null {
  const { empty, from } = state.selection;
  if (!empty || inCodeBlock(state, from)) return null;
  if (!textBefore(state, from).endsWith('[') || !textAfter(state, from, 1).startsWith(']')) return null;
  return state.tr.delete(from - 1, from + 1);
}

/**
 * Whether the popup's matched text (`[[…`, up to the cursor) is still an open link. Once its `]]`
 * is followed by anything (e.g. after Esc left `[[text]]` and you kept typing), it is closed, and
 * the popup must not reopen on it. Right after a typed `]]` it is still open, so Enter can link.
 */
export function isOpenLinkText(matched: string): boolean {
  return !/\]\][^]/.test(matched);
}

/**
 * The range a picked link replaces: the popup's `[[query` range plus the closing `]]` after it
 * (only as many `]` as the query doesn't already end with).
 */
export function linkRange(state: EditorState, range: Range): Range {
  const typed = state.doc.textBetween(range.from, range.to, LEAF, LEAF);
  const alreadyClosed = typed.endsWith(']]') ? 2 : typed.endsWith(']') ? 1 : 0;
  const extra = Math.min(2 - alreadyClosed, closingCount(textAfter(state, range.to, 2)));
  return { from: range.from, to: range.to + extra };
}

/**
 * Replaces a `[[query]]` that typing `]]` closed (closedLinkBefore) with its chip, if the text is
 * still there unchanged (the target was found after a store read, and the user may have edited
 * meanwhile); null otherwise. Text typed after the `]]` stays, and so does the cursor. The chip is
 * its own undo step, so Ctrl+Z gives back the typed `[[query]]`.
 */
export function replaceClosedLink(state: EditorState, link: { from: number; to: number; query: string }, chip: PmNode): Transaction | null {
  if (link.from < 0 || link.to > state.doc.content.size) return null;
  const $from = state.doc.resolve(link.from);
  if ($from.parent !== state.doc.resolve(link.to).parent) return null;
  if (state.doc.textBetween(link.from, link.to, LEAF, LEAF) !== `[[${link.query}]]`) return null;
  return closeHistory(state.tr.replaceWith(link.from, link.to, chip));
}
