// Several blocks as one (docs/architecture/editor.md#several-blocks): which blocks a selection covers, and
// what the menu, the drag and the keys do to them.

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { AllSelection, EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { history, redo, undo } from '@tiptap/pm/history';
import { dropPoint } from '@tiptap/pm/transform';
import { blockIdsIn, movedIds, putBlocks, takeBlocks } from '../src/core/blockMove';
import type { JSONNode } from '../src/core/tiptap';
import { BLOCK_KINDS, blockKindOf, findBlockById, turnInto, turnIntoOptions, type BlockKind } from '../src/editor/blockActions';
import { BLOCK_ID_ATTR, createBlockIdPlugin } from '../src/editor/blockIdExt';
import { takeBlocksOut } from '../src/editor/blockMove';
import { blocksBetween, countBlocks, idsOf, rangeOfIds, selectTo, type BlockRange } from '../src/editor/blockRange';
import { cursorAfter, deleteBlocks, dropBlocks, duplicateBlocks, selectionOf, turnBlocks, turnBlocksOptions } from '../src/editor/blockRangeActions';
import { BlocksSelection } from '../src/editor/blocksSelection';
import { createEditorExtensions } from '../src/editor/extensions';
import { blocksAt, blocksByIds, foldKey, foldPlugin, severalBlocks } from '../src/editor/foldExt';
import { moveBlock } from '../src/editor/outline';

const schema = getSchema(createEditorExtensions());
type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
/** A line whose text is its id, unless given. */
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content: content.length ? content : [t(id)] });
const empty = (id: string): J => ({ type: 'paragraph', attrs: { blockId: id } });
const h = (id: string, level = 1): J => ({ type: 'heading', attrs: { blockId: id, level }, content: [t(id)] });
const li = (id: string, ...rest: J[]): J => ({ type: 'listItem', attrs: { blockId: id }, content: [p(`${id}.p`, t(id)), ...rest] });
const ti = (id: string, checked = false): J => ({ type: 'taskItem', attrs: { blockId: id, checked }, content: [p(`${id}.p`, t(id))] });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const ol = (id: string, start: number, ...items: J[]): J => ({ type: 'orderedList', attrs: { blockId: id, start }, content: items });
const tl = (id: string, ...items: J[]): J => ({ type: 'taskList', attrs: { blockId: id }, content: items });
const quote = (id: string, ...content: J[]): J => ({ type: 'blockquote', attrs: { blockId: id }, content });
const hr = (id: string): J => ({ type: 'horizontalRule', attrs: { blockId: id } });
const chip: J = { type: 'relationLink', attrs: { relationId: 'r', targetId: 'n' } };

let made = 0;
const stateOf = (...content: J[]) =>
  EditorState.create({
    schema,
    doc: schema.nodeFromJSON({ type: 'doc', content }),
    plugins: [history(), createBlockIdPlugin(() => `new${++made}`), foldPlugin(() => null)],
  });
const posOf = (doc: PMNode, id: string) => {
  const hit = findBlockById(doc, id);
  if (!hit) throw new Error(`no block ${id}`);
  return hit.pos;
};
/** Where the text of a block's line starts and ends. */
const line = (doc: PMNode, id: string): [number, number] => {
  let pos = posOf(doc, id);
  if (!doc.nodeAt(pos)!.isTextblock) pos += 1;
  return [pos + 1, pos + 1 + doc.nodeAt(pos)!.content.size];
};
const select = (state: EditorState, from: number, to: number) => state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
/** Selected by the text: from the start of one line to the end of another. */
const textOver = (state: EditorState, a: string, b: string) => select(state, line(state.doc, a)[0], line(state.doc, b)[1]);
const folds = (state: EditorState) => foldKey.getState(state)!.folds;
const fold = (state: EditorState, id: string) => state.apply(state.tr.setMeta(foldKey, { fold: id }));
const covered = (state: EditorState) => {
  const range = severalBlocks(state);
  return range && idsOf(state.doc, range).join(' ');
};
const rangeOf = (state: EditorState, a: string, b: string): BlockRange =>
  blocksBetween(state.doc, posOf(state.doc, a), posOf(state.doc, b), folds(state))!;

/** The note as its texts, with a sign for each kind and lists in brackets. */
const read = (doc: PMNode) => {
  const signOf = (node: PMNode): string => {
    switch (node.type.name) {
      case 'heading': return `#${node.attrs.level} `;
      case 'codeBlock': return 'code ';
      case 'horizontalRule': return '---';
      case 'bulletList': return '-';
      case 'orderedList': return `${node.attrs.start}.`;
      case 'taskList': return '☐';
      case 'blockquote': return '>';
      default: return '';
    }
  };
  const one = (node: PMNode): string => {
    if (node.isTextblock) return signOf(node) + node.textContent;
    const inside = node.content.content.map(one);
    if (node.type.name === 'listItem' || node.type.name === 'taskItem') return inside.join(' ');
    return node.childCount ? `${signOf(node)}[${inside.join(', ')}]` : signOf(node);
  };
  return doc.content.content.map(one).join(' | ');
};
const ids = (doc: PMNode) => {
  const out: string[] = [];
  doc.descendants((node) => void (node.attrs[BLOCK_ID_ATTR] && out.push(node.attrs[BLOCK_ID_ATTR] as string)));
  return out;
};
/** Applies it as the editor does, and checks the note is still a valid one with an id for each block. */
const run = (state: EditorState, tr: Transaction | null) => {
  expect(tr).not.toBeNull();
  const next = state.apply(tr!);
  next.doc.check();
  expect(new Set(ids(next.doc)).size).toBe(ids(next.doc).length);
  return next;
};
const back = (state: EditorState, step = undo) => {
  let next = state;
  expect(step(state, (tr) => (next = state.apply(tr)))).toBe(true);
  return next;
};

describe('several blocks: what a selection covers', () => {
  const note = stateOf(p('a'), empty('e'), p('b'), ul('l', li('i', ul('n', li('i1'), li('i2'))), li('j'), li('k')), quote('q', p('qa'), p('qb')), hr('r'), h('z'));

  test('each line the selected text has something of, whole', () => {
    const [from] = line(note.doc, 'a');
    const [, to] = line(note.doc, 'b');
    expect(covered(select(note, from, to))).toBe('a e b');
    const wide = stateOf(p('a', t('some text')), p('b', t('some text')), p('c'));
    expect(covered(select(wide, 4, line(wide.doc, 'b')[0] + 2))).toBe('a b');
    expect(covered(select(wide, line(wide.doc, 'b')[0] + 2, 4))).toBe('a b'); // selected upwards
  });

  test('one block, a cursor, or a line only touched at its edge is not several', () => {
    const [aFrom, aTo] = line(note.doc, 'a');
    const [bFrom] = line(note.doc, 'b');
    expect(covered(select(note, aFrom, aTo))).toBeNull();
    expect(covered(select(note, aFrom, aFrom))).toBeNull();
    expect(covered(select(note, aTo, bFrom))).toBeNull(); // only the empty line between them
    expect(covered(note.apply(note.tr.setSelection(NodeSelection.create(note.doc, posOf(note.doc, 'l')))))).toBeNull();
    const pair = stateOf(p('a'), p('b'), p('c'));
    const [a, b, c] = ['a', 'b', 'c'].map((id) => line(pair.doc, id));
    expect(covered(select(pair, a[0], b[0]))).toBeNull(); // as a triple click leaves it
    expect(covered(select(pair, a[1], b[1]))).toBeNull();
    expect(covered(select(pair, a[1], b[0]))).toBeNull(); // only the break between them
    expect(covered(select(pair, a[0], c[0]))).toBe('a b');
  });

  test('items of one list, at the level that holds them all', () => {
    expect(covered(textOver(note, 'j', 'k'))).toBe('j k');
    expect(covered(textOver(note, 'i1', 'i2'))).toBe('i1 i2');
    expect(covered(textOver(note, 'i2', 'j'))).toBe('i j'); // a sub-item and the next item: its whole item
    expect(covered(textOver(note, 'i', 'i1'))).toBeNull(); // an item and its own sub-item are one block
  });

  test('a line and part of a list: the whole list, which only the note holds too', () => {
    expect(covered(textOver(note, 'b', 'i1'))).toBe('b l');
    expect(covered(textOver(note, 'k', 'qa'))).toBe('l q');
  });

  test('inside a quote nothing is several: the quote is one block', () => {
    expect(covered(textOver(note, 'qa', 'qb'))).toBeNull();
    const listed = stateOf(quote('q', ul('l', li('i'), li('j'))), p('a'));
    expect(covered(textOver(listed, 'i', 'j'))).toBeNull();
  });

  test('everything, and dividers', () => {
    expect(covered(note.apply(note.tr.setSelection(new AllSelection(note.doc))))).toBe('a e b l q r z');
    expect(covered(textOver(note, 'qa', 'z'))).toBe('q r z');
  });

  test('a folded heading brings its section, at either end', () => {
    const state = fold(fold(stateOf(p('a'), h('h'), p('x'), p('y'), h('g'), p('w')), 'h'), 'g');
    expect(covered(textOver(state, 'a', 'h'))).toBe('a h x y');
    expect(covered(textOver(state, 'h', 'g'))).toBe('h x y g w');
    expect(covered(select(state, ...line(state.doc, 'h')))).toBeNull();
  });

  test('blocks are counted as a reader sees them', () => {
    expect(countBlocks(note.doc, rangeOf(note, 'a', 'b'))).toBe(3);
    expect(countBlocks(note.doc, rangeOf(note, 'b', 'l'))).toBe(6); // the line, 3 items and 2 sub-items
    expect(countBlocks(note.doc, rangeOf(note, 'j', 'k'))).toBe(2);
    expect(countBlocks(note.doc, rangeOf(note, 'l', 'z'))).toBe(8);
  });
});

describe('several blocks: Shift+click on ⋮⋮', () => {
  const start = stateOf(p('a'), p('b'), ul('l', li('i', ul('n', li('i1'))), li('j')), p('c'));
  const click = (state: EditorState, id: string) => state.apply(state.tr.setSelection(NodeSelection.create(state.doc, posOf(state.doc, id))));
  const shift = (state: EditorState, id: string) => state.apply(state.tr.setSelection(selectTo(state, posOf(state.doc, id), folds(state))!));
  const only = (state: EditorState) => (state.selection as NodeSelection).node.attrs[BLOCK_ID_ATTR];

  test('from the clicked block to this one, again from the same block, either way', () => {
    let state = shift(click(start, 'b'), 'c');
    expect(covered(state)).toBe('b l c');
    state = shift(state, 'a');
    expect(covered(state)).toBe('a b');
    state = shift(state, 'c');
    expect(covered(state)).toBe('b l c');
    state = shift(state, 'b'); // back to one
    expect(state.selection).toBeInstanceOf(NodeSelection);
    expect(only(state)).toBe('b');
  });

  test('from the line the cursor is in; items of one list; an item and its sub-item are one', () => {
    const cursor = select(start, line(start.doc, 'a')[1], line(start.doc, 'a')[1]);
    expect(covered(shift(cursor, 'b'))).toBe('a b');
    expect(covered(shift(click(start, 'i'), 'j'))).toBe('i j');
    expect(only(shift(click(start, 'i'), 'i1'))).toBe('i');
  });
});

describe('several blocks: the selection of whole blocks', () => {
  const start = stateOf(p('a'), p('b'), p('c'), p('d'));
  const pick = (state: EditorState, a: string, b: string) => state.apply(state.tr.setSelection(selectionOf(state.doc, rangeOf(state, a, b))));

  test('follows edits around it, and gives way to a cursor when its blocks go', () => {
    const state = pick(start, 'b', 'c');
    expect(covered(state.apply(state.tr.insertText('longer', 1)))).toBe('b c');
    expect(covered(state.apply(state.tr.insert(state.selection.from, schema.nodes.paragraph.create())))).toBe('b c');
    const gone = state.apply(state.tr.delete(state.selection.from, state.selection.to));
    expect(gone.selection).toBeInstanceOf(TextSelection);
  });

  test('comes back with undo, and can be copied and typed over like any selection', () => {
    let state = pick(start, 'b', 'c');
    expect(state.selection.content().content.childCount).toBe(2);
    state = state.apply(state.tr.deleteSelection());
    expect(read(state.doc)).toBe('a | d');
    state = back(state);
    expect(covered(state)).toBe('b c');
    expect(read(run(state, state.tr.insertText('x')).doc)).toBe('a | x | d');

    const list = stateOf(ul('l', li('i'), li('j'), li('k')));
    const items = pick(list, 'i', 'j');
    expect(items.selection.content().content.firstChild!.type.name).toBe('bulletList');
    expect(read(run(items, items.tr.insertText('x')).doc)).toBe('-[x, k]');
  });

  test('Enter puts the cursor at the end of their text, and changes nothing', () => {
    const nested = stateOf(ul('l', li('i', ul('n', li('i1'), li('i2'), li('i3'))), li('j')), p('a'), hr('r'), hr('s'));
    for (const [a, b, at] of [['i1', 'i2', 'i2'], ['i', 'j', 'j'], ['l', 'a', 'a'], ['a', 's', 'a']]) {
      const state = run(nested, cursorAfter(nested, rangeOf(nested, a, b)));
      expect(state.doc.eq(nested.doc)).toBe(true);
      expect(state.selection.empty && state.selection.from).toBe(line(nested.doc, at)[1]);
    }
    const bare = stateOf(hr('r'), hr('s'));
    expect(cursorAfter(bare, rangeOf(bare, 'r', 's')).docChanged).toBe(false);
  });

  test('never spans two levels, nor nothing', () => {
    const { doc } = stateOf(p('a'), ul('l', li('i')));
    expect(BlocksSelection.between(doc, 0, posOf(doc, 'i'))).toBeNull();
    expect(BlocksSelection.between(doc, 0, 0)).toBeNull();
    expect(BlocksSelection.between(doc, 1, 2)).toBeNull(); // inside a line
    expect(BlocksSelection.between(doc, -1, 999)).toBeNull();
  });
});

describe('several blocks: found again by their ids', () => {
  const state = stateOf(p('a'), p('b'), p('c'), ul('l', li('i'), li('j')), quote('q', p('qa'), p('qb')));

  test('only when all are there, in order, with nothing between', () => {
    const found = (...names: string[]) => {
      const range = rangeOfIds(state.doc, names, []);
      return range && idsOf(state.doc, range).join(' ');
    };
    expect(found('a', 'b', 'c')).toBe('a b c');
    expect(found('i', 'j')).toBe('i j');
    const wrong = [['a', 'c'], ['b', 'a'], ['a', 'gone'], ['gone', 'a'], ['l', 'i'], ['j', 'q'], ['qa', 'qb'], ['', 'a'], []];
    for (const names of wrong) expect(found(...names)).toBeNull();
  });

  test('a section is found open or folded', () => {
    const open = stateOf(p('a'), h('h'), p('x'));
    const names = ['a', 'h', 'x'];
    expect(blocksByIds(open, names)!.several!.units).toHaveLength(3);
    expect(blocksByIds(fold(open, 'h'), names)!.several!.units).toHaveLength(2);
  });

  test('⋮⋮ acts on all when its block is one of them, else on that one', () => {
    const picked = textOver(state, 'b', 'i');
    expect(blocksAt(picked, posOf(state.doc, 'b')).several).not.toBeNull();
    expect(blocksAt(picked, posOf(state.doc, 'j')).several).not.toBeNull(); // in the list they take whole
    expect(blocksAt(picked, posOf(state.doc, 'a'))).toEqual({ pos: 0, range: null, several: null });
    expect(blocksAt(picked, posOf(state.doc, 'q')).several).toBeNull();
  });
});

describe('several blocks: dropped, moved, duplicated, deleted', () => {
  const drop = (state: EditorState, a: string, b: string, at: number) => dropBlocks(state, rangeOf(state, a, b), at);

  test('a drop keeps their order and ids, and leaves them selected', () => {
    const start = stateOf(p('a'), p('b'), p('c'), p('d'));
    const down = run(start, drop(start, 'a', 'b', start.doc.content.size));
    expect(read(down.doc)).toBe('c | d | a | b');
    expect(covered(down)).toBe('a b');
    expect(ids(down.doc).sort()).toEqual(['a', 'b', 'c', 'd']);
    const up = run(start, drop(start, 'c', 'd', posOf(start.doc, 'b')));
    expect(read(up.doc)).toBe('a | c | d | b');
    expect(read(back(up).doc)).toBe('a | b | c | d');
  });

  test('onto themselves does nothing', () => {
    const start = stateOf(p('a'), p('b'), p('c'), ol('l', 3, li('i'), li('j')), p('d'));
    for (const id of ['a', 'b', 'c']) expect(drop(start, 'a', 'b', posOf(start.doc, id))).toBeNull();
    for (const id of ['l', 'j', 'd']) expect(drop(start, 'i', 'j', posOf(start.doc, id))).toBeNull(); // all of a list, beside it
  });

  test('items dropped outside a list keep a list of their kind: their own when all of it goes', () => {
    const start = stateOf(p('a'), p('b'), ol('l', 4, li('i'), li('j'), li('k')));
    const some = run(start, drop(start, 'j', 'k', posOf(start.doc, 'b')));
    expect(read(some.doc)).toBe('a | 1.[j, k] | b | 4.[i]');
    expect(covered(some)).toBe('j k');
    const all = run(start, drop(start, 'i', 'k', posOf(start.doc, 'b')));
    expect(read(all.doc)).toBe('a | 4.[i, j, k] | b');
    expect(findBlockById(all.doc, 'l')).not.toBeNull();
  });

  test('items dropped into another list join it, and lines into an item go in it', () => {
    const start = stateOf(ul('l', li('i'), li('j')), p('x'), ul('m', li('o'), li('q')));
    const joined = run(start, drop(start, 'i', 'j', posOf(start.doc, 'q')));
    expect(read(joined.doc)).toBe('x | -[o, i, j, q]');
    const lines = stateOf(p('a'), p('b'), ul('m', li('o')));
    const item = posOf(lines.doc, 'o');
    const into = item + lines.doc.nodeAt(item)!.nodeSize - 1;
    expect(read(run(lines, drop(lines, 'a', 'b', into)).doc)).toBe('-[o a b]');
  });

  test('a nested list moves out, and its item stays', () => {
    const start = stateOf(ul('l', li('i', ul('n', li('i1'), li('i2')))), p('a'));
    expect(read(run(start, drop(start, 'i1', 'i2', start.doc.content.size)).doc)).toBe('-[i] | a | -[i1, i2]');
  });

  test('Alt+Shift+↑/↓ moves them past one neighbour at a time, and stops at the ends', () => {
    let state = textOver(stateOf(p('a'), p('b'), p('c'), ul('l', li('i'), li('j'), li('k'))), 'a', 'b');
    const key = (direction: -1 | 1) => moveBlock(state, direction, folds(state), severalBlocks(state));
    expect(key(-1)).toBeNull();
    state = run(state, key(1));
    expect(read(state.doc)).toBe('c | a | b | -[i, j, k]');
    expect(covered(state)).toBe('a b');
    state = run(state, key(1));
    expect(read(state.doc)).toBe('c | -[i, j, k] | a | b');
    expect(key(1)).toBeNull();
    state = textOver(state, 'j', 'k');
    expect(key(1)).toBeNull();
    state = run(state, key(-1));
    expect(read(state.doc)).toBe('c | -[j, k, i] | a | b');
    state = back(state); // each press is an undo step of its own
    expect(read(state.doc)).toBe('c | -[i, j, k] | a | b');
  });

  test('a folded heading among them takes its section, and passes a whole section of its level', () => {
    let state = fold(stateOf(p('a'), h('h'), p('x'), h('g'), p('w')), 'h');
    state = textOver(state, 'a', 'h');
    state = run(state, moveBlock(state, 1, folds(state), severalBlocks(state)));
    expect(read(state.doc)).toBe('#1 g | w | a | #1 h | x');
    expect(foldKey.getState(state)!.folded.has('h')).toBe(true);
    const up = fold(stateOf(h('g'), p('w'), h('h'), p('x'), h('k'), p('y')), 'h');
    const both = textOver(up, 'h', 'k');
    expect(read(run(both, moveBlock(both, -1, folds(both), severalBlocks(both))).doc)).toBe('#1 h | x | #1 k | #1 g | w | y');
  });

  test('a duplicate goes right after them with new ids, selected; one undo takes it back', () => {
    const start = stateOf(p('a'), ul('l', li('i'), li('j')), p('b'));
    const copy = run(start, duplicateBlocks(start, rangeOf(start, 'a', 'l')));
    expect(read(copy.doc)).toBe('a | -[i, j] | a | -[i, j] | b');
    expect(severalBlocks(copy)!.from).toBe(posOf(start.doc, 'b'));
    expect(ids(duplicateBlocks(start, rangeOf(start, 'a', 'l')).doc)).toEqual(ids(start.doc)); // the copies come with none
    for (const id of ['a', 'l', 'i', 'j']) expect(posOf(copy.doc, id)).toBe(posOf(start.doc, id)); // the originals keep theirs
    expect(back(copy).doc.eq(start.doc)).toBe(true);
    expect(read(run(start, duplicateBlocks(start, rangeOf(start, 'i', 'j'))).doc)).toBe('a | -[i, j, i, j] | b');
  });

  test('delete removes all, hidden ones too, and a list left empty; one undo each, even right after another', () => {
    const start = fold(stateOf(p('a'), h('h'), p('x'), h('g'), ul('l', li('i'), li('j')), p('b')), 'h');
    let state = run(start, deleteBlocks(start, rangeOf(start, 'a', 'h')));
    expect(read(state.doc)).toBe('#1 g | -[i, j] | b');
    state = run(state, deleteBlocks(state, rangeOf(state, 'i', 'j')));
    expect(read(state.doc)).toBe('#1 g | b');
    state = back(state);
    expect(read(state.doc)).toBe('#1 g | -[i, j] | b');
    expect(back(state).doc.eq(start.doc)).toBe(true);
    expect(read(run(start, deleteBlocks(start, rangeOf(start, 'a', 'b'))).doc)).toBe('');
  });
});

describe('several blocks: turn into', () => {
  const turn = (state: EditorState, a: string, b: string, kind: BlockKind) => run(state, turnBlocks(state, rangeOf(state, a, b), kind));

  test('lines become one list, and a list lines, with their ids', () => {
    const start = stateOf(p('a'), h('b'), p('c'), p('d'));
    const list = turn(start, 'a', 'c', 'numbered');
    expect(read(list.doc)).toBe('1.[a, b, c] | d');
    expect(covered(list)).toBe('a b c');
    expect(list.doc.nodeAt(posOf(list.doc, 'a'))!.type.name).toBe('listItem');
    const lines = turn(list, 'a', 'c', 'text');
    expect(read(lines.doc)).toBe('a | b | c | d');
    expect(covered(lines)).toBe('a b c');
    expect(read(back(lines).doc)).toBe('1.[a, b, c] | d');
    expect(back(back(lines)).doc.eq(start.doc)).toBe(true);
  });

  test('items in the middle of a list: one list of the new kind, and the rest counts on', () => {
    const start = stateOf(ol('l', 1, li('i'), li('j'), li('k'), li('m')));
    expect(read(turn(start, 'j', 'k', 'bullet').doc)).toBe('1.[i] | -[j, k] | 4.[m]');
    expect(read(turn(start, 'i', 'm', 'todo').doc)).toBe('☐[i, j, k, m]');
  });

  test('a mix: lists among the blocks become one, the lists around them stay apart', () => {
    const start = stateOf(ul('before', li('o')), p('a'), ul('l', li('i', ul('n', li('i1'))), li('j')), hr('r'), p('b'), ul('after', li('q')));
    expect(read(turn(start, 'a', 'b', 'bullet').doc)).toBe('-[o] | -[a, i -[i1], j] | --- | -[b] | -[q]');
    expect(read(turn(start, 'a', 'b', 'h2').doc)).toBe('-[o] | #2 a | #2 i | -[i1] | #2 j | --- | #2 b | -[q]');
  });

  test('what is hidden under a folded heading stays as it is', () => {
    const start = fold(stateOf(p('a'), h('h'), p('x'), h('g')), 'h');
    expect(read(turn(start, 'a', 'h', 'h2').doc)).toBe('#2 a | #2 h | x | #1 g');
    const list = fold(stateOf(h('h'), ul('l', li('i')), h('g'), p('b')), 'h');
    const turned = turn(list, 'h', 'g', 'bullet');
    expect(read(turned.doc)).toBe('-[h] | -[i] | -[g] | b'); // the hidden list keeps its place, its items and its id
    expect(posOf(turned.doc, 'i')).toBe(posOf(turned.doc, 'l') + 1);
  });

  test('the choices: ticked when all are it, off when one of them can’t', () => {
    const start = stateOf(p('a'), p('b', t('see '), chip), p('c'), quote('q', p('qa'), p('qb')), hr('r'), hr('s'));
    const options = (a: string, b: string) => Object.fromEntries(turnBlocksOptions(start.doc, rangeOf(start, a, b)).map((o) => [o.kind, o]));
    expect(options('a', 'b').text).toMatchObject({ current: true, disabled: 'Already this kind' });
    expect(options('a', 'b').code.disabled).toBe('Code can’t hold links');
    expect(options('a', 'b').h1.disabled).toBeUndefined();
    expect(options('c', 'q').text.current).toBe(false);
    expect(options('c', 'q').text.disabled).toBeUndefined();
    expect(options('c', 'q').h1.disabled).toBe('A quote of several blocks can only become text');
    expect(options('r', 's')).toEqual({});
    expect(turnBlocks(start, rangeOf(start, 'a', 'b'), 'code')).toBeNull();
    expect(turnBlocks(start, rangeOf(start, 'a', 'b'), 'text')).toBeNull();
    expect(turnBlocks(start, rangeOf(start, 'r', 's'), 'h1')).toBeNull();
  });
});

const randomly = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
/** A random note; every block's text is its own id, so a lost, copied or swapped one shows. */
function randomNote(pick: (count: number) => number): J[] {
  let n = 0;
  const many = <T,>(count: number, make: () => T): T[] => Array.from({ length: count }, make);
  const item = (depth: number): J => li(`i${n++}`, ...(depth < 2 && pick(3) === 0 ? [list(depth + 1)] : []));
  const list = (depth: number): J => {
    const size = 1 + pick(4);
    const id = `l${n++}`;
    if (pick(4) === 0) return tl(id, ...many(size, () => ti(`i${n++}`, pick(2) === 0)));
    const items = many(size, () => item(depth));
    return pick(2) ? ul(id, ...items) : ol(id, 1 + pick(3), ...items);
  };
  return many(2 + pick(6), () => {
    const kind = pick(7);
    if (kind === 0) return h(`h${n++}`, 1 + pick(3));
    if (kind === 1 || kind === 2) return list(0);
    if (kind === 3) return quote(`q${n++}`, ...many(1 + pick(2), () => p(`p${n++}`)));
    return kind === 4 ? hr(`r${n++}`) : p(`p${n++}`);
  });
}
/** The text of each line, in order. */
const texts = (doc: PMNode) => {
  const out: string[] = [];
  doc.descendants((node) => void (node.isTextblock && node.childCount && out.push(node.textContent)));
  return out;
};

describe('several blocks: a long note', () => {
  test('2,000 lines, or all items of a list of 2,000, turn in a moment', () => {
    const many = <T,>(make: (id: string) => T) => Array.from({ length: 2000 }, (_, i) => make(`b${i}`));
    for (const start of [stateOf(...many((id) => p(id))), stateOf(ul('l', ...many((id) => li(id))))]) {
      for (const kind of ['numbered', 'h1'] as const) {
        const began = performance.now();
        turnBlocks(start, rangeOf(start, 'b0', 'b1999'), kind);
        expect(performance.now() - began).toBeLessThan(1500); // 0.1 s here; 6 s when each rebuilt the whole list
      }
    }
  });
});

describe('several blocks: any note, any selection', () => {
  test('nothing is lost, copied or put out of order, ids stay, and one undo and redo bring back each side', () => {
    let tried = 0;
    const done: Record<string, number> = {};
    for (let seed = 1; seed <= 1500; seed++) {
      const random = randomly(seed);
      const pick = (count: number) => Math.floor(random() * count);
      let start = stateOf(...randomNote(pick));
      start.doc.forEach((node) => void (node.type.name === 'heading' && pick(2) && (start = fold(start, node.attrs[BLOCK_ID_ATTR] as string))));
      const size = start.doc.content.size;
      const ends = [pick(size), pick(size)].map((pos) => start.doc.resolve(pos));
      start = start.apply(start.tr.setSelection(TextSelection.between(ends[0], ends[1])));
      const range = severalBlocks(start);
      if (!range) continue;
      tried++;
      const own = texts(start.doc.cut(range.from, range.to));
      const rest = texts(start.doc).filter((text) => !own.includes(text));
      const all = ids(start.doc).sort();
      const where = `seed ${seed}: ${read(start.doc)} [${idsOf(start.doc, range).join(' ')}]`;
      const check = (what: string, tr: Transaction | null, after: (state: EditorState) => void) => {
        if (!tr) return;
        done[what] = (done[what] ?? 0) + 1;
        try {
          const state = run(start, tr);
          after(state);
          const undone = back(state);
          expect(undone.doc.eq(start.doc)).toBe(true);
          expect(read(back(undone, redo).doc)).toBe(read(state.doc));
        } catch (error) {
          throw new Error(`${what}, ${where}\n${error}`);
        }
      };
      const together = (state: EditorState) => {
        const now = texts(state.doc);
        const at = now.indexOf(own[0]);
        if (own.length) expect(now.slice(at, at + own.length)).toEqual(own);
        expect(now.filter((text) => !own.includes(text))).toEqual(rest);
      };

      const point = dropPoint(start.doc, pick(size), start.doc.slice(range.from, range.to));
      if (point !== null) {
        check('drop', dropBlocks(start, range, point), (state) => {
          together(state);
          for (const id of all) if (!id.startsWith('l')) posOf(state.doc, id); // a list whose items all left may go
        });
      }
      for (const direction of [-1, 1] as const) {
        check('move', moveBlock(start, direction, folds(start), range), (state) => {
          together(state);
          expect(ids(state.doc).sort()).toEqual(all);
        });
      }
      check('duplicate', duplicateBlocks(start, range), (state) => {
        expect(texts(state.doc)).toHaveLength(own.length * 2 + rest.length);
        for (const id of all) posOf(state.doc, id);
        expect(read(state.doc.cut(range.to, range.to * 2 - range.from))).toBe(read(start.doc.cut(range.from, range.to)));
      });
      check('delete', deleteBlocks(start, range), (state) => expect(texts(state.doc)).toEqual(rest));

      const { kind } = BLOCK_KINDS[pick(BLOCK_KINDS.length)];
      const turned = range.units.flatMap(({ from }) => {
        const node = start.doc.nodeAt(from)!;
        return (node.type.name.endsWith('List') ? node.content.content : [node]).map((block) => block.attrs[BLOCK_ID_ATTR] as string);
      });
      check('turn', turnBlocks(start, range, kind), (state) => {
        expect(texts(state.doc)).toEqual(texts(start.doc));
        // Each is what it would be turned alone: the kind, under the same id.
        for (const id of turned) {
          if (turnIntoOptions(start.doc, posOf(start.doc, id)).length === 0) continue;
          const alone = turnInto(start, posOf(start.doc, id), kind)?.doc ?? start.doc;
          const [now, then] = [findBlockById(state.doc, id), findBlockById(alone, id)];
          expect([id, now && blockKindOf(state.doc, now.pos)]).toEqual([id, then && blockKindOf(alone, then.pos)]);
        }
      });

      // To another note and back: the text is all there again, in the same order.
      const { tr, blocks } = takeBlocksOut(start, range.from, range, 'A', 'B')!;
      expect(blocks.flatMap((block) => texts(schema.nodeFromJSON({ type: 'doc', content: [block] })))).toEqual(own);
      const moved = takeBlocks(JSON.stringify({ type: 'doc', content: [p('other'), ...(blocks as J[])] }), movedIds(blocks))!;
      const { place } = takeBlocks(JSON.stringify(start.doc.toJSON()), idsOf(start.doc, range))!;
      const again = putBlocks(JSON.stringify(tr.doc.toJSON()), moved.blocks, place);
      if (texts(schema.nodeFromJSON(JSON.parse(again!) as JSONNode)).join() !== texts(start.doc).join()) throw new Error(`moved and back, ${where}`);
      expect(blockIdsIn([JSON.parse(again!) as JSONNode])).toEqual(new Set(ids(start.doc)));
    }
    expect(tried).toBeGreaterThan(600);
    for (const what of ['drop', 'move', 'duplicate', 'delete', 'turn']) expect(done[what] ?? 0).toBeGreaterThan(200);
  });
});
