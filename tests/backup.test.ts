// Backup files (src/store/backup.ts): moving a graph between the browser and desktop stores, reading
// bad files, and writers that race a restore. What every store must do is in the store contract.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { newId } from '../src/core/id';
import { textDoc } from '../src/core/tiptap';
import { BACKUP_VERSION, BackupError, backupFileName, describeBackup, parseBackup, type GraphBackup } from '../src/store/backup';
import { memoryKeyValue } from '../src/store/staging';
import { TauriSqliteStore, type SqliteTransport } from '../src/store/tauriSqliteStore';
import { buildSampleGraph, graphOf } from './backupGraph';
import { addEntity, newStore as newBrowserStore } from './helpers';
import { openRustDatabase, tempDatabaseDir } from './rustStore';

const dir = tempDatabaseDir();

async function newDesktopStore(wrap: (inner: SqliteTransport) => SqliteTransport = (t) => t): Promise<TauriSqliteStore> {
  const store = new TauriSqliteStore(wrap(openRustDatabase(join(dir, `${newId()}.sqlite`))), { staging: memoryKeyValue() });
  await store.init();
  return store;
}

const sampleFile = async () => {
  const store = await newBrowserStore();
  await buildSampleGraph(store);
  return JSON.stringify(await store.exportGraph());
};

describe('a backup moves between the platforms', () => {
  test('browser to desktop and back, with nothing missing', async () => {
    const browser = await newBrowserStore();
    await buildSampleGraph(browser);
    const first = await browser.exportGraph();
    const desktop = await newDesktopStore();
    await desktop.restoreGraph(parseBackup(JSON.stringify(first)));
    const second = await desktop.exportGraph();
    expect(graphOf(second)).toEqual(graphOf(first));
    const back = await newBrowserStore();
    await back.restoreGraph(parseBackup(JSON.stringify(second)));
    expect(graphOf(await back.exportGraph())).toEqual(graphOf(first));
  });

  test('half an emoji, which SQLite cannot store, costs that character and not the restore', async () => {
    const browser = await newBrowserStore();
    const id = await addEntity(browser, 'body \ud83d end', { title: 'title \ude00', props: { p: '\ud83d' } });
    const literal = await addEntity(browser, 'the text \\ud83d, and a whole 😀');
    const desktop = await newDesktopStore();
    await desktop.restoreGraph(parseBackup(JSON.stringify(await browser.exportGraph())));
    expect(await desktop.getEntity(id)).toMatchObject({ title: 'title �', plainText: 'body � end', props: { p: '�' } });
    expect((await desktop.getEntity(literal))!.content).toBe((await browser.getEntity(literal))!.content);
  });
});

describe('reading a backup file', () => {
  test('a file cut short anywhere is refused', async () => {
    const file = await sampleFile();
    for (let cut = 0; cut < file.length; cut += 97) expect(() => parseBackup(file.slice(0, cut))).toThrow(BackupError);
    expect(() => parseBackup(file.slice(0, -1))).toThrow(BackupError);
    expect(() => parseBackup(file)).not.toThrow();
  });

  test('another file, a newer version, and damaged rows are refused, each with its reason', async () => {
    const good = parseBackup(await sampleFile());
    const refuses = (change: object, reason: string) => expect(() => parseBackup(JSON.stringify({ ...good, ...change }))).toThrow(reason);
    for (const other of ['[]', 'null', '{"name":"package"}', '"text"']) expect(() => parseBackup(other)).toThrow('not an AxiomForge backup');
    refuses({ version: BACKUP_VERSION + 1 }, 'newer version');
    refuses({ version: '1' }, 'not an AxiomForge backup');
    refuses({ roles: undefined }, 'no roles');
    const [entity, ...rest] = good.entities;
    const withEntity = (change: object) => ({ entities: [{ ...entity, ...change }, ...rest] });
    refuses(withEntity({ kind: 'block' }), 'entities, row 1, has a wrong kind');
    refuses(withEntity({ content: { type: 'doc' } }), 'wrong content');
    refuses(withEntity({ createdAt: 'yesterday' }), 'wrong createdAt');
    refuses(withEntity({ deleteCause: 'other' }), 'wrong deleteCause');
    refuses(withEntity({ pinnedAt: 'yes' }), 'wrong pinnedAt');
    refuses({ entities: [null] }, 'wrong row');
    refuses({ entities: [entity, ...good.entities] }, 'holds a row twice');
    refuses({ views: [{ ...good.views[0], viewType: 'calendar' }] }, 'wrong viewType');
  });

  test('a file of version 1, from before pins, is restored with nothing pinned', async () => {
    const good = parseBackup(await sampleFile());
    expect(good.entities.filter((e) => e.pinnedAt !== null)).toHaveLength(1);
    const entities = good.entities.map(({ pinnedAt: _pinnedAt, folderId: _folderId, ...entity }) => entity);
    const { folders: _folders, ...rest } = good;
    const old = parseBackup(JSON.stringify({ ...rest, version: 1, entities }));
    expect(old).toEqual({ ...good, folders: [], entities: good.entities.map((entity) => ({ ...entity, pinnedAt: null, folderId: null })) });
    for (const store of [await newBrowserStore(), await newDesktopStore()]) {
      await store.restoreGraph(old);
      expect((await store.listSummaries()).filter((s) => s.pinnedAt !== null)).toEqual([]);
    }
  });

  test('a file of version 2, from before folders, is restored with none; from version 3 on, folders are a must', async () => {
    const good = parseBackup(await sampleFile());
    expect(good.folders.map((f) => [f.name, f.deletedAt !== null]).sort()).toEqual([['Inner', false], ['Old', true], ['Work', false]]);
    expect(good.entities.filter((e) => e.folderId !== null)).toHaveLength(3);
    const entities = good.entities.map(({ folderId: _folderId, ...entity }) => entity);
    const { folders: _folders, ...rest } = good;
    const old = parseBackup(JSON.stringify({ ...rest, version: 2, entities }));
    expect(old).toEqual({ ...good, folders: [], entities: good.entities.map((entity) => ({ ...entity, folderId: null })) });
    for (const store of [await newBrowserStore(), await newDesktopStore()]) {
      await store.restoreGraph(old);
      expect(await store.listFolders()).toEqual([]);
    }
    expect(() => parseBackup(JSON.stringify({ ...rest, version: 3 }))).toThrow('it has no folders');
    const folder = good.folders[0];
    expect(() => parseBackup(JSON.stringify({ ...good, folders: [{ ...folder, name: 3 }] }))).toThrow('folders, row 1, has a wrong name');
    expect(() => parseBackup(JSON.stringify({ ...good, folders: [folder, folder] }))).toThrow('holds a row twice');
    expect(parseBackup(JSON.stringify({ ...good, folders: [{ ...folder, name: ' ' }] })).folders[0].name).toBe('Folder');
  });

  test('the file name and the summary', () => {
    expect(backupFileName(new Date(2026, 0, 2, 3, 4))).toBe('axiomforge-backup-2026-01-02-0304.json');
    const entity = (kind: string, deleteCause: string | null = null) => ({ kind, deletedAt: deleteCause && 1, deleteCause });
    const say = (...entities: object[]) => describeBackup({ entities } as unknown as GraphBackup);
    expect(say(entity('note'), entity('relation'), entity('relation'), entity('relation', 'chip'))).toBe('1 note and 2 relations');
    expect(say(entity('note', 'user'))).toBe('0 notes, 0 relations and 1 item in the Trash');
  });
});

describe('writers that race a restore', () => {
  test('a note saved after the restore looked, and before it commits, is never replaced', async () => {
    const backup = parseBackup(await sampleFile());
    const path = join(dir, `${newId()}.sqlite`);
    const other = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await other.init();
    const inner = openRustDatabase(path);
    let mine: string | null = null;
    const store = new TauriSqliteStore(
      {
        async call(request) {
          if (request.op === 'commit' && request.writes.entities.length > 0 && !mine) mine = await addEntity(other, 'typed meanwhile');
          return inner.call(request);
        },
        close: () => inner.close?.(),
      },
      { staging: memoryKeyValue() },
    );
    await store.init();
    await expect(store.restoreGraph(backup)).rejects.toBeInstanceOf(BackupError);
    expect((await store.listEntities({ includeDeleted: true })).map((e) => e.id)).toEqual([mine!]);
  });

  test('a write the database refuses restores nothing', async () => {
    const store = await newDesktopStore();
    const backup = parseBackup(await sampleFile());
    const before = graphOf(await store.exportGraph());
    const bad = { ...backup, entities: [...backup.entities, { ...backup.entities[0], id: 'bad', kind: 'block' as 'note', content: textDoc('x') }] };
    await expect(store.restoreGraph(bad)).rejects.toThrow('SQLite store');
    expect(graphOf(await store.exportGraph())).toEqual(before);
  });
});
