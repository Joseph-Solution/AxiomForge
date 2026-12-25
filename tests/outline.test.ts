import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { history, undo } from '@tiptap/pm/history';
import { BLOCK_ID_ATTR } from '../src/editor/blockIdExt';
import { findBlockById } from '../src/editor/blockActions';
import { createEditorExtensions } from '../src/editor/extensions';
import { foldKey, foldPlugin } from '../src/editor/foldExt';
import { activeFolds, enterAfterFold, foldAt, foldAtLineEnd, foldsEntered, foldsTakingIn, lineEndOf, selectionOutOfFold, moveBlock, outsideFolds, type Fold } from '../src/editor/outline';
import { extractChips } from '../src/core/tiptap';

const schema = getSchema(createEditorExtensions());
type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content });
const h = (id: string, level: number, text: string): J => ({ type: 'heading', attrs: { blockId: id, level }, content: [t(text)] });
const li = (id: string, ...content: J[]): J => ({ type: 'listItem', attrs: { blockId: id }, content });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const chip = (relationId: string, targetId: string): J => ({ type: 'relationLink', attrs: { relationId, targetId } });

const docOf = (...content: J[]) => schema.nodeFromJSON({ type: 'doc', content });
const stateOf = (...content: J[]) => EditorState.create({ schema, doc: docOf(...content), plugins: [history()] });
const posOf = (doc: PMNode, id: string) => {
  const hit = findBlockById(doc, id);
  expect(hit).not.toBeNull();
  return hit!.pos;
};
/** The cursor at the end of the block's first line. */
const cursorIn = (state: EditorState, id: string, offset?: number) => {
  const pos = posOf(state.doc, id);
  const node = state.doc.nodeAt(pos)!;
  const line = node.isTextblock ? pos : pos + 1;
  const lineNode = state.doc.nodeAt(line)!;
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, line + 1 + (offset ?? lineNode.content.size))));
};
const ids = (doc: PMNode) => {
  const out: string[] = [];
  doc.descendants((n) => void (n.isTextblock || ['listItem', 'taskItem'].includes(n.type.name) ? out.push(n.attrs[BLOCK_ID_ATTR] as string) : 0));
  return out;
};
const topIds = (doc: PMNode) => doc.content.content.map((n) => n.attrs[BLOCK_ID_ATTR] as string);
const foldsOf = (doc: PMNode, ...folded: string[]) => activeFolds(doc, new Set(folded));
const move = (state: EditorState, dir: -1 | 1, folds: Fold[] = []) => {
  const tr = moveBlock(state, dir, folds);
  return tr ? state.apply(tr) : null;
};

describe('outline: what a fold hides', () => {
  const doc = docOf(
    h('h1', 1, 'One'),
    p('a', t('a')),
    h('h2', 2, 'One.one'),
    p('b', t('b')),
    ul('l', li('i', p('ip', t('item')), ul('l2', li('j', p('jp', t('sub'))))), li('k', p('kp', t('leaf')))),
    h('h3', 1, 'Two'),
    p('c', t('c')),
    h('h4', 2, 'Empty'),
  );

  test('a heading hides what follows, up to the next heading of its level or higher; deeper headings go with it', () => {
    const one = foldAt(doc, posOf(doc, 'h1'))!;
    expect(one.hidden.map((r) => doc.nodeAt(r.from)!.attrs[BLOCK_ID_ATTR])).toEqual(['a', 'h2', 'b', 'l']);
    const sub = foldAt(doc, posOf(doc, 'h2'))!;
    expect(sub.hidden.map((r) => doc.nodeAt(r.from)!.attrs[BLOCK_ID_ATTR])).toEqual(['b', 'l']);
    expect(foldAt(doc, posOf(doc, 'h4'))).toBeNull(); // nothing after it
  });

  test('a list item hides its sub-items; one without them, or a paragraph, has nothing to fold', () => {
    const item = foldAt(doc, posOf(doc, 'i'))!;
    expect(item.hidden.map((r) => doc.nodeAt(r.from)!.attrs[BLOCK_ID_ATTR])).toEqual(['l2']);
    expect(foldAt(doc, posOf(doc, 'k'))).toBeNull();
    expect(foldAt(doc, posOf(doc, 'a'))).toBeNull();
  });

  test('a heading inside a list item is not a section', () => {
    const nested = docOf(ul('l', li('i', p('ip', t('x')), h('hh', 2, 'inner'), p('after', t('y')))));
    expect(foldAt(nested, posOf(nested, 'hh'))).toBeNull();
  });

  test('only folds that still hide something are in force; a block that is gone is no fold', () => {
    expect(foldsOf(doc, 'h1', 'k', 'gone').map((f) => f.node.attrs[BLOCK_ID_ATTR])).toEqual(['h1']);
  });

  test('a drop point inside a fold goes after it; the edges stay where they are', () => {
    const folds = foldsOf(doc, 'h2', 'h3');
    const section = folds[0];
    expect(outsideFolds(section.from, folds)).toBe(section.to);
    expect(outsideFolds(section.to - 1, folds)).toBe(section.to);
    expect(outsideFolds(section.pos, folds)).toBe(section.pos);
    expect(outsideFolds(section.to, folds)).toBe(section.to);
  });
});

describe('outline: the cursor never edits hidden text', () => {
  test('a selection with an end in a fold opens it; one that only spans it (Ctrl+A) does not', () => {
    let state = stateOf(h('h', 1, 'Head'), p('a', t('hidden')), p('b', t('hidden too')), h('n', 1, 'Next'));
    const folds = foldsOf(state.doc, 'h');
    state = cursorIn(state, 'b', 2);
    expect(foldsEntered(state, folds)).toHaveLength(1);
    state = cursorIn(state, 'h');
    expect(foldsEntered(state, folds)).toHaveLength(0);
    const all = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.content.size - 1)));
    expect(foldsEntered(all, folds)).toHaveLength(0);
  });

  test('folding the block the cursor is under puts the cursor at the end of its line; elsewhere it stays', () => {
    const state = stateOf(h('h', 1, 'Head'), p('a', t('hidden')), h('n', 1, 'Next'));
    const [fold] = foldsOf(state.doc, 'h');
    const out = selectionOutOfFold(cursorIn(state, 'a', 2), fold)!;
    expect(out.from).toBe(lineEndOf(fold));
    expect(out.$from.parent.attrs[BLOCK_ID_ATTR]).toBe('h');
    expect(selectionOutOfFold(cursorIn(state, 'n'), fold)).toBeNull();
    expect(selectionOutOfFold(cursorIn(state, 'h', 1), fold)).toBeNull();
  });

  test('the plugin: folding is no undo step; the cursor going in opens the fold; folds are kept per note for the session', () => {
    const plugin = foldPlugin(() => 'note-1');
    let state = EditorState.create({ schema, doc: docOf(h('h', 1, 'Head'), p('a', t('hidden')), h('n', 1, 'Next')), plugins: [history(), plugin] });
    const apply = (tr: Transaction) => {
      state = state.apply(tr);
      // As the editor view does after each change: the plugin's view keeps the note's folds.
      (plugin.spec.view!({ state } as never).update as (view: unknown, prev: EditorState) => void)({ state }, state);
    };
    apply(state.tr.setMeta(foldKey, { fold: 'h' }).setMeta('addToHistory', false));
    expect(foldKey.getState(state)!.folds).toHaveLength(1);
    expect(foldKey.getState(state)!.decorations.find().length).toBe(3); // the line, the hidden block, the "…"
    expect(undo(state)).toBe(false);

    // Another editor on the same note, later in the session, starts with the fold.
    const again = EditorState.create({ schema, doc: state.doc, plugins: [foldPlugin(() => 'note-1')] });
    expect(foldKey.getState(again)!.folded.has('h')).toBe(true);
    const other = EditorState.create({ schema, doc: state.doc, plugins: [foldPlugin(() => 'note-2')] });
    expect(foldKey.getState(other)!.folded.size).toBe(0);

    apply(state.tr.setSelection(TextSelection.create(state.doc, posOf(state.doc, 'a') + 2)));
    expect(foldKey.getState(state)!.folded.has('h')).toBe(false);
    expect(foldKey.getState(state)!.decorations.find().length).toBe(0);
  });
});

describe('outline: an edit never hides a block that was visible', () => {
  /** An editor state with the fold plugin, the given blocks folded, and the cursor in `at`. */
  const withFolds = (blocks: J[], folded: string[], at: string) => {
    let state = EditorState.create({ schema, doc: docOf(...blocks), plugins: [history(), foldPlugin(() => null)] });
    for (const id of folded) state = state.apply(state.tr.setMeta(foldKey, { fold: id }));
    return cursorIn(state, at);
  };
  const folded = (state: EditorState) => [...foldKey.getState(state)!.folded];
  const run = (state: EditorState, tr: Transaction | null) => {
    expect(tr).not.toBeNull();
    return state.apply(tr!);
  };

  test('a heading moved up past a folded section leaves its text under it: the fold opens', () => {
    let state = withFolds([h('a', 1, 'Alpha'), p('x', t('alpha text')), h('b', 1, 'Beta'), p('y', t('beta text'))], ['a'], 'b');
    state = run(state, moveBlock(state, -1, foldKey.getState(state)!.folds));
    expect(topIds(state.doc)).toEqual(['b', 'a', 'x', 'y']);
    expect(folded(state)).toEqual([]);
  });

  test('a heading turned into a line: the blocks under it would join the folded section; it opens', () => {
    let state = withFolds([h('a', 1, 'Alpha'), p('x', t('alpha text')), h('b', 1, 'Beta'), p('y', t('beta text'))], ['a'], 'b');
    state = state.apply(state.tr.setNodeMarkup(posOf(state.doc, 'b'), schema.nodes.paragraph, { blockId: 'b' }));
    expect(folded(state)).toEqual([]);
  });

  test('a folded section swaps with the section at its level, either way, and stays folded; an edit elsewhere keeps it folded', () => {
    let state = withFolds([p('top', t('top')), h('a', 1, 'Alpha'), p('x', t('alpha')), h('b', 1, 'Beta'), h('b2', 2, 'Beta sub'), p('y', t('beta'))], ['a'], 'a');
    state = run(state, moveBlock(state, 1, foldKey.getState(state)!.folds));
    expect(topIds(state.doc)).toEqual(['top', 'b', 'b2', 'y', 'a', 'x']);
    expect(folded(state)).toEqual(['a']);
    state = run(state, moveBlock(state, -1, foldKey.getState(state)!.folds));
    expect(topIds(state.doc)).toEqual(['top', 'a', 'x', 'b', 'b2', 'y']);
    expect(folded(state)).toEqual(['a']);
    state = cursorIn(state, 'top');
    state = state.apply(state.tr.insertText('more', state.selection.from));
    expect(folded(state)).toEqual(['a']);
  });

  test('a block dropped right after a folded heading would be hidden: the fold opens', () => {
    let state = withFolds([h('a', 1, 'Alpha'), p('x', t('alpha')), p('z', t('loose'))], ['a'], 'a');
    expect(foldKey.getState(state)!.folds[0].hiddenIds).toEqual(['x', 'z']);
    // A paragraph with no id yet (a paste) lands in the section.
    state = state.apply(state.tr.insert(posOf(state.doc, 'x'), schema.nodes.paragraph.create(null, schema.text('pasted'))));
    expect(folded(state)).toEqual([]);
  });

  test('an empty line added to a folded section (the editor keeps one at the end) leaves it shut', () => {
    let state = withFolds([p('top', t('top')), h('a', 1, 'Alpha'), p('x', t('alpha'))], ['a'], 'top');
    state = state.apply(state.tr.insert(state.doc.content.size, schema.nodes.paragraph.create()));
    expect(folded(state)).toEqual(['a']);
  });

  test('foldsTakingIn: only folds that hide a block they did not hide before', () => {
    const doc = docOf(h('a', 1, 'A'), p('x', t('x')), h('b', 1, 'B'), p('y', t('y')));
    const before = foldsOf(doc, 'a', 'b');
    const after = foldsOf(docOf(h('a', 1, 'A'), p('x', t('x')), p('y', t('y')), h('b', 1, 'B'), p('w', t('w'))), 'a', 'b');
    expect(foldsTakingIn(before, after).map((f) => f.node.attrs[BLOCK_ID_ATTR])).toEqual(['a', 'b']);
    expect(foldsTakingIn(before, before)).toEqual([]);
  });
});

describe('outline: moving a block', () => {
  test('a block moves past its neighbour, up and down; at either end nothing happens', () => {
    let state = cursorIn(stateOf(p('a', t('a')), p('b', t('b')), p('c', t('c'))), 'b', 1);
    state = move(state, 1)!;
    expect(topIds(state.doc)).toEqual(['a', 'c', 'b']);
    expect(move(state, 1)).toBeNull();
    state = move(state, -1)!;
    state = move(state, -1)!;
    expect(topIds(state.doc)).toEqual(['b', 'a', 'c']);
    expect(move(state, -1)).toBeNull();
    // The cursor stayed where it was in the text.
    expect(state.selection.$from.parent.attrs[BLOCK_ID_ATTR]).toBe('b');
    expect(state.selection.$from.parentOffset).toBe(1);
  });

  test('a list item moves among its sibling items with its sub-items, and stops at the ends of its list', () => {
    let state = stateOf(ul('l', li('i', p('ip', t('one')), ul('s', li('si', p('sp', t('sub'))))), li('j', p('jp', t('two')))), p('after', t('after')));
    state = cursorIn(state, 'i');
    state = move(state, 1)!;
    expect(ids(state.doc)).toEqual(['j', 'jp', 'i', 'ip', 'si', 'sp', 'after']);
    expect(move(state, 1)).toBeNull(); // the last item doesn't leave its list
    expect(state.selection.$from.parent.attrs[BLOCK_ID_ATTR]).toBe('ip');
  });

  test('a nested item moves among its own siblings only', () => {
    let state = stateOf(ul('l', li('i', p('ip', t('one')), ul('s', li('a', p('ap', t('a'))), li('b', p('bp', t('b'))))), li('j', p('jp', t('two')))));
    state = cursorIn(state, 'b');
    state = move(state, -1)!;
    expect(ids(state.doc)).toEqual(['i', 'ip', 'b', 'bp', 'a', 'ap', 'j', 'jp']);
    expect(move(state, -1)).toBeNull();
  });

  test('a folded heading moves with its section; a block moves past a folded section in one step', () => {
    const blocks = [h('a', 1, 'Intro'), h('h', 1, 'Head'), p('x', t('x')), p('y', t('y')), h('n', 1, 'Next'), p('z', t('z'))];
    let state = cursorIn(stateOf(...blocks), 'h');
    const folds = () => foldsOf(state.doc, 'h');
    state = move(state, -1, folds())!;
    expect(topIds(state.doc)).toEqual(['h', 'x', 'y', 'a', 'n', 'z']);
    state = move(state, 1, folds())!;
    state = move(state, 1, folds())!; // past "Next" and its line: sibling sections swap
    expect(topIds(state.doc)).toEqual(['a', 'n', 'z', 'h', 'x', 'y']);
    expect(move(state, 1, folds())).toBeNull();
    // An unfolded heading moves up over the whole folded section in one step (alone: its line
    // stays, and joins the folded section's end, so in the editor that fold opens).
    state = cursorIn(state, 'n');
    expect(move(state, -1, folds())).not.toBeNull();
    state = cursorIn(stateOf(h('h', 1, 'Head'), p('x', t('x')), h('n', 1, 'Next')), 'n');
    state = move(state, -1, folds())!;
    expect(topIds(state.doc)).toEqual(['n', 'h', 'x']);
    // Unfolded, the heading moves alone.
    state = cursorIn(state, 'h');
    state = move(state, 1, [])!;
    expect(topIds(state.doc)).toEqual(['n', 'x', 'h']);
  });

  test('a folded h2 moves past the sections of its level only: out of its h1 it goes one block at a time', () => {
    const blocks = [h('one', 1, 'One'), p('lead', t('lead')), h('s1', 2, 'S1'), p('s1x', t('s1')), h('s2', 2, 'S2'), p('s2x', t('s2'))];
    let state = cursorIn(stateOf(...blocks), 's2');
    state = move(state, -1, foldsOf(state.doc, 's2'))!;
    expect(topIds(state.doc)).toEqual(['one', 'lead', 's2', 's2x', 's1', 's1x']);
    state = move(state, -1, foldsOf(state.doc, 's2'))!; // past the h1's lead line: no h2 above
    expect(topIds(state.doc)).toEqual(['one', 's2', 's2x', 'lead', 's1', 's1x']);
  });

  test('a paragraph below a section belongs to it: a folded heading moved above one takes it in', () => {
    let state = cursorIn(stateOf(p('top', t('top')), h('h', 1, 'Head'), p('x', t('x'))), 'h');
    state = move(state, -1, foldsOf(state.doc, 'h'))!;
    expect(topIds(state.doc)).toEqual(['h', 'x', 'top']);
    expect(foldsOf(state.doc, 'h')[0].hidden).toHaveLength(2);
  });

  test('a selected block (after ⋮⋮ and Esc) moves and stays selected', () => {
    let state = stateOf(p('a', t('a')), p('b', t('b')));
    state = state.apply(state.tr.setSelection(NodeSelection.create(state.doc, 0)));
    state = move(state, 1)!;
    expect(topIds(state.doc)).toEqual(['b', 'a']);
    expect(state.selection instanceof NodeSelection && state.selection.node.attrs[BLOCK_ID_ATTR]).toBe('a');
  });

  test('a move copies nothing: ids and chips stay as they are, and one undo puts it back', () => {
    const start = cursorIn(stateOf(p('a', t('see '), chip('r1', 'n1')), p('b', t('b'))), 'a');
    const moved = move(start, 1)!;
    expect(ids(moved.doc)).toEqual(['b', 'a']);
    expect(extractChips(JSON.stringify(moved.doc.toJSON())).map((c) => c.relationId)).toEqual(['r1']);
    let back: EditorState | null = null;
    expect(undo(moved, (tr) => void (back = moved.apply(tr)))).toBe(true);
    expect(back!.doc.eq(start.doc)).toBe(true);
  });

  test('two quick moves are two undo steps', () => {
    let state = cursorIn(stateOf(p('a', t('a')), p('b', t('b')), p('c', t('c'))), 'a');
    state = state.apply(moveBlock(state, 1, [])!.setTime(1000));
    const once = state.doc;
    state = state.apply(moveBlock(state, 1, [])!.setTime(1050));
    let back: EditorState | null = null;
    expect(undo(state, (tr) => void (back = state.apply(tr)))).toBe(true);
    expect(back!.doc.eq(once)).toBe(true);
  });
});

describe('outline: Enter at the end of a folded line', () => {
  test('a folded heading: a new heading of its level after its section, with the cursor; the fold stays shut', () => {
    let state = EditorState.create({ schema, doc: docOf(h('h', 2, 'Head'), p('a', t('hidden')), h('n', 1, 'Next')), plugins: [foldPlugin(() => null)] });
    state = cursorIn(state.apply(state.tr.setMeta(foldKey, { fold: 'h' })), 'h');
    state = state.apply(enterAfterFold(state, foldKey.getState(state)!.folds)!);
    expect(state.doc.content.content.map((n) => `${n.type.name}${n.attrs.level ?? ''}:${n.textContent}`)).toEqual(['heading2:Head', 'paragraph:hidden', 'heading2:', 'heading1:Next']);
    expect(state.selection.$from.index(0)).toBe(2);
    expect([...foldKey.getState(state)!.folded]).toEqual(['h']);
  });

  test('a folded list item: a new item after it, not inside it', () => {
    let state = cursorIn(stateOf(ul('l', li('i', p('ip', t('one')), ul('s', li('si', p('sp', t('sub'))))))), 'i');
    state = state.apply(enterAfterFold(state, foldsOf(state.doc, 'i'))!);
    const list = state.doc.firstChild!;
    expect(list.childCount).toBe(2);
    expect(list.child(0).textContent).toBe('onesub');
    expect(state.selection.$from.node(1)).toBe(list);
    expect(state.selection.$from.index(1)).toBe(1);
  });

  test('the line end of a folded block is found (Delete there shows the fold instead of joining hidden text)', () => {
    const state = stateOf(h('h', 1, 'Head'), p('a', t('hidden')), ul('l', li('i', p('ip', t('one')), ul('s', li('si', p('sp', t('sub')))))));
    const folds = foldsOf(state.doc, 'h', 'i');
    expect(foldAtLineEnd(cursorIn(state, 'h'), folds)?.node.attrs[BLOCK_ID_ATTR]).toBe('h');
    expect(foldAtLineEnd(cursorIn(state, 'i'), folds)?.node.attrs[BLOCK_ID_ATTR]).toBe('i');
    expect(foldAtLineEnd(cursorIn(state, 'h', 1), folds)).toBeNull();
    expect(foldAtLineEnd(cursorIn(state, 'si'), folds)).toBeNull();
  });

  test('anywhere else Enter is left alone', () => {
    const state = stateOf(h('h', 1, 'Head'), p('a', t('hidden')));
    expect(enterAfterFold(cursorIn(state, 'h', 2), foldsOf(state.doc, 'h'))).toBeNull(); // mid-line
    expect(enterAfterFold(cursorIn(state, 'h'), [])).toBeNull(); // not folded
  });
});
