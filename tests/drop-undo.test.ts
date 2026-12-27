// A drop is an undo step of its own (docs/architecture/undo.md#one-step-of-its-own): what is typed right before
// or after it, however fast, is undone apart from it. There is no DOM here, so the transactions go through the
// dispatch the extensions compose, as a view's would. Several blocks and folded sections are dropped by the fold
// plugin's own handleDrop; one block alone is ProseMirror's drop, which is repeated here step for step.

import { afterAll, describe, expect, setSystemTime, test } from 'bun:test';
import { Editor } from '@tiptap/core';
import { redo, undo } from '@tiptap/pm/history';
import type { Node as PMNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { findBlockById } from '../src/editor/blockActions';
import { blocksBetween } from '../src/editor/blockRange';
import { BlocksSelection } from '../src/editor/blocksSelection';
import { CORE_EXTENSIONS } from '../src/editor/clearDocExt';
import { createEditorExtensions } from '../src/editor/extensions';
import { dragSection, foldKey, setFolded } from '../src/editor/foldExt';

type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
const p = (id: string): J => ({ type: 'paragraph', attrs: { blockId: id }, content: [t(id)] });
const h = (id: string): J => ({ type: 'heading', attrs: { blockId: id, level: 1 }, content: [t(id)] });
const li = (id: string): J => ({ type: 'listItem', attrs: { blockId: id }, content: [p(`${id}.p`)] });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const quote = (id: string, ...content: J[]): J => ({ type: 'blockquote', attrs: { blockId: id }, content });

const editor = new Editor({ element: null, enableCoreExtensions: CORE_EXTENSIONS, extensions: createEditorExtensions(), content: { type: 'doc', content: [p('x')] } });
const dispatch = editor.extensionManager.dispatchTransaction((tr) => editor.view.dispatch(tr));

// The history joins edits less than 500 ms apart, by the time each transaction is made with. Every transaction here,
// those the drop and the editor make themselves too, gets its time from this clock: 50 ms after the action before.
let clock = Date.parse('2026-01-01T00:00:00Z');
const tick = () => setSystemTime(new Date((clock += 50)));
afterAll(() => setSystemTime());

function open(...content: J[]) {
  editor.view.updateState(EditorState.create({ doc: editor.schema.nodeFromJSON({ type: 'doc', content }), plugins: editor.extensionManager.plugins }));
  const doc = () => editor.state.doc;
  const posOf = (id: string) => findBlockById(doc(), id)!.pos;
  const endOf = (id: string) => {
    let pos = posOf(id);
    while (!doc().nodeAt(pos)!.isTextblock) pos += 1;
    return pos + 1 + doc().nodeAt(pos)!.content.size;
  };
  return {
    doc,
    posOf,
    endOf,
    json: () => JSON.stringify(doc().toJSON()),
    /** The text of the block that is selected whole. */
    selected: () => (editor.state.selection instanceof NodeSelection ? editor.state.selection.node.textContent : null),
    /** Where the selection is. A block selected whole is replaced, as in the app. */
    type: (text: string) => {
      tick();
      dispatch(editor.state.tr.insertText(text));
    },
    cursor: (id: string) => dispatch(editor.state.tr.setSelection(TextSelection.create(doc(), endOf(id)))),
    /** ProseMirror's handleDrop (prosemirror-view, input.ts) for one block dragged by ⋮⋮. */
    dropOne: (id: string, at: number) => {
      tick();
      dispatch(editor.state.tr.setSelection(NodeSelection.create(doc(), posOf(id))));
      const slice = editor.state.selection.content();
      const point = dropPoint(doc(), at, slice) ?? at;
      const tr = editor.state.tr.deleteSelection();
      const pos = tr.mapping.map(point);
      tr.replaceRangeWith(pos, pos, slice.content.firstChild!);
      tr.setSelection(NodeSelection.create(tr.doc, pos));
      dispatch(tr.setMeta('uiEvent', 'drop'));
    },
    /** The fold plugin's own drop: several blocks, or a folded heading with its section. */
    dropMany: (from: string, to: string | null, at: number) => {
      const section = to ? blocksBetween(doc(), posOf(from), posOf(to), foldKey.getState(editor.state)!.folds)! : dragSection(editor.state, posOf(from))!;
      const selection = to ? BlocksSelection.between(doc(), section.from, section.to)! : NodeSelection.create(doc(), section.from);
      tick();
      dispatch(editor.state.tr.setSelection(selection));
      const view = {
        get state() {
          return editor.state;
        },
        dragging: { slice: doc().slice(section.from, section.to), move: true, section: { from: section.from, to: section.to } },
        posAtCoords: () => ({ pos: at, inside: -1 }),
        dispatch,
        focus: () => {},
      } as unknown as EditorView;
      const event = { clientX: 0, clientY: 0, preventDefault: () => {} } as unknown as DragEvent;
      const handled = editor.state.plugins.some((plugin) => plugin.props.handleDrop?.call(plugin, view, event, view.dragging!.slice, true));
      expect(handled).toBe(true);
    },
    undo: () => undo(editor.state, dispatch),
    redo: () => redo(editor.state, dispatch),
  };
}

type Note = ReturnType<typeof open>;
const end = (doc: PMNode) => doc.content.size;

const CASES: { name: string; note: J[]; ready?: () => void; drop: (note: Note) => void }[] = [
  { name: 'one block inside a note', note: [p('a'), p('b'), p('c')], drop: (n) => n.dropOne('a', end(n.doc())) },
  { name: 'one block into a list', note: [ul('l', li('i')), p('b'), p('c')], drop: (n) => n.dropOne('b', n.endOf('i')) },
  { name: 'one block into a quote', note: [quote('q', p('qa')), p('b'), p('c')], drop: (n) => n.dropOne('b', n.endOf('qa')) },
  { name: 'the last block above a list (the empty line comes back)', note: [ul('l', li('i')), p('b')], drop: (n) => n.dropOne('b', 0) },
  { name: 'several blocks', note: [p('a'), p('b'), p('c'), p('d')], drop: (n) => n.dropMany('a', 'b', end(n.doc())) },
  { name: 'a folded section', note: [h('s'), p('a'), h('z'), p('b')], ready: () => setFolded(editor.view, 's', true), drop: (n) => n.dropMany('s', null, end(n.doc())) },
];

describe('a drop is an undo step of its own', () => {
  for (const { name, note: content, ready, drop } of CASES) {
    test(`typed right after: ${name}`, () => {
      const note = open(...content);
      ready?.();
      const before = note.json();
      drop(note);
      const dropped = note.json();
      note.type('XY');
      const typed = note.json();
      note.undo();
      expect(note.json()).toBe(dropped);
      note.undo();
      expect(note.json()).toBe(before);
      note.redo();
      expect(note.json()).toBe(dropped);
      note.redo();
      expect(note.json()).toBe(typed);
    });

    test(`typed right before: ${name}`, () => {
      const note = open(...content);
      ready?.();
      const before = note.json();
      // In the block that moves, so the drop touches it.
      note.cursor(name.startsWith('one block inside') || name === 'several blocks' ? 'a' : name === 'a folded section' ? 's' : 'b');
      note.type('Q');
      const typed = note.json();
      drop(note);
      note.undo();
      expect(note.json()).toBe(typed);
      note.undo();
      expect(note.json()).toBe(before);
    });
  }

  // ProseMirror still dispatches this drop, as a delete and the same insert. Fold's own drop of several blocks onto
  // themselves dispatches nothing.
  test('one block onto its own place: no step of its own, so no undo that does nothing', () => {
    const note = open(p('a'), p('b'), p('c'));
    const before = note.json();
    note.cursor('a');
    note.type('Q');
    const typed = note.json();
    note.dropOne('a', note.posOf('a'));
    expect(note.json()).toBe(typed);
    expect(note.selected()).toBe('aQ');
    note.undo();
    expect(note.json()).toBe(before);
  });
});
