// Find in this note (docs/architecture/editor.md#find-in-note): the matches of a text in the open body,
// drawn as decorations. Never an edit: nothing is saved, and undo doesn't see it. FindBar.tsx is its bar.
//
// What is searched is what is read: a chip is its label, as the chip itself shows it (RelationChip
// tells labels here as it learns them), and a match inside a label is the whole chip.

import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Plugin, PluginKey, TextSelection, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import { RELATION_LINK_NODE } from '../core/tiptap';
import { keyLetter, type UndoKeyEvent } from '../ui/undoKeys';
import { BLOCK_ID_ATTR } from './blockIdExt';
import { foldState, setFolded } from './foldExt';

export interface FindMatch {
  from: number;
  to: number;
}

interface FindState {
  query: string;
  matchCase: boolean;
  matches: FindMatch[];
  /** Index of the match gone to; -1 for none. */
  current: number;
  /** Where the next search starts from: the cursor, or the match last gone to. */
  anchor: number;
  decorations: DecorationSet;
}

type FindMeta = { query: string; matchCase: boolean } | { goTo: number } | { labels: true };

export const findKey = new PluginKey<FindState>('axiomforgeFind');
export const MATCH_CLASS = 'find-match';
export const CURRENT_CLASS = 'find-current';
/** Drawn on each side of the current one: a letter in a huge note has more matches than anyone looks at. */
const DRAWN = 500;

type Labels = ReadonlyMap<string, string>;

declare module '@tiptap/core' {
  interface Storage {
    findInNote: { labels: Map<string, string>; told: boolean };
  }
}

const labelKey = ({ attrs }: PMNode) => JSON.stringify([attrs.relationId, attrs.targetId, attrs.targetBlockId || null, attrs.alias || null]);

/** One character as it is compared: whatever its case (ß is "ss", ς is σ), and a no-break space is a space. */
function folded(character: string, matchCase: boolean): string {
  if (character === '\u00a0') return ' ';
  return matchCase ? character : character.toUpperCase().toLowerCase();
}

const foldedText = (text: string, matchCase: boolean) => Array.from(text, (character) => folded(character, matchCase)).join('');

/** Every match in the body, in order, none overlapping. A match never runs from one block into another. */
export function findMatches(doc: PMNode, query: string, matchCase: boolean, labels: Labels = new Map()): FindMatch[] {
  const wanted = foldedText(query, matchCase);
  if (!wanted) return [];
  const matches: FindMatch[] = [];
  doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    const text: string[] = [];
    // For each unit of `text`, the part of the document it came from: folding can change how many there are.
    const from: number[] = [];
    const to: number[] = [];
    const add = (character: string, start: number, end: number) => {
      const shown = folded(character, matchCase);
      text.push(shown);
      for (let i = 0; i < shown.length; i++) {
        from.push(start);
        to.push(end);
      }
    };
    block.forEach((node, offset) => {
      let at = blockPos + 1 + offset;
      if (node.isText) {
        for (const character of node.text!) add(character, at, (at += character.length));
      } else if (node.type.name === RELATION_LINK_NODE) {
        for (const character of labels.get(labelKey(node)) ?? '\ufffc') add(character, at, at + node.nodeSize);
      } else {
        add(node.type.name === 'hardBreak' ? '\n' : '\ufffc', at, at + node.nodeSize);
      }
    });
    const line = text.join('');
    for (let i = line.indexOf(wanted); i !== -1; ) {
      const match = { from: from[i], to: to[i + wanted.length - 1] };
      matches.push(match);
      let next = i + wanted.length;
      while (next < from.length && from[next] < match.to) next++; // the rest of the same chip, or of a ß
      i = line.indexOf(wanted, next);
    }
    return false;
  });
  return matches;
}

const EMPTY: FindState = { query: '', matchCase: false, matches: [], current: -1, anchor: 0, decorations: DecorationSet.empty };

/** The first match at or after `anchor`, else the first of all. */
function matchFrom(matches: readonly FindMatch[], anchor: number): number {
  const next = matches.findIndex((match) => match.from >= anchor);
  return next === -1 ? Math.min(0, matches.length - 1) : next;
}

function draw(doc: PMNode, matches: readonly FindMatch[], current: number): DecorationSet {
  const first = Math.max(0, current - DRAWN);
  return DecorationSet.create(
    doc,
    matches.slice(first, current + DRAWN + 1).map(({ from, to }, i) => Decoration.inline(from, to, { class: first + i === current ? `${MATCH_CLASS} ${CURRENT_CLASS}` : MATCH_CLASS })),
  );
}

const findPlugin = (labels: Labels) =>
  new Plugin<FindState>({
    key: findKey,
    state: {
      init: () => EMPTY,
      apply: (tr, value, _old, state) => {
        const meta = tr.getMeta(findKey) as FindMeta | undefined;
        const moved = tr.selectionSet ? state.selection.from : tr.mapping.map(value.anchor);
        if (meta && 'goTo' in meta) {
          const match = value.matches[meta.goTo];
          return match ? { ...value, current: meta.goTo, anchor: match.from, decorations: draw(state.doc, value.matches, meta.goTo) } : value;
        }
        const { query, matchCase } = meta && 'query' in meta ? meta : value;
        if (!query) return value.query || value.anchor !== moved || value.matchCase !== matchCase ? { ...EMPTY, matchCase, anchor: moved } : value;
        if (!meta && !tr.docChanged) return value.anchor === moved ? value : { ...value, anchor: moved };
        const matches = findMatches(state.doc, query, matchCase, labels);
        // An edit, or a label that came, stays at the match it was at.
        const kept = meta && 'query' in meta ? moved : tr.mapping.map(value.matches[value.current]?.from ?? moved);
        const current = matchFrom(matches, kept);
        return { query, matchCase, matches, current, anchor: moved, decorations: draw(state.doc, matches, current) };
      },
    },
    props: { decorations: (state) => findKey.getState(state)?.decorations },
  });

export const FindInNote = Extension.create({
  name: 'findInNote',
  addStorage: () => ({ labels: new Map<string, string>(), told: false }),
  addProseMirrorPlugins() {
    return [findPlugin(this.storage.labels)];
  },
});

export const findState = (state: EditorState): FindState => findKey.getState(state) ?? EMPTY;

const tell = (view: EditorView, meta: FindMeta) => view.dispatch(view.state.tr.setMeta(findKey, meta).setMeta('addToHistory', false));

/** What a chip shows now. Many chips learn their names at once: the search follows once for all. */
export function setChipLabel(editor: Editor, chip: PMNode, label: string): void {
  const storage = editor.storage.findInNote;
  const key = labelKey(chip);
  if (!storage || storage.labels.get(key) === label) return;
  storage.labels.set(key, label);
  if (storage.told) return;
  storage.told = true;
  queueMicrotask(() => {
    storage.told = false;
    if (!editor.isDestroyed && findState(editor.state).query) tell(editor.view, { labels: true });
  });
}

/** Search for this text, from the cursor or the last match gone to; '' stops. */
export function find(view: EditorView, query: string, matchCase: boolean): void {
  tell(view, { query, matchCase });
  if (query) showMatch(view);
}

const hiding = (state: EditorState, { from }: FindMatch) => foldState(state)?.folds.find((fold) => fold.hidden.some((range) => from >= range.from && from < range.to));

/**
 * To the next match (1) or the one before (-1), round the ends; opens what folds it away. From a match
 * still folded away (typing finds it, and leaves the fold alone), it is that one that is gone to.
 */
export function goToMatch(view: EditorView, direction: 1 | -1): void {
  const { matches, current } = findState(view.state);
  if (matches.length === 0) return;
  const target = hiding(view.state, matches[current]) ? current : (current + direction + matches.length) % matches.length;
  for (let fold = hiding(view.state, matches[target]); fold; fold = hiding(view.state, matches[target])) {
    setFolded(view, fold.node.attrs[BLOCK_ID_ATTR] as string, false);
  }
  tell(view, { goTo: target });
  showMatch(view);
}

/** Scrolls to the current match, or to the line that folds it away. */
function showMatch(view: EditorView): void {
  const { matches, current } = findState(view.state);
  if (!matches[current]) return;
  const fold = hiding(view.state, matches[current]);
  const at = fold ? view.nodeDOM(fold.pos) : view.dom.querySelector(`.${CURRENT_CLASS}`);
  if (at instanceof Element) at.scrollIntoView({ block: 'nearest' }); // its scroll margin keeps it clear of the bar
}

/** Stops, with the cursor after the match gone to, so typing goes on there. */
export function endFind(view: EditorView): void {
  const { matches, current } = findState(view.state);
  const match = matches[current];
  const tr = view.state.tr.setMeta(findKey, { query: '', matchCase: false } satisfies FindMeta).setMeta('addToHistory', false);
  if (match && !hiding(view.state, match)) tr.setSelection(TextSelection.near(tr.doc.resolve(match.to), -1));
  view.dispatch(tr);
  view.focus();
}

/** The text selected, to search for: part of one block, and no longer than anyone would search for. */
export function selectedText(state: EditorState): string {
  const { selection, doc } = state;
  if (!(selection instanceof TextSelection) || selection.empty || !selection.$from.sameParent(selection.$to)) return '';
  const text = doc.textBetween(selection.from, selection.to, '\n', '\n');
  return text.length > 200 || text.includes('\n') ? '' : text;
}

/** Ctrl+F (⌘F), whatever the keyboard layout. */
export const isFindKey = (event: Omit<UndoKeyEvent, 'target'>) =>
  (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.isComposing && keyLetter(event) === 'f';
