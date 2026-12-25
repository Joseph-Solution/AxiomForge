// IndexedDbStore (Stage 0): the shared IGraphStore contract, plus what only this adapter has:
// its Dexie schema migrations.

import { describe, expect, test } from 'bun:test';
import Dexie from 'dexie';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { IndexedDbStore, type DexieBackend } from '../src/store/indexedDbStore';
import { memoryKeyValue } from '../src/store/staging';
import { bodyWithChips, expectHugeNamesCut, hugeNameRows, newProfile, stopAnswering } from './helpers';
import { describeStoreContract } from './storeContract';

describeStoreContract({ name: 'IndexedDbStore', newProfile });

describe('IndexedDbStore: schema migration v1 -> v2', () => {
  test("renames kind 'block' to 'note' and backfills targetBlockId = null", async () => {
    const factory = new IDBFactory();
    const v1 = new Dexie('axiomforge-migration', { indexedDB: factory, IDBKeyRange });
    v1.version(1).stores({
      entities: 'id, kind, updatedAt, parentId',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
    });
    const base = { content: '', props: {}, createdAt: 1, updatedAt: 1, deletedAt: null, deleteCause: null, plainText: '' };
    await v1.table('entities').bulkAdd([
      { ...base, id: 'A', kind: 'block', parentId: null, linkOrigin: null },
      { ...base, id: 'B', kind: 'block', parentId: null, linkOrigin: null },
      { ...base, id: 'R', kind: 'relation', parentId: null, linkOrigin: 'inline' },
    ]);
    await v1.table('roles').bulkAdd([
      { id: 'r1', relationId: 'R', targetId: 'A', roleName: 'source', sortOrder: 0 },
      { id: 'r2', relationId: 'R', targetId: 'B', roleName: 'target', sortOrder: 1 },
    ]);
    v1.close();

    const store = new IndexedDbStore({ dbName: 'axiomforge-migration', indexedDB: factory, IDBKeyRange });
    await store.init();
    expect((await store.listEntities({ kind: 'note' })).map((e) => e.id).sort()).toEqual(['A', 'B']);
    expect((await store.getRelationRoles('R')).map((r) => r.targetBlockId)).toEqual([null, null]);
    expect((await store.getEntityRelations('B')).map((r) => r.relation.id)).toEqual(['R']);
  });
});

describe('IndexedDbStore: schema migration v2 -> v3 (hostId from existing chips)', () => {
  test('a link whose source role was already renamed is owned by the body holding its chip', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-migrate';
    // A v2 database, as Stage 0 wrote it before hostId existed.
    const v2 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v2.version(2).stores({
      entities: 'id, kind, updatedAt, parentId',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
    });
    const note = (id: string, content = '') => ({
      id,
      kind: 'note',
      parentId: null,
      content,
      props: {},
      linkOrigin: null,
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
      deleteCause: null,
      plainText: '',
    });
    await v2.table('entities').bulkAdd([
      note('A', bodyWithChips(['R', 'B'])),
      note('B'),
      { ...note('R'), kind: 'relation', linkOrigin: 'explicit' },
      { ...note('API'), kind: 'relation', linkOrigin: 'explicit' }, // no chip anywhere
    ]);
    await v2.table('roles').bulkAdd([
      { id: 'r1', relationId: 'R', targetId: 'A', targetBlockId: null, roleName: 'claim', sortOrder: 0 },
      { id: 'r2', relationId: 'R', targetId: 'B', targetBlockId: null, roleName: 'target', sortOrder: 1 },
      { id: 'r3', relationId: 'API', targetId: 'B', targetBlockId: null, roleName: 'source', sortOrder: 0 },
      { id: 'r4', relationId: 'API', targetId: 'A', targetBlockId: null, roleName: 'target', sortOrder: 1 },
    ]);
    v2.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange });
    await store.init();
    const backend = store['backend'] as DexieBackend;
    const rows = new Map((await backend.allEntityRows()).map((row) => [row.id, row.hostId]));
    expect(rows.get('R')).toBe('A'); // from the chip, though no slot is named 'source'
    expect(rows.get('API')).toBe('B'); // no chip: falls back to the 'source' slot
    expect(rows.get('A')).toBeUndefined(); // notes are untouched

    const result = await store.saveContent('A', (await store.getEntity('A'))!.content);
    expect(result.created).toEqual([]);
    expect(result.remapped).toEqual([]);
    // The API-made relation is never exposed with the internal column.
    expect(await store.getEntity('API')).not.toHaveProperty('hostId');
  });
});

describe('IndexedDbStore: schema v3 -> v4 (link names for bodies saved before them)', () => {
  const tables = {
    entities: 'id, kind, updatedAt, parentId, hostId',
    roles: 'id, relationId, targetId, [relationId+targetId]',
    views: 'id, viewType',
    placements: '[viewId+entityId], viewId, entityId',
  };
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind: 'note',
    parentId: null,
    content: '',
    props: {},
    linkOrigin: null,
    createdAt: 1,
    updatedAt: 7,
    deletedAt: null,
    deleteCause: null,
    hostId: null,
    plainText: '',
    ...extra,
  });

  test('init derives them once, without re-dating them', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-link-names';
    // A v3 database, as T1.1 wrote it: chips read as no text.
    const v3 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v3.version(3).stores(tables);
    await v3.table('entities').bulkAdd([
      row('A', { content: bodyWithChips(['R', 'B']), plainText: 'see' }),
      row('B', { title: 'Beta' }),
      row('R', { kind: 'relation', linkOrigin: 'inline', hostId: 'A' }),
    ]);
    await v3.table('roles').bulkAdd([
      { id: 'r1', relationId: 'R', targetId: 'A', targetBlockId: null, roleName: 'source', sortOrder: 0 },
      { id: 'r2', relationId: 'R', targetId: 'B', targetBlockId: null, roleName: 'target', sortOrder: 1 },
    ]);
    v3.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    const a = (await store.getEntity('A'))!;
    expect(a.plainText).toBe('see Beta');
    expect(a.updatedAt).toBe(7);
    expect((await store.listEntities({ search: 'beta' })).map((e) => e.id).sort()).toEqual(['A', 'B']);
    // Its chip targets are indexed too: a rename reaches A even with only the chip pointing at B.
    await store.unlinkRole('r2');
    await store.patchEntity('B', { title: 'Gamma' });
    expect((await store.getEntity('A'))!.plainText).toBe('see Gamma');
    expect((await store.getEntity('A'))!.updatedAt).toBe(7);
    store.close();

    // Once: a later start doesn't derive every body again (it would cost a full scan each time).
    const raw = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    raw.version(5).stores({ ...tables, entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets', meta: 'key' });
    await raw.table('entities').update('A', { plainText: 'left alone' });
    raw.close();
    const again = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await again.init();
    expect((await again.getEntity('A'))!.plainText).toBe('left alone');
    again.close();
  });
});

describe('IndexedDbStore: names stored before they were cut (link names 2)', () => {
  test('init shortens every text a huge name was read into, once, without re-dating it', async () => {
    const options = { dbName: 'axiomforge-huge-names', indexedDB: new IDBFactory(), IDBKeyRange, staging: null };
    const empty = new IndexedDbStore(options);
    await empty.init();
    empty.close();
    const raw = new Dexie(options.dbName, options);
    await raw.open();
    await raw.table('entities').bulkAdd(hugeNameRows());
    await raw.table('meta').put({ key: 'linkNamesVersion', value: 2 });
    raw.close();
    await expectHugeNamesCut(() => new IndexedDbStore(options));
  });
});

describe('IndexedDbStore: schema v7 -> v8 (UI settings, T1.8)', () => {
  test('a database from before keeps its notes, has no settings, and keeps one from then on', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-ui-state';
    const v7 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v7.version(7).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
      summaries: 'id',
    });
    await v7.table('entities').add({
      id: 'A', kind: 'note', title: 'Alpha', parentId: null, content: '', props: {}, createdAt: 1, updatedAt: 1,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [],
    });
    await v7.table('summaries').add({ id: 'A', kind: 'note', title: 'Alpha', updatedAt: 1, deleted: false, inline: false });
    await v7.table('meta').put({ key: 'linkNamesVersion', value: 4 });
    v7.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    expect((await store.getEntity('A'))?.title).toBe('Alpha');
    expect(await store.getUiState('centerView')).toBeNull();
    await store.setUiState('centerView', 'whiteboard');
    store.close();
    const reopened = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    expect(await reopened.getUiState('centerView')).toBe('whiteboard');
    reopened.close();
  });

  test('v8 -> v9: what is there has no stamp, so what was staged before the reload is written over it; stamps go with the entity', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-stamps';
    const v8 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v8.version(8).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
      summaries: 'id',
      uiState: 'key',
    });
    await v8.table('entities').add({
      id: 'A', kind: 'note', title: 'Alpha', parentId: null, content: '', props: {}, createdAt: 1, updatedAt: 1,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [],
    });
    await v8.table('summaries').add({ id: 'A', kind: 'note', title: 'Alpha', updatedAt: 1, deleted: false, inline: false });
    await v8.table('views').add({ id: 'V', viewType: 'whiteboard', title: 'Board', queryJson: '{}' });
    const at = (x: number) => ({ viewId: 'V', entityId: 'A', x, y: 0, styleJson: '{}' });
    await v8.table('placements').add(at(1));
    await v8.table('uiState').add({ key: 'centerView', value: '"editor"' });
    v8.close();

    const staging = memoryKeyValue();
    const open = () => new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging });
    const going = open();
    stopAnswering(going);
    void going.setPlacements('V', [{ entityId: 'A', placement: at(2) }]);
    void going.setUiState('centerView', 'whiteboard');
    const store = open();
    await store.init();
    expect(await store.getPlacements('V')).toMatchObject([at(2)]);
    expect(await store.getUiState('centerView')).toBe('whiteboard');
    const raw = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    await raw.open();
    expect(await raw.table('placementStamps').count()).toBe(1);
    await store.deleteEntity('A');
    await store.purgeEntities(['A']);
    expect(await raw.table('placementStamps').count()).toBe(0);
    raw.close();
    store.close();
  });

  test('a setting stored as text that is not JSON reads as unset', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-ui-state-bad';
    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    store.close();
    const raw = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    raw.version(8).stores({ uiState: 'key' });
    await raw.table('uiState').put({ key: 'centerView', value: '{not json' });
    raw.close();
    const reopened = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await reopened.init();
    expect(await reopened.getUiState('centerView')).toBeNull();
    reopened.close();
  });
});

describe('IndexedDbStore: schema v6 -> v7 (light rows know a plain link)', () => {
  test('links made before the upgrade are left out of the list too', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-bare-links';
    const v6 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v6.version(6).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
      summaries: 'id',
    });
    const rows = [
      { id: 'A', kind: 'note', linkOrigin: null, title: 'Alpha' },
      { id: 'L', kind: 'relation', linkOrigin: 'inline' },
      { id: 'R', kind: 'relation', linkOrigin: 'explicit' },
    ];
    await v6.table('entities').bulkAdd(
      rows.map((row) => ({
        parentId: null, content: '', props: {}, createdAt: 1, updatedAt: 1, deletedAt: null, deleteCause: null,
        hostId: null, plainText: '', linkTargets: [], ...row,
      })),
    );
    await v6.table('summaries').bulkAdd(rows.map(({ id, kind, title }) => ({ id, kind, title, firstLine: '', updatedAt: 1, deleted: false })));
    await v6.table('meta').put({ key: 'linkNamesVersion', value: 4 }); // init has nothing to rewrite
    v6.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id).sort()).toEqual(['A', 'R']);
    expect((await store.listSummaries()).map((s) => s.id).sort()).toEqual(['A', 'L', 'R']);
    store.close();
  });
});

describe('IndexedDbStore: schema v5 -> v6 (light rows for lists)', () => {
  test('the rows that exist are listed right after the upgrade, deleted ones are not', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-summaries';
    const v5 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v5.version(5).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
    });
    const row = (id: string, extra: Record<string, unknown>) => ({
      id, kind: 'note', parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 1,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], ...extra,
    });
    await v5.table('entities').bulkAdd([
      row('A', { title: 'Alpha', updatedAt: 3, plainText: 'body' }),
      row('B', { plainText: 'first line\nsecond', updatedAt: 5 }),
      row('C', { title: 'Gone', deletedAt: 9, deleteCause: 'user' }),
    ]);
    await v5.table('meta').put({ key: 'linkNamesVersion', value: 4 }); // init has nothing to rewrite
    v5.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    expect(await store.listSummaries()).toEqual([
      { id: 'B', kind: 'note', name: 'first line', titled: false, createdAt: 1, updatedAt: 5, pinnedAt: null, folderId: null },
      { id: 'A', kind: 'note', name: 'Alpha', titled: true, createdAt: 1, updatedAt: 3, pinnedAt: null, folderId: null },
    ]);

    // A permanent delete takes the light row too: a hidden one would keep the note's title.
    await store.purgeEntities(['C']);
    store.close();
    const raw = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    await raw.open();
    expect((await raw.table('summaries').toArray()).map((s) => s.id).sort()).toEqual(['A', 'B']);
    raw.close();
  });
});

describe('IndexedDbStore: schema v9 -> v10 (creation dates and pins in the list)', () => {
  test('the rows that exist are listed with their creation dates, unpinned, and can be pinned', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-pins';
    const v9 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v9.version(9).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
      summaries: 'id',
      uiState: 'key',
      placementStamps: '[viewId+entityId], entityId',
    });
    await v9.table('entities').put({
      id: 'A', kind: 'note', title: 'Alpha', parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 2, updatedAt: 3,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], titleStamp: 1,
    });
    await v9.table('summaries').put({ id: 'A', kind: 'note', title: 'Alpha', updatedAt: 3, deleted: false, inline: false });
    await v9.table('meta').put({ key: 'linkNamesVersion', value: 4 });
    v9.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    const alpha = { id: 'A', kind: 'note' as const, name: 'Alpha', titled: true, createdAt: 2, updatedAt: 3, folderId: null };
    expect(await store.listSummaries()).toEqual([{ ...alpha, pinnedAt: null }]);
    expect(await store.setPinned('A', true)).toBe(true);
    expect(await store.listSummaries()).toEqual([{ ...alpha, pinnedAt: expect.any(Number) }]);
    store.close();
  });
});

describe('IndexedDbStore: schema v10 -> v11 (folders)', () => {
  test('the rows that exist are in no folder, and can be put in one', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-folders';
    const v10 = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    v10.version(10).stores({
      entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
      meta: 'key',
      summaries: 'id',
      uiState: 'key',
      placementStamps: '[viewId+entityId], entityId',
    });
    await v10.table('entities').put({
      id: 'A', kind: 'note', title: 'Alpha', parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 2, updatedAt: 3,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', linkTargets: [], titleStamp: 1, pinnedAt: 4,
    });
    await v10.table('summaries').put({ id: 'A', kind: 'note', title: 'Alpha', createdAt: 2, updatedAt: 3, pinnedAt: 4, deleted: false, inline: false });
    await v10.table('meta').put({ key: 'linkNamesVersion', value: 4 });
    v10.close();

    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    const alpha = { id: 'A', kind: 'note' as const, name: 'Alpha', titled: true, createdAt: 2, updatedAt: 3, pinnedAt: 4 };
    expect(await store.listSummaries()).toEqual([{ ...alpha, folderId: null }]);
    expect(await store.listFolders()).toEqual([]);
    const folder = await store.createFolder({ name: 'Work' });
    await store.setFolder([{ id: 'A', folderId: folder.id }]);
    expect(await store.listSummaries()).toEqual([{ ...alpha, folderId: folder.id }]);
    expect(await store.deleteFolders([folder.id])).toEqual([{ id: 'A', from: folder.id, to: null }]);
    store.close();
  });
  // The store never leaves a note pointing at a deleted folder (its delete moves the Trash too); a
  // database changed by other means can. Restored, such a note goes to the top level, not out of sight.
  test('a note restored from the Trash whose folder is gone, behind the store’s back, goes to the top level', async () => {
    const factory = new IDBFactory();
    const name = 'axiomforge-folder-gone';
    const store = new IndexedDbStore({ dbName: name, indexedDB: factory, IDBKeyRange, staging: null });
    await store.init();
    const folder = await store.createFolder({ name: 'Work' });
    await store.upsertEntity({ id: 'A', kind: 'note', title: 'Alpha', content: '', props: {}, createdAt: 1, updatedAt: 1 });
    await store.setFolder([{ id: 'A', folderId: folder.id }]);
    await store.deleteEntity('A');
    const raw = new Dexie(name, { indexedDB: factory, IDBKeyRange });
    await raw.open();
    await raw.table('folders').update(folder.id, { deletedAt: 5 });
    raw.close();
    await store.restoreEntity('A');
    expect((await store.listSummaries()).map((e) => [e.id, e.folderId])).toEqual([['A', null]]);
    expect((await store.getEntity('A'))?.folderId).toBeNull();
    store.close();
  });
});
