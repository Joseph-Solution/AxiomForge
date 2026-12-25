// A note that is empty and wholly selected: Tiptap's own "clear document" plugin and our block ids must
// not answer each other forever (src/editor/clearDocExt.ts, decision #111).

import { Editor } from '@tiptap/core';
import { EditorState, Plugin, TextSelection, type Transaction } from '@tiptap/pm/state';
import { describe, expect, test } from 'bun:test';
import { assignBlockIds } from '../src/editor/blockIdExt';
import { CORE_EXTENSIONS } from '../src/editor/clearDocExt';
import { createEditorExtensions } from '../src/editor/extensions';

type J = Record<string, unknown>;
const p = (text = ''): J => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const h = (text = ''): J => ({ ...p(text), type: 'heading', attrs: { level: 2 } });
const list = (type: string, item: string, ...blocks: J[]): J => ({ type, content: blocks.map((b) => ({ type: item, content: [b] })) });

const editor = new Editor({ element: null, enableCoreExtensions: CORE_EXTENSIONS, extensions: createEditorExtensions(), content: { type: 'doc', content: [p()] } });

/** The note with the editor's own plugins, everything in it selected, and an end to endless answers. */
function allSelected(content: J[]): EditorState {
  let rounds = 0;
  const limit = new Plugin({
    appendTransaction: () => {
      if (++rounds > 20) throw new Error('the plugins answer each other forever');
      return null;
    },
  });
  const plain = EditorState.create({ doc: editor.schema.nodeFromJSON({ type: 'doc', content }) });
  const { doc } = assignBlockIds(plain)!;
  const all = TextSelection.between(doc.resolve(0), doc.resolve(doc.content.size));
  return EditorState.create({ doc, selection: all, plugins: [...editor.extensionManager.plugins, limit] });
}

function idsOf(state: EditorState): unknown[] {
  const ids: unknown[] = [];
  state.doc.descendants((node) => void (node.isBlock && ids.push(node.attrs.blockId)));
  return ids;
}

describe('an empty note, wholly selected', () => {
  const { paragraph, heading, codeBlock, blockquote } = editor.schema.nodes;
  const NOTES: Array<[string, J[]]> = [
    ['two lines', [p(), p()]],
    ['a line and a heading', [p(), h()]],
    ['two bullets', [list('bulletList', 'listItem', p(), p())]],
    ['a line and a to-do', [p(), list('taskList', 'taskItem', p())]],
    ['two lines in a quote', [{ type: 'blockquote', content: [p(), p()] }]],
  ];
  const EDITS: Array<[string, (tr: Transaction) => Transaction]> = [
    ['into text', (tr) => tr.setBlockType(1, tr.doc.content.size, paragraph!)],
    ['into headings', (tr) => tr.setBlockType(1, tr.doc.content.size, heading!, { level: 1 })],
    ['into code', (tr) => tr.setBlockType(1, tr.doc.content.size, codeBlock!)],
    ['into a quote', (tr) => tr.wrap(tr.doc.resolve(0).blockRange(tr.doc.resolve(tr.doc.content.size))!, [{ type: blockquote! }])],
    ['with one more line', (tr) => tr.insert(tr.doc.content.size, paragraph!.create())],
  ];
  for (const [note, content] of NOTES) {
    test(`${note}: an edit to it ends, and every block has an id of its own`, () => {
      for (const [, edit] of EDITS) {
        const before = allSelected(content);
        expect(before.selection.empty).toBe(false);
        const after = before.applyTransaction(edit(before.tr)).state;
        const ids = idsOf(after);
        expect(ids.every((id) => typeof id === 'string' && id)).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
      }
    });
  }

  test('deleting all of a heading, a list or a quote still leaves plain lines only', () => {
    for (const content of [[h('text')], [h('one'), p('two')], [list('bulletList', 'listItem', p('one'), p('two'))], [{ type: 'blockquote', content: [p('text')] }]]) {
      const before = allSelected(content);
      const after = before.applyTransaction(before.tr.deleteSelection()).state;
      // Two lines where a heading was: the editor keeps a line after one, also while it is deleted.
      const left: string[] = [];
      after.doc.descendants((node) => void left.push(node.type.name));
      expect([...new Set(left)]).toEqual(['paragraph']);
      expect(idsOf(after).every((id) => typeof id === 'string' && id)).toBe(true);
    }
  });
});
