// The IGraphStore contract: behaviour every store adapter must show, written against the interface
// only. Each adapter runs it from its own test file with a harness (indexeddb-store.test.ts,
// sqlite-store.test.ts).
// Specified in docs/architecture/store-api.md and docs/architecture/lifecycle-rules.md.

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { END_OF_BODY, takeBlocks } from '../src/core/blockMove';
import { newId } from '../src/core/id';
import { blockNode, chipNode, docOf, extractChips, getDisplayName, textDoc, textNode } from '../src/core/tiptap';
import { ROLE_SOURCE, ROLE_TARGET, type Entity, type ViewPlacement } from '../src/core/types';
import { contentVersion } from '../src/core/version';
import {
  DEFAULT_WHITEBOARD_TITLE,
  EntityNotFoundError,
  FolderError,
  MemberError,
  MoveBlocksError,
  StateChangedError,
  type BoardContents,
  type BoardEntity,
  type EntityRelationsResult,
  type IGraphStore,
  type InitReport,
} from '../src/store/interface';
import { buildBoard, withHidden } from '../src/canvas/board';
import { flushPendingSaves, settleBeforeClose, stagePendingSaves } from '../src/editor/saveScheduler';
import type { GraphTx } from '../src/store/graphTx';
import type { StorageBackend } from '../src/store/backend';
import { addedMemberStep } from '../src/inspector/memberSteps';
import { UserNotice } from '../src/ui/notice';
import { UndoHistory } from '../src/ui/undoHistory';
import { TitleSaver } from '../src/workspace/titleSaver';
import { loadBoardData } from '../src/canvas/boardData';
import { BackupError, parseBackup } from '../src/store/backup';
import type { SyncKeyValue } from '../src/store/staging';
import { placementStep, type PlacementChange } from '../src/canvas/placementSteps';
import { describeRandomSequences } from './randomSequences';
import { buildSampleGraph, graphOf } from './backupGraph';
import { addEntity, bodyWithChips, duringLayoutRecovery, duringTitleRecovery, failWrite, keepStagedCopies, stopAnswering, stopClock, typeLink, type SeedableStore } from './helpers';

/** A store instance under test. `close()` releases it so the same profile can be opened again. */
export interface StoreUnderTest extends SeedableStore {
  close(): void;
}

export interface StoreHarness {
  /** Adapter name, shown in test titles. */
  name: string;
  /**
   * A fresh, empty, isolated storage location (a "browser profile" or database file). Each `open()`
   * returns a new store over the same data, so closing one and opening another simulates a reload.
   * `staging`: where those stores keep what they stage, and under which key.
   */
  newProfile(): { open(): StoreUnderTest; staging: { storage: SyncKeyValue; key: string } };
  /**
   * A store on an empty database that lasts only while it is open, for a test that makes hundreds of them
   * and never reloads one. Without it, `newProfile()` serves.
   */
  newThrowaway?(): StoreUnderTest;
}

/** Lets the change feed announce: it fires after commit, outside the write's call stack. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const note = (id: string, title: string): Entity => ({
  id,
  kind: 'note',
  title,
  content: '',
  props: {},
  createdAt: 0,
  updatedAt: 0,
});

/** What a board gets of an entity: no body, and of its text the first line and the rest, each cut at 300 characters. */
const onBoard = ({ id, kind, title, linkOrigin, updatedAt, deletedAt, plainText = '' }: Entity): BoardEntity => {
  const [line, ...rest] = plainText.split('\n');
  const cut = (text: string) => [...text].slice(0, 300).join('');
  return { id, kind, title, linkOrigin, updatedAt, deletedAt, plainText: rest.length > 0 ? `${cut(line)}\n${cut(rest.join('\n'))}` : cut(line) };
};

/**
 * The whiteboard's loader before T1.11, a few store calls per card: the reference `getBoard` must
 * match. Its relations come once per member they were found through, and its entities are whole.
 */
async function boardPerCard(store: IGraphStore, viewId: string): Promise<{ placements: ViewPlacement[]; entities: Entity[]; relations: EntityRelationsResult[] }> {
  const placements = await store.getPlacements(viewId);
  const entities: Entity[] = [];
  const relations: EntityRelationsResult[] = [];
  for (const { entityId } of placements) {
    const entity = await store.getEntity(entityId);
    if (!entity || entity.deletedAt != null) continue;
    entities.push(entity);
    relations.push(...(await store.getEntityRelations(entityId)));
    if (entity.kind === 'relation') relations.push({ relation: entity, roles: await store.getRelationRoles(entityId) });
  }
  const expanded = new Set(entities.map((e) => e.id));
  const unseen = (found: EntityRelationsResult[]) => [...new Set(found.map((r) => r.relation.id))].filter((id) => !expanded.has(id));
  let frontier = unseen(relations);
  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    for (const id of frontier) expanded.add(id);
    const found = (await Promise.all(frontier.map((id) => store.getEntityRelations(id)))).flat();
    relations.push(...found);
    frontier = unseen(found);
  }
  return { placements, entities, relations };
}

/** Only targets of block slots on placed relations carry their bodies. */
async function expectedBoard(store: IGraphStore, viewId: string): Promise<BoardContents> {
  const { placements, entities, relations } = await boardPerCard(store, viewId);
  const placed = new Set(placements.map(p => p.entityId));
  const bodies = new Set(relations.filter(r => placed.has(r.relation.id))
    .flatMap(r => r.roles.filter(slot => slot.targetBlockId).map(slot => slot.targetId)));
  const project = (e: Entity) => bodies.has(e.id) ? { ...onBoard(e), content: e.content } : onBoard(e);
  return {
    placements,
    entities: entities.map(project),
    relations: relations.map(({ relation, roles }) => ({
      relation: project(relation),
      roles: roles.map((role) => ({ ...role, target: role.target && project(role.target) })),
    })),
  };
}

/** A board's contents in a fixed order, each relation once, to compare two loaders. */
function sameOrder({ placements, entities, relations }: BoardContents) {
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const once = new Map(relations.map((r) => [r.relation.id, { ...r, roles: [...r.roles].sort(byId) }]));
  return {
    placements: [...placements].sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0)),
    entities: [...entities].sort(byId),
    relations: [...once.values()].sort((a, b) => byId(a.relation, b.relation)),
  };
}

export function describeStoreContract(harness: StoreHarness): void {
  const newStore = async (): Promise<StoreUnderTest> => {
    const store = harness.newProfile().open();
    await store.init();
    return store;
  };

  const throwawayStore = async (): Promise<StoreUnderTest> => {
    const store = harness.newThrowaway?.() ?? harness.newProfile().open();
    await store.init();
    return store;
  };

  const relationsOf = async (store: IGraphStore, id: string) =>
    (await store.getEntityRelations(id)).map((r) => r.relation.id);

  describe(`IGraphStore contract (${harness.name})`, () => {
    describeRandomSequences(harness, async (store, view) => {
      expect(sameOrder(await store.getBoard(view))).toEqual(sameOrder(await expectedBoard(store, view)));
    });

    describe('init & persistence', () => {
      test('seeds exactly one default whiteboard, idempotently across inits and reloads', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        await Promise.all([first.init(), first.init()]);
        first.close();
        const reloaded = profile.open();
        await reloaded.init();
        const views = await reloaded.listViews();
        expect(views).toHaveLength(1);
        expect(views[0]).toMatchObject({ viewType: 'whiteboard', title: DEFAULT_WHITEBOARD_TITLE, queryJson: '{}' });
      });

      test('entities, links, and placements survive a full reload', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Alpha');
        const b = await addEntity(store, 'Beta');
        const rel = await typeLink(store, a, b);
        const [view] = await store.listViews();
        await store.savePlacement({ viewId: view.id, entityId: a, x: 10, y: 20, styleJson: '' });
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        expect((await reloaded.listEntities({ kind: 'note' })).map((e) => e.id).sort()).toEqual([a, b].sort());
        expect((await reloaded.getEntityRelations(b)).map((r) => r.relation.id)).toEqual([rel.id]);
        expect(await reloaded.getPlacements(view.id)).toEqual([
          { viewId: view.id, entityId: a, x: 10, y: 20, width: null, height: null, styleJson: '{}' },
        ]);
      });
    });

    describe('entity CRUD', () => {
      test('upsert/get round-trip; createdAt kept, updatedAt stamped; internal columns hidden', async () => {
        const store = await newStore();
        const id = await addEntity(store, 'Hello world', { title: 'Greeting', createdAt: 5 });
        const first = await store.getEntity(id);
        expect(first).toMatchObject({ id, kind: 'note', title: 'Greeting', createdAt: 5, deletedAt: null });
        expect(first).toHaveProperty('plainText', 'Hello world'); // derived, shown read-only
        expect(first).not.toHaveProperty('deleteCause');
        expect(first).not.toHaveProperty('hostId');
        expect(first).not.toHaveProperty('titleStamp');

        await store.upsertEntity({ ...first!, content: textDoc('Changed'), createdAt: 999 });
        const second = await store.getEntity(id);
        expect(second!.createdAt).toBe(5);
        expect(second!.updatedAt).toBeGreaterThan(first!.updatedAt);
        expect(await store.getEntity('missing')).toBeNull();
      });

      test('timestamps are whole milliseconds, even from a fractional clock or createdAt', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const id = await addEntity(store, 'Fractions', { createdAt: 1700000000000.6 });
        const entity = (await store.getEntity(id))!;
        expect(entity.createdAt).toBe(1700000000001);
        expect(Number.isInteger(entity.updatedAt)).toBe(true);
      });

      test('list filters by kind and searches title + body text (all terms, case-insensitive)', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Graph theory notes', { title: 'Hypergraphs' });
        const b = await addEntity(store, 'Cooking pasta');
        const r = await store.createRelation({ title: 'Graph claim' });
        expect((await store.listEntities({ search: 'graph' })).map((e) => e.id).sort()).toEqual([a, r.id].sort());
        expect((await store.listEntities({ search: 'THEORY hyper' })).map((e) => e.id)).toEqual([a]);
        expect((await store.listEntities({ kind: 'relation' })).map((e) => e.id)).toEqual([r.id]);
        expect((await store.listEntities({ kind: 'note' })).map((e) => e.id).sort()).toEqual([a, b].sort());
        expect(await store.listEntities({ search: 'nothing-matches' })).toEqual([]);
      });

      test('search is case-insensitive beyond ASCII, the same in every store', async () => {
        const store = await newStore();
        const eclair = await addEntity(store, 'pâtisserie', { title: 'Éclair' });
        await addEntity(store, 'other', { title: 'Plain' });
        expect((await store.listEntities({ search: 'éCL' })).map((e) => e.id)).toEqual([eclair]);
        expect((await store.listEntities({ search: 'PÂTISS' })).map((e) => e.id)).toEqual([eclair]);
      });

      test('search terms: short, quoted, and query-like terms match as plain substrings in every store', async () => {
        const store = await newStore();
        const quote = await addEntity(store, 'say "hi" now', { title: 'Quote' });
        const hill = await addEntity(store, 'high ground', { title: 'Hill' });
        const ids = async (search: string) => (await store.listEntities({ search })).map((e) => e.id).sort();
        expect(await ids('hi')).toEqual([quote, hill].sort()); // under 3 characters: its own index
        expect(await ids('"hi"')).toEqual([quote]);
        expect(await ids('hi gro')).toEqual([hill]); // a short and a long term together
        expect(await ids('ow')).toEqual([quote]);
        expect(await ids('zz"')).toEqual([]);
        for (const odd of ['and(', 'near(hi', 'hi*', '"', "'", 'OR', '^hi', 'hi:x']) {
          expect(await store.listEntities({ search: odd })).toBeArray(); // never a query syntax error
        }
      });

      test('search finds exactly the rows that hold every term, for terms of 1, 2 and 3 characters in any script', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        // Few characters, so every pair turns up somewhere; a break keeps two characters apart.
        const alphabet = ['知', '识', '库', 'é', 'É', 'a', 'b', '"', '*', '-', '𠮷', '😀', ' ', '\n'];
        let seed = 7;
        const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
        const word = (length: number) => Array.from({ length }, () => alphabet[next(alphabet.length)]).join('');
        const ids: string[] = [];
        for (let i = 0; i < 60; i++) {
          const [title, body] = [word(next(4)), word(3 + next(10))];
          const id = await addEntity(store, '', title ? { title } : {});
          await store.saveContent(id, textDoc(...body.split('\n')));
          ids.push(id);
        }
        // Some change, and some go for good: the indexes follow.
        for (const id of ids.slice(0, 15)) await store.saveContent(id, textDoc(word(8).replaceAll('\n', ' ')));
        for (const id of ids.slice(15, 25)) await store.deleteEntity(id);
        await store.purgeEntities(ids.slice(15, 20));
        const expected = async (from: IGraphStore) => {
          const rows = (await from.listEntities()).map((e) => [e.id, `${e.title ?? ''}\n${e.plainText}`.toLowerCase()] as const);
          return (terms: string[]) => rows.filter(([, text]) => terms.every((term) => text.includes(term.toLowerCase()))).map(([id]) => id).sort();
        };
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        const holding = await expected(reloaded);
        let found = 0;
        const letters = alphabet.filter((c) => c.trim());
        const searches = [...letters, ...letters.flatMap((a) => letters.map((b) => a + b)), '知识库', '知 识', '知识 a', 'a 知识库', '识é b', 'ab é知 𠮷'];
        for (const search of searches) {
          const terms = search.split(' ');
          const listed = (await reloaded.listSummaries({ search })).map((e) => e.id).sort();
          expect([search, listed]).toEqual([search, holding(terms)]);
          expect((await reloaded.listEntities({ search })).map((e) => e.id).sort()).toEqual(listed);
          found += listed.length;
        }
        expect(found).toBeGreaterThan(200); // the searches do find things

        // Only in titles, or only in text; an untitled note's first line is both.
        const rows = await reloaded.listEntities();
        for (const searchIn of ['title', 'text'] as const) {
          const looked = rows.map((e) => [e.id, (searchIn === 'text' ? e.plainText! : e.title?.trim() ? e.title : e.plainText!.split('\n')[0]).toLowerCase()] as const);
          let hits = 0;
          for (const search of searches) {
            const terms = search.split(' ').map((term) => term.toLowerCase());
            const want = looked.filter(([, text]) => terms.every((term) => text.includes(term))).map(([id]) => id);
            expect([searchIn, search, (await reloaded.listSummaries({ search, searchIn })).map((e) => e.id).sort()]).toEqual([searchIn, search, want.sort()]);
            hits += want.length;
          }
          expect(hits).toBeGreaterThan(80);
          expect(hits).toBeLessThan(found);
        }
        reloaded.close();
      });

      test('a title, for a search in titles: one that only looks blank, and a first line cut as its name is', async () => {
        const store = await newStore();
        const line = 'x'.repeat(299);
        const long = await addEntity(store, `${line}yz and more`);
        const blank = await addEntity(store, 'under a blank title', { title: ' \ufeff ' });
        const titled = await addEntity(store, 'under a title', { title: '  Spaced ' });
        const ids = async (search: string, searchIn?: 'title' | 'text') => {
          const listed = (await store.listSummaries({ search, searchIn })).map((s) => s.id);
          expect((await store.listSummaryTexts({ search, searchIn })).map((s) => s.id)).toEqual(listed);
          return listed;
        };
        expect(await ids('xy', 'title')).toEqual([long]);
        expect(await ids('yz', 'title')).toEqual([]);
        expect(await ids('yz', 'text')).toEqual([long]);
        expect(await ids('blank', 'title')).toEqual([blank]);
        expect(await ids('under', 'title')).toEqual([blank]);
        expect(await ids('spaced', 'title')).toEqual([titled]);
        expect(await ids('spaced', 'text')).toEqual([]);
        // What a pattern sees is the same.
        const texts = await store.listSummaryTexts();
        expect(texts.find((t) => t.id === long)).toMatchObject({ title: `${line}y`, text: `${line}yz and more` });
        expect(texts.find((t) => t.id === blank)).toMatchObject({ title: 'under a blank title', text: 'under a blank title' });
        expect(texts.find((t) => t.id === titled)).toMatchObject({ title: '  Spaced ', name: 'Spaced', text: 'under a title' });
      });

      test('a date range: the first moment counts, the last doesn’t, by last edited or created, alone and with every other filter', async () => {
        const store = await newStore();
        const made = async (createdAt: number) => addEntity(store, 'dated text', { title: `At ${createdAt}`, createdAt });
        const [a, b, c] = [await made(100), await made(200), await made(300)];
        const link = (await typeLink(store, a, c)).id; // replaces the text of a
        const ids = async (filter: Parameters<IGraphStore['listSummaries']>[0]) => {
          const listed = (await store.listSummaries(filter)).map((s) => s.id);
          const texts = await store.listSummaryTexts(filter);
          expect(texts.map(({ title: _title, text: _text, ...summary }) => summary)).toEqual(await store.listSummaries(filter));
          return listed.sort();
        };
        const created = (from?: number, before?: number) => ({ dates: { by: 'created' as const, from, before }, skipBareLinks: true });
        expect(await ids(created(100, 300))).toEqual([a, b].sort());
        expect(await ids(created(101))).toEqual([b, c].sort());
        expect(await ids(created(undefined, 200))).toEqual([a]);
        expect(await ids(created())).toEqual([a, b, c].sort());
        expect(await ids(created(300, 100))).toEqual([]);
        for (const searchIn of [undefined, 'text'] as const) {
          expect(await ids({ ...created(200), search: 'dated', searchIn })).toEqual([b, c].sort());
        }
        expect(await ids({ ...created(200), search: 'dated', searchIn: 'title' })).toEqual([]);
        expect(await ids({ ...created(200), search: 'at', searchIn: 'title' })).toEqual([b, c].sort());
        // Last edited is another date; the plain link is only left out where asked.
        const { updatedAt } = (await store.getEntity(link))!;
        expect(await ids({ dates: { by: 'edited', before: 1_000 } })).toEqual([]);
        expect(await ids({ dates: { by: 'edited', from: 1_000 } })).toEqual([a, b, c, link].sort());
        expect(await ids({ dates: { by: 'edited', from: updatedAt }, kind: 'relation' })).toEqual([link]);
        expect(await ids({ dates: { by: 'edited', from: updatedAt + 60_000 } })).toEqual([]);
        await store.deleteEntity(b);
        expect(await ids(created(100))).toEqual([a, c].sort());
      });

      test('soft delete hides from lists, keeps getEntity, resists stale upserts, and restores', async () => {
        const store = await newStore();
        const id = await addEntity(store, 'Doomed');
        const before = await store.getEntity(id);
        await store.deleteEntity(id);

        expect(await store.listEntities()).toEqual([]);
        expect((await store.listEntities({ includeDeleted: true })).map((e) => e.id)).toEqual([id]);
        expect((await store.getEntity(id))!.deletedAt).toBeNumber();

        await store.upsertEntity({ ...before!, title: 'stale write' });
        expect((await store.getEntity(id))!.deletedAt).toBeNumber();

        await store.restoreEntity(id);
        expect((await store.listEntities()).map((e) => e.id)).toEqual([id]);
      });

      test('deleteEntity with slots refuses a relation that has another number of them', async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'a'), await addEntity(store, 'b'), await addEntity(store, 'c')];
        const link = await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] });
        const hub = await store.createRelation({ roles: [a, b, c].map((targetId) => ({ targetId, roleName: 'member' })) });

        await expect(store.deleteEntity(hub.id, { slots: 2 })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(hub.id))!.deletedAt).toBeNull();
        await store.deleteEntity(link.id, { expect: 'active', slots: 2 });
        const deleted = (await store.getEntity(link.id))!;
        expect(deleted.deletedAt).toBeNumber();
        // Already deleted: requiring active refuses instead of succeeding silently.
        await expect(store.deleteEntity(link.id, { expect: 'active', slots: 2 })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(link.id))!.updatedAt).toBe(deleted.updatedAt);
      });

      test('changing an entity kind is rejected', async () => {
        const store = await newStore();
        const id = await addEntity(store, 'Block');
        const entity = await store.getEntity(id);
        await expect(store.upsertEntity({ ...entity!, kind: 'relation' })).rejects.toThrow(/Cannot change kind/);
      });

      test('createNote makes an empty note, and never writes over an entity that is there', async () => {
        const store = await newStore();
        const made = await store.createNote({ id: 'n1', title: 'Named' });
        expect(made).toMatchObject({ id: 'n1', kind: 'note', title: 'Named', content: '', props: {}, deletedAt: null });
        expect(await store.getEntity('n1')).toEqual(made);
        const untitled = await store.createNote();
        expect(untitled.title).toBeUndefined();
        expect((await store.listSummaries()).map((s) => [s.id, s.titled])).toEqual([[untitled.id, false], ['n1', true]]);

        const trashed = await addEntity(store, 'in the Trash');
        await store.deleteEntity(trashed);
        await store.saveContent('n1', textDoc('written since'));
        const before = graphOf(await store.exportGraph());
        for (const id of ['n1', trashed]) {
          await expect(store.createNote({ id, title: 'Over it' })).rejects.toBeInstanceOf(StateChangedError);
        }
        expect(graphOf(await store.exportGraph())).toEqual(before);
      });

      test('createNote puts the note in a folder in the same write, or makes nothing if the folder is gone', async () => {
        const store = await newStore();
        const folder = await store.createFolder({ name: 'Work' });
        const changes: string[][] = [];
        const stop = store.subscribe((ids) => changes.push([...ids]));
        const heard = () => new Promise((resolve) => setTimeout(resolve, 10)); // announced after the commit
        await heard();
        changes.length = 0; // the folder's own
        const made = await store.createNote({ folderId: folder.id });
        await heard();
        stop();
        expect(made.folderId).toBe(folder.id);
        expect((await store.listSummaries()).find(({ id }) => id === made.id)?.folderId).toBe(folder.id);
        expect(changes).toEqual([[made.id]]); // one write, not a note and then a move
        expect((await store.createNote({ folderId: null })).folderId).toBeNull();

        await store.deleteFolders([folder.id]);
        const before = graphOf(await store.exportGraph());
        for (const folderId of [folder.id, 'missing', made.id]) {
          await expect(store.createNote({ id: 'refused', folderId })).rejects.toBeInstanceOf(StateChangedError);
        }
        expect(graphOf(await store.exportGraph())).toEqual(before);
      });

      test('createNote puts the note’s card on a board in the same write, or makes nothing', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const changes: string[][] = [];
        const stop = store.subscribe((ids) => changes.push([...ids]));
        const heard = () => new Promise((resolve) => setTimeout(resolve, 10)); // announced after the commit
        const placement = { viewId: view.id, x: -120, y: 48 };
        await store.createNote({ id: 'carded', placement });
        await heard();
        stop();
        expect(changes).toEqual([['carded']]); // one write, not a note and then a card
        const card = { viewId: view.id, entityId: 'carded', x: -120, y: 48, width: null, height: null, styleJson: '{}' };
        expect(await store.getPlacements(view.id)).toEqual([card]);

        // Undo and redo of "New note": the card stays stored, and is drawn when its note is back.
        const drawn = async () => (await store.getBoard(view.id)).entities.map((e) => e.id);
        await store.deleteEntities(['carded'], { expect: 'active' });
        expect(await drawn()).toEqual([]);
        await store.restoreEntities(['carded'], { expect: 'deleted' });
        expect(await drawn()).toEqual(['carded']);

        const before = graphOf(await store.exportGraph());
        await expect(store.createNote({ id: 'refused', placement: { ...placement, viewId: 'missing' } })).rejects.toBeInstanceOf(StateChangedError);
        for (const place of [{ x: NaN }, { y: Infinity }, { x: -Infinity }]) {
          await expect(store.createNote({ id: 'refused', placement: { ...placement, ...place } })).rejects.toThrow('finite');
        }
        await expect(store.createNote({ id: 'carded', placement: { ...placement, x: 9 } })).rejects.toBeInstanceOf(StateChangedError);
        const mend = failWrite(store, 1);
        await expect(store.createNote({ id: 'refused', placement })).rejects.toThrow('the disk is full');
        mend();
        expect(graphOf(await store.exportGraph())).toEqual(before);
        expect(await store.getPlacements(view.id)).toEqual([card]);
      });

      test('the app’s store has no call that writes a whole entity (decision #120)', () => {
        const exposed: 'upsertEntity' extends keyof IGraphStore ? true : false = false; // checked by typecheck
        expect(exposed).toBe(false);
      });

      test('patchEntity changes title/props without touching the body', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'original body');
        await store.saveContent(a, textDoc('saved by the editor'));
        const patched = await store.patchEntity(a, { title: 'Card', props: { color: 'blue' } });
        expect(patched).toMatchObject({ title: 'Card', props: { color: 'blue' }, content: textDoc('saved by the editor') });
        await expect(store.patchEntity('missing', { title: 'x' })).rejects.toThrow(/not found/);
      });
    });

    describe('setPinned (T1.14)', () => {
      const pinnedIds = async (store: IGraphStore) => (await store.listSummaries()).flatMap((s) => (s.pinnedAt === null ? [] : [s.id])).sort();

      test('pins and unpins without editing the note: its dates, text and place by date stay', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'older', { title: 'A', createdAt: 5 });
        const b = await addEntity(store, 'newer');
        const before = (await store.getEntity(a))!;
        expect(before.pinnedAt).toBeNull();
        const heard: string[] = [];
        store.subscribe((ids) => heard.push(...ids));
        const told = async () => {
          await new Promise((resolve) => setTimeout(resolve, 10)); // announced after the commit
          return heard.splice(0);
        };
        await told(); // the notes' own
        expect(await store.setPinned(a, true)).toBe(true);
        const pinned = (await store.getEntity(a))!;
        expect(pinned).toEqual({ ...before, pinnedAt: expect.any(Number) });
        expect(Number.isInteger(pinned.pinnedAt)).toBe(true);
        expect((await store.listSummaries()).map((s) => s.id)).toEqual([b, a]);
        expect((await store.listEntities()).find((e) => e.id === a)).toEqual(pinned);
        expect(await told()).toEqual([a]);

        expect(await store.setPinned(a, true)).toBe(false); // already so: nothing is written or announced
        expect((await store.getEntity(a))!.pinnedAt).toBe(pinned.pinnedAt!);
        expect(await told()).toEqual([]);
        expect(await store.setPinned(a, false)).toBe(true);
        expect(await store.getEntity(a)).toEqual(before);
      });

      test('stays through every other write, the Trash and a reload', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'text', { title: 'A' });
        const b = await addEntity(store, 'b');
        const stale = (await store.getEntity(a))!;
        await store.setPinned(a, true);
        const { pinnedAt } = (await store.getEntity(a))!;
        const check = async (what: string) => expect((await store.getEntity(a))!.pinnedAt, what).toBe(pinnedAt!);
        await store.patchEntity(a, { title: 'Renamed', props: { x: 1 } });
        await check('a title and a prop');
        await store.saveContent(a, textDoc('edited'));
        await check('a body');
        await store.upsertEntity(stale);
        await check('a write that never heard of the pin');
        await store.upsertEntity({ ...stale, pinnedAt: 1 });
        await check('a write with another pin');
        await typeLink(store, b, a);
        await store.patchEntity(a, { title: 'Again' }); // b's text follows the name
        expect(await pinnedIds(store)).toEqual([a]);
        await store.deleteEntity(a);
        expect(await pinnedIds(store)).toEqual([]);
        await store.restoreEntity(a);
        await check('the Trash and back');
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        expect(await pinnedIds(reloaded)).toEqual([a]);
      });

      test('a plain link can be pinned, and stays a plain link', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        const link = (await typeLink(store, a, await addEntity(store, 'b'))).id;
        await store.setPinned(link, true);
        expect((await store.getEntity(link))!.linkOrigin).toBe('inline');
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain(link);
        await store.saveContent(a, textDoc('no chip now'));
        expect((await store.getEntity(link))!.deletedAt).not.toBeNull();
      });

      test('in the Trash or gone: refused; an undo is also refused when it is already so', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        await expect(store.setPinned('missing', true)).rejects.toBeInstanceOf(EntityNotFoundError);
        await expect(store.setPinned(a, false, { undoing: true })).rejects.toBeInstanceOf(StateChangedError);
        await store.setPinned(a, true, { undoing: true });
        await expect(store.setPinned(a, true, { undoing: true })).rejects.toBeInstanceOf(StateChangedError);
        await store.deleteEntity(a);
        await expect(store.setPinned(a, false)).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(a))!.pinnedAt).not.toBeNull();
      });
    });

    describe('folders (T1.16)', () => {
      /** Each live folder as `name < parent name`, sorted. */
      const tree = async (store: IGraphStore) => {
        const folders = await store.listFolders();
        const name = new Map(folders.map((f) => [f.id, f.name]));
        return folders.map((f) => (f.parentId ? `${f.name} < ${name.get(f.parentId)}` : f.name)).sort();
      };
      const folderOf = async (store: IGraphStore, id: string) => (await store.getEntity(id))!.folderId ?? null;

      test('made, named, nested and listed; a name is one line, and never blank', async () => {
        const store = await newStore();
        expect(await store.listFolders()).toEqual([]);
        const work = await store.createFolder({ name: '  Work \n stuff ' });
        expect(work).toEqual({ id: expect.any(String), name: 'Work stuff', parentId: null, createdAt: expect.any(Number), updatedAt: work.createdAt, deletedAt: null });
        const inner = await store.createFolder({ id: newId(), name: 'Inner', parentId: work.id });
        expect(await tree(store)).toEqual(['Inner < Work stuff', 'Work stuff']);
        expect(await store.renameFolder(inner.id, 'Deep')).toMatchObject({ id: inner.id, name: 'Deep' });
        expect(await tree(store)).toEqual(['Deep < Work stuff', 'Work stuff']);

        await expect(store.createFolder({ name: ' \n ' })).rejects.toBeInstanceOf(FolderError);
        await expect(store.renameFolder(inner.id, '')).rejects.toBeInstanceOf(FolderError);
        await expect(store.createFolder({ name: 'x', parentId: 'missing' })).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.createFolder({ id: inner.id, name: 'again' })).rejects.toBeInstanceOf(StateChangedError);
        const note = await addEntity(store, 'a note');
        await expect(store.createFolder({ id: note, name: 'an entity’s id' })).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.renameFolder(work.id, 'X', { expect: 'not its name' })).rejects.toBeInstanceOf(StateChangedError);
        expect(await store.renameFolder(work.id, 'Work', { expect: 'Work stuff' })).toMatchObject({ name: 'Work' });
        const long = await store.renameFolder(work.id, 'x'.repeat(400));
        expect(long.name.length).toBe(300);
        expect(await tree(store)).toEqual(['Deep < ' + 'x'.repeat(300), 'x'.repeat(300)]);
      });

      test('notes and folders move in one write, which is no edit; each says where it was', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'alpha text', { title: 'A' });
        const b = await addEntity(store, 'b');
        const link = (await typeLink(store, b, a)).id;
        const work = await store.createFolder({ name: 'Work' });
        const home = await store.createFolder({ name: 'Home' });
        const before = await store.getEntity(a);
        const heard: string[] = [];
        store.subscribe((ids) => heard.push(...ids));
        await settle();
        heard.length = 0;

        expect(await store.setFolder([{ id: a, folderId: work.id }, { id: link, folderId: work.id }, { id: home.id, folderId: work.id }])).toEqual([null, null, null]);
        await settle();
        expect(heard.sort()).toEqual([a, link, home.id].sort());
        expect(await store.getEntity(a)).toEqual({ ...before!, folderId: work.id });
        expect((await store.getEntity(link))!.linkOrigin).toBe('inline'); // still a plain link
        expect(await tree(store)).toEqual(['Home < Work', 'Work']);
        const listed = await store.listSummaries();
        expect(listed.map((s) => [s.id, s.folderId])).toEqual(expect.arrayContaining([[a, work.id], [b, null], [link, work.id]]));
        expect((await store.listSummaryTexts({ search: 'alpha' })).map((s) => s.folderId)).toEqual([work.id]);
        // The search indexes are kept: a move writes only the folder.
        expect((await store.listSummaries({ search: 'alpha' })).map((s) => s.id)).toEqual([a]);
        expect((await store.listSummaries({ search: 'al' })).map((s) => s.id)).toEqual([a]);
        expect((await store.listEntities({ search: 'alpha' }))[0].folderId).toBe(work.id);

        expect(await store.setFolder([{ id: a, folderId: work.id }])).toEqual([work.id]); // already there: nothing written
        expect(await store.setFolder([{ id: a, folderId: home.id }, { id: a, folderId: null }])).toEqual([work.id, home.id]);
        expect(await folderOf(store, a)).toBeNull();
        // Kept through every write of the row itself.
        await store.setFolder([{ id: a, folderId: home.id }]);
        await store.patchEntity(a, { title: 'Renamed' });
        await store.saveContent(a, textDoc('edited'));
        await store.upsertEntity(before!);
        await store.setPinned(a, true);
        expect(await folderOf(store, a)).toBe(home.id);
      });

      test('refused, with nothing written: a folder into itself or one inside it, a target that is gone, a place not as expected', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        const top = await store.createFolder({ name: 'Top' });
        const mid = await store.createFolder({ name: 'Mid', parentId: top.id });
        const low = await store.createFolder({ name: 'Low', parentId: mid.id });
        const gone = await store.createFolder({ name: 'Gone' });
        await store.deleteFolders([gone.id]);
        const graph = graphOf(await store.exportGraph());
        await expect(store.setFolder([{ id: top.id, folderId: top.id }])).rejects.toBeInstanceOf(FolderError);
        await expect(store.setFolder([{ id: a, folderId: mid.id }, { id: top.id, folderId: low.id }])).rejects.toBeInstanceOf(FolderError);
        // A loop made of two moves in one call.
        await expect(store.setFolder([{ id: low.id, folderId: null }, { id: top.id, folderId: low.id }, { id: low.id, folderId: mid.id }])).rejects.toBeInstanceOf(FolderError);
        await expect(store.setFolder([{ id: a, folderId: gone.id }])).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.setFolder([{ id: gone.id, folderId: null }])).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.setFolder([{ id: a, folderId: 'missing' }])).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.setFolder([{ id: 'missing', folderId: null }])).rejects.toBeInstanceOf(EntityNotFoundError);
        await expect(store.setFolder([{ id: a, folderId: top.id, expect: mid.id }])).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.renameFolder(gone.id, 'back')).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.deleteFolders([gone.id])).rejects.toBeInstanceOf(StateChangedError);
        await expect(store.restoreFolders([top.id], [])).rejects.toBeInstanceOf(StateChangedError);
        expect(graphOf(await store.exportGraph())).toEqual(graph);
        // As expected: done. A folder may go up, or beside itself.
        expect(await store.setFolder([{ id: a, folderId: top.id, expect: null }, { id: low.id, folderId: top.id, expect: mid.id }])).toEqual([null, mid.id]);
        expect(await tree(store)).toEqual(['Low < Top', 'Mid < Top', 'Top']);
      });

      test('a delete moves what was in it up one level, the Trash too, and keeps the folder, marked; the undo puts it all back', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const [a, b, t, top] = [await addEntity(store, 'a'), await addEntity(store, 'b'), await addEntity(store, 't'), await addEntity(store, 'top')];
        const work = await store.createFolder({ name: 'Work' });
        const doomed = await store.createFolder({ name: 'Doomed', parentId: work.id });
        const sub = await store.createFolder({ name: 'Sub', parentId: doomed.id });
        await store.setFolder([{ id: a, folderId: doomed.id }, { id: b, folderId: doomed.id }, { id: t, folderId: doomed.id }, { id: top, folderId: sub.id }]);
        await store.deleteEntity(t);
        const updatedAt = (await store.getEntity(a))!.updatedAt;

        const moved = await store.deleteFolders([doomed.id]);
        expect(moved.sort((x, y) => (x.id < y.id ? -1 : 1))).toEqual(
          [{ id: sub.id, from: doomed.id, to: work.id }, ...[a, b, t].map((id) => ({ id, from: doomed.id, to: work.id }))].sort((x, y) => (x.id < y.id ? -1 : 1)),
        );
        expect(await tree(store)).toEqual(['Sub < Work', 'Work']);
        expect([await folderOf(store, a), await folderOf(store, b), await folderOf(store, t), await folderOf(store, top)]).toEqual([work.id, work.id, work.id, sub.id]);
        expect((await store.getEntity(a))!.updatedAt).toBe(updatedAt);
        expect((await store.listSummaries()).map((s) => s.id).sort()).toEqual([a, b, top].sort()); // no note is deleted
        const kept = (await store.exportGraph()).folders.find((f) => f.id === doomed.id);
        expect(kept).toMatchObject({ name: 'Doomed', parentId: work.id, deletedAt: expect.any(Number) });

        // Meanwhile, b is moved again: it stays where it was put.
        await store.setFolder([{ id: b, folderId: null }]);
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        await reloaded.restoreFolders([doomed.id], moved);
        expect(await tree(reloaded)).toEqual(['Doomed < Work', 'Sub < Doomed', 'Work']);
        expect([await folderOf(reloaded, a), await folderOf(reloaded, b), await folderOf(reloaded, t), await folderOf(reloaded, top)]).toEqual([doomed.id, null, doomed.id, sub.id]);
        // Redo, then undo again.
        const again = await reloaded.deleteFolders([doomed.id]);
        expect(again.map((m) => m.id).sort()).toEqual([a, t, sub.id].sort());
        await reloaded.restoreFolders([doomed.id], again);
        expect(await tree(reloaded)).toEqual(['Doomed < Work', 'Sub < Doomed', 'Work']);
      });

      test('several at once go to the nearest folder that stays; one whose folder is deleted meanwhile comes back at the top level', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        const top = await store.createFolder({ name: 'Top' });
        const mid = await store.createFolder({ name: 'Mid', parentId: top.id });
        const low = await store.createFolder({ name: 'Low', parentId: mid.id });
        const leaf = await store.createFolder({ name: 'Leaf', parentId: low.id });
        await store.setFolder([{ id: a, folderId: low.id }]);
        const moved = await store.deleteFolders([mid.id, low.id]);
        expect(moved).toEqual(expect.arrayContaining([{ id: a, from: low.id, to: top.id }, { id: leaf.id, from: low.id, to: top.id }]));
        expect(moved).toHaveLength(2);
        expect(await tree(store)).toEqual(['Leaf < Top', 'Top']);
        await store.restoreFolders([mid.id, low.id], moved);
        expect(await tree(store)).toEqual(['Leaf < Low', 'Low < Mid', 'Mid < Top', 'Top']);
        expect(await folderOf(store, a)).toBe(low.id);

        // Mid is deleted, then Top: undoing Mid's delete puts it at the top level.
        const midMoved = await store.deleteFolders([mid.id]);
        await store.deleteFolders([top.id]);
        await store.restoreFolders([mid.id], midMoved);
        expect(await tree(store)).toEqual(['Leaf < Low', 'Low', 'Mid']); // Low was moved again, by Top's delete: it stays
      });

      test('restoring a note from the Trash whose folder is gone puts it at the top level', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        const folder = await store.createFolder({ name: 'F' });
        await store.setFolder([{ id: a, folderId: folder.id }]);
        await store.deleteEntity(a);
        await store.deleteFolders([folder.id]);
        await store.restoreEntity(a);
        expect(await folderOf(store, a)).toBeNull();
        expect((await store.listSummaries())[0]).toMatchObject({ id: a, folderId: null });
      });

      test('two windows: one folder into the other at the same time never makes a loop', async () => {
        for (let round = 0; round < 4; round++) {
          const profile = harness.newProfile();
          const [one, two] = [profile.open(), profile.open()];
          await one.init();
          await two.init();
          const x = await one.createFolder({ name: 'X' });
          const y = await one.createFolder({ name: 'Y' });
          const results = await Promise.allSettled([one.setFolder([{ id: x.id, folderId: y.id }]), two.setFolder([{ id: y.id, folderId: x.id }])]);
          expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
          expect(results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))[0]).toBeInstanceOf(FolderError);
          const folders = await two.listFolders();
          expect(folders.filter((f) => f.parentId === null)).toHaveLength(1);
          one.close();
          two.close();
        }
      });

      test('two windows: a note moved into a folder another deletes is never left in a deleted folder', async () => {
        for (let round = 0; round < 4; round++) {
          const profile = harness.newProfile();
          const [one, two] = [profile.open(), profile.open()];
          await one.init();
          await two.init();
          const parent = await one.createFolder({ name: 'Parent' });
          const folder = await one.createFolder({ name: 'F', parentId: parent.id });
          const a = await addEntity(one, 'a');
          const [move] = await Promise.allSettled([two.setFolder([{ id: a, folderId: folder.id }]), one.deleteFolders([folder.id])]);
          if (move.status === 'rejected') expect(move.reason).toBeInstanceOf(StateChangedError);
          expect(await folderOf(two, a)).toBe(move.status === 'fulfilled' ? parent.id : null);
          one.close();
          two.close();
        }
      });

      test('a conflict copy is in its note’s folder', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'first');
        const folder = await store.createFolder({ name: 'F' });
        await store.setFolder([{ id: a, folderId: folder.id }]);
        const loaded = contentVersion((await store.getEntity(a))!.content);
        await store.saveContent(a, textDoc('another window'));
        const { conflictCopyId } = await store.saveContent(a, textDoc('this window'), { baseVersions: [loaded] });
        expect(await folderOf(store, conflictCopyId!)).toBe(folder.id);
      });

      test('an import brings its folders, beside the ones there; its undo takes them away, and its redo brings them back', async () => {
        const store = await newStore();
        const mine = await store.createFolder({ name: 'Mine' });
        const [f, g, a, b] = Array.from({ length: 4 }, () => newId());
        const note = (id: string, folderId: string | null) => ({ id, kind: 'note' as const, title: id, content: '', props: {}, createdAt: 1, updatedAt: 1, folderId });
        await store.importEntities({
          entities: [note(a, g), note(b, mine.id)],
          roles: [],
          folders: [
            { id: f, name: 'Vault', parentId: null },
            { id: g, name: 'Sub', parentId: f },
          ],
        });
        expect(await tree(store)).toEqual(['Mine', 'Sub < Vault', 'Vault']);
        expect([await folderOf(store, a), await folderOf(store, b)]).toEqual([g, mine.id]);
        // Meanwhile, another note was put in the imported folder.
        const other = await addEntity(store, 'other');
        await store.setFolder([{ id: other, folderId: g }]);

        const moved = await store.deleteEntities([a, b], { expect: 'active', folders: [f, g] });
        expect(await tree(store)).toEqual(['Mine']);
        expect(await folderOf(store, other)).toBeNull();
        await store.restoreEntities([a, b], { expect: 'deleted', folders: [f, g], moved });
        expect(await tree(store)).toEqual(['Mine', 'Sub < Vault', 'Vault']);
        expect([await folderOf(store, a), await folderOf(store, other)]).toEqual([g, g]);
        // Refused, with nothing done, when a folder was deleted meanwhile.
        await store.deleteFolders([g]);
        await expect(store.deleteEntities([a, b], { expect: 'active', folders: [f, g] })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.listSummaries()).map((s) => s.id)).toContain(a);
        await expect(store.importEntities({ entities: [], roles: [], folders: [{ id: f, name: 'again', parentId: null }] })).rejects.toThrow();
      });

      test('an import that names a folder deleted meanwhile puts what was to go in it at the top level', async () => {
        const store = await newStore();
        const old = await store.createFolder({ name: 'Old' });
        await store.deleteFolders([old.id]); // after the import read the folders, before it wrote
        const [f, a] = [newId(), newId()];
        await store.importEntities({
          entities: [{ id: a, kind: 'note', title: 'a', content: '', props: {}, createdAt: 1, updatedAt: 1, folderId: old.id }],
          roles: [],
          folders: [{ id: f, name: 'New', parentId: old.id }],
        });
        expect(await tree(store)).toEqual(['New']);
        expect(await folderOf(store, a)).toBeNull();
      });

      test('a backup keeps them, and one whose folders don’t hold together is repaired', async () => {
        const source = await newStore();
        const a = await addEntity(source, 'a');
        const top = await source.createFolder({ name: 'Top' });
        const sub = await source.createFolder({ name: 'Sub', parentId: top.id });
        await source.setFolder([{ id: a, folderId: sub.id }]);
        const backup = await source.exportGraph();
        expect(backup.folders.map((f) => f.name).sort()).toEqual(['Sub', 'Top']);
        const damaged = {
          ...backup,
          folders: [
            { ...backup.folders.find((f) => f.id === top.id)!, parentId: sub.id }, // a loop
            backup.folders.find((f) => f.id === sub.id)!,
            { id: 'orphan', name: 'Orphan', parentId: 'missing', createdAt: 1, updatedAt: 1, deletedAt: null },
          ],
          entities: backup.entities.map((e) => (e.id === a ? { ...e, folderId: 'nowhere' } : e)),
        };
        const restored = await newStore();
        await restored.restoreGraph(parseBackup(JSON.stringify(damaged)));
        expect(await tree(restored)).toEqual(['Orphan', 'Sub < Top', 'Top']);
        expect(await folderOf(restored, a)).toBeNull();
        // A version 2 backup has no folders.
        const older = await newStore();
        const { folders: _folders, ...v2 } = backup;
        await older.restoreGraph(parseBackup(JSON.stringify({ ...v2, version: 2, entities: backup.entities.map(({ folderId: _f, ...e }) => e) })));
        expect(await older.listFolders()).toEqual([]);
        expect(await folderOf(older, a)).toBeNull();
      });

      test('a folder of 2,000 notes is deleted, and put back, without rewriting them', async () => {
        const store = await newStore();
        const folder = await store.createFolder({ name: 'Big' });
        const ids = Array.from({ length: 2000 }, () => newId());
        await store.importEntities({
          entities: ids.map((id, i) => ({ id, kind: 'note' as const, title: `Note ${i}`, content: textDoc(`body ${i}`), props: {}, createdAt: 1, updatedAt: 1, folderId: folder.id })),
          roles: [],
        });
        let started = performance.now();
        const moved = await store.deleteFolders([folder.id]);
        const deleteTook = performance.now() - started;
        expect(moved).toHaveLength(2000);
        started = performance.now();
        await store.restoreFolders([folder.id], moved);
        const restoreTook = performance.now() - started;
        const summaries = await store.listSummaries();
        expect(summaries.every((s) => s.folderId === folder.id && s.updatedAt === 1)).toBe(true);
        expect((await store.listSummaries({ search: 'body 1999' })).map((s) => s.id)).toEqual([ids[1999]]);
        console.log(`${harness.name}: 2,000 notes, delete ${Math.round(deleteTook)} ms, undo ${Math.round(restoreTook)} ms`);
      });
    });

    describe('listSummaries: what lists show, without bodies (T1.9)', () => {
      /** Every active entity as listEntities has it, cut down to what a summary holds. */
      const expected = async (store: IGraphStore) =>
        (await store.listEntities()).map((e) => ({
          id: e.id,
          kind: e.kind,
          name: getDisplayName(e),
          titled: !!e.title?.trim(),
          createdAt: e.createdAt,
          updatedAt: e.updatedAt,
          pinnedAt: e.pinnedAt ?? null,
          folderId: e.folderId ?? null,
        }));
      const names = async (store: IGraphStore, filter?: { search?: string }) =>
        (await store.listSummaries(filter)).map((s) => s.name).sort();

      test('names every kind of entity as getDisplayName does, newest first, and carries nothing else', async () => {
        const store = await newStore();
        const beta = await addEntity(store, 'text', { title: 'Beta' });
        await typeLink(store, await addEntity(store, 'x'), beta); // named through a chip: "see Beta"
        await addEntity(store, 'First line\u2028still it');
        await addEntity(store, 'body', { title: '  Padded title  ' });
        await addEntity(store, 'blank title', { title: ' \t\u00a0\u3000' });
        await addEntity(store, 'BOM title', { title: '\ufeff' }); // blank in JavaScript, not in Rust
        await addEntity(store, 'NEL title', { title: '\u0085' }); // blank in Rust, not in JavaScript
        await addEntity(store, '', {});
        await addEntity(store, '', { kind: 'doc' });
        await addEntity(store, 'ΣΊΣΥΦΟΣ 👩‍👩‍👧 日本語', {});
        await store.createRelation({ title: 'Named relation' });
        await store.createRelation({ content: textDoc('Two lines', 'of notes') });
        await store.createRelation({});
        const listed = await store.listSummaries();
        expect(listed).toEqual(await expected(store));
        expect(Object.keys(listed[0]).sort()).toEqual(['createdAt', 'folderId', 'id', 'kind', 'name', 'pinnedAt', 'titled', 'updatedAt']);
        expect((await store.listSummaries({ kind: 'relation' })).map((s) => s.name).sort()).toEqual(
          ['Named relation', 'Two lines', 'Untitled Relation', 'Untitled Relation'].sort(),
        );
      });

      test('a long first line is cut at 300 characters (never inside one); a title never is', async () => {
        const store = await newStore();
        await addEntity(store, '𝒳'.repeat(400));
        const title = 'long '.repeat(200).trim();
        await addEntity(store, '', { title });
        expect(await names(store)).toEqual(['𝒳'.repeat(300), title].sort());
      });

      test('searches titles and whole bodies, like listEntities', async () => {
        const store = await newStore();
        await addEntity(store, 'one', { title: 'Alpha', content: textDoc('first', 'deep in the Quokka body') });
        await addEntity(store, 'two', { title: 'Beta' });
        expect(await names(store, { search: 'QUOKKA deep' })).toEqual(['Alpha']);
        expect(await names(store, { search: 'qu' })).toEqual(['Alpha']); // too short for the trigram index
        expect(await names(store, { search: 'bet' })).toEqual(['Beta']);
        expect(await names(store, { search: 'nothing-like-it' })).toEqual([]);
      });

      test('follows every kind of write, and a reload', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const check = async () => expect(await store.listSummaries()).toEqual(await expected(store));
        const a = await addEntity(store, 'Apple');
        const b = await addEntity(store, '', { title: 'Beet' });
        await typeLink(store, a, b);
        await check();
        await store.patchEntity(b, { title: 'Carrot' }); // renames A too: its first line is "see Beet"
        expect(await names(store)).toContain('see Carrot');
        await check();
        await store.saveContent(a, textDoc('Apricot')); // the chip went: so does its link
        await check();
        await store.patchEntity(b, { title: '' });
        await check();
        await store.deleteEntity(b);
        expect(await names(store)).toEqual(['Apricot']);
        await store.restoreEntity(b);
        await check();
        await store.deleteEntity(b);
        await store.purgeEntities([b]);
        expect(await names(store)).toEqual(['Apricot']);
        await check();
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        expect(await names(reloaded)).toEqual(['Apricot']);
        reloaded.close();
      });

      test('skipBareLinks leaves out inline and explicit bare links, returning them when named, noted or widened, and leaving them out again when stripped', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, '', { title: 'Alpha' });
        const b = await addEntity(store, '', { title: 'Beta' });
        const ids = async (filter: { search?: string; kind?: 'relation' } = {}, from: IGraphStore = store) =>
          (await from.listSummaries({ ...filter, skipBareLinks: true })).map((s) => s.id).sort();
        const link = (await typeLink(store, a, b)).id;
        const made = await store.createRelation({}); // "+ Relation": untitled, with no members yet
        expect(await ids()).toEqual([a, b, made.id].sort());
        expect(await ids({ kind: 'relation' })).toEqual([made.id]);
        expect((await store.listSummaries()).map((s) => s.id).sort()).toEqual([a, b, link, made.id].sort());

        // A chip alone gives the link text and shows it in All; clearing its notes hides it again.
        const inNotes = await store.createBinaryLink(link, b);
        await store.saveContent(link, textDoc([chipNode(inNotes.id, b)]));
        expect((await store.listSummaries({ search: 'beta' })).map((s) => s.id)).toContain(link);
        expect(await ids({ search: 'beta' })).toContain(link);
        await store.saveContent(link, '');
        expect(await ids()).not.toContain(link);

        // Title, custom role, or 3rd slot puts a link in All; removing title or 3rd slot hides it again.
        const c = await addEntity(store, '', { title: 'Gamma' });
        const titled = await store.createBinaryLink(a, c);
        const renamed = await store.createBinaryLink(a, c);
        const widened = await store.createBinaryLink(a, c);
        expect(await ids()).toEqual([a, b, c, made.id].sort());
        await store.patchEntity(titled.id, { title: 'Named' });
        await store.patchRole((await store.getRelationRoles(renamed.id))[0].id, { roleName: 'claim' });
        const extra = await store.linkRole({ relationId: widened.id, targetId: b, roleName: 'member' });
        expect(await ids()).toEqual([a, b, c, made.id, titled.id, renamed.id, widened.id].sort());
        await store.patchEntity(titled.id, { title: '' });
        await store.unlinkRole(extra.id);
        const shown = [a, b, c, made.id, renamed.id].sort();
        expect(await ids()).toEqual(shown);
        expect((await store.listSummaries({ kind: 'relation' })).map((s) => s.id)).toContain(titled.id);
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        expect(await ids({}, reloaded)).toEqual(shown);
        reloaded.close();
      });

      test('skipBareLinks rules 1-3: explicit shapes, block slots, Trash ends, interleaved order, folder counts and getRelations', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Block line', { title: 'Alpha' });
        const b = await addEntity(store, 'Target line', { title: 'Beta' });
        const c = await addEntity(store, '', { title: 'Gamma' });
        const d = await addEntity(store, '', { title: 'Delta' });
        const blockId = 'blk-1';

        const inlineWhole = (await typeLink(store, a, b)).id;
        const inlineBlock = (await store.createBinaryLink(a, b, { targetBlockId: blockId })).id;
        const explicitBare = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id;
        const explicitTitled = (await store.createRelation({ title: 'Supports', roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id;
        const explicitTexted = (await store.createRelation({ content: textDoc('Own note'), roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id;
        const explicitThird = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }, { targetId: c, roleName: 'member' }] })).id;
        const explicitOne = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }] })).id;
        const explicitEmpty = (await store.createRelation({})).id;
        const explicitOtherRoles = (await store.createRelation({ roles: [{ targetId: a, roleName: 'member' }, { targetId: b, roleName: 'member' }] })).id;
        const explicitDupRole = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'source' }] })).id;
        const explicitBlock = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, targetBlockId: blockId, roleName: 'target' }] })).id;
        const oneTrashedEnd = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: c, roleName: 'target' }] })).id;
        const bothTrashedEnds = (await store.createRelation({ roles: [{ targetId: c, roleName: 'source' }, { targetId: d, roleName: 'target' }] })).id;

        // Trash c (one end of oneTrashedEnd) and d (both ends of bothTrashedEnds).
        await store.deleteEntity(c);
        await store.deleteEntity(d);
        expect((await store.getEntity(oneTrashedEnd))!.deletedAt).toBeNull();
        expect((await store.getEntity(bothTrashedEnds))!.deletedAt).not.toBeNull();
        // Restoring an explicit bare link whose both ends are trashed keeps it active, still out of All.
        await store.restoreEntity(bothTrashedEnds);
        expect((await store.getEntity(bothTrashedEnds))!.deletedAt).toBeNull();

        const all = await store.listSummaries({ skipBareLinks: true });
        const allIds = all.map((s) => s.id).sort();
        const expectedInAll = [
          a, b, explicitTitled, explicitTexted, explicitThird, explicitOne, explicitEmpty,
          explicitOtherRoles, explicitDupRole, explicitBlock,
        ].sort();
        expect(allIds).toEqual(expectedInAll);
        expect((await store.listSummaryTexts({ skipBareLinks: true })).map((s) => s.id).sort()).toEqual(expectedInAll);

        // Relations shows all active relations (bare ones too), and pickers/listSummaries() without skipBareLinks keep all.
        const relIds = (await store.listSummaries({ kind: 'relation' })).map((s) => s.id);
        for (const hidden of [inlineWhole, inlineBlock, explicitBare, oneTrashedEnd, bothTrashedEnds]) {
          expect(allIds).not.toContain(hidden);
          expect(relIds).toContain(hidden);
        }

        // Batch getRelations returns requested relations with their slots and trashed targets in one call.
        expect(await store.getRelations([])).toEqual([]);
        const batch = await store.getRelations([explicitBare, oneTrashedEnd]);
        expect(batch.map((r) => r.relation.id).sort()).toEqual([explicitBare, oneTrashedEnd].sort());
        expect(batch.find((r) => r.relation.id === oneTrashedEnd)!.roles.find((r) => r.roleName === 'target')?.target?.title).toBe('Gamma');

        // Role renamed away and back, and one end unlinked and put back: returns to All, then leaves All again.
        const [srcRole] = await store.getRelationRoles(explicitBare);
        await store.patchRole(srcRole.id, { roleName: 'claim' });
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).toContain(explicitBare);
        await store.patchRole(srcRole.id, { roleName: 'source' });
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain(explicitBare);
        const removed = (await store.unlinkRole(srcRole.id))!;
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).toContain(explicitBare);
        await store.linkRole({ id: removed.id, relationId: explicitBare, targetId: removed.targetId, roleName: 'source', sortOrder: removed.sortOrder });
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain(explicitBare);

        // Explicit bare link between a note and another relation stays out of All and in Relations.
        const toRelation = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: explicitTitled, roleName: 'target' }] })).id;
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain(toRelation);
        expect((await store.listSummaries({ kind: 'relation' })).map((s) => s.id)).toContain(toRelation);

        // Known limit (finding 1): a relation whose only text is a chip to a note purged for good has empty plainText,
        // so it leaves All and stays in Relations.
        const temp = await addEntity(store, '', { title: 'Temp' });
        const chipOnly = (await store.createRelation({ roles: [{ targetId: a, roleName: 'source' }, { targetId: b, roleName: 'target' }] })).id;
        const inner = await store.createBinaryLink(chipOnly, temp);
        await store.saveContent(chipOnly, textDoc([chipNode(inner.id, temp)]));
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).toContain(chipOnly);
        await store.deleteEntity(temp);
        await store.purgeEntities([temp]);
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain(chipOnly);
        expect((await store.listSummaries({ kind: 'relation' })).map((s) => s.id)).toContain(chipOnly);

        // Interleaved notes + >1,000 explicit bare links in one import (exercises scan branch on both stores):
        // exact updatedAt order, no short, doubled or missing entries, and matching folder counts.
        const folder = await store.createFolder({ name: 'Mixed' });
        const importEntities: Array<{ id: string; kind: 'note' | 'relation'; title?: string; content: string; props: Record<string, unknown>; createdAt: number; updatedAt: number; folderId: string }> = [];
        const importRoles: Array<{ relationId: string; targetId: string; targetBlockId: null; roleName: string; sortOrder: number }> = [];
        const keptNotes: string[] = [];
        const baseTs = 10_000_000;
        for (let i = 0; i < 1010; i++) {
          const linkId = `bulk-link-${String(i).padStart(4, '0')}`;
          importEntities.push({ id: linkId, kind: 'relation', content: '', props: {}, createdAt: baseTs + i * 2, updatedAt: baseTs + i * 2, folderId: folder.id });
          importRoles.push(
            { relationId: linkId, targetId: a, targetBlockId: null, roleName: 'source', sortOrder: 0 },
            { relationId: linkId, targetId: b, targetBlockId: null, roleName: 'target', sortOrder: 1 },
          );
          if (i % 50 === 0) {
            const noteId = `bulk-note-${String(i).padStart(4, '0')}`;
            importEntities.push({ id: noteId, kind: 'note', title: `Page note ${i}`, content: '', props: {}, createdAt: baseTs + i * 2 + 1, updatedAt: baseTs + i * 2 + 1, folderId: folder.id });
            keptNotes.push(noteId);
          }
        }
        await store.importEntities({ entities: importEntities, roles: importRoles });
        const pagedAll = await store.listSummaries({ skipBareLinks: true });
        expect(new Set(pagedAll.map((s) => s.id)).size).toBe(pagedAll.length);
        // Exact newest-first order preserved without sorting.
        expect(pagedAll.filter((s) => s.folderId === folder.id).map((s) => s.id)).toEqual([...keptNotes].reverse());
        expect((await store.listSummaries({ kind: 'relation' })).filter((s) => s.folderId === folder.id)).toHaveLength(1010);

        // Sparse candidates against many roles (1 candidate vs 72 roles: 1 * 60 <= 72) covers IndexedDB's indexed branch.
        const sparse = await newStore();
        const sA = await addEntity(sparse, '', { title: 'Sparse A' });
        const sB = await addEntity(sparse, '', { title: 'Sparse B' });
        const sparseEntities: typeof importEntities = [
          { id: 'sparse-bare', kind: 'relation', content: '', props: {}, createdAt: 100, updatedAt: 100, folderId: '' },
        ];
        const sparseRoles: typeof importRoles = [
          { relationId: 'sparse-bare', targetId: sA, targetBlockId: null, roleName: 'source', sortOrder: 0 },
          { relationId: 'sparse-bare', targetId: sB, targetBlockId: null, roleName: 'target', sortOrder: 1 },
        ];
        for (let i = 0; i < 35; i++) {
          const rid = `sparse-titled-${i}`;
          sparseEntities.push({ id: rid, kind: 'relation', title: `Titled ${i}`, content: '', props: {}, createdAt: 10 + i, updatedAt: 10 + i, folderId: '' });
          sparseRoles.push(
            { relationId: rid, targetId: sA, targetBlockId: null, roleName: 'source', sortOrder: 0 },
            { relationId: rid, targetId: sB, targetBlockId: null, roleName: 'target', sortOrder: 1 },
          );
        }
        await sparse.importEntities({ entities: sparseEntities, roles: sparseRoles });
        const sparseAll = (await sparse.listSummaries({ skipBareLinks: true })).map((s) => s.id);
        expect(sparseAll).not.toContain('sparse-bare');
        expect(sparseAll).toHaveLength(37); // sA, sB, and 35 titled relations
      });

      test('a write that fails changes no summary', async () => {
        const store = await newStore();
        const a = await addEntity(store, '', { title: 'Alpha' });
        const before = await store.listSummaries();
        await expect(
          store.createRelation({ title: 'Half made', roles: [{ targetId: a, roleName: 'x' }, { targetId: 'missing', roleName: 'y' }] }),
        ).rejects.toThrow();
        expect(await store.listSummaries()).toEqual(before);
      });
    });

    describe('link names: a chip reads as its target’s name (T1.2)', () => {
      /** A body with one chip, between optional text. */
      const chipBody = (relationId: string, targetId: string, before = '', after = '') =>
        textDoc([
          ...(before ? [textNode(before)] : []),
          chipNode(relationId, targetId),
          ...(after ? [textNode(after)] : []),
        ]);
      const link = async (store: IGraphStore, hostId: string, targetId: string, before = '', after = '') => {
        const rel = await store.createBinaryLink(hostId, targetId);
        await store.saveContent(hostId, chipBody(rel.id, targetId, before, after));
        return rel;
      };
      const textOf = async (store: IGraphStore, id: string) => (await store.getEntity(id))!.plainText;
      const found = async (store: IGraphStore, search: string) => (await store.listEntities({ search })).map((e) => e.id).sort();

      test('in the plain text, the display name, the list, and search', async () => {
        const store = await newStore();
        const beta = await addEntity(store, 'beta body', { title: 'Beta' });
        const host = await addEntity(store, '');
        await link(store, host, beta, 'Alpha links to ', ' and more');
        const entity = (await store.getEntity(host))!;
        expect(entity.plainText).toBe('Alpha links to Beta and more');
        expect(getDisplayName(entity)).toBe('Alpha links to Beta and more');
        const listed = (await store.listEntities({ kind: 'note' })).find((e) => e.id === host)!;
        expect(getDisplayName(listed)).toBe('Alpha links to Beta and more');
        expect(await found(store, 'links beta')).toEqual([host]);
      });

      test('renaming the target updates the notes that link to it, without re-dating them', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const beta = await addEntity(store, 'beta body', { title: 'Beta' });
        const host = await addEntity(store, '');
        await link(store, host, beta, 'see ');
        const before = (await store.getEntity(host))!;
        const changed: string[] = [];
        store.subscribe((ids) => changed.push(...ids));

        await store.patchEntity(beta, { title: 'Gamma' });
        await settle();
        const after = (await store.getEntity(host))!;
        expect(after.plainText).toBe('see Gamma');
        expect(after.updatedAt).toBe(before.updatedAt); // the list order doesn't jump
        expect(changed).toContain(host); // the list and the Inspector reload it
        expect(await found(store, 'gamma')).toEqual([beta, host].sort());
        expect(await found(store, 'see beta')).toEqual([]);
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        expect(await textOf(reloaded, host)).toBe('see Gamma');
        expect(await found(reloaded, 'see gamma')).toEqual([host]);
      });

      test('an untitled target is named by its first line: editing it updates the notes that link to it', async () => {
        const store = await newStore();
        const idea = await addEntity(store, 'First idea');
        const host = await addEntity(store, '');
        await link(store, host, idea, 'about ');
        expect(await textOf(store, host)).toBe('about First idea');
        await store.saveContent(idea, textDoc('Second idea', 'more lines'));
        expect(await textOf(store, host)).toBe('about Second idea');
        await store.saveContent(idea, textDoc('Second idea', 'other lines')); // same name: nothing to do
        expect(await textOf(store, host)).toBe('about Second idea');
      });

      test('saving a body unchanged keeps its link names', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        const rel = await typeLink(store, host, beta);
        await store.saveContent(host, bodyWithChips([rel.id, beta])); // the same body again
        expect(await textOf(store, host)).toBe('see Beta');
        await store.patchEntity(host, { title: 'Host' });
        expect(await textOf(store, host)).toBe('see Beta');
      });

      test('an aliased chip reads as its label, whatever its target is called (T1.4)', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        const rel = await store.createBinaryLink(host, beta);
        const body = textDoc([textNode('see '), chipNode(rel.id, beta, undefined, 'the second one'), textNode(' and '), chipNode(rel.id, beta)]);
        const saved = await store.saveContent(host, body);
        expect(await textOf(store, host)).toBe('see the second one and Beta');
        expect(getDisplayName((await store.getEntity(host))!)).toBe('see the second one and Beta');
        expect(await found(store, 'second one')).toEqual([host]);

        await store.patchEntity(beta, { title: 'Gamma' }); // the label stays; the plain chip follows
        expect(await textOf(store, host)).toBe('see the second one and Gamma');

        // The duplicate got its own link; the remap patches its id and keeps every chip's label.
        expect(saved.remapped).toHaveLength(1);
        const labels = JSON.parse((await store.getEntity(host))!.content).content[0].content
          .filter((n: { type: string }) => n.type !== 'text')
          .map((n: { attrs: { alias?: string } }) => n.attrs.alias ?? null);
        expect(labels).toEqual(['the second one', null]);
      });

      test('a label is not an upgrade: removing an aliased chip soft-deletes its bare link, undo restores it (T1.4)', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        const rel = await store.createBinaryLink(host, beta);
        const withChip = textDoc([textNode('see '), chipNode(rel.id, beta, undefined, 'label')]);
        await store.saveContent(host, withChip);
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('inline');
        expect((await store.getEntity(rel.id))!.title ?? '').toBe('');

        const removed = await store.saveContent(host, textDoc('see '));
        expect(removed.softDeleted).toEqual([rel.id]);
        const undone = await store.saveContent(host, withChip);
        expect(undone.restored).toEqual([rel.id]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      });

      test('names ripple through notes that are named by their own links', async () => {
        const store = await newStore();
        const alpha = await addEntity(store, '', { title: 'Alpha' });
        const middle = await addEntity(store, '');
        await link(store, middle, alpha, '', ' notes'); // untitled: named "Alpha notes"
        const top = await addEntity(store, '');
        await link(store, top, middle, 'see ');
        expect(await textOf(store, top)).toBe('see Alpha notes');

        await store.patchEntity(alpha, { title: 'Omega' });
        expect(await textOf(store, middle)).toBe('Omega notes');
        expect(await textOf(store, top)).toBe('see Omega notes');
      });

      test('a loop of notes named after each other settles', async () => {
        const store = await newStore();
        const a = await addEntity(store, '');
        const b = await addEntity(store, '');
        await link(store, a, b);
        await link(store, b, a); // each is named by the other: no endless ripple
        await store.patchEntity(a, { title: 'Anchor' });
        expect(await textOf(store, b)).toBe('Anchor');
        expect(await textOf(store, a)).toBe('Anchor');
        await store.patchEntity(a, { title: '' });
        expect(typeof (await textOf(store, b))).toBe('string');
      });

      test('two untitled notes that start by linking to each other keep short names, save after save', async () => {
        const store = await newStore();
        const a = await addEntity(store, '');
        const b = await addEntity(store, '');
        const ab = await link(store, a, b, 'x ');
        await link(store, b, a, 'y '); // each is named by the other: the chip back stops at the note
        expect(await textOf(store, a)).toBe('x y');
        expect(await textOf(store, b)).toBe('y x');
        for (const word of ['x', 'xx', 'xxx', 'x']) await store.saveContent(a, chipBody(ab.id, b, `${word} `));
        expect(await textOf(store, a)).toBe('x y');
        expect(await textOf(store, b)).toBe('y x');
      });

      test('a note named by two paths of different length reads the newest name on both', async () => {
        const store = await newStore();
        const x = await addEntity(store, '', { title: 'Old' });
        const second = await addEntity(store, ''); // created first, so re-derived first
        const first = await addEntity(store, '');
        await link(store, first, x, '', ' notes'); // named "Old notes"
        const toX = await store.createBinaryLink(second, x);
        const toFirst = await store.createBinaryLink(second, first);
        await store.saveContent(
          second,
          textDoc([chipNode(toX.id, x), textNode(' and '), chipNode(toFirst.id, first)]),
        );
        expect(await textOf(store, second)).toBe('Old and Old notes');

        await store.patchEntity(x, { title: 'New' });
        expect(await textOf(store, first)).toBe('New notes');
        expect(await textOf(store, second)).toBe('New and New notes');
      });

      /** Saves `host` with a first line that starts with a chip to each target, then `text`. */
      const startWith = async (store: IGraphStore, host: string, targets: string[], text = '') => {
        const chips = [];
        for (const target of targets) chips.push(chipNode((await store.createBinaryLink(host, target)).id, target), textNode(' '));
        await store.saveContent(host, textDoc([...chips, textNode(text)]));
      };
      /** Untitled notes n0, n1, …, each starting with links to the two before it. */
      const chainOfTwo = async (store: SeedableStore, length: number) => {
        const ids: string[] = [];
        for (let i = 0; i < length; i++) {
          ids.push(await addEntity(store, `n${i}`));
          if (i > 0) await startWith(store, ids[i], ids.slice(Math.max(0, i - 2), i).reverse(), `n${i}`);
        }
        return ids;
      };

      test('untitled notes that start by linking the two before them don’t multiply each other’s names', async () => {
        const store = await newStore();
        const ids = await chainOfTwo(store, 18);
        const texts = await Promise.all(ids.map((id) => textOf(store, id)));
        // Two names of at most 300 characters, two spaces and the note's own "n17".
        expect(Math.max(...texts.map((text) => text!.length))).toBeLessThanOrEqual(2 * 300 + 5);
        expect(texts[3]).toBe('n0 n1 n0 n2 n0 n1 n3'); // short names are read whole
        for (const { name } of await store.listSummaries({ kind: 'note' })) expect(name.length).toBeLessThanOrEqual(300);
      });

      test('a rename reaches the end of a long chain of untitled notes, and is undone the same way', async () => {
        const store = await newStore();
        const ids = await chainOfTwo(store, 40);
        const texts = () => Promise.all(ids.map((id) => textOf(store, id)));
        const before = await texts();
        await store.patchEntity(ids[0], { title: 'Root' });
        const after = await texts();
        // Every name starts, through the first chips, with the first note's. A stale one would keep "n0".
        for (const text of after.slice(1)) {
          expect(text).toStartWith('Root n1');
          expect(text).not.toMatch(/\bn0\b/);
        }
        await store.patchEntity(ids[0], { title: '' });
        expect(await texts()).toEqual(before);
      });

      test('a ring of 100 untitled notes, each starting with links to the two before it, saves and stays short', async () => {
        const store = await newStore();
        const ids = await chainOfTwo(store, 100);
        await startWith(store, ids[0], [ids[99], ids[98]], 'n0');
        await startWith(store, ids[1], [ids[0], ids[99]], 'n1');
        // Each is named after all the others, so each chip reads as its target's own words.
        expect(await textOf(store, ids[0])).toBe('n99 n98 n0');
        expect(await textOf(store, ids[50])).toBe('n49 n48 n50');
        await startWith(store, ids[50], [ids[49], ids[48]], 'edited');
        expect(await textOf(store, ids[51])).toBe('edited n49 n51');
      }, 30_000);

      test('an untitled note’s name is cut at 300 characters in a chip too, never inside one; a title never is', async () => {
        const store = await newStore();
        const long = await addEntity(store, `${'𝒳'.repeat(300)} tailword`);
        const host = await addEntity(store, '');
        await link(store, host, long, 'see ', ' end');
        expect(await textOf(store, host)).toBe(`see ${'𝒳'.repeat(300)} end`);
        expect(await found(store, 'tailword')).toEqual([long]); // past the cut, only the note itself has it

        const title = `${'long '.repeat(200)}titleword`;
        await store.patchEntity(long, { title });
        expect(await textOf(store, host)).toBe(`see ${title} end`);
        expect(await found(store, 'titleword')).toEqual([long, host].sort());
      });

      test('in a loop, a note’s own words reach the notes linking back even when its name stays the same', async () => {
        const store = await newStore();
        const [a, b] = [await addEntity(store, ''), await addEntity(store, '')];
        const big = await addEntity(store, '', { title: 'B'.repeat(400) });
        await startWith(store, b, [a], 'b');
        await startWith(store, a, [big, b], 'old'); // the cut name is all B's: "old" is past it
        expect(await textOf(store, b)).toBe('old b');
        await startWith(store, a, [big, b], 'new');
        expect(await textOf(store, b)).toBe('new b');
      });

      test('a note named by many paths of different length reads the newest name on all of them', async () => {
        const store = await newStore();
        const ids = [await addEntity(store, 'Old')];
        // Each is only a link to the one before it, so all are named "Old": 15 paths to the last note.
        for (let i = 1; i < 15; i++) {
          ids.push(await addEntity(store, ''));
          await startWith(store, ids[i], [ids[i - 1]]);
        }
        const all = await addEntity(store, '');
        await startWith(store, all, ids);
        await store.saveContent(ids[0], textDoc('New'));
        expect(await textOf(store, all)).toBe(Array(15).fill('New').join(' '));
      });

      /** Saves `host` as a first line `name`, then a line that links to each target: its name never comes from a chip. */
      const nameThenLinks = async (store: IGraphStore, host: string, name: string, targets: string[]) => {
        const chips = [];
        for (const target of targets) chips.push(chipNode((await store.createBinaryLink(host, target)).id, target), textNode(' '));
        await store.saveContent(host, chips.length > 0 ? textDoc(name, chips) : textDoc(name));
      };
      /** c → a → b, where a is named "to <b> a": b's link to c closes the loop, on a line that isn't b's name. */
      const almostALoop = async (store: SeedableStore) => {
        const [a, b, c] = [await addEntity(store, ''), await addEntity(store, ''), await addEntity(store, '')];
        const big = await addEntity(store, '', { title: 'Big' });
        await startWith(store, b, [big], 'b');
        await startWith(store, a, [b], 'a');
        await startWith(store, c, [a], 'c');
        return { a, b, c, big };
      };
      /** b's body: its first line (a link to Big) stays, and the line after it links to `targets`. */
      const linkBelow = async (store: IGraphStore, b: string, big: string, targets: string[]) => {
        const first = chipNode((await store.createBinaryLink(b, big)).id, big);
        const below = [];
        for (const target of targets) below.push(chipNode((await store.createBinaryLink(b, target)).id, target));
        await store.saveContent(b, textDoc([first, textNode(' b')], below.length > 0 ? below : 'nothing'));
      };

      test('a link that closes a loop, on a line that isn’t the note’s name, updates every note in it; removing it, too', async () => {
        const store = await newStore();
        const { a, b, c, big } = await almostALoop(store);
        const texts = async () => [await textOf(store, a), await textOf(store, c)];
        expect(await texts()).toEqual(['Big b a', 'Big b a c']);
        const name = getDisplayName((await store.getEntity(b))!);
        const dates = async () => [(await store.getEntity(a))!.updatedAt, (await store.getEntity(c))!.updatedAt];
        const before = await dates();

        await linkBelow(store, b, big, [c]); // a, b and c are now named after each other
        expect(getDisplayName((await store.getEntity(b))!)).toBe(name); // b's name didn't change
        expect(await texts()).toEqual(['b a', 'a c']);
        expect(await found(store, 'big')).toEqual([big, b].sort()); // search follows
        await linkBelow(store, b, big, []);
        expect(getDisplayName((await store.getEntity(b))!)).toBe(name);
        expect(await texts()).toEqual(['Big b a', 'Big b a c']);
        expect(await dates()).toEqual(before); // never re-dated
      });

      test('a loop updates its notes on the change feed', async () => {
        const store = await newStore();
        const { a, b, c, big } = await almostALoop(store);
        await settle();
        const changed = new Set<string>();
        store.subscribe((ids) => ids.forEach((id) => changed.add(id)));
        await linkBelow(store, b, big, [c]);
        await settle();
        expect([a, b, c].filter((id) => !changed.has(id))).toEqual([]);
      });

      test('a loop is closed and opened by a title that doesn’t change the note’s name', async () => {
        const store = await newStore();
        const { a, b, c } = await almostALoop(store);
        await nameThenLinks(store, b, 'b', [c]); // named "b", with or without its links
        const texts = async () => [await textOf(store, a), await textOf(store, c)];
        expect(await texts()).toEqual(['b a', 'a c']);
        await store.patchEntity(b, { title: 'b' }); // a title ends the loop
        expect(await texts()).toEqual(['b a', 'b a c']);
        await store.patchEntity(b, { title: '' });
        expect(await texts()).toEqual(['b a', 'a c']);
      });

      test('a loop opened by deleting one of its notes for good updates the notes that don’t link to it', async () => {
        const store = await newStore();
        // c → a → b → d → c: deleting d for good leaves c → a → b, and only b linked to d.
        const { a, b, c, big } = await almostALoop(store);
        const d = await addEntity(store, '');
        await nameThenLinks(store, d, 'd', [c]);
        await linkBelow(store, b, big, [d]);
        expect([await textOf(store, a), await textOf(store, c)]).toEqual(['b a', 'a c']);
        await store.deleteEntity(d);
        await store.purgeEntities([d]);
        expect([await textOf(store, a), await textOf(store, c)]).toEqual(['Big b a', 'Big b a c']);
      });

      test('a title of any kind of space is no title, or is one, as it is in JavaScript: loops run through it, or end at it', async () => {
        const spaces = ['\u0009', '\u000b', '\u000c', ' ', '\u0085', '\u00a0', '\u1680', '\u180e', '\u2003', '\u200b', '\u2028', '\u202f', '\u3000', '\ufeff'];
        for (const space of spaces) {
          const store = await newStore();
          const { a, b, c, big } = await almostALoop(store);
          await store.upsertEntity({ ...(await store.getEntity(a))!, title: space });
          expect((await store.getEntity(a))!.title).toBe(space); // as another program, or a backup, could leave it
          await linkBelow(store, b, big, [c]);
          const fresh = await newStore();
          await fresh.restoreGraph(await store.exportGraph());
          const texts = async (from: IGraphStore) => Promise.all([a, b, c].map((id) => textOf(from, id)));
          expect([space, ...(await texts(store))]).toEqual([space, ...(await texts(fresh))]);
          store.close();
          fresh.close();
        }
      });

      test('after any edits, every text is what deriving it from scratch gives', async () => {
        for (const start of [3, 11, 42, 1234, 99991]) {
          let seed = start;
          const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
          const store = await newStore();
          const ids: string[] = [];
          for (let i = 0; i < 7; i++) ids.push(await addEntity(store, `n${i}`));
          for (let step = 0; step < 60; step++) {
            const i = next(ids.length);
            const id = ids[i];
            const current = await store.getEntity(id);
            const action = next(10);
            if (!current || action === 0) {
              if (current?.deletedAt == null && current) await store.deleteEntity(id);
              if (current && next(2) === 0) await store.purgeEntities([id]);
              if (!current) ids[i] = await addEntity(store, `n${i}`);
            } else if (current.deletedAt != null) await store.restoreEntity(id);
            else if (action < 3) await store.patchEntity(id, { title: ['', '', `T${i}`, getDisplayName(current)][next(4)] });
            else {
              const chips = async () => {
                const line = [];
                for (let n = next(3); n > 0; n--) {
                  const target = ids[next(ids.length)];
                  const there = (await store.getEntity(target))?.deletedAt === null;
                  line.push(chipNode(there ? (await store.createBinaryLink(id, target)).id : newId(), target), textNode(' '));
                }
                return line;
              };
              await store.saveContent(id, textDoc([...(await chips()), textNode(`n${i}`)], [...(await chips()), textNode('below')]));
            }
            // Restoring a backup derives every body from all the rows at once.
            const fresh = await throwawayStore();
            await fresh.restoreGraph(await store.exportGraph());
            const texts = async (from: IGraphStore) =>
              (await from.listEntities({ includeDeleted: true })).filter((e) => e.kind === 'note').map((e) => [e.id, e.plainText]).sort();
            expect([start, step, await texts(store)]).toEqual([start, step, await texts(fresh)]);
            fresh.close();
          }
          store.close();
        }
      }, 60_000);

      test('a chip still follows its target after its link lost that slot in the Inspector', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        const rel = await link(store, host, beta, 'see ');
        const slot = (await store.getRelationRoles(rel.id)).find((role) => role.targetId === beta)!;
        await store.unlinkRole(slot.id); // the chip stays in the body and still shows "Beta"
        await store.patchEntity(beta, { title: 'Gamma' });
        expect(await textOf(store, host)).toBe('see Gamma');
      });

      test('a self-link reads as the note itself', async () => {
        const store = await newStore();
        const a = await addEntity(store, '', { title: 'Self' });
        await link(store, a, a, 'me: ');
        expect(await textOf(store, a)).toBe('me: Self');
        await store.patchEntity(a, { title: 'Renamed' });
        expect(await textOf(store, a)).toBe('me: Renamed');
      });

      test('a deleted target keeps its name in the text; a missing one adds none', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        await typeLink(store, host, beta);
        await store.deleteEntity(beta); // the chip still shows the name, so the text keeps it
        expect(await textOf(store, host)).toBe('see Beta');
        await store.restoreEntity(beta);
        expect(await textOf(store, host)).toBe('see Beta');

        const other = await addEntity(store, '');
        await store.saveContent(other, bodyWithChips([newId(), 'no-such-note']));
        expect(await textOf(store, other)).toBe('see');
      });

      test('a rename reaches a deleted note that links to it', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const host = await addEntity(store, '');
        await typeLink(store, host, beta);
        await store.deleteEntity(host);
        await store.patchEntity(beta, { title: 'Gamma' });
        await store.restoreEntity(host);
        expect(await textOf(store, host)).toBe('see Gamma');
      });

      test('a chip saved before its note exists gets the name when the link lands', async () => {
        const store = await newStore();
        const host = await addEntity(store, 'host');
        const noteId = newId();
        const relationId = newId();
        await store.saveContent(host, bodyWithChips([relationId, noteId])); // the save wins the race
        expect(await textOf(store, host)).toBe('see');
        await store.upsertEntity(note(noteId, 'Late idea'));
        await store.createBinaryLink(host, noteId, { id: relationId });
        expect(await textOf(store, host)).toBe('see Late idea');
      });

      test('a body rewritten whole keeps following a chip whose note doesn’t exist yet', async () => {
        const store = await newStore();
        const host = await addEntity(store, 'host');
        const noteId = newId();
        const relationId = newId();
        const body = bodyWithChips([relationId, noteId]);
        await store.saveContent(host, body);
        // A rewrite with the same body (e.g. an import): nothing in its text changes.
        await store.upsertEntity({ ...(await store.getEntity(host))!, title: 'Host', content: body });
        await store.upsertEntity(note(noteId, 'Late idea'));
        expect(await textOf(store, host)).toBe('see Late idea');
      });

      test('a pasted chip (a new link) reads as its target’s name too', async () => {
        const store = await newStore();
        const beta = await addEntity(store, '', { title: 'Beta' });
        const a = await addEntity(store, '');
        const rel = await typeLink(store, a, beta);
        const b = await addEntity(store, '');
        await store.saveContent(b, bodyWithChips([rel.id, beta])); // pasted from a
        expect(await textOf(store, b)).toBe('see Beta');
        await store.patchEntity(beta, { title: 'Gamma' });
        expect(await textOf(store, b)).toBe('see Gamma');
      });

      test('chip-only notes promote a link even when its host chip goes', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'a');
        const b = await addEntity(store, 'b');
        const c = await addEntity(store, '', { title: 'Cee' });
        const rel = await typeLink(store, a, b);
        const inner = await store.createBinaryLink(rel.id, c);
        await store.saveContent(rel.id, textDoc([chipNode(inner.id, c)]));
        expect(await textOf(store, rel.id)).toBe('Cee');
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('explicit');
        await store.saveContent(a, textDoc('no chip'));
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      });
    });

    describe('chip lifecycle ordering', () => {
      // The editor can create the link before the save containing its chip lands.
      async function soleMember() {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const x = await addEntity(store, 'X');
        const { id: relation } = await store.createRelation({});
        const { id: link } = await store.createBinaryLink(relation, x);
        await store.linkRole({ relationId: relation, targetId: link, roleName: 'member' });
        const chipOnly = textDoc([chipNode(link, x)]);
        async function reopen() {
          store.close();
          const next = profile.open();
          await next.init();
          return next;
        }
        return { store, relation, link, chipOnly, x, reopen };
      }

      for (const annotation of ['text', 'chip']) {
        test(`new ${annotation} keeps the relation when the save drops its only member`, async () => {
          const { store, relation, link, reopen } = await soleMember();
          const replacement = newId();
          const y = await addEntity(store, 'Y');
          const content = annotation === 'text' ? textDoc('note') : textDoc([chipNode(replacement, y)]);
          expect((await store.getEntity(relation))!.content).toBe('');
          const saved = await store.saveContent(relation, content);
          expect(saved).toMatchObject({ content, softDeleted: [link], unresolved: [], remapped: [] });
          async function check(current: IGraphStore) {
            const { entities } = await current.exportGraph();
            expect(entities.find(e => e.id === link)).toMatchObject({ deleteCause: 'chip', deletedAt: expect.any(Number) });
            expect(entities.find(e => e.id === relation)).toMatchObject({ content, deletedAt: null });
            if (annotation === 'chip') {
              expect(entities.find(e => e.id === replacement)).toMatchObject({ hostId: relation, deletedAt: null });
              expect(await relationsOf(current, y)).toEqual([replacement]);
            }
          }
          await check(store);
          const next = await reopen();
          await check(next);
          next.close();
        });
      }

      test('new text promotes an inline link before it loses its target', async () => {
        const store = await newStore();
        const host = await addEntity(store, 'Host');
        const x = await addEntity(store, 'X');
        const { id: outer } = await typeLink(store, host, x);
        const { id: inner } = await store.createBinaryLink(outer, x);
        // Replace the target without upgrading the link or cascading the temporary slot loss.
        const target = (await store.getRelationRoles(outer)).find(r => r.roleName === ROLE_TARGET)!;
        await store.unlinkRole(target.id, { undoingAdd: true });
        await store.linkRole({ relationId: outer, targetId: inner, roleName: ROLE_TARGET });
        expect((await store.getEntity(outer))!.linkOrigin).toBe('inline');
        expect((await store.saveContent(outer, textDoc('note'))).softDeleted).toEqual([inner]);
        expect(await store.getEntity(outer)).toMatchObject({ deletedAt: null, linkOrigin: 'explicit', plainText: 'note' });
        expect((await store.getRelationRoles(outer)).filter(r => r.active).map(r => r.targetId)).toEqual([host]);
      });

      test('removing the final chip and last active member auto-deletes the empty relation across reload', async () => {
        const { store, relation, link, chipOnly, reopen } = await soleMember();
        await store.saveContent(relation, chipOnly);
        expect((await store.saveContent(relation, '')).softDeleted).toEqual([link]);
        async function check(current: IGraphStore) {
          const { entities, roles } = await current.exportGraph();
          const member = entities.find(e => e.id === link)!;
          expect(member).toMatchObject({ deleteCause: 'chip', deletedAt: expect.any(Number) });
          expect(entities.find(e => e.id === relation)).toMatchObject({ content: '', deleteCause: 'auto', deletedAt: member.deletedAt });
          expect(roles.filter(r => r.relationId === relation).map(r => r.targetId)).toEqual([link]);
          expect((await current.getRelationRoles(relation)).filter(r => r.active)).toEqual([]);
          expect((await current.listEntities()).map(e => e.id)).not.toContain(relation);
          expect((await current.listSummaries()).map(e => e.id)).not.toContain(relation);
          expect(await current.listTrash()).toEqual([]);
        }
        await check(store);
        const next = await reopen();
        await check(next);
        next.close();
      });

      test('saving the chip back into an auto-deleted host leaves both deleted', async () => {
        const { store, relation, link, chipOnly } = await soleMember();
        await store.saveContent(relation, chipOnly);
        await store.saveContent(relation, '');
        const saved = await store.saveContent(relation, chipOnly);
        expect(saved).toMatchObject({ restored: [], unresolved: [link] });
        const { entities } = await store.exportGraph();
        expect(entities.find(e => e.id === relation)).toMatchObject({ content: chipOnly, deleteCause: 'auto', deletedAt: expect.any(Number) });
        expect(entities.find(e => e.id === link)).toMatchObject({ deleteCause: 'auto', deletedAt: expect.any(Number) });
      });

      for (const kept of ['title', 'props', 'text', 'chip', 'member']) {
        test(`removing a chip and losing a member keeps the relation with remaining ${kept}`, async () => {
          const { store, relation, link, chipOnly, x } = await soleMember();
          await store.saveContent(relation, chipOnly);
          if (kept === 'title') await store.patchEntity(relation, { title: 'Title' });
          if (kept === 'props') await store.patchEntity(relation, { props: { key: true } });
          if (kept === 'member') await store.linkRole({ relationId: relation, targetId: x, roleName: 'other' });
          const content = kept === 'text' ? textDoc('note') : kept === 'chip' ? textDoc([chipNode(newId(), x)]) : '';
          expect((await store.saveContent(relation, content)).softDeleted).toEqual([link]);
          expect(await store.getEntity(relation)).toMatchObject({ content, deletedAt: null });
        });
      }

      async function dependentLinks() {
        const store = await newStore();
        const host = await addEntity(store, 'H');
        const x = await addEntity(store, 'X');
        // Prune L first so K is auto-deleted with it on both adapters.
        const { id: l } = await store.createBinaryLink(host, x, { id: '1-L' });
        const { id: k } = await store.createBinaryLink(host, l, { id: '2-K' });
        const chips = { L: chipNode(l, x), K: chipNode(k, l) };
        await store.saveContent(host, textDoc([chips.L, chips.K]));
        return { store, host, x, l, k, chips };
      }

      test('review post-prune unresolved receipt', async () => {
        const { store, host, l, k, chips } = await dependentLinks();
        const body = textDoc([chips.K]);
        const firstSave = await store.saveContent(host, body);
        const { entities } = await store.exportGraph();
        expect(entities.find(e => e.id === l)?.deleteCause).toBe('chip');
        expect(entities.find(e => e.id === k)?.deleteCause).toBe('auto');
        expect(firstSave.softDeleted).toEqual([l]);
        expect(firstSave.unresolved).toEqual([k]);
        expect((await store.saveContent(host, body)).unresolved).toEqual([k]);
      });

      test('post-prune receipt follows document order across cascaded and missing links', async () => {
        const { store, host, k, chips } = await dependentLinks();
        const missing = chipNode('missing', 'gone');
        const body = textDoc([chips.K, missing, missing]);
        for (let i = 0; i < 2; i++) {
          expect((await store.saveContent(host, body)).unresolved).toEqual([k, 'missing']);
        }
      });

      test('post-prune receipt omits a transient restore', async () => {
        const { store, host, l, k, chips } = await dependentLinks();
        await store.saveContent(host, textDoc([chips.L]));
        expect((await store.exportGraph()).entities.find(e => e.id === k)?.deleteCause).toBe('chip');
        const saved = await store.saveContent(host, textDoc([chips.K]));
        expect((await store.exportGraph()).entities.find(e => e.id === k)?.deleteCause).toBe('auto');
        expect(saved.restored).toEqual([]);
        expect(saved).toMatchObject({ softDeleted: [l], unresolved: [k] });
      });

      test('post-prune receipt keeps a new link that cascaded in created and unresolved', async () => {
        const store = await newStore();
        const host = await addEntity(store, 'H');
        const { id: l } = await typeLink(store, host, await addEntity(store, 'X'));
        const m = newId();
        const body = textDoc([chipNode(m, l)]);
        const saved = await store.saveContent(host, body);
        expect((await store.exportGraph()).entities.find(e => e.id === m)?.deleteCause).toBe('auto');
        expect(saved).toMatchObject({ created: [m], softDeleted: [l], unresolved: [m] });
        expect((await store.saveContent(host, body)).unresolved).toEqual([m]);
      });

      test('post-prune receipt includes every level of a cascade', async () => {
        const { store, host, k, chips } = await dependentLinks();
        const j = newId();
        const tail = [chips.K, chipNode(j, k)];
        await store.saveContent(host, textDoc([chips.L, ...tail]));
        for (let i = 0; i < 2; i++) {
          expect((await store.saveContent(host, textDoc(tail))).unresolved).toEqual([k, j]);
        }
      });

      test('post-prune receipt keeps a foreign chip unresolved when its target was deleted', async () => {
        const store = await newStore();
        const host = await addEntity(store, 'H');
        const x = await addEntity(store, 'X');
        const { id } = await typeLink(store, await addEntity(store, 'Other'), x);
        await store.patchEntity(id, { title: 'Explicit' });
        await store.deleteEntity(x);
        const saved = await store.saveContent(host, textDoc([chipNode(id, x)]));
        expect(await store.getEntity(id)).toMatchObject({ linkOrigin: 'explicit', deletedAt: null });
        expect(saved).toMatchObject({ unresolved: [id], remapped: [], created: [] });
      });

      test('post-prune receipt describes broken and remapped chips in the conflict copy', async () => {
        const { store, host, chips, x } = await dependentLinks();
        const original = (await store.getEntity(host))!.content;
        const body = textDoc([chips.L, chipNode('missing', 'gone')]);
        const saved = await store.saveContent(host, body, { baseVersions: [contentVersion('stale')] });
        expect(saved).toMatchObject({ content: original, remapped: [], unresolved: ['missing'] });
        expect(saved.created).toHaveLength(1);
        const { entities } = await store.exportGraph();
        const copy = entities.find(e => e.id === saved.conflictCopyId)!;
        expect(copy.content).toBe(textDoc([chipNode(saved.created[0], x), chipNode('missing', 'gone')]));
        expect(entities.find(e => e.id === saved.created[0])).toMatchObject({ hostId: copy.id, deletedAt: null });
        expect(entities.some(e => e.id === 'missing')).toBe(false);
      });

      test('post-prune remaps keep document order across early and late duplicates', async () => {
        const { store, host, k, l, chips } = await dependentLinks();
        await store.saveContent(host, '');
        const body = textDoc([chips.K, chips.K, chips.L, chips.L, chips.K]);
        const saved = await store.saveContent(host, body);
        expect(saved.unresolved).toEqual([]);
        expect(saved.remapped.map(({ occurrence, nth, from }) => [occurrence, nth, from])).toEqual([
          [1, 1, k], [3, 1, l], [4, 2, k],
        ]);
        const [a, b, c] = saved.remapped.map(remap => remap.to);
        expect(extractChips(saved.content).map(chip => chip.relationId)).toEqual([k, a, l, b, c]);
        expect(new Set(saved.created)).toEqual(new Set([a, b, c]));
      });

      for (const order of ['K, L', 'L, K', 'K, L, K', 'K, K, L']) {
        test(`dependent chips restore together in order [${order}]`, async () => {
          const { store, host, l, k, chips } = await dependentLinks();
          await store.saveContent(host, '');
          const { entities } = await store.exportGraph();
          expect(entities.find(e => e.id === l)?.deleteCause).toBe('chip');
          expect(entities.find(e => e.id === k)?.deleteCause).toBe('auto');
          const content = textDoc(order.split(', ').map(name => name === 'K' ? chips.K : chips.L));
          const saved = await store.saveContent(host, content);
          expect(saved.unresolved).toEqual([]);
          // A cascade before K's occurrence leaves it already active when encountered.
          expect(saved.restored).toEqual(order.startsWith('K') ? [l, k] : [l]);
          if (order === 'K, L, K' || order === 'K, K, L') {
            const occurrence = order === 'K, K, L' ? 1 : 2;
            expect(saved.remapped).toMatchObject([{ occurrence, nth: 1, from: k }]);
            const duplicate = saved.remapped[0].to;
            expect(saved.created).toEqual([duplicate]);
            expect((await store.getEntity(duplicate))!.deletedAt).toBeNull();
            expect(extractChips(saved.content).map(c => c.relationId)).toEqual(occurrence === 1 ? [k, duplicate, l] : [k, l, duplicate]);
          } else {
            expect(saved.content).toBe(content);
          }
          expect((await store.getEntity(l))!.deletedAt).toBeNull();
          expect((await store.getEntity(k))!.deletedAt).toBeNull();
        });
      }
    });

    describe('[[ ]] binary links & chip reconciliation', () => {
      test('createBinaryLink persists an inline relation with source + target slots', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);

        expect(rel).toMatchObject({ kind: 'relation', linkOrigin: 'inline', content: '' });
        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => [r.targetId, r.roleName, r.active])).toEqual([
          [a, ROLE_SOURCE, true],
          [b, ROLE_TARGET, true],
        ]);
        expect(await relationsOf(store, a)).toEqual([rel.id]);
        expect(await relationsOf(store, b)).toEqual([rel.id]);
      });

      test('removing a bare chip soft-deletes the link; undo restores the same relationId', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);

        const removed = await store.saveContent(a, textDoc('see'));
        expect(removed.softDeleted).toEqual([rel.id]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();
        expect(await store.getEntityRelations(b)).toEqual([]);

        const undone = await store.saveContent(a, bodyWithChips([rel.id, b]));
        expect(undone.restored).toEqual([rel.id]);
        expect(undone.remapped).toEqual([]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect(await relationsOf(store, b)).toEqual([rel.id]);
      });

      test('both nested links survive removing the outer chip when notes contain only the inner chip', async () => {
        const { store, a, outer, inner } = await nested();
        await store.saveContent(a, '');
        expect(await store.getEntity(outer)).toMatchObject({ linkOrigin: 'explicit', deletedAt: null });
        expect(await store.getEntity(inner)).toMatchObject({ deletedAt: null });
        expect(await relationsOf(store, outer)).toContain(inner);
      });

      test('undoing chip removal restores a bare link and the bare link targeting it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const outer = (await typeLink(store, a, b)).id;
        const other = (await typeLink(store, b, outer)).id;
        await store.saveContent(a, '');
        const { entities } = await store.exportGraph();
        expect(entities.find(e => e.id === outer)?.deleteCause).toBe('chip');
        expect(entities.find(e => e.id === other)?.deleteCause).toBe('auto');
        expect((await store.saveContent(a, bodyWithChips([outer, b]))).restored).toEqual([outer]);
        expect(await relationsOf(store, outer)).toEqual([other]);
        expect(await relationsOf(store, a)).toEqual([outer]);
      });

      async function nested(store = harness.newProfile().open()) {
        await store.init();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const outer = (await typeLink(store, a, b)).id;
        const inner = (await store.createBinaryLink(outer, c)).id;
        await store.saveContent(outer, textDoc([chipNode(inner, c)]));
        return { store, a, b, c, outer, inner };
      }

      test('chip-only notes keep a relation through both endpoint deletes and purges', async () => {
        const { store, a, b, outer } = await nested();
        for (const id of [b, a]) {
          await store.deleteEntity(id);
          expect((await store.getEntity(outer))!.deletedAt).toBeNull();
        }
        for (const [id, count] of [[b, 1], [a, 0]] as const) {
          await store.purgeEntities([id]);
          expect(await store.getRelationRoles(outer)).toHaveLength(count);
          expect(await store.getEntity(outer)).toMatchObject({ deletedAt: null, linkOrigin: 'explicit' });
        }
      });

      test('even a broken chip counts as annotation when the last endpoint goes', async () => {
        const { store, a, b, c, outer } = await nested();
        await store.deleteEntity(c);
        await store.purgeEntities([c]);
        await store.deleteEntities([a, b]);
        expect(await store.getEntity(outer)).toMatchObject({ deletedAt: null, linkOrigin: 'explicit' });
      });

      test('clearing chip-only notes keeps promotion but losing the last slot then auto-deletes', async () => {
        const { store, a, b, outer } = await nested();
        await store.saveContent(outer, '');
        await store.deleteEntity(a);
        expect(await store.getEntity(outer)).toMatchObject({ deletedAt: null, linkOrigin: 'explicit' });
        await store.deleteEntity(b);
        expect((await store.exportGraph()).entities.find(e => e.id === outer)?.deleteCause).toBe('auto');
      });

      test('legacy chip-only links, live and trashed, are normalized once on open and on backup restore', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        let legacy;
        let expected;
        try {
          const live = await nested(first);
          const gone = await nested(first);
          await first.deleteEntity(gone.outer);
          const purged = await nested(first);
          await first.deleteEntity(purged.outer);
          await first.purgeEntities([purged.outer]);
          expected = graphOf(await first.exportGraph());
          expect(expected.entities.find(e => e.id === purged.outer)).toMatchObject({ linkOrigin: 'inline', content: '', deleteCause: 'auto' });
          // Seed a pre-#126 database through the shared transaction, bypassing normal promotion.
          const fixture = first as unknown as { write(fn: (tx: GraphTx) => Promise<void>): Promise<void> };
          await fixture.write(async tx => {
            for (const id of [live.outer, gone.outer]) await tx.updateEntity(id, { linkOrigin: 'inline' });
            tx.putMeta('relationAnnotationVersion', 0);
          });
          legacy = await first.exportGraph();
          expect(graphOf(legacy)).not.toEqual(expected);
        } finally {
          first.close();
        }
        for (const mode of ['backfill', 'reopen', 'restore']) {
          const store = (mode === 'restore' ? harness.newProfile() : profile).open();
          // The marker must prevent even a redundant write on the next open.
          const reset = mode === 'reopen' ? failWrite(store, 1) : undefined;
          try {
            await store.init();
            await store.init();
            if (mode === 'restore') await store.restoreGraph(legacy);
            expect(graphOf(await store.exportGraph())).toEqual(expected);
          } finally {
            reset?.();
            store.close();
          }
        }
      });

      test('an annotated link survives chip removal', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        await store.upsertEntity({ ...rel, title: 'supports' });

        const result = await store.saveContent(a, textDoc('no more chip'));
        expect(result.softDeleted).toEqual([]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('explicit'); // promoted on upgrade
      });

      test('an upgraded link is promoted to explicit and never reverts to a bare link', async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'A'), await addEntity(store, 'B'), await addEntity(store, 'C')];

        // Title added, then cleared: still survives chip removal.
        const titled = await typeLink(store, a, b);
        await store.patchEntity(titled.id, { title: 'supports' });
        expect((await store.getEntity(titled.id))!.linkOrigin).toBe('explicit');
        await store.patchEntity(titled.id, { title: '' });

        // 3rd node added, then removed again.
        const widened = await store.createBinaryLink(a, c);
        const extra = await store.linkRole({ relationId: widened.id, targetId: b, roleName: 'evidence' });
        await store.unlinkRole(extra.id);
        expect((await store.getEntity(widened.id))!.linkOrigin).toBe('explicit');

        // Notes written on the relation body.
        const noted = await store.createBinaryLink(a, b);
        await store.saveContent(noted.id, textDoc('why'));
        await store.saveContent(noted.id, textDoc(''));
        expect((await store.getEntity(noted.id))!.linkOrigin).toBe('explicit');

        // A stale upsert cannot downgrade it.
        await store.upsertEntity({ ...titled, title: '', linkOrigin: 'inline' });
        expect((await store.getEntity(titled.id))!.linkOrigin).toBe('explicit');

        // None of them is a chip in A's body any more, yet none is auto-deleted.
        const result = await store.saveContent(a, textDoc('all chips removed'));
        expect(result.softDeleted).toEqual([]);
        for (const id of [titled.id, widened.id, noted.id]) {
          expect((await store.getEntity(id))!.deletedAt).toBeNull();
        }
      });

      test('a labelled link is born explicit; an unlabelled one stays inline', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        expect((await store.createBinaryLink(a, b, { label: 'cites' })).linkOrigin).toBe('explicit');
        expect((await store.createBinaryLink(a, b)).linkOrigin).toBe('inline');
      });

      test('a relation deleted by the user is not resurrected by its chip', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        await store.deleteEntity(rel.id);

        const result = await store.saveContent(a, bodyWithChips([rel.id, b]));
        expect(result.unresolved).toEqual([rel.id]);
        expect(result.restored).toEqual([]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();
      });

      test('a chip pasted into another block becomes a new link and is remapped', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const rel = await typeLink(store, a, b);

        const pasted = await store.saveContent(c, bodyWithChips([rel.id, b]));
        expect(pasted.created).toHaveLength(1);
        const newRelId = pasted.created[0];
        expect(pasted.remapped).toEqual([{ occurrence: 0, nth: 0, from: rel.id, to: newRelId }]);
        expect(pasted.content).toContain(newRelId);
        expect((await store.getEntity(c))!.content).toBe(pasted.content);

        const roles = await store.getRelationRoles(newRelId);
        expect(roles.map((r) => [r.targetId, r.roleName])).toEqual([
          [c, ROLE_SOURCE],
          [b, ROLE_TARGET],
        ]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull(); // original untouched
        expect((await relationsOf(store, b)).sort()).toEqual([rel.id, newRelId].sort());

        // Saving the remapped content again is stable.
        const again = await store.saveContent(c, pasted.content);
        expect(again).toMatchObject({ created: [], remapped: [], softDeleted: [], unresolved: [] });
      });

      test('a chip duplicated within the same block gets its own link', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);

        const c = await addEntity(store, 'C');
        const other = await typeLink(store, a, c);

        // [other] [rel] [rel]: the duplicate is chip #2 overall and the 2nd chip carrying rel.id.
        const result = await store.saveContent(a, bodyWithChips([other.id, c], [rel.id, b], [rel.id, b]));
        expect(result.remapped).toHaveLength(1);
        expect(result.remapped[0]).toMatchObject({ occurrence: 2, nth: 1, from: rel.id });
        expect(result.content).toContain(result.remapped[0].to);
        expect(await store.getEntityRelations(b)).toHaveLength(2);

        // Saving the patched body again is stable (editor and store agree).
        const again = await store.saveContent(a, result.content);
        expect(again).toMatchObject({ created: [], remapped: [], softDeleted: [], unresolved: [] });
      });

      test('a chip whose relation row is missing is recreated under the same id', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const result = await store.saveContent(a, bodyWithChips(['01LOSTRELATION0000000000', b]));
        expect(result.created).toEqual(['01LOSTRELATION0000000000']);
        expect(result.remapped).toEqual([]);
        expect(await relationsOf(store, b)).toEqual(['01LOSTRELATION0000000000']);
      });

      test('a missing relation is not recreated when its target is soft-deleted or gone', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        await store.deleteEntity(b);
        const result = await store.saveContent(
          a,
          bodyWithChips(['01LOSTRELATION0000000001', b], ['01LOSTRELATION0000000002', 'no-such-entity']),
        );
        expect(result.created).toEqual([]);
        expect(result.unresolved).toEqual(['01LOSTRELATION0000000001', '01LOSTRELATION0000000002']);
        expect(await store.getEntity('01LOSTRELATION0000000001')).toBeNull();
        expect(await store.getEntity('01LOSTRELATION0000000002')).toBeNull();
      });

      test('chips pointing at a deleted target stay unresolved', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const rel = await typeLink(store, a, b);
        await store.deleteEntity(b);

        const pasted = await store.saveContent(c, bodyWithChips([rel.id, b]));
        expect(pasted).toMatchObject({ created: [], unresolved: [rel.id] });
      });

      test('undo after the target was deleted keeps the link down until the target is restored', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        await store.saveContent(a, textDoc('chip removed'));
        await store.deleteEntity(b);

        const undone = await store.saveContent(a, bodyWithChips([rel.id, b]));
        expect(undone.restored).toEqual([]);
        expect(undone.unresolved).toEqual([rel.id]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();

        await store.restoreEntity(b);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect(await relationsOf(store, a)).toEqual([rel.id]);
      });

      test('a save that lands after its note was deleted creates no active link; restoring the note does', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const fromC = await typeLink(store, c, b);
        await store.deleteEntity(a);
        const deletedAt = (await store.getEntity(a))!.deletedAt;

        // A queued save of A's body: a chip minted by the editor (no row yet) and one pasted from C.
        const minted = newId();
        const result = await store.saveContent(a, bodyWithChips([minted, b], [fromC.id, b]));
        const pasted = result.remapped[0]!.to;
        expect(result.created).toEqual([minted, pasted]);
        expect(result.unresolved.sort()).toEqual([minted, pasted].sort());
        expect(await relationsOf(store, b)).toEqual([fromC.id]); // no backlink from the deleted note
        for (const id of [minted, pasted]) {
          expect(await store.getEntity(id)).toMatchObject({ deletedAt });
        }
        expect(await store.listEntities({ kind: 'relation' })).toHaveLength(1);

        await store.restoreEntity(a);
        expect((await relationsOf(store, b)).sort()).toEqual([fromC.id, minted, pasted].sort());
      });
    });

    describe('editor-minted relation ids', () => {
      test('createBinaryLink with an id, then the save: no duplicates, no remaps', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const relationId = newId();
        const rel = await store.createBinaryLink(a, b, { id: relationId });
        expect(rel.id).toBe(relationId);
        const saved = await store.saveContent(a, bodyWithChips([relationId, b]));
        expect(saved).toMatchObject({ created: [], remapped: [], unresolved: [] });
      });

      test('if the save lands first, it recreates the relation and createBinaryLink is a no-op', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const relationId = newId();
        const saved = await store.saveContent(a, bodyWithChips([relationId, b]));
        expect(saved.created).toEqual([relationId]);
        const rel = await store.createBinaryLink(a, b, { id: relationId });
        expect(rel.id).toBe(relationId);
        expect(await store.getRelationRoles(relationId)).toHaveLength(2);
      });

      test('"Create" flow: the new note, then the link, then the save', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const noteId = newId();
        const relationId = newId();
        await store.createNote({ id: noteId, title: 'Brand new idea' });
        await store.createBinaryLink(a, noteId, { id: relationId });
        await store.saveContent(a, bodyWithChips([relationId, noteId]));
        expect(await relationsOf(store, noteId)).toEqual([relationId]);
        // A's chip reads as the new note's name, so A is found by it too (link names).
        expect((await store.listEntities({ search: 'brand new' })).map((e) => e.id).sort()).toEqual([a, noteId].sort());
      });

      test('"Create" in a note deleted elsewhere: the link is refused, the new note stays, and the chip’s save links it', async () => {
        for (const gone of ['in the Trash', 'for good']) {
          const store = await newStore();
          const a = await addEntity(store, 'A');
          await store.deleteEntity(a);
          if (gone === 'for good') await store.purgeEntities([a]);
          const [noteId, relationId] = [newId(), newId()];
          await store.createNote({ id: noteId, title: 'Idea' });
          await expect(store.createBinaryLink(a, noteId, { id: relationId })).rejects.toThrow(/deleted|not found/);
          await store.saveContent(a, bodyWithChips([relationId, noteId]), { recreateAs: { title: 'A' } });
          if (gone === 'in the Trash') await store.restoreEntity(a);
          expect([gone, await relationsOf(store, noteId)]).toEqual([gone, [relationId]]);
        }
      });

      test('reusing an id for a different link is rejected', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const rel = await store.createBinaryLink(a, b);
        await expect(store.createBinaryLink(a, c, { id: rel.id })).rejects.toThrow(/already in use/);
        await expect(store.createBinaryLink(a, b, { id: a })).rejects.toThrow(/already in use/);
      });

      test('the source slot never stands in for the target: A -> A over A -> B is rejected', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await store.createBinaryLink(a, b);
        await expect(store.createBinaryLink(a, a, { id: rel.id })).rejects.toThrow(/already in use/);
        expect((await store.getRelationRoles(rel.id)).map((r) => r.targetId)).toEqual([a, b]);

        // A real self-link is still idempotent: both slots hold A.
        const self = await store.createBinaryLink(a, a);
        expect((await store.createBinaryLink(a, a, { id: self.id })).id).toBe(self.id);
        await expect(store.createBinaryLink(a, b, { id: self.id })).rejects.toThrow(/already in use/);
      });
    });

    // Which body owns a [[ ]] link is stored, never inferred from role names: renaming the 'source'
    // role (adding meaning to an existing link) must not disown or duplicate the link.
    describe('link ownership survives role renames', () => {
      async function linked() {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const roles = await store.getRelationRoles(link.id);
        const source = roles.find((r) => r.roleName === ROLE_SOURCE)!;
        const target = roles.find((r) => r.roleName === ROLE_TARGET)!;
        return { store, a, b, link, source, target };
      }

      test('renaming the source role, then saving the body as-is, keeps one link and the chip', async () => {
        const { store, a, b, link, source } = await linked();
        await store.patchRole(source.id, { roleName: 'claim' });
        const body = (await store.getEntity(a))!.content;

        const result = await store.saveContent(a, body);
        expect(result.created).toEqual([]);
        expect(result.remapped).toEqual([]);
        expect(await relationsOf(store, a)).toEqual([link.id]);
        expect(await relationsOf(store, b)).toEqual([link.id]);
        expect(extractChips((await store.getEntity(a))!.content).map((c) => c.relationId)).toEqual([link.id]);
      });

      test('renaming both roles: removing the chip keeps the (now upgraded) relation; putting it back binds it', async () => {
        const { store, a, b, link, source, target } = await linked();
        await store.patchRole(source.id, { roleName: 'claim' });
        await store.patchRole(target.id, { roleName: 'evidence' });
        const body = (await store.getEntity(a))!.content;

        await store.saveContent(a, bodyWithChips());
        expect((await store.getEntity(link.id))!.deletedAt ?? null).toBeNull();
        const back = await store.saveContent(a, body);
        expect(back.created).toEqual([]);
        expect(await relationsOf(store, b)).toEqual([link.id]);
      });

      test('a bare link is still auto-deleted with its chip, and restored when the chip returns', async () => {
        const { store, a, link } = await linked();
        const body = (await store.getEntity(a))!.content;
        expect((await store.saveContent(a, bodyWithChips())).softDeleted).toEqual([link.id]);
        expect((await store.saveContent(a, body)).restored).toEqual([link.id]);
      });

      test("the chip copied into the target's body is a new link (the target doesn't own it)", async () => {
        const { store, a, b, link, source } = await linked();
        await store.patchRole(source.id, { roleName: 'claim' });
        const result = await store.saveContent(b, bodyWithChips([link.id, a]));
        expect(result.created).toHaveLength(1);
        expect(result.remapped).toEqual([expect.objectContaining({ from: link.id, to: result.created[0] })]);
        // ...and saving the target's body never touches the original link.
        expect((await store.getEntity(link.id))!.deletedAt ?? null).toBeNull();
      });

      test('the host keeps its chip even after its own slot is removed from the relation', async () => {
        const { store, a, b, link, source } = await linked();
        const c = await addEntity(store, 'C');
        await store.linkRole({ relationId: link.id, targetId: c, roleName: 'member' });
        await store.unlinkRole(source.id);
        const result = await store.saveContent(a, (await store.getEntity(a))!.content);
        expect(result.created).toEqual([]);
        expect(await relationsOf(store, b)).toEqual([link.id]);
      });
    });

    describe('N-ary upgrades', () => {
      test('adding a 3rd node upgrades the same relation in place', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Claim');
        const b = await addEntity(store, 'Conclusion');
        const c = await addEntity(store, 'Dataset');
        const rel = await typeLink(store, a, b);

        const role = await store.linkRole({ relationId: rel.id, targetId: c, roleName: 'evidence' });
        expect(role.sortOrder).toBe(2);
        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => r.roleName)).toEqual([ROLE_SOURCE, ROLE_TARGET, 'evidence']);
        expect(await relationsOf(store, c)).toEqual([rel.id]);
        // Same id, same rows: upgraded in place (zero migration), promoted to explicit.
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('explicit');

        // No longer bare: removing the chip keeps the hyperedge.
        const result = await store.saveContent(a, textDoc('chip gone'));
        expect(result.softDeleted).toEqual([]);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      });

      test('losing one member of a 3-slot relation keeps it; unlinkRole removes a slot', async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'A'), await addEntity(store, 'B'), await addEntity(store, 'C')];
        const rel = await typeLink(store, a, b);
        const evidence = await store.linkRole({ relationId: rel.id, targetId: c, roleName: 'evidence' });

        await store.deleteEntity(b);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect((await store.getRelationRoles(rel.id)).map((r) => r.active)).toEqual([true, false, true]);

        await store.unlinkRole(evidence.id);
        expect((await store.getRelationRoles(rel.id)).map((r) => r.roleName)).toEqual([ROLE_SOURCE, ROLE_TARGET]);
      });

      test('linkRole rejects deleted relations and targets', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const gone = await addEntity(store, 'Gone');
        const rel = await store.createRelation({ title: 'R' });
        await store.deleteEntity(gone);
        await expect(store.linkRole({ relationId: rel.id, targetId: gone, roleName: 'x' })).rejects.toThrow(/deleted/);
        await expect(store.linkRole({ relationId: a, targetId: a, roleName: 'x' })).rejects.toThrow(/Not a relation/);
      });

      test('a removed slot can be linked again under its own id (Inspector undo)', async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'A'), await addEntity(store, 'B'), await addEntity(store, 'C')];
        const rel = await typeLink(store, a, b);
        const role = await store.linkRole({ relationId: rel.id, targetId: c, roleName: 'witness' });
        await store.unlinkRole(role.id);
        await store.linkRole({ ...role });
        expect((await store.getRelationRoles(rel.id)).map((r) => r.id)).toContain(role.id);
      });

      test('undo of removing the last member restores the auto-deleted relation first', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'subject' }] });
        const [role] = await store.getRelationRoles(rel.id);
        await store.unlinkRole(role.id);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber(); // un-annotated, 0 slots
        await store.restoreEntity(rel.id);
        await store.linkRole({ ...role });
        expect(await relationsOf(store, a)).toEqual([rel.id]);
      });
    });

    describe('patchRole (role rename and reorder)', () => {
      test('renaming a role upgrades a bare link one-way and announces the change', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        await settle();
        const events: Array<Set<string>> = [];
        store.subscribe((ids) => events.push(new Set(ids)));

        const target = (await store.getRelationRoles(rel.id)).find((r) => r.roleName === ROLE_TARGET)!;
        const updated = await store.patchRole(target.id, { roleName: '  evidence ' });
        expect(updated.roleName).toBe('evidence');
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('explicit');
        await settle();
        expect([...events.at(-1)!].sort()).toEqual([b, rel.id].sort());

        // Renaming back doesn't revert the promotion; removing the chip keeps the upgraded relation.
        await store.patchRole(target.id, { roleName: ROLE_TARGET });
        await store.saveContent(a, textDoc('no chips'));
        expect((await store.getEntity(rel.id))!.deletedAt ?? null).toBeNull();
      });

      test('blank names, unknown roles, and deleted relations are rejected', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        const [role] = await store.getRelationRoles(rel.id);
        await expect(store.patchRole(role.id, { roleName: '  ' })).rejects.toThrow(/empty/);
        await expect(store.patchRole('missing', { roleName: 'x' })).rejects.toThrow(/not found/);
        await store.deleteEntity(rel.id);
        await expect(store.patchRole(role.id, { roleName: 'x' })).rejects.toThrow(/deleted/);
      });

      test('reorder via sortOrder', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        const [source] = await store.getRelationRoles(rel.id);
        await store.patchRole(source.id, { sortOrder: 5 });
        expect((await store.getRelationRoles(rel.id)).map((r) => r.roleName)).toEqual([ROLE_TARGET, ROLE_SOURCE]);
      });

      test('a fractional sortOrder (dropped between two slots) is kept exactly', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        const [source] = await store.getRelationRoles(rel.id);
        await store.patchRole(source.id, { sortOrder: 1.5 });
        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => [r.roleName, r.sortOrder])).toEqual([
          [ROLE_TARGET, 1],
          [ROLE_SOURCE, 1.5],
        ]);
      });
    });

    describe('a member swapped for another', () => {
      /** Note A, reading "see [[B]]", with notes B and C. */
      const linked = async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'A', { title: 'A' }), await addEntity(store, 'B', { title: 'B' }), await addEntity(store, 'C', { title: 'C' })];
        const rel = await store.createBinaryLink(a, b);
        await store.saveContent(a, textDoc([textNode('see '), chipNode(rel.id, b)]));
        const slot = async (name: string) => (await store.getRelationRoles(rel.id)).find((r) => r.roleName === name)!;
        const chips = async () => extractChips((await store.getEntity(a))!.content).map((chip) => chip.targetId);
        const read = async () => (await store.getEntity(a))!.plainText;
        const everything = async () => graphOf(await store.exportGraph());
        return { store, a, b, c, rel, slot, chips, read, everything };
      };

      test('the target of a bare link: its chip, the text and the slot, and later renames of the new note reach it', async () => {
        const { store, a, b, c, rel, slot, chips, read } = await linked();
        const target = await slot(ROLE_TARGET);
        const { replaced, hostId } = await store.swapMember(target.id, { targetId: c });
        expect([replaced.targetId, hostId]).toEqual([b, a]);
        expect(await slot(ROLE_TARGET)).toMatchObject({ id: target.id, targetId: c, sortOrder: target.sortOrder });
        expect(await chips()).toEqual([c]);
        expect(await read()).toBe('see C');
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('inline');
        await store.patchEntity(c, { title: 'Gamma' });
        expect(await read()).toBe('see Gamma');
        expect(await relationsOf(store, b)).toEqual([]);
        // The body as stored now is a body like any other: saving it changes nothing.
        const saved = await store.saveContent(a, (await store.getEntity(a))!.content);
        expect([saved.created, saved.softDeleted, saved.unresolved]).toEqual([[], [], []]);
      });

      test('to one block of a note, and to a note made for it in the same write', async () => {
        const { store, a, c, slot, read } = await linked();
        const target = await slot(ROLE_TARGET);
        await store.swapMember(target.id, { targetId: c, targetBlockId: 'block-1' });
        expect(extractChips((await store.getEntity(a))!.content)[0]).toMatchObject({ targetId: c, targetBlockId: 'block-1' });
        expect((await slot(ROLE_TARGET)).targetBlockId).toBe('block-1');
        await store.swapMember(target.id, { targetId: 'made', newTarget: { title: 'Made' } });
        expect(await read()).toBe('see Made');
        expect(extractChips((await store.getEntity(a))!.content)[0].targetBlockId).toBeNull();
        await expect(store.swapMember(target.id, { targetId: a, newTarget: { title: 'over A' } })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(a))!.title).toBe('A');
      });

      test('the note that holds a bare link’s chip stays; once the link is upgraded it can go, and the chip with its own slot still follows', async () => {
        const { store, a, b, c, rel, slot, chips, everything } = await linked();
        const before = await everything();
        await expect(store.swapMember((await slot(ROLE_SOURCE)).id, { targetId: c })).rejects.toBeInstanceOf(MemberError);
        expect(await everything()).toEqual(before);
        await store.patchEntity(rel.id, { title: 'cites' });
        // To B, so both slots point where the chip does.
        expect((await store.swapMember((await slot(ROLE_SOURCE)).id, { targetId: b })).hostId).toBeNull();
        expect(await chips()).toEqual([b]);
        await store.swapMember((await slot(ROLE_TARGET)).id, { targetId: c });
        expect(await chips()).toEqual([c]);
        expect((await store.getRelationRoles(rel.id)).map((r) => r.targetId)).toEqual([b, c]);
        expect((await store.getEntity(a))!.deletedAt).toBeNull();
      });

      test('the roles’ names decide nothing: the chip follows its slot after both are renamed, even alike or crossed', async () => {
        for (const [first, second] of [['x', 'y'], [ROLE_TARGET, ROLE_TARGET], [ROLE_TARGET, ROLE_SOURCE]]) {
          const { store, a, c, rel, chips } = await linked();
          const [source, target] = await store.getRelationRoles(rel.id);
          await store.patchRole(source.id, { roleName: first });
          await store.patchRole(target.id, { roleName: second });
          if (first !== 'x') await expect(store.swapMember(source.id, { targetId: c })).rejects.toBeInstanceOf(MemberError);
          await store.swapMember(target.id, { targetId: a }); // a self-link: both ends are A
          expect(await chips()).toEqual([a]);
          await store.swapMember(target.id, { targetId: c });
          expect(await chips()).toEqual([c]);
        }
      });

      test('a member no chip shows leaves every text alone', async () => {
        const { store, a, b, c, rel, chips } = await linked();
        const added = await store.linkRole({ relationId: rel.id, targetId: c, roleName: 'member' });
        const { content, updatedAt } = (await store.getEntity(a))!;
        expect((await store.swapMember(added.id, { targetId: b })).hostId).toBeNull();
        expect(await store.getEntity(a)).toMatchObject({ content, updatedAt });
        expect(await chips()).toEqual([b]);
      });

      test('refused, with nothing written: a member in the Trash, one gone, a slot changed since, a deleted relation', async () => {
        const { store, a, b, c, rel, slot, everything } = await linked();
        const { id } = await slot(ROLE_TARGET);
        await store.deleteEntity(c);
        const before = await everything();
        const refused = async (roleId: string, to: Parameters<IGraphStore['swapMember']>[1], options?: Parameters<IGraphStore['swapMember']>[2]) => {
          await expect(store.swapMember(roleId, to, options)).rejects.toBeInstanceOf(StateChangedError);
          expect(await everything()).toEqual(before);
        };
        await refused(id, { targetId: c });
        await refused(id, { targetId: c }, { allowDeletedTarget: true }); // a bare link needs both ends
        await refused(id, { targetId: 'nothing' });
        await refused('no slot', { targetId: a });
        await refused(id, { targetId: a }, { expect: { targetId: c } });
        await refused(id, { targetId: a }, { expect: { targetId: b, targetBlockId: 'block-1' } });
        await store.deleteEntity(rel.id);
        await expect(store.swapMember(id, { targetId: a })).rejects.toBeInstanceOf(StateChangedError);
      });

      test('an undo that would leave a relation nothing holds is refused', async () => {
        const { store, a, b } = await linked();
        const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'member' }] });
        const [only] = await store.getRelationRoles(rel.id);
        await store.swapMember(only.id, { targetId: b });
        await store.deleteEntity(a);
        await expect(store.swapMember(only.id, { targetId: a }, { expect: { targetId: b }, allowDeletedTarget: true })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getRelationRoles(rel.id))[0].targetId).toBe(b);
      });

      test('to the member it has: nothing is written', async () => {
        const { store, b, slot, everything } = await linked();
        const before = await everything();
        expect((await store.swapMember((await slot(ROLE_TARGET)).id, { targetId: b })).hostId).toBeNull();
        expect(await everything()).toEqual(before);
      });

      test('a failed write changes neither the slot nor the text', async () => {
        const { store, c, slot, everything } = await linked();
        const { id } = await slot(ROLE_TARGET);
        const before = await everything();
        const mend = failWrite(store, 1);
        await expect(store.swapMember(id, { targetId: c })).rejects.toThrow('the disk is full');
        mend();
        expect(await everything()).toEqual(before);
      });
    });

    describe('a plain link removed with its chip', () => {
      const linked = async () => {
        const store = await newStore();
        const [a, b] = [await addEntity(store, 'A', { title: 'A' }), await addEntity(store, 'B', { title: 'B' })];
        const rel = await store.createBinaryLink(a, b);
        const first = blockNode('paragraph', 'p1', ['see ', chipNode(rel.id, b)]);
        const second = (text: string) => blockNode('paragraph', 'p2', [text]);
        await store.saveContent(a, docOf(first, second('more')));
        const look = async () => ({ text: (await store.getEntity(a))!.plainText, live: (await store.getEntity(rel.id))!.deletedAt == null });
        return { store, a, b, rel, first, second, look };
      };

      test('gone from the text and the graph in one write; back under the same id, and what was typed elsewhere stays', async () => {
        const { store, a, b, rel, first, second, look } = await linked();
        const holder = await store.createRelation({ roles: [{ targetId: rel.id, roleName: 'about' }] }); // goes and comes back with it
        const removed = await store.removeLink(rel.id);
        expect(removed.hostId).toBe(a);
        expect(await look()).toEqual({ text: 'see\nmore', live: false });
        expect((await store.getEntity(holder.id))!.deletedAt).not.toBeNull();
        await expect(store.removeLink(rel.id)).rejects.toBeInstanceOf(StateChangedError); // a double-click
        const now = JSON.parse((await store.getEntity(a))!.content).content;
        await store.saveContent(a, docOf(second('more, typed'), now[0]));
        await store.restoreLink(removed);
        expect(await look()).toEqual({ text: 'more, typed\nsee B', live: true });
        expect(JSON.parse((await store.getEntity(a))!.content).content[1]).toEqual(first);
        expect((await store.getEntity(rel.id))!.linkOrigin).toBe('inline');
        expect((await store.getEntity(holder.id))!.deletedAt).toBeNull();
        expect(await relationsOf(store, b)).toEqual([rel.id]);
        await expect(store.restoreLink(removed)).rejects.toBeInstanceOf(StateChangedError); // back already
      });

      test('not put back, and nothing written: its paragraph changed, an end is in the Trash, or the note is', async () => {
        const changes: Array<(it: Awaited<ReturnType<typeof linked>>) => Promise<unknown>> = [
          ({ store, a, second }) => store.saveContent(a, docOf(blockNode('paragraph', 'p1', ['seen']), second('more'))),
          ({ store, a, second }) => store.saveContent(a, docOf(second('more'))),
          ({ store, b }) => store.deleteEntity(b),
          ({ store, a }) => store.deleteEntity(a),
        ];
        for (const change of changes) {
          const it = await linked();
          const removed = await it.store.removeLink(it.rel.id);
          await change(it);
          const before = graphOf(await it.store.exportGraph());
          await expect(it.store.restoreLink(removed)).rejects.toBeInstanceOf(StateChangedError);
          expect(graphOf(await it.store.exportGraph())).toEqual(before);
        }
      });

      test('an upgraded link is refused: it can hold more than its ends', async () => {
        const { store, rel, look } = await linked();
        await store.patchEntity(rel.id, { title: 'cites' });
        await expect(store.removeLink(rel.id)).rejects.toBeInstanceOf(StateChangedError);
        expect(await look()).toEqual({ text: 'see B\nmore', live: true });
      });

      test('a link no text shows is deleted, and restored', async () => {
        const store = await newStore();
        const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
        const rel = await store.createBinaryLink(a, b); // never saved in A's text
        const removed = await store.removeLink(rel.id);
        expect(removed).toEqual({ relationId: rel.id, hostId: null, edits: [] });
        expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
        await store.restoreLink(removed);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      });
    });

    describe('RelationRole.targetBlockId', () => {
      test('defaults to null (whole note) for links, explicit relations, and linkRole', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const rel = await store.createRelation({ title: 'R', roles: [{ targetId: a, roleName: 'subject' }] });
        await store.linkRole({ relationId: rel.id, targetId: b, roleName: 'evidence' });

        const roles = [...(await store.getRelationRoles(link.id)), ...(await store.getRelationRoles(rel.id))];
        expect(roles).toHaveLength(4);
        expect(roles.every((r) => r.targetBlockId === null)).toBe(true);
      });

      test('can target a specific block inside a note and persists it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await store.createRelation({
          title: 'Quote',
          roles: [{ targetId: a, targetBlockId: '01BLOCKINSIDEA00000000000', roleName: 'claim' }],
        });
        const role = await store.linkRole({
          relationId: rel.id,
          targetId: b,
          targetBlockId: '01BLOCKINSIDEB00000000000',
          roleName: 'evidence',
        });
        expect(role.targetBlockId).toBe('01BLOCKINSIDEB00000000000');
        expect((await store.getRelationRoles(rel.id)).map((r) => [r.targetId, r.targetBlockId])).toEqual([
          [a, '01BLOCKINSIDEA00000000000'],
          [b, '01BLOCKINSIDEB00000000000'],
        ]);
        // Backlinks still resolve through the note itself.
        expect(await relationsOf(store, b)).toEqual([rel.id]);
      });
    });

    // T1.3: a [[Note#block]] chip carries the block (attr targetBlockId), and so does its link's
    // target slot, however the link is written (docs/architecture/linking.md#block-links).
    describe('block links (T1.3)', () => {
      const BLOCK = '01BLOCKLINKTARGET00000000';
      const targetBody = docOf(blockNode('paragraph', 'P1', ['first']), blockNode('paragraph', BLOCK, ['the linked block']));
      const blockChipBody = (relationId: string, targetId: string, blockId = BLOCK) =>
        textDoc([textNode('see '), chipNode(relationId, targetId, blockId)]);
      const slots = async (store: IGraphStore, relationId: string) =>
        (await store.getRelationRoles(relationId)).map((r) => [r.roleName, r.targetBlockId]);

      test('createBinaryLink with a block: the target slot holds it, the source slot does not', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B', { content: targetBody });
        const link = await store.createBinaryLink(a, b, { targetBlockId: BLOCK });
        expect(link.linkOrigin).toBe('inline'); // a block target is not an upgrade: still a bare link
        expect(await slots(store, link.id)).toEqual([
          [ROLE_SOURCE, null],
          [ROLE_TARGET, BLOCK],
        ]);
        const [backlink] = await store.getEntityRelations(b);
        expect(backlink!.roles.find((r) => r.targetId === b)?.targetBlockId).toBe(BLOCK);
      });

      test('the editor flow in either order keeps the block, with no remap', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B', { content: targetBody });
        const linkFirst = newId();
        await store.createBinaryLink(a, b, { id: linkFirst, targetBlockId: BLOCK });
        expect(await store.saveContent(a, blockChipBody(linkFirst, b))).toMatchObject({ created: [], remapped: [], unresolved: [] });

        const c = await addEntity(store, 'C');
        const saveFirst = newId();
        expect((await store.saveContent(c, blockChipBody(saveFirst, b))).created).toEqual([saveFirst]);
        expect(await slots(store, saveFirst)).toEqual([
          [ROLE_SOURCE, null],
          [ROLE_TARGET, BLOCK],
        ]);
        await store.createBinaryLink(c, b, { id: saveFirst, targetBlockId: BLOCK }); // idempotent
        await expect(store.createBinaryLink(c, b, { id: saveFirst })).rejects.toThrow(/already in use/);
        await expect(store.createBinaryLink(c, b, { id: saveFirst, targetBlockId: 'OTHER' })).rejects.toThrow(/already in use/);
      });

      test('a pasted block chip gets its own link to the same block', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B', { content: targetBody });
        const c = await addEntity(store, 'C');
        const link = await store.createBinaryLink(a, b, { targetBlockId: BLOCK });
        await store.saveContent(a, blockChipBody(link.id, b));
        const pasted = await store.saveContent(c, blockChipBody(link.id, b));
        expect(pasted.remapped).toHaveLength(1);
        const copy = pasted.remapped[0]!.to;
        expect(await slots(store, copy)).toEqual([
          [ROLE_SOURCE, null],
          [ROLE_TARGET, BLOCK],
        ]);
        expect(extractChips(pasted.content)).toEqual([{ relationId: copy, targetId: b, targetBlockId: BLOCK }]);
      });

      test('removing the block from its note keeps the link; removing the chip deletes it, and undo restores it with its block', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B', { content: targetBody });
        const link = await store.createBinaryLink(a, b, { targetBlockId: BLOCK });
        await store.saveContent(a, blockChipBody(link.id, b));

        await store.saveContent(b, docOf(blockNode('paragraph', 'P1', ['first'])));
        expect(await relationsOf(store, b)).toEqual([link.id]); // the block may come back (undo)

        await store.saveContent(a, textDoc('see '));
        expect((await store.getEntity(link.id))?.deletedAt).not.toBeNull();
        await store.saveContent(a, blockChipBody(link.id, b));
        expect((await store.getEntity(link.id))?.deletedAt).toBeNull();
        expect(await slots(store, link.id)).toEqual([
          [ROLE_SOURCE, null],
          [ROLE_TARGET, BLOCK],
        ]);
      });

      test("a block link reads as its note's name in the linking note's text", async () => {
        const store = await newStore();
        const a = await addEntity(store, '');
        const b = await addEntity(store, 'B', { title: 'Beta', content: targetBody });
        const link = await store.createBinaryLink(a, b, { targetBlockId: BLOCK });
        await store.saveContent(a, blockChipBody(link.id, b));
        expect((await store.getEntity(a))?.plainText).toBe('see Beta');
      });

      test('a self-link to one of its own blocks', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A', { content: targetBody });
        const relationId = newId();
        const body = docOf(blockNode('paragraph', BLOCK, ['the linked block']), blockNode('paragraph', 'P2', [chipNode(relationId, a, BLOCK)]));
        expect((await store.saveContent(a, body)).created).toEqual([relationId]);
        expect(await slots(store, relationId)).toEqual([
          [ROLE_SOURCE, null],
          [ROLE_TARGET, BLOCK],
        ]);
      });
    });

    describe('moving blocks between notes (T1.5)', () => {
      const para = (blockId: string, ...content: Array<string | ReturnType<typeof chipNode>>) => blockNode('paragraph', blockId, content);
      const EMPTY = { type: 'paragraph' };
      /** A note with these blocks, as the editor stores it (an empty line last). */
      const addNote = (store: SeedableStore, name: string, ...blocks: ReturnType<typeof blockNode>[]) =>
        addEntity(store, name, { title: name, content: docOf(...blocks, EMPTY) });
      const bases = async (store: IGraphStore, id: string) => [contentVersion((await store.getEntity(id))!.content)];
      const blocksOf = async (store: IGraphStore, id: string) =>
        (JSON.parse((await store.getEntity(id))!.content).content as Array<{ type: string; attrs?: { blockId?: string } }>).map(
          (node) => node.attrs?.blockId ?? node.type,
        );
      const slotsOf = async (store: IGraphStore, relationId: string) =>
        (await store.getRelationRoles(relationId)).map((r) => [r.roleName, r.targetId, r.targetBlockId]);
      /** Moves block `blockId` (a top-level paragraph) out of `fromId`. */
      const move = async (store: IGraphStore, fromId: string, toId: string, blockId: string) => {
        const body = JSON.parse((await store.getEntity(fromId))!.content) as { type: string; content: Array<{ attrs?: { blockId?: string } }> };
        const blocks = body.content.filter((node) => node.attrs?.blockId === blockId);
        const fromContent = JSON.stringify({ ...body, content: body.content.filter((node) => node.attrs?.blockId !== blockId) });
        return store.moveBlocks({ fromId, toId, blocks, fromContent, baseVersions: await bases(store, fromId) });
      };

      for (const method of ['moveBlocks', 'relocateBlocks']) {
        test(`chip lifecycle ordering: ${method} saves the destination before pruning its only member`, async () => {
          const store = await newStore();
          const block = para('moving', 'note');
          const fromId = await addNote(store, 'From', block);
          const { id: toId } = await store.createRelation({});
          const { id: link } = await store.createBinaryLink(fromId, await addEntity(store, 'X'));
          await store.linkRole({ relationId: toId, targetId: link, roleName: 'member' });
          if (method === 'moveBlocks') await move(store, fromId, toId, 'moving');
          else await store.relocateBlocks({ fromId, toId, blockIds: ['moving'], place: END_OF_BODY });
          expect((await store.exportGraph()).entities.find(e => e.id === link)?.deleteCause).toBe('chip');
          expect(await blocksOf(store, fromId)).not.toContain('moving');
          expect(await store.getEntity(toId)).toMatchObject({ content: docOf(block), deletedAt: null });
        });

        test(`${method} returns exact persisted bodies when source prunes a bare link and destination remaps a duplicate chip`, async () => {
          const store = await newStore();
          const x = await addEntity(store, 'X');
          const y = await addEntity(store, 'Y');
          const toId = await addNote(store, 'To', para('existing', 'orig'));
          const { id: destLink } = await store.createBinaryLink(toId, y);
          await store.saveContent(toId, docOf(para('existing', 'keep ', chipNode(destLink, y)), EMPTY));

          // Save a chip carrying destLink in `from` while `y` is deleted so it stays unremapped until the move.
          const fromId = await addNote(store, 'From', para('stay', 'stays'));
          await store.deleteEntity(y);
          await store.saveContent(fromId, docOf(para('stay', 'stays'), para('moving', 'dup ', chipNode(destLink, y)), EMPTY));
          await store.restoreEntity(y);

          // A bare link owned by `from` with no chip in `from`: pruned during the move.
          const { id: prunedLink } = await store.createBinaryLink(fromId, x);

          if (method === 'moveBlocks') {
            const moved = await move(store, fromId, toId, 'moving');
            const storedFrom = (await store.getEntity(fromId))!;
            const storedTo = (await store.getEntity(toId))!;
            expect(moved.fromContent).toBe(storedFrom.content);
            expect(moved.toContent).toBe(storedTo.content);
          } else {
            const relocated = await store.relocateBlocks({ fromId, toId, blockIds: ['moving'], place: END_OF_BODY });
            expect(relocated.place).toEqual([{ type: 'doc', id: null, attrs: {}, before: ['stay'], after: [] }]);
          }

          expect((await store.exportGraph()).entities.find((e) => e.id === prunedLink)?.deleteCause).toBe('chip');
          expect(await blocksOf(store, fromId)).toEqual(['stay', 'paragraph']);
          expect(await blocksOf(store, toId)).toEqual(['existing', 'moving', 'paragraph']);

          const destChips = extractChips((await store.getEntity(toId))!.content);
          expect(destChips).toHaveLength(2);
          expect(destChips[0]).toEqual({ relationId: destLink, targetId: y, targetBlockId: null });
          const remappedId = destChips[1].relationId;
          expect(remappedId).not.toBe(destLink);
          expect(destChips[1]).toEqual({ relationId: remappedId, targetId: y, targetBlockId: null });
          expect((await store.getEntity(remappedId))?.deletedAt).toBeNull();
          expect(await slotsOf(store, remappedId)).toEqual([
            [ROLE_SOURCE, toId, null],
            [ROLE_TARGET, y, null],
          ]);
        });
      }

      test('the block goes to the end of the other note, before its empty last line, with its id', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'));
        const b = await addNote(store, 'B', para('B1', 'was here'));
        const result = await move(store, a, b, 'A2');
        expect(await blocksOf(store, a)).toEqual(['A1', 'paragraph']);
        expect(await blocksOf(store, b)).toEqual(['B1', 'A2', 'paragraph']);
        expect(result).toMatchObject({ fromContent: (await store.getEntity(a))!.content, toContent: (await store.getEntity(b))!.content, blockIds: ['A2'] });
        expect((await store.getEntity(b))!.plainText).toBe('was here\nmoves');
      });

      test('between two untitled notes named after links, each keeps the right name, whichever id comes first', async () => {
        // Both bodies are written at once, and one is named after the other: the other's name must be ready first.
        for (const [a, b] of [['note-1', 'note-2'], ['note-2', 'note-1']]) {
          const store = await newStore();
          const z = await addEntity(store, '', { title: 'Zoe' });
          const untitled = async (id: string, name: string, target: string, ...blocks: ReturnType<typeof blockNode>[]) => {
            await addEntity(store, '', { id, content: '' });
            const chip = chipNode((await store.createBinaryLink(id, target)).id, target);
            await store.saveContent(id, docOf(para(`${id}-first`, `${name} `, chip), ...blocks, EMPTY));
          };
          await untitled(b, 'to', z);
          await untitled(a, 'from', b, para('moves', 'a line'));
          const names = async () => new Map((await store.listSummaries()).map((s) => [s.id, s.name]));
          expect((await names()).get(a)).toBe('from to Zoe');
          await move(store, a, b, 'moves');
          expect([(await names()).get(a), (await names()).get(b)]).toEqual(['from to Zoe', 'to Zoe']);
          expect((await store.getEntity(a))!.plainText).toBe('from to Zoe');
          expect((await store.getEntity(b))!.plainText).toBe('to Zoe\na line');
        }
      });

      test('into an empty note, the block becomes its text and its name', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'));
        const b = await addEntity(store, '', { content: '' });
        await move(store, a, b, 'A2');
        expect(await blocksOf(store, b)).toEqual(['A2']);
        expect((await store.listSummaries()).find((s) => s.id === b)?.name).toBe('moves');
      });

      test("a chip's link goes with it: the other note holds it, as its source, and it stays a plain link", async () => {
        const store = await newStore();
        const x = await addEntity(store, 'X');
        const rel = newId();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'see ', chipNode(rel, x)));
        await store.saveContent(a, (await store.getEntity(a))!.content);
        const b = await addNote(store, 'B', para('B1', 'b'));
        await move(store, a, b, 'A2');

        expect((await store.getEntity(rel))?.deletedAt).toBeNull();
        expect((await store.getEntity(rel))?.linkOrigin).toBe('inline');
        expect(await slotsOf(store, rel)).toEqual([
          [ROLE_SOURCE, b, null],
          [ROLE_TARGET, x, null],
        ]);
        expect(await relationsOf(store, a)).toEqual([]);
        expect(await relationsOf(store, b)).toEqual([rel]);
        expect(extractChips((await store.getEntity(b))!.content)).toEqual([{ relationId: rel, targetId: x, targetBlockId: null }]);

        // Its note is B now: saving A again leaves it, removing the chip from B deletes it, and undo brings it back.
        await store.saveContent(a, (await store.getEntity(a))!.content);
        expect((await store.getEntity(rel))?.deletedAt).toBeNull();
        const withChip = (await store.getEntity(b))!.content;
        await store.saveContent(b, docOf(para('B1', 'b')));
        expect((await store.getEntity(rel))?.deletedAt).not.toBeNull();
        expect((await store.saveContent(b, withChip)).restored).toEqual([rel]);
      });

      test('links to the moved block follow it, from another note, the note it left, the note it joins and itself', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'), para('A3', 'also moves'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const c = await addNote(store, 'C', para('C1', 'c'));
        const [fromC, fromA, fromB, fromItself] = [newId(), newId(), newId(), newId()];
        await store.saveContent(c, docOf(para('C1', 'see ', chipNode(fromC, a, 'A2'))));
        await store.saveContent(b, docOf(para('B1', 'see ', chipNode(fromB, a, 'A2'))));
        await store.saveContent(
          a,
          docOf(para('A1', 'see ', chipNode(fromA, a, 'A2')), para('A2', 'moves ', chipNode(fromItself, a, 'A3')), para('A3', 'also moves')),
        );
        const cBefore = (await store.getEntity(c))!;
        // Both blocks move at once, as a folded section does.
        const body = JSON.parse((await store.getEntity(a))!.content);
        await store.moveBlocks({
          fromId: a,
          toId: b,
          blocks: body.content.slice(1),
          fromContent: JSON.stringify({ ...body, content: body.content.slice(0, 1) }),
          baseVersions: await bases(store, a),
        });

        for (const rel of [fromC, fromA, fromB]) expect((await slotsOf(store, rel))[1]).toEqual([ROLE_TARGET, b, 'A2']);
        expect((await slotsOf(store, fromItself))).toEqual([
          [ROLE_SOURCE, b, null],
          [ROLE_TARGET, b, 'A3'],
        ]);
        const chipsIn = async (id: string) => extractChips((await store.getEntity(id))!.content);
        expect(await chipsIn(c)).toEqual([{ relationId: fromC, targetId: b, targetBlockId: 'A2' }]);
        expect(await chipsIn(a)).toEqual([{ relationId: fromA, targetId: b, targetBlockId: 'A2' }]);
        expect(await chipsIn(b)).toEqual([
          { relationId: fromB, targetId: b, targetBlockId: 'A2' },
          { relationId: fromItself, targetId: b, targetBlockId: 'A3' },
        ]);
        // C wasn't edited: its date stays, and its text reads the link's new note.
        const cAfter = (await store.getEntity(c))!;
        expect(cAfter.updatedAt).toBe(cBefore.updatedAt);
        expect([cBefore.plainText, cAfter.plainText]).toEqual(['see A', 'see B']);
        expect(await relationsOf(store, c)).toEqual([fromC]);
      });

      test('a relation slot on the moved block follows it; one on a block that stays does not', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const x = await addEntity(store, 'X');
        const rel = await store.createRelation({
          roles: [
            { targetId: x, roleName: 'claim' },
            { targetId: a, targetBlockId: 'A2', roleName: 'evidence' },
            { targetId: a, targetBlockId: 'A1', roleName: 'context' },
          ],
        });
        await move(store, a, b, 'A2');
        expect(await slotsOf(store, rel.id)).toEqual([
          ['claim', x, null],
          ['evidence', b, 'A2'],
          ['context', a, 'A1'],
        ]);
      });

      test('nothing moves when the note changed elsewhere, or the other end is the same note or in the Trash', async () => {
        const store = await newStore();
        const x = await addEntity(store, 'X');
        const rel = newId();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'see ', chipNode(rel, x)));
        await store.saveContent(a, (await store.getEntity(a))!.content);
        const b = await addNote(store, 'B', para('B1', 'b'));
        const trashed = await addNote(store, 'T', para('T1', 't'));
        await store.deleteEntity(trashed);
        const before = async () => [(await store.getEntity(a))!.content, (await store.getEntity(b))!.content, await slotsOf(store, rel)];
        const kept = await before();
        const body = JSON.parse(kept[0] as string);
        const input = { fromId: a, toId: b, blocks: body.content.slice(1, 2), fromContent: docOf(body.content[0], EMPTY) };

        await expect(store.moveBlocks({ ...input, baseVersions: [contentVersion(textDoc('an older body'))] })).rejects.toBeInstanceOf(MoveBlocksError);
        await expect(store.moveBlocks({ ...input, toId: a, baseVersions: await bases(store, a) })).rejects.toBeInstanceOf(MoveBlocksError);
        await expect(store.moveBlocks({ ...input, toId: trashed, baseVersions: await bases(store, a) })).rejects.toThrow(/in the Trash/);
        await expect(store.moveBlocks({ ...input, toId: newId(), baseVersions: await bases(store, a) })).rejects.toBeInstanceOf(EntityNotFoundError);
        expect(await before()).toEqual(kept);
      });

      test("a body that isn't a document is never added to", async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'));
        const b = await addEntity(store, '', { content: 'plain text from somewhere' });
        await expect(move(store, a, b, 'A2')).rejects.toBeInstanceOf(MoveBlocksError);
        expect((await store.getEntity(b))!.content).toBe('plain text from somewhere');
        expect(await blocksOf(store, a)).toEqual(['A1', 'A2', 'paragraph']);
      });

      test('announces both notes and the notes whose links it changed', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'stays'), para('A2', 'moves'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const c = await addNote(store, 'C', para('C1', 'c'));
        const fromC = newId();
        await store.saveContent(c, docOf(para('C1', 'see ', chipNode(fromC, a, 'A2'))));
        await settle();
        const heard = new Set<string>();
        store.subscribe((ids) => ids.forEach((id) => heard.add(id)));
        await move(store, a, b, 'A2');
        await settle();
        for (const id of [a, b, c, fromC]) expect(heard.has(id)).toBe(true);
      });
    });

    describe('moved blocks put back, and moved again (T1.12)', () => {
      const para = (blockId: string, ...content: Array<string | ReturnType<typeof chipNode>>) => blockNode('paragraph', blockId, content);
      const item = (blockId: string, text: string) => ({ type: 'listItem', attrs: { blockId }, content: [para(`${blockId}p`, text)] });
      const addNote = (store: SeedableStore, name: string, ...blocks: object[]) =>
        addEntity(store, name, { title: name, content: JSON.stringify({ type: 'doc', content: [...blocks, para(`${name}-end`)] }) });
      const body = async (store: IGraphStore, id: string) => (await store.getEntity(id))!.content;
      const text = async (store: IGraphStore, id: string) => (await store.getEntity(id))!.plainText!.trim().split('\n');
      const slotsOf = async (store: IGraphStore, relationId: string) =>
        (await store.getRelationRoles(relationId)).map((r) => [r.roleName, r.targetId, r.targetBlockId]);
      /** Moves these blocks, anywhere in the body, as the editor does (a list item in a list of its kind). */
      const move = async (store: IGraphStore, fromId: string, toId: string, ...ids: string[]) => {
        const stored = await body(store, fromId);
        const taken = takeBlocks(stored, ids)!;
        const blocks = taken.blocks.map(({ node, list }) => (list ? { type: list, content: [node] } : node));
        return store.moveBlocks({ fromId, toId, blocks, fromContent: JSON.stringify(taken.left), baseVersions: [contentVersion(stored)] });
      };

      test('moving a chip-only block into a bare link promotes it permanently through undo and redo', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const outer = (await typeLink(store, a, b)).id;
        const from = await addNote(store, 'From', para('moving', chipNode(newId(), b)));
        await store.saveContent(from, await body(store, from));
        const { blockIds, place } = await move(store, from, outer, 'moving');
        expect((await store.getEntity(outer))!.linkOrigin).toBe('explicit');
        const undo = await store.relocateBlocks({ fromId: outer, toId: from, blockIds, place });
        expect(extractChips(await body(store, outer))).toHaveLength(0);
        expect((await store.getEntity(outer))!.linkOrigin).toBe('explicit');
        await store.relocateBlocks({ fromId: from, toId: outer, blockIds, place: undo.place });
        expect(extractChips(await body(store, outer))).toHaveLength(1);
      });

      test('undo, redo, undo: both notes read exactly as before each time', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'one'), para('A2', 'two'), para('A3', 'three'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const before = [await body(store, a), await body(store, b)];
        const { blockIds, place } = await move(store, a, b, 'A2');
        const after = [await body(store, a), await body(store, b)];
        const undone = await store.relocateBlocks({ fromId: b, toId: a, blockIds, place });
        expect([await body(store, a), await body(store, b)]).toEqual(before);
        const redone = await store.relocateBlocks({ fromId: a, toId: b, blockIds, place: undone.place });
        expect([await body(store, a), await body(store, b)]).toEqual(after);
        await store.relocateBlocks({ fromId: b, toId: a, blockIds, place: redone.place });
        expect([await body(store, a), await body(store, b)]).toEqual(before);
      });

      test("a list's only item: its list comes back around it, under its id", async () => {
        const store = await newStore();
        const list = { type: 'orderedList', attrs: { blockId: 'L', start: 7 }, content: [item('I', 'only')] };
        const a = await addNote(store, 'A', para('A1', 'one'), list, para('A2', 'two'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const before = [await body(store, a), await body(store, b)];
        const { blockIds, place } = await move(store, a, b, 'I');
        expect(blockIds).toEqual(['I']);
        expect(await text(store, a)).toEqual(['one', 'two']);
        await store.relocateBlocks({ fromId: b, toId: a, blockIds, place });
        expect([await body(store, a), await body(store, b)]).toEqual(before);
      });

      test('what was typed since stays, in the block and around it, in both notes', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'one'), para('A2', 'two'), para('A3', 'three'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const { blockIds, place } = await move(store, a, b, 'A2');
        await store.saveContent(b, docOf(para('B1', 'b, edited'), para('A2', 'two, edited'), para('B2', 'typed after')));
        // The line before it is gone, and new ones are around its place.
        await store.saveContent(a, docOf(para('A0', 'new'), para('A3', 'three, edited'), para('A4', 'new too')));
        await store.relocateBlocks({ fromId: b, toId: a, blockIds, place });
        expect(await text(store, a)).toEqual(['new', 'two, edited', 'three, edited', 'new too']);
        expect(await text(store, b)).toEqual(['b, edited', 'typed after']);
      });

      test('links go back with it: those its chips make, one made since, and those to it, wherever they are', async () => {
        const store = await newStore();
        const x = await addEntity(store, 'X');
        const [made, since, toIt, fromLeft] = [newId(), newId(), newId(), newId()];
        const a = await addNote(store, 'A', para('A1', 'a'), para('A2', 'b'));
        await store.saveContent(a, docOf(para('A1', 'see ', chipNode(fromLeft, a, 'A2')), para('A2', 'two ', chipNode(made, x)), para('A-end')));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const c = await addNote(store, 'C', para('C1', 'c'));
        await store.saveContent(c, docOf(para('C1', 'see ', chipNode(toIt, a, 'A2'))));
        const before = [await body(store, b), await body(store, c)];
        const dated = (await store.getEntity(c))!.updatedAt;

        const { blockIds, place } = await move(store, a, b, 'A2');
        expect((await slotsOf(store, toIt))[1]).toEqual([ROLE_TARGET, b, 'A2']);
        await store.saveContent(b, docOf(para('B1', 'b'), para('A2', 'two ', chipNode(made, x), ' and ', chipNode(since, x)), para('B-end')));
        await store.relocateBlocks({ fromId: b, toId: a, blockIds, place });

        for (const rel of [made, since]) {
          expect(await slotsOf(store, rel)).toEqual([
            [ROLE_SOURCE, a, null],
            [ROLE_TARGET, x, null],
          ]);
          expect((await store.getEntity(rel))?.deletedAt).toBeNull();
        }
        for (const rel of [toIt, fromLeft]) expect((await slotsOf(store, rel))[1]).toEqual([ROLE_TARGET, a, 'A2']);
        expect(extractChips(await body(store, a)).map((chip) => [chip.relationId, chip.targetId])).toEqual([[fromLeft, a], [made, x], [since, x]]);
        expect([await body(store, b), await body(store, c)]).toEqual(before);
        expect((await store.getEntity(c))!.updatedAt).toBe(dated);
        expect(await relationsOf(store, b)).toEqual([]);
        // It is A's link again: saving B leaves it, and removing the chip from A deletes it.
        await store.saveContent(b, before[0]);
        expect((await store.getEntity(made))?.deletedAt).toBeNull();
        await store.saveContent(a, docOf(para('A1', 'one')));
        expect((await store.getEntity(made))?.deletedAt).not.toBeNull();
      });

      test('refused, with nothing written: a block deleted or moved on since, one back already, a note in the Trash or gone', async () => {
        const store = await newStore();
        const setUp = async () => {
          const a = await addNote(store, 'A', para('A1', 'one'), para('A2', 'two'), para('A3', 'three'));
          const b = await addNote(store, 'B', para('B1', 'b'));
          return { a, b, ...(await move(store, a, b, 'A2', 'A3')) };
        };
        const refused = async ({ a, b, blockIds, place }: Awaited<ReturnType<typeof setUp>>) => {
          const bodies = async () => [(await store.getEntity(a))?.content, (await store.getEntity(b))?.content];
          const before = await bodies();
          await expect(store.relocateBlocks({ fromId: b, toId: a, blockIds, place })).rejects.toBeInstanceOf(StateChangedError);
          expect(await bodies()).toEqual(before);
        };
        const deleted = await setUp();
        await store.saveContent(deleted.b, docOf(para('B1', 'b'), para('A2', 'two')));
        await refused(deleted);
        const movedOn = await setUp();
        await move(store, movedOn.b, await addNote(store, 'C', para('C1', 'c')), 'A3');
        await refused(movedOn);
        const back = await setUp();
        await store.saveContent(back.a, docOf(para('A1', 'one'), para('A2', 'two')));
        await refused(back);
        for (const which of ['a', 'b'] as const) {
          const trashed = await setUp();
          await store.deleteEntity(trashed[which]);
          await refused(trashed);
          await store.purgeEntities([trashed[which]]);
          await refused(trashed);
        }
      });

      test('announces both notes and the notes whose links it changed', async () => {
        const store = await newStore();
        const a = await addNote(store, 'A', para('A1', 'one'), para('A2', 'two'));
        const b = await addNote(store, 'B', para('B1', 'b'));
        const c = await addNote(store, 'C', para('C1', 'c'));
        await store.saveContent(c, docOf(para('C1', 'see ', chipNode(newId(), a, 'A2'))));
        const { blockIds, place } = await move(store, a, b, 'A2');
        await settle();
        const heard = new Set<string>();
        store.subscribe((ids) => ids.forEach((id) => heard.add(id)));
        await store.relocateBlocks({ fromId: b, toId: a, blockIds, place });
        await settle();
        for (const id of [a, b, c]) expect(heard.has(id)).toBe(true);
      });
    });

    describe('member deletion & restore', () => {
      test('a removed slot whose member is deleted comes back with allowDeletedTarget; the member stays deleted', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        const rel = await store.createRelation({
          title: 'Group',
          roles: [
            { targetId: a, roleName: 'member' },
            { targetId: b, roleName: 'member' },
            { targetId: c, roleName: 'member' },
          ],
        });
        await store.deleteEntity(c);
        const gone = (await store.getRelationRoles(rel.id)).find((r) => r.targetId === c)!;
        expect(gone.active).toBe(false);
        await store.unlinkRole(gone.id);

        const { id, relationId, targetId, targetBlockId, roleName, sortOrder } = gone;
        const back = { id, relationId, targetId, targetBlockId, roleName, sortOrder };
        await expect(store.linkRole(back)).rejects.toThrow(/deleted/); // by default a member must be active
        await store.linkRole({ ...back, allowDeletedTarget: true });
        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => [r.id, r.targetId, r.active])).toEqual([
          [roles[0].id, a, true],
          [roles[1].id, b, true],
          [gone.id, c, false],
        ]);
        expect((await store.getEntity(c))!.deletedAt).toBeNumber();
        await expect(store.linkRole({ ...back, id: undefined, targetId: 'missing', allowDeletedTarget: true })).rejects.toThrow(/not found/);
      });

      test('deleting the target of a bare link auto-deletes it; restoring the target restores it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);

        await store.deleteEntity(b);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();
        expect(await store.getEntityRelations(a)).toEqual([]);

        await store.restoreEntity(b);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect(await relationsOf(store, a)).toEqual([rel.id]);
      });

      test('unlinking a slot from a bare link drops it below 2 slots and auto-deletes it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await typeLink(store, a, b);
        const target = (await store.getRelationRoles(rel.id)).find((r) => r.roleName === ROLE_TARGET)!;
        await store.unlinkRole(target.id);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();
      });

      test('explicit relations: un-annotated die at 0 active slots, annotated ones survive', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const plain = await store.createRelation({
          roles: [
            { targetId: a, roleName: 'premise' },
            { targetId: b, roleName: 'premise' },
          ],
        });
        const noted = await store.createRelation({
          content: textDoc('Why these belong together'),
          roles: [{ targetId: a, roleName: 'subject' }],
        });

        await store.deleteEntity(a);
        expect((await store.getEntity(plain.id))!.deletedAt).toBeNull(); // 1 active slot left
        expect((await store.getEntity(noted.id))!.deletedAt).toBeNull(); // has notes

        await store.deleteEntity(b);
        expect((await store.getEntity(plain.id))!.deletedAt).toBeNumber(); // 0 slots, no annotation
        expect((await store.getEntity(noted.id))!.deletedAt).toBeNull();
      });

      test('auto-deletes cascade through relations of relations and restore together', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const meta = await store.createRelation({ roles: [{ targetId: link.id, roleName: 'about' }] });

        await store.deleteEntity(b);
        expect((await store.getEntity(link.id))!.deletedAt).toBeNumber();
        expect((await store.getEntity(meta.id))!.deletedAt).toBeNumber();

        await store.restoreEntity(b);
        expect((await store.getEntity(link.id))!.deletedAt).toBeNull();
        expect((await store.getEntity(meta.id))!.deletedAt).toBeNull();
      });
    });

    describe('Trash (T1.7): restore in any order', () => {
      const pair = async (store: SeedableStore) => {
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        return { a, b, link: await typeLink(store, a, b) };
      };
      const isDeleted = async (store: IGraphStore, id: string) => (await store.getEntity(id))!.deletedAt != null;

      for (const first of ['a', 'b'] as const) {
        test(`both ends of a link deleted: restoring ${first} first brings the link, and what is about it, back with the second`, async () => {
          const store = await newStore();
          const ids = await pair(store);
          const about = await store.createRelation({ roles: [{ targetId: ids.link.id, roleName: 'about' }] });
          await store.deleteEntity(ids.a);
          await store.deleteEntity(ids.b);
          await store.restoreEntity(ids[first]);
          expect(await isDeleted(store, ids.link.id)).toBe(true); // one end is still deleted
          await store.restoreEntity(ids[first === 'a' ? 'b' : 'a']);
          expect(await isDeleted(store, ids.link.id)).toBe(false);
          expect(await isDeleted(store, about.id)).toBe(false);
        });
      }

      test('an un-annotated relation comes back with any member, not only the last one deleted', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await store.createRelation({ roles: [a, b].map((targetId) => ({ targetId, roleName: 'premise' })) });
        await store.deleteEntity(a);
        await store.deleteEntity(b);
        await store.restoreEntity(a);
        expect(await isDeleted(store, rel.id)).toBe(false);
      });

      test('a link whose chip was removed while its target was deleted does not come back; undoing the removal does', async () => {
        const store = await newStore();
        const { a, b, link } = await pair(store);
        await store.deleteEntity(b);
        await store.saveContent(a, textDoc('no chip'));
        await store.restoreEntity(b);
        expect(await relationsOf(store, b)).toEqual([]);
        expect((await store.saveContent(a, bodyWithChips([link.id, b]))).restored).toEqual([link.id]);
      });

      test('restoring a deleted bare link: not before its note is back, and as a relation of its own once its chip is gone', async () => {
        const store = await newStore();
        const { a, b, link } = await pair(store);
        await store.deleteEntity(link.id);
        await store.deleteEntity(b);
        await store.restoreEntity(link.id);
        expect(await isDeleted(store, link.id)).toBe(true);
        await store.restoreEntity(b);
        expect(await isDeleted(store, link.id)).toBe(false);
        expect((await store.getEntity(link.id))!.linkOrigin).toBe('inline');

        await store.deleteEntity(link.id);
        await store.saveContent(a, textDoc('no chip'));
        await store.restoreEntity(link.id);
        expect((await store.getEntity(link.id))!.linkOrigin).toBe('explicit');
        await store.saveContent(a, textDoc('edited later'));
        expect(await isDeleted(store, link.id)).toBe(false);
      });
    });

    describe('Trash (T1.7): list and permanent delete', () => {
      const trashIds = async (store: IGraphStore) => (await store.listTrash()).map((e) => e.id);

      test('lists what the user deleted, newest first; not chip removals or cascades', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const c = await addEntity(store, 'C');
        await typeLink(store, a, b); // goes with b
        await typeLink(store, c, a);
        await store.saveContent(c, textDoc('chip removed'));
        const rel = await store.createRelation({ title: 'supports' });
        expect(await trashIds(store)).toEqual([]);
        await store.deleteEntity(b);
        await store.deleteEntity(rel.id);
        expect(await trashIds(store)).toEqual([rel.id, b]);
        expect((await store.listTrash())[0]).not.toHaveProperty('deleteCause');
        await store.restoreEntity(rel.id);
        expect(await trashIds(store)).toEqual([b]);
      });

      test('a purge leaves nothing behind, survives a reload, and is announced', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'secretword', { title: 'Hidden' });
        const c = await addEntity(store, 'C');
        const out = await typeLink(store, b, c);
        const into = await typeLink(store, a, b);
        const hub = await store.createRelation({ title: 'hub', roles: [a, b].map((targetId) => ({ targetId, roleName: 'x' })) });
        const [view] = await store.listViews();
        await store.savePlacement({ viewId: view.id, entityId: b, x: 1, y: 2, styleJson: '' });
        await store.deleteEntity(b);
        await settle();
        const seen: string[] = [];
        store.subscribe((ids) => seen.push(...ids));
        await store.purgeEntities([b]);
        await settle();
        expect(seen).toContain(b);
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        for (const id of [b, out.id, into.id]) expect(await reloaded.getEntity(id)).toBeNull();
        expect((await reloaded.getRelationRoles(hub.id)).map((r) => r.targetId)).toEqual([a]);
        expect(await reloaded.getPlacements(view.id)).toEqual([]);
        expect(await reloaded.listEntities({ search: 'secretword', includeDeleted: true })).toEqual([]);
        expect(await reloaded.listEntities({ search: 'hidden', includeDeleted: true })).toEqual([]); // nor A's link name
        expect((await reloaded.getEntity(a))!.plainText).toBe('see');
        expect((await reloaded.saveContent(a, (await reloaded.getEntity(a))!.content)).unresolved).toEqual([into.id]);
        expect(await trashIds(reloaded)).toEqual([]);
      });

      test('active and missing entities are left alone (restored, or purged, in another window meanwhile)', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        await store.deleteEntity(b);
        await store.purgeEntities([a, b, b, 'missing']);
        expect(await store.getEntity(a)).not.toBeNull();
        expect(await store.getEntity(b)).toBeNull();
        await store.restoreEntity(b);
        expect(await store.getEntity(b)).toBeNull();
      });

      test('both ends and their link purged together; a purged self-link goes with its note', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const self = await typeLink(store, b, b);
        await store.deleteEntity(link.id);
        await store.deleteEntity(a);
        await store.deleteEntity(b);
        await store.purgeEntities(await trashIds(store));
        expect(await store.listEntities({ includeDeleted: true })).toEqual([]);
        expect(await store.getRelationRoles(self.id)).toEqual([]);
      });

      test('a relation that lost one member to a purge still comes back with another; with none left it goes too', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await store.createRelation({ roles: [a, b].map((targetId) => ({ targetId, roleName: 'premise' })) });
        await store.deleteEntity(a);
        await store.deleteEntity(b);
        await store.purgeEntities([b]);
        await store.restoreEntity(a);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        await store.deleteEntity(a);
        await store.purgeEntities([a]);
        expect(await store.getEntity(rel.id)).toBeNull();
      });

      test('an upgraded link outlives its purged host', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        await store.patchEntity(link.id, { title: 'supports' });
        await store.deleteEntity(a);
        await store.purgeEntities([a]);
        expect(await store.getEntity(link.id)).toMatchObject({ title: 'supports', deletedAt: null });
        expect((await store.getRelationRoles(link.id)).map((r) => r.targetId)).toEqual([b]);
      });

      test("a purged link stays gone while its chip is still in a note, and goes completely with that note", async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        await store.patchEntity(link.id, { title: 'privatelabel' });
        await store.deleteEntity(link.id);
        await store.purgeEntities([link.id]);
        expect(await trashIds(store)).toEqual([]);
        expect(await store.listEntities({ search: 'privatelabel', includeDeleted: true })).toEqual([]);

        const chip = bodyWithChips([link.id, b]);
        expect((await store.saveContent(a, chip)).unresolved).toEqual([link.id]);
        await store.saveContent(a, textDoc('chip removed'));
        expect((await store.saveContent(a, chip)).unresolved).toEqual([link.id]);
        await store.deleteEntity(b);
        await store.restoreEntity(b);
        expect(await relationsOf(store, b)).toEqual([]);

        await store.deleteEntity(a);
        await store.purgeEntities([a]);
        expect(await store.getEntity(link.id)).toBeNull();
      });

      test('typing into a note another window purged keeps the text, under the same id, with its links', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const base = (await store.getEntity(a))!.content;
        await store.deleteEntity(a);
        await store.purgeEntities([a]);
        const body = bodyWithChips([link.id, b]);
        await expect(store.saveContent(a, body)).rejects.toThrow(/not found/); // only an editor may bring it back
        await expect(store.patchEntity(a, { title: 'x' })).rejects.toBeInstanceOf(EntityNotFoundError);
        const saved = await store.saveContent(a, body, { baseVersions: [contentVersion(base)], recreateAs: { title: 'Mine' } });
        expect(saved).toMatchObject({ recreated: true, created: [link.id], unresolved: [] });
        expect(await store.getEntity(a)).toMatchObject({ kind: 'note', title: 'Mine', content: body, deletedAt: null });
        expect(await relationsOf(store, b)).toEqual([link.id]);
      });

      test('a staged edit of a purged note is dropped with it', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'A');
        store.stageEdit({ entityId: a, content: textDoc('staged') });
        await store.deleteEntity(a);
        await store.purgeEntities([a]);
        await addEntity(store, 'another note, same id', { id: a });
        store.close();
        const reloaded = profile.open();
        await reloaded.init();
        expect((await reloaded.getEntity(a))!.plainText).toBe('another note, same id');
      });

      test('search stays exact after purges and new notes (SQLite reuses row ids)', async () => {
        const store = await newStore();
        const ids: string[] = [];
        for (const word of ['apple', 'banana', 'cherry']) ids.push(await addEntity(store, word));
        await store.deleteEntity(ids[2]);
        await store.purgeEntities([ids[2]]);
        const next = await addEntity(store, 'damson');
        expect(await store.listEntities({ search: 'cherry' })).toEqual([]);
        expect((await store.listEntities({ search: 'damson' })).map((e) => e.id)).toEqual([next]);
      });
    });

    describe('undo checks: expect (T1.10)', () => {
      /** The call's StateChangedError, or a failure if it didn't throw one. */
      const refusal = async (call: Promise<unknown>): Promise<readonly string[]> => {
        try {
          await call;
        } catch (e) {
          if (e instanceof StateChangedError) return e.ids;
          throw e;
        }
        throw new Error('expected a StateChangedError');
      };
      const states = async (store: IGraphStore, ids: string[]) =>
        Promise.all(ids.map(async (id) => {
          const row = await store.getEntity(id);
          return row ? (row.deletedAt === null ? 'active' : `deleted@${row.deletedAt}`) : 'missing';
        }));

      test('the undo of a delete restores it while it is still deleted', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        await store.deleteEntity(a, { expect: 'active' });
        expect((await store.getEntity(a))!.deletedAt).not.toBeNull();
        await store.restoreEntity(a, { expect: 'deleted' });
        expect((await store.getEntity(a))!.deletedAt).toBeNull();
      });

      test('a restore that expects a deleted entity refuses an active or missing one, and writes nothing', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        await store.deleteEntity(b);
        await store.purgeEntities([b]);
        const before = await store.getEntity(a);
        expect(await refusal(store.restoreEntity(a, { expect: 'deleted' }))).toEqual([a]);
        expect(await refusal(store.restoreEntity(b, { expect: 'deleted' }))).toEqual([b]);
        expect(await store.getEntity(a)).toEqual(before);
        expect(await store.getEntity(b)).toBeNull();
      });

      test('a delete that expects an active entity refuses a deleted or missing one, and keeps its delete stamp', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        await store.deleteEntity(a);
        const deleted = await store.getEntity(a);
        expect(await refusal(store.deleteEntity(a, { expect: 'active' }))).toEqual([a]);
        expect(await refusal(store.deleteEntity('missing', { expect: 'active' }))).toEqual(['missing']);
        expect(await store.getEntity(a)).toEqual(deleted);
      });

      test('many ids: all or nothing, and the error names only those that changed', async () => {
        const store = await newStore();
        const ids = [await addEntity(store, 'A'), await addEntity(store, 'B'), await addEntity(store, 'C')];
        await store.deleteEntity(ids[1]);
        const before = await states(store, ids);
        expect(await refusal(store.deleteEntities(ids, { expect: 'active' }))).toEqual([ids[1]]);
        expect(await states(store, ids)).toEqual(before);

        await store.deleteEntities([ids[0], ids[2]]);
        await store.restoreEntity(ids[1]);
        const deleted = await states(store, ids);
        expect(await refusal(store.restoreEntities(ids, { expect: 'deleted' }))).toEqual([ids[1]]);
        expect(await states(store, ids)).toEqual(deleted);
      });

      test('an import undone and redone: its notes and the links between them come back in one write', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        const ids = [a, b, link.id];
        await store.deleteEntities(ids, { expect: 'active' });
        expect(await states(store, ids)).not.toContain('active');
        await settle(); // the earlier writes' announcements
        const changes: string[][] = [];
        const stop = store.subscribe((changed) => changes.push([...changed]));
        await store.restoreEntities(ids, { expect: 'deleted' });
        await settle();
        stop();
        expect(await states(store, ids)).toEqual(['active', 'active', 'active']);
        expect(await relationsOf(store, a)).toEqual([link.id]);
        expect(changes).toHaveLength(1); // one write
        await store.deleteEntities(ids, { expect: 'active' }); // and the undo again
        expect(await states(store, ids)).not.toContain('active');
      });

      test('another window restored the note: the first window’s undo of its delete is refused', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        const second = profile.open();
        await first.init();
        await second.init();
        const a = await addEntity(first, 'A');
        await first.deleteEntity(a, { expect: 'active' });
        await second.restoreEntity(a);
        await second.patchEntity(a, { title: 'A, edited in the second window' });
        expect(await refusal(first.restoreEntity(a, { expect: 'deleted' }))).toEqual([a]);
        // and the redo of the delete, after the other window deleted it again, is refused too
        await second.deleteEntity(a);
        const deleted = await first.getEntity(a);
        expect(await refusal(first.deleteEntity(a, { expect: 'active' }))).toEqual([a]);
        expect(await first.getEntity(a)).toEqual(deleted);
        first.close();
        second.close();
      });

      test('a removed member comes back under its id, and brings back the relation its removal auto-deleted, in one write', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({ roles: [{ targetId: a, roleName: 'member' }] });
        const [slot] = await store.getRelationRoles(rel.id);
        await store.unlinkRole(slot.id, { expect: 'present' });
        expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull(); // no members left, no title: auto-deleted
        const { id, relationId, targetId, targetBlockId, roleName, sortOrder } = slot;
        await settle();
        const changes: string[][] = [];
        const stop = store.subscribe((changed) => changes.push([...changed]));
        await store.linkRole({ id, relationId, targetId, targetBlockId, roleName, sortOrder, allowDeletedTarget: true, undoing: true });
        await settle();
        stop();
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect((await store.getRelationRoles(rel.id)).map((r) => r.id)).toEqual([slot.id]);
        expect(changes).toHaveLength(1);
        // Undone twice (another window put it back first): refused, nothing written.
        expect(await refusal(store.linkRole({ id, relationId, targetId, roleName, allowDeletedTarget: true, undoing: true }))).toEqual([slot.id]);
      });

      test('the relation the user deleted, or deleted for good, is not revived by putting a member back', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({ title: 'kept', roles: [{ targetId: a, roleName: 'member' }] });
        const [slot] = await store.getRelationRoles(rel.id);
        await store.unlinkRole(slot.id);
        await store.deleteEntity(rel.id); // into the Trash, by the user
        const input = { id: slot.id, relationId: rel.id, targetId: a, roleName: 'member', allowDeletedTarget: true, undoing: true };
        expect(await refusal(store.linkRole(input))).toEqual([rel.id]);
        expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
        expect(await store.getRelationRoles(rel.id)).toEqual([]);
        await store.purgeEntities([rel.id]);
        expect(await refusal(store.linkRole(input))).toEqual([rel.id]);
        // A redo of an added member whose member went to the Trash meanwhile: refused too.
        const other = await store.createRelation({ title: 'other', roles: [{ targetId: a, roleName: 'member' }] });
        const b = await addEntity(store, 'B');
        await store.deleteEntity(b);
        expect(await refusal(store.linkRole({ relationId: other.id, targetId: b, roleName: 'member', undoing: true }))).toEqual([b]);
        expect(await refusal(store.linkRole({ relationId: other.id, targetId: 'missing', roleName: 'member', undoing: true }))).toEqual(['missing']);
        expect(await store.getRelationRoles(other.id)).toHaveLength(1);
      });

      test('a slot removal that expects the slot refuses a missing one, one renamed since, and one in a deleted relation', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const rel = await store.createRelation({ title: 'R', roles: [{ targetId: a, roleName: 'cause' }, { targetId: b, roleName: 'effect' }] });
        const [cause, effect] = await store.getRelationRoles(rel.id);
        expect(await refusal(store.unlinkRole('missing', { expect: 'present' }))).toEqual(['missing']);
        await store.patchRole(cause.id, { roleName: 'reason' });
        expect(await refusal(store.unlinkRole(cause.id, { expect: { roleName: 'cause' } }))).toEqual([cause.id]);
        await store.deleteEntity(rel.id);
        expect(await refusal(store.unlinkRole(effect.id, { expect: 'present' }))).toEqual([effect.id]);
        await store.restoreEntity(rel.id);
        expect((await store.getRelationRoles(rel.id)).map((r) => r.roleName)).toEqual(['reason', 'effect']);
        await store.unlinkRole(effect.id, { expect: { roleName: 'effect' } });
        expect((await store.getRelationRoles(rel.id)).map((r) => r.roleName)).toEqual(['reason']);
      });

      test('an added member taken back: the relation stays as it was before, even with no member left', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({});
        const slot = await store.linkRole({ id: 'slot-1', relationId: rel.id, targetId: a, roleName: 'member' });
        await store.unlinkRole(slot.id, { expect: { roleName: 'member' }, undoingAdd: true });
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect(await store.getRelationRoles(rel.id)).toEqual([]);
        // Redone: the same slot again.
        await store.linkRole({ id: 'slot-1', relationId: rel.id, targetId: a, roleName: 'member', undoing: true });
        expect((await store.getRelationRoles(rel.id)).map((r) => r.id)).toEqual(['slot-1']);
        // Removed by hand, the same slot leaves an empty relation that goes (the lifecycle rule).
        await store.unlinkRole('slot-1');
        expect((await store.getEntity(rel.id))!.deletedAt).not.toBeNull();
      });

      // A card dropped on a hub (decision #156).
      describe('a member added once (`keepExisting`)', () => {
        const slots = async (store: IGraphStore, id: string) => (await store.getRelationRoles(id)).map((r) => `${r.targetId}${r.targetBlockId ? '#' : ''}:${r.roleName}`);

        test('a slot for the whole note, under any role, is given back and nothing is written', async () => {
          const store = await newStore();
          const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
          const rel = await store.createRelation({});
          const first = await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member', keepExisting: true });
          const other = await store.linkRole({ relationId: rel.id, targetId: b, roleName: 'evidence' });
          await settle();
          const before = graphOf(await store.exportGraph());
          const events: unknown[] = [];
          store.subscribe((ids) => events.push(ids));
          for (const [targetId, slot] of [[a, first], [b, other]] as const) {
            expect(await store.linkRole({ relationId: rel.id, targetId, roleName: 'member', keepExisting: true })).toEqual(slot);
          }
          await settle();
          expect(graphOf(await store.exportGraph())).toEqual(before);
          expect(events).toEqual([]);
          // Without the option it is added again, as before; with two, the first is given back.
          await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member' });
          expect((await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member', keepExisting: true })).id).toBe(first.id);
          expect(await slots(store, rel.id)).toEqual([`${a}:member`, `${b}:evidence`, `${a}:member`]);
        });

        test('a slot for a block of the note doesn’t count', async () => {
          const store = await newStore();
          const a = await addEntity(store, 'A');
          const rel = await store.createRelation({});
          await store.linkRole({ relationId: rel.id, targetId: a, targetBlockId: 'blk', roleName: 'cause' });
          await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member', keepExisting: true });
          expect(await slots(store, rel.id)).toEqual([`${a}#:cause`, `${a}:member`]);
        });

        test('a note or a relation in the Trash is refused, also where the slot is there', async () => {
          const store = await newStore();
          const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
          const rel = await store.createRelation({ title: 'R' });
          await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member' });
          await store.linkRole({ relationId: rel.id, targetId: b, roleName: 'member' });
          const add = () => store.linkRole({ relationId: rel.id, targetId: a, roleName: 'member', keepExisting: true });
          await store.deleteEntity(a);
          await expect(add()).rejects.toThrow(/Changed since/);
          await store.restoreEntity(a);
          await store.deleteEntity(rel.id);
          await expect(add()).rejects.toThrow(/Changed since/);
        });

        test('asked twice at once, from two windows, it makes one slot', async () => {
          const profile = harness.newProfile();
          const [here, elsewhere] = [profile.open(), profile.open()];
          await here.init();
          await elsewhere.init();
          const a = await addEntity(here, 'A');
          const rel = await here.createRelation({ title: 'R' });
          const add = (store: IGraphStore, id: string) => store.linkRole({ id, relationId: rel.id, targetId: a, roleName: 'member', keepExisting: true });
          const [one, two] = await Promise.all([add(here, 's1'), add(elsewhere, 's2')]);
          expect(one.id).toBe(two.id);
          expect((await here.getRelationRoles(rel.id)).length).toBe(1);
          here.close();
          elsewhere.close();
        });

        test('the addition undone and redone refuses a slot that was renamed or points elsewhere, and follows the Trash', async () => {
          const changes = {
            'the role renamed': (store: IGraphStore) => store.patchRole('s', { roleName: 'cause' }),
            'another note in the slot': (store: IGraphStore, other: string) => store.swapMember('s', { targetId: other, targetBlockId: null }),
            'a block in the slot': (store: IGraphStore) => store.patchRole('s', { targetBlockId: 'blk' }),
            'an empty block in the slot, which is none': (store: IGraphStore) => store.patchRole('s', { targetBlockId: '' }),
            'the note in the Trash': (store: IGraphStore, _: string, a: string) => store.deleteEntity(a),
            'the note deleted for good': async (store: IGraphStore, _: string, a: string) => {
              await store.deleteEntity(a);
              await store.purgeEntities([a]);
            },
          };
          const results: Record<string, string> = {};
          for (const [what, change] of Object.entries(changes)) {
            const store = await newStore();
            const [a, other] = [await addEntity(store, 'A'), await addEntity(store, 'Other')];
            const rel = await store.createRelation({ title: 'R' });
            const slot = { id: 's', relationId: rel.id, targetId: a, roleName: 'member' };
            const history = new UndoHistory();
            const done = store.linkRole({ ...slot, keepExisting: true });
            history.record(addedMemberStep(store, slot, 'A', null), done);
            await done;
            await change(store, other, a);
            const undone = (await history.undo()).kind;
            results[what] = undone === 'done' ? `done, then ${(await history.redo()).kind}` : undone;
          }
          expect(results).toEqual({
            'the role renamed': 'refused',
            'another note in the slot': 'refused',
            'a block in the slot': 'refused',
            'an empty block in the slot, which is none': 'done, then done',
            'the note in the Trash': 'done, then refused',
            'the note deleted for good': 'refused',
          });
        });
      });

      // "+ Add node" with Create makes a note and its slot: whatever stops one stops the other (decision #120).
      describe('a member added with its note is one change', () => {
        /** Two windows, a relation, and the note and slot the first window added to it, as the Inspector does. */
        const added = async () => {
          const profile = harness.newProfile();
          const [here, elsewhere] = [profile.open(), profile.open()];
          await here.init();
          await elsewhere.init();
          const rel = await here.createRelation({ title: 'R' });
          const slot = { id: 'slot-1', relationId: rel.id, targetId: 'fresh', roleName: 'member' };
          const history = new UndoHistory();
          const done = here.linkRole({ ...slot, newTarget: { title: 'Fresh' } });
          history.record(addedMemberStep(here, slot, 'Fresh', slot.targetId), done);
          await done;
          const look = async () => ({
            note: (await states(here, ['fresh']))[0].split('@')[0],
            slots: (await here.getRelationRoles(rel.id)).map((r) => `${r.id}:${r.active}`),
          });
          const close = () => [here, elsewhere].forEach((store) => store.close());
          return { here, elsewhere, rel, history, look, close };
        };
        const everything = async (store: IGraphStore) => graphOf(await store.exportGraph());
        const both = { note: 'active', slots: ['slot-1:true'] };
        const neither = { note: 'deleted', slots: [] as string[] };

        test('added, undone, redone: the note and the slot together, each time in one write', async () => {
          const { here, rel, history, look, close } = await added();
          expect(await look()).toEqual(both);
          expect(await here.getEntity('fresh')).toMatchObject({ kind: 'note', title: 'Fresh', content: '' });
          await settle();
          const events: string[][] = [];
          here.subscribe((ids) => events.push([...ids].sort()));
          for (let round = 0; round < 2; round++) {
            expect((await history.undo()).kind).toBe('done');
            expect(await look()).toEqual(neither);
            expect((await here.listTrash()).map((e) => e.id)).toEqual(['fresh']); // where the user can find it
            expect((await here.getEntity(rel.id))!.deletedAt).toBeNull(); // as it was before the add
            expect((await history.redo()).kind).toBe('done');
            expect(await look()).toEqual(both);
          }
          await settle();
          expect(events).toEqual(Array.from({ length: 4 }, () => ['fresh', rel.id].sort()));
          expect((await here.listTrash()).map((e) => e.id)).toEqual([]);
          close();
        });

        test('an add that is refused makes no note', async () => {
          const store = await newStore();
          const rel = await store.createRelation({ title: 'R' });
          const a = await addEntity(store, 'A');
          await store.linkRole({ id: 'taken', relationId: rel.id, targetId: a, roleName: 'member' });
          const add = (over: object) => store.linkRole({ relationId: rel.id, targetId: 'fresh', roleName: 'member', newTarget: { title: 'Fresh' }, ...over });
          const before = await everything(store);
          await expect(add({ relationId: 'missing' })).rejects.toThrow(/not found/);
          await expect(add({ relationId: a })).rejects.toThrow(/Not a relation/);
          expect(await refusal(add({ id: 'taken' }))).toEqual(['taken']);
          expect(await refusal(add({ targetId: a }))).toEqual([a]); // never over an entity that is there
          expect(await everything(store)).toEqual(before);
          await store.deleteEntity(rel.id);
          await expect(add({})).rejects.toThrow(/deleted/);
          expect(await store.getEntity('fresh')).toBeNull();
        });

        test('a redo refused because the relation went to the Trash, or for good, leaves the note in the Trash', async () => {
          for (const gone of ['the Trash', 'for good']) {
            const { here, elsewhere, rel, history, look, close } = await added();
            await history.undo();
            await elsewhere.deleteEntity(rel.id);
            if (gone === 'for good') await elsewhere.purgeEntities([rel.id]);
            const before = await everything(here);
            expect([gone, (await history.redo()).kind]).toEqual([gone, 'refused']);
            expect(await look()).toEqual(neither);
            expect(await everything(here)).toEqual(before);
            close();
          }
        });

        test('an undo refused because the slot was renamed elsewhere leaves the note and the slot', async () => {
          const { here, elsewhere, history, look, close } = await added();
          await elsewhere.patchRole('slot-1', { roleName: 'evidence' });
          const before = await everything(here);
          expect((await history.undo()).kind).toBe('refused');
          expect(await look()).toEqual(both);
          expect(await everything(here)).toEqual(before);
          close();
        });

        test('a write that fails changes nothing, and the step can be tried again', async () => {
          const { here, history, look, close } = await added();
          for (const [step, was, becomes] of [['undo', both, neither], ['redo', neither, both]] as const) {
            // Whichever of the step's writes fails, there must be no half of it.
            for (const nth of [1, 2]) {
              const restore = failWrite(here, nth);
              const outcome = (await history[step]()).kind;
              restore();
              expect([step, nth, outcome, await look()]).toEqual([step, nth, outcome, outcome === 'failed' ? was : becomes]);
              if (outcome === 'done') await history[step === 'undo' ? 'redo' : 'undo']();
            }
            expect((await history[step]()).kind).toBe('done');
            expect(await look()).toEqual(becomes);
          }
          close();
        });

        test('a note changed elsewhere meanwhile stays as it is; the slot still goes and comes back', async () => {
          const { elsewhere, history, look, close } = await added();
          await history.undo();
          await elsewhere.restoreEntity('fresh'); // from the Trash, in the other window
          await elsewhere.patchEntity('fresh', { title: 'Kept' });
          expect((await history.redo()).kind).toBe('done');
          expect(await look()).toEqual(both);
          expect((await elsewhere.getEntity('fresh'))!.title).toBe('Kept');
          // Deleted for good after the undo: the member is gone, so the redo is refused.
          await history.undo();
          await elsewhere.purgeEntities(['fresh']);
          expect((await history.redo()).kind).toBe('refused');
          expect(await look()).toEqual({ note: 'missing', slots: [] });
          close();
        });

        test('the undo takes the note’s own links with it, and the redo brings them back', async () => {
          const { here, history, look, close } = await added();
          const a = await addEntity(here, 'A');
          const link = await typeLink(here, a, 'fresh');
          await history.undo();
          expect([await look(), await states(here, [link.id])]).toEqual([neither, [expect.stringMatching(/^deleted/)]]);
          await history.redo();
          expect([await look(), await states(here, [link.id])]).toEqual([both, ['active']]);
          close();
        });
      });

      test('a role rename undone: the name comes back, refused if renamed since; the link stays upgraded', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        const second = profile.open();
        await first.init();
        await second.init();
        const a = await addEntity(first, 'A');
        const b = await addEntity(first, 'B');
        const link = await typeLink(first, a, b);
        const target = (await first.getRelationRoles(link.id)).find((r) => r.targetId === b)!;
        await first.patchRole(target.id, { roleName: 'cites' }, { expect: { roleName: target.roleName } });
        expect((await first.getEntity(link.id))!.linkOrigin).toBe('explicit');
        await first.patchRole(target.id, { roleName: target.roleName }, { expect: { roleName: 'cites' } }); // undo
        expect((await first.getRelationRoles(link.id)).find((r) => r.id === target.id)!.roleName).toBe(target.roleName);
        expect((await first.getEntity(link.id))!.linkOrigin).toBe('explicit'); // one-way
        // The redo, after another window renamed it: refused, and the other window's name stays.
        await second.patchRole(target.id, { roleName: 'quotes' });
        expect(await refusal(first.patchRole(target.id, { roleName: 'cites' }, { expect: { roleName: target.roleName } }))).toEqual([target.id]);
        expect((await first.getRelationRoles(link.id)).find((r) => r.id === target.id)!.roleName).toBe('quotes');
        // A relation in the Trash refuses it too.
        await second.deleteEntity(link.id);
        expect(await refusal(first.patchRole(target.id, { roleName: 'x' }, { expect: { roleName: 'quotes' } }))).toEqual([target.id]);
        first.close();
        second.close();
      });

      test('setPlacements writes several placements in one call and gives back what each was, as stored', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        await store.savePlacement({ viewId: view.id, entityId: a, x: 1, y: 2, styleJson: '' });
        await settle();
        let announced = 0;
        const stop = store.subscribe(() => announced++);
        const before = await store.setPlacements(view.id, [
          { entityId: a, placement: null },
          { entityId: b, placement: { viewId: view.id, entityId: b, x: 5, y: 6, width: 300, styleJson: '{"hidden":true}' } },
        ]);
        await settle();
        stop();
        expect(announced).toBe(1); // one write
        expect(before).toEqual([{ viewId: view.id, entityId: a, x: 1, y: 2, width: null, height: null, styleJson: '{}' }, null]);
        expect(await store.getPlacements(view.id)).toEqual([
          { viewId: view.id, entityId: b, x: 5, y: 6, width: 300, height: null, styleJson: '{"hidden":true}' },
        ]);
        // A placement for an entity that doesn't exist: nothing written.
        const ghost = store.setPlacements(view.id, [
          { entityId: a, placement: { viewId: view.id, entityId: a, x: 0, y: 0, styleJson: '{}' } },
          { entityId: 'missing', placement: { viewId: view.id, entityId: 'missing', x: 0, y: 0, styleJson: '{}' } },
        ]);
        expect(ghost).rejects.toBeInstanceOf(EntityNotFoundError);
        await ghost.catch(() => {});
        expect((await store.getPlacements(view.id)).map((p) => p.entityId)).toEqual([b]);
        // Taking off the board one that isn't there writes nothing, and says it wasn't there.
        expect(await store.setPlacements(view.id, [{ entityId: a, placement: null }])).toEqual([null]);
      });

      test('a whiteboard step undone and redone: refused if another window changed a placement since, all or nothing', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        const second = profile.open();
        await first.init();
        await second.init();
        const [view] = await first.listViews();
        const a = await addEntity(first, 'A');
        const b = await addEntity(first, 'B');
        const at = (entityId: string, x: number) => ({ viewId: view.id, entityId, x, y: 0, styleJson: '{}' });
        await first.savePlacement(at(a, 10));
        // A move of A and an add of B, in one step.
        const changes = [
          { entityId: a, placement: at(a, 20) },
          { entityId: b, placement: at(b, 30) },
        ];
        const before = await first.setPlacements(view.id, changes);
        const undo = () => first.setPlacements(view.id, changes.map((c, i) => ({ entityId: c.entityId, placement: before[i], expect: c.placement })));
        const redo = () => first.setPlacements(view.id, changes.map((c, i) => ({ entityId: c.entityId, placement: c.placement, expect: before[i] })));
        const xs = async () => (await first.getPlacements(view.id)).map((p) => `${p.entityId === a ? 'A' : 'B'}${p.x}`).sort();
        await undo();
        expect(await xs()).toEqual(['A10']);
        await redo();
        expect(await xs()).toEqual(['A20', 'B30']);
        // Another window moves B: the undo is refused, and neither placement changes.
        await second.savePlacement(at(b, 99));
        expect(await refusal(undo())).toEqual([b]);
        expect(await xs()).toEqual(['A20', 'B99']);
        // Another window takes A off the board: refused too.
        await second.savePlacement(at(b, 30));
        await second.removePlacement(view.id, a);
        expect(await refusal(undo())).toEqual([a]);
        // Another window puts things back as they were before the step: the redo expects that, and
        // finds B placed since, so it is refused.
        await second.setPlacements(view.id, [{ entityId: a, placement: at(a, 10) }, { entityId: b, placement: null }]);
        await second.savePlacement(at(b, 5));
        expect(await refusal(redo())).toEqual([b]);
        expect(await xs()).toEqual(['A10', 'B5']);
        first.close();
        second.close();
      });

      test('the undo of a removal from the board is refused once the entity is deleted for good; a note in the Trash keeps its place', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await addEntity(store, 'A');
        const card = { viewId: view.id, entityId: a, x: 1, y: 1, styleJson: '{}' };
        await store.savePlacement(card);
        await store.setPlacements(view.id, [{ entityId: a, placement: null }]);
        await store.deleteEntity(a);
        // In the Trash: the undo puts its place back (the board shows it once it is restored).
        await store.setPlacements(view.id, [{ entityId: a, placement: card, expect: null }]);
        expect((await store.getPlacements(view.id)).map((p) => p.entityId)).toEqual([a]);
        await store.setPlacements(view.id, [{ entityId: a, placement: null, expect: card }]);
        await store.purgeEntities([a]);
        expect(await refusal(store.setPlacements(view.id, [{ entityId: a, placement: card, expect: null }]))).toEqual([a]);
        expect(await store.getPlacements(view.id)).toEqual([]);
      });

      test('purgeEntities returns every id deleted for good, the links that went with them included', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        const link = await typeLink(store, a, b);
        await store.deleteEntity(b);
        expect((await store.purgeEntities([b, a, 'missing'])).sort()).toEqual([b, link.id].sort());
        expect(await store.purgeEntities([b])).toEqual([]);
      });
    });

    describe('reading relations', () => {
      test('active relations only, newest first, each once, with every slot in order and deleted members marked', async () => {
        const store = await newStore();
        const [a, b, c] = [await addEntity(store, 'A'), await addEntity(store, 'B'), await addEntity(store, 'C')];
        const older = await store.createRelation({
          title: 'Older',
          roles: [
            { targetId: a, roleName: 'last', sortOrder: 2 },
            { targetId: b, roleName: 'first', sortOrder: 0 },
            { targetId: a, roleName: 'middle', sortOrder: 1 },
          ],
        });
        const newer = await store.createRelation({ title: 'Newer', roles: [{ targetId: a, roleName: 'x' }, { targetId: older.id, roleName: 'y' }] });
        const gone = await store.createRelation({ title: 'Gone', roles: [{ targetId: a, roleName: 'x' }, { targetId: c, roleName: 'y' }] });
        await store.deleteEntity(gone.id);
        await store.deleteEntity(b);

        const found = await store.getEntityRelations(a);
        expect(found.map((r) => r.relation.id)).toEqual([newer.id, older.id]);
        expect(found[1].relation).toEqual((await store.getEntity(older.id))!);
        expect(found[1].roles).toEqual(await store.getRelationRoles(older.id));
        expect(found[1].roles.map((r) => [r.roleName, r.target?.id, r.active])).toEqual([
          ['first', b, false],
          ['middle', a, true],
          ['last', a, true],
        ]);
        expect(found[1].roles[0].target).toEqual((await store.getEntity(b))!);

        expect(await relationsOf(store, older.id)).toEqual([newer.id]); // a relation about a relation
        expect(await relationsOf(store, c)).toEqual([]);
        expect((await store.getRelationRoles(gone.id)).map((r) => r.targetId)).toEqual([a, c]); // a deleted one, by id
        expect(await store.getRelationRoles('missing')).toEqual([]);
        expect(await store.getEntityRelations('missing')).toEqual([]);
      });
    });

    describe('a heavily linked note', () => {
      const MANY = 120;

      test('can be renamed, in every note that links to it, then deleted and restored with its links', async () => {
        const store = await newStore();
        const hub = await addEntity(store, '', { title: 'Hub' });
        const hosts: string[] = [];
        for (let i = 0; i < MANY; i++) {
          hosts.push(await addEntity(store, ''));
          await typeLink(store, hosts[i], hub);
        }
        await store.patchEntity(hub, { title: 'Renamed' });
        for (const id of hosts) expect((await store.getEntity(id))!.plainText).toBe('see Renamed');
        expect(await store.getEntityRelations(hub)).toHaveLength(MANY);

        await store.deleteEntity(hub);
        expect(await store.getEntityRelations(hub)).toEqual([]);
        await store.restoreEntity(hub);
        expect(await store.getEntityRelations(hub)).toHaveLength(MANY);
        await store.deleteEntity(hub);
        await store.purgeEntities([hub]);
        expect((await store.getEntity(hosts[0]))!.plainText).toBe('see');
      }, 30_000);

      test('can be linked many times from one body, and unlinked again', async () => {
        const store = await newStore();
        const hub = await addEntity(store, '', { title: 'Hub' });
        const a = await addEntity(store, 'before');
        const pasted = Array.from({ length: MANY }, (): [string, string] => ['pasted', hub]);
        expect((await store.saveContent(a, bodyWithChips(...pasted))).created).toHaveLength(MANY);
        expect(await store.getEntityRelations(hub)).toHaveLength(MANY);
        expect((await store.saveContent(a, textDoc('after'))).softDeleted).toHaveLength(MANY);
      }, 30_000);
    });

    describe('self-referential & unary relations', () => {
      test('a bare self-link A -> A has two slots on one node without key collisions', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Recursive idea');
        const rel = await typeLink(store, a, a);

        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => [r.targetId, r.roleName])).toEqual([
          [a, ROLE_SOURCE],
          [a, ROLE_TARGET],
        ]);
        expect(new Set(roles.map((r) => r.id)).size).toBe(2);
        const relations = await store.getEntityRelations(a);
        expect(relations).toHaveLength(1);
        expect(relations[0].roles).toHaveLength(2);

        // Still a bare link: chip removal soft-deletes, undo restores.
        expect((await store.saveContent(a, textDoc('no chip'))).softDeleted).toEqual([rel.id]);
        expect((await store.saveContent(a, bodyWithChips([rel.id, a]))).restored).toEqual([rel.id]);

        // Deleting A drops both slots (0 < 2): auto-deleted, and restored with A.
        await store.deleteEntity(a);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNumber();
        await store.restoreEntity(a);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
      });

      test('an explicit self-referential relation survives losing one of its two slots', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({
          roles: [
            { targetId: a, roleName: ROLE_SOURCE },
            { targetId: a, roleName: ROLE_TARGET },
          ],
        });
        const [first] = await store.getRelationRoles(rel.id);
        await store.unlinkRole(first.id);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect(await store.getRelationRoles(rel.id)).toHaveLength(1);
      });

      test('a unary relation survives member and link checks', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Block with an open question');
        const unary = await store.createRelation({
          title: 'Open question',
          props: { type: 'question' },
          roles: [{ targetId: a, roleName: 'subject' }],
        });
        expect(await store.getRelationRoles(unary.id)).toHaveLength(1);
        expect(await relationsOf(store, a)).toEqual([unary.id]);

        // Saving A's body (no chips) must not touch an explicit relation.
        expect((await store.saveContent(a, textDoc('edited'))).softDeleted).toEqual([]);

        // Losing its only member: annotated, so it is kept with 0 active slots.
        await store.deleteEntity(a);
        expect((await store.getEntity(unary.id))!.deletedAt).toBeNull();
        const [slot] = await store.getRelationRoles(unary.id);
        expect(slot.active).toBe(false);
        await store.unlinkRole(slot.id);
        expect((await store.getEntity(unary.id))!.deletedAt).toBeNull();
      });

      test('an un-annotated unary relation is auto-deleted with its member and restored with it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const unary = await store.createRelation({ roles: [{ targetId: a, roleName: 'subject' }] });
        await store.deleteEntity(a);
        expect((await store.getEntity(unary.id))!.deletedAt).toBeNumber();
        await store.restoreEntity(a);
        expect((await store.getEntity(unary.id))!.deletedAt).toBeNull();
      });

      test('repeated roles for the same node are allowed', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const rel = await store.createRelation({ title: 'Repeats' });
        await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'example' });
        await store.linkRole({ relationId: rel.id, targetId: a, roleName: 'example' });
        const roles = await store.getRelationRoles(rel.id);
        expect(roles.map((r) => [r.roleName, r.sortOrder])).toEqual([
          ['example', 0],
          ['example', 1],
        ]);
      });
    });

    describe('staged edits (refresh or close during a save)', () => {
      test('a staged title and body are saved by the next init, chips reconciled', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Alpha');
        const b = await addEntity(store, 'Beta');
        const relId = newId();
        const body = bodyWithChips([relId, b]);
        store.stageEdit({ entityId: a, title: 'Staged title', content: body });
        store.close(); // the page went away before any save landed

        const reloaded = profile.open();
        await reloaded.init();
        const entity = (await reloaded.getEntity(a))!;
        expect(entity.title).toBe('Staged title');
        expect(extractChips(entity.content).map((c) => c.relationId)).toEqual([relId]);
        expect(await relationsOf(reloaded, b)).toEqual([relId]); // recreated under the chip's id
        reloaded.close();

        // Replayed once: a later reload doesn't save it again over newer edits.
        const again = profile.open();
        await again.init();
        await again.saveContent(a, textDoc('newer'));
        again.close();
        const last = profile.open();
        await last.init();
        expect((await last.getEntity(a))!.content).toBe(textDoc('newer'));
      });

      test('a save started after staging replaces the staged edit', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Alpha');
        store.stageEdit({ entityId: a, content: textDoc('staged'), title: 'staged' });
        await store.saveContent(a, textDoc('saved later'));
        await store.patchEntity(a, { title: 'saved later' });
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        const entity = (await reloaded.getEntity(a))!;
        expect(entity.content).toBe(textDoc('saved later'));
        expect(entity.title).toBe('saved later');
      });

      test('a save already in flight when the edit was staged does not replace it', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Alpha');
        const older = store.saveContent(a, textDoc('older'));
        store.stageEdit({ entityId: a, content: textDoc('newest') });
        await older;
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        expect((await reloaded.getEntity(a))!.content).toBe(textDoc('newest'));
      });

      test('a staged edit for an entity that does not exist is dropped', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        store.stageEdit({ entityId: 'missing', content: textDoc('nowhere') });
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        expect(await reloaded.getEntity('missing')).toBeNull();
        expect(await reloaded.listEntities({ includeDeleted: true })).toEqual([]);
      });
    });

    describe('titles staged in one window and changed in another (decision #102)', () => {
      /** A note open in two windows; `gone` is the one whose page goes away. */
      const twoWindows = async () => {
        const profile = harness.newProfile();
        const [gone, other] = [profile.open(), profile.open()];
        await gone.init();
        await other.init();
        const id = await addEntity(gone, 'Body', { title: 'Loaded' });
        /** The title in a store opened now: a reload. */
        const reload = async (prepare: (next: IGraphStore) => void = () => {}) => {
          const next = profile.open();
          prepare(next);
          await next.init();
          const title = (await next.getEntity(id))?.title;
          next.close();
          return title;
        };
        return { profile, gone, other, id, reload };
      };
      const failTitle = (next: IGraphStore) =>
        duringTitleRecovery(next, () => {
          throw new Error('database is locked');
        });
      const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
        const logged = spyOn(console, 'error').mockImplementation(() => {});
        try {
          const result = await run();
          expect(logged).toHaveBeenCalledTimes(1);
          return result;
        } finally {
          logged.mockRestore();
        }
      };

      test('a title another window saves while init saves the staged one stays; the staged body is saved', async () => {
        for (const settled of [true, false]) {
          const { profile, gone, other, id, reload } = await twoWindows();
          if (!settled) keepStagedCopies(other);
          gone.stageEdit({ entityId: id, title: 'Staged', content: textDoc('staged') });
          gone.close();
          const during = (next: IGraphStore) =>
            duringTitleRecovery(next, async () => {
              await other.patchEntity(id, { title: 'Newer' });
            });
          expect(await reload(during)).toBe('Newer');
          expect(await reload()).toBe('Newer');
          const last = profile.open();
          await last.init();
          expect((await last.getEntity(id))!.content).toBe(textDoc('staged'));
          last.close();
          other.close();
        }
      });

      test('a newer title stays when its window went away before it removed the staged one', async () => {
        const { gone, other, id, reload } = await twoWindows();
        keepStagedCopies(other);
        gone.stageEdit({ entityId: id, title: 'Staged' });
        await other.patchEntity(id, { title: 'Newer' });
        gone.close();
        other.close();
        expect(await reload()).toBe('Newer');
      });

      test('a staged title init couldn’t save is saved by the next start, but not over a newer one', async () => {
        for (const newer of [false, true]) {
          const { gone, other, id, reload } = await twoWindows();
          keepStagedCopies(other);
          gone.stageEdit({ entityId: id, title: 'Staged' });
          gone.close();
          expect(await quietly(() => reload(failTitle))).toBe('Loaded');
          if (newer) await other.patchEntity(id, { title: 'Newer' });
          other.close();
          for (let start = 0; start < 2; start++) expect(await reload()).toBe(newer ? 'Newer' : 'Staged');
        }
      });

      test('a title another window stages while init saves an older one is kept for the next start, even the same text', async () => {
        for (const text of ['Newer', 'Staged']) {
          const { gone, other, id, reload } = await twoWindows();
          gone.stageEdit({ entityId: id, title: 'Staged' });
          gone.close();
          const during = (next: IGraphStore) =>
            duringTitleRecovery(next, async () => {
              if (text === 'Staged') await other.patchEntity(id, { title: 'Between' });
              other.stageEdit({ entityId: id, title: text });
              other.close();
            });
          await reload(during);
          expect(await reload()).toBe(text);
        }
      });

      test('the page going away doesn’t make a title under way, or one that failed, newer than it is', async () => {
        for (const failed of [false, true]) {
          const { gone, other, id, reload } = await twoWindows();
          stopAnswering(gone);
          if (failed) Object.assign((gone as unknown as { backend: object }).backend, { run: () => Promise.reject(new Error('database is locked')) });
          const titleStamp = gone.editStamp();
          const older = gone.patchEntity(id, { title: 'Older' }, { titleStamp });
          if (failed) await expect(older).rejects.toThrow('database is locked');
          await other.patchEntity(id, { title: 'Newer' });
          gone.stageEdit({ entityId: id, title: 'Older', titleStamp }); // what that window never heard was saved
          expect(await reload()).toBe('Newer');

          // Typed after it: newer, whatever is under way.
          void gone.patchEntity(id, { title: 'Older' }).catch(() => {});
          gone.stageEdit({ entityId: id, title: 'Typed last' });
          expect(await reload()).toBe('Typed last');
          other.close();
        }
      });

      test('the same unsaved title staged again as the page goes is no newer than the first time', async () => {
        const { gone, other, id, reload } = await twoWindows();
        const titleStamp = gone.editStamp();
        gone.stageEdit({ entityId: id, title: 'Hidden', titleStamp }); // the tab was hidden, its save still waiting
        await other.patchEntity(id, { title: 'Newer' });
        gone.stageEdit({ entityId: id, title: 'Hidden', titleStamp }); // and then closed
        expect(await reload()).toBe('Newer');
        gone.stageEdit({ entityId: id, title: 'Hidden' }); // the same text, typed now
        expect(await reload()).toBe('Hidden');
        gone.close();
        other.close();
      });

      test('an older title staged late never takes the place of a newer staged one', async () => {
        const { gone, other, id, reload } = await twoWindows();
        stopAnswering(gone);
        const titleStamp = gone.editStamp();
        other.stageEdit({ entityId: id, title: 'Newer' });
        gone.stageEdit({ entityId: id, title: 'Older', titleStamp, content: textDoc('kept') });
        other.close();
        expect(await reload()).toBe('Newer');
      });

      test('a title init saved is as new as when it was staged: an older one left behind later doesn’t replace it', async () => {
        const { gone, other, id, reload } = await twoWindows();
        stopAnswering(gone);
        const titleStamp = gone.editStamp();
        other.stageEdit({ entityId: id, title: 'Newer' });
        other.close();
        expect(await reload()).toBe('Newer');
        gone.stageEdit({ entityId: id, title: 'Older', titleStamp });
        expect(await reload()).toBe('Newer');
      });

      test('two windows whose titles got the same stamp: the one that landed stays', async () => {
        const { gone, other, id, reload } = await twoWindows();
        const titleStamp = gone.editStamp(); // windows in two processes hear of each other's last stamp a moment late
        keepStagedCopies(other);
        gone.stageEdit({ entityId: id, title: 'Staged', titleStamp });
        await other.patchEntity(id, { title: 'Saved' }, { titleStamp });
        gone.close();
        other.close();
        expect(await reload()).toBe('Saved');
      });

      test('a note deleted permanently while init saves its title stays gone, with nothing to report', async () => {
        const { profile, gone, other, id } = await twoWindows();
        gone.stageEdit({ entityId: id, title: 'Staged' });
        gone.close();
        const next = profile.open();
        duringTitleRecovery(next, async () => {
          await other.deleteEntity(id);
          await other.purgeEntities([id]);
        });
        const logged = spyOn(console, 'error').mockImplementation(() => {});
        await next.init();
        expect(logged).not.toHaveBeenCalled();
        logged.mockRestore();
        expect(await next.getEntity(id)).toBeNull();
        next.close();
        other.close();
      });

      test('a staged title is an edit like any other: the entity is re-dated, and a plain link becomes explicit', async () => {
        const { profile, gone, other, id } = await twoWindows();
        other.close();
        const link = await typeLink(gone, id, await addEntity(gone, 'Target'));
        const before = (await gone.getEntity(link.id))!;
        expect(before.linkOrigin).toBe('inline');
        gone.stageEdit({ entityId: link.id, title: 'supports' });
        gone.close();
        await settle(); // the clock moves on
        const next = profile.open();
        await next.init();
        const after = (await next.getEntity(link.id))!;
        expect(after).toMatchObject({ title: 'supports', linkOrigin: 'explicit' });
        expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
        next.close();
      });

      test('a title that landed is typed again later: it is as new as when it was typed again', async () => {
        const { gone, other, id, reload } = await twoWindows();
        await gone.patchEntity(id, { title: 'Again' });
        await other.patchEntity(id, { title: 'Between' });
        other.close();
        gone.stageEdit({ entityId: id, title: 'Again' });
        gone.close();
        expect(await reload()).toBe('Again');
      });

      test('two windows within one millisecond: the later title wins, landed or staged', async () => {
        const stopped = (next: IGraphStore) => stopClock(next, 9e12);
        for (const stagedLast of [false, true]) {
          const { gone, other, id, reload } = await twoWindows();
          stopped(gone);
          stopped(other);
          keepStagedCopies(other);
          if (!stagedLast) gone.stageEdit({ entityId: id, title: 'Staged' });
          await other.patchEntity(id, { title: 'Saved' });
          if (stagedLast) gone.stageEdit({ entityId: id, title: 'Staged' });
          gone.close();
          other.close();
          expect(await reload(stopped)).toBe(stagedLast ? 'Staged' : 'Saved');
        }
      });

      test('titles written with the whole entity, or with a note typed back after a permanent delete, count too', async () => {
        for (const back of [false, true]) {
          const { profile, gone, other, id, reload } = await twoWindows();
          gone.stageEdit({ entityId: id, title: 'Staged' });
          const staged = profile.open();
          if (back) {
            await other.deleteEntity(id);
            keepStagedCopies(other);
            Object.assign((other as unknown as { staged: object }).staged, { drop: () => {} });
            await other.purgeEntities([id]);
            await other.saveContent(id, textDoc('typed on'), { baseVersions: ['x'], recreateAs: { title: 'Newer' } });
          } else {
            await other.upsertEntity({ ...(await other.getEntity(id))!, title: 'Newer' });
          }
          staged.close();
          gone.close();
          other.close();
          expect(await reload()).toBe('Newer');
        }
      });

      test('other changes of the note since then don’t hold its staged title back', async () => {
        const { gone, other, id, reload } = await twoWindows();
        gone.stageEdit({ entityId: id, title: 'Staged' });
        gone.close();
        await other.patchEntity(id, { props: { a: 1 } });
        await other.saveContent(id, textDoc('other body'));
        await other.deleteEntity(id);
        other.close();
        expect(await reload()).toBe('Staged');
      });
    });

    describe('a title whose save comes late: tried again, or slow (decision #103)', () => {
      /** The title field of a note in this window, and another window on the same note. */
      const field = async () => {
        const profile = harness.newProfile();
        const [store, other] = [profile.open(), profile.open()];
        await store.init();
        await other.init();
        const id = await addEntity(store, 'Body', { title: 'Loaded' });
        const shown: string[] = [];
        const errors: unknown[] = [];
        const open = () => new TitleSaver({ store, entityId: id, onError: (e) => errors.push(e), onReplaced: (title) => shown.push(title) });
        const { backend } = store as unknown as { backend: StorageBackend };
        const { run } = backend;
        const database = {
          fails: () => void Object.assign(backend, { run: () => Promise.reject(new Error('database is locked')) }),
          works: () => void Object.assign(backend, { run }),
        };
        const saver = open();
        const typed = async (title: string) => {
          saver.edit(title);
          await saver.flush();
        };
        const failed = async (title: string) => {
          database.fails();
          await expect(typed(title)).rejects.toThrow('database is locked');
          database.works();
        };
        const title = async () => (await other.getEntity(id))!.title;
        /** Closes both windows; the title after a start. */
        const restart = async () => {
          store.close();
          other.close();
          const next = profile.open();
          await next.init();
          const kept = (await next.getEntity(id))!.title;
          next.close();
          return kept;
        };
        return { store, other, id, saver, shown, errors, database, typed, failed, title, restart };
      };
      const notices = (errors: unknown[]) => errors.filter((e) => e instanceof UserNotice).map((e) => e.message);

      test('a failed title tried again does not replace a newer one: the field shows it, and says so (I-15)', async () => {
        const f = await field();
        await f.failed('Older');
        await f.other.patchEntity(f.id, { title: 'Newer' });
        const dated = (await f.other.getEntity(f.id))!.updatedAt;
        const heard: string[] = [];
        await settle(); // what came before is announced
        f.store.subscribe((ids) => heard.push(...ids));
        await f.saver.flush(); // the field lost the focus
        await settle();
        expect(heard).toEqual([f.id]); // the list reads the newer title too
        expect(await f.title()).toBe('Newer');
        expect((await f.other.getEntity(f.id))!.updatedAt).toBe(dated); // nothing was written
        expect(f.shown).toEqual(['Newer']);
        expect(notices(f.errors)).toEqual(['The title “Older” wasn’t saved: this was renamed “Newer” later, in another tab or window.']);
        await f.saver.flush(); // settled: not tried, or said, again
        expect(f.shown).toHaveLength(1);
        expect(await f.restart()).toBe('Newer');
      });

      test('nor when the tab is hidden, the page goes or the window closes, or when that try fails too (I-15)', async () => {
        for (const again of [false, true]) {
          const f = await field();
          await f.failed('Older');
          await f.other.patchEntity(f.id, { title: 'Newer' });
          if (again) f.database.fails();
          expect(stagePendingSaves()).toBe(true);
          await flushPendingSaves().catch(() => {});
          expect(await f.title()).toBe('Newer');
          expect(await settleBeforeClose()).toBe(true);
          f.database.works();
          expect(await f.restart()).toBe('Newer');
          // This window is gone; its saver is still listed for the next one's flush.
          Object.assign(f.store as unknown as { backend: object }, { backend: { run: async () => ({ result: {}, writes: null }) } });
          await flushPendingSaves().catch(() => {});
        }
      });

      test('a failed title nothing has replaced is saved when it is tried again, or by the next start', async () => {
        const f = await field();
        await f.other.patchEntity(f.id, { title: 'Before' });
        await f.failed('Typed');
        await f.saver.flush();
        expect(await f.title()).toBe('Typed');
        expect(f.shown).toEqual([]);
        expect(notices(f.errors)).toEqual([]);
        await f.failed('Typed on');
        expect(stagePendingSaves()).toBe(true);
        await f.saver.flush();
        expect(await f.restart()).toBe('Typed on');
      });

      test('the same text typed again is a new edit: it replaces the newer title', async () => {
        const f = await field();
        await f.failed('Older');
        await f.other.patchEntity(f.id, { title: 'Newer' });
        await f.typed('Older');
        expect(await f.title()).toBe('Older');
        expect(f.shown).toEqual([]);
        expect(await f.restart()).toBe('Older');
      });

      test('a title typed while an older one is tried again decides: nothing is shown in its place', async () => {
        const f = await field();
        await f.failed('Older');
        await f.other.patchEntity(f.id, { title: 'Newer' });
        const trying = f.saver.flush();
        await Promise.resolve(); // the try has started
        f.saver.edit('Typed on');
        await trying;
        await f.saver.flush();
        expect(await f.title()).toBe('Typed on');
        expect(f.shown).toEqual([]);
        expect(notices(f.errors)).toEqual([]);
      });

      test('a title that waited behind a slow save is as old as when it was typed', async () => {
        const f = await field();
        const slow = f.store as unknown as { patchEntity: IGraphStore['patchEntity'] };
        const patch = f.store.patchEntity.bind(f.store);
        let go = () => {};
        const gate = new Promise<void>((resolve) => (go = resolve));
        slow.patchEntity = async (...args) => (await gate, patch(...args));
        f.saver.edit('Ty');
        const first = f.saver.flush();
        f.saver.edit('Typed');
        await f.other.patchEntity(f.id, { title: 'Newer' });
        go();
        await first;
        await f.saver.flush();
        expect(await f.title()).toBe('Newer');
        expect(f.shown).toEqual(['Newer']);
      });

      test('a newer title that is empty, or the same text, is kept too', async () => {
        const f = await field();
        await f.failed('Older');
        await f.other.patchEntity(f.id, { title: '' });
        await f.saver.flush();
        expect(await f.title()).toBe('');
        expect(notices(f.errors)).toEqual(['The title “Older” wasn’t saved: this was renamed later, in another tab or window.']);
        await f.failed('Same');
        await f.other.patchEntity(f.id, { title: 'Same' });
        await f.saver.flush();
        expect(f.shown).toEqual(['']);
        expect(notices(f.errors)).toHaveLength(1); // nothing the user would see changed
      });

      test('a title typed in a note another window deleted permanently is dropped with a notice, and not tried again', async () => {
        const f = await field();
        await f.failed('Older');
        await f.other.deleteEntity(f.id);
        await f.other.purgeEntities([f.id]);
        await f.saver.flush();
        await f.saver.flush();
        expect(notices(f.errors)).toEqual(['This was permanently deleted in another tab or window. Type in its text to keep it as a note.']);
        expect(f.shown).toEqual([]);
      });

      test('a staged title the database refuses at the start is reported, and saved by the next one', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const id = await addEntity(store, 'Body', { title: 'Loaded' });
        store.stageEdit({ entityId: id, title: 'Staged' });
        store.close();
        const next = profile.open();
        duringTitleRecovery(next, () => void Object.assign((next as unknown as { backend: object }).backend, { run: () => Promise.reject(new Error('database is locked')) }));
        const logged = spyOn(console, 'error').mockImplementation(() => {});
        await next.init().catch(() => {});
        expect(logged.mock.calls.map(String).join()).toContain('could not save a staged edit');
        logged.mockRestore();
        next.close();
        const last = profile.open();
        await last.init();
        expect((await last.getEntity(id))!.title).toBe('Staged');
        last.close();
      });

      test('what else a late save of a title changes is still saved', async () => {
        const f = await field();
        const titleStamp = f.store.editStamp();
        await f.other.patchEntity(f.id, { title: 'Newer' });
        expect(await f.store.patchEntity(f.id, { title: 'Older', props: { a: 1 } }, { titleStamp })).toMatchObject({ title: 'Newer', props: { a: 1 } });
        expect(await f.store.patchEntity(f.id, { title: 'Older', parentId: 'p' }, { titleStamp })).toMatchObject({ title: 'Newer', parentId: 'p' });
        // Without a title there is nothing to be late with: announced once, like any change.
        await settle();
        let heard = 0;
        f.store.subscribe(() => heard++);
        expect(await f.store.patchEntity(f.id, { props: { a: 2 } })).toMatchObject({ title: 'Newer', props: { a: 2 } });
        await settle();
        expect(heard).toBe(1);
      });

      test('with the order lost and the clock behind what was saved, titles are still saved', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        stopClock(store, 9e12);
        const id = await addEntity(store, 'Body', { title: 'From the future' });
        store.close();
        profile.staging.storage.removeItem('axiomforge:last-stamp');
        const next = profile.open();
        stopClock(next, 5_000);
        await next.init();
        const titleStamp = next.editStamp();
        expect((await next.patchEntity(id, { title: 'Typed' }, { titleStamp })).title).toBe('Typed');
        next.stageEdit({ entityId: id, title: 'Staged' });
        next.close();
        const last = profile.open();
        stopClock(last, 5_000);
        await last.init();
        expect((await last.getEntity(id))!.title).toBe('Staged');
        last.close();
      });
    });

    describe('card placements and view settings cut off by a reload (decision #100)', () => {
      /** Two cards on the whiteboard, at (0,0) and (100,0), in a store whose page is about to go. */
      const board = async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
        const viewId = (await store.listViews())[0].id;
        const at = (entityId: string, x: number): ViewPlacement => ({ viewId, entityId, x, y: 0, styleJson: '{}' });
        const move = (s: IGraphStore, id: string, x: number) => s.setPlacements(viewId, [{ entityId: id, placement: at(id, x) }]);
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 0) }, { entityId: b, placement: at(b, 100) }]);
        /** Where each card is, read by a store opened now: a reload. */
        const reopen = async (prepare: (next: IGraphStore) => void = () => {}) => {
          const next = profile.open();
          prepare(next);
          await next.init();
          const xOf = async (id: string) => (await next.getPlacements(viewId)).find((p) => p.entityId === id)?.x ?? null;
          return { next, xs: async () => [await xOf(a), await xOf(b)] };
        };
        return { profile, store, a, b, viewId, at, move, reopen };
      };

      test('a move that hadn’t landed is saved by the next init, once', async () => {
        const { store, a, b, move, reopen } = await board();
        stopAnswering(store);
        void move(store, a, 7);
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([7, 100]);
        await move(next, a, 8);
        await move(next, b, 9);
        next.close();
        const again = await reopen(); // the first move isn't saved again over the newer one
        expect(await again.xs()).toEqual([8, 9]);
        again.next.close();
      });

      test('several calls under way land in order: a move, its undo, a removal, cards moved together', async () => {
        const { store, a, b, viewId, at, move, reopen } = await board();
        stopAnswering(store);
        void move(store, a, 7);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 0), expect: at(a, 7) }]);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 20) }, { entityId: b, placement: at(b, 30) }]);
        void store.setPlacements(viewId, [{ entityId: b, placement: null }]);
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([20, null]);
        next.close();
      });

      test('a newer move of one card since voids the whole call, and an undo no longer fits', async () => {
        const { profile, store, a, b, viewId, at, move, reopen } = await board();
        const other = profile.open();
        await other.init();
        stopAnswering(store);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7) }, { entityId: b, placement: at(b, 8) }]);
        await settle(); // the clock moves on
        await move(other, a, 50); // newer; b is still the first window's
        other.close();
        const first = await reopen();
        expect(await first.xs()).toEqual([50, 100]);

        // An undo staged after that move, of a state the card isn't in.
        stopAnswering(first.next);
        void first.next.setPlacements(viewId, [{ entityId: a, placement: at(a, 0), expect: at(a, 7) }]);
        const second = await reopen();
        expect(await second.xs()).toEqual([50, 100]);
        second.next.close();
      });

      test('a call that was refused isn’t made again', async () => {
        const { store, a, b, viewId, at, reopen } = await board();
        await expect(store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7), expect: at(a, 6) }])).rejects.toBeInstanceOf(StateChangedError);
        const missing = newId();
        await expect(store.setPlacements(viewId, [{ entityId: missing, placement: at(missing, 1) }, { entityId: b, placement: at(b, 7) }])).rejects.toBeInstanceOf(EntityNotFoundError);
        store.close();
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([0, 100]);
        next.close();
      });

      test('a call with a card gone for good, or for a board gone since, is dropped whole; the others are saved', async () => {
        const { profile, store, a, b, viewId, at, reopen } = await board();
        const other = profile.open();
        await other.init();
        stopAnswering(store);
        const noBoard = newId();
        void store.setPlacements(noBoard, [{ entityId: b, placement: { ...at(b, 1), viewId: noBoard } }]);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7) }, { entityId: b, placement: at(b, 8) }]);
        const c = await addEntity(other, 'C');
        void store.setPlacements(viewId, [{ entityId: c, placement: at(c, 9) }]);
        await other.deleteEntity(a);
        await other.purgeEntities([a]);
        other.close();
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([null, 100]);
        expect((await next.getPlacements(viewId)).find((p) => p.entityId === c)?.x).toBe(9);
        expect(await next.getPlacements(noBoard)).toEqual([]);
        next.close();
      });

      test('a view setting that hadn’t landed is kept by the next init, the last of each; a newer one from another window wins', async () => {
        const { profile, store, reopen } = await board();
        await store.setUiState('centerView', 'whiteboard');
        await store.setUiState('viewport:v1', { x: 1, y: 2, k: 1 });
        await store.setUiState('viewport:v2', { x: 1, y: 2, k: 1 });
        const other = profile.open();
        await other.init();
        stopAnswering(store);
        void store.setUiState('centerView', 'whiteboard');
        void store.setUiState('centerView', 'editor');
        void store.setUiState('viewport:v1', null);
        void store.setUiState('viewport:v2', { x: 3, y: 4, k: 1 });
        await settle(); // the clock moves on
        await other.setUiState('viewport:v2', { x: 5, y: 6, k: 1 });
        other.close();
        const { next } = await reopen();
        const read = async (s: IGraphStore) => [await s.getUiState('centerView'), await s.getUiState('viewport:v1'), await s.getUiState('viewport:v2')];
        expect(await read(next)).toEqual(['editor', null, { x: 5, y: 6, k: 1 }]);
        await next.setUiState('centerView', 'whiteboard');
        next.close();
        const again = await reopen();
        expect(await read(again.next)).toEqual(['whiteboard', null, { x: 5, y: 6, k: 1 }]);
        again.next.close();
      });

      /** The next init()'s nth write of staged placements fails, as when the database is locked. */
      const failing = (nth: number) => (next: IGraphStore) => {
        const logged = spyOn(console, 'error').mockImplementation(() => {});
        restore.push(() => {
          expect(logged).toHaveBeenCalledTimes(1);
          logged.mockRestore();
        });
        duringLayoutRecovery(next, (write, n) => {
          if (write === 'placements' && n === nth) throw new Error('database is locked');
        });
      };
      const restore: Array<() => void> = [];
      afterEach(() => restore.splice(0).forEach((undo) => undo()));

      test('a move init couldn’t save is void, as a whole, once a newer one of one of its cards is saved (I-11)', async () => {
        const { store, a, b, viewId, at, move, reopen } = await board();
        stopAnswering(store);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7) }, { entityId: b, placement: at(b, 8) }]);
        void move(store, a, 50);
        const first = await reopen(failing(1));
        expect(await first.xs()).toEqual([50, 100]);
        first.next.close();
        for (let start = 0; start < 2; start++) {
          const { next, xs } = await reopen();
          expect(await xs()).toEqual([50, 100]);
          next.close();
        }
      });

      test('a move init couldn’t save keeps its undo for the next start, so it isn’t brought back alone', async () => {
        const { store, a, b, viewId, at, move, reopen } = await board();
        stopAnswering(store);
        void move(store, a, 7);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 0), expect: at(a, 7) }]);
        void store.setPlacements(viewId, [{ entityId: b, placement: at(b, 0), expect: at(b, 99) }]); // fits nothing: dropped
        const first = await reopen(failing(1));
        expect(await first.xs()).toEqual([0, 100]);
        await move(first.next, b, 99);
        first.next.close();
        const second = await reopen();
        expect(await second.xs()).toEqual([0, 99]);
        second.next.close();
      });

      test('cards another window moves or takes off the board while init saves them stay so, and none of that call is written (I-12)', async () => {
        for (const settled of [true, false]) {
          const { profile, store, a, b, viewId, at, move, reopen } = await board();
          const c = await addEntity(store, 'C');
          await store.setPlacements(viewId, [{ entityId: c, placement: at(c, 200) }]);
          const other = profile.open();
          await other.init();
          if (!settled) keepStagedCopies(other);
          stopAnswering(store);
          void store.setPlacements(viewId, [a, b, c].map((id, i) => ({ entityId: id, placement: at(id, 7 + i) })));
          const during = (next: IGraphStore) =>
            duringLayoutRecovery(next, async (write) => {
              if (write !== 'placements') return;
              await move(other, a, 50);
              await other.setPlacements(viewId, [{ entityId: c, placement: null }]);
              other.close();
            });
          for (const prepare of [during, undefined]) {
            const { next, xs } = await reopen(prepare);
            expect(await xs()).toEqual([50, 100]);
            expect((await next.getPlacements(viewId)).map((p) => p.entityId).sort()).toEqual([a, b].sort());
            next.close();
          }
        }
      });

      /** A card with a size and a style of its own. */
      const sized = (p: ViewPlacement): ViewPlacement => ({ ...p, width: 200, height: 90, styleJson: '{"color":"red"}' });
      const stored = async (s: IGraphStore, viewId: string, id: string) => (await s.getPlacements(viewId)).find((p) => p.entityId === id) ?? null;

      test('a write takes only the parts it names; a change needs the card on the board, putting one there does not (decision #143)', async () => {
        const { store, a, viewId, at } = await board();
        await store.setPlacements(viewId, [{ entityId: a, placement: sized(at(a, 0)) }]);
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7), only: ['at'] }]);
        expect(await stored(store, viewId, a)).toMatchObject({ x: 7, width: 200, height: 90, styleJson: '{"color":"red"}' });
        await store.setPlacements(viewId, [{ entityId: a, placement: { ...at(a, 99), styleJson: '{"hidden":true}' }, only: ['style'] }]);
        expect(await stored(store, viewId, a)).toMatchObject({ x: 7, width: 200, styleJson: '{"hidden":true}' });
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 20), only: ['at', 'style'], adds: true }]);
        expect(await stored(store, viewId, a)).toMatchObject({ x: 20, width: 200, styleJson: '{}' });
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 30), only: [], adds: true }]); // a hub pinned already
        expect(await stored(store, viewId, a)).toMatchObject({ x: 20, width: 200 });

        await store.removePlacement(viewId, a);
        const change = store.setPlacements(viewId, [{ entityId: a, placement: at(a, 40), only: ['at'] }]);
        await expect(change).rejects.toBeInstanceOf(StateChangedError);
        expect(await stored(store, viewId, a)).toBeNull();
        await store.setPlacements(viewId, [{ entityId: a, placement: sized(at(a, 40)), only: ['at'], adds: true }]);
        expect(await stored(store, viewId, a)).toMatchObject({ x: 40, width: 200, height: 90, styleJson: '{"color":"red"}' });
      });

      test('a step over several cards is refused whole, and its undo and redo restore what was there', async () => {
        const { store, a, b, viewId, at, move } = await board();
        await store.setPlacements(viewId, [{ entityId: a, placement: sized(at(a, 0)) }]);
        await store.removePlacement(viewId, b);
        const refused = store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7), only: ['at'] }, { entityId: b, placement: at(b, 8), only: ['at'] }]);
        await expect(refused).rejects.toBeInstanceOf(StateChangedError);
        expect((await stored(store, viewId, a))?.x).toBe(0);

        const changes: PlacementChange[] = [a, b].map((id) => ({ entityId: id, placement: at(id, 50), only: ['at', 'style'], adds: true }));
        const step = placementStep(store, viewId, changes, store.setPlacements(viewId, changes), { label: 'l', what: 'w' });
        for (let n = 0; n < 2; n++) {
          await step.undo();
          expect(await stored(store, viewId, a)).toMatchObject({ x: 0, width: 200, styleJson: '{"color":"red"}' });
          expect(await stored(store, viewId, b)).toBeNull();
          await step.redo!();
          expect(await stored(store, viewId, a)).toMatchObject({ x: 50, width: 200, styleJson: '{}' });
          expect(await stored(store, viewId, b)).toMatchObject({ x: 50 });
        }
        await store.removePlacement(viewId, a);
        await move(store, b, 60);
        await expect(step.undo()).rejects.toBeInstanceOf(StateChangedError);
        expect((await stored(store, viewId, b))?.x).toBe(60);
      });

      test('a checked write from nothing to nothing for a card that is gone is refused', async () => {
        const { store, b, viewId, at } = await board();
        const gone = newId();
        const call = store.setPlacements(viewId, [{ entityId: gone, placement: null, expect: null }, { entityId: b, placement: at(b, 7) }]);
        await expect(call).rejects.toBeInstanceOf(StateChangedError);
        expect((await stored(store, viewId, b))?.x).toBe(100);
      });

      test('the next start writes a staged call by the same rules, and one it refuses takes no other with it', async () => {
        const { profile, store, a, b, viewId, at, reopen } = await board();
        await store.setPlacements(viewId, [{ entityId: a, placement: sized(at(a, 0)) }]);
        const c = await addEntity(store, 'C'); // not on the board
        const other = profile.open();
        await other.init();
        await other.removePlacement(viewId, b);
        other.close();
        stopAnswering(store);
        void store.setPlacements(viewId, [{ entityId: a, placement: at(a, 7), only: ['at'] }]);
        void store.setPlacements(viewId, [{ entityId: b, placement: at(b, 8), only: ['at'] }]); // taken off the board
        void store.setPlacements(viewId, [{ entityId: c, placement: at(c, 9), only: ['at', 'style'], adds: true }]);
        const { next } = await reopen();
        expect(await stored(next, viewId, a)).toMatchObject({ x: 7, width: 200, styleJson: '{"color":"red"}' });
        expect(await stored(next, viewId, b)).toBeNull();
        expect((await stored(next, viewId, c))?.x).toBe(9);
        next.close();
      });

      test('a card placed or taken off by itself since stays so too', async () => {
        const { profile, store, a, b, viewId, at, move, reopen } = await board();
        const other = profile.open();
        await other.init();
        stopAnswering(store);
        void move(store, a, 7);
        void move(store, b, 8);
        const c = await addEntity(other, 'C'); // not on the board yet
        void move(store, c, 9);
        await other.savePlacement(at(a, 50));
        await other.removePlacement(viewId, b);
        await other.removePlacement(viewId, c);
        other.close();
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([50, null]);
        expect(await next.getPlacements(viewId)).toHaveLength(1);
        next.close();
      });

      test('two windows whose calls got the same stamp: the one that landed stays', async () => {
        // Windows in two processes hear of each other's last stamp a moment late.
        const sameStamp = (s: IGraphStore) => Object.assign((s as unknown as { stagedLayout: object }).stagedLayout, { nextStamp: () => 9e15 });
        const { profile, store, a, move, reopen } = await board();
        const other = profile.open();
        await other.init();
        sameStamp(store);
        sameStamp(other);
        keepStagedCopies(other);
        stopAnswering(store);
        await other.setUiState('centerView', 'editor');
        void store.setUiState('centerView', 'whiteboard');
        void move(store, a, 7);
        await move(other, a, 50);
        other.close();
        const { next, xs } = await reopen();
        expect(await xs()).toEqual([50, 100]);
        expect(await next.getUiState('centerView')).toBe('editor');
        next.close();
      });

      test('a view setting another window changes or forgets while init saves them stays so, and the rest is saved (I-13)', async () => {
        const { profile, store, reopen } = await board();
        const other = profile.open();
        await other.init();
        stopAnswering(store);
        void store.setUiState('viewport:v1', { x: 1, y: 1, k: 1 });
        void store.setUiState('viewport:v2', { x: 2, y: 2, k: 2 });
        void store.setUiState('viewport:v3', { x: 3, y: 3, k: 3 });
        void store.setUiState('centerView', 'whiteboard');
        const during = (next: IGraphStore) =>
          duringLayoutRecovery(next, async (write, n) => {
            if (write !== 'setting' || n !== 1) return;
            await other.setUiState('viewport:v1', { x: 10, y: 20, k: 0.5 }); // the very one being written
            await other.setUiState('viewport:v3', null);
            await other.setUiState('centerView', 'editor');
            other.close();
          });
        for (const prepare of [during, undefined]) {
          const { next } = await reopen(prepare);
          const kept = await Promise.all(['viewport:v1', 'viewport:v2', 'viewport:v3', 'centerView'].map((key) => next.getUiState(key)));
          expect(kept).toEqual([{ x: 10, y: 20, k: 0.5 }, { x: 2, y: 2, k: 2 }, null, 'editor']);
          next.close();
        }
      });

      test('two windows within one millisecond: the later move and setting win, landed or not (I-14)', async () => {
        const NOW = 5_000;
        const stopped = (next: IGraphStore) => stopClock(next, NOW);
        const { profile, store, a, b, move, reopen } = await board();
        const other = profile.open();
        stopClock(store, NOW);
        stopClock(other, NOW);
        await other.init();

        // A lands in the first window while the second's later move of it is still under way.
        const landing = [move(store, a, 7), store.setUiState('centerView', 'whiteboard')];
        await settle();
        stopAnswering(store);
        stopAnswering(other);
        void move(other, a, 50);
        void other.setUiState('centerView', 'editor');
        await Promise.all(landing);
        const first = await reopen(stopped);
        expect(await first.xs()).toEqual([50, 100]);
        expect(await first.next.getUiState('centerView')).toBe('editor');

        // B is left behind by the first window, and the next one's later move of it lands.
        void move(store, b, 8);
        void store.setUiState('centerView', 'whiteboard');
        await move(first.next, b, 60);
        await first.next.setUiState('centerView', 'editor');
        const second = await reopen(stopped);
        expect(await second.xs()).toEqual([50, 60]);
        expect(await second.next.getUiState('centerView')).toBe('editor');

        // Nothing is staged any more, and the clock hasn't moved: a move made now is newer still.
        stopAnswering(second.next);
        void move(second.next, a, 70);
        void second.next.setUiState('centerView', 'whiteboard');
        const third = await reopen(stopped);
        expect(await third.xs()).toEqual([70, 60]);
        expect(await third.next.getUiState('centerView')).toBe('whiteboard');
        third.next.close();
      });
    });

    describe('staged data from an older build, or damaged (docs/architecture/store-api.md#the-stored-format)', () => {
      /** Two cards at (0,0) and (100,0), closed; `staged` is put where the store keeps staged data. */
      const left = async (staged: (ids: { a: string; b: string; viewId: string }) => { layout?: unknown; edits?: unknown }) => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const [a, b] = [await addEntity(store, 'A', { title: 'A' }), await addEntity(store, 'B', { title: 'B' })];
        const viewId = (await store.listViews())[0].id;
        const at = (entityId: string, x: number): ViewPlacement => ({ viewId, entityId, x, y: 0, styleJson: '{}' });
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 0) }, { entityId: b, placement: at(b, 100) }]);
        const { storage, key } = profile.staging;
        const text = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value));
        const { layout, edits } = staged({ a, b, viewId });
        if (layout !== undefined) storage.setItem(`${key}:layout`, text(layout));
        if (edits !== undefined) storage.setItem(key, text(edits));
        /** Starts the app: nothing may be reported, and what is left staged is given back. */
        const start = async () => {
          const reports = (['error', 'warn'] as const).map((level) => spyOn(console, level).mockImplementation(() => {}));
          const next = profile.open();
          let report: InitReport;
          try {
            report = await next.init();
            expect(reports.flatMap((r) => r.mock.calls)).toEqual([]);
          } finally {
            for (const r of reports) r.mockRestore();
          }
          const x = async (id: string) => (await next.getPlacements(viewId)).find((p) => p.entityId === id)?.x ?? null;
          return { next, report, xs: [await x(a), await x(b)], left: [storage.getItem(`${key}:layout`), storage.getItem(key), storage.getItem(`${key}:layout:calls`)] };
        };
        return { store, a, b, viewId, at, start, open: () => profile.open(), staging: profile.staging };
      };
      const later = () => Date.now() + 60_000;

      test('moves and settings staged before they had stamps are saved at the next start, once (I-16)', async () => {
        const { store, start } = await left(({ a, b, viewId }) => ({
          layout: {
            placements: [
              { id: 'one', at: later(), viewId, writes: [{ entityId: a, placement: { viewId, entityId: a, x: 7, y: 0, styleJson: '{}' } }] },
              { id: 'two', at: later() + 1, viewId, writes: [{ entityId: b, placement: null }] },
            ],
            settings: { centerView: { id: 's1', text: '"whiteboard"' }, 'viewport:v1': { id: 's2', text: null } },
          },
        }));
        // As an older build kept it: without a stamp.
        await (store as unknown as { backend: StorageBackend }).backend.setUiState('viewport:v1', '5', 0);
        store.close();
        for (let n = 0; n < 2; n++) {
          const { next, xs, left: rest } = await start();
          expect(xs).toEqual([7, null]);
          expect([await next.getUiState('centerView'), await next.getUiState('viewport:v1')]).toEqual(['whiteboard', null]);
          expect(rest).toEqual([null, null, null]);
          next.close();
        }
      });

      test('they never replace what was saved since, and none of the same move is saved', async () => {
        const { store, a, viewId, at, start } = await left(({ a, b, viewId }) => ({
          layout: {
            placements: [{ id: 'one', at: Date.now() + 5, viewId, writes: [a, b].map((id) => ({ entityId: id, placement: { viewId, entityId: id, x: 7, y: 0, styleJson: '{}' } })) }],
            settings: { centerView: { id: 's1', text: '"whiteboard"' }, kept: { id: 's2', text: '1' } },
          },
        }));
        keepStagedCopies(store);
        await settle(); // the clock moves on
        await store.setPlacements(viewId, [{ entityId: a, placement: at(a, 50) }]);
        await store.setUiState('centerView', 'editor');
        store.close();
        const { next, xs, left: rest } = await start();
        expect(xs).toEqual([50, 100]);
        expect([await next.getUiState('centerView'), await next.getUiState('kept')]).toEqual(['editor', 1]);
        expect(rest).toEqual([null, null, null]);
        next.close();
      });

      test('what can’t be read is dropped, not tried at every start; what can be is saved', async () => {
        const good = (viewId: string, entityId: string, x: number) => ({ viewId, entityId, x, y: 0, styleJson: '{}' });
        const { store, a, start } = await left(({ a, b, viewId }) => ({
          layout: {
            placements: [
              null,
              'text',
              { stamp: later(), viewId, writes: [{ entityId: b, placement: good(viewId, b, 1) }] }, // no id
              { id: 'x1', stamp: later(), writes: [{ entityId: b, placement: good(viewId, b, 1) }] }, // no board
              { id: 'x2', stamp: later(), viewId, writes: {} },
              { id: 'x3', stamp: later(), viewId, writes: [{ entityId: b, placement: { ...good(viewId, b, 1), x: 'far' } }] },
              { id: 'x4', stamp: later(), viewId, writes: [{ entityId: b, placement: good(viewId, a, 1) }] },
              { id: 'x5', stamp: later(), viewId, writes: [{ entityId: b, placement: good('elsewhere', b, 1) }] },
              { id: 'x6', stamp: later(), viewId, writes: [{ entityId: b }] },
              { id: 'x7', stamp: later(), viewId, writes: [{ entityId: b, placement: good(viewId, b, 1), expect: 5 }] },
              { id: 'ok', stamp: later(), viewId, writes: [{ entityId: a, placement: good(viewId, a, 7) }] },
            ],
            settings: { one: null, two: { stamp: 5 }, three: { stamp: 1.5, text: '3' }, four: { stamp: later(), text: '4' } },
          },
          edits: {
            [a]: { title: { value: 'Kept', at: later() }, content: { value: 5 } },
            [b]: { title: { value: null, at: later() }, content: 'text' },
            other: null,
          },
        }));
        store.close();
        for (let n = 0; n < 2; n++) {
          const { next, xs, left: rest } = await start();
          expect(xs).toEqual([7, 100]);
          expect(await Promise.all(['one', 'two', 'three', 'four'].map((key) => next.getUiState(key)))).toEqual([null, null, 3, 4]);
          expect((await next.listSummaries()).map((s) => s.name).sort()).toEqual(['B', 'Kept']);
          expect((await next.getEntity(a))!.content).toBe(textDoc('A'));
          expect(rest).toEqual([null, null, null]);
          next.close();
        }
      });

      test('a body staged without its time is never lost; a title without one replaces no title saved since titles have an order', async () => {
        const { store, a, b, start } = await left(({ a, b }) => ({
          edits: { [a]: { title: { value: 'Late' }, content: { value: textDoc('typed') } }, [b]: { content: { value: textDoc('typed too') } } },
        }));
        store.close();
        const { next, left: rest } = await start();
        expect(await next.getEntity(a)).toMatchObject({ title: 'A', content: textDoc('typed') });
        expect((await next.getEntity(b))!.content).toBe(textDoc('typed too'));
        expect(rest).toEqual([null, null, null]);
        next.close();
      });

      test('text that is no JSON, or not what is kept there, stops nothing', async () => {
        for (const junk of ['{cut off', 'null', '7', '[]', '"text"', '{"placements":7,"settings":[]}', '{"settings":"text"}']) {
          const { store, start } = await left(() => ({ layout: junk, edits: junk }));
          store.close();
          const { next, xs, left: rest } = await start();
          expect(xs).toEqual([0, 100]);
          expect(rest).toEqual([null, null, null]);
          next.close();
        }
      });

      describe('a staged body that isn’t whole (I-17, decision #105)', () => {
        const typed = (text: string) => ({ type: 'text', text });
        /** Two notes with a link from A to B in A's body; `content` is staged for A. Closed. */
        const linked = async (content: string, more: (ids: { a: string; b: string }) => Record<string, unknown> = () => ({})) => {
          const made = await left(() => ({}));
          const { store, a, b, staging } = made;
          const relationId = newId();
          const body = textDoc([{ type: 'text', text: 'Alpha body ' }, chipNode(relationId, b)]);
          await store.saveContent(a, body);
          const before = await store.getEntity(a);
          const link = await store.getEntity(relationId);
          expect(link).toMatchObject({ kind: 'relation', deletedAt: null });
          const base = contentVersion(body);
          staging.storage.setItem(staging.key, JSON.stringify({ [a]: { content: { value: content, at: later(), bases: [base] } }, ...more({ a, b }) }));
          store.close();
          return { ...made, relationId, body, before, link };
        };
        const codeOf = (content: string) => (JSON.parse(content) as { content: Array<{ type: string; content: Array<{ text: string }> }> }).content.find((n) => n.type === 'codeBlock')?.content[0].text;

        const DAMAGED: Record<string, string> = {
          'cut off': '{"type":"doc","content":[',
          'plain text': 'no document at all',
          'only blanks': '  ',
          'JSON, but no document': 'null',
          'a list': '[]',
          'a paragraph on its own': JSON.stringify({ type: 'paragraph', content: [typed('x')] }),
          'a document without its content': '{"type":"doc"}',
          'content that is no list': '{"type":"doc","content":{}}',
          'a block that is null': '{"type":"doc","content":[null]}',
          'a block of no known type': JSON.stringify({ type: 'doc', content: [{ type: 'hologram', content: [typed('x')] }] }),
          'text outside a block': JSON.stringify({ type: 'doc', content: [typed('x')] }),
          'a block inside a line': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'paragraph' }] }] }),
          'a text without its text': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text' }] }] }),
          'a link without its ids': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'relationLink' }] }] }),
          'a link without its relation': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'relationLink', attrs: { targetId: 'x' } }] }] }),
          'a link without its target': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'relationLink', attrs: { relationId: 'x' } }] }] }),
          'attributes that are text': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: 'blockId', content: [typed('x')] }] }),
          // What the editor can't draw (I-19): a web link's address that is a number stopped the app.
          'a web link whose address is a number': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ ...typed('x'), marks: [{ type: 'link', attrs: { href: 42 } }] }] }] }),
          'a mark of no known type': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ ...typed('x'), marks: [{ type: 'glow' }] }] }] }),
          'a mark whose attributes are text': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ ...typed('x'), marks: [{ type: 'link', attrs: 'href' }] }] }] }),
          'a heading of no known level': JSON.stringify({ type: 'doc', content: [{ type: 'heading', attrs: { level: 'big' }, content: [typed('x')] }] }),
          'a heading of a level the editor has not': JSON.stringify({ type: 'doc', content: [{ type: 'heading', attrs: { level: 7 }, content: [typed('x')] }] }),
          'a numbered list that starts at a word': JSON.stringify({ type: 'doc', content: [{ type: 'orderedList', attrs: { start: 'x' }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [typed('x')] }] }] }] }),
          'a block id that is a number': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', attrs: { blockId: 7 }, content: [typed('x')] }] }),
          'a to-do ticked with text': JSON.stringify({ type: 'doc', content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: 'yes' }, content: [{ type: 'paragraph', content: [typed('x')] }] }] }] }),
          'a web link’s title that is a list': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ ...typed('x'), marks: [{ type: 'link', attrs: { href: 'https://e.org', title: ['x'] } }] }] }] }),
          'a numbered list that starts at a list': JSON.stringify({ type: 'doc', content: [{ type: 'orderedList', attrs: { start: [1] }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [typed('x')] }] }] }] }),
          'a link label that is a list': JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'relationLink', attrs: { relationId: 'r', targetId: 't', alias: ['x'] } }] }] }),
        };
        for (const [what, content] of Object.entries(DAMAGED)) {
          test(`${what}: the note, its links and what finds it stay; the edit is kept in a note, once`, async () => {
            const { a, b, relationId, before, link, start } = await linked(content, ({ b }) => ({ [b]: { content: { value: textDoc('typed in B'), at: later() } } }));
            const { next, report, left: rest } = await start();
            expect(await next.getEntity(a)).toEqual(before);
            expect(await next.getEntity(relationId)).toEqual(link);
            expect((await next.getRelationRoles(relationId)).map((r) => r.targetId).sort()).toEqual([a, b].sort());
            expect((await next.listSummaries({ search: 'Alpha body B' })).map((s) => s.id)).toEqual([a]); // in its text, the link's name too
            expect((await next.getEntity(b))!.content).toBe(textDoc('typed in B')); // the rest is still saved
            expect(rest).toEqual([null, null, null]);

            expect(report.damagedEdits).toEqual([{ name: 'A', copyId: expect.any(String) }]);
            const copy = (await next.getEntity(report.damagedEdits[0].copyId))!;
            expect(copy).toMatchObject({ kind: 'note', title: 'A (damaged edit)', deletedAt: null });
            expect(codeOf(copy.content)).toBe(content);
            next.close();

            const again = await start();
            expect(again.report.damagedEdits).toEqual([]);
            expect((await again.next.listSummaries({ kind: 'note' })).map((s) => s.name).sort()).toEqual(['A', 'A (damaged edit)', 'B']);
            again.next.close();
          });
        }

        test('an empty body is an edit like any other: it is saved, and its links go', async () => {
          for (const empty of ['', '{"type":"doc","content":[]}', textDoc('')]) {
            const { a, relationId, start } = await linked(empty);
            const { next, report, left: rest } = await start();
            expect(report.damagedEdits).toEqual([]);
            expect((await next.getEntity(a))!.content).toBe(empty);
            expect((await next.getEntity(relationId))!.deletedAt).not.toBeNull();
            expect(rest).toEqual([null, null, null]);
            next.close();
          }
        });

        // What the editor itself writes (I-22): a pasted list's `start=""` is read as NaN and saved as null; a
        // link's other attributes are read from HTML as numbers or yes/no where they look like one.
        const list = (attrs: Record<string, unknown>) => ({ type: 'orderedList', attrs, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [typed('One')] }] }] });
        const link = (attrs: Record<string, unknown>) => ({ type: 'paragraph', content: [{ ...typed('site'), marks: [{ type: 'link', attrs }] }] });
        const WRITTEN: Record<string, object> = {
          'a pasted list whose start was empty': list({ start: null, type: null }),
          'a list started at a number too long to be exact': list({ start: 1e20, type: null }),
          'a list started below one, with a type': list({ start: -3, type: 'a' }),
          'a pasted link whose title, class, rel and target look like a number or yes/no': link({ href: 'https://e.org', title: 2024, class: 1, rel: true, target: false }),
          'a link without an address': link({ href: null, target: null, rel: null, class: null, title: null }),
          'a code block of an empty language': { type: 'codeBlock', attrs: { language: '' }, content: [typed('x')] },
        };
        for (const [what, block] of Object.entries(WRITTEN)) {
          test(`${what}: an edit the editor wrote, saved as any other (I-22)`, async () => {
            const content = JSON.stringify({ type: 'doc', content: [block, { type: 'paragraph', content: [typed('typed last')] }] });
            const { a, start } = await linked(content);
            const { next, report, left: rest } = await start();
            expect(report.damagedEdits).toEqual([]);
            expect((await next.getEntity(a))!.content).toBe(content);
            expect(rest).toEqual([null, null, null]);
            expect((await next.listSummaries({ kind: 'note' })).map((s) => s.name).sort()).toEqual(['A', 'B']);
            next.close();
          });
        }

        test('the title staged with it is still saved, and names the copy', async () => {
          const { a, body, start } = await linked('{"type":"doc"', ({ a }) => ({ [a]: { title: { value: 'A2', at: later() }, content: { value: '{"type":"doc"', at: later() } } }));
          const { next, report } = await start();
          expect(await next.getEntity(a)).toMatchObject({ title: 'A2', content: body });
          expect(report.damagedEdits.map((d) => d.name)).toEqual(['A2']);
          next.close();
        });

        test('while its copy can’t be saved it stays staged, and the app still starts', async () => {
          const { a, before, staging, open } = await linked('{"type":"doc"');
          const raw = staging.storage.getItem(staging.key);
          const next = open();
          const backend = (next as unknown as { backend: StorageBackend }).backend;
          const run = backend.run.bind(backend);
          backend.run = (body) =>
            run(async (reader) => {
              const done = await body(reader);
              if (done.writes?.entities.some((e) => e.title?.endsWith('(damaged edit)'))) throw new Error('disk full');
              return done;
            });
          const errors = spyOn(console, 'error').mockImplementation(() => {});
          try {
            expect((await next.init()).damagedEdits).toEqual([]);
            expect(errors).toHaveBeenCalledTimes(1);
          } finally {
            errors.mockRestore();
          }
          expect(await next.getEntity(a)).toEqual(before);
          expect(JSON.parse(staging.storage.getItem(staging.key)!)).toEqual(JSON.parse(raw!));
          next.close();
        });

        test('two windows that start together, or a crash before it is settled, keep it once', async () => {
          for (const cut of [false, true]) {
            const { staging, open } = await linked('{"type":"doc"');
            if (cut) staging.storage.setItem(staging.key, staging.storage.getItem(staging.key)!.slice(0, -5));
            const raw = staging.storage.getItem(staging.key)!;
            const names = async (store: IGraphStore) => (await store.listSummaries({ kind: 'note' })).map((s) => s.name).filter((name) => /damaged/i.test(name));
            const windows = [open(), open()];
            await Promise.all(windows.map((w) => w.init()));
            expect(await names(windows[0])).toHaveLength(1);
            for (const w of windows) w.close();

            staging.storage.setItem(staging.key, raw); // as if it had not been settled
            const next = open();
            const [edit] = (await next.init()).damagedEdits;
            expect(await names(next)).toHaveLength(1);
            expect((await next.getEntity(edit.copyId))!.deletedAt).toBeNull();

            await next.deleteEntity(edit.copyId);
            next.close();
            staging.storage.setItem(staging.key, raw); // damaged the same way again, its first copy in the Trash
            const last = open();
            await last.init();
            expect(await names(last)).toHaveLength(1);
            expect((await last.listTrash()).map((e) => e.id)).toEqual([edit.copyId]);
            last.close();
          }
        });

        test('for a note that is gone for good it goes too', async () => {
          const { a, staging, open, start } = await linked('');
          const cleaner = open();
          await cleaner.init();
          await cleaner.deleteEntity(a);
          await cleaner.purgeEntities([a]);
          cleaner.close();
          staging.storage.setItem(staging.key, JSON.stringify({ [a]: { content: { value: '{"type":', at: later() } } }));
          const { next, report, left: rest } = await start();
          expect(report.damagedEdits).toEqual([]);
          expect(rest).toEqual([null, null, null]);
          next.close();
        });

        test('staged titles and bodies that are cut off as a whole are kept in a note, once', async () => {
          const cut = '{"01X":{"content":{"value":"{\\"type\\":\\"doc\\",\\"content\\":[{\\"text\\":\\"typed just bef';
          const { a, start, store } = await left(() => ({ edits: cut }));
          store.close();
          const { next, report, left: rest } = await start();
          expect(report.damagedEdits).toEqual([{ name: null, copyId: expect.any(String) }]);
          const copy = (await next.getEntity(report.damagedEdits[0].copyId))!;
          expect(copy.title).toBe('Damaged unsaved edits');
          expect(codeOf(copy.content)).toBe(cut);
          expect((await next.getEntity(a))!.content).toBe(textDoc('A'));
          expect(rest).toEqual([null, null, null]);
          next.close();
          const again = await start();
          expect(again.report.damagedEdits).toEqual([]);
          again.next.close();
        });
      });

      test('a setting or a card style that is no JSON replaces nothing (I-17)', async () => {
        const { store, a, b, viewId, staging, start } = await left(() => ({}));
        await store.setUiState('centerView', 'editor');
        await store.setUiState('blank', 1);
        store.close();
        // Now, not before: a write of the store's own would have tidied it away.
        staging.storage.setItem(
          `${staging.key}:layout`,
          JSON.stringify({
            version: 2,
            placements: [a, b].map((entityId, i) => ({ id: `m${i}`, stamp: later() + i, viewId, writes: [{ entityId, placement: { viewId, entityId, x: 7, y: 0, styleJson: ['{"hidden":', '{"hidden":false}'][i] } }] })),
            settings: { centerView: { stamp: later(), text: '"whiteb' }, blank: { stamp: later(), text: '' }, zoom: { stamp: later(), text: '2' } },
          }),
        );
        for (let n = 0; n < 2; n++) {
          const { next, xs, left: rest } = await start();
          expect(xs).toEqual([0, 7]);
          expect(await Promise.all(['centerView', 'blank', 'zoom'].map((k) => next.getUiState(k)))).toEqual(['editor', 1, 2]);
          expect(rest).toEqual([null, null, null]);
          next.close();
        }
      });

      test('what a newer build staged is left for it, and doesn’t keep this one from staging', async () => {
        let newer = '';
        const { store, a, viewId, at, start } = await left(({ a, viewId }) => {
          const placement = { viewId, entityId: a, x: 1, y: 1, styleJson: '{}' }; // what it means there, nobody here knows
          newer = JSON.stringify({ version: 99, placements: [{ id: 'one', stamp: later(), viewId, writes: [{ entityId: a, placement }] }], settings: {} });
          return { layout: newer };
        });
        store.close();
        const { next, xs, left: rest } = await start();
        expect(xs).toEqual([0, 100]);
        expect(rest).toEqual([newer, null, null]);
        stopAnswering(next);
        void next.setPlacements(viewId, [{ entityId: a, placement: at(a, 7) }]);
        const again = await start();
        expect(again.xs).toEqual([7, 100]);
        expect(again.left[0]).toBe(newer); // settling its own call, under the other key, didn't remove it
        again.next.close();
      });
    });

    describe('stale saves: two windows on one note', () => {
      const v = contentVersion;

      test('a save made from an older body keeps the stored one and becomes a conflict copy', async () => {
        const profile = harness.newProfile();
        const first = profile.open();
        const second = profile.open();
        await first.init();
        await second.init();
        const a = await addEntity(first, 'Plan');
        const loaded = (await first.getEntity(a))!.content; // both windows open the note

        const withA = textDoc('Plan', 'A');
        await first.saveContent(a, withA, { baseVersions: [v(loaded)] });
        const withB = textDoc('Plan', 'B');
        const late = await second.saveContent(a, withB, { baseVersions: [v(loaded)] });

        expect(late.conflictCopyId).toBeString();
        expect(late.content).toBe(withA); // what the window should show now
        expect(late.remapped).toEqual([]);
        expect((await first.getEntity(a))!.content).toBe(withA);
        const copy = (await first.getEntity(late.conflictCopyId!))!;
        expect(copy).toMatchObject({ kind: 'note', title: 'Plan (conflict copy)', content: withB, deletedAt: null });
        first.close();
        second.close();
      });

      test('a current base, the same body, or no base saves in place', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Plan');
        const loaded = (await store.getEntity(a))!.content;
        const one = textDoc('one');
        expect((await store.saveContent(a, one, { baseVersions: [v(loaded)] })).conflictCopyId).toBeUndefined();
        // Stale base, but the stored body is already this one: nothing to keep apart.
        expect((await store.saveContent(a, one, { baseVersions: [v(loaded)] })).conflictCopyId).toBeUndefined();
        // Any listed base may match: a save of this window's own whose answer it never got.
        const two = textDoc('two');
        expect((await store.saveContent(a, two, { baseVersions: [v(loaded), v(one)] })).conflictCopyId).toBeUndefined();
        expect((await store.saveContent(a, textDoc('three'))).conflictCopyId).toBeUndefined();
        expect((await store.listEntities()).map((e) => e.id)).toEqual([a]);
      });

      test("the copy's chips get links of their own; the note's links are untouched", async () => {
        const store = await newStore();
        const a = await addEntity(store, 'Plan');
        const b = await addEntity(store, 'B');
        const loaded = (await store.getEntity(a))!.content;
        const rel = await typeLink(store, a, b); // another window linked B
        const stale = textDoc([textNode('mine: '), chipNode(rel.id, b)]); // this window pasted the same chip
        const saved = await store.saveContent(a, stale, { baseVersions: [v(loaded)] });
        const copyId = saved.conflictCopyId!;
        expect(saved.created).toHaveLength(1);
        expect(saved.created[0]).not.toBe(rel.id);
        expect((await store.getEntity(rel.id))!.deletedAt).toBeNull();
        expect((await relationsOf(store, b)).sort()).toEqual([rel.id, saved.created[0]].sort());
        const copyChips = extractChips((await store.getEntity(copyId))!.content).map((c) => c.relationId);
        expect(copyChips).toEqual([saved.created[0]]);
      });

      test('a staged edit older than the saved body is kept as a copy at the next start, once', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Plan');
        const loaded = (await store.getEntity(a))!.content;
        const other = profile.open(); // a second window, open on the same note
        await other.init();
        // The first window closed with an unsaved edit; the other window saved after it. Staged
        // edits are shared by every window (one localStorage): that save must not drop this one.
        store.stageEdit({ entityId: a, content: textDoc('closed window'), baseVersions: [v(loaded)] });
        await other.saveContent(a, textDoc('other window'), { baseVersions: [v(loaded)] });
        other.close();
        store.close();

        const reopened = profile.open();
        await reopened.init();
        expect((await reopened.getEntity(a))!.content).toBe(textDoc('other window'));
        // Named after the note as it is now (its first line: the other window's text).
        const copies = (await reopened.listEntities()).filter((e) => e.title === 'other window (conflict copy)');
        expect(copies.map((e) => e.content)).toEqual([textDoc('closed window')]);
        reopened.close();
        const again = profile.open();
        await again.init();
        expect(await again.listEntities()).toHaveLength(2); // the note and one copy
        again.close();
      });

      test("a staged edit made while this window's own save was in flight is not a conflict", async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        const a = await addEntity(store, 'Plan');
        const loaded = (await store.getEntity(a))!.content;
        const inFlight = textDoc('in flight');
        const saving = store.saveContent(a, inFlight, { baseVersions: [v(loaded)] });
        store.stageEdit({ entityId: a, content: textDoc('newest'), baseVersions: [v(loaded), v(inFlight)] });
        await saving;
        store.close();

        const reopened = profile.open();
        await reopened.init();
        expect((await reopened.getEntity(a))!.content).toBe(textDoc('newest'));
        expect(await reopened.listEntities()).toHaveLength(1);
        reopened.close();
      });
    });

    describe('store change feed', () => {
      test('announces committed writes with the affected ids; unsubscribe stops it', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const b = await addEntity(store, 'B');
        await settle();
        const events: Array<Set<string>> = [];
        const unsubscribe = store.subscribe((ids) => events.push(new Set(ids)));

        const rel = await store.createBinaryLink(a, b);
        await settle();
        expect([...events.at(-1)!].sort()).toEqual([a, b, rel.id].sort());

        await store.patchEntity(a, { title: 'Renamed' });
        await settle();
        expect([...events.at(-1)!]).toEqual([a]);

        await store.deleteEntity(b); // cascades to the bare link
        await settle();
        expect(events.at(-1)!.has(b)).toBe(true);
        expect(events.at(-1)!.has(rel.id)).toBe(true);

        unsubscribe();
        const count = events.length;
        await store.patchEntity(a, { title: 'Again' });
        await settle();
        expect(events).toHaveLength(count);
      });

      test('a failed write announces nothing', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        await settle();
        const events: unknown[] = [];
        store.subscribe((ids) => events.push(ids));
        await expect(store.patchEntity('missing', { title: 'x' })).rejects.toThrow();
        await expect(store.upsertEntity({ ...(await store.getEntity(a))!, kind: 'relation' })).rejects.toThrow();
        await settle();
        expect(events).toEqual([]);
      });

      test('saving, moving, and removing a placement are announced under its entity id', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const [view] = await store.listViews();
        await settle();
        const events: Array<Set<string>> = [];
        store.subscribe((ids) => events.push(new Set(ids)));

        await store.savePlacement({ viewId: view.id, entityId: a, x: 100, y: 100, styleJson: '{}' });
        await store.savePlacement({ viewId: view.id, entityId: a, x: 300, y: 100, styleJson: '{}' }); // over an existing row
        await store.removePlacement(view.id, a);
        await settle();
        expect(events.map((ids) => [...ids])).toEqual([[a], [a], [a]]);
      });

      test('removing a placement that does not exist announces nothing', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const [view] = await store.listViews();
        await settle();
        const events: Array<Set<string>> = [];
        store.subscribe((ids) => events.push(new Set(ids)));
        await store.removePlacement(view.id, a);
        await settle();
        expect(events).toEqual([]);
      });
    });

    describe('views', () => {
      test('queryJson / styleJson default to "{}"; placements upsert and remove', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        await store.upsertView({ id: 'table-1', viewType: 'table', title: 'Table', queryJson: '' });
        expect((await store.listViews()).find((v) => v.id === 'table-1')!.queryJson).toBe('{}');

        await store.savePlacement({ viewId: 'table-1', entityId: a, x: 1, y: 2, styleJson: '' });
        await store.savePlacement({ viewId: 'table-1', entityId: a, x: 3, y: 4, width: 200, styleJson: '{"c":1}' });
        expect(await store.getPlacements('table-1')).toEqual([
          { viewId: 'table-1', entityId: a, x: 3, y: 4, width: 200, height: null, styleJson: '{"c":1}' },
        ]);
        await store.removePlacement('table-1', a);
        expect(await store.getPlacements('table-1')).toEqual([]);
      });
    });

    describe('whole-board loading (T1.11)', () => {
      test('getBoard gives what the per-card loader gave: cards, links, hubs, relations about them a few levels deep', async () => {
        const store = await newStore();
        const viewId = (await store.listViews()).find((v) => v.viewType === 'whiteboard')!.id;
        const [a, b, c, d, u, gone, hidden] = await Promise.all(['A', 'B', 'C', 'D', 'U', 'Gone', 'Hidden'].map((t) => addEntity(store, t)));
        await typeLink(store, a, b);
        await typeLink(store, b, c);
        await typeLink(store, c, d); // d and u aren't placed
        await typeLink(store, a, gone);
        const roles = (...members: Array<[string, string]>) => members.map(([targetId, roleName]) => ({ targetId, roleName }));
        // An unplaced 3-slot relation (an automatic hub), and relations about it, one level more than are loaded.
        const hub = (await store.createRelation({ roles: roles([a, 'x'], [b, 'y'], [d, 'z']) })).id;
        const chain: string[] = [];
        for (let about = hub, i = 1; i <= 4; i++) {
          about = (await store.createRelation({ title: `L${i}`, roles: roles([about, 'about'], [d, 'with']) })).id;
          chain.push(about);
        }
        const placedHub = (await store.createRelation({ title: 'Placed', roles: roles([a, 'p'], [c, 'q']) })).id;
        // Placed, with no placed member: only its own placement brings it in.
        const alone = (await store.createRelation({ title: 'Alone', roles: roles([d, 'p'], [u, 'q']) })).id;
        const trashed = (await store.createRelation({ title: 'Trashed', roles: roles([a, 'p'], [b, 'q']) })).id;
        // Still active once `gone` is in the Trash, but reached only through it: not loaded.
        const ofGone = (await store.createRelation({ title: 'Of gone', roles: roles([gone, 'p'], [d, 'q'], [u, 'r']) })).id;
        await store.deleteEntity(trashed);
        const place = (entityId: string, x: number, styleJson = '{}') => store.savePlacement({ viewId, entityId, x, y: 0, styleJson });
        for (const [i, id] of [a, b, c, gone, placedHub, alone].entries()) await place(id, i * 300);
        await place(hidden, 0, withHidden('{}', true));
        await store.deleteEntity(gone);

        const board = await store.getBoard(viewId);
        expect(sameOrder(board)).toEqual(sameOrder(await expectedBoard(store, viewId)));
        const ids = board.relations.map((r) => r.relation.id);
        expect(new Set(ids).size).toBe(ids.length); // each relation once
        expect(ids).toContain(hub);
        expect(ids).toContain(placedHub);
        expect(ids).toContain(alone);
        expect(ids).toEqual(expect.arrayContaining(chain.slice(0, 3)));
        expect(ids).not.toContain(chain[3]); // three levels past the hub, as before
        expect(ids).not.toContain(trashed);
        expect(ids).not.toContain(ofGone);
        expect((await store.getEntity(ofGone))?.deletedAt ?? null).toBeNull();
        expect(board.entities.map((e) => e.id).sort()).toEqual([a, b, c, hidden, placedHub, alone].sort());
        expect(board.placements).toHaveLength(7);
        store.close();
      });

      test('it comes without bodies, and shows what whole entities would: names, card texts, a link named after a block', async () => {
        const store = await newStore();
        const viewId = (await store.listViews()).find((v) => v.viewType === 'whiteboard')!.id;
        const add = (content: string, title?: string) => addEntity(store, '', { content, title });
        const long = '𝒳é字 '.repeat(400).trim();
        const ids = [
          await add(textDoc('short name', 'below')),
          await add(textDoc(long, long, long)), // both cuts fall inside it, past characters of two UTF-16 units
          await add(textDoc(long), 'Titled'),
          await add(textDoc('only one line')),
          await add(''),
          await add(docOf(blockNode('paragraph', 'first', ['a first line']), blockNode('paragraph', 'b1', [`the claim ${long}`])), 'Source'),
        ];
        const [, , titled, , , source] = ids;
        // Placed, so it is a hub, and without a title: "Titled → Source › the claim…" needs the block's text.
        const toBlock = await store.createBinaryLink(titled, source, { targetBlockId: 'b1' });
        const toGone = await store.createBinaryLink(titled, source, { targetBlockId: 'gone' });
        // Not placed: an edge, which isn't named after its members.
        await store.createBinaryLink(ids[0], ids[1], { targetBlockId: 'x' });
        for (const [i, id] of [...ids, toBlock.id, toGone.id].entries()) await store.savePlacement({ viewId, entityId: id, x: i * 300, y: 0, styleJson: '{}' });

        const board = await store.getBoard(viewId);
        const everything = [...board.entities, ...board.relations.flatMap((r) => [r.relation, ...r.roles.flatMap((role) => role.target ?? [])])];
        expect([...new Set(everything.filter((e) => 'content' in e).map((e) => e.id))]).toEqual([source]);
        expect(everything.every((e) => e.plainText.length <= 1201)).toBe(true); // 2 × 300 characters of 2 units, and a line break
        expect(board.entities.map((e) => [e.id, e.plainText])).toEqual((await expectedBoard(store, viewId)).entities.map((e) => [e.id, e.plainText]));

        const whole = await boardPerCard(store, viewId);
        const labels = ({ nodes, edges, loops }: ReturnType<typeof buildBoard>) =>
          [...nodes, ...edges, ...loops].map(({ id, label }) => [id, label]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
        const shown = labels(buildBoard(await loadBoardData(store, viewId)));
        expect(shown).toEqual(
          labels(buildBoard({ ...whole, entities: new Map(whole.entities.map((e) => [e.id, e])), relations: whole.relations } as Parameters<typeof buildBoard>[0])),
        );
        expect(shown.find(([id]) => id === toBlock.id)![1]).toStartWith('Titled → Source › the claim');
        expect(shown.find(([id]) => id === toGone.id)![1]).toBe('Titled → Source › missing block');
        store.close();
      });

      test('an empty board, or a view that doesn’t exist, is empty', async () => {
        const store = await newStore();
        const viewId = (await store.listViews()).find((v) => v.viewType === 'whiteboard')!.id;
        await addEntity(store, 'Not placed');
        expect(await store.getBoard(viewId)).toEqual({ placements: [], entities: [], relations: [] });
        expect(await store.getBoard('no-such-view')).toEqual({ placements: [], entities: [], relations: [] });
        store.close();
      });
    });

    describe('backups', () => {
      test('a restored backup is the same graph, and it still behaves like one after a reload', async () => {
        const source = await newStore();
        const g = await buildSampleGraph(source);
        const backup = await source.exportGraph();
        expect(backup.entities.find((e) => e.id === g.trashed)).toMatchObject({ deleteCause: 'user' });
        expect(backup.entities[0]).not.toHaveProperty('plainText');

        const profile = harness.newProfile();
        const restored = profile.open();
        await restored.init();
        const announced = new Set<string>();
        restored.subscribe((ids) => ids.forEach((id) => announced.add(id)));
        await restored.restoreGraph(parseBackup(JSON.stringify(backup)));
        await settle();
        expect([...announced]).toEqual(expect.arrayContaining(backup.entities.map((e) => e.id)));
        // The seeded whiteboard is replaced, not kept beside the backup's two.
        expect(graphOf(await restored.exportGraph())).toEqual(graphOf(backup));
        restored.close();

        const store = profile.open();
        await store.init();
        expect(graphOf(await store.exportGraph())).toEqual(graphOf(backup));
        // Derived text is the same: names through links, and search.
        const texts = async (s: IGraphStore) => (await s.listEntities({ includeDeleted: true })).map((e) => [e.id, e.plainText]);
        expect(await texts(store)).toEqual(await texts(source));
        expect((await store.listSummaries({ search: 'see beta' })).map((e) => e.id)).toContain(g.untitled);
        // A rename reaches the notes that link to it.
        await store.patchEntity(g.beta, { title: 'Gamma' });
        expect((await store.getEntity(g.untitled))!.plainText).toBe('see Gamma');
        // Undoing a chip's removal brings its link back, under its own id.
        expect((await store.saveContent(g.removed.host, g.removed.body)).restored).toEqual([g.removed.link]);
        // So does restoring from the Trash.
        expect((await store.listTrash()).map((e) => e.id)).toEqual([g.trashed]);
        await store.restoreEntity(g.trashed);
        expect(await relationsOf(store, g.trashed)).toEqual([g.trashedLink]);
      });

      test('an empty graph backs up and restores, with one whiteboard', async () => {
        const backup = await (await newStore()).exportGraph();
        expect(backup.entities).toEqual([]);
        const store = await newStore();
        await store.restoreGraph(backup);
        expect(await store.listViews()).toEqual(backup.views);
        await store.restoreGraph({ ...backup, views: [] });
        expect(await store.listViews()).toMatchObject([{ viewType: 'whiteboard' }]);
      });

      test('a graph that holds anything, even in the Trash, is refused and left as it was', async () => {
        const source = await newStore();
        await buildSampleGraph(source);
        const backup = await source.exportGraph();
        const store = await newStore();
        const id = await addEntity(store, 'mine');
        for (const step of [async () => {}, () => store.deleteEntity(id)]) {
          await step();
          const before = graphOf(await store.exportGraph());
          await expect(store.restoreGraph(backup)).rejects.toBeInstanceOf(BackupError);
          expect(graphOf(await store.exportGraph())).toEqual(before);
        }
        await store.purgeEntities([id]);
        await store.restoreGraph(backup);
        expect(graphOf(await store.exportGraph())).toEqual(graphOf(backup));
      });

      test('a folder, even an empty one, is refused too; a deleted one (only an undo record) is not (T1.16)', async () => {
        const backup = await (await newStore()).exportGraph();
        const store = await newStore();
        const drafts = await store.createFolder({ name: 'Drafts' });
        const before = graphOf(await store.exportGraph());
        await expect(store.restoreGraph(backup)).rejects.toThrow(/folders/);
        expect(graphOf(await store.exportGraph())).toEqual(before);
        await store.deleteFolders([drafts.id]);
        await store.restoreGraph(backup);
        expect(await store.listFolders()).toEqual([]);
      });

      test('a deleted row nobody can see any more does not stand in the way', async () => {
        const store = await newStore();
        const id = await addEntity(store, 'x');
        const relation = await store.createRelation({ roles: [{ targetId: id, roleName: 'only' }] });
        await store.unlinkRole((await store.getRelationRoles(relation.id))[0].id); // empty: deleted with its slot
        await store.deleteEntity(id);
        await store.purgeEntities([id]);
        expect((await store.exportGraph()).entities).toHaveLength(1);
        const backup = await (await newStore()).exportGraph();
        await store.restoreGraph(backup);
        expect(graphOf(await store.exportGraph())).toEqual(graphOf(backup));
      });

      test('slots and cards of something that is gone are left out', async () => {
        const source = await newStore();
        const g = await buildSampleGraph(source);
        const backup = await source.exportGraph();
        const [role] = backup.roles;
        const [card] = backup.placements;
        const store = await newStore();
        await store.restoreGraph({
          ...backup,
          roles: [...backup.roles, { ...role, id: 'lost1', targetId: 'gone' }, { ...role, id: 'lost2', relationId: 'gone' }],
          placements: [...backup.placements, { ...card, viewId: 'gone' }, { ...card, entityId: 'gone' }],
        });
        expect(graphOf(await store.exportGraph())).toEqual(graphOf(backup));
        expect(await store.getEntity(g.alpha)).not.toBeNull();
      });
    });

    describe('importing notes (T1.6)', () => {
      const imported = (id: string, title: string, content = '', kind: 'note' | 'relation' = 'note') => ({ id, kind, title, content, props: {}, createdAt: 5000, updatedAt: 5000 });

      test('notes, their links and a relation are added with their dates, beside what is there; deleting them all leaves the rest', async () => {
        const store = await newStore();
        const mine = await addEntity(store, '', { title: 'Mine' });
        const gone = await addEntity(store, '', { title: 'Gone' });
        await typeLink(store, mine, gone);
        await store.deleteEntity(gone);
        const before = graphOf(await store.exportGraph());
        const [a, b, hub, ab, am, ag] = Array.from({ length: 6 }, () => newId());
        const changed = new Set<string>();
        store.subscribe((ids) => ids.forEach((id) => changed.add(id)));
        await store.importEntities({
          entities: [
            imported(a, 'A', textDoc([textNode('see '), chipNode(ab, b, 'blk'), chipNode(am, mine), chipNode(ag, gone)])),
            imported(b, 'B', docOf(blockNode('paragraph', 'blk', ['text']))),
            imported(hub, 'Hub', '', 'relation'),
          ],
          roles: [a, mine, gone].map((targetId, sortOrder) => ({ relationId: hub, targetId, targetBlockId: null, roleName: `r${sortOrder}`, sortOrder })),
        });
        await settle();
        expect([...changed]).toEqual(expect.arrayContaining([a, b, hub, ab, am, mine]));
        expect(await store.getEntity(a)).toMatchObject({ createdAt: 5000, updatedAt: 5000, plainText: 'see BMineGone' });
        expect(await store.getEntity(ab)).toMatchObject({ linkOrigin: 'inline', updatedAt: 5000 });
        expect((await store.getRelationRoles(ab)).map((r) => [r.roleName, r.targetId, r.targetBlockId])).toEqual([[ROLE_SOURCE, a, null], [ROLE_TARGET, b, 'blk']]);
        expect((await store.getRelationRoles(hub)).map((r) => r.targetId)).toEqual([a, mine]); // a deleted note gains nothing
        expect(await store.getEntity(ag)).toBeNull();
        expect((await relationsOf(store, mine)).sort()).toEqual([am, hub].sort());
        // The links are real ones: a rename reaches the note, and saving it again changes nothing.
        await store.patchEntity(b, { title: 'Bee' });
        expect((await store.getEntity(a))!.plainText).toBe('see BeeMineGone');
        expect(await store.saveContent(a, (await store.getEntity(a))!.content)).toMatchObject({ created: [], remapped: [], softDeleted: [], unresolved: [ag] });

        await store.deleteEntities([a, b, hub]);
        expect((await store.listSummaries()).map((e) => e.id)).toEqual([mine]);
        expect((await store.listTrash()).map((e) => e.id).sort()).toEqual([a, b, hub, gone].sort());
        await store.restoreEntity(a);
        expect(await relationsOf(store, a)).toEqual([am]);
        await store.deleteEntity(a);
        await store.purgeEntities([a, b, hub]);
        expect(graphOf(await store.exportGraph())).toEqual(before);
      });

      test('deleting many at once does what deleting each does', async () => {
        const source = await newStore();
        const g = await buildSampleGraph(source);
        const about = await source.createRelation({ roles: [{ targetId: g.hub, roleName: 'x' }, { targetId: g.beta, roleName: 'y' }] });
        await source.createRelation({ roles: [{ targetId: about.id, roleName: 'x' }] });
        const backup = await source.exportGraph();
        for (const ids of [[g.beta], [g.alpha, g.beta], [g.hub, g.beta, g.trashed, 'nothing', g.beta], [g.untitled, g.hub]]) {
          const [each, all] = [await newStore(), await newStore()];
          for (const store of [each, all]) await store.restoreGraph(backup);
          for (const id of ids) await each.deleteEntity(id);
          await all.deleteEntities(ids);
          const deletes = async (store: IGraphStore) => (await store.exportGraph()).entities.map((e) => [e.id, e.deletedAt !== null, e.deleteCause]);
          expect(await deletes(all)).toEqual(await deletes(each));
          await all.restoreEntity(ids[0]);
          await each.restoreEntity(ids[0]);
          expect(await deletes(all)).toEqual(await deletes(each));
        }
      });

      test('an id already in use changes nothing', async () => {
        const store = await newStore();
        const mine = await addEntity(store, 'mine', { title: 'Mine' });
        const before = graphOf(await store.exportGraph());
        const fresh = newId();
        for (const batch of [
          [imported(fresh, 'New'), imported(mine, 'Not mine')],
          [imported(fresh, 'New'), imported(fresh, 'Twice')],
          [imported(fresh, 'New', textDoc([chipNode(mine, fresh)]))],
        ]) {
          await expect(store.importEntities({ entities: batch, roles: [] })).rejects.toThrow('already in use');
        }
        expect(graphOf(await store.exportGraph())).toEqual(before);
      });
    });

    describe('UI state (T1.8)', () => {
      test('a setting round-trips as JSON, is kept over a reload, and null forgets it', async () => {
        const profile = harness.newProfile();
        const store = profile.open();
        await store.init();
        expect(await store.getUiState('centerView')).toBeNull();
        await store.setUiState('centerView', 'whiteboard');
        await store.setUiState('viewport:v1', { x: -120.5, y: 48, k: 0.75 });
        expect(await store.getUiState('centerView')).toBe('whiteboard');
        store.close();

        const reloaded = profile.open();
        await reloaded.init();
        expect(await reloaded.getUiState('centerView')).toBe('whiteboard');
        expect(await reloaded.getUiState('viewport:v1')).toEqual({ x: -120.5, y: 48, k: 0.75 });
        await reloaded.setUiState('centerView', null);
        expect(await reloaded.getUiState('centerView')).toBeNull();
        expect(await reloaded.getUiState('viewport:v1')).toEqual({ x: -120.5, y: 48, k: 0.75 });
        reloaded.close();
      });

      test('settings land in call order: the last one wins, and a read sees it even if nothing was awaited', async () => {
        const store = await newStore();
        const writes = Array.from({ length: 25 }, (_, i) => store.setUiState('viewport:v1', { x: i, y: -i, k: 1 }));
        expect(await store.getUiState('viewport:v1')).toEqual({ x: 24, y: -24, k: 1 });
        await Promise.all(writes);
        expect(await store.getUiState('viewport:v1')).toEqual({ x: 24, y: -24, k: 1 });
        store.close();
      });

      test('a setting is not part of the graph: nothing is announced, no row changes, and a backup leaves it out', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const before = await store.exportGraph();
        await settle();
        const announced: string[][] = [];
        const stop = store.subscribe((ids) => announced.push([...ids]));
        await store.setUiState('centerView', 'whiteboard');
        await store.setUiState('marker-only-in-ui-state', { kept: 'marker-only-in-ui-state' });
        await settle();
        stop();
        expect(announced).toEqual([]);
        const after = await store.exportGraph();
        expect(graphOf(after)).toEqual(graphOf(before));
        expect(JSON.stringify(after)).not.toContain('marker-only-in-ui-state');
        expect((await store.getEntity(a))!.updatedAt).toBe((before.entities.find((e) => e.id === a) as Entity).updatedAt);
        store.close();
      });

      test('settings and graph writes interleave without losing either', async () => {
        const store = await newStore();
        const a = await addEntity(store, 'A');
        const writes: Promise<unknown>[] = [];
        for (let i = 0; i < 10; i++) {
          writes.push(store.patchEntity(a, { title: `A${i}` }));
          writes.push(store.setUiState('viewport:v1', { x: i, y: 0, k: 1 }));
        }
        await Promise.all(writes);
        expect((await store.getEntity(a))!.title).toBe('A9');
        expect(await store.getUiState('viewport:v1')).toEqual({ x: 9, y: 0, k: 1 });
        store.close();
      });
    });

    describe('drawn links (T2.3, decision #153)', () => {
      test('createDrawnLink writes one explicit unnamed link with two whole-note slots and touches no note text', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await store.createNote({ title: 'Alpha' });
        const b = await store.createNote({ title: 'Beta' });
        await store.saveContent(a.id, textDoc([textNode('Body of Alpha')]));
        const beforeA = (await store.getEntity(a.id))!;
        const beforeB = (await store.getEntity(b.id))!;

        await settle();
        const announced: string[][] = [];
        const stop = store.subscribe((ids) => announced.push([...ids].sort()));
        const result = await store.createDrawnLink({ id: 'drawn-1', viewId: view.id, sourceId: a.id, targetId: b.id });
        await settle();
        stop();

        expect(result.created).toBe(true);
        expect(result.relation.id).toBe('drawn-1');
        expect(result.relation.kind).toBe('relation');
        expect(result.relation.linkOrigin).toBe('explicit');
        expect(result.relation.title).toBeUndefined();
        expect(result.relation.content).toBe('');
        expect(result.relation.props).toEqual({});
        expect(announced).toEqual([[a.id, b.id, 'drawn-1'].sort()]);
        expect(await store.getEntity(a.id)).toEqual(beforeA);
        expect(await store.getEntity(b.id)).toEqual(beforeB);

        const roles = await store.getRelationRoles('drawn-1');
        expect(roles.map((r) => [r.roleName, r.targetId, r.targetBlockId])).toEqual([
          ['source', a.id, null],
          ['target', b.id, null],
        ]);
        // Bare explicit link stays out of All, appears in Relations.
        expect((await store.listSummaries({ skipBareLinks: true })).map((s) => s.id)).not.toContain('drawn-1');
        expect((await store.listSummaries({ kind: 'relation' })).map((s) => s.id)).toContain('drawn-1');
        store.close();
      });

      test('createDrawnLink refuses non-notes, deleted/missing notes, self-links, reused ids, and failed writes without writing', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await store.createNote({ title: 'Alpha' });
        const b = await store.createNote({ title: 'Beta' });
        const trashed = await store.createNote({ title: 'Trashed' });
        await store.deleteEntity(trashed.id);
        const rel = await store.createRelation({ title: 'Hub' });
        const first = await store.createDrawnLink({ id: 'used-id', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(first.created).toBe(true);

        const before = graphOf(await store.exportGraph());
        await settle();
        const announced: string[][] = [];
        const stop = store.subscribe((ids) => announced.push([...ids]));

        const refusals = [
          { id: 'r-self', viewId: view.id, sourceId: a.id, targetId: a.id },
          { id: 'r-miss-src', viewId: view.id, sourceId: 'missing', targetId: b.id },
          { id: 'r-miss-tgt', viewId: view.id, sourceId: a.id, targetId: 'missing' },
          { id: 'r-del-src', viewId: view.id, sourceId: trashed.id, targetId: b.id },
          { id: 'r-del-tgt', viewId: view.id, sourceId: a.id, targetId: trashed.id },
          { id: 'r-rel-src', viewId: view.id, sourceId: rel.id, targetId: b.id },
          { id: 'r-rel-tgt', viewId: view.id, sourceId: a.id, targetId: rel.id },
          // Same id twice (same ends, different ends, or existing note id).
          { id: 'used-id', viewId: view.id, sourceId: a.id, targetId: b.id },
          { id: 'used-id', viewId: view.id, sourceId: b.id, targetId: a.id },
          { id: a.id, viewId: view.id, sourceId: a.id, targetId: b.id },
        ];
        for (const input of refusals) {
          await expect(store.createDrawnLink(input)).rejects.toBeInstanceOf(StateChangedError);
        }
        const mend = failWrite(store, 1);
        await expect(store.createDrawnLink({ id: 'r-fail', viewId: view.id, sourceId: b.id, targetId: a.id })).rejects.toThrow('the disk is full');
        mend();

        await settle();
        stop();
        expect(announced).toEqual([]);
        expect(graphOf(await store.exportGraph())).toEqual(before);
        store.close();
      });

      test('createDrawnLink treats equal links as existing (writing nothing) and non-equal links as distinct', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const otherView = { id: 'other-view', viewType: 'whiteboard' as const, title: 'Other', queryJson: '{}' };
        await store.upsertView(otherView);
        const a = await store.createNote({ title: 'A' });
        const b = await store.createNote({ title: 'B' });
        const c = await store.createNote({ title: 'C' });

        // Non-equal cases that must NOT block creating A → B:
        // 1. Reverse direction B → A
        await store.createDrawnLink({ id: 'rev', viewId: view.id, sourceId: b.id, targetId: a.id });
        // 2. Link to a block on B
        await store.createBinaryLink(a.id, b.id, { id: 'blk-link', targetBlockId: 'blk1' });
        // 3. Relation with custom roles
        await store.createRelation({
          title: 'Custom',
          roles: [
            { targetId: a.id, roleName: 'claim' },
            { targetId: b.id, roleName: 'target' },
          ],
        });
        // 4. Relation with a 3rd slot (even with the 3rd member trashed)
        const nary = await store.createRelation({
          roles: [
            { targetId: a.id, roleName: 'source' },
            { targetId: b.id, roleName: 'target' },
            { targetId: c.id, roleName: 'member' },
          ],
        });
        await store.deleteEntity(c.id);
        // 5. Soft-deleted A → B
        const gone = await store.createDrawnLink({ id: 'gone', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(gone.created).toBe(true);
        await store.deleteEntity(gone.relation.id);
        // 6. Active A → B hidden on THIS board
        const hidden = await store.createDrawnLink({ id: 'hid', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(hidden.created).toBe(true);
        await store.savePlacement({ viewId: view.id, entityId: hidden.relation.id, x: 0, y: 0, styleJson: '{"hidden":true}' });

        // None of those 6 count as equal: creating A → B succeeds!
        const created = await store.createDrawnLink({ id: 'fresh', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(created.created).toBe(true);
        expect(created.relation.id).toBe('fresh');
        expect(nary.id).toBeTruthy();

        // Equal cases that must write nothing and return the existing link:
        // a) Unnamed explicit link
        const beforeDup = graphOf(await store.exportGraph());
        const [beforeRel] = await store.getRelations(['fresh']);
        await new Promise((r) => setTimeout(r, 2));
        await settle();
        const announced: string[][] = [];
        const stop = store.subscribe((ids) => announced.push([...ids]));
        const dup1 = await store.createDrawnLink({ id: 'dup-1', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(dup1).toEqual({ relation: created.relation, created: false });
        expect(graphOf(await store.exportGraph())).toEqual(beforeDup);
        const [afterRel] = await store.getRelations(['fresh']);
        expect(afterRel?.relation.updatedAt).toBe(beforeRel?.relation.updatedAt);
        expect(afterRel?.relation.title).toBe(beforeRel?.relation.title);
        expect(afterRel?.roles).toEqual(beforeRel?.roles);

        // b) Hidden only on ANOTHER board still counts as equal on this board
        await store.savePlacement({ viewId: otherView.id, entityId: 'fresh', x: 0, y: 0, styleJson: '{"hidden":true}' });
        const dupOther = await store.createDrawnLink({ id: 'dup-other', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(dupOther).toEqual({ relation: created.relation, created: false });
        // And on the other board where it IS hidden, it is not equal (unless `hid`, which is visible there, matches!)
        const onOther = await store.createDrawnLink({ id: 'dup-hid-other', viewId: otherView.id, sourceId: a.id, targetId: b.id });
        expect(onOther.created).toBe(false);
        expect(onOther.relation.id).toBe('hid');

        // c) Titled / expanded explicit link still counts as equal and stays unchanged
        await store.patchEntity('fresh', { title: 'Named' });
        await store.savePlacement({ viewId: view.id, entityId: 'fresh', x: 10, y: 20, styleJson: '{}' });
        const [titledBefore] = await store.getRelations(['fresh']);
        await new Promise((r) => setTimeout(r, 2));
        const dupTitled = await store.createDrawnLink({ id: 'dup-titled', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(dupTitled.created).toBe(false);
        expect(dupTitled.relation.id).toBe('fresh');
        const [titledAfter] = await store.getRelations(['fresh']);
        expect(titledAfter?.relation.updatedAt).toBe(titledBefore?.relation.updatedAt);
        expect(titledAfter?.relation.title).toBe('Named');
        expect(titledAfter?.roles).toEqual(titledBefore?.roles);

        // d) Inline [[ ]] link counts as equal
        const d = await store.createNote({ title: 'D' });
        const inline = await store.createBinaryLink(a.id, d.id, { id: 'inline-ad' });
        const dupInline = await store.createDrawnLink({ id: 'dup-inline', viewId: view.id, sourceId: a.id, targetId: d.id });
        expect(dupInline.created).toBe(false);
        expect(dupInline.relation.id).toBe(inline.id);

        await settle();
        stop();
        // The first duplicate check before our extra mutations wrote and announced nothing.
        expect(beforeDup.entities.some((e) => e.id === 'dup-1')).toBe(false);
        expect((await store.getEntity('dup-1'))).toBeNull();
        expect(announced.flat()).not.toContain('dup-1');
        store.close();
      });

      test('two writers at once make one link, and flushWrites waits for queued writes', async () => {
        for (let round = 0; round < 4; round++) {
          const profile = harness.newProfile();
          const [one, two] = [profile.open(), profile.open()];
          await one.init();
          await two.init();
          const [view] = await one.listViews();
          const a = await one.createNote({ title: 'A' });
          const b = await one.createNote({ title: 'B' });
          const [r1, r2] = await Promise.all([
            one.createDrawnLink({ id: `l1-${round}`, viewId: view.id, sourceId: a.id, targetId: b.id }),
            two.createDrawnLink({ id: `l2-${round}`, viewId: view.id, sourceId: a.id, targetId: b.id }),
          ]);
          expect([r1.created, r2.created].sort()).toEqual([false, true]);
          expect(r1.relation.id).toBe(r2.relation.id);
          const rels = await one.listEntities({ kind: 'relation' });
          expect(rels).toHaveLength(1);
          one.close();
          two.close();
        }

        // Single store queue keeps order and flushWrites waits for pending writes.
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await store.createNote({ title: 'A' });
        const b = await store.createNote({ title: 'B' });
        const c = await store.createNote({ title: 'C' });
        const p1 = store.createDrawnLink({ id: 'q1', viewId: view.id, sourceId: a.id, targetId: b.id });
        const p2 = store.createDrawnLink({ id: 'q2', viewId: view.id, sourceId: a.id, targetId: c.id });
        const p3 = store.createDrawnLink({ id: 'q3', viewId: view.id, sourceId: a.id, targetId: b.id });
        await store.flushWrites();
        expect((await store.getEntity('q1'))?.deletedAt).toBeNull();
        expect((await store.getEntity('q2'))?.deletedAt).toBeNull();
        expect(await store.getEntity('q3')).toBeNull();
        expect((await p1).created).toBe(true);
        expect((await p2).created).toBe(true);
        expect((await p3)).toMatchObject({ created: false, relation: { id: 'q1' } });
        store.close();
      });

      test('undo and redo handle renamed links, trashed notes, both trashed, and purged notes', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await store.createNote({ title: 'A' });
        const b = await store.createNote({ title: 'B' });
        const { relation } = await store.createDrawnLink({ id: 'u1', viewId: view.id, sourceId: a.id, targetId: b.id });

        // Renamed since creation: undo still sends it to Trash, redo brings it back with its title.
        await store.patchEntity(relation.id, { title: 'Supports' });
        await store.deleteEntity(relation.id, { expect: 'active' });
        expect((await store.getEntity(relation.id))?.deletedAt).not.toBeNull();
        await store.restoreEntity(relation.id, { expect: 'deleted', active: [a.id, b.id] });
        expect((await store.getEntity(relation.id))?.title).toBe('Supports');
        expect((await store.getEntity(relation.id))?.deletedAt).toBeNull();

        // One note trashed after undo: redo refused, link stays in Trash.
        await store.deleteEntity(relation.id, { expect: 'active' });
        await store.deleteEntity(a.id);
        await expect(store.restoreEntity(relation.id, { expect: 'deleted', active: [a.id, b.id] })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(relation.id))?.deletedAt).not.toBeNull();

        // Both notes trashed after undo: redo refused, link stays in Trash.
        await store.deleteEntity(b.id);
        await expect(store.restoreEntity(relation.id, { expect: 'deleted', active: [a.id, b.id] })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(relation.id))?.deletedAt).not.toBeNull();

        // One note deleted for good (purged): redo refused.
        await store.restoreEntity(b.id);
        await store.purgeEntities([a.id]);
        await expect(store.restoreEntity(relation.id, { expect: 'deleted', active: [a.id, b.id] })).rejects.toBeInstanceOf(StateChangedError);
        expect((await store.getEntity(relation.id))?.deletedAt).not.toBeNull();

        // Unannotated link with both notes trashed before undo: auto-deleted, so undo is refused.
        const c = await store.createNote({ title: 'C' });
        const d = await store.createNote({ title: 'D' });
        await store.createDrawnLink({ id: 'u2', viewId: view.id, sourceId: c.id, targetId: d.id });
        await store.deleteEntity(c.id);
        await store.deleteEntity(d.id);
        await expect(store.deleteEntity('u2', { expect: 'active' })).rejects.toBeInstanceOf(StateChangedError);
        store.close();
      });

      test('drawn links survive backup and restore with equal-link detection intact', async () => {
        const store = await newStore();
        const [view] = await store.listViews();
        const a = await store.createNote({ title: 'A' });
        const b = await store.createNote({ title: 'B' });
        await store.createDrawnLink({ id: 'b1', viewId: view.id, sourceId: a.id, targetId: b.id });
        const backup = await store.exportGraph();
        store.close();

        const fresh = await newStore();
        await fresh.restoreGraph(backup);
        const dup = await fresh.createDrawnLink({ id: 'b2', viewId: view.id, sourceId: a.id, targetId: b.id });
        expect(dup.created).toBe(false);
        expect(dup.relation.id).toBe('b1');
        expect((await fresh.getRelationRoles('b1')).map((r) => [r.roleName, r.targetId, r.targetBlockId])).toEqual([
          ['source', a.id, null],
          ['target', b.id, null],
        ]);
        fresh.close();
      });
    });
  });
}
