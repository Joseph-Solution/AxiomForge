// TauriSqliteStore (Stage 1): the shared IGraphStore contract on the Rust SQLite crate, plus what
// only this adapter has: optimistic concurrency between two stores on one database file.

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { newId } from '../src/core/id';
import { chipNode, textDoc, textNode } from '../src/core/tiptap';
import { memoryKeyValue } from '../src/store/staging';
import { TauriSqliteStore, type SqliteTransport } from '../src/store/tauriSqliteStore';
import { addEntity, bodyWithChips, expectHugeNamesCut, hugeNameRows, stopAnswering, typeLink } from './helpers';
import { openRustDatabase, tempDatabaseDir } from './rustStore';
import { describeStoreContract } from './storeContract';

const dir = tempDatabaseDir();

function newProfile() {
  const path = join(dir, `${newId()}.sqlite`);
  const staging = memoryKeyValue(); // the webview's localStorage: staged edits survive a reload
  return { staging: { storage: staging, key: 'axiomforge:staged:sqlite' }, open: () => new TauriSqliteStore(openRustDatabase(path), { staging }) };
}

/** In memory: the same Rust code and schema, with no file to create, or to sync to disk on close. */
const newThrowaway = () => new TauriSqliteStore(openRustDatabase(':memory:'), { staging: memoryKeyValue() });

describeStoreContract({ name: 'TauriSqliteStore', newProfile, newThrowaway });

describe('TauriSqliteStore: concurrent writers on one database', () => {
  test('a write computed from a stale snapshot is recomputed, not lost', async () => {
    const profile = newProfile();
    const a = profile.open();
    const b = profile.open();
    await a.init();
    await b.init();
    const x = await addEntity(a, 'X');
    const y = await addEntity(a, 'Y');

    // Interleave two stores' writes on the same relation: each patchRole reads, then commits.
    const rel = await a.createRelation({ roles: [{ targetId: x, roleName: 'one' }] });
    await Promise.all([
      a.linkRole({ relationId: rel.id, targetId: y, roleName: 'two' }),
      b.linkRole({ relationId: rel.id, targetId: x, roleName: 'three' }),
    ]);
    const roles = await a.getRelationRoles(rel.id);
    expect(roles.map((r) => r.roleName).sort()).toEqual(['one', 'three', 'two']);
    // Both appends computed max(sortOrder) + 1; the retried one saw the other's slot.
    expect(new Set(roles.map((r) => r.sortOrder)).size).toBe(3);
    a.close();
    b.close();
  });

  test('the views seeded by init are not duplicated by a second store', async () => {
    const profile = newProfile();
    const a = profile.open();
    const b = profile.open();
    await Promise.all([a.init(), b.init()]);
    expect(await a.listViews()).toHaveLength(1);
    a.close();
    b.close();
  });
});

describe('TauriSqliteStore: link names for bodies saved before them', () => {
  test('init derives them once, re-indexes them for search, and keeps their dates', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    // Rows as T1.1 wrote them: chips read as no text, and no link-name version in the meta.
    const raw = openRustDatabase(path);
    const row = (id: string, extra: Record<string, unknown> = {}) => ({
      id, kind: 'note', parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 7,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', ...extra,
    });
    const reply = await raw.call({
      op: 'commit',
      expectedVersion: null,
      writes: {
        entities: [
          row('A', { content: bodyWithChips(['R', 'B']), plainText: 'see' }),
          row('B', { title: 'Beta' }),
          row('R', { kind: 'relation', linkOrigin: 'inline', hostId: 'A' }),
        ] as never,
        roles: [
          { id: 'r1', relationId: 'R', targetId: 'A', targetBlockId: null, roleName: 'source', sortOrder: 0 },
          { id: 'r2', relationId: 'R', targetId: 'B', targetBlockId: null, roleName: 'target', sortOrder: 1 },
        ],
        deletedEntities: [],
        deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], folders: [], deletedFolders: [], entityFolders: [], meta: [],
      },
    });
    expect(reply.ok).toBe(true);
    raw.close?.();

    const store = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await store.init();
    const a = (await store.getEntity('A'))!;
    expect(a.plainText).toBe('see Beta');
    expect(a.updatedAt).toBe(7);
    // Through the index: "beta" is 4 characters, so the trigram index answers it.
    expect((await store.listEntities({ search: 'see beta' })).map((e) => e.id)).toEqual(['A']);
    store.close();
  });

  test('a database from an earlier T1.2 build (link names 1) gets its chip targets indexed', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    // Link names already derived, but no linkTargets: renames were found through the link's slots.
    const raw = openRustDatabase(path);
    const row = (id: string, extra: Record<string, unknown> = {}) => ({
      id, kind: 'note', parentId: null, content: '', props: {}, linkOrigin: null, createdAt: 1, updatedAt: 7,
      deletedAt: null, deleteCause: null, hostId: null, plainText: '', ...extra,
    });
    const reply = await raw.call({
      op: 'commit',
      expectedVersion: null,
      writes: {
        entities: [
          row('A', { content: bodyWithChips(['R', 'B']), plainText: 'see Beta' }),
          row('B', { title: 'Beta' }),
          row('R', { kind: 'relation', linkOrigin: 'inline', hostId: 'A' }),
        ] as never,
        roles: [
          { id: 'r1', relationId: 'R', targetId: 'A', targetBlockId: null, roleName: 'source', sortOrder: 0 },
          { id: 'r2', relationId: 'R', targetId: 'B', targetBlockId: null, roleName: 'target', sortOrder: 1 },
        ],
        deletedEntities: [],
        deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], folders: [], deletedFolders: [], entityFolders: [],
        meta: [{ key: 'linkNamesVersion', value: 1 }],
      },
    });
    expect(reply.ok).toBe(true);
    raw.close?.();

    const store = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await store.init();
    await store.unlinkRole('r2'); // only the chip still points at B now
    await store.patchEntity('B', { title: 'Gamma' });
    expect((await store.getEntity('A'))!.plainText).toBe('see Gamma');
    expect((await store.getEntity('A'))!.updatedAt).toBe(7);
    store.close();
  });
});

describe('TauriSqliteStore: reads while saves keep landing', () => {
  test('a commit before every request never makes a read fail, however many links it returns', async () => {
    // A title saves on every keystroke, while the Inspector and the whiteboard load.
    const path = join(dir, `${newId()}.sqlite`);
    const other = openRustDatabase(path);
    const inner = openRustDatabase(path);
    let busy = false;
    let requests = 0;
    const transport: SqliteTransport = {
      async call(request) {
        requests++;
        if (busy) {
          const writes = { entities: [], deletedEntities: [], roles: [], deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], folders: [], deletedFolders: [], entityFolders: [] };
          const saved = await other.call({ op: 'commit', expectedVersion: null, writes: { ...writes, meta: [{ key: 'test', value: requests }] } });
          expect(saved.ok).toBe(true);
        }
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging: memoryKeyValue() });
    await store.init();
    const hub = await addEntity(store, '', { title: 'Hub' });
    const links: string[] = [];
    for (let i = 0; i < 30; i++) links.push((await typeLink(store, await addEntity(store, ''), hub)).id);
    const [view] = await store.listViews();

    await store.savePlacement({ viewId: view.id, entityId: hub, x: 0, y: 0, styleJson: '{}' });

    busy = true;
    const reads: Array<[name: string, read: () => Promise<unknown>]> = [
      ['getEntity', () => store.getEntity(hub)],
      ['getEntityRelations', async () => expect(await store.getEntityRelations(hub)).toHaveLength(30)],
      ['getRelationRoles', async () => expect(await store.getRelationRoles(links[0])).toHaveLength(2)],
      ['getRelations', async () => expect(await store.getRelations(links)).toHaveLength(30)],
      ['listSummaries', () => store.listSummaries()],
      ['listSummaries(skipBareLinks)', () => store.listSummaries({ skipBareLinks: true })],
      ['listEntities', () => store.listEntities()],
      ['listTrash', () => store.listTrash()],
      ['exportGraph', () => store.exportGraph()],
      ['listViews', () => store.listViews()],
      ['getPlacements', () => store.getPlacements(view.id)],
      ['getBoard', async () => expect((await store.getBoard(view.id)).relations).toHaveLength(30)],
    ];
    for (const [name, read] of reads) {
      requests = 0;
      await read();
      expect([name, requests]).toEqual([name, 1]);
    }
    store.close();
    other.close?.();
  });
});

describe('TauriSqliteStore: UI settings beside graph writes (T1.8)', () => {
  test('a setting written while a graph write is under way never makes that write start over', async () => {
    // A pan is written while a title saves: the save read its snapshot before the pan landed.
    const path = join(dir, `${newId()}.sqlite`);
    const other = openRustDatabase(path);
    const inner = openRustDatabase(path);
    let panning = false;
    const ops: string[] = [];
    const transport: SqliteTransport = {
      async call(request) {
        ops.push(request.op);
        if (panning && request.op === 'commit') {
          const panned = await other.call({ op: 'setUiState', key: 'viewport:v1', value: JSON.stringify({ x: ops.length, y: 0, k: 1 }), stamp: 1, ifNewer: false });
          expect(panned.ok).toBe(true);
        }
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging: memoryKeyValue() });
    await store.init();
    const a = await addEntity(store, 'A');
    panning = true;
    ops.length = 0;
    await store.patchEntity(a, { title: 'Renamed' });
    expect(ops.filter((op) => op === 'commit')).toHaveLength(1);
    panning = false;
    expect((await store.getEntity(a))?.title).toBe('Renamed');
    expect(await store.getUiState('viewport:v1')).toMatchObject({ y: 0, k: 1 });
    store.close();
    other.close?.();
  });

  test('settings land in call order even when the transport would deliver an earlier one late', async () => {
    // Each call is its own IPC request; nothing in Tauri promises they reach Rust in the order sent.
    const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
    let lateFirst = true;
    const transport: SqliteTransport = {
      async call(request) {
        if (request.op === 'setUiState' && lateFirst) {
          lateFirst = false;
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging: memoryKeyValue() });
    await store.init();
    await Promise.all([store.setUiState('centerView', 'whiteboard'), store.setUiState('centerView', 'editor')]);
    expect(await store.getUiState('centerView')).toBe('editor');
    store.close();
  });

  test('a setting stored as text that is not JSON reads as unset', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const raw = openRustDatabase(path);
    expect((await raw.call({ op: 'setUiState', key: 'centerView', value: '{not json', stamp: 1, ifNewer: false })).ok).toBe(true);
    const store = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await store.init();
    expect(await store.getUiState('centerView')).toBeNull();
    store.close();
    raw.close?.();
  });
});

describe('TauriSqliteStore: names stored before they were cut (link names 2)', () => {
  test('init shortens every text a huge name was read into, once, without re-dating it', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const raw = openRustDatabase(path);
    const reply = await raw.call({
      op: 'commit',
      expectedVersion: null,
      writes: {
        entities: hugeNameRows() as never,
        roles: [], deletedEntities: [], deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], folders: [], deletedFolders: [], entityFolders: [],
        meta: [{ key: 'linkNamesVersion', value: 2 }],
      },
    });
    expect(reply.ok).toBe(true);
    raw.close?.();
    const open = () => new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await expectHugeNamesCut(open);
  });
});

describe('TauriSqliteStore: loops whose notes kept old names (link names 3)', () => {
  test('init re-derives them once, without re-dating them', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const raw = openRustDatabase(path);
    const chip = (targetId: string) => ({ type: 'relationLink', attrs: { relationId: `to-${targetId}`, targetId } });
    const line = (...content: unknown[]) => ({ type: 'paragraph', content });
    const text = (value: string) => ({ type: 'text', text: value });
    const row = (id: string, lines: unknown[], plainText: string, linkTargets: string[]) => ({
      id, kind: 'note', parentId: null, content: JSON.stringify({ type: 'doc', content: lines }), props: {}, linkOrigin: null,
      createdAt: 1, updatedAt: 7, deletedAt: null, deleteCause: null, hostId: null, plainText, linkTargets,
    });
    const reply = await raw.call({
      op: 'commit',
      expectedVersion: null,
      writes: {
        // B's second line closed the loop C → A → B → C; C still reads A as it was named before.
        entities: [
          row('A', [line(chip('B'), text(' a'))], 'b a', ['B']),
          row('B', [line(text('b')), line(chip('C'))], 'b\nc', ['C']),
          row('C', [line(chip('A'), text(' c'))], 'b a c', ['A']),
        ] as never,
        roles: [], deletedEntities: [], deletedRoles: [], views: [], deletedViews: [], placements: [], deletedPlacements: [], placementStamps: [], folders: [], deletedFolders: [], entityFolders: [],
        meta: [{ key: 'linkNamesVersion', value: 3 }],
      },
    });
    expect(reply.ok).toBe(true);
    raw.close?.();
    const store = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    await store.init();
    const c = (await store.getEntity('C'))!;
    expect([c.plainText, c.updatedAt]).toEqual(['a c', 7]);
    expect(await store.listSummaries({ search: 'b a' })).toHaveLength(1); // A's own text only
    store.close();
  });
});

describe('TauriSqliteStore: the cost of a rename', () => {
  test('re-deriving the notes that link to it takes the same few store calls for 1 or 60 of them', async () => {
    // Each store call is an IPC round trip in the app, and a title saves on every keystroke.
    const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
    let calls = 0;
    const counting: SqliteTransport = { call: (request) => (calls++, inner.call(request)), close: () => inner.close?.() };
    const store = new TauriSqliteStore(counting, { staging: memoryKeyValue() });
    await store.init();
    const callsToRename = async (linking: number) => {
      const target = await addEntity(store, '', { title: 'Target' });
      for (let i = 0; i < linking; i++) await typeLink(store, await addEntity(store, ''), target);
      calls = 0;
      await store.patchEntity(target, { title: `Renamed ${linking}` });
      return calls;
    };
    const one = await callsToRename(1);
    const many = await callsToRename(60);
    expect(many).toBe(one);
    expect(many).toBeLessThanOrEqual(6);
    store.close();
  });
});

describe('TauriSqliteStore: the cost of saving untitled notes that link to each other (decision #98)', () => {
  // Every request is an IPC round trip in the app, and leaving a note waits for its save: a chain of
  // 1,000 notes took 1,003 requests and 1.3 s. Their number isn't all: a network of 5,000 notes took
  // 19, and loaded every body.
  const FAR = 'the-body-of-another-note';

  /** `count` notes, each starting with `first(i)` and linking, on a line below, to `links(i)`. */
  const notesLinking = async (count: number, links: (i: number) => number[], chipFirst = false) => {
    const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
    const requests: Array<{ op: string; reply: string }> = [];
    const listing: SqliteTransport = {
      async call(request) {
        const reply = await inner.call(request);
        requests.push({ op: request.op, reply: JSON.stringify(reply) });
        return reply;
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(listing, { staging: memoryKeyValue() });
    await store.init();
    const ids = await Promise.all(Array.from({ length: count }, (_, i) => addEntity(store, `Note ${i}`)));
    const bodies = new Map<number, (text: string, without?: number) => string>();
    for (const i of ids.keys()) {
      const made: Array<[string, string]> = [];
      for (const j of links(i)) made.push([(await store.createBinaryLink(ids[i], ids[j])).id, ids[j]]);
      const body = (text: string, without = 0) => {
        const chips = made.slice(without).map(([relationId, targetId]) => chipNode(relationId, targetId));
        return chipFirst ? textDoc([...chips, textNode(`Note ${i}`)], text) : textDoc(`Note ${i}`, chips, text);
      };
      bodies.set(i, body);
      await store.saveContent(ids[i], body(i < 5 ? 'near' : FAR));
    }
    const edit = async (i: number, text: string, without = 0) => {
      requests.length = 0;
      await store.saveContent(ids[i], bodies.get(i)!(text, without));
      return { ops: requests.map((r) => r.op), far: requests.filter((r) => r.reply.includes(FAR)).length };
    };
    return { store, ids, edit };
  };
  const chain = (count: number) => (i: number) => (i + 1 < count ? [i + 1] : []);

  test('ordinary text in the first note of a chain: the same few requests for 10 notes or 300, and no other body', async () => {
    const seen: string[][] = [];
    for (const count of [10, 300]) {
      const { store, edit } = await notesLinking(count, chain(count));
      const { ops, far } = await edit(0, 'edited');
      expect(far).toBe(0);
      expect(ops).not.toContain('followNameLinks'); // no name in sight runs through a link
      expect(ops.at(-1)).toBe('commit');
      seen.push(ops);
      store.close();
    }
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0].length).toBeLessThanOrEqual(5);
  }, 60_000);

  test('a link added or removed there, or names that run through links: one request follows them, however far', async () => {
    for (const [chipFirst, links] of [[false, chain], [true, chain], [true, (count: number) => (i: number) => [(i + 1) % count, (i * 7 + 3) % count]]] as const) {
      const seen: string[][] = [];
      for (const count of [20, 200]) {
        const { store, edit } = await notesLinking(count, links(count), chipFirst);
        const ordinary = await edit(0, 'edited');
        const unlinked = chipFirst ? null : await edit(0, 'edited', 1);
        const linked = chipFirst ? null : await edit(0, 'edited');
        for (const { ops, far } of [ordinary, unlinked, linked].flatMap((e) => e ?? [])) {
          // No more than the bodies it links to: in the ring, note 0 links to 1 and 3, both near.
          expect(far).toBe(0);
          expect(ops.filter((op) => op === 'followNameLinks').length).toBeLessThanOrEqual(1);
          seen.push([String(chipFirst), ...ops]);
        }
        if (chipFirst) expect(ordinary.ops).toContain('followNameLinks');
        else expect(unlinked!.ops).toContain('followNameLinks');
        store.close();
      }
      expect(seen.slice(seen.length / 2)).toEqual(seen.slice(0, seen.length / 2));
    }
  }, 60_000);
});

describe('TauriSqliteStore: what cards send over IPC (decision #99)', () => {
  test('moving cards, and the reload after it, transfer the same for empty notes and for long ones', async () => {
    const sizes: number[][] = [];
    for (const text of ['', 'long text '.repeat(2000)]) {
      const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
      let bytes = 0;
      const ops: string[] = [];
      const counting: SqliteTransport = {
        async call(request) {
          const reply = await inner.call(request);
          ops.push(request.op);
          bytes += JSON.stringify(reply).length;
          return reply;
        },
        close: () => inner.close?.(),
      };
      const store = new TauriSqliteStore(counting, { staging: memoryKeyValue() });
      await store.init();
      const [view] = await store.listViews();
      const ids: string[] = [];
      for (let i = 0; i < 20; i++) ids.push(await addEntity(store, '', { title: `Card ${i}`, content: text && textDoc(text, text) }));
      const at = (x: number) => ids.map((entityId) => ({ entityId, placement: { viewId: view.id, entityId, x, y: 0, styleJson: '{}' } }));
      await store.setPlacements(view.id, at(1));
      const cost = async (call: () => Promise<unknown>) => {
        bytes = 0;
        await call();
        return bytes;
      };
      ops.length = 0;
      const move = await cost(() => store.setPlacements(view.id, at(2)));
      const board = await cost(() => store.getBoard(view.id));
      expect(ops).toEqual(['getPlacements', 'getExistingIds', 'commit', 'queryBoard']);
      sizes.push([move, board]);
      store.close();
    }
    const [[move, board], [moveLong, boardLong]] = sizes;
    expect(Math.abs(moveLong - move)).toBeLessThan(50); // the version and dates may have a digit more
    expect(boardLong - board).toBeLessThanOrEqual(20 * 700); // the start of each text, of 40,000 characters
    expect(boardLong).toBeGreaterThan(board);
  });

  test('a placement for a note that is gone for good is still refused, and one in the Trash still lands', async () => {
    const store = new TauriSqliteStore(openRustDatabase(join(dir, `${newId()}.sqlite`)), { staging: memoryKeyValue() });
    await store.init();
    const [view] = await store.listViews();
    const [here, trashed, gone] = [await addEntity(store, 'here'), await addEntity(store, 'trashed'), await addEntity(store, 'gone')];
    await store.deleteEntity(trashed);
    await store.deleteEntity(gone);
    await store.purgeEntities([gone]);
    const place = (entityId: string) => ({ entityId, placement: { viewId: view.id, entityId, x: 1, y: 1, styleJson: '{}' } });
    await expect(store.setPlacements(view.id, [place(here), place(gone)])).rejects.toThrow(/not found/);
    expect(await store.getPlacements(view.id)).toEqual([]);
    await store.setPlacements(view.id, [place(here), place(trashed)]);
    expect((await store.getPlacements(view.id)).map((p) => p.entityId).sort()).toEqual([here, trashed].sort());
    store.close();
  });
});

describe('TauriSqliteStore: the cost of loading a whiteboard (T1.11)', () => {
  test('one request for 1 card or for 100 cards with 200 links and hubs', async () => {
    // Each request is an IPC round trip in the app, and the board reloads after every write.
    const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
    let calls = 0;
    const counting: SqliteTransport = { call: (request) => (calls++, inner.call(request)), close: () => inner.close?.() };
    const store = new TauriSqliteStore(counting, { staging: memoryKeyValue() });
    await store.init();
    const viewId = (await store.listViews()).find((v) => v.viewType === 'whiteboard')!.id;
    const place = (entityId: string, x: number) => store.savePlacement({ viewId, entityId, x, y: 0, styleJson: '{}' });
    const callsToLoad = async () => {
      calls = 0;
      const board = await store.getBoard(viewId);
      return { calls, cards: board.entities.length, relations: board.relations.length };
    };

    await place(await addEntity(store, 'First'), 0);
    expect(await callsToLoad()).toEqual({ calls: 1, cards: 1, relations: 0 });

    const notes = [(await store.getPlacements(viewId))[0].entityId];
    for (let i = 1; i < 100; i++) notes.push(await addEntity(store, `Card ${i}`));
    for (const [i, id] of notes.entries()) {
      const [next, later] = [notes[(i + 1) % 100], notes[(i + 7) % 100]];
      const [one, two] = [await store.createBinaryLink(id, next), await store.createBinaryLink(id, later)];
      await store.saveContent(id, bodyWithChips([one.id, next], [two.id, later]));
      if (i > 0) await place(id, i * 10);
    }
    const hub = await store.createRelation({ roles: notes.slice(0, 3).map((targetId, i) => ({ targetId, roleName: `r${i}` })) });
    await store.createRelation({ roles: [{ targetId: hub.id, roleName: 'about' }, { targetId: notes[50], roleName: 'with' }] });
    expect(await callsToLoad()).toEqual({ calls: 1, cards: 100, relations: 202 });
    store.close();
  });
});

describe('TauriSqliteStore: the cost of changing many cards at once', () => {
  const cardCounts = [1, 10, 100];

  /** A store that lists its requests, and `count` notes placed on its whiteboard. */
  const boardOf = async (count: number) => {
    const inner = openRustDatabase(join(dir, `${newId()}.sqlite`));
    const ops: string[] = [];
    const listing: SqliteTransport = { call: (request) => (ops.push(request.op), inner.call(request)), close: () => inner.close?.() };
    const store = new TauriSqliteStore(listing, { staging: memoryKeyValue() });
    await store.init();
    const [view] = await store.listViews();
    const ids: string[] = [];
    for (let i = 0; i < count; i++) ids.push(await addEntity(store, `Card ${i}`));
    const at = (x: number) => ids.map((entityId, i) => ({ entityId, placement: { viewId: view.id, entityId, x, y: i, styleJson: '{}' } }));
    await store.setPlacements(view.id, at(0));
    const requests = async (call: () => Promise<unknown>) => {
      ops.length = 0;
      await call();
      return [...ops];
    };
    return { store, view, ids, at, requests };
  };

  test.each(cardCounts)('moving %i cards, undoing it and redoing it are three requests each', async (count) => {
    const { store, view, at, requests } = await boardOf(count);
    const three = ['getPlacements', 'getExistingIds', 'commit'];
    const [from, to] = [at(0), at(50)];
    const expecting = (now: typeof from, then: typeof from) => then.map((w, i) => ({ ...w, expect: now[i].placement }));
    const xs = async () => [...new Set((await store.getPlacements(view.id)).map((p) => p.x))];
    expect(await requests(() => store.setPlacements(view.id, to))).toEqual(three);
    expect(await xs()).toEqual([50]);
    expect(await requests(() => store.setPlacements(view.id, expecting(to, from)))).toEqual(three);
    expect(await xs()).toEqual([0]);
    expect(await requests(() => store.setPlacements(view.id, expecting(from, to)))).toEqual(three);
    expect(await xs()).toEqual([50]);
    store.close();
  });

  test.each(cardCounts)('taking %i cards off the board is two requests', async (count) => {
    const { store, view, ids, requests } = await boardOf(count);
    const ops = await requests(() => store.setPlacements(view.id, ids.map((entityId) => ({ entityId, placement: null }))));
    expect(ops).toEqual(['getPlacements', 'commit']);
    expect(await store.getPlacements(view.id)).toEqual([]);
    store.close();
  });

  test('deleting placed notes for good, and restoring a backup over placements, ask for no placement one by one', async () => {
    const { store, ids, requests } = await boardOf(20);
    const backup = await store.exportGraph();
    for (const id of ids) await store.deleteEntity(id);
    expect(await requests(() => store.purgeEntities(ids))).not.toContain('getPlacements');
    expect(await requests(() => store.restoreGraph(backup))).not.toContain('getPlacements');
    expect((await store.exportGraph()).placements).toHaveLength(20);
    store.close();
  });

  test('a move another window lands between init’s check of a staged one and its commit stays (I-12)', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const staging = memoryKeyValue();
    const gone = new TauriSqliteStore(openRustDatabase(path), { staging });
    const other = new TauriSqliteStore(openRustDatabase(path), { staging });
    await gone.init();
    await other.init();
    const [view] = await gone.listViews();
    const [a, b] = [await addEntity(gone, 'A'), await addEntity(gone, 'B')];
    const to = (entityId: string, x: number) => ({ entityId, placement: { viewId: view.id, entityId, x, y: 0, styleJson: '{}' } });
    stopAnswering(gone);
    void gone.setPlacements(view.id, [to(a, 7), to(b, 8)]);

    const inner = openRustDatabase(path);
    let commits = 0;
    const transport: SqliteTransport = {
      async call(request) {
        if (request.op === 'commit' && request.writes.placements.length > 0 && ++commits === 1) await other.setPlacements(view.id, [to(a, 50)]);
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging });
    await store.init();
    expect(commits).toBe(1); // refused, then computed again: nothing of the call is left to write
    expect(Object.fromEntries((await store.getPlacements(view.id)).map((p) => [p.entityId, p.x]))).toEqual({ [a]: 50 });
    store.close();
    other.close();
  });

  test('a title another window lands between init’s check of a staged one and its commit stays', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const staging = memoryKeyValue();
    const other = new TauriSqliteStore(openRustDatabase(path), { staging });
    await other.init();
    const id = await addEntity(other, 'A', { title: 'Loaded' });
    other.stageEdit({ entityId: id, title: 'Staged' });

    const inner = openRustDatabase(path);
    let commits = 0;
    const transport: SqliteTransport = {
      async call(request) {
        if (request.op === 'commit' && ++commits === 1) await other.patchEntity(id, { title: 'Newer' });
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging });
    await store.init();
    expect(commits).toBe(1); // refused; computed again, there was nothing left to write
    expect((await store.getEntity(id))!.title).toBe('Newer');
    store.close();
    other.close();
  });

  test('another window’s write during a move of 100 cards: the move starts over once, and both land', async () => {
    const path = join(dir, `${newId()}.sqlite`);
    const inner = openRustDatabase(path);
    const other = new TauriSqliteStore(openRustDatabase(path), { staging: memoryKeyValue() });
    let meanwhile: (() => Promise<unknown>) | null = null;
    const ops: string[] = [];
    const transport: SqliteTransport = {
      async call(request) {
        ops.push(request.op);
        const write = request.op === 'commit' ? meanwhile : null;
        if (write) {
          meanwhile = null;
          await write();
        }
        return inner.call(request);
      },
      close: () => inner.close?.(),
    };
    const store = new TauriSqliteStore(transport, { staging: memoryKeyValue() });
    await store.init();
    await other.init();
    const [view] = await store.listViews();
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) ids.push(await addEntity(store, `Card ${i}`));
    const at = (entityId: string, x: number) => ({ viewId: view.id, entityId, x, y: 0, styleJson: '{}' });
    await store.setPlacements(view.id, ids.map((entityId) => ({ entityId, placement: at(entityId, 0) })));

    meanwhile = () => other.patchEntity(ids[0], { title: 'Renamed' });
    ops.length = 0;
    await store.setPlacements(view.id, ids.map((entityId) => ({ entityId, placement: at(entityId, 1), expect: at(entityId, 0) })));
    expect(ops).toHaveLength(6); // three, twice
    expect((await store.getPlacements(view.id)).every((p) => p.x === 1)).toBe(true);
    expect((await store.getEntity(ids[0]))?.title).toBe('Renamed');

    // The other window moves one of the cards: the whole move is refused, and no card moves.
    meanwhile = () => other.savePlacement(at(ids[7], 99));
    const refused = await store
      .setPlacements(view.id, ids.map((entityId) => ({ entityId, placement: at(entityId, 2), expect: at(entityId, 1) })))
      .then(() => null, (error: unknown) => error);
    expect(refused).toMatchObject({ ids: [ids[7]] });
    expect((await store.getPlacements(view.id)).filter((p) => p.x !== 1).map((p) => [p.entityId, p.x])).toEqual([[ids[7], 99]]);
    store.close();
    other.close();
  });
});
