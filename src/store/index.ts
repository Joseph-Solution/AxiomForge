import { isTauri } from '@tauri-apps/api/core';
import { DEFAULT_DB_NAME, IndexedDbStore } from './indexedDbStore';
import type { IGraphStore } from './interface';
import { defaultStagingStorage } from './staging';
import { browserTabLocks, createTabLock } from './tabLock';
import { TauriSqliteStore } from './tauriSqliteStore';
import { tauriTransport } from './tauriTransport';

/**
 * App-wide store. UI code depends on IGraphStore only. In the desktop app (Tauri) the data lives in
 * SQLite; in a plain browser (the dev server) it stays in IndexedDB.
 */
export const graphStore: IGraphStore = isTauri() ? new TauriSqliteStore(tauriTransport()) : new IndexedDbStore();

/** One open browser tab per database. main.tsx claims it before the app, and so the store, starts. */
export const tabLock = createTabLock({
  name: `axiomforge:tab:${DEFAULT_DB_NAME}`,
  locks: browserTabLocks(isTauri()),
  storage: defaultStagingStorage(),
});
export { markTabOnPageExit, type TabLock } from './tabLock';

export type * from './interface';
