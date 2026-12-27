// Stage 0 storage backend: IndexedDB through Dexie. Only stores rows; the graph rules are the shared
// GraphStore (decision #48). Schema and migrations: docs/architecture/data-model.md (IndexedDB mirror).

import Dexie, { type Table, type Transaction } from 'dexie';
import { hasBareLinkSlots, isBareLinkCandidate } from '../core/bareLink';
import { extractChips } from '../core/tiptap';
import { ROLE_SOURCE, type EntityKind, type Folder, type RelationRole, type View, type ViewPlacement } from '../core/types';
import {
  filterListed,
  holdsTerms,
  inDates,
  newestFirst,
  toBoardEntityRow,
  toSummaryRow,
  type Attempt,
  type BackendReader,
  type EntityRow,
  type NameLinks,
  type PlacementStamp,
  type StorageBackend,
  type SummaryRow,
  type WriteSet,
} from './backend';
import { GraphStore, toEntity } from './graphStore';
import type { SyncKeyValue } from './staging';

export const DEFAULT_DB_NAME = 'axiomforge';

/** An entity's light row. Deleted ones are kept too, marked: one is never shown, or missed by a restore. */
type StoredSummary = SummaryRow & { deleted: boolean; inline: boolean };

const toStoredSummary = (row: EntityRow): StoredSummary => ({ ...toSummaryRow(row), deleted: row.deletedAt != null, inline: isInline(row) });
const isInline = (row: EntityRow) => row.linkOrigin === 'inline';

/** Every light row again, from the entities. */
async function fillSummaries(tx: Transaction): Promise<void> {
  const rows: StoredSummary[] = [];
  await tx.table('entities').each((row: EntityRow) => rows.push(toStoredSummary(row)));
  await tx.table('summaries').bulkPut(rows);
}

class AxiomForgeDb extends Dexie {
  entities!: Table<EntityRow, string>;
  summaries!: Table<StoredSummary, string>;
  roles!: Table<RelationRole, string>;
  views!: Table<View, string>;
  placements!: Table<ViewPlacement, [string, string]>;
  meta!: Table<{ key: string; value: number }, string>;
  placementStamps!: Table<PlacementStamp, [string, string]>;
  uiState!: Table<{ key: string; value: string; stamp?: number }, string>;
  folders!: Table<Folder, string>;

  constructor(name: string, deps?: { indexedDB: IDBFactory; IDBKeyRange: typeof IDBKeyRange }) {
    super(name, deps);
    const tables = {
      entities: 'id, kind, updatedAt, parentId',
      roles: 'id, relationId, targetId, [relationId+targetId]',
      views: 'id, viewType',
      placements: '[viewId+entityId], viewId, entityId',
    };
    this.version(1).stores(tables);
    // v2: cards are Notes (kind 'block' -> 'note'); role slots gain targetBlockId (null = whole entity).
    this.version(2)
      .stores(tables)
      .upgrade(async (tx) => {
        await tx.table('entities').where('kind').equals('block').modify({ kind: 'note' });
        await tx
          .table('roles')
          .toCollection()
          .modify((role: RelationRole) => {
            role.targetBlockId ??= null;
          });
      });
    // v3: relations record the entity whose body holds their chip (hostId), so renaming the
    // 'source' role no longer disowns the link. Found from the chips themselves; a relation with no
    // chip anywhere falls back to its 'source' slot (how ownership was decided before v3).
    this.version(3)
      .stores({ ...tables, entities: 'id, kind, updatedAt, parentId, hostId' })
      .upgrade(async (tx) => {
        const chipHosts = new Map<string, string[]>();
        await tx.table('entities').each((row: EntityRow) => {
          for (const chip of extractChips(row.content ?? '')) {
            if (!chip.relationId) continue;
            const hosts = chipHosts.get(chip.relationId) ?? [];
            if (!hosts.includes(row.id)) hosts.push(row.id);
            chipHosts.set(chip.relationId, hosts);
          }
        });
        const sourceOf = new Map<string, string>();
        await tx.table('roles').each((role: RelationRole) => {
          if (role.roleName === ROLE_SOURCE && !sourceOf.has(role.relationId)) sourceOf.set(role.relationId, role.targetId);
        });
        await tx
          .table('entities')
          .where('kind')
          .equals('relation')
          .modify((row: EntityRow) => {
            const hosts = chipHosts.get(row.id) ?? [];
            const source = sourceOf.get(row.id);
            // A chip copied into another body may exist twice: the source's own body wins.
            row.hostId = (source && hosts.includes(source) ? source : hosts[0]) ?? source ?? null;
          });
      });
    // v4: store meta values (BackendReader.getMeta), e.g. which link-name rule the bodies follow.
    // No rows change here: the graph rules re-derive the bodies on the next init().
    this.version(4).stores({ ...tables, entities: 'id, kind, updatedAt, parentId, hostId', meta: 'key' });
    // v5: bodies are indexed by the ids their chips point at (EntityRow.linkTargets, multi-entry).
    // Filled by the graph rules on the next init() (linkNamesVersion 2), like plainText.
    this.version(5).stores({ ...tables, entities: 'id, kind, updatedAt, parentId, hostId, *linkTargets', meta: 'key' });
    // v6: a light row per entity (T1.9). IndexedDB reads whole rows, so a list read from `entities`
    // loads every body. Written with the entity, in apply().
    this.version(6).stores({ summaries: 'id' }).upgrade(fillSummaries);
    // v7: a light row says whether it is an inline link, so the list can leave plain links out.
    this.version(7).upgrade(fillSummaries);
    // v8: UI settings kept with the database (IGraphStore.getUiState, T1.8): JSON text by key. Never
    // in a graph transaction or a backup.
    this.version(8).stores({ uiState: 'key' });
    // v9: which call last landed for each card and setting (decision #101). Cards get their own table,
    // settings a `stamp` (none in rows from before: 0).
    this.version(9).stores({ placementStamps: '[viewId+entityId], entityId' });
    // v10: a light row says when its entity was created and pinned (T1.14).
    this.version(10).upgrade(fillSummaries);
    // v11: folders (T1.16). A light row says which folder its entity is in, indexed (a folder's
    // contents without their bodies); rows from before are in none.
    this.version(11).stores({ folders: 'id', summaries: 'id, folderId' });
  }
}

export interface IndexedDbStoreOptions {
  dbName?: string;
  /** Inject an IndexedDB implementation (e.g. fake-indexeddb in tests). */
  indexedDB?: IDBFactory;
  IDBKeyRange?: typeof IDBKeyRange;
  now?: () => number;
  /** Where staged edits live; must outlive the page (default: localStorage; null: none). */
  staging?: SyncKeyValue | null;
}

/** The app's Stage 0 store: the shared graph rules over IndexedDB. */
export class IndexedDbStore extends GraphStore {
  constructor(options: IndexedDbStoreOptions = {}) {
    super(new DexieBackend(options), {
      now: options.now,
      staging: options.staging,
      stagingKey: `axiomforge:staged:${options.dbName ?? DEFAULT_DB_NAME}`,
    });
  }
}

export class DexieBackend implements StorageBackend {
  private readonly db: AxiomForgeDb;

  constructor(options: IndexedDbStoreOptions = {}) {
    const deps =
      options.indexedDB && options.IDBKeyRange
        ? { indexedDB: options.indexedDB, IDBKeyRange: options.IDBKeyRange }
        : undefined;
    this.db = new AxiomForgeDb(options.dbName ?? DEFAULT_DB_NAME, deps);
  }

  async open(): Promise<void> {
    await this.db.open();
  }

  close(): void {
    this.db.close();
  }

  // Its own small transaction on its own table: graph transactions never wait for it, nor it for them.
  async getUiState(key: string): Promise<string | null> {
    return (await this.db.uiState.get(key))?.value ?? null;
  }

  async setUiState(key: string, value: string, stamp: number, { ifNewer } = { ifNewer: false }): Promise<void> {
    await this.db.transaction('rw', this.db.uiState, async (tx) => {
      const uiState: AxiomForgeDb['uiState'] = tx.table('uiState');
      if (ifNewer && ((await uiState.get(key))?.stamp ?? 0) >= stamp) return;
      await uiState.put({ key, value, stamp });
    });
  }

  /** Stored rows, for adapter tests (migrations). */
  allEntityRows(): Promise<EntityRow[]> {
    return this.db.entities.toArray();
  }

  /**
   * One read-write Dexie transaction: IndexedDB isolates it from every other write, so the reads
   * stay valid until the writes land and there is never a conflict to retry.
   *
   * Every request goes through `tx`'s own tables, never `this.db`'s. Dexie ties `this.db` to the
   * running transaction only for about 100 awaits in a row without a request, and the graph rules
   * await more than that on rows GraphTx remembers (20 notes linking to a renamed one). The next
   * request then ran outside the transaction, which had closed: "Transaction committed too early".
   */
  run<T>(attempt: (reader: BackendReader) => Promise<Attempt<T>>): Promise<T> {
    const { entities, summaries, roles, views, placements, placementStamps, meta, folders } = this.db;
    return this.db.transaction('rw', [entities, summaries, roles, views, placements, placementStamps, meta, folders], async (tx) => {
      const tables: Tables = {
        entities: tx.table('entities'),
        summaries: tx.table('summaries'),
        roles: tx.table('roles'),
        views: tx.table('views'),
        placements: tx.table('placements'),
        placementStamps: tx.table('placementStamps'),
        meta: tx.table('meta'),
        folders: tx.table('folders'),
      };
      const { result, writes } = await attempt(readerOf(tables));
      if (writes) await apply(tables, writes);
      return result;
    });
  }
}

/** The tables, bound to one transaction. */
type Tables = Pick<AxiomForgeDb, 'entities' | 'summaries' | 'roles' | 'views' | 'placements' | 'placementStamps' | 'meta' | 'folders'>;

function readerOf({ entities, summaries, roles, views, placements, placementStamps, meta, folders }: Tables): BackendReader {
  const scan = async (query: Parameters<typeof filterListed>[1]): Promise<EntityRow[]> =>
    filterListed(await (query.kind ? entities.where('kind').equals(query.kind) : entities).toArray(), query);
  const getEntities = async (ids: readonly string[]) => (await entities.bulkGet([...ids])).map((row) => row ?? null);
  /** The active relations with a slot on any of these members. */
  const activeRelationsOf = async (memberIds: readonly string[]): Promise<string[]> => {
    if (memberIds.length === 0) return [];
    const ids = [...new Set((await roles.where('targetId').anyOf([...memberIds]).toArray()).map((role) => role.relationId))];
    return (await getEntities(ids)).flatMap((row) => (row?.kind === 'relation' && row.deletedAt == null ? [row.id] : []));
  };

  return {
    getEntities,
    queryEntities: (query) =>
      'all' in query
        ? entities.toArray()
        : 'kind' in query
          ? entities.where('kind').equals(query.kind).toArray()
          : 'hostId' in query
            ? entities.where('hostId').equals(query.hostId).toArray()
            : 'deleteCause' in query
              ? entities.filter((row) => row.deleteCause === query.deleteCause).toArray()
              : entities.where('linkTargets').anyOf([...query.linkTargetIds]).distinct().toArray(),
    // The light rows: one per entity, written and deleted with it.
    getExistingIds: async (ids) => (await summaries.bulkGet([...ids])).flatMap((row) => (row ? [row.id] : [])),
    followNameLinks: async ({ ids, known }) => {
      const seen = new Set(known);
      const found: NameLinks[] = [];
      for (let next = [...ids]; ; ) {
        const step = [...new Set(next)].filter((id) => !seen.has(id));
        if (step.length === 0) return found;
        for (const id of step) seen.add(id);
        const untitled = (await getEntities(step)).filter((row) => row !== null && !row.title?.trim()) as EntityRow[];
        for (const row of untitled) found.push({ id: row.id, targets: row.linkTargets ?? [] });
        next = untitled.flatMap((row) => row.linkTargets ?? []);
      }
    },
    listEntities: async (query) => (await scan(query)).map(toEntity),
    listSummaries: async ({ kind, terms, skipBareLinks, searchIn, dates, withText }) => {
      const bareIds = async (list: ReadonlyArray<{ id: string; kind: EntityKind; title?: string | null; firstLine?: string | null; plainText?: string; inline?: boolean }>) => {
        const ids = list.filter((r) => isBareLinkCandidate({ kind: r.kind, title: r.title, text: r.plainText ?? r.firstLine, linkOrigin: r.inline ? 'inline' : 'explicit' })).map((r) => r.id);
        if (ids.length === 0) return null;
        const byRel = new Map<string, RelationRole[]>();
        for (const r of ids.length * 60 > (await roles.count()) ? await roles.toArray() : await roles.where('relationId').anyOf(ids).toArray()) {
          (byRel.get(r.relationId) ?? byRel.set(r.relationId, []).get(r.relationId)!).push(r);
        }
        return new Set(ids.filter((id) => hasBareLinkSlots(byRel.get(id) ?? [])));
      };
      // Only the full rows have the bodies' text. The light ones have the names.
      if (withText || (terms.length > 0 && searchIn !== 'title')) {
        const rows = (await scan({ kind, terms, searchIn, dates, includeDeleted: false })).filter((row) => !(skipBareLinks && isInline(row)));
        const bare = skipBareLinks ? await bareIds(rows) : null;
        return (bare?.size ? rows.filter((row) => !bare.has(row.id)) : rows).map((row) => (withText ? { ...toSummaryRow(row), text: row.plainText } : toSummaryRow(row)));
      }
      const rows = (await summaries.toArray())
        .filter((row) => !row.deleted && (!kind || row.kind === kind) && !(skipBareLinks && row.inline) && inDates(row, dates))
        .filter((row) => terms.length === 0 || holdsTerms(row.title ?? row.firstLine ?? '', terms));
      const bare = skipBareLinks ? await bareIds(rows) : null;
      return (bare?.size ? rows.filter((row) => !bare.has(row.id)) : rows).sort(newestFirst);
    },
    getRole: async (id) => (await roles.get(id)) ?? null,
    queryRoles: (query) =>
      'relationId' in query
        ? roles.where('relationId').equals(query.relationId).toArray()
        : roles.where('targetId').equals(query.targetId).toArray(),
    queryRelations: async (query) => {
      const ids = 'ids' in query ? query.ids : (await roles.where('targetId').anyOf([...query.memberIds]).toArray()).map((role) => role.relationId);
      const relations = (await getEntities([...new Set(ids)])).filter(
        (row): row is EntityRow => row?.kind === 'relation' && ('ids' in query || row.deletedAt == null),
      );
      const relationIds = relations.map((row) => row.id);
      const slots = await roles.where('relationId').anyOf(relationIds).toArray();
      const known = new Set(relationIds);
      const memberIds = [...new Set(slots.map((role) => role.targetId))].filter((id) => !known.has(id));
      const members = (await getEntities(memberIds)).filter((row) => row !== null);
      return { relationIds, roles: slots, entities: [...relations, ...members] };
    },
    queryBoard: async ({ viewId, depth }) => {
      const placed = await placements.where('viewId').equals(viewId).toArray();
      const placedRows = (await getEntities(placed.map((p) => p.entityId))).filter((row) => row !== null);
      const active = placedRows.filter((row) => row.deletedAt == null);
      const found = new Set([...active.filter((row) => row.kind === 'relation').map((row) => row.id), ...(await activeRelationsOf(active.map((row) => row.id)))]);
      const asked = new Set(active.map((row) => row.id));
      let frontier = [...found].filter((id) => !asked.has(id));
      for (let level = 0; level < depth && frontier.length > 0; level++) {
        for (const id of frontier) asked.add(id);
        const next = await activeRelationsOf(frontier);
        for (const id of next) found.add(id);
        frontier = next.filter((id) => !asked.has(id));
      }
      const relationIds = [...found];
      const slots = await roles.where('relationId').anyOf(relationIds).toArray();
      const have = new Set(placedRows.map((row) => row.id));
      const rest = [...new Set([...relationIds, ...slots.map((role) => role.targetId)])].filter((id) => !have.has(id));
      const others = (await getEntities(rest)).filter((row) => row !== null);
      const onBoard = new Set(placed.map((p) => p.entityId));
      const withBlocks = new Set(slots.filter((role) => role.targetBlockId && onBoard.has(role.relationId)).map((role) => role.targetId));
      return {
        placements: placed,
        relationIds,
        roles: slots,
        entities: [...placedRows, ...others].map((row) => toBoardEntityRow(row, withBlocks.has(row.id))),
      };
    },
    listViews: () => views.toArray(),
    listFolders: () => folders.toArray(),
    entityFolders: async (query) => {
      const rows = 'ids' in query ? (await summaries.bulkGet([...query.ids])).filter((row) => row !== undefined) : await summaries.where('folderId').anyOf([...query.folderIds]).toArray();
      return rows.map(({ id, folderId }) => ({ id, folderId: folderId ?? null }));
    },
    getPlacements: async (viewId, entityIds) =>
      (await placements.bulkGet(entityIds.map((id): [string, string] => [viewId, id]))).map((row) => row ?? null),
    queryPlacements: (viewId) => placements.where('viewId').equals(viewId).toArray(),
    getPlacementStamps: async (viewId, entityIds) =>
      (await placementStamps.bulkGet(entityIds.map((id): [string, string] => [viewId, id]))).map((row) => row?.stamp ?? 0),
    readAll: async () => ({
      entities: await entities.toArray(),
      roles: await roles.toArray(),
      views: await views.toArray(),
      placements: await placements.toArray(),
      folders: await folders.toArray(),
    }),
    getMeta: async (key) => (await meta.get(key))?.value ?? null,
  };
}

async function apply({ entities, summaries, roles, views, placements, placementStamps, meta, folders }: Tables, writes: WriteSet): Promise<void> {
  if (writes.entities.length) {
    await entities.bulkPut(writes.entities);
    await summaries.bulkPut(writes.entities.map(toStoredSummary));
  }
  if (writes.entityFolders.length) {
    // IndexedDB has no partial update: the rows are read and written whole, inside the database.
    const to = new Map(writes.entityFolders.map(({ id, folderId }) => [id, folderId]));
    const ids = [...to.keys()];
    await entities.where(':id').anyOf(ids).modify((row: EntityRow) => {
      row.folderId = to.get(row.id)!;
    });
    await summaries.where(':id').anyOf(ids).modify((row: StoredSummary) => {
      row.folderId = to.get(row.id)!;
    });
  }
  if (writes.deletedFolders.length) await folders.bulkDelete(writes.deletedFolders);
  if (writes.folders.length) await folders.bulkPut(writes.folders);
  if (writes.deletedRoles.length) await roles.bulkDelete(writes.deletedRoles);
  if (writes.roles.length) await roles.bulkPut(writes.roles);
  if (writes.views.length) await views.bulkPut(writes.views);
  if (writes.deletedPlacements.length) await placements.bulkDelete(writes.deletedPlacements);
  if (writes.placements.length) await placements.bulkPut(writes.placements);
  if (writes.placementStamps.length) await placementStamps.bulkPut(writes.placementStamps);
  if (writes.deletedViews.length) await views.bulkDelete(writes.deletedViews);
  if (writes.meta.length) await meta.bulkPut(writes.meta);
  if (writes.deletedEntities.length) {
    await entities.bulkDelete(writes.deletedEntities);
    await summaries.bulkDelete(writes.deletedEntities);
    await placementStamps.where('entityId').anyOf(writes.deletedEntities).delete();
  }
}
