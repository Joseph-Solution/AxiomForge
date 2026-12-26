// One open browser tab at a time (docs/architecture/desktop-shell.md#one-browser-tab, decision #136).
// The tab holds a Web Lock named after the database. The lock can reach the next tab before the text
// the closing tab staged does, so that tab also leaves a mark after its last write, and whoever
// waited opens the store only once it sees the mark.

import { newId } from '../core/id';
import type { SyncKeyValue } from './staging';

/** How long a tab that waited looks for the mark before opening anyway: a crash leaves none. */
export const MARK_LIMIT_MS = 2000;
const MARK_POLL_MS = 25;

type Locks = Pick<LockManager, 'request'>;

/**
 * The browser's locks; undefined where there is no limit: the desktop app (single-instance), a browser
 * without Web Locks, and a second tab the e2e tests open with the flag set (openSecondTab).
 */
export function browserTabLocks(
  desktop: boolean,
  page: { navigator?: { locks?: Locks }; __AXIOMFORGE_UNGUARDED__?: boolean } = globalThis,
): Locks | undefined {
  return desktop || page.__AXIOMFORGE_UNGUARDED__ ? undefined : page.navigator?.locks;
}

export type TabLock = ReturnType<typeof createTabLock>;

export function createTabLock({
  name,
  locks,
  storage,
  markLimitMs = MARK_LIMIT_MS,
}: {
  /** Of the lock, and the start of the marks' keys. */
  name: string;
  locks: Locks | undefined;
  storage: SyncKeyValue | null;
  markLimitMs?: number;
}) {
  const [openKey, closedKey] = [`${name}:open`, `${name}:closed`];
  /** This tab's mark, while it may write it. */
  let id: string | null = null;
  let release: (() => void) | null = null;

  /** True once the lock is held; false if `ifAvailable` and another tab has it. */
  const request = (from: Locks, options: LockOptions) =>
    new Promise<boolean>((resolve, reject) => {
      from
        .request(name, options, (lock) => {
          resolve(lock !== null);
          return lock ? new Promise<void>((done) => (release = done)) : undefined;
        })
        .catch(reject);
    });

  return {
    /** Resolves once this tab may open the app. `onWait`: another tab has it, and this one queues. */
    async claim(onWait: () => void): Promise<void> {
      if (!locks) return;
      let free: boolean;
      try {
        free = await request(locks, { ifAvailable: true });
      } catch (error) {
        console.warn('[AxiomForge] no one-tab limit: the browser refused the lock', error);
        return;
      }
      // Another tab has it: a failure before this one does rejects, so the app never opens without the
      // lock. Once it is held, nothing about the marks may keep the app from opening.
      if (!free) {
        onWait();
        await request(locks, {});
        const until = Date.now() + markLimitMs;
        while (storage && Date.now() < until) {
          try {
            const closed = storage.getItem(closedKey);
            if (closed !== null && closed === storage.getItem(openKey)) break;
          } catch {
            // Unreadable marks count as missing.
          }
          await new Promise((resolve) => setTimeout(resolve, MARK_POLL_MS));
        }
      }
      const mark = newId();
      try {
        storage?.setItem(openKey, mark);
        id = mark;
      } catch (error) {
        // Full. The last tab's pair must not match any more, and removing needs no room.
        try {
          storage?.removeItem(closedKey);
        } catch {
          // A storage that refuses every call: nothing gets staged in it either.
        }
        console.warn('[AxiomForge] could not mark this tab open', error);
      }
    },

    /**
     * The page is going and has staged all it will: says so with the mark. `cached`: it goes into the
     * Back cache and lives on, so the lock is given up here; true if it was.
     */
    leave(cached: boolean): boolean {
      try {
        if (id !== null) storage?.setItem(closedKey, id);
      } catch {
        // A full storage: the next tab waits the limit out.
      }
      if (!cached || !release) return false;
      release();
      release = null;
      return true;
    },
  };
}

/**
 * The last of the page-exit listeners (guardUnsavedEdits adds it after those that stage), so the mark
 * follows everything they wrote. A browser fires `visibilitychange` after `pagehide`, and the staging
 * listeners write again there: so does this one. A page that gave the lock up for the Back cache calls
 * `stopWriting`, which removes them all, and reloads if it comes back. The browser does keep a page
 * that holds a lock there, and a tab already waiting stays blocked, so the lock can't be kept.
 * Returns a function that removes the listeners.
 */
export function markTabOnPageExit(tab: TabLock, target: Window = window, stopWriting: () => void = () => {}): () => void {
  let gone = false;
  const onPageHide = (event: PageTransitionEvent) => {
    gone = true;
    if (!tab.leave(event.persisted)) return;
    stopWriting();
    target.addEventListener('pageshow', () => target.location.reload(), { once: true });
  };
  const onVisibility = () => gone && target.document.visibilityState === 'hidden' && tab.leave(false);
  target.addEventListener('pagehide', onPageHide);
  target.document.addEventListener('visibilitychange', onVisibility);
  return () => {
    target.removeEventListener('pagehide', onPageHide);
    target.document.removeEventListener('visibilitychange', onVisibility);
  };
}
