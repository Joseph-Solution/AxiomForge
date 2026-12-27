// What the store stages of the whiteboard's layout and the view settings (src/store/staging.ts,
// decision #100): what is kept while a call is under way, and that it never stands in a write's way.
// What the next start does with it is in the store contract.

import { describe, expect, spyOn, test } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import type { ViewPlacement } from '../src/core/types';
import { IndexedDbStore } from '../src/store/indexedDbStore';
import { memoryKeyValue, StagedLayout, type SyncKeyValue } from '../src/store/staging';
import { addEntity, duringLayoutRecovery, stopAnswering } from './helpers';

const LAYOUT = 'axiomforge:staged:staging-test:layout';
/** This build's staged calls, which older builds don't read; theirs, and the settings, are under LAYOUT. */
const CALLS = `${LAYOUT}:calls`;

async function storeOn(staging: SyncKeyValue | null, now?: () => number) {
  const factory = new IDBFactory();
  const open = (kept = staging) => new IndexedDbStore({ dbName: 'staging-test', indexedDB: factory, IDBKeyRange, staging: kept, now });
  const store = open();
  await store.init();
  const id = await addEntity(store, 'A');
  const viewId = (await store.listViews())[0].id;
  const placement: ViewPlacement = { viewId, entityId: id, x: 7, y: 0, styleJson: '{}' };
  const to = (x: number, expect?: number) => [{ entityId: id, placement: { ...placement, x }, ...(expect === undefined ? {} : { expect: { ...placement, x: expect } }) }];
  /** Where the card is, in a store opened now (a reload), which is then closed. */
  const afterReload = async (kept?: SyncKeyValue) => {
    const next = open(kept);
    await next.init();
    const x = (await next.getPlacements(viewId))[0]?.x;
    next.close();
    return x;
  };
  return { store, open, id, viewId, writes: to(7), to, afterReload, at: async () => (await store.getPlacements(viewId))[0]?.x };
}

describe('staged layout', () => {
  test('a placement and a setting are kept from the call itself until they land, then nothing is', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, writes } = await storeOn(staging);
    const calls = [store.setPlacements(viewId, writes), store.setUiState('centerView', 'whiteboard')];
    // Nothing was awaited yet. An older build would write a call whole, so it must find none under its key.
    expect(JSON.parse(staging.getItem(CALLS)!).placements).toMatchObject([{ viewId, writes }]);
    expect(JSON.parse(staging.getItem(LAYOUT)!)).toMatchObject({ placements: [], settings: { centerView: { text: '"whiteboard"' } } });
    await Promise.all(calls);
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]);
  });

  test('an older call that lands keeps what a newer one staged, for the same card and setting', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, to, afterReload } = await storeOn(staging);
    const first = [store.setPlacements(viewId, to(1)), store.setUiState('k', 1)];
    void store.setPlacements(viewId, to(2));
    void store.setUiState('k', 2);
    // The first two are with the database already; it never answers the next ones.
    await Promise.resolve();
    await Promise.resolve();
    stopAnswering(store);
    await Promise.all(first);
    expect(JSON.parse(staging.getItem(CALLS)!).placements).toMatchObject([{ writes: to(2) }]);
    expect(JSON.parse(staging.getItem(LAYOUT)!).settings).toMatchObject({ k: { text: '2' } });
    expect(await afterReload()).toBe(2);
  });

  test('the next start leaves nothing staged: not what it wrote, nor an undo that no longer fits', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, to, afterReload } = await storeOn(staging);
    await store.setPlacements(viewId, to(5));
    stopAnswering(store);
    void store.setPlacements(viewId, to(0, 7)); // an undo of a move to 7: the card is at 5
    void store.setUiState('centerView', 'whiteboard');
    expect(await afterReload()).toBe(5);
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]); // or it would be undone once the card is at 7
  });

  test('an add that expects no card still lands after a restart', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, writes, afterReload } = await storeOn(staging);
    stopAnswering(store);
    void store.setPlacements(viewId, [{ ...writes[0], expect: null }]);
    expect(await afterReload()).toBe(7);
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]);
  });

  test('the next start doesn’t repeat a call that landed, from its own window, while it was starting', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, to, afterReload } = await storeOn(staging);
    stopAnswering(store);
    void store.setPlacements(viewId, to(9));
    let reads = 0;
    // Listed at the start; gone when its turn comes.
    const landing: SyncKeyValue = { ...staging, getItem: (key) => (key === CALLS && ++reads > 1 ? null : staging.getItem(key)) };
    expect(await afterReload(landing)).toBeUndefined(); // the card isn't on the board
    expect(reads).toBeGreaterThan(1);
  });

  test('windows are ordered by the machine’s clock, not by a store’s own time, which runs ahead', async () => {
    const staging = memoryKeyValue();
    let clock = 1000;
    const { store, open, id, viewId, to, afterReload } = await storeOn(staging, () => clock);
    for (let i = 0; i < 50; i++) await store.patchEntity(id, { title: `A${i}` }); // 50 ms ahead now
    stopAnswering(store);
    void store.setPlacements(viewId, to(1));
    clock += 10;
    const other = open();
    Object.assign(other, { replayStagedLayout: async () => {} }); // a window that was open all along
    await other.init();
    await other.setPlacements(viewId, to(2));
    other.close();
    expect(await afterReload()).toBe(2);
  });

  test('a call refused, in its own window, while the next start was listing it isn’t made, and what failed before it stays', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, to, open } = await storeOn(staging);
    await store.setPlacements(viewId, to(0));
    stopAnswering(store);
    void store.setPlacements(viewId, to(1));
    void store.setPlacements(viewId, to(2));
    const refused = JSON.parse(staging.getItem(CALLS)!).placements[1];
    const next = open();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    duringLayoutRecovery(next, (_write, n) => {
      if (n === 1) throw new Error('database is locked');
      (next as unknown as { stagedLayout: StagedLayout }).stagedLayout.dropPlacements(refused);
    });
    await next.init();
    logged.mockRestore();
    expect((await next.getPlacements(viewId))[0].x).toBe(0);
    expect(JSON.parse(staging.getItem(CALLS)!).placements).toMatchObject([{ writes: to(1) }]);
  });

  test('a move that failed is no longer staged once a newer one was saved', async () => {
    const staging = memoryKeyValue();
    const { store, viewId, to, open } = await storeOn(staging);
    stopAnswering(store);
    void store.setPlacements(viewId, to(1));
    void store.setPlacements(viewId, to(2));
    const next = open();
    const logged = spyOn(console, 'error').mockImplementation(() => {});
    duringLayoutRecovery(next, (_write, n) => {
      if (n === 1) throw new Error('database is locked');
    });
    await next.init();
    logged.mockRestore();
    expect((await next.getPlacements(viewId))[0].x).toBe(2);
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]);
  });

  test('only older calls for the same cards of the same board are settled by a call, or hold it back', () => {
    const layout = new StagedLayout(memoryKeyValue(), 'k');
    const call = (id: string, stamp: number, viewId: string, ...cards: string[]) => ({ id, stamp, viewId, writes: cards.map((entityId) => ({ entityId, placement: null })) });
    const landed = call('landed', 5, 'V', 'A', 'B');
    for (const other of [call('newer', 6, 'V', 'A'), call('board', 4, 'W', 'A'), call('card', 4, 'V', 'C')]) {
      layout.stagePlacements(other);
      expect(layout.followsAnother(landed)).toBe(false);
    }
    layout.stagePlacements(call('older', 4, 'V', 'A', 'C'));
    expect(layout.followsAnother(landed)).toBe(true);
    layout.stagePlacements(landed);
    layout.settlePlacements(landed);
    expect(layout.placements().map(({ id, writes }) => [id, ...writes.map((w) => w.entityId)])).toEqual([
      ['board', 'A'], // oldest first
      ['card', 'C'],
      ['newer', 'A'],
    ]); // 'older' went whole, its C too: half a call is never written
  });

  test('a call of no cards goes once it has landed, like any other', async () => {
    const staging = memoryKeyValue();
    const { store, viewId } = await storeOn(staging);
    await store.setPlacements(viewId, []);
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]);
  });

  test('only what is whole is read: each part of a staged move is checked', () => {
    const p = { viewId: 'V', entityId: 'A', x: 1, y: 2, width: null, height: 3, styleJson: '{}' };
    const write = { entityId: 'A', placement: p };
    const call = (changed: object = {}) => ({ id: 'call', stamp: 5, viewId: 'V', writes: [write], ...changed });
    const read = (one: unknown) => new StagedLayout({ getItem: (key) => (key === 'k' ? JSON.stringify({ version: 2, placements: [one], settings: {} }) : null), setItem() {}, removeItem() {} }, 'k').placements();
    const good = [
      call(),
      call({ writes: [] }),
      call({ writes: [{ entityId: 'A', placement: null, expect: p }, { entityId: 'B', placement: { ...p, entityId: 'B' }, expect: null }] }),
      call({ writes: [{ entityId: 'A', placement: { viewId: 'V', entityId: 'A', x: 1, y: 2, styleJson: '{}' } }] }), // sizes are optional
      call({ writes: [{ ...write, only: ['at', 'size', 'style'], adds: true }, { entityId: 'B', placement: null, only: [] }] }),
    ];
    for (const one of good) expect(read(one)).toEqual([one]);
    const placed = (changed: object) => call({ writes: [{ entityId: 'A', placement: { ...p, ...changed } }] });
    const bad = [
      7, [], call({ id: 7 }), call({ viewId: undefined, writes: [] }), call({ writes: 'all' }), call({ writes: [write, null] }),
      call({ writes: [{ placement: null }] }), call({ writes: [{ entityId: 'A' }] }), call({ writes: [{ ...write, expect: { ...p, y: null } }] }),
      placed({ viewId: 'W' }), placed({ entityId: 'B' }), placed({ x: null }), placed({ y: '2' }), placed({ width: 'wide' }), placed({ height: {} }), placed({ styleJson: null }),
    ];
    bad.push(call({ writes: [{ ...write, only: 'at' }] }), call({ writes: [{ ...write, only: ['depth'] }] }), call({ writes: [{ ...write, adds: 'yes' }] }));
    for (const one of bad) expect(read(one)).toEqual([]);
    // Its own stamp goes before the time an older build kept, and before none at all.
    expect([call({ at: 3 }), call({ stamp: undefined, at: 3 }), call({ stamp: 'x' }), call({ stamp: -1 }), call({ stamp: 2 ** 60 })].map((one) => read(one)[0].stamp)).toEqual([5, 3, 1, 1, 1]);
  });

  test('a call that names one card twice is not read', () => {
    const storage = memoryKeyValue();
    const layout = new StagedLayout(storage, 'k');
    const write = { entityId: 'A', placement: null };
    layout.stagePlacements({ id: 'twice', stamp: 5, viewId: 'V', writes: [write, write] });
    expect(layout.placements()).toEqual([]);
  });

  test('settling never removes what a newer build wrote under the same key', () => {
    const storage = memoryKeyValue();
    const newer = JSON.stringify({ version: 99, placements: [], settings: {} });
    storage.setItem('k', newer);
    new StagedLayout(storage, 'k').settleSetting('s', { stamp: 5, text: '1' });
    expect(storage.getItem('k')).toBe(newer);
  });

  test('what is staged says in which form it is', () => {
    const storage = memoryKeyValue();
    new StagedLayout(storage, 'k').stageSetting('s', { stamp: 5, text: '1' });
    expect(JSON.parse(storage.getItem('k')!)).toEqual({ version: 2, placements: [], settings: { s: { stamp: 5, text: '1' } } });
  });

  test('what landed is as new as an edit only by an order this window can know', () => {
    const storage = memoryKeyValue();
    const layout = new StagedLayout(storage, 'k');
    expect([layout.isAsNew(90, 80, 100), layout.isAsNew(80, 80, 100), layout.isAsNew(70, 80, 100)]).toEqual([true, true, false]); // by the clock
    expect(layout.isAsNew(90, 80, 85)).toBe(false); // beyond the clock and every stamp: a lost order
    new StagedLayout(storage, 'other').nextStamp(95); // another window's
    expect(layout.isAsNew(90, 80, 85)).toBe(true);
  });

  test('stamps go up whatever the clock does, across windows and reloads, with storage or without', () => {
    const storage = memoryKeyValue();
    const [one, two] = [new StagedLayout(storage, 'k'), new StagedLayout(storage, 'k')];
    expect([one.nextStamp(1000.9), two.nextStamp(1000), one.nextStamp(1000), two.nextStamp(500), one.nextStamp(2000)]).toEqual([1000, 1001, 1002, 1003, 2000]);
    expect(new StagedLayout(storage, 'other').nextStamp(1)).toBe(2001);
    const broken: SyncKeyValue = { getItem: () => 'not a number', setItem: () => { throw new Error('QuotaExceededError'); }, removeItem: () => {} };
    const unreadable: SyncKeyValue = { ...broken, getItem: () => { throw new Error('SecurityError'); } };
    for (const none of [null, broken, unreadable]) {
      const layout = new StagedLayout(none, 'k');
      expect([layout.nextStamp(10), layout.nextStamp(10), layout.nextStamp(3)]).toEqual([10, 11, 12]);
    }
  });

  test('with the stamps lost and the clock behind what landed, changes still land', async () => {
    let clock = 1_000_000;
    const { store, open, viewId, to } = await storeOn(memoryKeyValue(), () => clock);
    await store.setPlacements(viewId, to(1));
    await store.setUiState('centerView', 'whiteboard');
    clock = 1000;
    const next = open(memoryKeyValue());
    await next.init();
    await next.setPlacements(viewId, to(2));
    await next.setUiState('centerView', 'editor');
    expect((await next.getPlacements(viewId))[0].x).toBe(2);
    expect(await next.getUiState('centerView')).toBe('editor');
  });

  test('a setting the database refused stays for the next start', async () => {
    const staging = memoryKeyValue();
    const { store } = await storeOn(staging);
    const { backend } = store as unknown as { backend: { setUiState(): Promise<void> } };
    const refuse = spyOn(backend, 'setUiState').mockRejectedValue(new Error('disk full'));
    await expect(store.setUiState('centerView', 'whiteboard')).rejects.toThrow('disk full');
    expect(staging.getItem(LAYOUT)).toContain('whiteboard');
    refuse.mockRestore();
    await store.setUiState('centerView', 'editor');
    expect([staging.getItem(LAYOUT), staging.getItem(CALLS)]).toEqual([null, null]);
  });

  test('without storage, with a full one or with an unreadable one, the writes go ahead', async () => {
    const full: SyncKeyValue = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {},
    };
    const broken = memoryKeyValue();
    broken.setItem(LAYOUT, '{"placements": 3, "settings"');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const staging of [null, full, broken]) {
        const { store, viewId, writes, at } = await storeOn(staging);
        await store.setPlacements(viewId, writes);
        await store.setUiState('centerView', 'whiteboard');
        expect(await at()).toBe(7);
        expect(await store.getUiState('centerView')).toBe('whiteboard');
      }
    } finally {
      warn.mockRestore();
    }
  });
});
