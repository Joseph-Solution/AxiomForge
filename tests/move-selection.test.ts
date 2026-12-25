// What Alt+Shift+↑/↓ moves, and what it leaves selected (docs/architecture/editor.md#folding-and-moving-blocks),
// over every selection of a set of notes, against what it did before the move got an undo step of its own.
//
// move-selection.main.json holds those results, made by this file from the source before that change, never from
// the code under test. That source isn't in this repository's history: to make the file again, take src/ as it was
// before the change, run this file with MOVE_SELECTION_FREEZE=1, then put src/ back.
//
// The notes kept here are few, to stay light in `bun test`. A wider sweep takes its random notes from
// MOVE_SELECTION_SEEDS (`first-last`) and its results from MOVE_SELECTION_FIXTURE, a range at a time, one process each.

import { afterAll, describe, expect, test } from 'bun:test';
import { Editor } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { redo, undo, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BlocksSelection, holdsBlocks } from '../src/editor/blocksSelection';
import { CORE_EXTENSIONS } from '../src/editor/clearDocExt';
import { createEditorExtensions } from '../src/editor/extensions';
import { foldKey, setFolded, severalBlocks } from '../src/editor/foldExt';
import { blockAtSelection, foldAt, unitsOf, type Range } from '../src/editor/outline';
import { randomPicker } from './randomBodies';

type J = Record<string, unknown>;

const FREEZE = !!process.env.MOVE_SELECTION_FREEZE;
const [FIRST, LAST] = (process.env.MOVE_SELECTION_SEEDS ?? '1-4').split('-').map(Number);
const FIXTURE = process.env.MOVE_SELECTION_FIXTURE ?? join(import.meta.dir, 'move-selection.main.json');

const t = (text: string): J => ({ type: 'text', text });
const node = (type: string, blockId: string, content?: J[], attrs: J = {}): J => ({
  type,
  attrs: { blockId, ...attrs },
  ...(content?.length ? { content } : {}),
});
const p = (id: string, text: string) => node('paragraph', id, text ? [t(text)] : []);
const h = (id: string, text: string, level = 1) => node('heading', id, [t(text)], { level });
const hr = (id: string) => node('horizontalRule', id);
const li = (id: string, text: string, ...rest: J[]) => node('listItem', id, [p(`${id}.p`, text), ...rest]);
const ul = (id: string, ...items: J[]) => node('bulletList', id, items);
const quote = (id: string, ...content: J[]) => node('blockquote', id, content);

interface Note {
  name: string;
  /** The last block is always an empty line, as the editor keeps one. */
  content: J[];
  folded: string[];
}

/** The shapes a review broke an earlier rule with, then random ones. */
const FIXED: Note[] = [
  { name: 'a folded section between sections', content: [p('a', 'aa'), h('alpha', 'Al'), p('hidden', 'hi'), h('beta', 'Be'), p('b', 'b'), h('gamma', 'G'), p('end', '')], folded: ['alpha'] },
  { name: 'a divider in a quote', content: [p('a', 'aaa'), quote('q', p('x', 'xx'), hr('r'), p('z', 'zz')), p('c', 'cc'), p('end', '')], folded: [] },
  { name: 'a divider in a list item', content: [ul('l', li('i', 'i'), li('j', 'xx', hr('r'), p('z', 'zz')), li('m', 'm')), p('end', '')], folded: [] },
  { name: 'folded items, one inside a quote', content: [quote('q', ul('l', li('i', 'ii', ul('n', li('k', 'k'))), li('j', 'j'))), ul('o', li('m', 'm', ul('s', li('u', 'uu'))), li('v', '')), p('end', '')], folded: ['i', 'm'] },
  // Where a gap cursor can be inside a block that moves: before a divider that starts a quote, after one that ends a list.
  { name: 'blocks that start or end with a divider', content: [quote('q', hr('r1'), p('x', 'xx')), p('a', 'aa'), ul('l', li('i', 'i'), li('j', 'j', hr('r3'))), hr('r4'), p('end', '')], folded: [] },
];

/** A note of a few blocks, small enough for every pair of places in it: text of unequal length, some empty. */
function randomNote(seed: number): Note {
  const { next, pick } = randomPicker(seed);
  let ids = 0;
  const id = () => `n${++ids}`;
  const folded: string[] = [];
  const word = () => {
    const at = ++ids;
    return 'abcdefghij'[at % 10].repeat(pick([0, 1, 2, 3, 3, 4]));
  };
  const fold = (block: J, chance: number) => {
    if (next() < chance) folded.push((block.attrs as { blockId: string }).blockId);
    return block;
  };
  const line = () => p(id(), word());
  const item = (depth: number): J => {
    const rest: J[] = [];
    if (depth > 0 && next() < 0.4) rest.push(ul(id(), ...(next() < 0.5 ? [item(depth - 1)] : [item(depth - 1), item(depth - 1)])));
    if (next() < 0.15) rest.push(hr(id()));
    if (next() < 0.2) rest.push(line());
    const made = li(id(), word(), ...rest);
    return rest.length ? fold(made, 0.4) : made;
  };
  const list = (depth: number) => ul(id(), ...(next() < 0.5 ? [item(depth)] : [item(depth), item(depth)]));
  const inQuote = () => pick([line, line, () => hr(id()), () => list(0)])();
  const block = (): J =>
    pick([
      line,
      line,
      () => fold(h(id(), word() || 'h', pick([1, 1, 2])), 0.4),
      () => list(1),
      () => quote(id(), line(), inQuote(), ...(next() < 0.5 ? [line()] : [])),
      () => hr(id()),
    ])();
  const content: J[] = [];
  const count = pick([6, 7, 7, 8]);
  for (let i = 0; i < count; i++) content.push(block());
  content.push(p('end', ''));
  return { name: `random ${seed}`, content, folded };
}

// The editor as the app makes it, without a view: its plugins' keys and appended transactions are the real ones.
const editor = new Editor({ element: null, enableCoreExtensions: CORE_EXTENSIONS, extensions: createEditorExtensions(), content: { type: 'doc', content: [{ type: 'paragraph' }] } });
const dispatch = (tr: Transaction) => editor.view.dispatch(tr);
const press = (direction: -1 | 1) => {
  const key = direction < 0 ? 'ArrowUp' : 'ArrowDown';
  const event = { key, keyCode: direction < 0 ? 38 : 40, altKey: true, shiftKey: true, ctrlKey: false, metaKey: false } as KeyboardEvent;
  editor.state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, editor.view, event));
};
const folds = () => foldKey.getState(editor.state)!.folds;
const folded = () => [...foldKey.getState(editor.state)!.folded].sort().join();
/** Whether a place for a cursor is in hidden text, or a node starting at `pos` is hidden. */
const hidden = (pos: number) => folds().some((fold) => pos > fold.from && pos < fold.to);
const hiddenNode = (pos: number) => folds().some((fold) => pos >= fold.from && pos < fold.to);

/** The note as text, ids of lines the editor added made the same. */
const read = (doc: PMNode, known: Set<string>) => JSON.stringify(doc.toJSON(), (key, value) => (key === 'blockId' && !known.has(value) ? 'added' : value));

/** The note open, folded as it says. */
function open(note: Note): EditorState {
  editor.view.updateState(EditorState.create({ doc: editor.schema.nodeFromJSON({ type: 'doc', content: note.content }), plugins: editor.extensionManager.plugins }));
  for (const id of note.folded) setFolded(editor.view, id, true);
  return editor.state;
}

/** Every selection a user can make in the note, grouped: text ones by their anchor. Nothing in hidden text. */
function selectionsOf(state: EditorState): Array<[string, Selection[]]> {
  const { doc } = state;
  const places: number[] = [];
  const nodes: Selection[] = [];
  const gaps: Selection[] = [];
  const blocks: Selection[] = [];
  doc.descendants((child, pos) => {
    if (!hiddenNode(pos) && NodeSelection.isSelectable(child) && !child.isText) nodes.push(NodeSelection.create(doc, pos));
    if (child.isTextblock) for (let at = 0; at <= child.content.size; at++) if (!hidden(pos + 1 + at)) places.push(pos + 1 + at);
    return !child.isTextblock;
  });
  const valid = (GapCursor as unknown as { valid: ($pos: unknown) => boolean }).valid;
  for (let pos = 0; pos <= doc.content.size; pos++) {
    const $pos = doc.resolve(pos);
    if (!hiddenNode(pos) && !$pos.parent.inlineContent && valid($pos)) gaps.push(new GapCursor($pos));
    if (!holdsBlocks($pos.parent) || !$pos.nodeAfter || hiddenNode(pos)) continue;
    let to = pos;
    for (let index = $pos.index(); index < $pos.parent.childCount; index++) {
      to += $pos.parent.child(index).nodeSize;
      // Only what the app makes: several blocks, whole (one block alone is selected as a node).
      for (const selection of [BlocksSelection.between(doc, pos, to)!, BlocksSelection.between(doc, to, pos)!]) {
        const several = severalBlocks(state.apply(state.tr.setSelection(selection)));
        if (several && several.from === pos && several.to === to) blocks.push(selection);
      }
    }
  }  return [
    ...places.map((anchor): [string, Selection[]] => [`from ${anchor}`, places.map((head) => TextSelection.create(doc, anchor, head))]),
    ['nodes, gaps and blocks', [...nodes, ...gaps, ...blocks]],
  ];
}

const inside = (at: number, range: Range) => at >= range.from && at <= range.to;

/** The blocks a move takes: several the selection covers, else the one it starts in, a folded heading with its section. */
function movedBlocks(state: EditorState): { own: Range; several: boolean } | null {
  const several = severalBlocks(state);
  if (several) return { own: several, several: true };
  const from = blockAtSelection(state)?.pos;
  if (from === undefined) return null;
  const $from = state.doc.resolve(from);
  const unit = unitsOf($from.depth === 0 ? -1 : $from.before(), $from.parent, folds()).find((u) => u.from === from);
  return unit ? { own: unit, several: false } : null;
}

/** The end of the last line in `range` that no fold hides. */
function lastSeenLine(doc: PMNode, range: Range): number {
  let last = -1;
  doc.nodesBetween(range.from, range.to, (child, pos) => {
    if (!child.isTextblock) return true;
    const end = pos + 1 + child.content.size;
    if (pos >= range.from && !hidden(end)) last = end;
    return false;
  });
  return last;
}

const select = (base: EditorState, selection: Selection) => {
  editor.view.updateState(base);
  dispatch(base.tr.setSelection(selection));
};

const kept: Record<string, string> = FREEZE ? {} : (JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, string>);
const made: Record<string, string> = {};
const digest = (parts: string[]) => Bun.hash(parts.join('\n')).toString(36);

const NOTES = [...FIXED, ...Array.from({ length: LAST! - FIRST! + 1 }, (_, i) => randomNote(FIRST! + i))];

/**
 * Lets the timers run. Tiptap sets one for every change (its `delete` event), which holds that change's documents
 * until it fires: without this, memory grows with every case, to gigabytes in a wide sweep.
 */
const timers = () => new Promise((resolve) => setTimeout(resolve, 0));

describe(`Alt+Shift+↑/↓ over every selection${FREEZE ? ', freezing what it does now' : ', against what it did before'}`, () => {
  for (const note of NOTES) {
    test(note.name, async () => {
      const base = open(note);
      const startJSON = base.doc.toJSON();
      const known = new Set<string>();
      base.doc.descendants((child) => void (child.attrs.blockId && known.add(child.attrs.blockId as string)));
      const wrong: string[] = [];
      let moves = 0;
      let cases = 0;
      for (const [group, selections] of selectionsOf(base)) {
        for (const direction of [-1, 1] as const) {
          const way = `${note.name}, ${direction < 0 ? 'up' : 'down'}, ${group}`;
          const results: string[] = [];
          /** What a cursor at the start of the selection does: the move itself, whatever is selected. */
          const byCursor = new Map<number, string>();
          const cursorMove = (at: number) => {
            let result = byCursor.get(at);
            if (result === undefined) {
              select(base, TextSelection.create(base.doc, at));
              press(direction);
              result = `${read(editor.state.doc, known)}|${folded()}`;
              byCursor.set(at, result);
            }
            return result;
          };
          for (const wanted of selections) {
            if (++cases % 50 === 0) await timers();
            select(base, wanted);
            const state = editor.state;
            const selected = state.selection;
            const say = (what: string) => wrong.length < 8 && wrong.push(`${way}: ${JSON.stringify(selected.toJSON())}: ${what}`);
            const moving = movedBlocks(state);
            const outside = !!moving && !moving.several && selected instanceof TextSelection && selected.to > moving.own.to;
            /** The note's own blocks that move, by their ids, and where an end out of them belongs. */
            const ids: string[] = [];
            let last = -1;
            if (moving) {
              for (let pos = moving.own.from; pos < moving.own.to; pos += state.doc.nodeAt(pos)!.nodeSize) ids.push(state.doc.nodeAt(pos)!.attrs.blockId as string);
              if (outside) last = lastSeenLine(state.doc, moving.own);
            }
            const foldedBefore = folded();
            // Where an end is outside what moves, what the earlier code did with the selection was the fault (it could even
            // throw); the move itself, and the folds after it, are what a cursor in its place gives.
            if (FREEZE && outside) {
              results.push(cursorMove(selected.from));
              continue;
            }

            press(direction);
            const moved = editor.state.doc;
            const now = editor.state.selection;
            const movedFolds = folded();
            const movedFoldRanges = folds();
            const did = undoDepth(editor.state) > 0;

            if (outside) results.push(`${read(moved, known)}|${movedFolds}`);
            else results.push(did ? `${read(moved, known)}|${JSON.stringify(now.toJSON())}|${movedFolds}` : 'nothing');
            if (FREEZE) continue;

            if (!did) {
              if (!moved.eq(state.doc) || !now.eq(selected) || movedFolds !== foldedBefore) say('nothing to undo, yet something changed');
              continue;
            }
            moves++;

            // Where the moved blocks are now: found by their ids.
            let from = -1;
            moved.descendants((child, pos) => void (from < 0 && child.attrs.blockId === ids[0] && (from = pos)));
            const range = { from, to: from + moving!.own.to - moving!.own.from };
            const shift = from - moving!.own.from;
            if (outside) {
              const want = { type: 'text', anchor: Math.min(selected.anchor, last) + shift, head: Math.min(selected.head, last) + shift };
              if (JSON.stringify(now.toJSON()) !== JSON.stringify(want)) say(`selected ${JSON.stringify(now.toJSON())}, not ${JSON.stringify(want)}`);
            }
            if ((outside || moving!.several) && !(inside(now.from, range) && inside(now.to, range))) say('an end is outside what moved');
            if (now instanceof TextSelection && (hidden(now.from) || hidden(now.to))) say('an end is in hidden text');

            /** Selected text, or whole blocks with text in them: a redo's cursor has somewhere in what moved to go. */
            const text = selected instanceof TextSelection || (selected instanceof BlocksSelection && moved.textBetween(range.from, range.to) !== '');
            /** The cursor the history left is in what moved, and seen. */
            const cursorIn = (when: string, at: Range) => {
              const head = editor.state.selection.head;
              if (hidden(head)) say(`${when}: the cursor is in hidden text`);
              if (text && !inside(head, at)) say(`${when}: the cursor left what moved`);
            };
            const reads = (when: string, want: PMNode | J, foldsWanted: string) => {
              const same = JSON.stringify(editor.state.doc.toJSON()) === JSON.stringify('toJSON' in want ? (want as PMNode).toJSON() : want);
              if (!same) say(`${when}: the note differs`);
              if (folded() !== foldsWanted) say(`${when}: folded ${folded()}, not ${foldsWanted}`);
            };

            undo(editor.state, dispatch);
            reads('undo', startJSON, movedFolds);
            if (!editor.state.selection.eq(selected)) say('undo does not give the selection back');
            for (const when of ['redo', 'redo again']) {
              redo(editor.state, dispatch);
              reads(when, moved, movedFolds);
              cursorIn(when, range);
              undo(editor.state, dispatch);
              reads(`undo after ${when}`, startJSON, movedFolds);
              cursorIn(`undo after ${when}`, moving!.own);
            }

            // And with something typed over the selection, later enough to be a step apart on any version.
            select(base, wanted);
            press(direction);
            // Its own press: a line the editor adds after the move has an id of its own each time.
            const again = editor.state.doc;
            const replaced = editor.state.selection;
            dispatch(editor.state.tr.insertText('Q').setTime(Date.now() + 5000));
            const typed = editor.state.doc;
            const after = typed.content.size - (again.content.size - range.to);
            const same = (a: PMNode, b: PMNode) => JSON.stringify(a.content.toJSON()) === JSON.stringify(b.content.toJSON());
            if (!same(typed.cut(0, range.from), again.cut(0, range.from)) || !same(typed.cut(after), again.cut(range.to))) say('typing changed what did not move');
            // A fold opens only once something has changed what it hides: typing over hidden blocks, or
            // typing that leaves a new line in the section. It stays open from then on.
            const changed = new Set<string>();
            const foldsStay = (when: string) => {
              const open = foldKey.getState(editor.state)!.folded;
              for (const fold of movedFoldRanges) {
                const id = fold.node.attrs.blockId as string;
                let at = -1;
                editor.state.doc.descendants((child, pos) => void (at < 0 && child.attrs.blockId === id && (at = pos)));
                if (at < 0 || foldAt(editor.state.doc, at)?.hiddenIds.join() !== fold.hiddenIds.join()) changed.add(id);
                // Redoing what was typed over a folded block's line, selected whole or with an end of the selection
                // typed over in it, can open the fold: with no move at all, and in the earlier code too (bug record, 2026-12-24).
                const held = [replaced.$from.parent, replaced.$to.parent, replaced instanceof NodeSelection ? replaced.node : null];
                const olderFault = when === 'redo typing' && held.some((n) => [id, `${id}.p`].includes(n?.attrs.blockId as string));
                if (!changed.has(id) && !open.has(id) && !olderFault) say(`${when}: ${id} opened`);
              }
            };
            foldsStay('typing');
            for (const [when, step, want] of [['undo typing', undo, again.toJSON()], ['undo the move', undo, startJSON], ['redo the move', redo, again.toJSON()], ['redo typing', redo, typed.toJSON()]] as const) {
              step(editor.state, dispatch);
              if (JSON.stringify(editor.state.doc.toJSON()) !== JSON.stringify(want)) say(`${when}: the note differs`);
              foldsStay(when);
            }
          }
          if (FREEZE) made[way] = digest(results);
          else if (kept[way] !== digest(results)) wrong.push(`${way}: not as before`);
        }
      }
      expect(wrong.slice(0, 8)).toEqual([]);
      if (!FREEZE) expect(moves).toBeGreaterThan(0);
    }, 600_000);
  }
});

afterAll(() => {
  if (FREEZE) writeFileSync(FIXTURE, `${JSON.stringify(made, null, 1)}\n`);
});
