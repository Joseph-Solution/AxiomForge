import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, type Transaction } from '@tiptap/pm/state';
import { undo, redo, history } from '@tiptap/pm/history';
import { BLOCK_ID_ATTR, assignBlockIds } from '../src/editor/blockIdExt';
import { blockKindOf, deleteBlock, duplicateBlock, findBlockById, turnInto, turnIntoOptions, type BlockKind } from '../src/editor/blockActions';
import { blocksBetween } from '../src/editor/blockRange';
import { duplicateBlocks, turnBlocks } from '../src/editor/blockRangeActions';
import { createEditorExtensions } from '../src/editor/extensions';
import { dispatchOwnStep } from '../src/editor/ownStep';
import { extractChips, findBlock, listBlocks } from '../src/core/tiptap';

const schema = getSchema(createEditorExtensions());
type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content });
const h = (id: string, level: number, text: string): J => ({ type: 'heading', attrs: { blockId: id, level }, content: [t(text)] });
const li = (id: string, ...content: J[]): J => ({ type: 'listItem', attrs: { blockId: id }, content });
const ti = (id: string, checked: boolean, ...content: J[]): J => ({ type: 'taskItem', attrs: { blockId: id, checked }, content });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const ol = (id: string, ...items: J[]): J => ({ type: 'orderedList', attrs: { blockId: id, start: 1 }, content: items });
const tl = (id: string, ...items: J[]): J => ({ type: 'taskList', attrs: { blockId: id }, content: items });
const quote = (id: string, ...content: J[]): J => ({ type: 'blockquote', attrs: { blockId: id }, content });
const code = (id: string, text: string): J => ({ type: 'codeBlock', attrs: { blockId: id }, content: text ? [t(text)] : [] });
const chip = (relationId: string, targetId: string): J => ({ type: 'relationLink', attrs: { relationId, targetId } });

let counter = 0;
const stateOf = (...content: J[]) => {
  const state = EditorState.create({ schema, doc: schema.nodeFromJSON({ type: 'doc', content }), plugins: [history()] });
  // As the editor does after every change: a node left without an id gets a fresh one.
  return state;
};
const apply = (state: EditorState, tr: Transaction | null) => {
  expect(tr).not.toBeNull();
  let next = state.apply(tr!);
  const ids = assignBlockIds(next, () => `new${++counter}`);
  if (ids) next = next.apply(ids);
  return next;
};
const posOf = (state: EditorState, id: string) => {
  const hit = findBlockById(state.doc, id);
  expect(hit).not.toBeNull();
  return hit!.pos;
};
/** The document as `type#id:text` lines, nested by two spaces. */
const outline = (doc: PMNode) => {
  const lines: string[] = [];
  const walk = (node: PMNode, depth: number) => {
    node.forEach((child) => {
      const label = `${child.type.name}${child.type.name === 'heading' ? child.attrs.level : ''}#${child.attrs[BLOCK_ID_ATTR]}`;
      lines.push(`${'  '.repeat(depth)}${label}${child.isTextblock ? `:${child.textContent}` : ''}`);
      if (!child.isTextblock) walk(child, depth + 1);
    });
  };
  walk(doc, 0);
  return lines;
};
const turn = (state: EditorState, id: string, kind: BlockKind) => apply(state, turnInto(state, posOf(state, id), kind));
const content = (state: EditorState) => JSON.stringify(state.doc.toJSON());

describe('block menu: an item of a list inside an item of another kind', () => {
  const todos = (...after: J[]) => ul('l', li('a', p('ap', t('a')), tl('n', ti('x', false, p('xp', t('x'))), ti('y', true, p('yp', t('y'))), ti('z', false, p('zp', t('z'))))), ...after);
  const shape = (state: EditorState) => state.doc.toString().replaceAll('paragraph', 'p').replaceAll('bulletList', 'ul').replaceAll('taskList', 'tl').replaceAll('listItem', 'li').replaceAll('taskItem', 'ti');

  test('only it leaves its lists: the item around it keeps its bullet, what followed stays a list', () => {
    const start = stateOf(todos(li('b', p('bp', t('b')))));
    expect(shape(turn(start, 'y', 'text'))).toBe('doc(ul(li(p("a"), tl(ti(p("x"))))), p("y"), tl(ti(p("z"))), ul(li(p("b"))))');
    expect(shape(turn(start, 'z', 'h1'))).toBe('doc(ul(li(p("a"), tl(ti(p("x")), ti(p("y"))))), heading("z"), ul(li(p("b"))))');
    expect(shape(turn(start, 'x', 'text'))).toBe('doc(ul(li(p("a"))), p("x"), tl(ti(p("y")), ti(p("z"))), ul(li(p("b"))))');
  });

  test('from three lists deep too', () => {
    const start = stateOf(tl('o', ti('c', false, p('cp', t('c')), todos())));
    expect(shape(turn(start, 'y', 'text'))).toBe('doc(tl(ti(p("c"), ul(li(p("a"), tl(ti(p("x"))))))), p("y"), tl(ti(p("z"))))');
  });
});

describe('block menu: what a block is, and what it can become', () => {
  const state = stateOf(p('p', t('para')), h('h', 2, 'head'), ul('l', li('i', p('ip', t('item')))), quote('q', p('qp', t('said'))), code('c', 'x'), { type: 'horizontalRule', attrs: { blockId: 'hr' } });
  test('each handle target has a kind, and a divider none', () => {
    const kinds = ['p', 'h', 'i', 'q', 'c', 'hr'].map((id) => blockKindOf(state.doc, posOf(state, id)));
    expect(kinds).toEqual(['text', 'h2', 'bullet', 'quote', 'code', null]);
    expect(turnIntoOptions(state.doc, posOf(state, 'hr'))).toEqual([]);
  });

  test('the current kind is marked and not offered', () => {
    const options = turnIntoOptions(state.doc, posOf(state, 'h'));
    expect(options.map((o) => o.kind)).toEqual(['text', 'h1', 'h2', 'h3', 'bullet', 'numbered', 'todo', 'quote', 'code']);
    expect(options.filter((o) => o.current).map((o) => o.kind)).toEqual(['h2']);
    expect(options.filter((o) => o.disabled).map((o) => o.kind)).toEqual(['h2']);
    expect(turnInto(state, posOf(state, 'h'), 'h2')).toBeNull();
  });

  test('a heading 4–6, which only an import makes, is no kind on the menu but can become any', () => {
    const deep = stateOf(h('h', 5, 'deep'));
    const options = turnIntoOptions(deep.doc, 0);
    expect(options.filter((o) => o.current || o.disabled)).toEqual([]);
    expect(outline(turn(deep, 'h', 'h2').doc)).toEqual(['heading2#h:deep']);
  });

  test('a line with a link cannot become code, which would drop the link', () => {
    const linked = stateOf(p('p', t('see '), chip('r1', 'n1')), ul('l', li('i', p('ip', chip('r2', 'n2')))));
    for (const id of ['p', 'i']) {
      const option = turnIntoOptions(linked.doc, posOf(linked, id)).find((o) => o.kind === 'code');
      expect(option?.disabled).toBeTruthy();
      expect(turnInto(linked, posOf(linked, id), 'code')).toBeNull();
    }
  });

  test('a quote of several blocks can only become text', () => {
    const long = stateOf(quote('q', p('a', t('one')), p('b', t('two'))));
    const enabled = turnIntoOptions(long.doc, 0).filter((o) => !o.disabled).map((o) => o.kind);
    expect(enabled).toEqual(['text']);
  });
});

describe('block menu: turn into keeps the block, its text, its links and its id', () => {
  test('text into headings and back, code and back', () => {
    let state = stateOf(p('a', t('hello '), { type: 'text', text: 'bold', marks: [{ type: 'bold' }] }), p('b', t('next')));
    state = turn(state, 'a', 'h1');
    expect(outline(state.doc)).toEqual(['heading1#a:hello bold', 'paragraph#b:next']);
    expect(state.doc.firstChild!.child(1).marks.map((m) => m.type.name)).toEqual(['bold']);
    state = turn(state, 'a', 'h3');
    state = turn(state, 'a', 'text');
    expect(outline(state.doc)).toEqual(['paragraph#a:hello bold', 'paragraph#b:next']);
    state = turn(state, 'a', 'code');
    expect(outline(state.doc)).toEqual(['codeBlock#a:hello bold', 'paragraph#b:next']);
  });

  test('a line break survives code and back', () => {
    let state = stateOf(code('c', 'one\ntwo'));
    state = turn(state, 'c', 'text');
    expect(state.doc.firstChild!.toJSON().content.map((n: J) => n.type)).toEqual(['text', 'hardBreak', 'text']);
    state = turn(state, 'c', 'code');
    expect(state.doc.firstChild!.textContent).toBe('one\ntwo');
  });

  test('a paragraph with a link becomes a list item: the item takes the block id, and the chip stays', () => {
    let state = stateOf(p('a', t('see '), chip('r1', 'n1')));
    state = turn(state, 'a', 'bullet');
    const [list, item, line] = outline(state.doc);
    expect(list).toMatch(/^bulletList#new\d+$/);
    expect(item).toBe('  listItem#a');
    expect(line).toMatch(/^    paragraph#new\d+:see $/);
    expect(extractChips(content(state)).map((c) => c.relationId)).toEqual(['r1']);
    // A link to the block still finds it, and the `[[Note#` picker offers the same id.
    expect(findBlock(content(state), 'a')?.text).toBe('see');
    expect(listBlocks(content(state)).map((b) => b.blockId)).toEqual(['a']);
  });

  test('a heading becomes a to-do item (its line becomes a paragraph first)', () => {
    let state = stateOf(h('h', 1, 'Plan'));
    state = turn(state, 'h', 'todo');
    expect(outline(state.doc).slice(1)).toEqual(['  taskItem#h', expect.stringMatching(/^    paragraph#new\d+:Plan$/)]);
    expect(state.doc.firstChild!.firstChild!.attrs.checked).toBe(false);
  });

  test('a list item leaves its list as text or a heading, keeping its id; the items after it stay a list', () => {
    let state = stateOf(ul('l', li('i1', p('p1', t('one'))), li('i2', p('p2', t('two'))), li('i3', p('p3', t('three')))));
    state = turn(state, 'i2', 'h2');
    expect(outline(state.doc)).toEqual([
      'bulletList#l',
      '  listItem#i1',
      '    paragraph#p1:one',
      'heading2#i2:two',
      expect.stringMatching(/^bulletList#new\d+$/),
      '  listItem#i3',
      '    paragraph#p3:three',
    ]);
    expect(listBlocks(content(state)).map((b) => b.blockId)).toEqual(['i1', 'i2', 'i3']);
  });

  test('a nested item with sub-items leaves every list; its sub-items stay a list below it', () => {
    let state = stateOf(ul('l', li('a', p('pa', t('a')), ul('l2', li('b', p('pb', t('b')), ul('l3', li('c', p('pc', t('c')))))))));
    state = turn(state, 'b', 'text');
    const lines = outline(state.doc);
    expect(lines.slice(0, 3)).toEqual(['bulletList#l', '  listItem#a', '    paragraph#pa:a']);
    expect(lines).toContain('paragraph#b:b');
    expect(lines.filter((l) => l.trim().startsWith('listItem#c'))).toHaveLength(1);
    expect(state.doc.textContent).toBe('abc');
  });

  test('round trip: text → bullet → text gives the paragraph its own id back', () => {
    let state = stateOf(p('a', t('x')));
    state = turn(state, 'a', 'bullet');
    state = turn(state, 'a', 'text');
    expect(outline(state.doc)).toEqual(['paragraph#a:x']);
    state = turn(state, 'a', 'quote');
    expect(outline(state.doc)).toEqual([expect.stringMatching(/^blockquote#new\d+$/), '  paragraph#a:x']);
    // The quote is the handle target now; turning it back unwraps it.
    state = turn(state, state.doc.firstChild!.attrs[BLOCK_ID_ATTR] as string, 'text');
    expect(outline(state.doc)).toEqual(['paragraph#a:x']);
  });

  test('one item into another list kind splits its list; numbering after it keeps counting', () => {
    let state = stateOf(ol('l', li('i1', p('p1', t('one'))), li('i2', p('p2', t('two'))), li('i3', p('p3', t('three')))));
    state = turn(state, 'i2', 'todo');
    const json = state.doc.toJSON().content as J[];
    expect(json.map((n) => n.type)).toEqual(['orderedList', 'taskList', 'orderedList']);
    expect((json[0].attrs as J).blockId).toBe('l');
    expect((json[2].attrs as J).start).toBe(3);
    expect(outline(state.doc)).toContain('  taskItem#i2');
    expect(listBlocks(content(state)).map((b) => b.blockId)).toEqual(['i1', 'i2', 'i3']);
  });

  test('the only item of a list changes kind with its list; a to-do item keeps its check', () => {
    let state = stateOf(tl('l', ti('t', true, p('pt', t('done')), ul('sub', li('s', p('ps', t('sub')))))));
    state = turn(state, 't', 'numbered');
    expect(outline(state.doc)).toEqual(['orderedList#l', '  listItem#t', '    paragraph#pt:done', '    bulletList#sub', '      listItem#s', '        paragraph#ps:sub']);
    state = turn(state, 't', 'todo');
    expect(state.doc.firstChild!.firstChild!.attrs.checked).toBe(false); // a bullet has no check to keep
    const checked = stateOf(tl('l', ti('t', true, p('pt', t('done')))));
    const asBullet = turn(checked, 't', 'bullet');
    expect(asBullet.doc.firstChild!.type.name).toBe('bulletList');
  });

  test('every turn is one undo step that restores the document exactly', () => {
    const cases: Array<[J[], string, BlockKind]> = [
      [[p('a', t('x'))], 'a', 'h1'],
      [[p('a', t('x'))], 'a', 'todo'],
      [[ul('l', li('i1', p('p1', t('1'))), li('i2', p('p2', t('2'))))], 'i2', 'h2'],
      [[ol('l', li('i1', p('p1', t('1'))), li('i2', p('p2', t('2'))), li('i3', p('p3', t('3'))))], 'i2', 'bullet'],
      [[quote('q', p('a', t('x')))], 'q', 'h1'],
      [[ul('l', li('a', p('pa', t('a')), ul('l2', li('b', p('pb', t('b'))))))], 'b', 'quote'],
    ];
    for (const [blocks, id, kind] of cases) {
      const before = stateOf(...blocks);
      const tr = turnInto(before, posOf(before, id), kind);
      expect(tr).not.toBeNull();
      const after = before.apply(tr!);
      let undone: EditorState | null = null;
      expect(undo(after, (t2) => void (undone = after.apply(t2)))).toBe(true);
      expect(content(undone!)).toBe(content(before));
    }
  });

  test('no id is ever left on two blocks', () => {
    const kinds: BlockKind[] = ['text', 'h1', 'bullet', 'numbered', 'todo', 'quote', 'code', 'text', 'todo', 'h2', 'bullet'];
    let state = stateOf(ul('l', li('i1', p('p1', t('one'))), li('i2', p('p2', t('two')))), p('z', t('end')));
    for (const kind of kinds) {
      const tr = turnInto(state, posOf(state, 'i2'), kind);
      if (tr) state = apply(state, tr);
      const ids: string[] = [];
      state.doc.descendants((n) => void (n.attrs[BLOCK_ID_ATTR] && ids.push(n.attrs[BLOCK_ID_ATTR] as string)));
      expect(new Set(ids).size).toBe(ids.length);
      expect(state.doc.textContent).toBe('onetwoend');
    }
  });
});

describe('block menu: duplicate and delete', () => {
  test('duplicate puts a copy right after the block, with new ids and the same chips, selected', () => {
    let state = stateOf(p('a', t('see '), chip('r1', 'n1')), p('b', t('next')));
    const tr = duplicateBlock(state, posOf(state, 'a'));
    state = apply(state, tr);
    expect(outline(state.doc)).toEqual(['paragraph#a:see ', expect.stringMatching(/^paragraph#new\d+:see $/), 'paragraph#b:next']);
    // The same relationId twice: the save gives the copy its own link (lifecycle-rules.md).
    expect(extractChips(content(state)).map((c) => c.relationId)).toEqual(['r1', 'r1']);
    expect(state.selection instanceof NodeSelection && state.selection.from).toBe(state.doc.firstChild!.nodeSize);
  });

  test('duplicating a list item adds a sibling item, sub-items included, all with new ids', () => {
    let state = stateOf(ul('l', li('i', p('p', t('one')), ul('s', li('si', p('sp', t('sub')))))));
    state = apply(state, duplicateBlock(state, posOf(state, 'i')));
    const list = state.doc.firstChild!;
    expect(list.childCount).toBe(2);
    expect(list.child(1).textContent).toBe('onesub');
    const ids: string[] = [];
    state.doc.descendants((n) => void (n.isBlock && ids.push(n.attrs[BLOCK_ID_ATTR] as string)));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('delete removes the block; an emptied list goes too; the document is never left without a block', () => {
    let state = stateOf(p('a', t('one')), ul('l', li('i', p('p', t('item')))), p('b', t('two')));
    state = apply(state, deleteBlock(state, posOf(state, 'i')));
    expect(outline(state.doc)).toEqual(['paragraph#a:one', 'paragraph#b:two']);
    state = apply(state, deleteBlock(state, posOf(state, 'a')));
    state = apply(state, deleteBlock(state, posOf(state, 'b')));
    expect(state.doc.childCount).toBe(1);
    expect(state.doc.firstChild!.type.name).toBe('paragraph');
    expect(state.doc.textContent).toBe('');
  });

  test('each action is its own undo step, even right after another edit next to it', () => {
    const start = stateOf(p('a', t('one')), p('b', t('two')), p('c', t('three')));
    let state = start;
    const at = (tr: Transaction, time: number) => tr.setTime(time);
    state = state.apply(at(duplicateBlock(state, posOf(state, 'b'))!, 1000));
    const duplicated = content(state);
    state = state.apply(at(deleteBlock(state, posOf(state, 'c'))!, 1100)); // right after, and touching the copy
    state = state.apply(at(turnInto(state, posOf(state, 'a'), 'h1')!, 1200));
    const undoOnce = (s: EditorState) => {
      let next: EditorState | null = null;
      expect(undo(s, (t2) => void (next = s.apply(t2)))).toBe(true);
      return next!;
    };
    state = undoOnce(state); // the heading
    state = undoOnce(state); // the delete only
    expect(content(state)).toBe(duplicated);
    state = undoOnce(state);
    expect(content(state)).toBe(content(start));
  });

  test('what is typed at the same moment, right after an action, is undone apart from it', () => {
    const two = (state: EditorState) => blocksBetween(state.doc, 0, posOf(state, 'c'), [])!;
    const actions: Record<string, (state: EditorState) => Transaction | null> = {
      duplicate: (s) => duplicateBlock(s, 0),
      'duplicate two': (s) => duplicateBlocks(s, two(s)),
      delete: (s) => deleteBlock(s, 0),
    };
    for (const kind of ['h1', 'bullet', 'quote', 'code'] as const) {
      actions[`turn into ${kind}`] = (s) => turnInto(s, 0, kind);
      actions[`turn two into ${kind}`] = (s) => turnBlocks(s, two(s), kind);
    }
    for (const [name, act] of Object.entries(actions)) {
      const view = {
        state: stateOf(p('a', t('one')), p('b', t('two')), p('c', t('three'))),
        dispatch: (tr: Transaction) => void (view.state = apply(view.state, tr)), // with its new ids, as in the editor
      };
      const docs = [view.state.doc.toString()];
      dispatchOwnStep(view, act(view.state)!.setTime(1000));
      docs.push(view.state.doc.toString());
      view.dispatch(view.state.tr.insertText('x').setTime(1000));
      docs.push(view.state.doc.toString());
      const steps = (run: typeof undo) => [1, 2].map(() => (run(view.state, view.dispatch), view.state.doc.toString()));
      expect([name, ...steps(undo)]).toEqual([name, docs[1], docs[0]]);
      expect([name, ...steps(redo)]).toEqual([name, docs[1], docs[2]]);
    }
  });

  test('delete and duplicate are one undo step each', () => {
    const before = stateOf(p('a', t('one')), ul('l', li('i', p('p', t('item'))), li('j', p('q', t('two')))));
    for (const make of [deleteBlock, duplicateBlock]) {
      const after = before.apply(make(before, posOf(before, 'i'))!);
      let undone: EditorState | null = null;
      expect(undo(after, (t2) => void (undone = after.apply(t2)))).toBe(true);
      expect(content(undone!)).toBe(content(before));
    }
  });
});
