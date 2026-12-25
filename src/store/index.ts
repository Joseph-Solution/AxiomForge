import { isTauri } from '@tauri-apps/api/core';
import { IndexedDbStore } from './indexedDbStore';
import type { IGraphStore } from './interface';
import { TauriSqliteStore } from './tauriSqliteStore';
import { tauriTransport } from './tauriTransport';

/**
 * App-wide store. UI code depends on IGraphStore only. In the desktop app (Tauri) the data lives in
 * SQLite; in a plain browser (the dev server) it stays in IndexedDB.
 */
export const graphStore: IGraphStore = isTauri() ? new TauriSqliteStore(tauriTransport()) : new IndexedDbStore();

export type * from './interface';
