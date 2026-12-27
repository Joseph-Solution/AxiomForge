import { expect } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { newId } from '../src/core/id';
import { chipNode, textDoc, textNode } from '../src/core/tiptap';
import type { Entity, EntityKind } from '../src/core/types';
import type { GraphStore } from '../src/store/graphStore';
import { IndexedDbStore } from '../src/store/indexedDbStore';
import type { StorageBackend } from '../src/store/backend';
import type { IGraphStore } from '../src/store/interface';
import { memoryKeyValue } from '../src/store/staging';

/**
 * A fresh, isolated IndexedDB "browser profile". Open several stores on it to simulate reloads.
 * Also the IndexedDbStore harness for the shared store contract (storeContract.ts).
 */
export function newProfile() {
  const factory = new IDBFactory();
  const staging = memoryKeyValue(); // the profile's localStorage: staged edits survive a reload
  return {
    staging: { storage: staging, key: 'axiomforge:staged:axiomforge-test' },
    open: () => new IndexedDbStore({ dbName: 'axiomforge-test', indexedDB: factory, IDBKeyRange, staging }),
  };
}

export async function newStore(): Promise<IndexedDbStore> {
  const store = newProfile().open();
  await store.init();
  return store;
}

/**
 * From now on the store's database never answers: what is asked of it stays under way until the page
 * goes (open the profile again). Closing the store isn't the same: it fails the calls under way, and
 * a page that goes away never hears of a failure.
 */
export function stopAnswering(store: IGraphStore): void {
  const { backend } = store as unknown as { backend: StorageBackend };
  const never = () => new Promise<never>(() => {});
  Object.assign(backend, { run: never, getUiState: never, setUiState: never });
}

/** The store's `nth` write from now on (from 1) fails before it lands, as on a full disk. Returns what ends that. */
export function failWrite(store: IGraphStore, nth: number): () => void {
  const { backend } = store as unknown as { backend: StorageBackend };
  const run = backend.run.bind(backend);
  let writes = 0;
  const failing: StorageBackend['run'] = (attempt) =>
    run(async (reader) => {
      const result = await attempt(reader);
      if (result.writes && ++writes === nth) throw new Error('the disk is full');
      return result;
    });
  Object.assign(backend, { run: failing });
  return () => Object.assign(backend, { run });
}

/**
 * Steps into what the store's next init() does with staged placements and settings: `before` runs
 * right before each write of a kind (`n` from 1), after the store listed what there is to write.
 * Throwing there makes that write fail, as a database error would.
 */
export function duringLayoutRecovery(store: IGraphStore, before: (write: 'placements' | 'setting', n: number) => unknown): void {
  const self = store as unknown as { backend: StorageBackend; replayStagedLayout(): Promise<void> };
  const replay = self.replayStagedLayout.bind(store);
  const replayStagedLayout = async () => {
    const { backend } = self;
    const [run, setUiState] = [backend.run.bind(backend), backend.setUiState.bind(backend)];
    let [placements, settings] = [0, 0];
    Object.assign(backend, {
      run: async (attempt: Parameters<typeof run>[0]) => (await before('placements', ++placements), run(attempt)),
      setUiState: async (...args: Parameters<typeof setUiState>) => (await before('setting', ++settings), setUiState(...args)),
    });
    const dropped = await replay();
    Object.assign(backend, { run, setUiState });
    return dropped;
  };
  Object.assign(store, { replayStagedLayout });
}

/**
 * The same for staged titles: `before` runs right before each one is written, with its number (from 1).
 */
export function duringTitleRecovery(store: IGraphStore, before: (n: number) => unknown): void {
  const self = store as unknown as { replayStagedTitle(...args: unknown[]): Promise<void> };
  const replay = self.replayStagedTitle.bind(store);
  let titles = 0;
  Object.assign(store, { replayStagedTitle: async (...args: unknown[]) => (await before(++titles), replay(...args)) });
}

/** The store's writes from now on wait until the returned function is called: they land late. */
export function holdWrites(store: IGraphStore): () => void {
  const { backend } = store as unknown as { backend: StorageBackend };
  const run = backend.run.bind(backend);
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  Object.assign(backend, { run: async (attempt: Parameters<typeof run>[0]) => (await released, run(attempt)) });
  return release;
}

/** The store's clock stands still, as it does for two windows within one millisecond. */
export function stopClock(store: IGraphStore, at: number): void {
  Object.assign(store, { clock: () => at });
}

/** The window goes away between a write landing and its staged copy being removed, from now on. */
export function keepStagedCopies(store: IGraphStore): void {
  const { stagedLayout, staged } = store as unknown as { stagedLayout: object; staged: object };
  Object.assign(stagedLayout, { settlePlacements: () => {}, settleSetting: () => {} });
  Object.assign(staged, { settleTitle: () => {} });
}

/** A store that can put any entity in place (GraphStore.upsertEntity), which the app's IGraphStore can't. */
export type SeedableStore = IGraphStore & Pick<GraphStore, 'upsertEntity'>;

export async function addEntity(
  store: SeedableStore,
  text: string,
  extra: Partial<Entity> & { kind?: EntityKind } = {},
): Promise<string> {
  const id = extra.id ?? newId();
  await store.upsertEntity({
    id,
    kind: extra.kind ?? 'note',
    content: textDoc(text),
    props: {},
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  });
  return id;
}

/** Body of a block containing the given chips: "see [[chip]] [[chip]] ...". */
export function bodyWithChips(...chips: Array<[relationId: string, targetId: string]>): string {
  return textDoc([textNode('see '), ...chips.map(([rel, target]) => chipNode(rel, target))]);
}

/** Simulates the editor flow of typing [[Target]] inside `sourceId`. */
export async function typeLink(store: IGraphStore, sourceId: string, targetId: string) {
  const rel = await store.createBinaryLink(sourceId, targetId);
  await store.saveContent(sourceId, bodyWithChips([rel.id, targetId]));
  return rel;
}

const HUGE_LINE = 'x'.repeat(50_000);

/**
 * Stored rows from before names were cut (link names 2): 150 untitled notes, each starting with a
 * link to the next one, all named after the last one's huge first line. The last comes last in id
 * order, so deriving them in that order would take 150 rounds.
 */
export function hugeNameRows(): Array<Record<string, unknown>> {
  return Array.from({ length: 150 }, (_, i) => {
    const last = i === 149;
    const target = `n${String(i + 1).padStart(3, '0')}`;
    return {
      id: `n${String(i).padStart(3, '0')}`, kind: 'note', parentId: null, props: {}, linkOrigin: null, createdAt: 1, updatedAt: 7,
      deletedAt: null, deleteCause: null, hostId: null,
      content: last ? textDoc(HUGE_LINE) : textDoc([chipNode(`r${i}`, target), textNode(` end${i}`)]),
      plainText: last ? HUGE_LINE : `${HUGE_LINE} stale`,
      linkTargets: last ? [] : [target],
    };
  });
}

/** Opens the database holding hugeNameRows() twice: the first init cuts the names read through chips. */
export async function expectHugeNamesCut(open: () => IGraphStore & { close(): void }): Promise<void> {
  for (let start = 0; start < 2; start++) {
    const store = open();
    await store.init();
    const notes = (await store.listEntities()).sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(notes).toHaveLength(150);
    notes.slice(0, -1).forEach((note, i) => expect(note.plainText).toBe(`${'x'.repeat(300)} end${i}`));
    expect(notes[149].plainText).toBe(HUGE_LINE); // its own text is never cut
    expect(new Set(notes.map((note) => note.updatedAt))).toEqual(new Set([7]));
    expect(await store.listEntities({ search: 'stale' })).toEqual([]);
    expect((await store.listEntities({ search: 'end42' })).map((note) => note.id)).toEqual(['n042']);
    store.close();
  }
}
