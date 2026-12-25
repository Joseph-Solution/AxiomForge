// Moving a block to another note: the pure halves (src/core/blockMove.ts for the store, src/editor/blockMove.ts
// for the editor). The store's rules are in the contract (storeContract.ts, "moving blocks between notes").

import { describe, expect, test } from 'bun:test';
import { getSchema } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { history, undo } from '@tiptap/pm/history';
import { appendBlocks, blockIdsIn, chipIdsIn, retargetBodyChips } from '../src/core/blockMove';
import { blockNode, chipNode, docOf, extractChips, type JSONNode } from '../src/core/tiptap';
import type { EntitySummary } from '../src/core/types';
import { findBlockById } from '../src/editor/blockActions';
import { BLOCK_DRAG_TYPE, MOVE_CHOICES, moveChoices, readBlockDrag, takeBlocksOut } from '../src/editor/blockMove';
import { STORE_SYNC_META } from '../src/editor/chipSync';
import { createEditorExtensions } from '../src/editor/extensions';

const schema = getSchema(createEditorExtensions());
type J = Record<string, unknown>;
const t = (text: string): J => ({ type: 'text', text });
const p = (id: string, ...content: J[]): J => ({ type: 'paragraph', attrs: { blockId: id }, content });
const h = (id: string, level: number, text: string): J => ({ type: 'heading', attrs: { blockId: id, level }, content: [t(text)] });
const li = (id: string, ...content: J[]): J => ({ type: 'listItem', attrs: { blockId: id }, content });
const ti = (id: string, ...content: J[]): J => ({ type: 'taskItem', attrs: { blockId: id, checked: true }, content });
const ul = (id: string, ...items: J[]): J => ({ type: 'bulletList', attrs: { blockId: id }, content: items });
const tl = (id: string, ...items: J[]): J => ({ type: 'taskList', attrs: { blockId: id }, content: items });
const chip = (relationId: string, targetId: string, targetBlockId?: string): J => ({ type: 'relationLink', attrs: { relationId, targetId, targetBlockId: targetBlockId ?? null } });

const stateOf = (...content: J[]) => EditorState.create({ schema, doc: schema.nodeFromJSON({ type: 'doc', content }), plugins: [history()] });
const posOf = (state: EditorState, id: string) => findBlockById(state.doc, id)!.pos;
/** Top-level blocks as `type#id`, with a list's items in brackets. */
const shape = (nodes: readonly JSONNode[]): string[] =>
  nodes.map((node) => {
    const id = (node.attrs as { blockId?: string } | undefined)?.blockId;
    const items = node.type?.endsWith('List') ? `[${(node.content ?? []).map((item) => (item.attrs as { blockId: string }).blockId).join(',')}]` : '';
    return `${node.type}${id ? `#${id}` : ''}${items}`;
  });
const take = (state: EditorState, id: string, range: { from: number; to: number } | null = null) => {
  const out = takeBlocksOut(state, posOf(state, id), range, 'A', 'B');
  expect(out).not.toBeNull();
  return out!;
};
const left = (state: EditorState, id: string) => shape(take(state, id).tr.doc.toJSON().content as JSONNode[]);

describe('the editor takes a block out of its note', () => {
  test('a line leaves, keeping its id, and the cursor stays nearby', () => {
    const state = stateOf(p('p1', t('one')), p('p2', t('two')), p('p3', t('three')));
    const out = take(state, 'p2');
    expect(shape(out.blocks)).toEqual(['paragraph#p2']);
    expect(shape(out.tr.doc.toJSON().content as JSONNode[])).toEqual(['paragraph#p1', 'paragraph#p3']);
    expect(out.tr.selection.$from.parent.attrs.blockId).toBe('p1');
  });

  test('a list item goes in a list of its own kind, with what is nested in it; its list keeps the rest', () => {
    const state = stateOf(ul('l', li('i1', p('a', t('first'))), li('i2', p('b', t('second')), ul('n', li('i3', p('c', t('nested')))))));
    const out = take(state, 'i2');
    expect(shape(out.blocks)).toEqual(['bulletList[i2]']);
    expect([...blockIdsIn(out.blocks)].sort()).toEqual(['b', 'c', 'i2', 'i3', 'n']);
    expect(left(state, 'i2')).toEqual(['bulletList#l[i1]']);
    // A nested item, and a to-do keeps its tick.
    expect(shape(take(state, 'i3').blocks)).toEqual(['bulletList[i3]']);
    const todo = take(stateOf(tl('t', ti('x', p('xp', t('done'))))), 'x');
    expect(shape(todo.blocks)).toEqual(['taskList[x]']);
    expect((todo.blocks[0].content![0].attrs as { checked: boolean }).checked).toBe(true);
  });

  test("a list's only item takes the list away with it", () => {
    expect(left(stateOf(p('p', t('x')), ul('l', li('i', p('ip', t('only'))))), 'i')).toEqual(['paragraph#p']);
  });

  test('a folded section goes whole', () => {
    const state = stateOf(h('h1', 1, 'One'), p('a', t('a')), h('h2', 1, 'Two'), p('b', t('b')));
    const out = take(state, 'h1', { from: posOf(state, 'h1'), to: posOf(state, 'h2') });
    expect(shape(out.blocks)).toEqual(['heading#h1', 'paragraph#a']);
    expect(shape(out.tr.doc.toJSON().content as JSONNode[])).toEqual(['heading#h2', 'paragraph#b']);
  });

  test('chips left behind that link to a block that leaves point into the other note; others stay', () => {
    const state = stateOf(p('p1', chip('r1', 'A', 'p2'), chip('r2', 'A', 'p3'), chip('r3', 'C', 'p2'), chip('r4', 'A')), p('p2', t('moves')), p('p3', t('stays')));
    expect(extractChips(JSON.stringify(take(state, 'p2').tr.doc.toJSON()))).toEqual([
      { relationId: 'r1', targetId: 'B', targetBlockId: 'p2' },
      { relationId: 'r2', targetId: 'A', targetBlockId: 'p3' },
      { relationId: 'r3', targetId: 'C', targetBlockId: 'p2' },
      { relationId: 'r4', targetId: 'A', targetBlockId: null },
    ]);
  });

  test("taking it out is not an undo step and doesn't ask for a save", () => {
    let state = stateOf(p('p1', t('one')), p('p2', t('two')));
    state = state.apply(state.tr.insertText('!', posOf(state, 'p1') + 4));
    const out = take(state, 'p2');
    expect(out.tr.getMeta(STORE_SYNC_META)).toBe(true);
    state = state.apply(out.tr);
    let undone = state;
    undo(state, (tr) => (undone = state.apply(tr)));
    // Undo takes back the typing, not the move: the block never comes back as a copy.
    expect(shape(undone.doc.toJSON().content as JSONNode[])).toEqual(['paragraph#p1']);
    expect(undone.doc.textContent).toBe('one');
  });
});

describe('the store adds the blocks to the other body', () => {
  const para = (id: string, text: string) => blockNode('paragraph', id, [text]);
  const EMPTY = { type: 'paragraph' };
  const ids = (content: string | null) => (JSON.parse(content!).content as JSONNode[]).map((n) => (n.attrs as { blockId?: string } | undefined)?.blockId ?? n.type);

  test('after the last line with text, before the empty lines it ends with', () => {
    expect(ids(appendBlocks(docOf(para('b1', 'b'), EMPTY, EMPTY), [para('m', 'moved')]))).toEqual(['b1', 'm', 'paragraph', 'paragraph']);
    expect(ids(appendBlocks(docOf(para('b1', 'b')), [para('m', 'moved')]))).toEqual(['b1', 'm']);
    expect(ids(appendBlocks(docOf(EMPTY), [para('m', 'moved')]))).toEqual(['m', 'paragraph']);
    expect(ids(appendBlocks('', [para('m', 'moved')]))).toEqual(['m']);
  });

  test("never into a body that isn't a document", () => {
    expect(appendBlocks('plain text', [para('m', 'moved')])).toBeNull();
    expect(appendBlocks(JSON.stringify({ type: 'paragraph' }), [para('m', 'moved')])).toBeNull();
  });

  test('chips are retargeted only where they link to a block that moved; otherwise the body is the same string', () => {
    const body = docOf(blockNode('paragraph', 'x', [chipNode('r1', 'A', 'm'), chipNode('r2', 'A', 'other'), chipNode('r3', 'A')]));
    expect(extractChips(retargetBodyChips(body, 'A', 'B', new Set(['m'])))).toEqual([
      { relationId: 'r1', targetId: 'B', targetBlockId: 'm' },
      { relationId: 'r2', targetId: 'A', targetBlockId: 'other' },
      { relationId: 'r3', targetId: 'A', targetBlockId: null },
    ]);
    expect(retargetBodyChips(body, 'A', 'B', new Set(['nothing']))).toBe(body);
    expect([...chipIdsIn([JSON.parse(body)])]).toEqual(['r1', 'r2', 'r3']);
  });
});

describe('Move to… and the drag', () => {
  const summary = (id: string, kind: EntitySummary['kind'] = 'note'): EntitySummary => ({ id, kind, name: id, titled: true, createdAt: 0, updatedAt: 0, pinnedAt: null, folderId: null });

  test("offers every note and relation but the block's own, a few at a time", () => {
    expect(moveChoices([summary('A'), summary('B'), summary('R', 'relation'), summary('D', 'doc')], 'A').map((s) => s.id)).toEqual(['B', 'R']);
    expect(moveChoices(Array.from({ length: 20 }, (_, i) => summary(`n${i}`)), 'A')).toHaveLength(MOVE_CHOICES);
  });

  test('a row reads the dragged block, and nothing else', () => {
    const data = (value: string) => ({ getData: (type: string) => (type === BLOCK_DRAG_TYPE ? value : '') }) as DataTransfer;
    expect(readBlockDrag(data(JSON.stringify({ noteId: 'A', blockIds: ['b', 'c'] })))).toEqual({ noteId: 'A', blockIds: ['b', 'c'] });
    for (const blockIds of [[], [''], ['b', 1], 'b', undefined]) expect(readBlockDrag(data(JSON.stringify({ noteId: 'A', blockIds })))).toBeNull();
    expect(readBlockDrag(data(''))).toBeNull();
    expect(readBlockDrag(data('{"noteId":1}'))).toBeNull();
  });
});
