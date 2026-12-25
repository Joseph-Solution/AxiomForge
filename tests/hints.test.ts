// The hint in the empty block the cursor is in (src/editor/hintExt.ts, decision #110).

import { getSchema } from '@tiptap/core';
import { AllSelection, EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'bun:test';
import { createEditorExtensions } from '../src/editor/extensions';
import { hintAt, SLASH_HINT } from '../src/editor/hintExt';
import { randomBody, randomPicker } from './randomBodies';

const schema = getSchema(createEditorExtensions());
const p = (text = '') => ({ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] });
const NOTE = 'an empty note';

/** The state with the cursor in the last block that can hold it (or in the `n`th text block). */
function cursorIn(content: unknown[], n = -1): EditorState {
  const doc = schema.nodeFromJSON({ type: 'doc', content });
  const blocks: number[] = [];
  doc.descendants((node, pos) => void (node.isTextblock && blocks.push(pos + 1)));
  return EditorState.create({ doc, selection: TextSelection.create(doc, blocks.at(n)!) });
}
const hint = (state: EditorState) => hintAt(state, NOTE)?.text ?? null;

describe('the hint of an empty block', () => {
  test('is that of its kind, also when the note holds nothing else', () => {
    const list = (type: string, item: string) => ({ type, content: [{ type: item, content: [p()] }] });
    for (const before of [[], [p('text')]]) {
      expect(hint(cursorIn([...before, { type: 'heading', attrs: { level: 2 } }]))).toBe('Heading 2');
      expect(hint(cursorIn([...before, list('bulletList', 'listItem')]))).toBe('List');
      expect(hint(cursorIn([...before, list('orderedList', 'listItem')]))).toBe('List');
      expect(hint(cursorIn([...before, list('taskList', 'taskItem')]))).toBe('To-do');
      expect(hint(cursorIn([...before, p()]))).toBe(before.length ? SLASH_HINT : NOTE);
      expect(hint(cursorIn([...before, { type: 'blockquote', content: [p()] }]))).toBe(before.length ? SLASH_HINT : NOTE);
    }
  });

  test('shows only where the cursor is, and never beside text', () => {
    expect(hint(cursorIn([p('text'), p()], 0))).toBeNull();
    expect(hintAt(cursorIn([p(), p('text'), p()]), NOTE)).toEqual({ from: 8, to: 10, text: SLASH_HINT });
  });

  test('stays when the whole note is selected (Ctrl+A)', () => {
    const all = (state: EditorState) => state.apply(state.tr.setSelection(new AllSelection(state.doc)));
    expect(hint(all(cursorIn([p()])))).toBe(NOTE);
    expect(hint(all(cursorIn([p('text'), p()])))).toBeNull();
  });

  test('is none in a document without blocks, which a stored body may be', () => {
    expect(hintAt(EditorState.create({ doc: schema.nodeFromJSON({ type: 'doc', content: [] }) }), NOTE)).toBeNull();
  });

  test('is found in any document, wherever the selection is, and spans one empty block', () => {
    let found = 0;
    for (let seed = 0; seed < 500; seed++) {
      const { next } = randomPicker(seed);
      const doc = schema.nodeFromJSON(randomBody(seed, 2));
      const at = () => doc.resolve(Math.floor(next() * (doc.content.size + 1)));
      const state = EditorState.create({ doc, selection: TextSelection.between(at(), at()) });
      const shown = hintAt(state, NOTE);
      if (!shown) continue;
      found++;
      const node = doc.nodeAt(shown.from)!;
      expect([node.isTextblock, node.content.size, shown.to - shown.from], `seed ${seed}`).toEqual([true, 0, 2]);
    }
    expect(found).toBeGreaterThan(20);
  });
});
