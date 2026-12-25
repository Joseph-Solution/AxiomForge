// Find in this note (src/editor/findExt.ts): which text matches, where the next match is, and that it never edits.

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { history, undo, undoDepth } from '@tiptap/pm/history';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { createEditorExtensions } from '../src/editor/extensions';
import { CURRENT_CLASS, FindInNote, endFind, find, findKey, findMatches, findState, goToMatch, isFindKey, selectedText } from '../src/editor/findExt';
import { foldKey, foldPlugin, isFolded } from '../src/editor/foldExt';

const schema = getSchema(createEditorExtensions());
type J = Record<string, unknown>;
const t = (text: string, ...marks: string[]): J => ({ type: 'text', text, marks: marks.map((type) => ({ type })) });
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content });
const h = (id: string, level: number, text: string): J => ({ type: 'heading', attrs: { blockId: id, level }, content: [t(text)] });
const chip = (relationId: string, alias: string | null = null): J => ({ type: 'relationLink', attrs: { relationId, targetId: 'n', targetBlockId: null, alias } });
const docOf = (...content: J[]) => schema.nodeFromJSON({ type: 'doc', content });
const labelled = (relationId: string, label: string, alias: string | null = null): [string, string] => [JSON.stringify([relationId, 'n', null, alias]), label];

const matchesIn = (blocks: J[], query: string, matchCase = false, labels: Array<[string, string]> = []) => {
  const doc = docOf(...blocks);
  return findMatches(doc, query, matchCase, new Map(labels)).map(({ from, to }) => doc.textBetween(from, to, '|', '⬡'));
};

describe('findMatches', () => {
  test('finds every match, whatever its case, unless case matters', () => {
    const blocks = [p('a', t('One one ONE')), p('b', t('none'))];
    expect(matchesIn(blocks, 'one')).toEqual(['One', 'one', 'ONE', 'one']);
    expect(matchesIn(blocks, 'one', true)).toEqual(['one', 'one']);
    expect(matchesIn(blocks, '')).toEqual([]);
    expect(matchesIn([p('a', t('aaaa'))], 'aa')).toEqual(['aa', 'aa']); // none overlap
    expect(matchesIn([p('a', t('a.c abc'))], 'a.c')).toEqual(['a.c']); // not a pattern
  });

  test('through bold and other marks, not from one block into the next', () => {
    expect(matchesIn([p('a', t('be'), t('gin', 'bold'), t('ning'))], 'beginning')).toEqual(['beginning']);
    expect(matchesIn([p('a', t('end')), p('b', t('start'))], 'endstart')).toEqual([]);
    expect(matchesIn([p('a', t('one'), { type: 'hardBreak' }, t('two'))], 'onetwo')).toEqual([]);
  });

  test('in lists, quotes, code and headings', () => {
    const item = { type: 'bulletList', attrs: { blockId: 'l' }, content: [{ type: 'listItem', attrs: { blockId: 'i' }, content: [p('ip', t('word 1'))] }] };
    const code = { type: 'codeBlock', attrs: { blockId: 'c' }, content: [t('word\n2')] };
    const quote = { type: 'blockquote', attrs: { blockId: 'q' }, content: [p('qp', t('word 3'))] };
    expect(matchesIn([item, code, quote, h('h', 1, 'word 4')], 'word')).toHaveLength(4);
  });

  test('letters whose other case is longer, or has two forms, and text past emoji keep their places', () => {
    expect(matchesIn([p('a', t('😀 STRASSE, Straße!'))], 'straße')).toEqual(['STRASSE', 'Straße']);
    expect(matchesIn([p('a', t('ΟΔΟΣ οδος οδοσ'))], 'οδος')).toHaveLength(3);
    expect(matchesIn([p('a', t('İstanbul x'))], 'x')).toEqual(['x']);
    expect(matchesIn([p('a', t('ß'))], 's')).toEqual(['ß']); // once
    expect(matchesIn([p('a', t('10\u00a0km'))], '10 km')).toEqual(['10\u00a0km']);
    expect(matchesIn([p('a', t('知识库 知识'))], '知识')).toEqual(['知识', '知识']);
  });

  test('a link is what it shows: a match in it, or that runs into it, takes all of it, once', () => {
    const blocks = [p('a', t('see '), chip('r1'), t(' and '), chip('r1', 'label'))];
    const labels = [labelled('r1', 'Alpha papa'), labelled('r1', 'label', 'label')];
    expect(matchesIn(blocks, 'pa', false, labels)).toEqual(['⬡']);
    expect(matchesIn(blocks, 'see alpha', false, labels)).toEqual(['see ⬡']);
    expect(matchesIn(blocks, 'papa and la', false, labels)).toEqual(['⬡ and ⬡']);
    expect(matchesIn(blocks, 'label', false, labels)).toEqual(['⬡']);
    expect(matchesIn(blocks, 'alpha')).toEqual([]); // its name isn't known yet
  });
});

/** Enough of a view for the commands: they scroll only to what is drawn. */
function open(...blocks: J[]) {
  const labels = new Map<string, string>();
  const [find] = FindInNote.config.addProseMirrorPlugins!.call({ storage: { labels } } as never);
  const view = {
    state: EditorState.create({ schema, doc: docOf(...blocks), plugins: [history(), foldPlugin(() => null), find] }),
    dispatch(tr: EditorState['tr']) {
      this.state = this.state.apply(tr);
    },
    dom: { querySelector: () => null },
    nodeDOM: () => null,
    focused: 0,
    focus() {
      this.focused++;
    },
  };
  (globalThis as { Element?: unknown }).Element ??= class {};
  const at = () => {
    const { matches, current } = findState(view.state);
    return [current + 1, matches.length];
  };
  return { view: view as typeof view & EditorView, at, labels };
}

describe('going to matches', () => {
  const lines = [p('a', t('x one')), p('b', t('x two')), p('c', t('x three'))];

  test('starts at the cursor, steps both ways and round the ends, and typing more stays where it was', () => {
    const { view, at } = open(...lines);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 8)));
    find(view, 'x', false);
    expect(at()).toEqual([2, 3]);
    find(view, 'x t', false);
    expect(at()).toEqual([1, 2]);
    find(view, 'x', false);
    goToMatch(view, 1);
    expect(at()).toEqual([3, 3]);
    goToMatch(view, 1);
    expect(at()).toEqual([1, 3]);
    goToMatch(view, -1);
    expect(at()).toEqual([3, 3]);
    find(view, 'x ', false); // typing more goes on from the match gone to
    expect(at()).toEqual([3, 3]);
    find(view, 'x thr', false);
    expect(at()).toEqual([1, 1]);
    find(view, 'nowhere', false);
    expect(at()).toEqual([0, 0]);
    goToMatch(view, 1); // nothing to go to
    find(view, 'X', true);
    expect(at()).toEqual([0, 0]);
  });

  test('follows the note as it changes, and stays at its match', () => {
    const { view, at } = open(...lines);
    find(view, 'x', false);
    goToMatch(view, 1);
    const before = findState(view.state).matches[1].from;
    view.dispatch(view.state.tr.insertText('x x ', 1));
    expect(at()).toEqual([4, 5]);
    expect(findState(view.state).matches[3].from).toBe(before + 4);
    view.dispatch(view.state.tr.delete(0, view.state.doc.content.size));
    expect(at()).toEqual([0, 0]);
  });

  test('a fold stays closed while typing, then opens, with the ones around it, when gone to', () => {
    const { view, at } = open(h('h1', 1, 'Top'), h('h2', 2, 'Inner'), p('a', t('needle')), h('end', 1, 'End needle'));
    for (const id of ['h2', 'h1']) view.dispatch(view.state.tr.setMeta(foldKey, { fold: id }));
    find(view, 'needle', false);
    expect([at(), isFolded(view.state, 'h1'), isFolded(view.state, 'h2')]).toEqual([[1, 2], true, true]);
    goToMatch(view, 1);
    expect([at(), isFolded(view.state, 'h1'), isFolded(view.state, 'h2')]).toEqual([[1, 2], false, false]);
    goToMatch(view, 1);
    expect(at()).toEqual([2, 2]);
  });

  test('the name of a link that is learnt, or changes, counts from then on', () => {
    const { view, at, labels } = open(p('a', chip('r1'), t(' one')), p('b', t('one')));
    find(view, 'one', false);
    goToMatch(view, 1);
    expect(at()).toEqual([2, 2]);
    labels.set(...labelled('r1', 'One more'));
    view.dispatch(view.state.tr.setMeta(findKey, { labels: true }));
    expect(at()).toEqual([3, 3]);
  });

  test('never an edit: the body and its undo stay as they were; closing leaves the cursor after the match', () => {
    const { view } = open(...lines);
    view.dispatch(view.state.tr.insertText('!', 1));
    const { doc } = view.state;
    find(view, 'two', false);
    goToMatch(view, 1);
    endFind(view);
    expect(view.state.doc).toBe(doc);
    expect(undoDepth(view.state)).toBe(1);
    const { $from, empty } = view.state.selection;
    expect([empty, $from.parent.textContent, $from.parentOffset]).toEqual([true, 'x two', 5]);
    expect(findState(view.state)).toMatchObject({ query: '', matches: [], current: -1 });
    expect(view.focused).toBe(1);
    undo(view.state, (tr) => view.dispatch(tr));
    expect(view.state.doc.textContent).toBe('x onex twox three');
  });

  test('closing without a match, or at one folded away, leaves the cursor and the fold alone', () => {
    const { view } = open(p('a', t('start')), h('h', 1, 'Top'), p('b', t('needle')));
    view.dispatch(view.state.tr.setMeta(foldKey, { fold: 'h' }).setSelection(TextSelection.create(view.state.doc, 3)));
    for (const query of ['nowhere', 'needle']) {
      find(view, query, false);
      endFind(view);
      expect([view.state.selection.from, isFolded(view.state, 'h')]).toEqual([3, true]);
    }
  });

  test('thousands of matches are counted, and only those near the current one drawn', () => {
    const { view, at } = open(p('a', t('a '.repeat(5000))));
    find(view, 'a', false);
    expect(findState(view.state).decorations.find().length).toBe(501);
    for (let i = 0; i < 3; i++) goToMatch(view, -1);
    expect(at()).toEqual([4998, 5000]);
    const drawn = findState(view.state).decorations.find();
    expect(drawn.length).toBe(503);
    const current = drawn.filter((d) => (d as unknown as { type: { attrs: { class: string } } }).type.attrs.class.includes(CURRENT_CLASS));
    expect(current.map((d) => d.from)).toEqual([1 + 4997 * 2]);
  });
});

test('what is selected is searched for when it is part of one block', () => {
  const { view } = open(p('a', t('one two'), chip('r')), p('b', t('three')));
  const select = (from: number, to: number) => selectedText(view.state.apply(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to))));
  expect(select(5, 8)).toBe('two');
  expect(select(5, 5)).toBe('');
  expect(select(5, 14)).toBe(''); // two blocks
  expect(selectedText(view.state.apply(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 8))))).toBe('');
});

test('Ctrl+F or ⌘F, on any layout, and nothing else', () => {
  const key = (change: object) => isFindKey({ key: 'f', code: 'KeyF', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...change });
  expect([key({}), key({ ctrlKey: false, metaKey: true }), key({ key: 'а' }), key({ key: 'F' })]).toEqual([true, true, true, true]);
  expect([key({ ctrlKey: false }), key({ altKey: true }), key({ shiftKey: true }), key({ key: 'u' }), key({ isComposing: true })]).toEqual([false, false, false, false, false]);
});
