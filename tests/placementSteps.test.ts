// The whiteboard's undo steps (src/canvas/placementSteps.ts, docs/architecture/undo.md), on a real
// store and through the window's history: a card moved, removed, hidden, and members shown.

import { describe, expect, test } from 'bun:test';
import type { ViewPlacement } from '../src/core/types';
import { placementStep, type PlacementChange } from '../src/canvas/placementSteps';
import { withHidden } from '../src/canvas/board';
import type { IGraphStore } from '../src/store/interface';
import { UndoHistory } from '../src/ui/undoHistory';
import { addEntity, newStore } from './helpers';

/** What the whiteboard does: one setPlacements write, recorded as one step. */
function change(store: IGraphStore, history: UndoHistory, viewId: string, changes: PlacementChange[]) {
  const written = store.setPlacements(viewId, changes);
  history.record(placementStep(store, viewId, changes, written, { label: 'Changed the board', what: 'that change' }), written);
  return written;
}

const board = async (store: IGraphStore, viewId: string) =>
  (await store.getPlacements(viewId)).map((p) => `${p.entityId}@${p.x},${p.y}${p.width ? ` w${p.width}` : ''}${p.styleJson !== '{}' ? ` ${p.styleJson}` : ''}`);

async function setup() {
  const store = await newStore();
  const [view] = await store.listViews();
  const a = await addEntity(store, 'A');
  const at = (entityId: string, x: number, more: Partial<ViewPlacement> = {}): ViewPlacement => ({ viewId: view.id, entityId, x, y: 0, styleJson: '{}', ...more });
  return { store, viewId: view.id, a, at, history: new UndoHistory() };
}

describe('whiteboard undo steps (T1.10 part 3)', () => {
  test('a move: undo puts the card back, redo moves it again, both twice', async () => {
    const { store, viewId, a, at, history } = await setup();
    await store.savePlacement(at(a, 10));
    await change(store, history, viewId, [{ entityId: a, placement: at(a, 200) }]);
    for (let i = 0; i < 2; i++) {
      expect((await history.undo()).kind).toBe('done');
      expect(await board(store, viewId)).toEqual([`${a}@10,0`]);
      expect((await history.redo()).kind).toBe('done');
      expect(await board(store, viewId)).toEqual([`${a}@200,0`]);
    }
  });

  test('two moves before the board reloads: each undo goes back one move, as the store had it', async () => {
    const { store, viewId, a, at, history } = await setup();
    await store.savePlacement(at(a, 10));
    // Both written from the same (stale) board data: the steps don't rely on it.
    void change(store, history, viewId, [{ entityId: a, placement: at(a, 20) }]);
    void change(store, history, viewId, [{ entityId: a, placement: at(a, 30) }]);
    await history.undo();
    expect(await board(store, viewId)).toEqual([`${a}@20,0`]);
    await history.undo();
    expect(await board(store, viewId)).toEqual([`${a}@10,0`]);
    await history.redo();
    await history.redo();
    expect(await board(store, viewId)).toEqual([`${a}@30,0`]);
  });

  test('a card removed: undo puts it back with its size and style, redo takes it off again', async () => {
    const { store, viewId, a, at, history } = await setup();
    await store.savePlacement(at(a, 10, { width: 320, styleJson: '{"color":"red"}' }));
    await change(store, history, viewId, [{ entityId: a, placement: null }]);
    expect(await board(store, viewId)).toEqual([]);
    await history.undo();
    expect(await board(store, viewId)).toEqual([`${a}@10,0 w320 {"color":"red"}`]);
    await history.redo();
    expect(await board(store, viewId)).toEqual([]);
  });

  test('an automatic hub hidden: undo takes its placement away, so it is automatic again', async () => {
    const { store, viewId, a, at, history } = await setup();
    const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'x' }] });
    await change(store, history, viewId, [{ entityId: rel.id, placement: at(rel.id, 50, { styleJson: withHidden(undefined, true) }) }]);
    expect(await board(store, viewId)).toEqual([`${rel.id}@50,0 {"hidden":true}`]);
    await history.undo();
    expect(await board(store, viewId)).toEqual([]);
    await history.redo();
    expect(await board(store, viewId)).toEqual([`${rel.id}@50,0 {"hidden":true}`]);
  });

  test('hidden members shown, with their hub pinned: one step, undone and redone together', async () => {
    const { store, viewId, a, at, history } = await setup();
    const b = await addEntity(store, 'B');
    const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'x' }, { targetId: b, roleName: 'y' }] });
    await change(store, history, viewId, [
      { entityId: a, placement: at(a, 1) },
      { entityId: b, placement: at(b, 2) },
      { entityId: rel.id, placement: at(rel.id, 3) },
    ]);
    expect(await board(store, viewId)).toHaveLength(3);
    await history.undo();
    expect(await board(store, viewId)).toEqual([]);
    await history.redo();
    expect(await board(store, viewId)).toHaveLength(3);
  });

  test('a move undone after another window moved the card: refused, the other move stays, the step before is kept', async () => {
    const { store, viewId, a, at, history } = await setup();
    const b = await addEntity(store, 'B');
    await change(store, history, viewId, [{ entityId: b, placement: at(b, 5) }]); // an add, kept
    await store.savePlacement(at(a, 10));
    await change(store, history, viewId, [{ entityId: a, placement: at(a, 20) }]);
    await store.savePlacement(at(a, 99)); // as another window would
    expect((await history.undo()).kind).toBe('refused');
    expect(await board(store, viewId)).toContain(`${a}@99,0`);
    expect(history.nextUndo()?.label).toBe('Changed the board');
    expect((await history.undo()).kind).toBe('done');
    expect(await board(store, viewId)).toEqual([`${a}@99,0`]);
  });

  test('a removal redone after another window put the card elsewhere: refused, the card stays there', async () => {
    const { store, viewId, a, at, history } = await setup();
    await store.savePlacement(at(a, 10));
    await change(store, history, viewId, [{ entityId: a, placement: null }]);
    await history.undo();
    await store.savePlacement(at(a, 77)); // as another window would
    expect((await history.redo()).kind).toBe('refused');
    expect(await board(store, viewId)).toEqual([`${a}@77,0`]);
  });

  test('a write that failed records no step', async () => {
    const { store, viewId, history } = await setup();
    const failed = change(store, history, viewId, [{ entityId: 'missing', placement: { viewId, entityId: 'missing', x: 0, y: 0, styleJson: '{}' } }]);
    await failed.catch(() => {});
    expect((await history.undo()).kind).toBe('empty');
  });
});
