// Alt+Shift+↑/↓ is an undo step of its own (docs/architecture/undo.md#one-step-of-its-own): what is typed right
// before or after it, however fast, is undone apart from it. The keys go through the editor's own keymap, with all
// its plugins, so what is tested is what a key press dispatches, not the pure move (tests/outline.test.ts).

import { describe, expect, test } from 'bun:test';
import { Editor } from '@tiptap/core';
import { redo, undo, undoDepth } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { findBlockById } from '../src/editor/blockActions';
import { CORE_EXTENSIONS } from '../src/editor/clearDocExt';
import { createEditorExtensions } from '../src/editor/extensions';
import { foldKey, setFolded, severalBlocks } from '../src/editor/foldExt';
import { extractChips } from '../src/core/tiptap';

type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content: content.length ? content : [t(id)] });
const empty = (id: string): J => ({ type: 'paragraph', attrs: { blockId: id } });
const h = (id: string): J => ({ type: 'heading', attrs: { blockId: id, level: 1 }, content: [t(id)] });
const li = (id: string, ...rest: J[]): J => ({ type: 'listItem', attrs: { blockId: id }, content: [p(`${id}.p`, t(id)), ...rest] });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const chip: J = { type: 'relationLink', attrs: { relationId: 'r1', targetId: 'n1' } };

// The editor as the app makes it, without a view: its plugins' keys and appended transactions are the real ones.
const newEditor = () => new Editor({ element: null, enableCoreExtensions: CORE_EXTENSIONS, extensions: createEditorExtensions(), content: { type: 'doc', content: [empty('x')] } });
const shared = newEditor();

const UP = -1;
const DOWN = 1;
/** A note open in an editor, the shared one unless given. Text typed with no time given follows "at once", 50 ms after the last change. */
function open(content: J[], editor: Editor = shared) {
  editor.view.updateState(EditorState.create({ doc: editor.schema.nodeFromJSON({ type: 'doc', content }), plugins: editor.extensionManager.plugins }));
  /** The time of the last change, the keys' included. */
  let last = 0;
  const seen = ({ transaction }: { transaction: Transaction }) => {
    if (transaction.docChanged) last = transaction.time;
  };
  editor.off('transaction');
  editor.on('transaction', seen);
  const doc = () => editor.state.doc;
  const dispatch = (tr: Transaction) => editor.view.dispatch(tr);
  /** The end of the block's first line. */
  const at = (id: string) => {
    const hit = findBlockById(doc(), id)!;
    let pos = hit.pos;
    while (!doc().nodeAt(pos)!.isTextblock) pos += 1;
    return pos + 1 + doc().nodeAt(pos)!.content.size;
  };
  return {
    editor,
    doc,
    /** The end, and the start, of the block's first line. */
    end: at,
    start: (id: string) => at(id) - doc().resolve(at(id)).parent.content.size,
    range: (anchor: number, head: number) => dispatch(editor.state.tr.setSelection(TextSelection.create(doc(), anchor, head))),
    cursor: (id: string) => dispatch(editor.state.tr.setSelection(TextSelection.create(doc(), at(id)))),
    /** From the start of one line to the end of another. */
    select: (from: string, to: string) =>
      dispatch(editor.state.tr.setSelection(TextSelection.create(doc(), at(from) - doc().resolve(at(from)).parent.content.size, at(to)))),
    selectBlock: (id: string) => dispatch(editor.state.tr.setSelection(NodeSelection.create(doc(), findBlockById(doc(), id)!.pos))),
    fold: (id: string) => setFolded(editor.view, id, true),
    folded: () => [...foldKey.getState(editor.state)!.folded],
    /** Types where the selection is. Selected blocks are replaced by it, as in the app. */
    type: (text: string, when = last + 50) => dispatch(editor.state.tr.insertText(text).setTime(when)),
    /** Alt+Shift+↑/↓, through the plugins' key handlers as a view would ask them. */
    press: (direction: -1 | 1) => {
      const key = direction === UP ? 'ArrowUp' : 'ArrowDown';
      const event = { key, keyCode: direction === UP ? 38 : 40, altKey: true, shiftKey: true, ctrlKey: false, metaKey: false } as KeyboardEvent;
      return editor.state.plugins.some((plugin) => plugin.props.handleKeyDown?.call(plugin, editor.view, event));
    },
    undo: () => undo(editor.state, dispatch),
    redo: () => redo(editor.state, dispatch),
  };
}

/** Block ids in order, and the chips. */
const idsOf = (doc: PMNode) => {
  const ids: string[] = [];
  doc.descendants((node) => void (node.attrs.blockId && ids.push(node.attrs.blockId as string)));
  return ids.sort();
};
const chipsOf = (doc: PMNode) => extractChips(JSON.stringify(doc.toJSON())).map((c) => `${c.relationId}>${c.targetId}`);

interface Case {
  name: string;
  note: J[];
  /** Puts the selection (and folds) where the keys act. */
  ready: (note: ReturnType<typeof open>) => void;
  direction: -1 | 1;
}

const lines = [p('a'), p('b', t('see '), chip), p('c'), p('d'), empty('end')];
const items = [ul('l', li('i'), li('j', ul('n', li('k', p('kk', chip)))), li('m')), empty('end')];
const sections = [p('top'), h('one'), p('x', chip), h('two'), p('y'), h('three'), p('z'), empty('end')];

const CASES: Case[] = [];
for (const direction of [UP, DOWN] as const) {
  const way = direction === UP ? 'up' : 'down';
  CASES.push(
    { name: `a line, ${way}`, note: lines, ready: (n) => n.cursor('b'), direction },
    { name: `a list item with its sub-items, ${way}`, note: items, ready: (n) => n.cursor('j'), direction },
    // Typing replaces selected blocks: the hardest case, as it touches everything the move did.
    { name: `several blocks, ${way}`, note: lines, ready: (n) => n.select('b', 'c'), direction },
    { name: `a folded section, ${way}`, note: sections, ready: (n) => (n.fold('two'), n.cursor('two')), direction },
  );
}
for (const direction of [UP, DOWN] as const) {
  const way = direction === UP ? 'up' : 'down';
  CASES.push(
    { name: `a selected block (after ⋮⋮ and Esc), ${way}`, note: lines, ready: (n) => n.selectBlock('b'), direction },
    // The moved block is not the folded one.
    { name: `an item past a folded one, ${way}`, note: [ul('l', li('i', ul('n', li('s'))), li('j'), li('m', ul('o', li('t')))), empty('end')], ready: (n) => (n.fold('i'), n.fold('m'), n.cursor('j')), direction },
  );
}
// Folded at the end of the note: the end of what was swapped is then a hidden line.
CASES.push({ name: 'the last section, folded, up', note: [h('one'), p('x'), h('two'), p('y'), empty('end')], ready: (n) => (n.fold('two'), n.cursor('two')), direction: UP });
// The move leaves a heading or a list last, so the editor adds its empty line, as part of the move's step.
CASES.push(
  { name: 'a heading moved to the end of the note', note: [p('a'), h('b'), p('c')], ready: (n) => n.cursor('b'), direction: DOWN },
  {
    name: 'a folded section that ends in a list, moved to the end of the note',
    note: [h('two'), ul('l', li('i')), h('one'), p('x'), empty('end')],
    ready: (n) => (n.fold('two'), n.cursor('two')),
    direction: DOWN,
  },
);

describe('Alt+Shift+↑/↓: an undo step of its own', () => {
  for (const { name, note: content, ready, direction } of CASES) {
    test(`${name}: typed at once after it, the text and the move are two steps, undone and redone in order`, () => {
      const note = open(content);
      ready(note);
      const start = note.doc();
      const folded = note.folded();
      const several = !!severalBlocks(shared.state);
      expect(several).toBe(name.startsWith('several'));
      expect(note.press(direction)).toBe(true);
      const moved = note.doc();
      expect(moved.eq(start)).toBe(false);
      // A move copies nothing (but for the line added at the end of the last case).
      if (moved.childCount === start.childCount) expect(idsOf(moved)).toEqual(idsOf(start));
      expect(chipsOf(moved).sort()).toEqual(chipsOf(start).sort());
      expect(note.folded()).toEqual(folded);
      expect(!!severalBlocks(shared.state)).toBe(several);
      /** The block the cursor is in; with several selected, the first of them. */
      const cursorBlock = () => shared.state.selection.$from.parent.attrs.blockId ?? shared.state.selection.$from.nodeAfter?.attrs.blockId;
      const cursor = several ? null : cursorBlock();

      note.type('!');
      const typed = note.doc();
      expect(typed.eq(moved)).toBe(false);

      const reads = (want: PMNode, when: string) => {
        expect([when, note.doc().toJSON()]).toEqual([when, want.toJSON()]);
        expect([when, note.folded()]).toEqual([when, folded]);
      };
      expect(note.undo()).toBe(true);
      reads(moved, 'one undo');
      expect(note.undo()).toBe(true);
      reads(start, 'two undos');
      expect(undoDepth(shared.state)).toBe(0);
      expect(note.redo()).toBe(true);
      reads(moved, 'one redo');
      // In the block that moved, not at the end of what was swapped.
      if (cursor) expect(cursorBlock()).toBe(cursor);
      expect(note.redo()).toBe(true);
      reads(typed, 'two redos');
      // Round again: what a redo left behind is what the next undo works from.
      for (const [step, want] of [['undo', moved], ['undo', start], ['redo', moved], ['redo', typed]] as const) {
        expect(note[step]()).toBe(true);
        reads(want, `again, ${step}`);
      }
    });
  }

  test('typed right before it, the text stays when the move is undone', () => {
    for (const direction of [UP, DOWN] as const) {
      const note = open(lines);
      note.cursor('b');
      note.type('!', Date.now());
      const typed = note.doc();
      note.press(direction);
      const moved = note.doc();
      note.undo();
      expect(note.doc().toJSON()).toEqual(typed.toJSON());
      note.redo();
      expect(note.doc().toJSON()).toEqual(moved.toJSON());
    }
  });

  test('two quick moves are two steps', () => {
    const note = open(lines);
    note.cursor('a');
    note.press(DOWN);
    const once = note.doc();
    note.press(DOWN);
    note.undo();
    expect(note.doc().toJSON()).toEqual(once.toJSON());
  });

  test('only a move gets a change added to it: typing and cursor changes are left alone', () => {
    const note = open(lines);
    const added: number[] = [];
    shared.on('transaction', ({ appendedTransactions }) => void added.push(appendedTransactions.length));
    note.cursor('b');
    note.type('!');
    expect(added).toEqual([0, 0]);
    note.press(DOWN);
    // The move gets one, and the end of its undo step, which changes nothing, gets none.
    expect(added).toEqual([0, 0, 1, 0]);
  });

  test('a key with nowhere to go changes no history: typing around it is still one step', () => {
    const note = open(lines);
    const start = note.doc();
    note.cursor('a');
    note.type('1', Date.now());
    expect(note.press(UP)).toBe(true);
    note.type('2');
    note.undo();
    expect(note.doc().toJSON()).toEqual(start.toJSON());
  });
});

// A selection can run on past what moves: from the end of a line, or to the start of the next, as a triple click
// and Shift+↓ leave it. What moves is the block it starts in; the end left behind comes back into it. Every other
// selection is left as it was (tests/move-selection.test.ts compares them all).
describe('Alt+Shift+↑/↓: the selection that goes with the move', () => {
  const words = (id: string, text: string): J => p(id, t(text));
  const four = [words('a', 'aaa'), words('b', 'bbb'), words('c', 'cccc'), words('d', 'ddd'), empty('end')];
  const lines = (doc: PMNode) => doc.content.content.map((node) => node.textContent).join('/');
  const divider = (id: string): J => ({ type: 'horizontalRule', attrs: { blockId: id } });

  const PAST = [
    // Shift+→, Shift+End from the end of "bbb": the newline and "cccc". "bbb" moves, and the cursor ends its line.
    { name: 'from the end of a line over the next, down', from: ['end', 'b'], to: ['end', 'c'], direction: DOWN, moved: 'aaa/cccc/bbb/ddd/', typed: 'aaa/cccc/bbbQ/ddd/' },
    { name: 'from the end of a line over the next, up', from: ['end', 'b'], to: ['end', 'c'], direction: UP, moved: 'bbb/aaa/cccc/ddd/', typed: 'bbbQ/aaa/cccc/ddd/' },
    { name: 'the same, selected backwards', from: ['end', 'c'], to: ['end', 'b'], direction: DOWN, moved: 'aaa/cccc/bbb/ddd/', typed: 'aaa/cccc/bbbQ/ddd/' },
    { name: 'only a line break', from: ['end', 'b'], to: ['start', 'c'], direction: DOWN, moved: 'aaa/cccc/bbb/ddd/', typed: 'aaa/cccc/bbbQ/ddd/' },
    // Home, Shift+↓: the whole of "bbb", and to the start of "cccc".
    { name: 'a line to the start of the next, down', from: ['start', 'b'], to: ['start', 'c'], direction: DOWN, moved: 'aaa/cccc/bbb/ddd/', typed: 'aaa/cccc/Q/ddd/' },
    { name: 'a line to the start of the next, up', from: ['start', 'b'], to: ['start', 'c'], direction: UP, moved: 'bbb/aaa/cccc/ddd/', typed: 'Q/aaa/cccc/ddd/' },
  ] as const;

  for (const { name, from, to, direction, moved, typed } of PAST) {
    test(name, () => {
      const note = open(four);
      note.range(note[from[0]](from[1]), note[to[0]](to[1]));
      const start = note.doc();
      const selected = shared.state.selection;
      note.press(direction);
      expect(lines(note.doc())).toBe(moved);
      const after = note.doc();
      note.type('Q');
      expect(lines(note.doc())).toBe(typed);
      note.undo();
      expect(note.doc().toJSON()).toEqual(after.toJSON());
      note.undo();
      expect(note.doc().toJSON()).toEqual(start.toJSON());
      expect(shared.state.selection.toJSON()).toEqual(selected.toJSON());
      // A redo leaves the cursor in the line that moved.
      note.redo();
      expect(shared.state.selection.$head.parent.attrs.blockId).toBe('b');
    });
  }

  test('from a sub-item into its parent’s later line: the sub-item moves, and only it stays selected', () => {
    const note = open([ul('l', li('i'), { type: 'listItem', attrs: { blockId: 'j' }, content: [words('j.p', 'jj'), ul('n', li('k'), li('o')), words('after', 'after')] }, li('m')), empty('end')]);
    note.range(note.start('k.p'), note.end('after'));
    note.press(DOWN);
    const { from, to } = shared.state.selection;
    expect(note.doc().textBetween(from, to)).toBe('k');
    note.type('Q');
    expect(note.doc().textBetween(0, note.doc().content.size, '/')).toBe('i/jj/o/Q/after/m/');
  });

  // Review 1A: a selection over a folded section, taken from its heading to the start of the next line.
  const sections = [h('zero'), words('a', 'aaa'), h('alpha'), words('hidden', 'hidden'), h('beta'), words('b', 'bbb'), h('gamma'), words('c', 'ccc'), empty('end')];
  for (const [way, direction] of [['down', DOWN], ['up', UP]] as const) {
    for (const backwards of [false, true]) {
      test(`over a folded section${backwards ? ', selected backwards' : ''}, ${way}: it stays folded and only its line stays selected`, () => {
        const note = open(sections);
        note.fold('alpha');
        const ends = [note.start('alpha'), note.start('beta')] as const;
        note.range(...(backwards ? ([ends[1], ends[0]] as const) : ends));
        const start = note.doc();
        const selected = shared.state.selection;
        const folded = () => expect(note.folded()).toEqual(['alpha']);
        folded();
        note.press(direction);
        folded();
        const moved = note.doc();
        const { from, to } = shared.state.selection;
        expect([from, to]).toEqual([note.start('alpha'), note.end('alpha')]);
        for (const step of ['undo', 'redo', 'undo', 'redo'] as const) {
          note[step]();
          folded();
          expect(note.doc().toJSON()).toEqual((step === 'undo' ? start : moved).toJSON());
        }
        note.undo();
        expect(shared.state.selection.head).toBeLessThanOrEqual(note.end('alpha'));
        // The first undo of a fresh move gives the selection back, the fold still shut.
        note.range(selected.anchor, selected.head);
        note.press(direction);
        note.type('Q');
        folded();
        expect(note.doc().textContent).toBe(moved.textContent.replace('alpha', 'Q'));
        note.undo();
        note.undo();
        folded();
        expect(shared.state.selection.toJSON()).toEqual(selected.toJSON());
      });
    }
  }

  // Review 1B: a selection across a divider, inside one block that holds both of its ends.
  const HOLDERS: Array<[string, J]> = [
    ['a quote', { type: 'blockquote', attrs: { blockId: 'q' }, content: [words('x', 'xx'), divider('r'), words('z', 'zz')] }],
    ['a list item', ul('l', li('i'), { type: 'listItem', attrs: { blockId: 'q' }, content: [words('x', 'xx'), divider('r'), words('z', 'zz')] }, li('m'))],
  ];
  /** The selection's ends: in "xx" and in "zz", by how far into each. */
  const ACROSS = [
    ['from the end of the line above the divider', 2, 0],
    ['the whole line above it', 0, 0],
    ['one letter past it', 2, 1],
  ] as const;
  for (const [holder, content] of HOLDERS) {
    for (const [name, first, second] of ACROSS) {
      test(`in ${holder}, ${name}: the block moves and the same is selected, the divider with it`, () => {
        for (const direction of [UP, DOWN] as const) {
          for (const backwards of [false, true]) {
            const whole = [words('a', 'aaa'), content, words('c', 'cccc'), empty('end')];
            /** The block with the selection, after typing over it where it is: what it must read after the move too. */
            const holding = (note: ReturnType<typeof open>) => JSON.stringify(findBlockById(note.doc(), 'q')!.node.toJSON(), (key, value) => (key === 'blockId' ? undefined : value));
            const pick = (note: ReturnType<typeof open>) => {
              const ends = [note.start('x') + first, note.start('z') + second] as const;
              note.range(...(backwards ? ([ends[1], ends[0]] as const) : ends));
            };
            const still = open(whole);
            pick(still);
            still.type('Q');
            const want = holding(still);

            const note = open(whole);
            pick(note);
            const start = note.doc();
            const slice = shared.state.selection.content().toJSON();
            note.press(direction);
            expect(note.doc().toJSON()).not.toEqual(start.toJSON());
            expect(shared.state.selection.content().toJSON()).toEqual(slice);
            note.type('Q');
            expect(holding(note)).toBe(want);
          }
        }
      });
    }
  }

  test('several blocks with no text selected still move together', () => {
    const note = open([words('a', 'aaa'), divider('one'), divider('two'), words('b', 'bbb'), empty('end')]);
    // From the end of "aaa" to the start of "bbb": the two dividers.
    note.range(note.end('a'), note.start('b'));
    const start = note.doc();
    note.press(DOWN);
    const moved = note.doc();
    expect(moved.content.content.map((node) => node.attrs.blockId)).toEqual(['a', 'b', 'one', 'two', 'end']);
    note.undo();
    expect(note.doc().toJSON()).toEqual(start.toJSON());
    note.redo();
    expect(note.doc().toJSON()).toEqual(moved.toJSON());
  });
});
