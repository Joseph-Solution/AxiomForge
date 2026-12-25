// A write sees its own folder moves (src/store/graphTx.ts, T1.16): asked which notes are in a folder,
// or where a note is, it answers with the moves made earlier in the same write.

import { describe, expect, test } from 'bun:test';
import type { BackendReader, EntityFolder, EntityRow } from '../src/store/backend';
import { GraphTx } from '../src/store/graphTx';
import type { EntityFolderQuery } from '../src/store/interface';

const stored: EntityFolder[] = [{ id: 'a', folderId: 'f1' }, { id: 'b', folderId: 'f1' }, { id: 'c', folderId: null }];
const row = (id: string, folderId: string | null): EntityRow =>
  ({ id, kind: 'note', title: id, parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 1, deletedAt: null, deleteCause: null, hostId: null, folderId }) as EntityRow;
const reader = {
  entityFolders: async (query: EntityFolderQuery) =>
    stored.filter((s) => ('ids' in query ? query.ids.includes(s.id) : s.folderId !== null && query.folderIds.includes(s.folderId))),
  getEntities: async (ids: readonly string[]) => ids.map((id) => {
    const found = stored.find((s) => s.id === id);
    return found ? row(id, found.folderId) : null;
  }),
} as unknown as BackendReader;
const sorted = (rows: EntityFolder[]) => rows.map(({ id, folderId }) => `${id}:${folderId}`).sort();

describe('a write and its folder moves', () => {
  test('a folder’s contents, and a note’s folder, include the moves made earlier in the write', async () => {
    const tx = new GraphTx(reader);
    tx.setEntityFolder('a', 'f2');
    tx.setEntityFolder('c', 'f1');
    expect(sorted(await tx.entityFolders({ folderIds: ['f1'] }))).toEqual(['b:f1', 'c:f1']);
    expect(sorted(await tx.entityFolders({ folderIds: ['f2'] }))).toEqual(['a:f2']);
    expect(sorted(await tx.entityFolders({ ids: ['a', 'c'] }))).toEqual(['a:f2', 'c:f1']);
    expect((await tx.getEntity('a'))?.folderId).toBe('f2');
    // Only the column is written, unless the row is written anyway.
    expect(sorted(tx.writeSet().entityFolders)).toEqual(['a:f2', 'c:f1']);
    tx.putEntity({ ...row('a', 'f2'), title: 'renamed' });
    expect(sorted(tx.writeSet().entityFolders)).toEqual(['c:f1']);
    tx.setEntityFolder('a', null);
    expect(tx.writeSet().entities.map((e) => [e.id, e.title, e.folderId])).toEqual([['a', 'renamed', null]]);
    expect(sorted(await tx.entityFolders({ folderIds: ['f2'] }))).toEqual([]);
  });
});
