// The undo steps of folders (src/ui/folderSteps.ts, T1.16): each undo and redo puts back what it
// changed, and leaves alone what another window changed meanwhile.

import { describe, expect, test } from 'bun:test';
import type { IGraphStore } from '../src/store/interface';
import { StateChangedError } from '../src/store/interface';
import { createdFolderStep, deletedFolderStep, movedStep, renamedFolderStep } from '../src/ui/folderSteps';
import { addEntity, newStore } from './helpers';

const folderOf = async (store: IGraphStore, id: string) => (await store.listSummaries()).find((e) => e.id === id)?.folderId ?? null;
const names = async (store: IGraphStore) => (await store.listFolders()).map((f) => f.name).sort();

describe('undo steps of folders', () => {
  test('a deleted folder: undo, redo and undo again put back what the latest delete moved, a note put in it meanwhile included', async () => {
    const store = await newStore();
    const work = await store.createFolder({ name: 'Work' });
    const [a, b] = [await addEntity(store, 'a'), await addEntity(store, 'b')];
    await store.setFolder([{ id: a, folderId: work.id }]);
    const moved = { current: await store.deleteFolders([work.id]) };
    const step = deletedFolderStep(store, work.id, 'Work', moved);
    await step.undo();
    expect(await folderOf(store, a)).toBe(work.id);
    await store.setFolder([{ id: b, folderId: work.id }]); // another window
    await step.redo!();
    expect([await folderOf(store, a), await folderOf(store, b)]).toEqual([null, null]);
    await step.undo();
    expect([await folderOf(store, a), await folderOf(store, b)]).toEqual([work.id, work.id]);
  });

  test('a new folder: undo deletes it, and redo brings it back with what was put in it', async () => {
    const store = await newStore();
    const a = await addEntity(store, 'a');
    const made = await store.createFolder({ name: 'New folder' });
    const step = createdFolderStep(store, made.id, 'New folder');
    await store.setFolder([{ id: a, folderId: made.id }]);
    await step.undo();
    expect([await names(store), await folderOf(store, a)]).toEqual([[], null]);
    await step.redo!();
    expect([await names(store), await folderOf(store, a)]).toEqual([['New folder'], made.id]);
  });

  test('a rename and a move: undone and redone, and refused when changed meanwhile', async () => {
    const store = await newStore();
    const work = await store.createFolder({ name: 'Work' });
    const a = await addEntity(store, 'a');
    await store.renameFolder(work.id, 'Office');
    const rename = renamedFolderStep(store, work.id, 'Work', 'Office');
    await rename.undo();
    expect(await names(store)).toEqual(['Work']);
    await rename.redo!();
    expect(await names(store)).toEqual(['Office']);
    await store.renameFolder(work.id, 'Elsewhere');
    await expect(rename.undo()).rejects.toBeInstanceOf(StateChangedError);

    const moves = [{ id: a, folderId: work.id }];
    const previous = await store.setFolder(moves);
    const move = movedStep(store, moves, previous, 'Moved', 'the move');
    await move.undo();
    expect(await folderOf(store, a)).toBeNull();
    await move.redo!();
    expect(await folderOf(store, a)).toBe(work.id);
    await store.setFolder([{ id: a, folderId: null }]);
    await expect(move.undo()).rejects.toBeInstanceOf(StateChangedError);
  });
});
