// One open browser tab at a time (decision #136): who gets to open, and when.
import { describe, expect, test } from 'bun:test';
import { guardUnsavedEdits } from '../src/app/unsavedGuard';
import { SaveScheduler } from '../src/editor/saveScheduler';
import { memoryKeyValue } from '../src/store/staging';
import { browserTabLocks, createTabLock, markTabOnPageExit } from '../src/store/tabLock';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One exclusive Web Lock, shared by the tabs of a test. `die` frees it without a word, as a crash does. */
function fakeLocks() {
  let die: (() => void) | null = null;
  const queue: Array<() => void> = [];
  const request = (_name: string, options: LockOptions, run: (lock: Lock | null) => unknown) =>
    new Promise<void>((resolve) => {
      const grant = () => {
        const free = () => {
          if (die !== free) return;
          die = null;
          queue.shift()?.();
          resolve();
        };
        die = free;
        void Promise.resolve(run({} as Lock)).then(free);
      };
      if (!die) grant();
      else if (options.ifAvailable) void Promise.resolve(run(null)).then(() => resolve());
      else queue.push(grant);
    });
  return { locks: { request } as unknown as Pick<LockManager, 'request'>, die: () => die?.() };
}

/** Tabs of one browser: one lock and one localStorage, whose calls are listed. */
function browser(markLimitMs = 5_000) {
  const { locks, die } = fakeLocks();
  const inner = memoryKeyValue();
  const calls: string[] = [];
  let full = false;
  const storage = {
    getItem: (key: string) => (calls.push(`get ${key}`), inner.getItem(key)),
    setItem: (key: string, value: string) => {
      if (full) throw new Error('QuotaExceededError');
      calls.push(`set ${key}`);
      inner.setItem(key, value);
    },
    removeItem: inner.removeItem,
  };
  const tab = () => {
    const lock = createTabLock({ name: 'db', locks, storage, markLimitMs });
    const state = { lock, waited: false, open: false };
    const claimed = lock.claim(() => (state.waited = true)).then(() => (state.open = true));
    return Object.assign(state, { claimed });
  };
  return { tab, die, calls, storage, fill: (on: boolean) => void (full = on) };
}

/** A page for the exit listeners; `reload` hears if anything reloads it. */
function fakePage(reload: () => void = () => {}) {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const page = Object.assign(new EventTarget(), { document, location: { reload } }) as unknown as Window;
  return { page, document };
}

const pageEvent = (type: string, persisted: boolean) => Object.assign(new Event(type), { persisted });

describe('one open tab', () => {
  test('the first tab opens at once, without waiting for a mark a crash left unmatched', async () => {
    const { tab, storage } = browser();
    storage.setItem('db:open', 'crashed');
    const first = tab();
    await sleep(10);
    expect(first).toMatchObject({ open: true, waited: false });
  });

  test('a second tab waits, reading and writing nothing, and opens when the first is gone', async () => {
    const { tab, calls } = browser();
    const first = tab();
    await first.claimed;
    calls.length = 0;
    const second = tab();
    await sleep(60);
    expect(second).toMatchObject({ open: false, waited: true });
    expect(calls).toEqual([]);
    first.lock.leave(true);
    await second.claimed;
  });

  test('of two tabs waiting, one opens', async () => {
    const { tab } = browser();
    const [first, second, third] = [tab(), tab(), tab()];
    await first.claimed;
    first.lock.leave(true);
    await second.claimed;
    await sleep(60);
    expect(third.open).toBe(false);
  });

  test('a tab that only hid or staged keeps the lock', async () => {
    const { tab } = browser();
    const first = tab();
    await first.claimed;
    const second = tab();
    first.lock.leave(false);
    await sleep(60);
    expect(second.open).toBe(false);
  });

  test('the mark arrives after the lock: nothing opens before it', async () => {
    const { tab, die, storage } = browser();
    await tab().claimed;
    const second = tab();
    const mark = storage.getItem('db:open')!;
    die();
    await sleep(150);
    expect(second.open).toBe(false);
    storage.setItem('db:closed', mark);
    await second.claimed;
  });

  test('the mark never comes, as after a crash: the tab opens after the limit', async () => {
    const { tab, die } = browser(200);
    await tab().claimed;
    const second = tab();
    die();
    await sleep(80);
    expect(second.open).toBe(false);
    await second.claimed;
  });

  test('a tab with no room for its open mark leaves no old pair for the next one to match', async () => {
    const { tab, die, storage, fill } = browser(200);
    storage.setItem('db:open', 'last time');
    storage.setItem('db:closed', 'last time');
    fill(true);
    const first = tab();
    await first.claimed;
    fill(false); // the start has saved a large staged edit and dropped it
    const second = tab();
    first.lock.leave(false);
    die();
    await sleep(80);
    expect(second.open).toBe(false);
    await second.claimed;
  });

  test('missing marks prove nothing: the tab that waited waits the limit', async () => {
    const { tab, die, storage } = browser(200);
    await tab().claimed;
    storage.removeItem('db:open');
    storage.removeItem('db:closed');
    const second = tab();
    die();
    await sleep(80);
    expect(second.open).toBe(false);
    await second.claimed;
  });

  test('once another tab has the lock, nothing that fails after that opens the app', async () => {
    const { locks } = fakeLocks();
    await createTabLock({ name: 'db', locks, storage: memoryKeyValue() }).claim(() => {});
    const refusesToQueue = {
      request: (name: string, options: LockOptions, run: () => unknown) =>
        options.ifAvailable ? locks.request(name, options, run) : Promise.reject(new Error('aborted')),
    } as unknown as Pick<LockManager, 'request'>;
    const noScreen = () => {
      throw new Error('no screen');
    };
    for (const [from, onWait] of [[refusesToQueue, () => {}], [locks, noScreen]] as const) {
      const claim = createTabLock({ name: 'db', locks: from, storage: memoryKeyValue() }).claim(onWait);
      await expect(claim).rejects.toThrow();
    }
  });

  const refuse = (): never => {
    throw new Error('SecurityError');
  };

  test('the only tab opens when every storage call throws', async () => {
    const storage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    const lock = createTabLock({ name: 'db', locks: fakeLocks().locks, storage });
    await expect(lock.claim(() => {})).resolves.toBeUndefined();
  });

  test('a tab that waited opens after the limit when reading the marks throws', async () => {
    const { locks, die } = fakeLocks();
    const storage = memoryKeyValue();
    await createTabLock({ name: 'db', locks, storage }).claim(() => {});
    let open = false;
    const waiting = createTabLock({ name: 'db', locks, storage: { ...storage, getItem: refuse }, markLimitMs: 200 });
    const claimed = waiting.claim(() => {}).then(() => (open = true));
    die();
    await sleep(80);
    expect(open).toBe(false);
    await claimed;
  });

  test('a page put in the Back cache gives the lock up, writes nothing after that, and reloads on return', async () => {
    const { tab, calls, storage } = browser();
    const first = tab();
    await first.claimed;
    const second = tab();
    let reloads = 0;
    const { page, document } = fakePage(() => {
      reloads++;
      page.dispatchEvent(new Event('beforeunload'));
      page.dispatchEvent(pageEvent('pagehide', false));
    });
    const stop = guardUnsavedEdits(() => {}, page, first.lock);
    let landed = () => {};
    const scheduler = new SaveScheduler({
      snapshot: () => 'older',
      task: () => new Promise<void>((resolve) => (landed = resolve)),
      stage: (value) => storage.setItem('staged', value),
    });
    scheduler.schedule();
    try {
      page.dispatchEvent(pageEvent('pagehide', true));
      await second.claimed;
      storage.setItem('staged', 'newer, from the tab that took over');
      calls.length = 0;
      document.visibilityState = 'hidden'; // a browser says so after pagehide
      document.dispatchEvent(new Event('visibilitychange'));
      page.dispatchEvent(pageEvent('pageshow', true));
      expect({ reloads, calls }).toEqual({ reloads: 1, calls: [] });
    } finally {
      stop();
      const saved = scheduler.flush();
      await sleep(0);
      landed();
      await saved;
    }
  });

  test('switching to another tab and back writes no closed mark and keeps the lock', async () => {
    const { tab, calls } = browser();
    const first = tab();
    await first.claimed;
    const second = tab();
    const { page, document } = fakePage();
    const stop = markTabOnPageExit(first.lock, page);
    calls.length = 0;
    for (const state of ['hidden', 'visible']) {
      document.visibilityState = state;
      document.dispatchEvent(new Event('visibilitychange'));
    }
    await sleep(60);
    expect({ calls, open: second.open }).toEqual({ calls: [], open: false });
    stop();
  });

  test('no limit without Web Locks, when they refuse, in the desktop app, or past the guard in e2e', async () => {
    const refusing = { request: () => Promise.reject(new Error('refused')) };
    for (const locks of [undefined, refusing]) {
      const storage = memoryKeyValue();
      const lock = createTabLock({ name: 'db', locks, storage });
      await lock.claim(() => {
        throw new Error('waited');
      });
      lock.leave(true);
      expect([storage.getItem('db:open'), storage.getItem('db:closed')]).toEqual([null, null]);
    }
    const locks = fakeLocks().locks;
    expect(browserTabLocks(false, { navigator: { locks } })).toBe(locks);
    expect(browserTabLocks(true, { navigator: { locks } })).toBeUndefined();
    expect(browserTabLocks(false, { navigator: { locks }, __AXIOMFORGE_UNGUARDED__: true })).toBeUndefined();
    expect(browserTabLocks(false, { navigator: {} })).toBeUndefined();
  });

  test('the closing tab writes the mark after everything the exit guards stage', async () => {
    const { tab, calls, storage } = browser();
    const first = tab();
    await first.claimed;
    const { page, document } = fakePage();
    const stop = guardUnsavedEdits(() => {}, page, first.lock);
    let landed = () => {};
    const scheduler = new SaveScheduler({
      snapshot: () => 'typed',
      task: () => new Promise<void>((resolve) => (landed = resolve)),
      stage: (value) => storage.setItem('staged', value),
    });
    scheduler.schedule();
    try {
      calls.length = 0;
      page.dispatchEvent(new Event('pagehide'));
      expect([calls[0], calls.at(-1)]).toEqual(['set staged', 'set db:closed']);
      document.visibilityState = 'hidden'; // a browser says so after pagehide
      calls.length = 0;
      document.dispatchEvent(new Event('visibilitychange'));
      expect([calls[0], calls.at(-1)]).toEqual(['set staged', 'set db:closed']);
    } finally {
      stop();
      const saved = scheduler.flush();
      await sleep(0);
      landed();
      await saved;
    }
  });
});
