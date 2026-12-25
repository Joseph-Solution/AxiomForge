import { afterEach, describe, expect, test } from 'bun:test';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { IndexedDbStore } from '../src/store/indexedDbStore';
import { blockNode, textDoc } from '../src/core/tiptap';
import { contentVersion } from '../src/core/version';
import { defaultStagingStorage, memoryKeyValue, StagingUnavailableError } from '../src/store/staging';
import { addEntity, stopClock } from './helpers';

describe('staged-edit storage', () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  afterEach(() => {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  test('without reachable localStorage there is no staging storage (never a memory fallback)', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError: storage is disabled');
      },
    });
    expect(defaultStagingStorage()).toBeNull();
  });

  test('stageEdit throws when there is no durable storage, and the store still works', async () => {
    const store = new IndexedDbStore({ dbName: 'staging-test', indexedDB: new IDBFactory(), IDBKeyRange, staging: null });
    await store.init();
    expect(() => store.stageEdit({ entityId: 'a', content: '{}' })).toThrow(StagingUnavailableError);
    store.close();
  });

  test('nothing stays staged once a title has landed: by the save that was under way, or by the next start', async () => {
    const KEY = 'axiomforge:staged:staging-test';
    const staging = memoryKeyValue();
    const factory = new IDBFactory();
    const open = () => new IndexedDbStore({ dbName: 'staging-test', indexedDB: factory, IDBKeyRange, staging });
    const store = open();
    await store.init();
    const id = await addEntity(store, 'A');
    const titleStamp = store.editStamp();
    const save = store.patchEntity(id, { title: 'Typed' }, { titleStamp });
    store.stageEdit({ entityId: id, title: 'Typed', titleStamp });
    expect(staging.getItem(KEY)).toContain('Typed');
    await save;
    expect(staging.getItem(KEY)).toBeNull();

    store.stageEdit({ entityId: id, title: 'Typed on' });
    store.close();
    const next = open();
    await next.init();
    expect((await next.getEntity(id))!.title).toBe('Typed on');
    expect(staging.getItem(KEY)).toBeNull();
    next.close();
  });

  test('with the clock set back, a later save or block move still replaces a staged body without versions', async () => {
    for (const how of ['save', 'move'] as const) {
      const staging = memoryKeyValue();
      const factory = new IDBFactory();
      const open = () => new IndexedDbStore({ dbName: 'staging-test', indexedDB: factory, IDBKeyRange, staging });
      const store = open();
      await store.init();
      const [a, b] = [await addEntity(store, 'A'), await addEntity(store, 'B')];
      stopClock(store, 9e12);
      store.stageEdit({ entityId: a, content: textDoc('staged') });
      stopClock(store, 5_000);
      const later = textDoc('later');
      if (how === 'save') await store.saveContent(a, later);
      else {
        const baseVersions = [contentVersion((await store.getEntity(a))!.content)];
        await store.moveBlocks({ fromId: a, toId: b, blocks: [blockNode('paragraph', 'm1', ['moved'])], fromContent: later, baseVersions });
      }
      store.close();
      const next = open();
      await next.init();
      expect((await next.getEntity(a))!.content).toBe(later);
      next.close();
    }
  });
});
