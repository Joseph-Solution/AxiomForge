// Stage 1 store: the shared graph rules (GraphStore) over the Rust SQLite crate in src-tauri/store.
// Rust owns the schema, queries and transactions; this file only speaks its JSON protocol through a
// transport: Tauri IPC in the app, bun:ffi in tests (decision #48, docs/architecture/store-api.md).

import type { Entity, EntityKind, Folder, RelationRole, View, ViewPlacement } from '../core/types';
import type { EntityFolderQuery } from './interface';
import type {
  Attempt,
  BackendReader,
  BoardQuery,
  BoardRows,
  EntityFolder,
  EntityQuery,
  EntityRow,
  GraphRows,
  ListQuery,
  NameLinks,
  NameLinksQuery,
  RelationQuery,
  RelationRows,
  RoleQuery,
  StorageBackend,
  SummaryQuery,
  SummaryRow,
  WriteSet,
} from './backend';
import { GraphStore, type GraphStoreOptions } from './graphStore';

/**
 * What the Rust store is asked (`Request` in src-tauri/store/src/lib.rs). A query that travels as it is takes
 * its fields from the query's own type, so a new one can't be left out here; Rust refuses a field it doesn't
 * know, so one added on this side alone fails the store contract instead of being ignored.
 */
export type SqliteRequest =
  | { op: 'getEntities'; ids: readonly string[] }
  | ({ op: 'queryEntities' } & Exclude<EntityQuery, { all: true }>)
  | { op: 'queryEntities'; kind?: undefined } // all of them
  | { op: 'getExistingIds'; ids: readonly string[] }
  | ({ op: 'followNameLinks' } & NameLinksQuery)
  | { op: 'getRole'; id: string }
  | ({ op: 'queryRoles' } & RoleQuery)
  | ({ op: 'queryRelations' } & RelationQuery)
  | ({ op: 'listEntities' } & ListQuery)
  | ({ op: 'listSummaries' } & SummaryQuery)
  | { op: 'searchRanked'; terms: readonly string[]; phrase?: string; kind?: EntityKind; limit: number }
  | { op: 'listViews' }
  | { op: 'listFolders' }
  | ({ op: 'entityFolders' } & EntityFolderQuery)
  | { op: 'getPlacements'; viewId: string; entityIds: readonly string[] }
  | { op: 'queryPlacements'; viewId: string }
  | { op: 'getPlacementStamps'; viewId: string; entityIds: readonly string[] }
  | ({ op: 'queryBoard' } & BoardQuery)
  | { op: 'readAll' }
  | { op: 'getMeta'; key: string }
  | { op: 'getUiState'; key: string }
  | { op: 'setUiState'; key: string; value: string; stamp: number; ifNewer: boolean }
  | { op: 'commit'; expectedVersion: number | null; writes: WriteSet };

export type SqliteResponse =
  | { ok: true; version: number; data: unknown }
  | { ok: false; conflict: true }
  | { ok: false; error: string };

/** How requests reach the Rust store. */
export interface SqliteTransport {
  call(request: SqliteRequest): Promise<SqliteResponse>;
  close?(): void;
}

/** A commit retried this many times in a row without landing is reported as an error. */
const MAX_ATTEMPTS = 20;

class ConflictError extends Error {}

export class SqliteBackend implements StorageBackend {
  private readonly transport: SqliteTransport;

  constructor(transport: SqliteTransport) {
    this.transport = transport;
  }

  async open(): Promise<void> {
    // The Rust side opens and migrates the database before the first request.
  }

  close(): void {
    this.transport.close?.();
  }

  async getUiState(key: string): Promise<string | null> {
    return (await this.uiCall({ op: 'getUiState', key })) as string | null;
  }

  /** Leaves the data version as it is, so no graph write in flight has to start over. */
  async setUiState(key: string, value: string, stamp: number, { ifNewer } = { ifNewer: false }): Promise<void> {
    await this.uiCall({ op: 'setUiState', key, value, stamp, ifNewer });
  }

  private async uiCall(request: SqliteRequest): Promise<unknown> {
    const reply = await this.transport.call(request);
    if (!reply.ok) throw new Error(`SQLite store: ${'error' in reply ? reply.error : 'unexpected conflict'}`);
    return reply.data;
  }

  /**
   * Optimistic concurrency (decision #48): every read reports the database version it saw. Reads
   * that saw different versions were not one snapshot, and a commit whose version is no longer
   * current is refused; either way the attempt is recomputed from fresh reads.
   */
  async run<T>(attempt: (reader: BackendReader) => Promise<Attempt<T>>): Promise<T> {
    for (let tries = 1; ; tries++) {
      const snapshot = new SnapshotReader(this.transport);
      try {
        const { result, writes } = await attempt(snapshot);
        if (!writes) return result;
        const reply = await this.transport.call({ op: 'commit', expectedVersion: snapshot.version, writes });
        if (reply.ok) return result;
        if (!('conflict' in reply)) throw new Error(`SQLite store: ${reply.error}`);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
      }
      if (tries >= MAX_ATTEMPTS) throw new Error(`SQLite store: gave up after ${tries} conflicting attempts`);
    }
  }
}

/** Reads for one attempt; throws ConflictError once two reads saw different versions. */
class SnapshotReader implements BackendReader {
  private readonly transport: SqliteTransport;
  /** The version every read so far saw; null before the first read. */
  version: number | null = null;

  constructor(transport: SqliteTransport) {
    this.transport = transport;
  }

  private async read<T>(request: SqliteRequest): Promise<T> {
    const reply = await this.transport.call(request);
    if (!reply.ok) throw new Error(`SQLite store: ${'error' in reply ? reply.error : 'unexpected conflict'}`);
    if (this.version === null) this.version = reply.version;
    else if (this.version !== reply.version) throw new ConflictError('snapshot changed during the call');
    return reply.data as T;
  }

  getEntities(ids: readonly string[]): Promise<Array<EntityRow | null>> {
    return ids.length === 0 ? Promise.resolve([]) : this.read({ op: 'getEntities', ids });
  }

  queryEntities(query: EntityQuery): Promise<EntityRow[]> {
    return this.read('all' in query ? { op: 'queryEntities' } : { op: 'queryEntities', ...query });
  }

  getExistingIds(ids: readonly string[]): Promise<string[]> {
    return ids.length === 0 ? Promise.resolve([]) : this.read({ op: 'getExistingIds', ids });
  }

  followNameLinks(query: NameLinksQuery): Promise<NameLinks[]> {
    return this.read({ op: 'followNameLinks', ...query });
  }

  listEntities(query: ListQuery): Promise<Entity[]> {
    return this.read({ op: 'listEntities', ...query });
  }

  listSummaries(query: SummaryQuery): Promise<SummaryRow[]> {
    return this.read({ op: 'listSummaries', ...query });
  }

  getRole(id: string): Promise<RelationRole | null> {
    return this.read({ op: 'getRole', id });
  }

  queryRoles(query: RoleQuery): Promise<RelationRole[]> {
    return this.read({ op: 'queryRoles', ...query });
  }

  queryRelations(query: RelationQuery): Promise<RelationRows> {
    return this.read({ op: 'queryRelations', ...query });
  }

  queryBoard(query: BoardQuery): Promise<BoardRows> {
    return this.read({ op: 'queryBoard', ...query });
  }

  listViews(): Promise<View[]> {
    return this.read({ op: 'listViews' });
  }

  listFolders(): Promise<Folder[]> {
    return this.read({ op: 'listFolders' });
  }

  entityFolders(query: EntityFolderQuery): Promise<EntityFolder[]> {
    const asked = 'ids' in query ? query.ids : query.folderIds;
    return asked.length === 0 ? Promise.resolve([]) : this.read({ op: 'entityFolders', ...query });
  }

  getPlacements(viewId: string, entityIds: readonly string[]): Promise<Array<ViewPlacement | null>> {
    return entityIds.length === 0 ? Promise.resolve([]) : this.read({ op: 'getPlacements', viewId, entityIds });
  }

  queryPlacements(viewId: string): Promise<ViewPlacement[]> {
    return this.read({ op: 'queryPlacements', viewId });
  }

  getPlacementStamps(viewId: string, entityIds: readonly string[]): Promise<number[]> {
    return entityIds.length === 0 ? Promise.resolve([]) : this.read({ op: 'getPlacementStamps', viewId, entityIds });
  }

  readAll(): Promise<GraphRows> {
    return this.read({ op: 'readAll' });
  }

  getMeta(key: string): Promise<number | null> {
    return this.read({ op: 'getMeta', key });
  }
}

/** The Stage 1 store: the shared graph rules over the Rust SQLite crate. */
export class TauriSqliteStore extends GraphStore {
  constructor(transport: SqliteTransport, options: GraphStoreOptions = {}) {
    super(new SqliteBackend(transport), { stagingKey: 'axiomforge:staged:sqlite', ...options });
  }
}
